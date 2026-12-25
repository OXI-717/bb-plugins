import {execFileSync} from 'node:child_process';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {mkdirSync,mkdtempSync,readdirSync,renameSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,it,vi} from 'vitest';
import {accountSchema} from './contracts.js';
import {createGuardNetworkCheck,type GuardDiagnostic} from './guard-network.js';
import {serverGuardRead} from './guard-server.js';
import {createAccountPoolPlugin} from './server.js';
import {HOST_LOOKUP_TIMEOUT_MS,serverHostReader} from './server-host.js';

const machine='host_poolserver',other='host_different';
const cleanups:Array<()=>Promise<void>>=[];
afterEach(async()=>{vi.useRealTimers();for(const clean of cleanups.splice(0).reverse())await clean();
  for(const dir of dirs.splice(0))await fs.rm(dir,{recursive:true,force:true});});

const after=<T>(ms:number,value:T,signal?:AbortSignal)=>new Promise<T>((resolve,reject)=>{
  const timer=setTimeout(()=>resolve(value),ms);
  signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason);},{once:true});
});
const live=(id:string)=>makeHostResponse({id,status:'connected'});
const dirs:string[]=[];
function bench(first:string|null=machine) {
  const lifetime=new AbortController();
  const dir=mkdtempSync(path.join(os.tmpdir(),'pool-host-name-')),target=path.join(dir,'host-id');
  dirs.push(dir);
  let current=first;
  const name=(value:string|null)=>{
    if(value===null){if(readdirSync(dir).length)unlinkSync(target);}
    else {writeFileSync(target+'.new',`${value}\n`);renameSync(target+'.new',target);}
    current=value;
  };
  name(first);
  const config=vi.fn<(signal:AbortSignal)=>Promise<string|null>>(async()=>current);
  const host=vi.fn<(id:string,signal:AbortSignal)=>Promise<unknown>>(async id=>live(id));
  const reader=serverHostReader({config,host,dataDir:()=>dir,lifetime:lifetime.signal});
  return {config,host,name,target,lifetime,lookup:reader.connected,identity:reader.identity,warm:reader.warm};
}

// A slow check of 5404 ms, as seen after an interrupted Guard call has dropped the routing hint:
// the Guard answers in 127 ms, while each BB configuration answer waits for remote access providers.
const GUARD_MS=127,REGISTRY_MS=12,CONFIG_MS=[4200,850,427];
async function slowCheck(source:'configuration'|'registry') {
  const b=bench();
  await b.lookup();
  const serverHost=source==='registry'?b.lookup:b.config;
  const events:GuardDiagnostic[]=[];
  const decision=vi.fn(async(hostId:string,_provider:unknown,signal:AbortSignal)=>
    after(GUARD_MS,{schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct'},signal));
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance','Date']});
  const check=createGuardNetworkCheck(serverGuardRead({serverHost,decision}),4000,event=>events.push(event));
  const settle=async(ms:number)=>{
    // Hint, file and batching steps use real microtasks and immediates between timers.
    for(let at=0;at<ms;at++){vi.advanceTimersByTime(1);await new Promise(resolve=>setImmediate(resolve));}
  };
  b.config.mockClear();b.host.mockClear();
  const delays=[...CONFIG_MS];
  b.config.mockImplementation(signal=>after(delays.shift()??427,machine,signal));
  b.host.mockImplementation((id,signal)=>after(REGISTRY_MS,live(id),signal));
  const began=performance.now();
  const finished:number[]=[];
  const readers=Promise.all(Array.from({length:4},()=>check('codex').then(route=>{finished.push(performance.now()-began);return route;})));
  readers.catch(()=>undefined);
  await settle(5600);
  expect(await readers).toEqual(Array(4).fill('direct'));
  return {...b,events,decision,wall:Math.max(...finished)};
}

it('reproduces a 5404 ms Guard check whose time is spent on the server name, not on the Guard',async()=>{
  const {events,wall}=await slowCheck('configuration');
  // Each hand-off between stages may add one step of the fake clock.
  expect(wall).toBeGreaterThanOrEqual(5404);expect(wall).toBeLessThan(5420);
  expect(events.map(({attempt,outcome})=>({attempt,outcome}))).toEqual([{attempt:1,outcome:'timeout'},{attempt:2,outcome:'direct'}]);
  const spent=(stage:'guard-rpc'|'server-host'|'server-host-recheck')=>events.reduce((sum,event)=>sum+(event.stageMs[stage]??0),0);
  expect(spent('guard-rpc')).toBeLessThan(2*GUARD_MS+10);
  expect(spent('server-host')+spent('server-host-recheck')).toBeGreaterThan(5100);
});

it('finishes the same check in one attempt for 4 parallel readers and still observes the machine after the decision',async()=>{
  const {events,wall,config,host,decision}=await slowCheck('registry');
  expect(wall).toBeLessThan(GUARD_MS+2*REGISTRY_MS+15);
  expect(events).toMatchObject([{attempt:1,outcome:'direct',stage:'validate-host'}]);
  expect(config).not.toHaveBeenCalled();
  expect(decision).toHaveBeenCalledTimes(1);
  expect(host).toHaveBeenCalledTimes(2);
  expect(decision.mock.invocationCallOrder[0]).toBeLessThan(host.mock.invocationCallOrder[1]!);
});

it('observes the live registry on every call and keeps no answer',async()=>{
  const b=bench();
  for(let i=0;i<3;i++)expect(await b.lookup()).toBe(machine);
  expect(b.config).toHaveBeenCalledTimes(1);
  expect(b.host).toHaveBeenCalledTimes(3);
});

it('never uses a new name before BB gives it and refuses a Guard decision for the former machine',async()=>{
  const b=bench();
  const decision=vi.fn(async(hostId:string)=>({schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct'}));
  const check=createGuardNetworkCheck(serverGuardRead({serverHost:b.lookup,decision}));
  expect(await check('codex')).toBe('direct');
  decision.mockImplementationOnce(async hostId=>{b.name(other);return {schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct'};});
  await expect(check('codex')).rejects.toMatchObject({code:'VPN_GUARD_UNAVAILABLE'});
  expect(b.config).toHaveBeenCalledTimes(2);
  expect(await check('codex')).toBe('direct');
  expect(decision).toHaveBeenLastCalledWith(other,'codex',expect.any(AbortSignal));
});

it('answers with BB when the file names a machine that BB does not',async()=>{
  const b=bench();b.config.mockImplementation(async()=>other);
  expect(await b.lookup()).toBe(other);
  b.config.mockClear();
  expect(await b.lookup()).toBe(other);
  expect(await b.lookup()).toBe(other);
  expect(b.config).toHaveBeenCalledTimes(2);
  expect(b.host).not.toHaveBeenCalledWith(machine,expect.anything());
});

const gone={
  removed:()=>{throw Object.assign(Error('Host is unavailable'),{status:404});},
  another:()=>live(other),
  invalid:()=>null,
  disconnected:()=>makeHostResponse({id:machine,status:'disconnected'}),
  suspended:()=>({...live(machine),lifecycle:{phase:'suspended'}}),
};
it.each(Object.keys(gone) as Array<keyof typeof gone>)('refuses a Guard decision when the machine is %s afterwards, although BB still names it',async kind=>{
  const b=bench();await b.lookup();
  const decision=vi.fn(async(hostId:string)=>{
    b.host.mockImplementation(async()=>gone[kind]());
    return {schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct'};
  });
  b.config.mockClear();b.host.mockClear();
  const check=createGuardNetworkCheck(serverGuardRead({serverHost:b.lookup,decision}));
  await expect(check('codex')).rejects.toMatchObject({code:'VPN_GUARD_UNAVAILABLE'});
  expect(decision).toHaveBeenCalledTimes(1);
  // One look before the decision and one after it. The configuration cannot overrule the registry.
  expect(b.host).toHaveBeenCalledTimes(2);expect(b.config).not.toHaveBeenCalled();
  b.host.mockImplementation(async id=>live(id));
  expect(await b.lookup()).toBe(machine);
});
it.each(['disconnected','renamed'] as const)('gives none of 4 readers a permission when the machine is %s during the last look',async kind=>{
  const b=bench();await b.lookup();
  let decided=false;
  const decision=vi.fn(async(hostId:string)=>{decided=true;return {schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct'};});
  // BB's configuration keeps naming the same machine, as it does for a disconnected one.
  b.config.mockResolvedValue(machine);
  b.host.mockImplementation(async id=>{
    if(!decided)return live(id);
    if(kind==='disconnected')return gone.disconnected();
    b.name(other);return live(id);
  });
  const check=createGuardNetworkCheck(serverGuardRead({serverHost:b.lookup,decision}));
  const results=await Promise.allSettled(Array.from({length:4},()=>check('codex')));
  expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(0);
  expect(decision).toHaveBeenCalledTimes(1);
});
it('keeps the identity of a disconnected machine for its account routes, but not of a removed one',async()=>{
  const b=bench();await b.identity();
  b.host.mockImplementation(async()=>gone.disconnected());
  expect(await b.identity()).toBe(machine);expect(await b.lookup()).toBeNull();
  b.host.mockImplementation(async()=>gone.removed());
  await expect(b.identity()).rejects.toThrow();
  b.host.mockImplementation(async()=>gone.another());
  expect(await b.identity()).toBeNull();
});

it.each(['lookup','identity'] as const)('refuses when the name changes while the registry answers: %s',async kind=>{
  const b=bench();await b[kind]();
  b.host.mockImplementationOnce(async id=>{b.name(other);return live(id);});
  expect(await b[kind]()).toBeNull();
  expect(await b[kind]()).toBe(other);
  // The same applies while BB answers its configuration.
  b.name(null);b.config.mockImplementationOnce(async()=>{b.name(machine);return other;});
  expect(await b[kind]()).toBeNull();
});

it('asks BB and the registry every time without a file',async()=>{
  const b=bench(null);b.config.mockResolvedValue(machine);
  expect(await b.lookup()).toBe(machine);expect(await b.lookup()).toBe(machine);
  expect(b.config).toHaveBeenCalledTimes(2);expect(b.host).toHaveBeenCalledTimes(2);
  b.host.mockImplementation(async()=>gone.disconnected());
  expect(await b.lookup()).toBeNull();
  b.config.mockResolvedValue(null);expect(await b.lookup()).toBeNull();
});
it.each(['','../secret','two\nlines','x'.repeat(129),'x'.repeat(5000)])('refuses an unusable name without asking BB: %j',async name=>{
  const b=bench(name);b.config.mockResolvedValue(machine);
  await expect(b.lookup()).rejects.toThrow('unusable');await expect(b.identity()).rejects.toThrow('unusable');await b.warm();
  expect(b.config).not.toHaveBeenCalled();expect(b.host).not.toHaveBeenCalled();
});

it('keeps the first BB answer for later callers when an impatient caller leaves',async()=>{
  const b=bench();let answer!:(name:string)=>void;const signals:AbortSignal[]=[];
  b.config.mockImplementation(signal=>{signals.push(signal);return new Promise(resolve=>{answer=resolve;});});
  const caller=new AbortController(),left=b.lookup(caller.signal);
  await vi.waitFor(()=>expect(b.config).toHaveBeenCalledTimes(1));
  caller.abort(Error('left'));
  await expect(left).rejects.toThrow('left');
  expect(signals[0]!.aborted).toBe(false);
  const later=[b.lookup(),b.lookup()];
  await new Promise(resolve=>setTimeout(resolve,5));
  answer(machine);
  expect(await Promise.all(later)).toEqual([machine,machine]);
  expect(b.config).toHaveBeenCalledTimes(1);expect(b.host).toHaveBeenCalledTimes(2);
});

it('does not return a shared BB answer that predates the caller',async()=>{
  const b=bench();let answer!:(name:string)=>void;
  b.config.mockImplementationOnce(()=>new Promise(resolve=>{answer=resolve;})).mockResolvedValue(other);
  const first=b.lookup();
  await vi.waitFor(()=>expect(b.config).toHaveBeenCalledTimes(1));
  const second=b.lookup();
  await new Promise(resolve=>setTimeout(resolve,5));
  b.name(other);answer(machine);
  expect(await Promise.all([first,second])).toEqual([null,null]);
  expect(await b.lookup()).toBe(other);
});

it('stops at once for a canceled caller, a stopped plugin and an unanswered confirmation',async()=>{
  const b=bench();await b.lookup();
  const caller=new AbortController();
  b.host.mockImplementation((_id,signal)=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
  b.config.mockClear();
  const pending=b.lookup(caller.signal);
  await vi.waitFor(()=>expect(b.host).toHaveBeenCalledTimes(2));
  caller.abort(Error('canceled'));
  await expect(pending).rejects.toThrow('canceled');
  expect(b.config).not.toHaveBeenCalled();
  await expect(b.lookup(caller.signal)).rejects.toThrow('canceled');

  const stopped=bench();stopped.config.mockImplementation(()=>new Promise(()=>{}));
  const waiting=stopped.lookup();
  await vi.waitFor(()=>expect(stopped.config).toHaveBeenCalledTimes(1));
  stopped.lifetime.abort(Error('stopped'));
  await expect(waiting).rejects.toThrow('stopped');

  const deadline=vi.spyOn(AbortSignal,'timeout').mockReturnValueOnce(AbortSignal.abort(Error('too long')));
  try{
    await expect(bench().lookup()).rejects.toThrow('too long');
    expect(deadline).toHaveBeenCalledExactlyOnceWith(HOST_LOOKUP_TIMEOUT_MS);
  }finally{deadline.mockRestore();}
});

it.each(['pipe','link','directory'] as const)('refuses a %s in place of the file and never makes BB read it',async kind=>{
  const b=bench(null);b.config.mockResolvedValue(machine);
  if(kind==='pipe')execFileSync('mkfifo',[b.target]);
  else if(kind==='directory')mkdirSync(b.target);
  else{writeFileSync(b.target+'.other',machine);symlinkSync(b.target+'.other',b.target);}
  await expect(b.lookup()).rejects.toThrow('unusable');await expect(b.identity()).rejects.toThrow('unusable');await b.warm();
  expect(b.config).not.toHaveBeenCalled();expect(b.host).not.toHaveBeenCalled();
});

it('asks BB in advance, shares that answer with the first requests and does not remember a failure',async()=>{
  const b=bench();let answer!:(name:string)=>void;
  b.config.mockImplementationOnce(()=>new Promise(resolve=>{answer=resolve;}));
  const warming=b.warm(),first=Promise.all(Array.from({length:24},()=>b.lookup()));
  answer(machine);await warming;
  expect(new Set(await first)).toEqual(new Set([machine]));
  expect(b.config).toHaveBeenCalledTimes(1);

  const failed=bench();failed.config.mockRejectedValueOnce(Error('not ready'));
  await expect(failed.warm()).resolves.toBeUndefined();
  expect(await failed.lookup()).toBe(machine);
  expect(failed.config).toHaveBeenCalledTimes(2);
});

it('bounds a stuck registry for callers without a deadline of their own',async()=>{
  const b=bench();await b.lookup();
  b.host.mockImplementation(()=>new Promise(()=>{}));b.config.mockClear();
  const pending=b.lookup();
  await vi.waitFor(()=>expect(b.host).toHaveBeenCalledTimes(2));
  b.lifetime.abort(Error('stopped'));
  await expect(pending).rejects.toThrow('stopped');
  expect(b.config).not.toHaveBeenCalled();
});

it('gives 24 callers of a stuck Guard one refusal after two calls, then starts afresh',async()=>{
  const b=bench();await b.lookup();
  const decision=vi.fn((_host:string,_provider:unknown,signal:AbortSignal)=>new Promise<unknown>((_,reject)=>
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
  const check=createGuardNetworkCheck(serverGuardRead({serverHost:b.lookup,decision}),20);
  const results=await Promise.allSettled(Array.from({length:24},()=>check('codex')));
  expect(results.every(result=>result.status==='rejected')).toBe(true);
  expect(decision).toHaveBeenCalledTimes(2);
  decision.mockImplementation(async hostId=>({schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct'}));
  expect(await createGuardNetworkCheck(serverGuardRead({serverHost:b.lookup,decision}))('codex')).toBe('direct');
  expect(decision).toHaveBeenCalledTimes(3);
});

it('does not ask Guard after the event loop resumes past the deadline',async()=>{
  let clock=0;
  const time=vi.spyOn(performance,'now').mockImplementation(()=>clock);
  try{
    const decision=vi.fn(async(hostId:string)=>({schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct'}));
    const serverHost=vi.fn(async()=>machine).mockImplementationOnce(async()=>{clock+=4000;return machine;});
    const events:GuardDiagnostic[]=[];
    expect(await createGuardNetworkCheck(serverGuardRead({serverHost,decision}),4000,event=>events.push(event))('codex')).toBe('direct');
    expect(events).toMatchObject([{attempt:1,stage:'server-host',outcome:'timeout'},{attempt:2,outcome:'direct'}]);
    expect(decision).toHaveBeenCalledTimes(1);
  }finally{time.mockRestore();}
});

const MODELS=JSON.stringify({models:[{slug:'sample',display_name:'Sample',context_window:64_000,max_context_window:128_000,visibility:'list',
  supported_in_api:true,priority:1,supported_reasoning_levels:[],base_instructions:'Sample.',shell_type:'x',
  truncation_policy:{mode:'tokens',limit:1},support_verbosity:true,experimental_supported_tools:[]}]});
it('serves 4 parallel catalog reads in time while BB answers its configuration in 2702 ms',{timeout:30_000},async()=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'pool-server-host-'));
  cleanups.push(()=>fs.rm(dataDir,{recursive:true,force:true}));
  await fs.writeFile(path.join(dataDir,'host-id'),machine);
  let delay=0;
  const config=vi.fn(async()=>after(delay,{primaryHostId:machine})),get=vi.fn(async({hostId}:{hostId:string})=>makeHostResponse({id:hostId}));
  const callRpc=vi.fn(async()=>after(GUARD_MS,{schema:'bb-vpn-guard/network-decision/2',hostId:machine,allowed:true,reason:'direct'}));
  const host=createFakePluginHost({pluginId:'account-pool-balanced',dataDir,sdk:{
    hosts:{list:async()=>[makeHostResponse({id:machine})],get},system:{providerStates:async()=>({providers:[]}),config},
    plugins:{list:async()=>({plugins:[]}),callRpc},
  } as never});
  cleanups.push(()=>host.harness.lifecycle.dispose());
  const upstream=vi.fn<typeof fetch>(async()=>new Response(MODELS,{headers:{'content-type':'application/json','cache-control':'no-store'}}));
  await createAccountPoolPlugin({usageUrl:'data:application/json,{}',codexUsageUrl:'data:application/json,{}',fetch:upstream,fetchIpv4:upstream,
    importCodexCredentials:async()=>({accessToken:'synthetic',refreshToken:'synthetic',idToken:null,accountId:'synthetic',email:'a@example.com',expiresAt:Date.now()+432_000_000})})(host.bb);
  // Asked in advance, before any request.
  expect(config).toHaveBeenCalledTimes(1);
  const service=host.harness.behavior.runService('hub');
  cleanups.push(async()=>{service.controller.abort();await service.done;});
  const rpc=host.harness.behavior.callRpc;
  const account=accountSchema.parse(await rpc('account.add',{provider:'codex',source:{kind:'import'},label:null,priority:100}));
  await rpc('config.set',{vpnGuardEnabled:true,vpnOnlyProviders:[]});
  const issued=await host.harness.behavior.runCli(['client','add','fixture','--project','project-one','--output',path.join(dataDir,'client.token')]);
  expect(issued.exitCode,issued.stderr).toBe(0);
  const token=(await fs.readFile(path.join(dataDir,'client.token'),'utf8')).trim().split('=').at(-1)!;
  // A catalog of a version that was read before is answered from memory, without Guard and the provider.
  let version='1.0.0';
  const read=async()=>{
    const began=performance.now();
    const response=await host.harness.behavior.fetchHttp('GET',`/v1/models?client_version=${version}`,{headers:{authorization:`Bearer ${token}`}});
    await response.arrayBuffer();
    return {status:response.status,ms:performance.now()-began};
  };
  expect((await read()).status).toBe(200);
  version='2.0.0';
  delay=2702;config.mockClear();get.mockClear();callRpc.mockClear();
  const rows=await Promise.all(Array.from({length:4},read));
  expect(rows.map(row=>row.status)).toEqual([200,200,200,200]);
  expect(Math.max(...rows.map(row=>row.ms))).toBeLessThan(2702);
  expect(config).not.toHaveBeenCalled();
  // At the dispatch and after the response, each followed by its own live observation of the machine.
  expect(callRpc.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(get.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(get.mock.invocationCallOrder.at(-1)).toBeGreaterThan(callRpc.mock.invocationCallOrder.at(-1)!);

  // Guard needs a connected machine, not only a known one.
  get.mockImplementation(async({hostId})=>makeHostResponse({id:hostId,status:'disconnected'}));upstream.mockClear();callRpc.mockClear();
  expect((await read()).status).toBe(200);
  expect(callRpc).not.toHaveBeenCalled();expect(upstream).not.toHaveBeenCalled();
  version='3.0.0';
  expect((await read()).status).toBe(503);expect(upstream).not.toHaveBeenCalled();
  get.mockImplementation(async({hostId})=>makeHostResponse({id:hostId}));
  expect((await read()).status).toBe(200);

  // Assigned routes name the machine through the same source and never leave through another machine's proxy.
  let connects=0;
  const proxy=http.createServer().on('connect',(_request,socket)=>{connects++;socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');});
  await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  cleanups.push(async()=>{proxy.closeAllConnections();proxy.close();});
  get.mockClear();
  await rpc('egress.proxy',{accountId:account.id,url:`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`});
  expect(get).toHaveBeenCalled();expect(config).not.toHaveBeenCalled();
  await read();
  expect(connects).toBeGreaterThan(0);
  delay=0;
  for(const vpnGuardEnabled of [true,false]){
    await rpc('config.set',{vpnGuardEnabled});
    connects=0;upstream.mockClear();
    await fs.writeFile(path.join(dataDir,'host-id'),other);
    config.mockResolvedValue({primaryHostId:other});
    expect((await read()).status).toBe(503);
    expect(connects).toBe(0);expect(upstream).not.toHaveBeenCalled();
  }
});
