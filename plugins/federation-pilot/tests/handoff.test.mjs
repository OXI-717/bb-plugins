import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createHandoffs} from '../handoff-service.ts';
import {handoffBytes,handoffHostPayload,uploadHandoffFile} from '../handoff-upload.ts';
import {handoffBeginSchema} from '../handoff-contract.ts';

const bytes=Buffer.from('# Synthetic conversation\n');
const file={name:'conversation.md',mimeType:'text/markdown',sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
const target={serverId:'alpha',projectId:'proj_alpha',hostId:'host_alpha',environmentId:'env_alpha'};
const begin={...target,providerId:'codex',model:'model-example',title:'Synthetic handoff',prompt:'Continue the attached synthetic example.',files:[file]};
const reply=data=>({status:200,bodyBase64:Buffer.from(JSON.stringify(data)).toString('base64')});
test('host RPC connection fields are removed before strict file validation and multipart upload',async()=>{
 const rpcInput={...file,projectId:'proj_alpha',bytesBase64:bytes.toString('base64'),sshTarget:'remote-alpha',port:38886};
 // Regression control: passing the complete host RPC input directly used to fail.
 assert.throws(()=>handoffBytes(rpcInput),/Unrecognized keys/);
 const payload=handoffHostPayload(rpcInput);assert.equal('sshTarget' in payload,false);assert.equal('port' in payload,false);
 assert.throws(()=>handoffHostPayload({...rpcInput,path:'/send'}),/Unrecognized key/);
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=async(url,init)=>{
  calls++;assert.equal(url,'http://127.0.0.1:39001/api/v1/projects/proj_alpha/attachments');assert.equal(init.method,'POST');assert.equal(init.redirect,'error');
  const uploaded=init.body.get('file');assert.equal(uploaded.name,'conversation.md');assert.equal(uploaded.type,'text/markdown');assert.deepEqual(Buffer.from(await uploaded.arrayBuffer()),bytes);
  return new Response(JSON.stringify({type:'localFile',sourceProjectId:'proj_alpha',path:'conversation-123-abc.md',name:file.name,mimeType:file.mimeType,sizeBytes:bytes.length}),{status:201,headers:{'content-type':'application/json'}});
 };
 try{const response=await uploadHandoffFile(39001,payload,new AbortController().signal);assert.equal(response.status,201);assert.equal(JSON.parse(Buffer.from(response.bodyBase64,'base64')).sourceProjectId,'proj_alpha');assert.equal(calls,1);}finally{globalThis.fetch=original;}
});
function harness(store=new Map()){
 const config={...target,label:'Alpha',sshTarget:'remote-alpha',remotePort:38886,bridgeHostId:'host_bridge',permissions:['read','spawn'],allowAgentReads:false,enabled:true};
 const primary=new Set();
 const deps={
  selected:async id=>{assert.equal(id,'alpha');return {...config};},
  exclusive:async(c,ids)=>{for(const id of ids)if(primary.has(id))throw Error('Primary collision');},
  get:async()=>{throw Error('Unexpected GET');},
  load:async id=>structuredClone(store.get(id)),
 };
 return {service:createHandoffs(deps),deps,config,primary};
}
test('legacy handoff write methods refuse even with a spawn grant; interrupted records remain inspectable',async()=>{
 const operationId='9eb7881f-3638-4ea9-804d-1d9e3e1a3652';
 const result={...target,operationId,state:'creating',uploaded:1,threadId:null};
 const h=harness(new Map([[operationId,{result}]]));
 assert.deepEqual(h.service.targets(),[]);
 for(const action of ['begin','upload','commit','options'])assert.throws(()=>h.service[action]({operationId}),/disabled/);
 assert.equal((await h.service.status({operationId})).state,'uncertain');
});

test('manifest cannot carry traversal, arbitrary RPC paths, oversized bytes or alternate project',()=>{
 assert.equal(handoffBeginSchema.safeParse({...begin,path:'/send'}).success,false);
 assert.equal(handoffBeginSchema.safeParse({...begin,projectId:'proj_personal'}).success,false);
 assert.equal(handoffBeginSchema.safeParse({...begin,files:[{...file,name:'../private.md'}]}).success,false);
 assert.throws(()=>handoffBytes({...file,projectId:'proj_alpha',bytesBase64:Buffer.from('other bytes').toString('base64')}),/integrity/);
 assert.throws(()=>handoffBytes({...file,name:'file.html',projectId:'proj_alpha',bytesBase64:bytes.toString('base64')}),/extension/);
});

test('source reads enforce membership, permissions and ordered scoped events',async()=>{
 const h=harness(),thread={id:'thr_source',projectId:'proj_alpha'};
 h.deps.get=async(_c,path)=>path.includes('/events?')?[{threadId:thread.id,seq:1}]:thread;
 const input={serverId:'alpha',projectId:'proj_alpha',threadId:thread.id};
 assert.equal((await h.service.source(input,true)).events.length,1);
 thread.projectId='proj_other';await assert.rejects(()=>h.service.source(input,true));
 thread.projectId='proj_alpha';h.config.permissions=[];await assert.rejects(()=>h.service.source(input,true));
 h.config.permissions=['read'];h.primary.add(thread.id);await assert.rejects(()=>h.service.source(input,true));
 h.primary.clear();h.deps.get=async(_c,path)=>path.includes('/events?')?[{threadId:'thr_other',seq:1}]:thread;
 await assert.rejects(()=>h.service.source(input,true));
});

 test('source pages reject out-of-order sequences and configuration changes',async()=>{
 const h=harness(),input={serverId:'alpha',projectId:'proj_alpha',threadId:'thr_source'};
 h.deps.get=async(_c,path)=>path.includes('/events?')?[{threadId:'thr_source',seq:2},{threadId:'thr_source',seq:1}]:{id:'thr_source',projectId:'proj_alpha'};
 await assert.rejects(()=>h.service.source(input,true),/sequence/);
 h.deps.get=async(_c,path)=>{if(path.includes('/events?')){h.config.sshTarget='changed';return [];}return {id:'thr_source',projectId:'proj_alpha'};};
 await assert.rejects(()=>h.service.source(input,true),/changed/);
 });

test('source refuses permission or connection changes during the final thread GET',async()=>{
 for(const mutate of [c=>{c.permissions=[];},c=>{c.sshTarget='changed';}]){
  const h=harness();let threadReads=0;
  h.deps.get=async(_c,path)=>{
   if(path.includes('/events?'))return [{threadId:'thr_source',seq:1}];
   if(++threadReads===2)mutate(h.config);
   return {id:'thr_source',projectId:'proj_alpha'};
  };
  await assert.rejects(()=>h.service.source({serverId:'alpha',projectId:'proj_alpha',threadId:'thr_source'},true),/Source connection changed/);
  assert.equal(threadReads,2);
 }
});
