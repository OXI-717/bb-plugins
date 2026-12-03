import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {requestStop} from '../stop-transport.ts';

test('stop transport uses only the exact BB stop endpoint, with no body, redirect or retry',async()=>{
 const calls=[];
 let respond=res=>res.end('{"ok":true}');
 const server=createServer(async(req,res)=>{
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  calls.push({path:req.url,method:req.method,size:Buffer.concat(chunks).length,auth:req.headers.authorization,cookie:req.headers.cookie});
  respond(res);
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 const port=server.address().port;
 const request=()=>requestStop(port,'thr_fixture',AbortSignal.timeout(2000));
 try{
  assert.deepEqual(await request(),{acknowledged:true});
  assert.deepEqual(calls,[{path:'/api/v1/threads/thr_fixture/stop',method:'POST',size:0,auth:undefined,cookie:undefined}]);
  await assert.rejects(requestStop(port,'thr_bad/send',AbortSignal.timeout(2000)));
  assert.equal(calls.length,1);
  respond=res=>{res.writeHead(307,{location:'/api/v1/threads/thr_other/send'});res.end();};
  await assert.rejects(request());
  assert.equal(calls.length,2);
  respond=res=>res.end('{"ok":false}');
  assert.deepEqual(await request(),{acknowledged:false});
  assert.equal(calls.length,3);
  respond=res=>res.destroy();
  await assert.rejects(request());
  assert.equal(calls.length,4);
 }finally{server.closeAllConnections();server.close();await once(server,'close');}
});
