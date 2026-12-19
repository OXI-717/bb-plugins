import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createAgentReads,OUTPUT_LIMIT,RemoteHttpError,registerAgentReads} from '../agent-read.ts';
import {parseServers} from '../configuration.ts';
function fixture(){
 const server={serverId:'alpha',label:'Alpha',projectId:'proj_alpha',bridgeHostId:'host_bridge',sshTarget:'remote-alpha',remotePort:38886,permissions:['list','read'],allowAgentReads:false,enabled:true};
 const cfg={enabled:true,servers:[server]},calls=[],checks=[];
 let detail={id:'thr_alpha',projectId:'proj_alpha',title:'Saved thread',status:'idle'};
 let events=[{threadId:'thr_alpha',seq:1,type:'user.message',data:{text:'Saved message'}},{threadId:'thr_alpha',seq:2,type:'agent.message',data:{text:'Saved answer'}}];
 let hook=()=>{},collision=null;
 const reads=createAgentReads({configurations:async()=>structuredClone(cfg),exclusive:async(c,ids)=>{checks.push(ids);if(collision&&ids.includes(collision))throw Error('collision');},get:async(c,path)=>{calls.push(path);await hook(path);const u=new URL(path,'http://remote.invalid');if(u.pathname==='/api/v1/threads')return [detail];if(u.pathname.endsWith('/output'))return {output:'Synthetic result'};if(u.pathname.endsWith('/events')){let page=events.filter(e=>u.searchParams.has('afterSeq')?e.seq>Number(u.searchParams.get('afterSeq')):e.seq<Number(u.searchParams.get('beforeSeq')??Number.MAX_SAFE_INTEGER));if(u.searchParams.get('order')==='desc')page=page.toReversed();return page.slice(0,Number(u.searchParams.get('limit')));}return detail;}});
 return {reads,cfg,server,calls,checks,enable(){server.allowAgentReads=true;},events(v){events=v},detail(v){detail=v},hook(v){hook=v},collision(v){collision=v}};
}
const scope={serverId:'alpha',projectId:'proj_alpha'},target={...scope,threadId:'thr_alpha'};
test('agent reads default off even with broad writes; discovery is safe and separate',async()=>{
 const h=fixture();assert.deepEqual(await h.reads.servers(),{servers:[]});await assert.rejects(h.reads.read(target),/not enabled/);assert.equal(h.calls.length,0);
 const {allowAgentReads,...oldServer}=h.server;
 assert.equal(parseServers(JSON.stringify([oldServer]),{})[0].allowAgentReads,false);
 assert.equal(parseServers('',oldServer)[0].allowAgentReads,false);
 h.enable();const servers=await h.reads.servers();assert.deepEqual(servers.servers[0],{...scope,label:'Alpha',permissions:['list','read']});assert.ok(!JSON.stringify(servers).includes('remote-alpha'));
 assert.equal((await h.reads.read(target)).events.length,2);assert.ok(h.calls.every(p=>p.startsWith('/api/v1/threads/')));
 h.calls.length=0;h.cfg.enabled=false;assert.deepEqual(await h.reads.servers(),{servers:[]});await assert.rejects(h.reads.list(scope));assert.equal(h.calls.length,0);
});
test('wrong or implicit scope, arbitrary paths, invalid page limits and personal project are refused before upstream',async()=>{
 const h=fixture();h.enable();
 for(const args of [{projectId:'proj_alpha',threadId:'thr_alpha'},{...target,serverId:'beta'},{...target,projectId:'proj_wrong'},{...target,projectId:'proj_personal'},{...target,path:'/send'},{...target,limit:101},{...target,afterSeq:-1}])await assert.rejects(h.reads.read(args));
 assert.equal(h.calls.length,0);
});
test('primary/other ownership failure and project moves never expose events',async()=>{
 const h=fixture();h.enable();h.collision('thr_alpha');await assert.rejects(h.reads.read(target));assert.equal(h.calls.length,0);
 h.collision(null);h.detail({id:'thr_alpha',projectId:'proj_other'});await assert.rejects(h.reads.read(target),/outside/);assert.ok(!h.calls.some(p=>p.includes('/events')));
 h.detail({id:'thr_alpha',projectId:'proj_alpha'});h.hook(path=>{if(path.includes('/events'))h.detail({id:'thr_alpha',projectId:'proj_other'});});await assert.rejects(h.reads.read(target),/outside/);
});
test('revocation, connection changes, cancellation and upstream errors stop the read without fallback',async()=>{
 for(const kind of ['revoke','connection','cancel','offline']){
  const h=fixture();h.enable();const abort=new AbortController();h.hook(()=>{if(kind==='revoke')h.server.allowAgentReads=false;if(kind==='connection')h.server.sshTarget='changed';if(kind==='cancel')abort.abort();if(kind==='offline')throw Error('offline');});
  await assert.rejects(h.reads.read(target,abort.signal));assert.equal(h.calls.length,1);
 }
});
test('bounded event pages preserve sequences and never silently skip oversized events',async()=>{
 const h=fixture();h.enable();const first=await h.reads.read({...target,limit:1});assert.equal(first.nextAfterSeq,1);assert.equal(first.mayHaveMore,true);
 const second=await h.reads.read({...target,afterSeq:first.nextAfterSeq,limit:1});assert.equal(second.events[0].seq,2);
 h.events([{threadId:'thr_alpha',seq:1,data:{text:'x'.repeat(OUTPUT_LIMIT)}}]);await assert.rejects(h.reads.read(target),/One event exceeds/);
 h.events([{threadId:'thr_alpha',seq:1,data:{text:'a'.repeat(150000)}},{threadId:'thr_alpha',seq:2,data:{text:'b'.repeat(150000)}}]);
 const page=await h.reads.read(target);assert.equal(page.events.length,1);assert.equal(page.nextAfterSeq,1);assert.equal(page.mayHaveMore,true);assert.ok(Buffer.byteLength(JSON.stringify(page))<=OUTPUT_LIMIT);
 h.events([{threadId:'thr_other',seq:1}]);await assert.rejects(h.reads.read(target),/identity/);
});
test('list is project bounded and primary collisions fail closed',async()=>{
 const h=fixture();h.enable();const list=await h.reads.list({...scope,limit:1,archived:true});assert.equal(list.threads[0].id,'thr_alpha');assert.equal(list.nextOffset,1);assert.match(h.calls[0],/archived=true/);
 h.collision('thr_alpha');await assert.rejects(h.reads.list(scope));h.collision(null);
 h.detail({id:'thr_alpha',projectId:'proj_other'});await assert.rejects(h.reads.list(scope),/Invalid scoped/);
});
test('descending tail uses latest rows and an exclusive beforeSeq cursor; legacy read stays ascending',async()=>{
 const h=fixture();h.enable();h.events(Array.from({length:50},(_,i)=>({threadId:'thr_alpha',seq:i+1,data:{text:'synthetic'}})));
 const page=await h.reads.tail({...target,limit:1});assert.deepEqual(page.events.map(e=>e.seq),[50]);assert.equal(page.nextBeforeSeq,50);assert.match(h.calls.find(p=>p.includes('/events')),/order=desc&limit=2/);
 const older=await h.reads.tail({...target,limit:3,beforeSeq:page.nextBeforeSeq});assert.deepEqual(older.events.map(e=>e.seq),[49,48,47]);
 const old=await h.reads.read({...target,limit:2});assert.deepEqual(old.events.map(e=>e.seq),[1,2]);assert.equal(old.nextAfterSeq,2);
 const output=await h.reads.output(target);assert.equal(output.output,'Synthetic result');
});
test('unsupported desc is explicit; 403, 5xx, malformed and ignored order never fall back',async()=>{
 const h=fixture();h.enable();h.hook(path=>{if(path.includes('/events'))throw new RemoteHttpError(400,path);});const unsupported=await h.reads.tail(target);assert.equal(unsupported.capability,'unsupported');assert.deepEqual(unsupported.events,[]);
 for(const status of [403,500]){const x=fixture();x.enable();x.hook(path=>{if(path.includes('/events'))throw new RemoteHttpError(status,path);});await assert.rejects(x.reads.tail(target),e=>e.status===status);}
 const bad=fixture();bad.enable();bad.events([{threadId:'thr_alpha',seq:2},{threadId:'thr_alpha',seq:1}]);await assert.rejects(bad.reads.tail(target),/descending event/);
 const wrong=fixture();wrong.enable();wrong.events([{threadId:'thr_other',seq:2}]);await assert.rejects(wrong.reads.tail(target),/identity/);
});
test('one-row earliest response is unknown and cannot establish an attach baseline',async()=>{
 const h=fixture();h.enable();h.events([{threadId:'thr_alpha',seq:1}]);
 const result=await h.reads.tail({...target,limit:1});
 assert.equal(result.capability,'unknown');assert.deepEqual(result.events,[]);assert.equal(result.nextBeforeSeq,null);
});
test('a server ignoring beforeSeq cannot claim descending capability',async()=>{
 const server={serverId:'alpha',projectId:'proj_alpha',bridgeHostId:'host_bridge',sshTarget:'synthetic',remotePort:38886,allowAgentReads:true,permissions:['list','read'],enabled:true};
 const paths=[];const reads=createAgentReads({configurations:async()=>({enabled:true,servers:[server]}),exclusive:async()=>{},get:async(_c,path)=>{
  paths.push(path);
  return path.includes('/events?')?[{threadId:'thr_alpha',seq:3},{threadId:'thr_alpha',seq:2}]:{id:'thr_alpha',projectId:'proj_alpha'};
 }});
 const result=await reads.tail({...target,limit:1});
 assert.equal(result.capability,'unknown');assert.deepEqual(result.events,[]);assert.equal(paths.filter(p=>p.includes('/events?')).length,2);
});
test('an old descending slice cannot masquerade as the latest baseline',async()=>{
 const server={serverId:'alpha',projectId:'proj_alpha',bridgeHostId:'host_bridge',sshTarget:'synthetic',remotePort:38886,allowAgentReads:true,permissions:['list','read'],enabled:true};
 const paths=[];const event=seq=>({threadId:'thr_alpha',seq});
 const reads=createAgentReads({configurations:async()=>({enabled:true,servers:[server]}),exclusive:async()=>{},get:async(_c,path)=>{
  paths.push(path);if(!path.includes('/events?'))return {id:'thr_alpha',projectId:'proj_alpha'};
  const u=new URL(path,'http://remote.invalid');if(u.searchParams.has('afterSeq'))return [event(3)];
  if(u.searchParams.has('beforeSeq'))return [event(1)];return [event(2),event(1)];
 }});
 const result=await reads.tail({...target,limit:1});assert.equal(result.capability,'unknown');assert.deepEqual(result.events,[]);
 assert.equal(paths.filter(p=>p.includes('/events?')).length,3);
});

function partFixture(){
 const h=fixture();h.enable();
 let cli;
 registerAgentReads({cli:{register:value=>{cli=value;}},agents:{registerTool(){},configure(){}}},h.reads);
 const abort=new AbortController();
 const part=(index,limit=1)=>cli.run(['read','--server-id','alpha','--project-id','proj_alpha',
  '--thread-id','thr_alpha','--after-seq','7','--limit',String(limit),'--event-part',String(index),'--json'],{signal:abort.signal});
 return {...h,part,abort};
}

test('CLI parts reconstruct exactly the first event across a UTF-8 boundary without returning a cursor',async()=>{
 const h=partFixture(),size=180*1024;
 const row={threadId:'thr_alpha',seq:42,data:{text:''}};
 const prefix=JSON.stringify(row).indexOf('""')+1;
 row.data.text='x'.repeat(size-prefix-1)+'🌐'.repeat(25000);
 h.events([{threadId:'thr_alpha',seq:7},row,{threadId:'thr_alpha',seq:43}]);
 await assert.rejects(h.reads.read({...target,afterSeq:7,limit:1}),e=>e.code==='federation_event_too_large');
 await assert.rejects(h.reads.read({...target,afterSeq:7,limit:1,eventPart:0}));
 const raw=Buffer.from(JSON.stringify(row)),sha256=createHash('sha256').update(raw).digest('hex');
 const chunks=[];
 for(const part of [0,1]){
  const result=await h.part(part);
  assert.equal(result.exitCode,0);assert.ok(Buffer.byteLength(result.stdout)<=OUTPUT_LIMIT);
  const {base64,...metadata}=JSON.parse(result.stdout);
  assert.deepEqual(metadata,{source:target,thread:{id:target.threadId,projectId:scope.projectId},afterSeq:7,part,totalBytes:raw.length,sha256});
  chunks.push(Buffer.from(base64,'base64'));
 }
 assert.equal(chunks[0].length,size);assert.ok(Buffer.concat(chunks).equals(raw));
 assert.notEqual((await h.part(2)).exitCode,0);
});

test('CLI parts require a single event and reject bad indices, absent events and oversized inputs',async()=>{
 const h=partFixture();
 for(const index of [-1,0.5,23])assert.notEqual((await h.part(index)).exitCode,0);
 assert.notEqual((await h.part(0,2)).exitCode,0);assert.equal(h.calls.length,0);
 assert.notEqual((await h.part(0)).exitCode,0);
 const row={threadId:'thr_alpha',seq:8};h.events([row]);
 const small=await h.part(0);assert.equal(small.exitCode,0);
 assert.equal(Buffer.from(JSON.parse(small.stdout).base64,'base64').toString(),JSON.stringify(row));
 h.events([{...row,data:'x'.repeat(4*1024*1024)}]);
 assert.notEqual((await h.part(0)).exitCode,0);
});

test('each part rechecks scope and permission, even after the event GET',async()=>{
 for(const mode of ['move','revoke','collision','abort']){
  const h=partFixture();h.events([{threadId:'thr_alpha',seq:42,data:'x'.repeat(OUTPUT_LIMIT)}]);
  assert.equal((await h.part(0)).exitCode,0);
  h.hook(path=>{
   if(!path.includes('/events'))return;
   if(mode==='move')h.detail({id:'thr_alpha',projectId:'proj_other'});
   if(mode==='revoke')h.server.allowAgentReads=false;
   if(mode==='collision')h.collision('thr_alpha');
   if(mode==='abort')h.abort.abort();
  });
  const denied=await h.part(1);
  assert.notEqual(denied.exitCode,0);assert.ok(!denied.stdout?.includes('base64'));
 }
});
