import manifest from './package.json' with { type: 'json' };
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { cleanArguments, cleanToolReply, parseReply } from './policy.ts';

type State = {session:string; profile:string; projectId:string; protocol:string};
const sessionRenewed='Browser session expired and was renewed. Tabs opened earlier are no longer yours: reclaim only your groupId before you act on them.';
// Listing tabs changes nothing. Without a groupId it also refers to nothing from the old session.
const listsTabs=(tool:string,args:Record<string,unknown>)=>tool==='tabs' && (args.action ?? 'list')==='list' && args.groupId==null;
export class BrowserTransport {
  private nextId = 1;
  private queues = new Map<string,Promise<unknown>>();
  private readonly endpoint:string;
  constructor(endpoint = 'http://127.0.0.1:9010/mcp') { this.endpoint=endpoint; }
  async request(method:string, params:unknown, state:State|null, signal:AbortSignal):Promise<{result:unknown; session:string|null}> {
    const id = this.nextId++;
    const response = await fetch(this.endpoint, {method:'POST', redirect:'error', signal,
      headers:{'content-type':'application/json',accept:'application/json, text/event-stream', ...(state ? {'Mcp-Session-Id':state.session,'MCP-Protocol-Version':state.protocol}: {})},
      body:JSON.stringify({jsonrpc:'2.0',id,method,params})});
    if (response.status === 404 && state) throw new Error('SESSION_EXPIRED');
    if (!response.ok) throw new Error(`BrowserOS HTTP ${response.status}`);
    if (!response.body) throw new Error('BrowserOS response missing');
    const reader=response.body.getReader(); let size=0; const parts:Uint8Array[]=[];
    try { while(true) {const item=await reader.read(); if(item.done)break; size+=item.value.length; if(size>6*1024*1024)throw new Error('BrowserOS output exceeds 6 MiB'); parts.push(item.value);} }
    finally {await reader.cancel();}
    return {result:parseReply(Buffer.concat(parts).toString('utf8'),id),session:response.headers.get('mcp-session-id')};
  }
  private async pinProfile(state:State, signal:AbortSignal): Promise<string> {
    const {result}=await this.request('tools/call',{
      name:'browser_target',arguments:{action:'set',name:state.profile},
    },state,signal);
    const reply=result as {
      isError?:unknown;
      content?:unknown;
      structuredContent?:{action?:unknown;binding?:{browserProfileId?:unknown;name?:unknown}};
    } | null;
    const confirmation=reply?.structuredContent;
    // The wire binding flattens TargetIntent into binding.
    const profileId=confirmation?.binding?.browserProfileId;
    if ((reply?.isError===false || reply?.isError===undefined) && confirmation?.action==='set' &&
        confirmation.binding?.name===state.profile && typeof profileId==='string' && profileId.trim()) {
      return profileId;
    }
    const planUnavailable=reply?.isError===true && Array.isArray(reply.content) && reply.content.some(item=>
      item?.type==='text' && typeof item.text==='string' && /^(?:browser_target failed: )?plan_feature_unavailable(?:[:\s]|$)/.test(item.text),
    );
    const reason=planUnavailable ? 'plan_feature_unavailable' : 'profile_selection_failed';
    throw new Error(`Project profile could not be selected (${reason})`);
  }

  private async requireOwnedPage(page:unknown, profileId:string, state:State, signal:AbortSignal): Promise<void> {
    const {result}=await this.request('tools/call',{name:'tabs',arguments:{action:'list'}},state,signal);
    const reply=result as {isError?:boolean;structuredContent?:{pages?:unknown}} | null;
    const pages=reply?.structuredContent?.pages;
    if (reply?.isError || !Array.isArray(pages) || !pages.some(tab=>
      tab?.page===page && tab.ownership==='mine' && tab.browserProfileId===profileId,
    )) {
      throw new Error('Pursue requires an owned tab in the confirmed browser profile');
    }
  }

  async call(input:{threadId:string;projectId:string;profile:string;tool:string;args:Record<string,unknown>}, dataDir:string, signal:AbortSignal):Promise<unknown> {
    const args=cleanArguments(input.tool,input.args);
    const key=createHash('sha256').update(input.threadId).digest('hex');
    const prior=this.queues.get(key) ?? Promise.resolve();
    const job=prior.catch(()=>{}).then(async()=>{
      signal.throwIfAborted();
      const dir=join(dataDir,'sessions'); await mkdir(dir,{recursive:true,mode:0o700});
      const file=join(dir,key+'.json'); let state:State|null=null;
      try { state=JSON.parse(await readFile(file,'utf8')); } catch(e) {if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
      if(state && (state.profile!==input.profile || state.projectId!==input.projectId))throw new Error('Binding changed; old session must be explicitly retired');
      for(let renewed=false;;renewed=true) {
        try {
          if(!state) {
            const initialized=await this.request('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'bb-oxi-browser',version:manifest.version}},null,signal);
            if(!initialized.session)throw new Error('BrowserOS did not provide a transport session');
            const info=initialized.result as {protocolVersion?:string;serverInfo?:{name?:string}};
            if(info.protocolVersion!=='2025-03-26' || info.serverInfo?.name!=='browseros-neo')throw new Error('Unexpected BrowserOS protocol/server');
            state={session:initialized.session,profile:input.profile,projectId:input.projectId,protocol:'2025-03-26'};
            const acknowledged=await fetch(this.endpoint,{method:'POST',redirect:'error',signal,
              headers:{'content-type':'application/json',accept:'application/json, text/event-stream','Mcp-Session-Id':state.session,'MCP-Protocol-Version':state.protocol},
              body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});
            await acknowledged.body?.cancel();
            if(!acknowledged.ok)throw new Error('BrowserOS initialization not acknowledged');
            // Binding is set before any browser operation, including listing tabs.
            await this.pinProfile(state,signal);
            const temp=file+'.'+randomUUID(); await writeFile(temp,JSON.stringify(state),{mode:0o600,flag:'wx'});await rename(temp,file);
          }
          // Reassert on every call; never fall back to Default or focused profile.
          const profileId=await this.pinProfile(state,signal);
          if (input.tool==='pursue') await this.requireOwnedPage(args.page,profileId,state,signal);
          const {result}=await this.request('tools/call',{name:input.tool,arguments:args},state,signal);
          return cleanToolReply(result,renewed ? sessionRenewed : undefined);
        } catch(e) {
          const message=e instanceof Error ? e.message : String(e);
          // Name both causes: no later reply would tell the agent that its earlier tabs are gone.
          if(message!=='SESSION_EXPIRED')throw renewed ? new Error('Browser session expired, and listing tabs in a new one failed: '+message) : e;
          await unlink(file).catch(()=>{}); state=null;
          // Any other call may mean a page or group of the lost session, so the agent has to look first.
          if(renewed || !listsTabs(input.tool,args))throw new Error('Browser session expired. No action retried. List tabs next and reclaim only your groupId.');
        }
      }
    });
    this.queues.set(key,job);
    try{return await job;}finally{if(this.queues.get(key)===job)this.queues.delete(key);}
  }
}
