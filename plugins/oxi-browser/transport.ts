import manifest from './package.json' with { type: 'json' };
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { BrowserRejection, cleanArguments, cleanToolReply, parseReply } from './policy.ts';
import { ArgumentError, checkedAddresses, localHost } from './address.ts';
import { dialogAnswer, dialogArmed, mayRepeat, outcome, outputPart, resetTo, plan, runReply, withheld, type Context, type Dialog, type Owned, type Printed, type Reply } from './run-surface.ts';
import { script } from './run-templates.ts';

// `tools`: the server offers the separate tools; `run`: it offers only the script tool.
type Mode = 'tools'|'run';
type State = {session:string; profile:string; projectId:string; protocol:string; version?:string; mode?:Mode; profileId?:string};
type Input = {threadId:string;projectId:string;profile:string;tool:string;args:Record<string,unknown>;closedPorts?:number[]};
type Kept = Owned & {profile:string;projectId:string;taskId?:string|null};
const sessionRenewed='Browser session expired and was renewed. Tabs opened earlier are no longer yours: reclaim only your groupId before you act on them.';
// Listing tabs changes nothing. Without a groupId it also refers to nothing from the old session.
const listsTabs=(tool:string,args:Record<string,unknown>)=>tool==='tabs' && (args.action ?? 'list')==='list' && args.groupId==null;
const tabsKept='Browser session expired and was renewed. Your tabs that are still open are listed as mine.';
/** How long printed pages stay on the browser host. */
const pdfDays=7;
const maybeDone='It may have been performed: check the page before you repeat it.';
/** The server's own words, shortened to one line. */
const quote=(text:unknown,limit=300)=>{const line=String(text ?? '').replace(/\s+/g,' ').trim();return line.length>limit ? line.slice(0,limit)+'…' : line;};
const firstText=(reply:{content?:unknown}|null)=>Array.isArray(reply?.content) ? reply.content.find(item=>item?.type==='text')?.text : undefined;
const profileError=(reason:string,detail:unknown,source='BrowserOS: ')=>new Error(`Project profile could not be selected (${reason})${detail ? `: ${source}${quote(detail)}` : ''}`);
async function readJson<T>(file:string):Promise<T|null> {
  try {return JSON.parse(await readFile(file,'utf8'));} catch(e) {if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;return null;}
}
async function writePrivate(file:string,value:unknown):Promise<void> {
  const temp=file+'.'+randomUUID(); await writeFile(temp,JSON.stringify(value),{mode:0o600,flag:'wx'});await rename(temp,file);
}
export class BrowserTransport {
  private nextId = 1;
  private queues = new Map<string,Promise<unknown>>();
  private dialogs = new Map<string,Dialog>();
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
    throw profileError(planUnavailable ? 'plan_feature_unavailable' : 'profile_selection_failed',reply?.isError===true ? firstText(reply) : '');
  }

  /** Decides by the offered tools, never by the version number. */
  private async detect(state:State, signal:AbortSignal):Promise<Mode> {
    const names:string[]=[]; let cursor:string|undefined;
    for(let part=0;part<10;part++) {
      const {result}=await this.request('tools/list',cursor ? {cursor} : {},state,signal);
      const reply=result as {tools?:{name?:unknown}[];nextCursor?:string} | null;
      if(!Array.isArray(reply?.tools))throw new Error('BrowserOS did not list its tools');
      names.push(...reply.tools.map(tool=>String(tool?.name)));
      cursor=reply.nextCursor; if(!cursor)break;
    }
    if(names.includes('browser_target'))return 'tools';
    if(names.includes('run'))return 'run';
    throw new Error(`BrowserOS ${quote(state.version ?? 'of unknown version',40)} offers no tools this plugin can use. Missing: browser_target with the separate browser tools, or run. Offered: ${quote(names.join(', ') || 'none')}`);
  }

  /** The choice takes effect with the next run, so it never shares a script with an action. */
  private async selectProfile(state:State, signal:AbortSignal):Promise<string> {
    const {result}=await this.request('tools/call',{name:'run',arguments:{code:script('select',{profile:state.profile}),timeout:30_000}},state,signal);
    const {value,error,text}=runReply(result);
    const chosen=value as {bound?:unknown;binding?:{browserProfileId?:unknown;name?:unknown}}|undefined;
    const profileId=chosen?.binding?.browserProfileId;
    if(!error && chosen?.bound===true && chosen.binding?.name===state.profile && typeof profileId==='string' && profileId.trim())return profileId;
    const detail=error ? [error.code,error.message].filter(Boolean).join(': ') : (result as Reply|null)?.isError ? text : '';
    throw profileError(/plan_feature_unavailable/.test(detail) ? 'plan_feature_unavailable' : 'profile_selection_failed',detail);
  }

  /** Confirms the profile with whichever tools the server offers now. Nothing has acted before this. */
  private async confirmProfile(state:State, signal:AbortSignal):Promise<void> {
    const pin=async()=>{
      try{state.profileId=state.mode==='run' ? await this.selectProfile(state,signal) : await this.pinProfile(state,signal);}
      catch(e){throw e instanceof BrowserRejection ? profileError('profile_selection_failed',e.detail) : e;}
    };
    const known=state.mode; state.mode??=await this.detect(state,signal);
    try{await pin();}
    catch(e) {
      if(!known || e instanceof Error && e.message==='SESSION_EXPIRED')throw e;
      // An updated server may have replaced its tools under a stored session.
      const now=await this.detect(state,signal);
      if(now===known)throw e;
      state.mode=now; await pin();
    }
  }

  private async runTool(input:Input,args:Record<string,unknown>,key:string,dataDir:string,state:State,save:()=>Promise<void>,signal:AbortSignal):Promise<Reply> {
    const dir=join(dataDir,'tasks'), file=join(dir,key+'.json');
    const stored=await readJson<Kept>(file);
    const kept:Kept={profile:state.profile,projectId:state.projectId,taskIds:[]};
    // Versions before 0.1.8 kept a single task.
    if(stored && stored.profile===kept.profile && stored.projectId===kept.projectId)kept.taskIds=stored.taskIds ?? (stored.taskId ? [stored.taskId] : []);
    try {
      const answer=input.tool==='act' ? dialogAnswer(args) : null;
      if(answer) {this.dialogs.set(key,answer);return dialogArmed(answer);}
      const dialog=input.tool==='act' ? this.dialogs.get(key) ?? null : null;
      if(dialog && dialog.page===args.page)this.dialogs.delete(key);
      for(let again=false,fresh=false;;) {
        const context:Context={profile:state.profile,profileId:state.profileId!,taskName:'bb-'+key.slice(0,6),owned:kept,dialog,fresh};
        const current=plan(input.tool,args,context);
        let result:unknown;
        try{({result}=await this.request('tools/call',{name:'run',arguments:{code:current.code,timeout:current.timeout}},state,signal));}
        catch(e) {
          const message=e instanceof Error ? e.message : String(e);
          if(message==='SESSION_EXPIRED' || !current.changes || e instanceof BrowserRejection)throw e;
          throw new Error(`The browser call ended without an answer (${mayRepeat(message,current) ? withheld : quote(message)}). ${maybeDone}`);
        }
        const done=outcome(input.tool,current,result);
        if(done.restart && !fresh) {
          await this.request('tools/call',{name:'run',arguments:{code:resetTo(context,done.restart),timeout:30_000}},state,signal);
          fresh=true; continue;
        }
        const taskIds=done.taskIds ?? [...new Set([...kept.taskIds,...(done.created ? [done.created] : [])])];
        if(taskIds.join()!==kept.taskIds.join()) {
          kept.taskIds=taskIds;
          await mkdir(dir,{recursive:true,mode:0o700}); await writePrivate(file,kept);
        }
        if(input.tool==='pdf' && !done.reply.isError)return await this.savePdf(done.reply.structuredContent as Printed,context,join(dataDir,'pdf'),state,signal);
        if(done.refused!=='profile')return done.reply;
        if(again)throw profileError('profile_selection_failed','the run was not in the assigned profile','');
        // The script stopped before touching any page, so choosing the profile again is safe.
        await this.confirmProfile(state,signal); await save(); again=true;
      }
    } catch(e) {
      if(e instanceof ArgumentError)return {isError:true,content:[{type:'text',text:e.message}]};
      throw e;
    }
  }

  /** Copies a printed page from BrowserOS into a private file on this host, part by part. */
  private async savePdf(printed:Printed,context:Context,dir:string,state:State,signal:AbortSignal):Promise<Reply> {
    const parts:Buffer[]=[]; let size=0;
    const failed:Reply={isError:true,content:[{type:'text',text:'pdf: the page was printed, but the file could not be copied from BrowserOS. The page did not change; try again.'}]};
    for(let offset:number|null=0;offset!==null;) {
      const {result}=await this.request('tools/call',{name:'run',arguments:{code:outputPart(context,printed,offset),timeout:30_000}},state,signal);
      const {value,error}=runReply(result), chunk=value as {data?:unknown;next?:number|null}|undefined;
      if(error || !Array.isArray(chunk?.data))return failed;
      for(const text of chunk.data){const part=Buffer.from(String(text),'base64');parts.push(part);size+=part.length;}
      const next:number|null=chunk.next ?? null;
      // Each part has to move on inside the printed size, so the loop always ends.
      if(size>printed.bytes || next!==null && (next!==size || next<=offset))return failed;
      offset=next;
    }
    const file=Buffer.concat(parts);
    if(size!==printed.bytes || file.subarray(0,5).toString('latin1')!=='%PDF-')return failed;
    await mkdir(dir,{recursive:true,mode:0o700});
    const path=join(dir,`page-${printed.page}-${randomUUID()}.pdf`);
    await writeFile(path,file,{mode:0o600,flag:'wx'});
    // Another thread may clean the same folder now. A file that cannot be removed waits for the next time.
    for(const name of await readdir(dir).catch(()=>[] as string[])) {
      const old=join(dir,name);
      if(/^page-\d+-[0-9a-f-]{36}\.pdf$/.test(name))try{if(Date.now()-(await stat(old)).mtimeMs>pdfDays*86_400_000)await unlink(old);}catch{/* See above. */}
    }
    return {content:[{type:'text',text:`Saved page ${printed.page} as PDF (${size} bytes) on the browser host, to: ${path}\nThe file is removed after ${pdfDays} days.`}],structuredContent:{page:printed.page,path,bytes:size}};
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

  async call(input:Input, dataDir:string, signal:AbortSignal):Promise<unknown> {
    let args=cleanArguments(input.tool,input.args);
    // Before the first request, and the same for both kinds of servers. The port of BrowserOS is always closed.
    try{args=checkedAddresses(input.tool,args,localHost([...(input.closedPorts ?? []),Number(new URL(this.endpoint).port)]));}
    catch(e){if(e instanceof ArgumentError)return {isError:true,content:[{type:'text',text:e.message}]};throw e;}
    const key=createHash('sha256').update(input.threadId).digest('hex');
    const prior=this.queues.get(key) ?? Promise.resolve();
    const job=prior.catch(()=>{}).then(async()=>{
      signal.throwIfAborted();
      const dir=join(dataDir,'sessions'); await mkdir(dir,{recursive:true,mode:0o700});
      const file=join(dir,key+'.json'); let state=await readJson<State>(file);
      if(state && (state.profile!==input.profile || state.projectId!==input.projectId))throw new Error('Binding changed; old session must be explicitly retired');
      for(let renewed=false;;renewed=true) {
        try {
          if(!state) {
            const initialized=await this.request('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'bb-oxi-browser',version:manifest.version}},null,signal);
            if(!initialized.session)throw new Error('BrowserOS did not provide a transport session');
            const info=initialized.result as {protocolVersion?:string;serverInfo?:{name?:string;version?:string}};
            if(info.protocolVersion!=='2025-03-26' || info.serverInfo?.name!=='browseros-neo')throw new Error('Unexpected BrowserOS protocol/server');
            state={session:initialized.session,profile:input.profile,projectId:input.projectId,protocol:'2025-03-26',version:String(info.serverInfo.version ?? 'of unknown version')};
            const acknowledged=await fetch(this.endpoint,{method:'POST',redirect:'error',signal,
              headers:{'content-type':'application/json',accept:'application/json, text/event-stream','Mcp-Session-Id':state.session,'MCP-Protocol-Version':state.protocol},
              body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});
            await acknowledged.body?.cancel();
            if(!acknowledged.ok)throw new Error('BrowserOS initialization not acknowledged');
            // Binding is set before any browser operation, including listing tabs.
            await this.confirmProfile(state,signal);
            await writePrivate(file,state);
          }
          const current=state, save=()=>writePrivate(file,current);
          // Reassert on every call; never fall back to Default or focused profile. With `run`,
          // every script checks the profile itself before it touches a page.
          if(current.mode!=='run' || !current.profileId) {
            const before=current.mode;
            await this.confirmProfile(current,signal);
            if(current.mode!==before)await save();
          }
          if(current.mode==='run') {
            const reply=await this.runTool(input,args,key,dataDir,current,save,signal);
            return renewed ? cleanToolReply(reply,tabsKept) : reply;
          }
          if (input.tool==='pursue') await this.requireOwnedPage(args.page,current.profileId!,state,signal);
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
