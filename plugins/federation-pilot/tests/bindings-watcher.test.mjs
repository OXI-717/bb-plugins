import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createBindings} from '../bindings.ts';
import {createWatcher} from '../watcher.ts';
import {createAgentReads} from '../agent-read.ts';

const server={serverId:'remote',projectId:'proj_remote',bridgeHostId:'host_bridge',sshTarget:'synthetic-bridge',remotePort:38886,label:'Synthetic',allowAgentReads:true,permissions:['list','read'],enabled:true};
const remote={serverId:'remote',projectId:'proj_remote',threadId:'thr_remote'};
const owner={threadId:'thr_owner',projectId:'proj_owner'};
const other={threadId:'thr_other',projectId:'proj_owner'};
function fixture(){
 const db=new DatabaseSync(':memory:');db.transaction=fn=>(...args)=>{db.exec('BEGIN IMMEDIATE');try{const value=fn(...args);db.exec('COMMIT');return value;}catch(e){db.exec('ROLLBACK');throw e;}};
 const sent=[],requests=[];let seq=10,allowed=true,ownerProject='proj_owner',ownerDeleted=false,nested=false,sendFails=false,remoteProject='proj_remote';
 const bb={storage:{database:()=>db,migrate:(database,statements)=>statements.forEach(s=>database.exec(s))},sdk:{threads:{get:async({threadId})=>({id:threadId,projectId:ownerProject,deletedAt:ownerDeleted?'2026-01-01T00:00:00Z':null,archivedAt:null}),send:async x=>{sent.push(x);if(sendFails)throw Error('ambiguous transport timeout');return {delivery:'sent',messageSequence:42};}}}};
 const deps={configurations:async()=>({enabled:true,servers:[{...server,allowAgentReads:allowed}]}),exclusive:async()=>{},reads:{tail:async()=>({capability:'supported',events:[{seq}]}),status:async()=>({thread:{id:'thr_remote',projectId:remoteProject}})}};
 const bindings=createBindings(bb,deps);
 const completion={threadId:'thr_remote',seq:11,type:'turn/completed',data:{threadId:'thr_remote',status:'completed',providerThreadId:'provider_root'}};
 const start={threadId:'thr_remote',seq:9,type:'turn/started',data:{threadId:'thr_remote',providerThreadId:'provider_root'}};
 const request=async(_c,path,signal)=>{requests.push(path);signal.throwIfAborted();let body;
  if(path.includes('/events/wait'))body=completion;
  else if(path.includes('/events?'))body=[{...start,data:{...start.data,...(nested?{parentToolCallId:'tool_nested'}:{})}}];
  else body={id:'thr_remote',projectId:remoteProject,title:'Synthetic run',status:'idle'};
  return {status:200,bodyBase64:Buffer.from(JSON.stringify(body)).toString('base64')};};
 return {bb,db,bindings,remote,owner,other,sent,requests,request,setSeq:v=>seq=v,revoke:()=>allowed=false,moveOwner:()=>ownerProject='proj_other',deleteOwner:()=>ownerDeleted=true,moveRemote:()=>remoteProject='proj_other',nested:()=>nested=true,failSend:()=>sendFails=true};
}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
test('native owner context is mandatory and a second owner cannot detach a binding',async()=>{
 const f=fixture();await assert.rejects(f.bindings.attach({...remote,localOwnerThreadId:'thr_other'},f.owner));
 await f.bindings.attach(remote,f.owner);assert.equal((await f.bindings.list(f.owner)).bindings.length,1);
 assert.deepEqual(await f.bindings.detach(remote,f.other),{detached:false});
 assert.equal((await f.bindings.list(f.owner)).bindings.length,1);
 f.moveOwner();await assert.rejects(f.bindings.attach(remote,f.owner),/Current live local/);
 f.db.close();
});
test('one atomic event claim wins even when two callers present the same event',async()=>{
 const f=fixture();await f.bindings.attach(f.remote,f.owner);const b=f.bindings.rows()[0];
 assert.match(f.bindings.claim(b,11),/^[a-f0-9-]{36}$/);assert.equal(f.bindings.claim(b,11),false);
 assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM federation_notifications').get().n,1);f.db.close();
});
test('watcher stays idle, sends only root completion, and durable claim survives restart',async()=>{
 const f=fixture();const idle=createWatcher(f.bb,f.bindings,f.request,{intervalMs:5});await delay(20);assert.equal(f.requests.length,0);idle.dispose();
 await f.bindings.attach(f.remote,f.owner);
 const watcher=createWatcher(f.bb,f.bindings,f.request,{intervalMs:5});await delay(35);watcher.dispose();
 assert.equal(f.sent.length,1);assert.equal(f.sent[0].originPluginId,'federation-pilot');assert.equal(f.sent[0].threadId,'thr_owner');assert.equal(f.sent[0].mode,'queue-if-active');assert.ok(f.requests.every(p=>!p.includes('POST')));
 const loaded=createBindings(f.bb,{configurations:async()=>({enabled:true,servers:[server]}),exclusive:async()=>{},reads:{tail:async()=>({capability:'supported',events:[{seq:10}]})}});
 const next=createWatcher(f.bb,loaded,f.request,{intervalMs:5});await delay(20);next.dispose();assert.equal(f.sent.length,1);
 assert.equal(f.db.prepare('SELECT state FROM federation_notifications').get().state,'notified');
 const notice=f.db.prepare('SELECT nonce,delivery,messageSeq FROM federation_send_notices').get();
 assert.equal(notice.delivery,'sent');assert.equal(notice.messageSeq,42);assert.ok(f.sent[0].input[0].text.includes(notice.nonce));f.db.close();
});
test('revocation and nested completion never notify',async()=>{
 const f=fixture();await f.bindings.attach(f.remote,f.owner);f.revoke();const w=createWatcher(f.bb,f.bindings,f.request,{intervalMs:5});await delay(20);w.dispose();assert.equal(f.sent.length,0);f.db.close();
 const n=fixture();await n.bindings.attach(n.remote,n.owner);n.nested();const nested=createWatcher(n.bb,n.bindings,n.request,{intervalMs:5});await delay(20);nested.dispose();assert.equal(n.sent.length,0);n.db.close();
});
test('ambiguous local send is durable uncertain and a remote project move blocks notify',async()=>{
 const f=fixture();await f.bindings.attach(f.remote,f.owner);f.failSend();const w=createWatcher(f.bb,f.bindings,f.request,{intervalMs:5});await delay(20);w.dispose();assert.equal(f.sent.length,1);
 assert.equal(f.db.prepare('SELECT state FROM federation_notifications').get().state,'uncertain');
 const again=createWatcher(f.bb,f.bindings,f.request,{intervalMs:5});await delay(20);again.dispose();assert.equal(f.sent.length,1);f.db.close();
 const moved=fixture();await moved.bindings.attach(moved.remote,moved.owner);moved.moveRemote();const x=createWatcher(moved.bb,moved.bindings,moved.request,{intervalMs:5});await delay(20);x.dispose();assert.equal(moved.sent.length,0);moved.db.close();
});
test('confirmed unsupported event wait degrades without replay or a local send',async()=>{
 const f=fixture();await f.bindings.attach(f.remote,f.owner);
 const request=async(c,path,signal)=>path.includes('/events/wait')?{status:404,bodyBase64:''}:f.request(c,path,signal);
 const w=createWatcher(f.bb,f.bindings,request,{intervalMs:5});await delay(20);w.dispose();
 assert.equal(f.bindings.rows()[0].capability,'watch-unsupported');assert.equal(f.sent.length,0);f.db.close();
});
test('root completion after a distinct nested start is notified, nested completion is refused',async()=>{
 const f=fixture();await f.bindings.attach(f.remote,f.owner);
 const body=x=>({status:200,bodyBase64:Buffer.from(JSON.stringify(x)).toString('base64')});
 let provider='provider_root';
 const request=async(_c,path)=>path.includes('/events/wait')?body({threadId:'thr_remote',seq:11,type:'turn/completed',data:{threadId:'thr_remote',status:'completed',providerThreadId:provider}}):path.includes('/events?')?body([
  {threadId:'thr_remote',seq:10,type:'turn/started',data:{providerThreadId:'provider_nested',parentToolCallId:'tool_one'}},
  {threadId:'thr_remote',seq:9,type:'turn/started',data:{providerThreadId:'provider_root'}}
 ]):body({id:'thr_remote',projectId:'proj_remote',status:'idle',title:'Synthetic'});
 const w=createWatcher(f.bb,f.bindings,request,{intervalMs:5});await delay(30);w.dispose();assert.equal(f.sent.length,1);
 f.db.close();
 const n=fixture();await n.bindings.attach(n.remote,n.owner);provider='provider_nested';
 const v=createWatcher(n.bb,n.bindings,request,{intervalMs:5});await delay(30);v.dispose();assert.equal(n.sent.length,0);n.db.close();
});
test('detach and reattach invalidates a stale event claim and in-flight watcher',async()=>{
 const f=fixture();await f.bindings.attach(f.remote,f.owner);const stale=f.bindings.rows()[0];
 let release;const waiting=new Promise(resolve=>{release=resolve;});
 const body=x=>({status:200,bodyBase64:Buffer.from(JSON.stringify(x)).toString('base64')});
 const request=async(_c,path)=>path.includes('/events/wait')?waiting:path.includes('/events?')?body([{threadId:'thr_remote',seq:9,type:'turn/started',data:{providerThreadId:'provider_root'}}]):body({id:'thr_remote',projectId:'proj_remote',status:'idle',title:'Synthetic'});
 const watcher=createWatcher(f.bb,f.bindings,request,{intervalMs:5});await delay(15);
 await f.bindings.detach(f.remote,f.owner);f.setSeq(11);await f.bindings.attach(f.remote,f.owner);
 assert.notEqual(f.bindings.rows()[0].bindingEpoch,stale.bindingEpoch);
 assert.equal(f.bindings.claim(stale,11),false);
 release(body({threadId:'thr_remote',seq:11,type:'turn/completed',data:{threadId:'thr_remote',status:'completed',providerThreadId:'provider_root'}}));
 await delay(15);watcher.dispose();assert.equal(f.sent.length,0);f.db.close();
});
test('five bound remote groups all receive a request with maxConcurrent four',async()=>{
 const f=fixture();for(let i=0;i<5;i++)await f.bindings.attach({...f.remote,threadId:`thr_remote${i}`},f.owner);
 const seen=new Set();const request=async(_c,path)=>{
  if(path.includes('/events/wait')){seen.add(path.match(/threads\/(thr_[a-z0-9]+)/)[1]);await delay(8);return {status:204,bodyBase64:''};}
  throw Error('unexpected request');
 };
 const watcher=createWatcher(f.bb,f.bindings,request,{intervalMs:2,maxConcurrent:4});await delay(100);watcher.dispose();
 assert.equal(seen.size,5);f.db.close();
});
test('unknown tail baseline persists a disabled binding and performs no watch request',async()=>{
 const f=fixture();const disabled=createBindings(f.bb,{configurations:async()=>({enabled:true,servers:[server]}),exclusive:async()=>{},reads:{tail:async()=>({capability:'unknown',events:[]}),status:async()=>({thread:{id:'thr_remote',projectId:'proj_remote'}})}});
 const result=await disabled.attach(f.remote,f.owner);assert.equal(result.capability,'unknown');assert.equal(result.binding.watchCursor,0);
 const watcher=createWatcher(f.bb,disabled,f.request,{intervalMs:5});await delay(25);watcher.dispose();assert.equal(f.requests.length,0);assert.equal(f.sent.length,0);f.db.close();
});
test('ambiguous reused provider ID, failed nested turn and interrupted nested turn never notify',async()=>{
 for(const status of ['completed','failed','interrupted']){
  const f=fixture();await f.bindings.attach(f.remote,f.owner);
  const body=x=>({status:200,bodyBase64:Buffer.from(JSON.stringify(x)).toString('base64')});
  const request=async(_c,path)=>path.includes('/events/wait')?body({threadId:'thr_remote',seq:11,type:'turn/completed',data:{threadId:'thr_remote',status,providerThreadId:'provider_root'}}):path.includes('/events?')?body([
   {threadId:'thr_remote',seq:10,type:'turn/started',data:{providerThreadId:'provider_root',parentToolCallId:'tool_one'}},
   {threadId:'thr_remote',seq:9,type:'turn/started',data:{providerThreadId:'provider_root'}}
  ]):body({id:'thr_remote',projectId:'proj_remote',status:'idle',title:'Synthetic'});
  const watcher=createWatcher(f.bb,f.bindings,request,{intervalMs:5});await delay(25);watcher.dispose();assert.equal(f.sent.length,0,status);f.db.close();
 }
});
test('matching root failed and interrupted outcomes notify once each',async()=>{
 for(const status of ['failed','interrupted']){
  const f=fixture();await f.bindings.attach(f.remote,f.owner);
  const body=x=>({status:200,bodyBase64:Buffer.from(JSON.stringify(x)).toString('base64')});
  const request=async(_c,path)=>path.includes('/events/wait')?body({threadId:'thr_remote',seq:11,type:'turn/completed',data:{threadId:'thr_remote',status,providerThreadId:'provider_root'}}):path.includes('/events?')?body([{threadId:'thr_remote',seq:9,type:'turn/started',data:{providerThreadId:'provider_root'}}]):body({id:'thr_remote',projectId:'proj_remote',status:'idle',title:'Synthetic'});
  const watcher=createWatcher(f.bb,f.bindings,request,{intervalMs:5});await delay(25);watcher.dispose();assert.equal(f.sent.length,1,status);assert.match(f.sent[0].input[0].text,new RegExp(status));f.db.close();
 }
});
test('providerless failed root needs a unique root start and remote error status',async()=>{
 const f=fixture();await f.bindings.attach(f.remote,f.owner);
 const body=x=>({status:200,bodyBase64:Buffer.from(JSON.stringify(x)).toString('base64')});
 const request=async(_c,path)=>path.includes('/events/wait')?body({threadId:'thr_remote',seq:11,type:'turn/completed',data:{threadId:'thr_remote',status:'failed',providerThreadId:null}}):path.includes('/events?')?body([{threadId:'thr_remote',seq:9,type:'turn/started',data:{providerThreadId:null}}]):body({id:'thr_remote',projectId:'proj_remote',status:'error',title:'Synthetic'});
 const watcher=createWatcher(f.bb,f.bindings,request,{intervalMs:5});await delay(25);watcher.dispose();assert.equal(f.sent.length,1);f.db.close();
});
test('second and third root completions reuse one provider session and notify once each',async()=>{
 const f=fixture();await f.bindings.attach(f.remote,f.owner);
 const body=x=>({status:200,bodyBase64:Buffer.from(JSON.stringify(x)).toString('base64')});
 const starts=[5,13,23].map(seq=>({threadId:'thr_remote',seq,type:'turn/started',data:{threadId:'thr_remote',providerThreadId:'session_one'}}));
 const completions=[15,25].map(seq=>({threadId:'thr_remote',seq,type:'turn/completed',data:{threadId:'thr_remote',status:'completed',providerThreadId:'session_one'}}));
 const request=async(_c,path)=>{
  if(path.includes('/events/wait')){const after=Number(new URL(path,'http://remote.invalid').searchParams.get('afterSeq'));const event=completions.find(e=>e.seq>after);return event?body(event):{status:204,bodyBase64:''};}
  if(path.includes('/events?')){const before=Number(new URL(path,'http://remote.invalid').searchParams.get('beforeSeq'));return body(starts.filter(e=>e.seq<before).toReversed());}
  return body({id:'thr_remote',projectId:'proj_remote',status:'idle',title:'Synthetic'});
 };
 const watcher=createWatcher(f.bb,f.bindings,request,{intervalMs:5});
 try{for(let i=0;i<30&&f.sent.length<2;i++)await delay(10);assert.equal(f.sent.length,2);assert.deepEqual(f.sent.map(s=>s.input[0].text.match(/event seq (\d+)/)[1]),['15','25']);
  watcher.dispose();const restarted=createWatcher(f.bb,f.bindings,request,{intervalMs:5});await delay(25);restarted.dispose();assert.equal(f.sent.length,2);}
 finally{watcher.dispose();f.db.close();}
});
test('deleted local owner cannot receive a root completion',async()=>{
 const f=fixture();await f.bindings.attach(f.remote,f.owner);f.deleteOwner();
 const watcher=createWatcher(f.bb,f.bindings,f.request,{intervalMs:5});await delay(25);watcher.dispose();assert.equal(f.sent.length,0);f.db.close();
});
test('attach with alias passes only remote identity to real strict tail reader',async()=>{
 const f=fixture();const paths=[];
 const reads=createAgentReads({configurations:async()=>({enabled:true,servers:[server]}),exclusive:async()=>{},get:async(_c,path)=>{
  paths.push(path);if(!path.includes('/events?'))return {id:'thr_remote',projectId:'proj_remote',title:'Synthetic',status:'idle'};
  const q=new URL(path,'http://remote.invalid').searchParams;
  if(q.has('afterSeq'))return [];
  if(q.has('beforeSeq'))return [{threadId:'thr_remote',seq:1,type:'turn/started'}];
  return [{threadId:'thr_remote',seq:2,type:'turn/completed'},{threadId:'thr_remote',seq:1,type:'turn/started'}];
 }});
 const bindings=createBindings(f.bb,{configurations:async()=>({enabled:true,servers:[server]}),exclusive:async()=>{},reads});
 try{const result=await bindings.attach({...f.remote,alias:'Synthetic alias'},f.owner);assert.equal(result.binding.alias,'Synthetic alias');assert.equal(result.binding.capability,'supported');assert.equal(result.binding.watchCursor,2);assert.equal(paths.filter(p=>p.includes('/events?')).length,3);}
 finally{f.db.close();}
});

test('notification claim stores an origin barrier before local delivery, including on restart and uncertain delivery',async()=>{
 const f=fixture();try{
  await f.bindings.attach(f.remote,f.owner);
  const nonce=f.bindings.claim(f.bindings.rows()[0],11);
  assert.match(nonce,/^[a-f0-9-]{36}$/);
  assert.equal(f.db.prepare('select nonce from federation_send_barriers where ownerThreadId=?').get(f.owner.threadId).nonce,nonce);
  const barrier=()=>f.db.prepare('select nonce from federation_send_barriers where ownerThreadId=?').get(f.owner.threadId).nonce;
  f.bindings.outcome(f.bindings.rows()[0],11,'uncertain');
  await f.bindings.detach(f.remote,f.owner);
  assert.equal(barrier(),nonce);
 }finally{f.db.close();}
});
