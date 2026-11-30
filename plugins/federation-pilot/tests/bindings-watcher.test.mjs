import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createBindings} from '../bindings.ts';
import {createWatcher} from '../watcher.ts';

const server={serverId:'remote',projectId:'proj_remote',bridgeHostId:'host_bridge',sshTarget:'synthetic-bridge',remotePort:38886,label:'Synthetic',allowAgentReads:true,allowWrites:true,enabled:true};
const remote={serverId:'remote',projectId:'proj_remote',threadId:'thr_remote'};
const owner={threadId:'thr_owner',projectId:'proj_owner'};
const other={threadId:'thr_other',projectId:'proj_owner'};
function fixture(){
 const db=new DatabaseSync(':memory:');db.transaction=fn=>(...args)=>{db.exec('BEGIN IMMEDIATE');try{const value=fn(...args);db.exec('COMMIT');return value;}catch(e){db.exec('ROLLBACK');throw e;}};
 const sent=[],requests=[];let seq=10,allowed=true,ownerProject='proj_owner',nested=false,sendFails=false,remoteProject='proj_remote';
 const bb={storage:{database:()=>db,migrate:(database,statements)=>statements.forEach(s=>database.exec(s))},sdk:{threads:{get:async({threadId})=>({id:threadId,projectId:ownerProject,deletedAt:null,archivedAt:null}),send:async x=>{sent.push(x);if(sendFails)throw Error('ambiguous transport timeout');return {delivery:'sent'};}}}};
 const deps={configurations:async()=>({enabled:true,servers:[{...server,allowAgentReads:allowed}]}),exclusive:async()=>{},reads:{tail:async()=>({capability:'supported',events:[{seq}]}),status:async()=>({thread:{id:'thr_remote',projectId:remoteProject}})}};
 const bindings=createBindings(bb,deps);
 const completion={threadId:'thr_remote',seq:11,type:'turn/completed',data:{threadId:'thr_remote',status:'completed',providerThreadId:'provider_root'}};
 const start={threadId:'thr_remote',seq:9,type:'turn/started',data:{threadId:'thr_remote',providerThreadId:'provider_root'}};
 const request=async(_c,path,signal)=>{requests.push(path);signal.throwIfAborted();let body;
  if(path.includes('/events/wait'))body=completion;
  else if(path.includes('/events?'))body=[{...start,data:{...start.data,...(nested?{parentToolCallId:'tool_nested'}:{})}}];
  else body={id:'thr_remote',projectId:remoteProject,title:'Synthetic run',status:'idle'};
  return {status:200,bodyBase64:Buffer.from(JSON.stringify(body)).toString('base64')};};
 return {bb,db,bindings,remote,owner,other,sent,requests,request,setSeq:v=>seq=v,revoke:()=>allowed=false,moveOwner:()=>ownerProject='proj_other',moveRemote:()=>remoteProject='proj_other',nested:()=>nested=true,failSend:()=>sendFails=true};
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
 assert.equal(f.bindings.claim(b,11),true);assert.equal(f.bindings.claim(b,11),false);
 assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM federation_notifications').get().n,1);f.db.close();
});
test('watcher stays idle, sends only root completion, and durable claim survives restart',async()=>{
 const f=fixture();const idle=createWatcher(f.bb,f.bindings,f.request,{intervalMs:5});await delay(20);assert.equal(f.requests.length,0);idle.dispose();
 await f.bindings.attach(f.remote,f.owner);
 const watcher=createWatcher(f.bb,f.bindings,f.request,{intervalMs:5});await delay(35);watcher.dispose();
 assert.equal(f.sent.length,1);assert.equal(f.sent[0].threadId,'thr_owner');assert.equal(f.sent[0].mode,'queue-if-active');assert.ok(f.requests.every(p=>!p.includes('POST')));
 const loaded=createBindings(f.bb,{configurations:async()=>({enabled:true,servers:[server]}),exclusive:async()=>{},reads:{tail:async()=>({capability:'supported',events:[{seq:10}]})}});
 const next=createWatcher(f.bb,loaded,f.request,{intervalMs:5});await delay(20);next.dispose();assert.equal(f.sent.length,1);
 assert.equal(f.db.prepare('SELECT state FROM federation_notifications').get().state,'notified');f.db.close();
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
