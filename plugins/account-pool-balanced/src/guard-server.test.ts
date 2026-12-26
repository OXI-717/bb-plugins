import {expect,it,vi} from 'vitest';
import {createGuardNetworkCheck,type GuardDiagnostic} from './guard-network.js';
import {serverGuardRead,runGuardProbe,guardProbeSchema,type GuardServerAccess} from './guard-server.js';

const host='host_poolserver';
const direct={schema:'bb-vpn-guard/network-decision/2',hostId:host,allowed:true,reason:'direct'};
function access():GuardServerAccess{return {serverHost:vi.fn(async()=>host),decision:vi.fn(async()=>direct)};}

it('batches concurrent cross-provider lookups but always checks again after the decisions',async()=>{
 const a=access(),check=createGuardNetworkCheck(serverGuardRead(a));
 vi.mocked(a.decision).mockImplementation(async(_host,provider)=>{
  if(provider==='claude'){await Promise.resolve();await Promise.resolve();}
  return direct;
 });
 const burst=()=>Promise.all([check('cursor'),check('codex'),check('claude')]);
 await expect(burst()).resolves.toEqual(['direct','direct','direct']);
 expect(a.serverHost).toHaveBeenCalledTimes(2);
 expect(a.decision).toHaveBeenCalledTimes(3);
 vi.mocked(a.serverHost).mockResolvedValue('host_moved');
 const results=await Promise.allSettled([check('cursor'),check('codex'),check('claude')]);
 expect(results.map(r=>r.status)).toEqual(['rejected','rejected','rejected']);
 expect(a.serverHost).toHaveBeenCalledTimes(3);
 expect(a.decision).toHaveBeenCalledTimes(6);
});

it('never joins a host check started before the decision, even within the same millisecond',async()=>{
 vi.useFakeTimers();
 try {
  const a=access(),check=createGuardNetworkCheck(serverGuardRead(a));
  await check('cursor');
  let release!:()=>void,start!:()=>void;
  const started=new Promise<void>(resolve=>{start=resolve;});
  vi.mocked(a.serverHost).mockImplementationOnce(()=>new Promise(resolve=>{release=()=>resolve(host);start();}))
    .mockResolvedValue('host_moved');
  const earlier=check('cursor').catch(e=>e);
  await started;
  const later=check('codex').catch(e=>e);
  expect(await later).toMatchObject({code:'VPN_GUARD_UNAVAILABLE'});
  release();
  expect(await earlier).toMatchObject({code:'VPN_GUARD_UNAVAILABLE'});
 } finally {vi.useRealTimers();}
});

it('rejects late HTTP allows when a blocked event loop postpones timeout callbacks',async()=>{
 let clock=0;
 const time=vi.spyOn(performance,'now').mockImplementation(()=>clock);
 try {
  const a=access();
  vi.mocked(a.decision).mockImplementation(async()=>{clock+=4001;return direct;});
  await expect(createGuardNetworkCheck(serverGuardRead(a))('cursor')).rejects.toMatchObject({failureReason:'timeout'});
  expect(a.decision).toHaveBeenCalledTimes(2);
  expect(a.serverHost).toHaveBeenCalledTimes(1);
 } finally {time.mockRestore();}
});

it('logs only a bound V2 reason and check ID and never masks a late block with a server-host recheck',async()=>{
 const time=vi.spyOn(performance,'now').mockReturnValue(0);
 try{
  const a=access(),observe=vi.fn();
  vi.mocked(a.decision).mockImplementation(async()=>{
   time.mockReturnValue(4500);
   return {...direct,allowed:false,reason:'manual_block'};
  });
  await expect(createGuardNetworkCheck(serverGuardRead(a),4000,observe)('cursor')).rejects.toMatchObject({code:'VPN_GUARD_BLOCKED'});
  expect(a.serverHost).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({checkId:expect.stringMatching(/^[a-f0-9-]{36}$/),reason:'manual_block',outcome:'blocked'}));
 }finally{time.mockRestore();}
});

for(const stage of ['server-host','guard-rpc','server-host-recheck'] as const){
 it(`rehearses a timeout at ${stage}, then obtains fresh permission`,async()=>{
  const a=access();const result=await runGuardProbe(a,{provider:'cursor',delayStage:stage,delayMs:30,delayAttempts:'first'},10);
  expect(result.allowed).toBe(true);
  expect(result.events).toMatchObject([{attempt:1,stage,outcome:'timeout'},{attempt:2,outcome:'direct'}]);
  expect(result.events[0].checkId).toBe(result.events[1].checkId);
 });
 it(`fails closed after persistent delays at ${stage}`,async()=>{
  const result=await runGuardProbe(access(),{provider:'cursor',delayStage:stage,delayMs:30,delayAttempts:'all'},10);
  expect(result).toMatchObject({allowed:false,code:'VPN_GUARD_UNAVAILABLE',reason:'timeout'});
  expect(result.events).toMatchObject([{attempt:1,stage,outcome:'timeout'},{attempt:2,stage,outcome:'timeout'}]);
 });
}
it('does not advance a late aborted host lookup into a Guard RPC',async()=>{
 vi.useFakeTimers();
 try{
  let finish:(s:string)=>void=()=>{};
  let start!:()=>void;
  const started=new Promise<void>(resolve=>{start=resolve;});
  const a=access();vi.mocked(a.serverHost).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;start();}));
  const events:GuardDiagnostic[]=[];
  const check=createGuardNetworkCheck(serverGuardRead(a),10,e=>events.push(e));
  const result=check('cursor');await started;await vi.advanceTimersByTimeAsync(10);
  expect(await result).toBe('direct');expect(a.decision).toHaveBeenCalledTimes(1);
  const recorded=JSON.stringify(events);
  finish(host);await vi.advanceTimersByTimeAsync(1);
  expect(a.decision).toHaveBeenCalledTimes(1);expect(JSON.stringify(events)).toBe(recorded);
 }finally{vi.useRealTimers();}
});
it('aborts a shared host recheck at the original deadline, not a new stage deadline',async()=>{
 vi.useFakeTimers();
 try {
  const a=access(),signals:AbortSignal[]=[];
  let deciding!:()=>void,release!:()=>void,started!:()=>void;
  const rpc=new Promise<void>(resolve=>{deciding=resolve;});
  const rechecking=new Promise<void>(resolve=>{started=resolve;});
  vi.mocked(a.serverHost).mockResolvedValueOnce(host).mockImplementationOnce(signal=>{
   signals.push(signal);
   return new Promise(resolve=>{release=()=>resolve(host);started();});
  });
  vi.mocked(a.decision).mockImplementationOnce(async(_host,_provider,signal)=>{
   signals.push(signal);
   deciding();
   return new Promise(resolve=>setTimeout(()=>resolve(direct),3000));
  });
  const events:GuardDiagnostic[]=[];
  const check=createGuardNetworkCheck(serverGuardRead(a),4000,e=>events.push(e));
  const result=check('cursor');
  await rpc;
  await vi.advanceTimersByTimeAsync(3000);
  await rechecking;
  expect(signals).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(999);
  expect(signals.every(signal=>!signal.aborted)).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(signals.every(signal=>signal.aborted)).toBe(true);
  release();
  expect(await result).toBe('direct');
  expect(events).toMatchObject([{attempt:1,stage:'server-host-recheck',outcome:'timeout',durationMs:4000},{attempt:2,outcome:'direct'}]);
 } finally {vi.useRealTimers();}
});

it('denies migration during the RPC and never logs arbitrary error data',async()=>{
 const a=access();vi.mocked(a.serverHost).mockResolvedValueOnce(host).mockResolvedValueOnce('host_different');
 const events:GuardDiagnostic[]=[];
 await expect(createGuardNetworkCheck(serverGuardRead(a),10,e=>events.push(e))('cursor')).rejects.toMatchObject({failureReason:'rpc_failed'});
 expect(events).toMatchObject([{stage:'validate-host',outcome:'rpc_failed'}]);
 const b=access();vi.mocked(b.decision).mockRejectedValue(Error('PRIVATE_CREDENTIAL_SENTINEL'));
 await expect(createGuardNetworkCheck(serverGuardRead(b),10,e=>events.push(e))('cursor')).rejects.toMatchObject({failureReason:'rpc_failed'});
 expect(JSON.stringify(events)).not.toContain('PRIVATE_CREDENTIAL_SENTINEL');
 expect(b.decision).toHaveBeenCalledTimes(1);
});
it('fits a fresh direct check into the deadline with only one authoritative lookup after warmup',async()=>{
 vi.useFakeTimers();
 try{
  const a=access(),check=createGuardNetworkCheck(serverGuardRead(a),4000);
  expect(await check('cursor')).toBe('direct');
  let start!:()=>void;
  const started=new Promise<void>(resolve=>{start=resolve;});
  vi.mocked(a.serverHost).mockClear().mockImplementation(()=>new Promise(resolve=>{start();setTimeout(()=>resolve(host),1500);}));
  vi.mocked(a.decision).mockClear().mockImplementation(()=>new Promise(resolve=>setTimeout(()=>resolve(direct),1600)));
  const result=check('cursor');
  const assertion=expect(result).resolves.toBe('direct');
  await vi.advanceTimersByTimeAsync(1600);
  await started;
  await vi.advanceTimersByTimeAsync(6400);
  await assertion;
  expect(a.serverHost).toHaveBeenCalledTimes(1);
  expect(a.decision).toHaveBeenCalledTimes(1);
  expect(vi.mocked(a.decision).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(a.serverHost).mock.invocationCallOrder[0]);
 }finally{vi.useRealTimers();}
});
it('refuses an outdated hint, then checks the newly bound host without reusing permission',async()=>{
 const a=access(),check=createGuardNetworkCheck(serverGuardRead(a));
 expect(await check('cursor')).toBe('direct');
 const next='host_different';
 vi.mocked(a.serverHost).mockResolvedValue(next);
 await expect(check('cursor')).rejects.toMatchObject({code:'VPN_GUARD_UNAVAILABLE'});
 expect(a.decision).toHaveBeenLastCalledWith(host,'cursor',expect.any(AbortSignal));
 vi.mocked(a.decision).mockResolvedValue({...direct,hostId:next});
 expect(await check('cursor')).toBe('direct');
 expect(a.decision).toHaveBeenLastCalledWith(next,'cursor',expect.any(AbortSignal));
 vi.mocked(a.decision).mockRejectedValueOnce(Error('Guard unavailable'));
 const replacement='host_replacement';
 vi.mocked(a.serverHost).mockResolvedValue(replacement);
 await expect(check('cursor')).rejects.toMatchObject({code:'VPN_GUARD_UNAVAILABLE'});
 vi.mocked(a.decision).mockResolvedValue({...direct,hostId:replacement});
 expect(await check('cursor')).toBe('direct');
 expect(a.decision).toHaveBeenLastCalledWith(replacement,'cursor',expect.any(AbortSignal));
});
it('requires a fresh authoritative host and a matching Guard reply even with a hint',async()=>{
 const a=access(),check=createGuardNetworkCheck(serverGuardRead(a));
 expect(await check('cursor')).toBe('direct');
 vi.mocked(a.serverHost).mockResolvedValueOnce(null);
 await expect(check('cursor')).rejects.toMatchObject({code:'VPN_GUARD_UNAVAILABLE'});
 vi.mocked(a.decision).mockResolvedValue({...direct,hostId:'host_different'});
 await expect(check('cursor')).rejects.toMatchObject({code:'VPN_GUARD_UNAVAILABLE'});
});
it('diagnostic failures cannot grant or deny permission',async()=>{
 await expect(createGuardNetworkCheck(serverGuardRead(access()),10,()=>{throw Error('log failed');})('cursor')).resolves.toBe('direct');
 const a=access();vi.mocked(a.decision).mockResolvedValue({...direct,allowed:false,reason:'manual_block'});
 await expect(createGuardNetworkCheck(serverGuardRead(a),10,()=>{throw Error('log failed');})('cursor')).rejects.toMatchObject({code:'VPN_GUARD_BLOCKED'});
 expect(a.decision).toHaveBeenCalledTimes(1);
});
it('shares parallel timeouts while retaining fresh host binding and one diagnostic per read',async()=>{
 vi.useFakeTimers();
 try{
  const a=access(),calls=new Map<AbortSignal,number>();
  const read=serverGuardRead(a),events:GuardDiagnostic[]=[];
  const check=createGuardNetworkCheck(async(p,s,t)=>{
   calls.set(s,1);
   if(t.attempt===1){t.stage('server-host');return new Promise(()=>{});}
   return read(p,s,t);
  },10,e=>events.push(e));
  const results=Array.from({length:32},()=>check('cursor'));
  await vi.advanceTimersByTimeAsync(10);
  expect(await Promise.all(results)).toEqual(Array(32).fill('direct'));
  expect(calls.size).toBe(2);expect(events).toHaveLength(2);
  expect(new Set(events.map(e=>e.checkId)).size).toBe(1);
  expect(a.decision).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
 }finally{vi.useRealTimers();}
});
it('bounds probe inputs and does not change policy or access a provider',async()=>{
 expect(()=>guardProbeSchema.parse({provider:'cursor',delayMs:4501})).toThrow();
 expect(()=>guardProbeSchema.parse({provider:'cursor',delayStage:'untrusted'})).toThrow();
 const a=access();vi.mocked(a.decision).mockResolvedValue({...direct,allowed:false,reason:'manual_block'});
 const result=await runGuardProbe(a,guardProbeSchema.parse({provider:'cursor'}));
 expect(result).toMatchObject({allowed:false,code:'VPN_GUARD_BLOCKED'});
 expect(a.decision).toHaveBeenCalledTimes(1);
});

it('judges OpenDesign through the OpenCode Go guard name the same way as Kimi and Z.ai', async () => {
  const a = access(), check = createGuardNetworkCheck(serverGuardRead(a));
  expect(await check('opendesign')).toBe('direct');
  expect(a.decision).toHaveBeenLastCalledWith(host, 'opencode-go', expect.any(AbortSignal));
  expect(await check('kimi')).toBe('direct');
  expect(a.decision).toHaveBeenLastCalledWith(host, 'opencode-go', expect.any(AbortSignal));
});
