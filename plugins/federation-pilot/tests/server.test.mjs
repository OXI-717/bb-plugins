import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../server.ts';
import {createBindings} from '../bindings.ts';
import {parseServers} from '../configuration.ts';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

// Model the persistent statement-by-index contract of BB's storage.migrate.
function migrate(db, statements) {
 db.exec('CREATE TABLE IF NOT EXISTS fixture_migrations (idx INTEGER PRIMARY KEY, statement TEXT NOT NULL)');
 for (const [index, statement] of statements.entries()) {
  const prior = db.prepare('SELECT statement FROM fixture_migrations WHERE idx=?').get(index);
  if (prior) {
   if (prior.statement !== statement) throw Error(`migration ${index} does not match the recorded statement`);
   continue;
  }
  db.exec(statement);
  db.prepare('INSERT INTO fixture_migrations VALUES (?, ?)').run(index, statement);
 }
}

function harness(store=new Map(),filename=':memory:'){
 const remotes=[{serverId:'alpha',label:'Alpha',projectId:'proj_alpha',bridgeHostId:'host_bridge',sshTarget:'remote-alpha',remotePort:38886,allowWrites:true},{serverId:'beta',label:'Beta',projectId:'proj_beta',bridgeHostId:'host_bridge',sshTarget:'remote-beta',remotePort:38886,allowWrites:true}];
 const config={enabled:true,servers:JSON.stringify(remotes)};
 let rpc;const stops=[],approvals=[],sends=[];let sendResponse=()=>({delivery:'sent'}),settingsChanged=()=>{},tailSupported=false,readOrigin=threadId=>rootEvents(threadId);let approvalResponse=()=>{throw Error('Native approval unavailable');};let stopResponse=()=>({acknowledged:true}), remoteStatus='active',ownerStatus='active';
 const calls=[],routes=new Map(),signals=new Map(),sockets=new Map(),tools=new Map(),warnings=[],infos=[];let dispose,cli,configureAgent;
 const primaryIds=new Set(),primaryErrors=new Map(),remoteIds={alpha:new Set(['proj_alpha','thr_alpha','thr_relay','env_alpha']),beta:new Set(['proj_beta','thr_beta'])};
 const failures=new Map(),moved=new Set();let generation=0,onProbe=()=>{},onRemoteRequest=()=>{},onOwnerGet=()=>{},ownerFields={},listRows=null;
 const get=async args=>{if(args.hostId==='host_bridge')return {id:args.hostId,status:'connected'};const id=Object.values(args)[0];if(id==='thr_owner'||id==='thr_fresh'){await onOwnerGet();return {id,projectId:'proj_owner',deletedAt:null,archivedAt:null,parentThreadId:null,status:ownerStatus,...ownerFields};}if(primaryErrors.has(id))throw primaryErrors.get(id);if(primaryIds.has(id))return {id};throw Object.assign(Error('not found'),{status:404});};
 const db=new DatabaseSync(filename);db.transaction=fn=>(...args)=>{db.exec('BEGIN IMMEDIATE');try{const result=fn(...args);db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
 const bb={ui:{requestInput:async(request,options)=>{approvals.push({request,options});return approvalResponse(request);}},rpc:{register:(_contract,handlers)=>{rpc=handlers;}},cli:{register:value=>cli=value},agents:{registerTool:value=>tools.set(value.name,value),configure:fn=>{configureAgent=fn;}},storage:{kv:{get:async key=>store.get(key),set:async(key,value)=>{store.set(key,value)},delete:async key=>store.delete(key)},database:()=>db,migrate},settings:{define:()=>({get:async()=>config,onChange:fn=>{settingsChanged=fn;}})},sdk:Object.fromEntries(['threads','projects','hosts','environments'].map(k=>[k,k==='threads'?{get,events:{list:async({threadId,types})=>(await readOrigin(threadId)).filter(row=>types.includes(row.type))}}:{get}])),log:{warn:msg=>warnings.push(msg),info:msg=>infos.push(msg)},onDispose:fn=>dispose=fn,
  hosts:{experimental_client:()=>({experimental_onSignal:(k,fn)=>signals.set(k,fn),experimental_onWorkerExit:()=>{},call:async(method,input)=>{
   calls.push({method,...input});
   if(method==='sendMessage'){sends.push(input);return sendResponse(input);}
   if(method==='stop'){stops.push(input);return stopResponse();}
   if(method==='imageUpload')return {status:201,contentType:'application/json',bodyBase64:Buffer.from(JSON.stringify({type:'localImage',sourceProjectId:input.projectId,path:'image.png',name:'image.png',mimeType:input.mimeType,sizeBytes:Buffer.from(input.bytesBase64,'base64').length})).toString('base64')};
   if(method!=='request')return {ok:true,id:input.id};const peer=input.sshTarget.split('-')[1];
   if(input.path==='/api/v1/projects/proj_'+peer)await onProbe();
   await onRemoteRequest(peer,input.path);
   if(failures.has(peer))throw Error(failures.get(peer));let result,status=200;
   if(input.path==='/api/v1/sidebar-bootstrap')result={projects:[{id:`proj_${peer}`,name:peer,threads:moved.has(`thr_${peer}`)?[]:[{id:`thr_${peer}`,projectId:`proj_${peer}`,title:`generation ${generation}`}]}]};
   else if(input.method==='GET'&&input.path.startsWith('/api/v1/threads?'))result=listRows??[{id:`thr_${peer}`,projectId:`proj_${peer}`,title:'Saved thread'}];
   else if(input.method==='GET'&&input.path.includes('/events/wait?')){status=204;result=null;}
   else if(input.method==='GET'&&input.path.includes('/events?')){
    const event=seq=>({threadId:`thr_${peer}`,seq,type:'user.message',data:{text:'Saved message'}});
    if(tailSupported){
     const q=new URL(input.path,'http://fixture.invalid').searchParams;
     result=q.has('afterSeq')?[]:q.has('beforeSeq')?[event(1)]:[event(2),event(1)];
    }else result=[event(1)];
   }
   else if(input.method==='POST'&&input.path==='/api/v1/threads'){result={id:`thr_new${peer}`,projectId:`proj_${peer}`};remoteIds[peer].add(result.id);}
   else if(input.method==='POST'){result={ok:true};}
   else {const id=input.path.split('/').at(-1);if(remoteIds[peer].has(id))result={id,projectId:moved.has(id)?"proj_outside":`proj_${peer}`,deletedAt:null,archivedAt:null,status:remoteStatus};else {status=404;result={error:'not found'};}}
   return {status,bodyBase64:Buffer.from(JSON.stringify(result)).toString('base64'),contentType:'application/json'};
  }})},http:{route:(m,p,fn)=>routes.set(`${m} ${p}`,fn),experimental_websocket:(p,fn)=>sockets.set(p,fn)}};
 plugin(bb);
 // As from the BB page: the browser adds `Origin`.
 async function request(path,body,method='POST',headers={origin:'http://primary.invalid'}){
  const url=`http://primary.invalid${path}`;
  return routes.get(`${method} ${path}`)({req:{json:async()=>body,url,raw:new Request(url,{method,headers:{...headers,...(method==='POST'?{'content-type':'application/json'}:{})},...(method==='POST'?{body:JSON.stringify(body)}:{})})},json:(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}})});
 }
 async function uiRequest(method,path,body,contentType='application/json'){
  const url=new URL(path,'http://primary.invalid');
  const raw=body===undefined?'':JSON.stringify(body);
  return routes.get(`${method} ${url.pathname}`)({req:{query:name=>url.searchParams.get(name),header:name=>name==='content-type'?contentType:null,text:async()=>raw},json:(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}})});
 }
 return {bb,db,rpc:()=>rpc,stops,sends,approvals,warnings,infos,agentTools:()=>configureAgent().tools,setOrigin:fn=>readOrigin=fn,setSendResponse:fn=>sendResponse=fn,setTailSupported:()=>tailSupported=true,settingsChanged:()=>settingsChanged(),setApprovalResponse:fn=>approvalResponse=fn,setStopResponse:fn=>stopResponse=fn,setRemoteStatus:s=>remoteStatus=s,setOwnerStatus:s=>ownerStatus=s,setProbe:fn=>onProbe=fn,setRemoteRequest:fn=>onRemoteRequest=fn,setOwnerGet:fn=>onOwnerGet=fn,setOwnerFields:fields=>ownerFields=fields,setListRows:rows=>listRows=rows,config,calls,moved,primaryIds,primaryErrors,remoteIds,failures,signals,sockets,remotes,request,uiRequest,tools,cli,dispose:async()=>{await dispose();db.close();},next:()=>generation++};
}
test('UI detach preserves a binding when read permission is revoked before DELETE',async()=>{
 const h=harness();try{
  h.remotes[0].allowAgentReads=true;h.config.servers=JSON.stringify(h.remotes);
  const input={ownerThreadId:'thr_owner',ownerProjectId:'proj_owner',serverId:'alpha',projectId:'proj_alpha',threadId:'thr_alpha'};
  assert.equal((await h.uiRequest('POST','/attach',input)).status,200);
  let gets=0;h.setOwnerGet(()=>{if(++gets===2){h.remotes[0].allowAgentReads=false;h.config.servers=JSON.stringify(h.remotes);}});
  assert.notEqual((await h.uiRequest('POST','/detach',input)).status,200);
  h.remotes[0].allowAgentReads=true;h.config.servers=JSON.stringify(h.remotes);
  assert.equal((await(await h.uiRequest('GET','/attached?threadId=thr_owner&projectId=proj_owner')).json()).bindings.length,1);
  assert.ok(h.calls.every(c=>c.method!=='POST'));
 }finally{await h.dispose();}
});
test('attached response hides rows when read permission disappears at final owner check',async()=>{
 const h=harness();try{
  h.remotes[0].allowAgentReads=true;h.config.servers=JSON.stringify(h.remotes);
  const input={ownerThreadId:'thr_owner',ownerProjectId:'proj_owner',serverId:'alpha',projectId:'proj_alpha',threadId:'thr_alpha'};
  assert.equal((await h.uiRequest('POST','/attach',input)).status,200);
  let gets=0;h.setOwnerGet(()=>{if(++gets===3){h.remotes[0].allowAgentReads=false;h.config.servers=JSON.stringify(h.remotes);}});
  const result=await(await h.uiRequest('GET','/attached?threadId=thr_owner&projectId=proj_owner')).json();
  assert.deepEqual(result,{bindings:[],eligible:false});
 }finally{await h.dispose();}
});
test('candidate continuation accepts read API offsets and terminates at its upper bound',async()=>{
 const h=harness();try{
  h.remotes[0].allowAgentReads=true;h.config.servers=JSON.stringify(h.remotes);
  h.setListRows(Array.from({length:25},(_,i)=>({id:`thr_page${i}`,projectId:'proj_alpha',title:`Page ${i}`})));
  const owner='ownerThreadId=thr_owner&ownerProjectId=proj_owner&serverId=alpha';
  const next=await(await h.uiRequest('GET',`/candidates?${owner}&offset=1000`)).json();
  assert.equal(next.nextOffset,1025);
  assert.equal((await h.uiRequest('GET',`/candidates?${owner}&offset=${next.nextOffset}`)).status,200);
  const end=await(await h.uiRequest('GET',`/candidates?${owner}&offset=1000000`)).json();
  assert.equal(end.nextOffset,null);assert.equal(end.limitReached,true);
  assert.equal((await h.uiRequest('GET',`/candidates?${owner}&offset=1000001`)).status,400);
 }finally{await h.dispose();}
});
test('candidates refuse old rows after a same-ID connection change during final owner lookup',async()=>{
 for(const [field,value] of [['sshTarget','remote-replacement'],['bridgeHostId','host_replacement'],['remotePort',39999]]){
  const h=harness();try{
   h.remotes[0].allowAgentReads=true;h.config.servers=JSON.stringify(h.remotes);
   let gets=0;h.setOwnerGet(()=>{if(++gets===2){h.remotes[0][field]=value;h.config.servers=JSON.stringify(h.remotes);}});
   const response=await h.uiRequest('GET','/candidates?ownerThreadId=thr_owner&ownerProjectId=proj_owner&serverId=alpha&offset=0');
   const data=await response.json();
   assert.equal(response.status,409,`${field} changed after the read`);
   assert.equal(data.threads?.length??0,0);
   assert.ok(h.calls.every(c=>c.method!=='POST'));
  }finally{await h.dispose();}
 }
});
test('registered UI routes require a real local owner and scoped read permission; attach and detach never POST remotely',async()=>{
 const h=harness();try{
  const owner='ownerThreadId=thr_owner&ownerProjectId=proj_owner';
  const input={ownerThreadId:'thr_owner',ownerProjectId:'proj_owner',serverId:'alpha',projectId:'proj_alpha',threadId:'thr_alpha'};
  assert.equal((await h.uiRequest('GET',`/candidates?${owner}`)).status,200);
  assert.equal((await h.uiRequest('POST','/attach',input)).status,403);
  h.remotes[0].allowAgentReads=true;h.config.servers=JSON.stringify(h.remotes);
  assert.equal((await h.uiRequest('POST','/attach',{...input,ownerThreadId:'thr_remote'})).status,503);
  assert.equal((await h.uiRequest('POST','/attach',{...input,ownerProjectId:'proj_wrong'})).status,403);
  assert.equal((await h.uiRequest('POST','/attach',input,'text/plain')).status,415);
  const candidates=await(await h.uiRequest('GET',`/candidates?${owner}&serverId=alpha&offset=0`)).json();
  assert.equal(candidates.threads[0].threadId,'thr_alpha');
  const searched=await(await h.uiRequest('GET',`/candidates?${owner}&serverId=alpha&offset=0&q=Saved`)).json();
  assert.equal(searched.threads[0].title,'Saved thread');
  assert.equal((await h.uiRequest('GET',`/candidates?${owner}&serverId=alpha&offset=0&q=${'x'.repeat(81)}`)).status,400);
  const attached=await h.uiRequest('POST','/attach',input);assert.equal(attached.status,200);
  const listed=await(await h.uiRequest('GET','/attached?threadId=thr_owner&projectId=proj_owner')).json();
  assert.equal(listed.eligible,true);assert.equal(listed.bindings.length,1);
  assert.equal((await h.uiRequest('POST','/detach',input)).status,200);
  assert.equal((await(await h.uiRequest('GET','/attached?threadId=thr_owner&projectId=proj_owner')).json()).bindings.length,0);
  assert.ok(h.calls.every(c=>c.method==='GET'||c.method==='connect'||c.method==='reconcile'),'UI route did not send a remote mutation');
 }finally{await h.dispose();}
});
const send=(id='thr_alpha')=>({serverId:'alpha',method:'POST',path:`/api/v1/threads/${id}/send`,body:'{"input":"private text"}'});

test('no general HTTP endpoint can forward a remote write',async()=>{
 const h=harness();try{
  h.remotes[0].permissions=['list','read','send','stop','spawn','archive'];h.config.servers=JSON.stringify(h.remotes);
  for(const path of ['/api/v1/threads/thr_alpha/send','/api/v1/threads/thr_alpha/stop','/api/v1/threads/thr_alpha/settings','/api/v1/threads/thr_alpha/interactions/id/resolve','/api/v1/threads']){
   assert.equal((await h.request('/proxy',{...send(),path})).status,403);
  }
  assert.equal((await h.request('/image-upload',{serverId:'alpha',projectId:'proj_alpha'})).status,403);
  assert.deepEqual(h.calls,[]);
 }finally{await h.dispose();}
});
test('the read proxy still refuses provider CLI and machine management routes of a remote machine',async()=>{
 const h=harness();try{
  h.remotes[0].permissions=['list','read','send','stop','spawn','archive'];h.config.servers=JSON.stringify(h.remotes);
  const routes=['provider-clis/status','provider-clis/status?refresh=true','provider-clis/install-jobs','provider-clis/install-jobs/job_one','enrollment-command','retry-update'];
  for(const [method,route] of [...routes.map(route=>['GET',route]),['HEAD','provider-clis/status'],['POST','provider-clis/install'],['POST','provider-clis/install-jobs']]){
   const response=await h.request('/proxy',{serverId:'alpha',method,path:`/api/v1/hosts/host_alpha/${route}`,body:method==='POST'?'{}':null});
   assert.equal(response.status,403,`${method} ${route}`);assert.equal((await response.json()).error.code,'federation_scope');
  }
  assert.deepEqual(h.calls,[]);
 }finally{await h.dispose();}
});
test('fresh list is never stale and a newly visible thread can be subscribed',async()=>{
 const h=harness();try{
  const envelope={serverId:'alpha',method:'GET',path:'/api/v1/sidebar-bootstrap',body:null};const first=await(await h.request('/proxy',envelope)).json();h.next();const next=await(await h.request('/proxy',envelope)).json();assert.notEqual(first.projects[0].threads[0].title,next.projects[0].threads[0].title);
  h.remoteIds.alpha.add('thr_newalpha');
  const ws={readyState:1,sent:[],send(s){this.sent.push(JSON.parse(s))},close(){this.readyState=3}};
  const handlers=h.sockets.get('/remote-ws')({url:new URL('http://primary.invalid/remote-ws?serverId=alpha'),headers:new Headers({origin:'http://primary.invalid'})});await handlers.onOpen(ws);
  await handlers.onMessage(ws,JSON.stringify({type:'subscribe',target:{kind:'thread-detail',threadId:'thr_newalpha'}}));assert.ok(h.calls.some(c=>c.method==='send'&&JSON.parse(c.data).target?.threadId==='thr_newalpha'));
  const conn=h.calls.find(c=>c.method==='connect');h.signals.get('frame')({hostId:'host_bridge',payload:{id:conn.id,data:JSON.stringify({type:'changed',entity:'thread',id:'thr_private',metadata:{projectId:'proj_alpha'}})}});
  assert.equal(ws.sent.at(-1).entity,'project');assert.equal(ws.sent.at(-1).id,'proj_alpha');await handlers.onClose();
 }finally{await h.dispose();}
});
test('a direct read follows allowAgentReads, the BB page reads as before',async()=>{
 const h=harness();try{
  const allow=value=>{h.remotes[0].allowAgentReads=value;h.config.servers=JSON.stringify(h.remotes);};
  const open=async headers=>{
   const ws={readyState:1,sent:[],send(s){this.sent.push(JSON.parse(s))},close(){this.readyState=3}};
   const handlers=h.sockets.get('/remote-ws')({url:new URL('http://primary.invalid/remote-ws?serverId=alpha'),headers:new Headers(headers)});
   await handlers.onOpen(ws);const connected=ws.readyState===1;await handlers.onClose();return connected;
  };
  const list={serverId:'alpha',method:'GET',path:'/api/v1/sidebar-bootstrap',body:null};
  for(const envelope of [detail(),list]){
   const refused=await h.request('/proxy',envelope,'POST',{});
   assert.equal(refused.status,403);assert.equal((await refused.json()).error.code,'federation_read_denied');
  }
  assert.equal(await open({}),false);assert.deepEqual(h.calls,[],'nothing reaches the remote server');
  for(const headers of [{origin:'http://primary.invalid'},{'sec-fetch-site':'same-origin'},{referer:'http://primary.invalid/'}])
   assert.equal((await h.request('/proxy',detail(),'POST',headers)).status,200);
  assert.equal(await open({origin:'http://primary.invalid'}),true);
  allow(true);
  assert.equal((await h.request('/proxy',detail(),'POST',{})).status,200);assert.equal(await open({}),true);
 }finally{await h.dispose();}
});
test('the handoff source serves other plugins, and direct callers with allowAgentReads',async()=>{
 const h=harness();try{
  const input={serverId:'alpha',projectId:'proj_alpha',threadId:'thr_alpha'};
  const read=context=>h.rpc().handoffSource(input,context);
  for(const context of [undefined,{},{experimental_caller:{kind:'client'}}])await assert.rejects(()=>read(context),/not enabled/);
  assert.deepEqual(h.calls,[]);
  assert.equal((await read({experimental_caller:{kind:'plugin',pluginId:'example'}})).thread.id,'thr_alpha');
  h.remotes[0].allowAgentReads=true;h.config.servers=JSON.stringify(h.remotes);
  assert.equal((await read({experimental_caller:{kind:'client'}})).thread.id,'thr_alpha');
 }finally{await h.dispose();}
});
const detail=(id='thr_alpha')=>({serverId:'alpha',method:'GET',path:`/api/v1/threads/${id}`,body:null});
test('configuration endpoint omits credentials and removed remote is rejected',async()=>{
 const h=harness();try{const c=await(await h.request('/config',null,'GET')).json();assert.equal(c.servers.length,2);assert.ok(!JSON.stringify(c).includes('sshTarget'));h.config.servers='[]';assert.equal((await h.request('/proxy',detail())).status,503);assert.equal(h.calls.length,0);}finally{await h.dispose();}
});
test('verified remote requests survive neighboring outage; new IDs remain fail closed',async()=>{
 const h=harness();try{
  assert.equal((await h.request('/proxy',detail())).status,200);h.failures.set('beta','offline');h.calls.length=0;
  assert.equal((await h.request('/proxy',detail())).status,200);assert.ok(!h.calls.some(c=>c.sshTarget==='remote-beta'));
  h.calls.length=0;assert.equal((await h.request('/proxy',detail('thr_unknown'))).status,503);assert.ok(!h.calls.some(c=>c.body));
  h.primaryIds.add('thr_alpha');h.calls.length=0;assert.equal((await h.request('/proxy',detail())).status,409);assert.ok(!h.calls.some(c=>c.body),'primary ownership remains checked even when remote owner cached');
 }finally{await h.dispose();}
});
test('verified owners survive restart and label and unrelated settings without contacting offline neighbors',async()=>{
 const store=new Map();const first=harness(store);
 try{assert.equal((await first.request('/proxy',detail())).status,200);}finally{await first.dispose();}
 const second=harness(store);try{
  second.failures.set('beta','offline');second.remotes[0].label='Renamed';second.config.servers=JSON.stringify(second.remotes);
  assert.equal((await second.request('/proxy',detail())).status,200);assert.ok(!second.calls.some(c=>c.sshTarget==='remote-beta'));
  second.remotes[0].permissions=['list'];second.config.servers=JSON.stringify(second.remotes);second.calls.length=0;
  assert.equal((await second.request('/proxy',detail())).status,403);assert.ok(!second.calls.some(c=>c.sshTarget==='remote-beta'));
 }finally{await second.dispose();}
});

test('thread moved outside configured project loses authorization after fresh inventory',async()=>{
 const h=harness();try{
  assert.equal((await h.request('/proxy',detail())).status,200);
  h.moved.add('thr_alpha');
  assert.equal((await h.request('/proxy',{serverId:'alpha',method:'GET',path:'/api/v1/sidebar-bootstrap',body:null})).status,200);
  h.calls.length=0;const response=await h.request('/proxy',detail());
  assert.equal(response.status,503);assert.ok(!h.calls.some(c=>c.body),'moved thread remains outside scope');
 }finally{await h.dispose();}
});

test('agent configuration exposes the registered federation write tools',async()=>{
 const h=harness();
 try{
  const configured=h.agentTools();
  assert.ok(configured.includes('federation_send'));
  assert.ok(configured.includes('federation_stop'));
  assert.deepEqual([...configured].sort(),[...h.tools.keys()].sort());
 }finally{await h.dispose();}
});

test('registered agent CLI and tools use explicit read permission and GETs only',async()=>{
 const h=harness(),ctx={signal:new AbortController().signal,threadId:'thr_local',projectId:'proj_local'};
 try{
  const tool=h.tools.get('federation_read_thread');assert.ok(tool);assert.equal(h.tools.has('federation_send'),true);
  assert.equal((await tool.execute({serverId:'alpha',projectId:'proj_alpha',threadId:'thr_alpha'},ctx)).isError,true);assert.equal(h.calls.length,0);
  h.remotes[0].allowAgentReads=true;h.config.servers=JSON.stringify(h.remotes);
  const result=JSON.parse(await tool.execute({serverId:'alpha',projectId:'proj_alpha',threadId:'thr_alpha'},ctx));assert.equal(result.source.serverId,'alpha');assert.equal(result.events[0].data.text,'Saved message');
  const cli=await h.cli.run(['list','--server-id','alpha','--project-id','proj_alpha','--json'],ctx);assert.equal(cli.exitCode,0);assert.equal(JSON.parse(cli.stdout).threads[0].id,'thr_alpha');
  const read=await h.cli.run(['read','--server-id','alpha','--project-id','proj_alpha','--thread-id','thr_alpha','--json'],ctx);assert.equal(read.exitCode,0);assert.equal(JSON.parse(read.stdout).events[0].seq,1);
  const invalid=await h.cli.run(['read','--server-id','alpha','--project-id','proj_alpha','--thread-id','thr_alpha','--limit','101'],ctx);assert.notEqual(invalid.exitCode,0);
  assert.ok(h.calls.every(c=>c.method==='GET'&&c.body===null));
  h.calls.length=0;h.primaryIds.add('thr_alpha');assert.equal((await tool.execute({serverId:'alpha',projectId:'proj_alpha',threadId:'thr_alpha'},ctx)).isError,true);assert.ok(!h.calls.some(c=>c.path.includes('/events')));
 }finally{await h.dispose();}
});

test('actual upstream blocks config changed during the awaited probe',async()=>{
 for(const field of ['permissions','sshTarget']){const h=harness();try{
  h.setProbe(()=>{h.remotes[0][field]=field==='permissions'?['list']:'replacement-alpha';h.config.servers=JSON.stringify(h.remotes);});
  assert.equal((await h.request('/proxy',detail())).status,503);
  assert.equal(h.calls.filter(c=>c.body).length,0);
  assert.equal(h.calls.filter(c=>c.path==='/api/v1/sidebar-bootstrap').length,0);
  assert.equal(h.calls.filter(c=>c.method==='imageUpload'||c.method==='handoffUpload').length,0);
 }finally{await h.dispose();}}
});

test('timeline subscriptions forward only verified subscribed thread frames',async()=>{
 const h=harness();try{
  const ws={readyState:1,sent:[],send(s){this.sent.push(JSON.parse(s))},close(){this.readyState=3}};
  const handlers=h.sockets.get('/remote-ws')({url:new URL('http://primary.invalid/remote-ws?serverId=alpha'),headers:new Headers({origin:'http://primary.invalid'})});await handlers.onOpen(ws);
  const target={kind:'thread-timeline',threadId:'thr_alpha',segmentLimit:null,deferContent:true};
  const conn=h.calls.find(c=>c.method==='connect');
  const emit=t=>h.signals.get('frame')({hostId:'host_bridge',payload:{id:conn.id,data:JSON.stringify({type:'thread-timeline',target:t,timeline:{tag:'test',rows:[]}})}});
  const before=ws.sent.length;emit(target);assert.equal(ws.sent.length,before,'unsolicited timeline rejected');
  await handlers.onMessage(ws,JSON.stringify({type:'subscribe',target}));
  assert.ok(h.calls.some(c=>c.method==='send'&&JSON.parse(c.data).target?.kind==='thread-timeline'));
  emit({...target,threadId:'thr_beta'});assert.equal(ws.sent.length,before,'neighbor rejected');
  emit({deferContent:true,segmentLimit:null,threadId:'thr_alpha',kind:'thread-timeline'});assert.equal(ws.sent.length,before+1,'wire property order is immaterial');
  await handlers.onMessage(ws,JSON.stringify({type:'unsubscribe',target}));emit(target);assert.equal(ws.sent.length,before+1,'unsubscribed rejected');
  await handlers.onClose();
 }finally{await h.dispose();}
});

test('host and server share the bounded stop metadata path contract',async()=>{
 const {validRequestPath}=await import('../policy.ts');
 const {readFileSync}=await import('node:fs');
 const host=readFileSync(new URL('../host.ts',import.meta.url),'utf8');
 assert.match(host,/validRequestPath\(input.method,input.path\)/,'host must use the same guard as server');
 const path='/api/v1/threads/thr_alpha/events?limit=1&order=desc&types=turn%2Fstarted%2Csystem%2Fthread%2Finterrupted';
 assert.equal(validRequestPath('GET',path),true);
 for(const [method,value]of [['POST',path],['GET',path.replace('limit=1','limit=2')],['GET',path+'&other=%2Fsecret'],['GET',path.replace('/events','/%2eevents')]])assert.equal(validRequestPath(method,value),false);
});

const nativeOwner={threadId:'thr_owner',projectId:'proj_owner',signal:new AbortController().signal};
const target={serverId:'alpha',projectId:'proj_alpha',threadId:'thr_alpha'};
const actionInput=()=>({...target,idempotencyKey:randomUUID()});
const errorCode=result=>JSON.parse(result.content[0].text).error.code;

test('native stop verifies the exact grant, origin and active tuple; no caller override or fallback',async()=>{
 const h=harness();try {
  const stop=h.tools.get('federation_stop').execute;
  for(const [input,ctx,expected] of [
   [actionInput(),nativeOwner,'denied'],
   [{...actionInput(),originServerId:'fake',hop:0},nativeOwner,'invalid'],
   [{...actionInput(),approved:true},nativeOwner,'invalid'],
   [actionInput(),{...nativeOwner,threadId:'thr_alpha'},'owner'],
  ]) assert.equal(errorCode(await stop(input,ctx)),`federation_${expected}`);
  assert.equal(h.stops.length,0);
  h.remotes[0].permissions=['stop'];h.config.servers=JSON.stringify(h.remotes);
  assert.equal(errorCode(await stop({...actionInput(),projectId:'proj_beta'},nativeOwner)),'federation_denied');
  h.moved.add('thr_alpha');assert.equal(errorCode(await stop(actionInput(),nativeOwner)),'federation_unverified');
  h.moved.clear();
  h.remoteIds.beta.add('thr_alpha');assert.equal(errorCode(await stop(actionInput(),nativeOwner)),'federation_unverified');
  h.remoteIds.beta.delete('thr_alpha');
  h.setRemoteStatus('idle');assert.equal(errorCode(await stop(actionInput(),nativeOwner)),'federation_inactive');
  h.setRemoteStatus('active');
  assert.equal(JSON.parse(await stop(actionInput(),nativeOwner)).outcome,'requested');
  assert.deepEqual(h.stops,[{sshTarget:'remote-alpha',port:38886,threadId:'thr_alpha'}]);
  assert.ok(h.calls.every(c=>c.method!=='POST'));
 }finally{await h.dispose();}
});

test('send never falls back to human attribution or attaches; unsupported approval fails closed',async()=>{
 const h=harness();try {
  const send=h.tools.get('federation_send').execute,stop=h.tools.get('federation_stop').execute;
  h.remotes[0].permissions=['send','stop'];h.config.servers=JSON.stringify(h.remotes);
  const input={...actionInput(),text:'Synthetic content absent from audit',mode:'queue'};
  assert.equal(errorCode(await send(input,nativeOwner)),'federation_attach_unavailable');
  assert.equal(errorCode(await send({...input,idempotencyKey:randomUUID(),autoAttach:false},nativeOwner)),'federation_relay_unavailable');
  h.remotes[0].requireApproval=false;h.config.requireApproval=true;h.config.servers=JSON.stringify(h.remotes);
  assert.equal(errorCode(await stop(actionInput(),nativeOwner)),'federation_approval_unavailable');
  h.config.requireApproval=false;h.remotes[0].requireApproval=true;h.config.servers=JSON.stringify(h.remotes);
  assert.equal(errorCode(await stop(actionInput(),nativeOwner)),'federation_approval_unavailable');
  assert.equal(h.stops.length,0);
  assert.equal(h.approvals.length,2);
  assert.equal(h.db.prepare('select count(*) as n from federation_bindings').get().n,0);
  const audit=h.db.prepare('select * from federation_action_audit').all();
  assert.equal(audit.length,4);assert.match(audit[0].originServerId,/^[a-f0-9-]{36}$/);
  assert.equal(audit[0].ownerThreadId,nativeOwner.threadId);assert.equal(audit[0].threadId,target.threadId);
  assert.equal(audit[0].idempotencyKey,input.idempotencyKey);assert.equal(audit[0].ownerProjectId,nativeOwner.projectId);
  assert.ok(!JSON.stringify(audit).includes(input.text));
 }finally{await h.dispose();}
});

test('persistent stop claim survives concurrent dispatch, an unknown receipt and restart; rate limit counts attempts',async()=>{
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'federation-fixture-'));
 const filename=join(dir,'actions.sqlite');
 const enable=h=>{h.remotes[0].permissions=['stop'];h.config.servers=JSON.stringify(h.remotes);return h.tools.get('federation_stop').execute;};
 const input=actionInput();
 try {
  const first=harness(new Map(),filename);
  try{
   const stop=enable(first);
   const entered=Promise.withResolvers(),reply=Promise.withResolvers();
   first.setStopResponse(()=>{entered.resolve();return reply.promise;});
   const pending=stop(input,nativeOwner);
   await entered.promise;
   assert.equal(errorCode(await stop(input,nativeOwner)),'federation_duplicate');
   assert.equal(errorCode(await stop({...input,threadId:'thr_different'},nativeOwner)),'federation_conflict');
   reply.reject(Error('Fixture connection dropped after delivery'));
   assert.equal(errorCode(await pending),'federation_uncertain');
   assert.equal(first.stops.length,1);
  }finally{await first.dispose();}
  const second=harness(new Map(),filename);
  try{
   const stop=enable(second);
   assert.equal(errorCode(await stop(input,nativeOwner)),'federation_duplicate');
   for(let i=0;i<4;i++)assert.equal(JSON.parse(await stop(actionInput(),nativeOwner)).outcome,'requested');
   assert.equal(errorCode(await stop(actionInput(),nativeOwner)),'federation_rate_limited');
   assert.equal(second.stops.length,4);
   const outcomes=second.db.prepare('select outcome from federation_action_audit order by rowid').all().map(row=>row.outcome);
   assert.deepEqual(outcomes,['uncertain','duplicate','conflict','duplicate','requested','requested','requested','requested','rate_limited']);
  }finally{await second.dispose();}
 }finally{rmSync(dir,{recursive:true});}
});

test('settings revoked during native stop preflight do not reach stop transport',async()=>{
 const h=harness();try{
  h.remotes[0].permissions=['stop'];h.config.servers=JSON.stringify(h.remotes);
  h.setProbe(()=>{h.remotes[0].permissions=[];h.config.servers=JSON.stringify(h.remotes);});
  assert.equal(errorCode(await h.tools.get('federation_stop').execute(actionInput(),nativeOwner)),'federation_unverified');
  assert.equal(h.stops.length,0);
 }finally{await h.dispose();}
});

test('native approval is bound to the owner, action and destination, and revalidates the target',async()=>{
 for(const scenario of ['allow','deny','cancel','invalid','revoked','moved','idle']){
  const h=harness();try {
   const stop=h.tools.get('federation_stop').execute;
   h.remotes[0].permissions=['stop'];h.remotes[0].requireApproval=true;h.config.servers=JSON.stringify(h.remotes);
   h.setApprovalResponse(request=>{
    assert.equal(h.stops.length,0,'approval precedes transport');
    assert.equal(request.threadId,nativeOwner.threadId);
    assert.equal(request.rendererId,'stop-approval');
    assert.deepEqual(request.payload,target);
    if(scenario==='revoked'){h.remotes[0].permissions=[];h.config.servers=JSON.stringify(h.remotes);}
    if(scenario==='moved')h.moved.add('thr_alpha');
    if(scenario==='idle')h.setRemoteStatus('idle');
    if(scenario==='cancel')return {outcome:'cancelled',reason:'user'};
    if(scenario==='invalid')return {outcome:'submitted',value:{approved:true}};
    return {outcome:'submitted',value:{decision:scenario==='deny'?'deny':'approve'}};
   });
   const result=await stop(actionInput(),nativeOwner);
   if(scenario==='allow'){
    assert.equal(JSON.parse(result).outcome,'requested');assert.equal(h.stops.length,1);
   }else{
    const code={deny:'approval_denied',cancel:'approval_cancelled',invalid:'approval_unavailable',revoked:'unverified',moved:'unverified',idle:'inactive'}[scenario];
    assert.equal(errorCode(result),`federation_${code}`);assert.equal(h.stops.length,0);
   }
  }finally{await h.dispose();}
 }
});

function rootEvents(threadId,base=10, data={}){
 const turnId=`turn_${base}`, requestId=`request_${base}`;
 return [
  {threadId,seq:base+2,type:'turn/input/accepted',scope:{kind:'turn',turnId},data:{clientRequestId:requestId}},
  {threadId,seq:base+1,type:'turn/started',scope:{kind:'turn',turnId},data:{}},
  {threadId,seq:base,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId,initiator:'user',senderThreadId:null,target:{kind:'new-turn'},...data}},
 ];
}
const sendInput=(overrides={})=>({...actionInput(),text:'Synthetic message',mode:'auto',autoAttach:false,...overrides});
function enableSend(h,{read=false,approval=false}={}){
 Object.assign(h.remotes[0],{permissions:read?['send','read']:['send'],relayThreadId:'thr_relay',allowAgentReads:read,requireApproval:approval});
 h.config.servers=JSON.stringify(h.remotes);
 return (input,owner=nativeOwner)=>h.tools.get('federation_send').execute(input,owner);
}
function nativeBinding(h){
 return createBindings(h.bb,h.db,{configurations:async()=>({enabled:true,servers:parseServers(h.config.servers,h.config)}),exclusive:async()=>{},
  reads:{tail:async()=>({capability:'supported',events:[{seq:2}]})}});
}
test('direct native sends use exactly the configured relay, mode and trusted hop; send grants no reads',async()=>{
 const h=harness();try{
  const send=enableSend(h);
  for(const mode of ['steer','queue','auto']){
   const input=sendInput({mode});
   const receipt=JSON.parse(await send(input));
   assert.equal(receipt.outcome,'sent');
   assert.deepEqual(h.sends.at(-1),{sshTarget:'remote-alpha',port:38886,threadId:'thr_alpha',relayThreadId:'thr_relay',
    originServerId:h.db.prepare('select serverId from federation_action_origin').get().serverId,
    originThreadId:'thr_owner',hop:1,text:input.text,mode});
  }
  for(const fields of [{originThreadId:'thr_alpha',hop:1},{permissionMode:'full-access'},{approved:true}]){
   assert.equal(errorCode(await send(sendInput(fields))),'federation_invalid');
  }
  assert.equal(h.sends.length,3);
  assert.equal(h.db.prepare('select count(*) as n from federation_bindings').get().n,0);
  assert.equal(h.calls.some(call=>call.path?.includes('/events')),false);
 }finally{await h.dispose();}
});

test('send rejects foreign or self relays, unverified local author and policy changes during network checks',async()=>{
 for(const scenario of ['self','foreign','missing','agent','plugin','grouped','steer','revoked']){
  const h=harness();try{
   const send=enableSend(h);
   if(scenario==='self'){h.remotes[0].relayThreadId='thr_alpha';h.config.servers=JSON.stringify(h.remotes);}
   if(scenario==='foreign')h.moved.add('thr_relay');
   if(scenario==='missing')h.remoteIds.alpha.delete('thr_relay');
   if(scenario==='agent')h.setOrigin(id=>rootEvents(id,10,{initiator:'agent',senderThreadId:'thr_agent'}));
   if(scenario==='plugin')h.setOrigin(id=>rootEvents(id,10,{originPluginId:'plugin-example'}));
   if(scenario==='grouped')h.setOrigin(id=>rootEvents(id,10,{inputGroups:[[]]}));
   if(scenario==='steer')h.setOrigin(id=>rootEvents(id,10,{target:{kind:'steer',expectedTurnId:'turn_10'}}));
   if(scenario==='revoked')h.setProbe(()=>{h.remotes[0].permissions=[];h.config.servers=JSON.stringify(h.remotes);h.settingsChanged();});
   assert.equal((await send(sendInput())).isError,true,scenario);
   assert.equal(h.sends.length,0);
  }finally{await h.dispose();}
 }
});

// BB 0.52 fills absent request fields in when it reads a stored event.
const read052={systemMessageKind:'unlabeled',systemMessageSubject:null};
test('a later owner message in a root thread can send with and without the BB 0.52 label',async()=>{
 for(const data of [{},read052]){
  const h=harness();try{
   const send=enableSend(h);h.setOrigin(id=>rootEvents(id,10,data));
   const result=await send(sendInput());
   assert.equal(typeof result,'string',JSON.stringify(result));
   assert.equal(JSON.parse(result).outcome,'sent');assert.equal(h.sends.length,1);
  }finally{await h.dispose();}
 }
});

// Each case differs from an accepted request in one field, so each guards one condition.
for(const [name,data] of [
 ['a system label',{systemMessageKind:'child-completed'}],
 ['an unknown label',{systemMessageKind:'future-label'}],
 ['a null label',{systemMessageKind:null}],
 ['a label that is not a string',{systemMessageKind:['unlabeled']}],
 ['a system author',{initiator:'system'}],
 ['an agent author',{initiator:'agent'}],
 ['a sender thread',{senderThreadId:'thr_agent'}],
 ['a plugin or automation',{originPluginId:'plugin-example'}],
 ['a retried request',{retryOfRequestId:'request_1'}],
 ['a retry attempt',{retryAttempt:2}],
 ['grouped input',{inputGroups:[[]]}],
 ['the first turn of a thread',{target:{kind:'thread-start'}}],
])test(`send and stop refuse ${name}`,async()=>{
 const h=harness();try{
  const send=enableSend(h);h.remotes[0].permissions.push('stop');h.config.servers=JSON.stringify(h.remotes);
  h.setOrigin(id=>rootEvents(id,10,{...read052,...data}));
  for(const result of [await send(sendInput()),await h.tools.get('federation_stop').execute(actionInput(),nativeOwner)])
   assert.equal(errorCode(result),'federation_origin_unverified');
  assert.equal(h.sends.length+h.stops.length,0);
 }finally{await h.dispose();}
});

test('send and stop refuse a child thread and a thread whose parent is unknown',async()=>{
 for(const scenario of ['child','absent','unreadable']){
  const h=harness();try{
   const send=enableSend(h);h.remotes[0].permissions.push('stop');h.config.servers=JSON.stringify(h.remotes);
   h.setOrigin(id=>rootEvents(id,10,read052));
   if(scenario==='unreadable')h.setOwnerGet(()=>{throw Error('Fixture thread read failed');});
   else h.setOwnerFields({parentThreadId:scenario==='child'?'thr_parent':undefined});
   for(const result of [await send(sendInput()),await h.tools.get('federation_stop').execute(actionInput(),nativeOwner)])
    assert.equal(errorCode(result),'federation_owner',scenario);
   assert.equal(h.sends.length+h.stops.length,0);
  }finally{await h.dispose();}
 }
});

test('default attach writes the supported baseline before transport; degraded tails refuse the send',async()=>{
 const h=harness();try{
  const send=enableSend(h,{read:true});
  assert.equal(errorCode(await send(sendInput({autoAttach:true}))),'federation_attach_unavailable');
  assert.equal(h.sends.length,0);
  assert.equal(h.db.prepare('select count(*) as n from federation_bindings').get().n,0);
  h.setTailSupported();
  h.setSendResponse(()=>{
   const row=h.db.prepare('select localOwnerThreadId,capability,watchCursor from federation_bindings').get();
   assert.deepEqual({...row},{localOwnerThreadId:'thr_owner',capability:'supported',watchCursor:2});
   return {delivery:'queued'};
  });
  assert.equal(JSON.parse(await send(sendInput({autoAttach:undefined}))).outcome,'queued');
 }finally{await h.dispose();}
});

test('uncertain notification survives restart, and a fresh directly initiated owner can still send',async()=>{
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'federation-fixture-'));
 const filename=join(dir,'actions.sqlite');
 try{
  const first=harness(new Map(),filename);
  try{
   enableSend(first,{read:true});
   const bindings=nativeBinding(first);
   await bindings.attach(target,nativeOwner);
   const binding=bindings.rows()[0];bindings.claim(binding,4);
  }finally{await first.dispose();}
  const second=harness(new Map(),filename);
  try{
   const send=enableSend(second);
   assert.equal(errorCode(await send(sendInput())),'federation_origin_notified');
   assert.equal(second.approvals.length,0);
   const fresh={...nativeOwner,threadId:'thr_fresh'};
   assert.equal(JSON.parse(await send(sendInput(),fresh)).outcome,'sent');
   second.remotes[0].permissions.push('stop');second.config.servers=JSON.stringify(second.remotes);
   const stop=second.tools.get('federation_stop').execute;
   assert.equal(errorCode(await stop(actionInput(),nativeOwner)),'federation_origin_notified');
   assert.equal(JSON.parse(await stop(actionInput(),fresh)).outcome,'requested');
  }finally{await second.dispose();}
 }finally{rmSync(dir,{recursive:true});}
});

test('notification at final send admission wins; a late notice cannot authorize subsequent calls',async()=>{
 const h=harness();try{
  const send=enableSend(h,{read:true});
  const bindings=nativeBinding(h);
  await bindings.attach(target,nativeOwner);
  let reads=0;
  h.setOrigin(id=>{
   if(++reads===2)bindings.claim(bindings.rows()[0],4);
   return rootEvents(id);
  });
  assert.equal(errorCode(await send(sendInput())),'federation_origin_notified');
  assert.equal(h.sends.length,0);
  const fresh={...nativeOwner,threadId:'thr_fresh'};
  await bindings.attach(target,fresh);
  h.setSendResponse(()=>{
   bindings.claim(bindings.own(fresh.threadId)[0],5);
   return {delivery:'sent'};
  });
  assert.equal(JSON.parse(await send(sendInput(),fresh)).outcome,'sent');
  assert.equal(errorCode(await send(sendInput(),fresh)),'federation_origin_notified');
  assert.equal(h.sends.length,1);
 }finally{await h.dispose();}
});

test('send ledger refuses duplicate, conflicting and uncertain requests without replay',async()=>{
 const h=harness();try{
  const send=enableSend(h),input=sendInput();
  const entered=Promise.withResolvers(),reply=Promise.withResolvers();
  h.setSendResponse(()=>{entered.resolve();return reply.promise;});
  const pending=send(input);
  await Promise.race([entered.promise,pending.then(()=>assert.fail('dispatch was not reached'))]);
  assert.equal(errorCode(await send(input)),'federation_duplicate');
  assert.equal(errorCode(await send({...input,text:'Different synthetic text'})),'federation_conflict');
  reply.reject(Error('Fixture connection closed after sending'));
  assert.equal(errorCode(await pending),'federation_uncertain');
  assert.equal(errorCode(await send(input)),'federation_duplicate');
  assert.equal(h.sends.length,1);
  assert.ok(!JSON.stringify(h.db.prepare('select * from federation_action_audit').all()).includes(input.text));
 }finally{await h.dispose();}
});

test('send confirms the exact target and rejects a replaced relay or origin after approval',async()=>{
 for(const scenario of ['deny','relay','origin']){
  const h=harness();try{
   const send=enableSend(h,{approval:true});
   h.setApprovalResponse(request=>{
    assert.equal(request.rendererId,'send-approval');
    assert.deepEqual(request.payload,target);
    if(scenario==='relay'){
     h.remotes[0].relayThreadId='thr_replacement';
     h.config.servers=JSON.stringify(h.remotes);
    }
    if(scenario==='origin')h.setOrigin(id=>rootEvents(id,20));
    return {outcome:'submitted',value:{decision:scenario==='deny'?'deny':'approve'}};
   });
   const expected={deny:'approval_denied',relay:'unverified',origin:'origin_unverified'}[scenario];
   assert.equal(errorCode(await send(sendInput())),`federation_${expected}`);
   assert.equal(h.sends.length,0);
  }finally{await h.dispose();}
 }
});

test('both native writes remain fenced in a notified owner even after a later human-shaped root',async()=>{
 const h=harness();try{
  const send=enableSend(h,{read:true,approval:true});
  h.remotes[0].permissions.push('stop');h.config.servers=JSON.stringify(h.remotes);
  const bindings=nativeBinding(h);
  await bindings.attach(target,nativeOwner);
  const binding=bindings.rows()[0];
  assert.equal(bindings.claim(binding,4),true);
  bindings.outcome(binding,4,'notified');
  h.setOrigin(id=>rootEvents(id,20));
  h.setApprovalResponse(()=>({outcome:'submitted',value:{decision:'approve'}}));
  assert.equal(errorCode(await send(sendInput())),'federation_origin_notified');
  assert.equal(errorCode(await h.tools.get('federation_stop').execute(actionInput(),nativeOwner)),'federation_origin_notified');
  assert.equal(h.approvals.length,0);
  assert.equal(h.stops.length+h.sends.length,0);
 }finally{await h.dispose();}
});

test('detached approvals allow normal completion of exactly the originating root',async()=>{
 for(const action of ['send','stop']){
  const h=harness();try{
   enableSend(h,{approval:true});
   h.remotes[0].permissions.push('stop');h.config.servers=JSON.stringify(h.remotes);
   h.setApprovalResponse(()=>{
    h.setOwnerStatus('idle');
    h.setOrigin(id=>[
     {threadId:id,seq:13,type:'turn/completed',scope:{kind:'turn',turnId:'turn_10'},data:{status:'completed'}},
     ...rootEvents(id),
     {threadId:id,seq:9,type:'system/thread/interrupted',scope:{kind:'thread'},data:{reason:'Stopped earlier'}},
    ]);
    return {outcome:'submitted',value:{decision:'approve'}};
   });
   const result=await h.tools.get(`federation_${action}`).execute(action==='send'?sendInput():actionInput(),nativeOwner);
   assert.equal(typeof result,'string',JSON.stringify(result));
   assert.equal(JSON.parse(result).outcome,action==='send'?'sent':'requested');
  }finally{await h.dispose();}
 }
});

test('detached approvals reject a new root, a later steer, interruption and revoked final scope',async()=>{
 for(const action of ['send','stop']){
  for(const scenario of ['new-root','steer','interrupted','revoked','barrier','cancelled']){
   const h=harness();try{
    enableSend(h,{read:true,approval:true});
    h.remotes[0].permissions.push('stop');h.config.servers=JSON.stringify(h.remotes);
    const bindings=nativeBinding(h);
    await bindings.attach(target,nativeOwner);
    h.setApprovalResponse(()=>{
     if(scenario==='new-root')h.setOrigin(id=>rootEvents(id,20));
     if(scenario==='steer')h.setOrigin(id=>[
      {threadId:id,seq:13,type:'client/turn/requested',scope:{kind:'thread'},data:{target:{kind:'steer',expectedTurnId:'turn_10'}}},
      ...rootEvents(id),
     ]);
     if(scenario==='interrupted')h.setOrigin(id=>[
      {threadId:id,seq:13,type:'turn/completed',scope:{kind:'turn',turnId:'turn_10'},data:{status:'interrupted'}},
      ...rootEvents(id),
     ]);
     if(scenario==='revoked')h.setRemoteRequest((peer,path)=>{
      if(peer==='alpha'&&path===`/api/v1/threads/${target.threadId}`){
       h.remotes[0].permissions=[];h.config.servers=JSON.stringify(h.remotes);
      }
     });
     if(scenario==='barrier')h.setOrigin(id=>{
      bindings.claim(bindings.rows()[0],4);
      return rootEvents(id);
     });
     if(scenario==='cancelled')return {outcome:'cancelled',reason:'user'};
     return {outcome:'submitted',value:{decision:'approve'}};
    });
    const result=await h.tools.get(`federation_${action}`).execute(action==='send'?sendInput():actionInput(),nativeOwner);
    const expected={revoked:'unverified',barrier:'origin_notified',cancelled:'approval_cancelled'}[scenario]??'origin_unverified';
    assert.equal(errorCode(result),`federation_${expected}`,`${action} ${scenario}`);
    assert.equal(h.stops.length+h.sends.length,0);
   }finally{await h.dispose();}
  }
 }
});

test('stop rejects a barrier claimed at final admission with approval off',async()=>{
 const h=harness();try{
  enableSend(h,{read:true});
  h.remotes[0].permissions.push('stop');h.config.servers=JSON.stringify(h.remotes);
  const bindings=nativeBinding(h);
  await bindings.attach(target,nativeOwner);
  let reads=0;
  h.setOrigin(id=>{
   if(++reads===2)assert.equal(bindings.claim(bindings.rows()[0],4),true);
   return rootEvents(id);
  });
  const result=await h.tools.get('federation_stop').execute(actionInput(),nativeOwner);
  assert.equal(errorCode(result),'federation_origin_notified');
  assert.equal(h.approvals.length,0);
  assert.equal(h.stops.length,0);
 }finally{await h.dispose();}
});

for(const action of ['send','stop']){
 for(const boundary of ['interruption event','stopping state']){
  test(`detached ${action} refuses a local ${boundary} before daemon settlement`,async()=>{
   const h=harness();try{
    enableSend(h,{approval:true});
    h.remotes[0].permissions.push('stop');h.config.servers=JSON.stringify(h.remotes);
    h.setApprovalResponse(()=>{
     if(boundary==='stopping state')h.setOwnerStatus('stopping');
     else h.setOrigin(id=>[
      {threadId:id,seq:13,type:'system/thread/interrupted',scope:{kind:'thread'},data:{reason:'Stop requested'}},
      ...rootEvents(id),
     ]);
     return {outcome:'submitted',value:{decision:'approve'}};
    });
    const result=await h.tools.get(`federation_${action}`).execute(action==='send'?sendInput():actionInput(),nativeOwner);
    assert.equal(errorCode(result),boundary==='stopping state'?'federation_unverified':'federation_origin_unverified');
    assert.equal(h.approvals.length,1);
    assert.equal(h.stops.length+h.sends.length,0);
   }finally{await h.dispose();}
  });
 }
}

for(const action of ['send','stop']){
 for(const event of ['new root','late steer']){
  test(`detached ${action} refuses a ${event} during final owner validation`,async()=>{
   const h=harness();try{
    enableSend(h,{approval:true});
    h.remotes[0].permissions.push('stop');h.config.servers=JSON.stringify(h.remotes);
    let ownerReads=0;
    h.setApprovalResponse(()=>{
     h.setOwnerGet(async()=>{
      if(++ownerReads!==2)return;
      await new Promise(resolve=>setImmediate(resolve));
      h.setOrigin(id=>event==='new root'?rootEvents(id,20):[
       {threadId:id,seq:13,type:'client/turn/requested',scope:{kind:'thread'},data:{target:{kind:'steer',expectedTurnId:'turn_10'}}},
       ...rootEvents(id),
      ]);
     });
     return {outcome:'submitted',value:{decision:'approve'}};
    });
    const result=await h.tools.get(`federation_${action}`).execute(action==='send'?sendInput():actionInput(),nativeOwner);
    assert.equal(ownerReads,2);
    assert.equal(h.stops.length+h.sends.length,0);
    assert.equal(errorCode(result),'federation_origin_unverified');
   }finally{await h.dispose();}
  });
 }

 test(`detached ${action} observes policy revocation during final origin read`,async()=>{
  const h=harness();try{
   enableSend(h,{approval:true});
   h.remotes[0].permissions.push('stop');h.config.servers=JSON.stringify(h.remotes);
   h.setApprovalResponse(()=>{
    h.setOrigin(async id=>{
     const rows=rootEvents(id);
     await new Promise(resolve=>setImmediate(resolve));
     h.remotes[0].permissions=[];h.config.servers=JSON.stringify(h.remotes);h.settingsChanged();
     return rows;
    });
    return {outcome:'submitted',value:{decision:'approve'}};
   });
   const result=await h.tools.get(`federation_${action}`).execute(action==='send'?sendInput():actionInput(),nativeOwner);
   assert.equal(h.stops.length+h.sends.length,0);
   assert.equal(errorCode(result),'federation_unverified');
  }finally{await h.dispose();}
 });
}
test('attachment navigation rechecks both identities after a successful cached detail read',async()=>{
 for(const collision of ['primary-project','peer-project','peer-thread']){
  const h=harness();try{
   const input={...detail(), navigationProjectId:'proj_alpha'};
   assert.equal((await h.request('/proxy',input)).status,200);
   if(collision==='primary-project')h.primaryIds.add('proj_alpha');
   else h.remoteIds.beta.add(collision==='peer-thread'?'thr_alpha':'proj_alpha');
   assert.notEqual((await h.request('/proxy',input)).status,200);
  }finally{await h.dispose();}
 }
});

test('upgrades the recorded 0.2.13 database and preserves state across reactivation', async t => {
 const {mkdtempSync, rmSync} = await import('node:fs');
 const {tmpdir} = await import('node:os');
 const {join} = await import('node:path');
 const dir = mkdtempSync(join(tmpdir(), 'archive-upgrade-'));
 t.after(() => rmSync(dir, {recursive:true, force:true}));
 const file = join(dir, 'fixture.sqlite');
 const legacy = new DatabaseSync(file);
 // Frozen release statements, independent of the current migration list.
 const original = [
  `CREATE TABLE IF NOT EXISTS federation_bindings (localOwnerThreadId TEXT NOT NULL, ownerProjectId TEXT NOT NULL, serverId TEXT NOT NULL, projectId TEXT NOT NULL, remoteThreadId TEXT NOT NULL, alias TEXT, lastNotifiedSeq INTEGER NOT NULL, watchCursor INTEGER NOT NULL, namespace TEXT NOT NULL, configFingerprint TEXT NOT NULL, capability TEXT NOT NULL, bindingEpoch TEXT NOT NULL, PRIMARY KEY(localOwnerThreadId,serverId,projectId,remoteThreadId))`,
  `CREATE TABLE IF NOT EXISTS federation_notifications (localOwnerThreadId TEXT NOT NULL, serverId TEXT NOT NULL, projectId TEXT NOT NULL, remoteThreadId TEXT NOT NULL, eventSeq INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('notifying','notified','uncertain')), PRIMARY KEY(localOwnerThreadId,serverId,projectId,remoteThreadId,eventSeq))`,
 ];
 try {
  migrate(legacy, original);
  legacy.exec("INSERT INTO federation_bindings VALUES ('owner','project','peer','remote','thread','saved',11,14,'ns','cfg','supported','epoch')");
  legacy.exec("INSERT INTO federation_notifications VALUES ('owner','peer','remote','thread',11,'notified')");
 } finally {legacy.close();}
 const schema = ['federation_bindings','federation_notifications','federation_write_barriers',
  'federation_action_audit','federation_action_claims','federation_action_origin_rate',
  'federation_action_destination_rate','federation_action_fingerprint_key','federation_action_origin'];
 let origin;
 for (let activation=0; activation<2; activation++) {
  const h=harness(new Map(),file);
  try {
   const journal=h.db.prepare('SELECT statement FROM fixture_migrations ORDER BY idx').all().map(row=>row.statement);
   assert.deepEqual(journal.slice(0,2),original);
   assert.deepEqual(journal.map(sql=>sql.split(' ')[5]),schema);
   assert.equal(h.db.prepare('SELECT watchCursor FROM federation_bindings').get().watchCursor,14);
   assert.equal(h.db.prepare('SELECT state FROM federation_notifications').get().state,'notified');
   const identity=h.db.prepare('SELECT serverId FROM federation_action_origin').get().serverId;
   if(activation===0) origin=identity;
   else assert.equal(identity,origin);
  } finally {await h.dispose();}
 }
});
test('proxy failure bursts coalesce warnings, preserve diagnostics, and log recovery',async()=>{
 const h=harness();
 try{
  h.failures.set('alpha','federation:ssh_unavailable');
  for(let i=0;i<6;i++){
   const res=await h.request('/proxy',{serverId:'alpha',method:'GET',path:'/api/v1/projects'});
   assert.equal(res.status,503);
  }
  assert.equal(h.warnings.length,1);
  assert.equal(h.warnings[0],'Federation request failed (alpha): SSH unavailable');
  const diag=await(await h.request('/diagnostics',undefined,'GET')).json();
  assert.equal(diag.failures.length,6);
  // Neighbor failure on beta still logs immediately without interference from alpha.
  h.failures.set('beta','federation:bridge_offline');
  assert.equal((await h.request('/proxy',{serverId:'beta',method:'GET',path:'/api/v1/projects'})).status,503);
  assert.equal(h.warnings.length,2);
  assert.equal(h.warnings[1],'Federation request failed (beta): Bridge machine offline');
  // Recover alpha via /check -> logs recovery with suppressed count, then next failure logs fresh.
  h.failures.delete('alpha');
  const chk=await(await h.request('/check',undefined,'GET')).json();
  assert.equal(chk.servers.find(s=>s.serverId==='alpha').ok,true);
  assert.equal(h.infos.length,1);
  assert.equal(h.infos[0],'Federation connection recovered (alpha) after SSH unavailable (5 suppressed)');
  h.failures.set('alpha','federation:remote_bb_unavailable');
  assert.equal((await h.request('/proxy',{serverId:'alpha',method:'GET',path:'/api/v1/projects'})).status,503);
  assert.equal(h.warnings.length,3);
  assert.equal(h.warnings[2],'Federation request failed (alpha): Remote BB unavailable');
 }finally{await h.dispose();}
});

test('failing read with healthy project probe preserves warning cooldown until read actually succeeds',async()=>{
 const h=harness();
 try{
  let failBootstrap=true;
  h.setRemoteRequest((peer,path)=>{
   if(peer==='alpha'&&path==='/api/v1/sidebar-bootstrap'&&failBootstrap)throw Error('Response exceeded limit');
  });
  for(let i=0;i<6;i++){
   const res=await h.request('/proxy',{serverId:'alpha',method:'GET',path:'/api/v1/sidebar-bootstrap'});
   assert.equal(res.status,503);
   // Simulate the health probe succeeding between repeated read requests.
   const chk=await(await h.request('/check',undefined,'GET')).json();
   assert.equal(chk.servers.find(s=>s.serverId==='alpha').ok,false);
  }
  assert.equal(h.warnings.length,1);
  assert.equal(h.warnings[0],'Federation request failed (alpha): Bridge worker unavailable');
  assert.equal(h.infos.length,0);
  // Once the failing read actually succeeds, recovery is logged with suppressed count.
  failBootstrap=false;
  const chkOk=await(await h.request('/check',undefined,'GET')).json();
  assert.equal(chkOk.servers.find(s=>s.serverId==='alpha').ok,true);
  const ok=await h.request('/proxy',{serverId:'alpha',method:'GET',path:'/api/v1/sidebar-bootstrap'});
  assert.equal(ok.status,200);
  assert.equal(h.infos.length,1);
  assert.equal(h.infos[0],'Federation connection recovered (alpha) after Bridge worker unavailable (5 suppressed)');
 }finally{await h.dispose();}
});
