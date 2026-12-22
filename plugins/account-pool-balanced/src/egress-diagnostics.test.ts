import fs from 'node:fs/promises';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {Duplex} from 'node:stream';
import {inspect} from 'node:util';
import {afterEach,expect,it} from 'vitest';
import {AccountEgress,EgressUnavailable} from './account-egress.js';
import {CodexDeviceLogin} from './codex-device-login.js';
import type {PoolKvStorage} from './core-storage.js';
import {ProxySecrets} from './proxy-secrets.js';

const account='11111111-1111-4111-8111-111111111111';
const PRIVATE=/private-value|test-user|proxy\.example|127\.0\.0\.1|http:|https:/;
const cleanup:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});

async function fixture(){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pool-egress-diagnostics-'));
  cleanup.push(()=>fs.rm(dir,{recursive:true,force:true}));
  const secretDir=path.join(dir,'proxy');
  const data=new Map<string,unknown>();
  const kv={get:async(key:string)=>structuredClone(data.get(key)),set:async(key:string,value:unknown)=>{data.set(key,structuredClone(value));},
    delete:async(key:string)=>{data.delete(key);},list:async()=>[...data.keys()]} as PoolKvStorage;
  const host={id:'server-one'};
  const egress=new AccountEgress(kv,async()=>host.id,async()=>true,new ProxySecrets(secretDir));
  cleanup.push(()=>egress.close());
  const secretFile=async()=>path.join(secretDir,(await fs.readdir(secretDir))[0]!);
  return {egress,host,kv,secretFile};
}
async function failure(run:()=>unknown):Promise<EgressUnavailable>{
  const error=await Promise.resolve().then(run).then(()=>null,value=>value);
  expect(error).toBeInstanceOf(EgressUnavailable);
  // The client contract never varies with the reason.
  expect(error.code).toBe('POOL_EGRESS_UNAVAILABLE');
  expect(error.message).toBe('Assigned account egress unavailable; no fallback or replay.');
  expect(inspect({...error,cause:error.cause},{depth:null,showHidden:true})).not.toMatch(PRIVATE);
  expect(JSON.stringify(error.diagnostic)).not.toMatch(PRIVATE);
  return error;
}
const url='http://test-user:private-value@proxy.example:8080';

it('distinguishes a missing, corrupt and changed proxy secret without exposing it',async()=>{
  const f=await fixture();
  await f.egress.configureProxy({accountId:account,url});
  const file=await f.secretFile();
  const timing={phase:'proxy_secret',elapsedMs:expect.any(Number)};
  await fs.writeFile(file,'{"url":"http://test-user:private-value');
  expect((await failure(()=>f.egress.acquire(account))).diagnostic).toEqual({reason:'secret_unreadable',...timing,errorCode:'unknown',errorCategory:'unknown'});
  await fs.writeFile(file,JSON.stringify({url:'http://test-user:private-value@other.proxy.example:8080/'}));
  expect((await failure(()=>f.egress.acquire(account))).diagnostic).toEqual({reason:'secret_mismatch',...timing});
  await fs.unlink(file);
  expect((await failure(()=>f.egress.acquire(account))).diagnostic).toEqual({reason:'secret_unreadable',...timing,errorCode:'ENOENT',errorCategory:'storage'});
  const missing=new AccountEgress(f.kv,async()=>'server-one',async()=>true);
  cleanup.push(()=>missing.close());
  await missing.initialize();
  expect((await failure(()=>missing.acquire(account))).diagnostic).toEqual({reason:'secret_storage_missing',...timing});
});

it('names a secret that breaks after the route was prepared for the browser proxy',async()=>{
  const f=await fixture();
  await f.egress.configureProxy({accountId:account,url});
  await f.egress.acquire(account);
  const file=await f.secretFile();
  await fs.writeFile(file,JSON.stringify({url:'http://test-user:private-value@other.proxy.example:8080/'}));
  expect((await failure(()=>f.egress.browserProxy(account))).diagnostic).toMatchObject({reason:'secret_mismatch',phase:'proxy_secret'});
  await fs.unlink(file);
  expect((await failure(()=>f.egress.browserProxy(account))).diagnostic).toMatchObject({reason:'secret_unreadable',errorCode:'ENOENT'});
});

it('names host, destination and binding refusals',async()=>{
  const f=await fixture();
  await f.egress.configureProxy({accountId:account,url});
  const route=await f.egress.acquire(account);
  const send=route.fetch(true)!;
  expect((await failure(()=>send('http://origin.example/'))).diagnostic).toMatchObject({reason:'target_rejected',phase:'dispatch'});
  f.host.id='server-two';
  expect((await failure(()=>send('https://origin.example/'))).diagnostic).toMatchObject({reason:'host_mismatch',phase:'dispatch'});
  expect((await failure(()=>f.egress.acquire(account))).diagnostic).toMatchObject({reason:'host_mismatch',phase:'acquire',elapsedMs:expect.any(Number)});
  await f.egress.bind(account,null);
  expect((await failure(()=>route.assertCurrent!())).diagnostic).toMatchObject({reason:'binding_changed',phase:'dispatch'});
});

it('reports the failed transport stage, its duration and a fixed error code',async()=>{
  const f=await fixture();
  const proxy=http.createServer();
  proxy.on('connect',(_request,socket)=>{setTimeout(()=>socket.end('HTTP/1.1 502 private-value\r\nContent-Length: 0\r\n\r\n'),30);});
  await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  const port=(proxy.address() as AddressInfo).port;
  await f.egress.configureProxy({accountId:account,url:`http://test-user:private-value@127.0.0.1:${port}`});
  const send=(await f.egress.acquire(account)).fetch(true)!;
  const rejected=(await failure(()=>send('https://origin.example/private-value'))).diagnostic;
  expect(rejected).toEqual({reason:'proxy_connect_failed',phase:'egress_connect',elapsedMs:expect.any(Number),
    errorCode:'PROXY_CONNECT_TRANSIENT',errorCategory:'connect'});
  expect(rejected.elapsedMs).toBeGreaterThanOrEqual(25);
  await new Promise<void>(resolve=>proxy.close(()=>resolve()));
  expect((await failure(()=>send('https://origin.example/'))).diagnostic).toMatchObject({reason:'proxy_connect_failed',errorCode:'ECONNREFUSED'});
});

it('separates a caller that leaves from an egress outage',async()=>{
  const f=await fixture();
  let connected!:()=>void;
  const arrived=new Promise<void>(resolve=>{connected=resolve;});
  const proxy=http.createServer();
  const tunnels=new Set<Duplex>();
  proxy.on('connect',(_request,socket)=>{tunnels.add(socket);socket.on('error',()=>{});connected();});
  await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  cleanup.push(()=>new Promise<void>(resolve=>{for(const socket of tunnels)socket.destroy();proxy.close(()=>resolve());}));
  await f.egress.configureProxy({accountId:account,url:`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`});
  const send=(await f.egress.acquire(account)).fetch(true)!;
  const caller=new AbortController();
  const pending=failure(()=>send('https://origin.example/',{signal:caller.signal}));
  await arrived;
  caller.abort();
  expect((await pending).diagnostic).toMatchObject({reason:'canceled',errorCode:'ABORT_ERR'});
  expect((await failure(()=>send('https://origin.example/',{signal:AbortSignal.timeout(20)}))).diagnostic)
    .toMatchObject({reason:'upstream_request_failed',errorCode:'REQUEST_DEADLINE',errorCategory:'timeout'});
});

it('keeps only the fixed vocabulary of an arbitrary cause',async()=>{
  const cause=Object.assign(new Error('https://proxy.example/?token=private-value'),{code:'private-value',address:'127.0.0.1'});
  const error=await failure(()=>{throw new EgressUnavailable('upstream_request_failed',{phase:'egress_headers',elapsedMs:12.4,cause});});
  expect(error.diagnostic).toEqual({reason:'upstream_request_failed',phase:'egress_headers',elapsedMs:12,errorCode:'unknown',errorCategory:'unknown'});
  expect(error.cause).toBeUndefined();
  expect(new EgressUnavailable('retry_exhausted',{elapsedMs:Number.NaN}).diagnostic).toEqual({reason:'retry_exhausted'});
  expect(new EgressUnavailable().diagnostic).toEqual({reason:'unspecified'});
});

it('reports egress failures of a Codex device login without changing its result',async()=>{
  const reported:unknown[]=[];
  let now=1000;
  const routed=async(input:string|URL|Request)=>{
    if(String(input).endsWith('/usercode'))return Response.json({device_auth_id:'fixture',user_code:'TEST',interval:1});
    throw new EgressUnavailable('proxy_connect_failed',{phase:'egress_connect',elapsedMs:7,cause:Object.assign(new Error(url),{code:'ECONNRESET'})});
  };
  const addAccount=async()=>{throw new Error('unexpected');};
  const onEgressUnavailable=(event:unknown)=>{reported.push(event);throw new Error('logger failed');};
  const login=new CodexDeviceLogin({now:()=>now,addAccount,onEgressUnavailable,accountFetch:async()=>routed as typeof fetch});
  const unrouted=new CodexDeviceLogin({addAccount,onEgressUnavailable});
  try{
    const {sessionId}=await login.start(account);
    now+=1000;
    expect(await login.poll({sessionId})).toEqual({status:'error',message:'Assigned account egress unavailable; no fallback or replay.'});
    expect(reported).toEqual([{reason:'proxy_connect_failed',phase:'egress_connect',elapsedMs:7,errorCode:'ECONNRESET',errorCategory:'socket'}]);
    await failure(()=>unrouted.start(account));
    expect(reported[1]).toEqual({reason:'transport_missing',phase:'login'});
  }finally{login.dispose();unrouted.dispose();}
});
