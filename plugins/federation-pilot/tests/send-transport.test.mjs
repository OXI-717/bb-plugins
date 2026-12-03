import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {requestSend} from '../send-transport.ts';

test('loopback send uses a native relay and literal text in every stock mode',async()=>{
 const calls=[];
 let respond=res=>res.end('{"ok":true,"delivery":"sent","messageSequence":1}');
 const server=createServer(async(req,res)=>{
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  calls.push({path:req.url,method:req.method,headers:req.headers,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});
  respond(res);
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 const port=server.address().port;
 const input={threadId:'thr_fixture',relayThreadId:'thr_relay',originServerId:randomUUID(),originThreadId:'thr_owner',hop:1};
 const send=(mode,text,overrides={})=>requestSend(port,{...input,mode,text,...overrides},AbortSignal.timeout(2000));
 try{
  for(const [mode,wireMode,text] of [['steer','steer','/clear'],['queue','queue-if-active','  /compact'],['auto','auto',' /clear']]){
   assert.equal(await send(mode,text),'sent');
   const call=calls.at(-1);
   assert.equal(call.path,'/api/v1/threads/thr_fixture/send');
   assert.equal(call.method,'POST');
   assert.equal(call.headers.authorization,undefined);
   assert.equal(call.headers.cookie,undefined);
   assert.deepEqual(call.body,{
    input:[{type:'text',text:`Federated agent follow-up:\n\n${text}`,mentions:[]}],
    mode:wireMode,senderThreadId:input.relayThreadId,originPluginId:'federation-pilot',
    pluginSubmission:{pluginId:'federation-pilot',data:{originServerId:input.originServerId,originThreadId:input.originThreadId,hop:1}},
   });
  }
  for(const fields of [{relayThreadId:'thr_fixture'},{relayThreadId:undefined},{hop:2},{permissionMode:'full-access'},{input:[{type:'action'}]}]){
   await assert.rejects(send('auto','Fixture',fields));
  }
  assert.equal(calls.length,3);
  respond=res=>res.end('{"ok":true,"delivery":"queued","queuedMessage":{"threadId":"thr_fixture","senderThreadId":"thr_relay","initiator":"agent"}}');
  assert.equal(await send('queue','Fixture'),'queued');
  respond=res=>res.end('{"ok":true,"delivery":"queued","queuedMessage":{"threadId":"thr_fixture","senderThreadId":"thr_relay","initiator":"user"}}');
  assert.equal(await send('queue','Fixture'),'uncertain');
  respond=res=>{res.writeHead(307,{location:'/api/v1/threads/thr_other/send'});res.end();};
  await assert.rejects(send('auto','Fixture'));
  respond=res=>res.destroy();
  await assert.rejects(send('auto','Fixture'));
  assert.equal(calls.length,7);
 }finally{server.closeAllConnections();server.close();await once(server,'close');}
});
