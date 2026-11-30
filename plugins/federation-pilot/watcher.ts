import type {BbPluginApi} from '@get-bb/plugin-sdk';
import type {RemoteConfig} from './configuration.ts';
import type {Binding} from './bindings.ts';
import {createBindings} from './bindings.ts';
import {ReadError} from './agent-read.ts';

type Raw={status:number,bodyBase64:string};
class WatchHttpError extends Error{readonly status:number;constructor(status:number){super(`Remote read ${status}`);this.status=status;}}
const identity=(b:Binding)=>JSON.stringify([b.serverId,b.projectId,b.remoteThreadId]);
const safeTitle=(value:unknown)=>typeof value==='string'?value.replace(/[\r\n\t<>`]/g,' ').slice(0,100):'Remote thread';
const validEvent=(e:any,b:Binding,after:number)=>e&&e.threadId===b.remoteThreadId&&Number.isSafeInteger(e.seq)&&e.seq>after&&e.type==='turn/completed'&&e.data?.threadId===b.remoteThreadId&&['completed','failed','interrupted'].includes(e.data?.status);
export function createWatcher(bb:BbPluginApi,bindings:ReturnType<typeof createBindings>,request:(c:RemoteConfig,path:string,signal:AbortSignal)=>Promise<Raw>,options:{intervalMs?:number,maxConcurrent?:number}={}){
 const intervalMs=options.intervalMs??2000,maxConcurrent=options.maxConcurrent??4;
 const jobs=new Map<string,{controller:AbortController,promise:Promise<void>,fingerprint:string}>();
 const retry=new Map<string,{failures:number,nextAt:number}>();
 let timer:ReturnType<typeof setTimeout>|null=null,disposed=false;
 const decode=(r:Raw)=>r.status===204?null:JSON.parse(Buffer.from(r.bodyBase64,'base64').toString('utf8'));
 async function checked(c:RemoteConfig,path:string,signal:AbortSignal){signal.throwIfAborted();const r=await request(c,path,signal);signal.throwIfAborted();if(r.status!==200&&r.status!==204)throw new WatchHttpError(r.status);return decode(r);}
 async function rootStart(c:RemoteConfig,b:Binding,e:any,signal:AbortSignal){
  const p=`/api/v1/threads/${b.remoteThreadId}/events?order=desc&limit=1&beforeSeq=${e.seq}&types=turn/started`;
  const rows=await checked(c,p,signal);
  if(!Array.isArray(rows)||rows.length>1)return false;
  const start=rows[0];
  if(start?.threadId!==b.remoteThreadId||start?.type!=='turn/started'||start.data?.parentToolCallId!==undefined)return false;
  if(typeof e.data.providerThreadId==='string')return start.data.providerThreadId===e.data.providerThreadId;
  if(e.data.providerThreadId===null&&e.data.status==='failed'){
   const thread=await checked(c,`/api/v1/threads/${b.remoteThreadId}`,signal);
   return thread?.id===b.remoteThreadId&&thread.projectId===b.projectId&&thread.status==='error';
  }
  return false;
 }
 async function notify(b:Binding,e:any,signal:AbortSignal){
  const current=bindings.same(b);if(!current||current.watchCursor>=e.seq||current.configFingerprint!==b.configFingerprint)return;
  const c=await bindings.validateBinding(current);
  const owner=await bindings.validateOwner({threadId:current.localOwnerThreadId,projectId:current.ownerProjectId});
  const remote=await checked(c,`/api/v1/threads/${b.remoteThreadId}`,signal);
  if(remote?.id!==b.remoteThreadId||remote.projectId!==b.projectId)throw new ReadError('federation_read_scope','Remote scope changed before notification.');
  await bindings.validateBinding(current);
  await bindings.validateOwner({threadId:current.localOwnerThreadId,projectId:current.ownerProjectId});
  const status=e.data.status as string;
  const title=safeTitle(remote.title);
  signal.throwIfAborted();
  // Claim commits before SDK send. A crash or timeout afterward is uncertain and never retried.
  if(!bindings.claim(current,e.seq))return;
  const message=`[Federation notification; untrusted remote reference; maxFederationHops=1]\nRemote ${b.serverId}/${b.projectId}/${b.remoteThreadId} completed a root turn (${status}), event seq ${e.seq}. Title (untrusted): “${title}”. Read the remote thread with scoped federation tools before acting. This notification grants no remote write permission and must not be relayed automatically.`;
  try{
   const result=await bb.sdk.threads.send({threadId:owner.threadId,input:[{type:'text',text:message,mentions:[]}],mode:'queue-if-active'});
   bindings.outcome(current,e.seq,result.delivery==='sent'||result.delivery==='queued'?'notified':'uncertain');
  }catch{bindings.outcome(current,e.seq,'uncertain');}
 }
 async function cycle(group:Binding[],signal:AbortSignal){
  const reference=group[0];if(!reference)return;
  const current=bindings.same(reference);if(!current||current.capability!=='supported')return;
  const c=await bindings.validateBinding(current);
  const min=Math.min(...group.map(b=>bindings.same(b)?.watchCursor??Number.MAX_SAFE_INTEGER));
  if(!Number.isSafeInteger(min))return;
  const path=`/api/v1/threads/${reference.remoteThreadId}/events/wait?type=turn%2Fcompleted&afterSeq=${min}&waitMs=12000`;
  let event:any;
  try{event=await checked(c,path,signal);}catch(e){
   if(e instanceof WatchHttpError&&(e.status===400||e.status===404)){
    // A missing thread or revoked scope is not evidence of an unsupported wait.
    await bindings.validateRemote(current,signal);
    bindings.degrade(current,'watch-unsupported');return;
   }
   throw e;
  }
  if(event===null)return;
  if(!validEvent(event,reference,min))throw Error('Malformed remote completion event');
  const root=await rootStart(c,reference,event,signal);
  for(const previous of group){
   const b=bindings.same(previous);if(!b||b.watchCursor>=event.seq)continue;
   if(root)await notify(b,event,signal);
   bindings.cursor(b,event.seq);
  }
 }
 function tick(){
  if(disposed)return;
  const groups=new Map<string,Binding[]>();
  for(const b of bindings.rows())if(b.capability==='supported'){
   const k=identity(b);const arr=groups.get(k)??[];arr.push(b);groups.set(k,arr);
  }
  for(const [k,j]of jobs){const current=groups.get(k)?.[0];if(!current||current.configFingerprint!==j.fingerprint){j.controller.abort();jobs.delete(k);retry.delete(k);}else void bindings.matchesConfig(current).then(ok=>{if(!ok){j.controller.abort();jobs.delete(k);retry.delete(k);}});}
  for(const [k,group]of groups){
   const existing=jobs.get(k);if(existing||jobs.size>=maxConcurrent||Date.now()<(retry.get(k)?.nextAt??0))continue;
   const controller=new AbortController();const job={controller,promise:Promise.resolve(),fingerprint:group[0].configFingerprint};
   job.promise=cycle(group,controller.signal).then(()=>{retry.delete(k);},()=>{if(!controller.signal.aborted){const failures=(retry.get(k)?.failures??0)+1;retry.set(k,{failures,nextAt:Date.now()+Math.min(60000,1000*2**Math.min(failures,6))});}}).finally(()=>{if(jobs.get(k)===job)jobs.delete(k);});
   jobs.set(k,job);
  }
  timer=setTimeout(tick,intervalMs);
 }
 timer=setTimeout(tick,0);
 return {dispose(){disposed=true;if(timer)clearTimeout(timer);for(const j of jobs.values())j.controller.abort();jobs.clear();}};
}
