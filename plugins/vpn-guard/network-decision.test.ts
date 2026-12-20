import {createFakePluginHost,makeHostResponse,makeMessageDispatchHookContext} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,it,vi} from 'vitest';
import plugin from './server.js';
import {verifiedHostResult} from './vpn-test-fixture.js';
import type {VpnEvidence} from './passive-state.js';
import type {VpnState} from './vpn-evidence.js';

const input={hostId:'test-host',provider:'codex',checkId:'782953f8-e669-4941-ba70-d78499a2530d'};
const pool={vpnGuardEnabled:true,vpnPolicyVersion:2,vpnOnlyProviders:['codex']};
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
function deferred<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}

async function setup() {
  const read=vi.fn(async(_call:{signal?:AbortSignal}):Promise<{state:VpnState;evidence?:VpnEvidence}>=>verifiedHostResult('connected'));
  const fake=createFakePluginHost({
    pluginId:'vpn-guard',
    sdk:{
      hosts:{list:async()=>[makeHostResponse({id:input.hostId})]},
      plugins:{callRpc:async()=>pool as never},
      threads:{listRunning:async()=>[]},
    },
    experimental_callHostRpc:read,
  });
  const register=vi.spyOn(fake.bb.rpc,'register');
  await plugin(fake.bb);
  const handler=register.mock.calls[0][1].networkDecisionV3;
  register.mockRestore();
  const rpc=fake.harness.behavior.callRpc;
  await rpc('setHosts',{hostIds:[input.hostId]});
  await rpc('setMode',{mode:'enforce'});
  read.mockClear();
  return {fake,read,rpc,handler,decide:()=>rpc('networkDecisionV3',input)};
}

afterEach(()=>vi.useRealTimers());

it('returns strict correlated decisions and reads fresh evidence for every check',async()=>{
  const {fake,read,rpc,decide}=await setup();
  try {
    await expect(rpc('networkDecisionV3',{...input,checkId:'invalid'})).rejects.toThrow('validation');
    expect(await decide()).toEqual({
      schema:'bb-vpn-guard/network-decision/3',hostId:input.hostId,checkId:input.checkId,
      allowed:true,temporary:false,reason:'connected',
    });
    read.mockResolvedValueOnce(verifiedHostResult('unknown'));
    expect(await decide()).toMatchObject({allowed:false,temporary:true,reason:'invalid_evidence'});
    expect(read).toHaveBeenCalledTimes(2);
  } finally {await fake.harness.lifecycle.dispose();}
});

it.each(['networkDecisionV2','networkDecisionV4'])('uses exact active host evidence without a list fallback for direct %s',async method=>{
  const {fake,read,rpc}=await setup();
  try {
    await rpc('setDirectHosts',{hostIds:[input.hostId]});
    const listed=vi.fn(async()=>[makeHostResponse({id:input.hostId})]);
    const active={id:input.hostId,status:'connected',lifecycle:{phase:'active'}};
    const point=vi.fn(async()=>active);
    fake.harness.sdk.stub('hosts.list',listed);
    fake.harness.sdk.stub('hosts.get',point);
    const args=method==='networkDecisionV2'?{hostId:input.hostId,provider:'agy'}:{...input,provider:'agy'};
    await expect(rpc(method,args)).resolves.toMatchObject({allowed:true,reason:'direct'});
    point.mockResolvedValueOnce({...active,id:'other-host'});
    await expect(rpc(method,args)).resolves.toMatchObject({allowed:false});
    point.mockResolvedValueOnce({...active,lifecycle:{phase:'suspending'}});
    await expect(rpc(method,args)).resolves.toMatchObject({allowed:false});
    point.mockRejectedValueOnce(Object.assign(new Error('Transport unavailable'),{code:'ECONNRESET'}));
    await expect(rpc(method,args)).resolves.toMatchObject({allowed:false});
    expect(point).toHaveBeenCalledTimes(4);
    expect(listed).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  } finally {await fake.harness.lifecycle.dispose();}
});

it('distinguishes fresh explicit loss from stale and unconfirmed negative evidence',async()=>{
  const {fake,read,decide}=await setup();
  try {
    const negative=verifiedHostResult('disconnected');
    read.mockResolvedValueOnce(negative);
    expect(await decide()).toMatchObject({allowed:false,temporary:true,reason:'probe_unverified'});
    read.mockResolvedValueOnce({...negative,evidence:{...negative.evidence,failedProbeAt:Date.now()-400_000}});
    expect(await decide()).toMatchObject({allowed:false,temporary:true,reason:'probe_stale'});
    read.mockResolvedValueOnce({...negative,evidence:{...negative.evidence,failedProbeAt:negative.evidence.updatedAt}});
    expect(await decide()).toMatchObject({allowed:false,temporary:false,reason:'probe_failed'});
    for(const reason of ['no_route','no_core']){
      read.mockResolvedValueOnce({...negative,evidence:{...negative.evidence,reason}});
      expect(await decide()).toMatchObject({allowed:false,temporary:false,reason});
      read.mockResolvedValueOnce({...negative,evidence:{...negative.evidence,reason,updatedAt:Date.now()-100_000}});
      expect(await decide()).toMatchObject({allowed:false,temporary:true,reason:'file_stale_or_schema'});
    }
  } finally {await fake.harness.lifecycle.dispose();}
});

it('uses one budget across policy, catalog and a host that ignores cancellation',async()=>{
  vi.useFakeTimers();
  const {fake,read,decide}=await setup();
  try {
    const initialTime=Date.now();
    const signals:AbortSignal[]=[];
    fake.harness.sdk.stub('plugins.callRpc',async(args:{signal:AbortSignal})=>{signals.push(args.signal);await wait(800);return pool as never;});
    fake.harness.sdk.stub('hosts.list',async(args:{signal:AbortSignal})=>{signals.push(args.signal);await wait(800);return [makeHostResponse({id:input.hostId})];});
    read.mockImplementationOnce(async()=>{await wait(950);return verifiedHostResult('connected');});
    const result=decide();
    await vi.advanceTimersByTimeAsync(2499);
    expect(signals).toHaveLength(2);
    // Catalog and evidence reads are shared flights with their own signals; the
    // admission budget still ends them when this check is their only caller.
    const readSignal=read.mock.calls[0][0].signal!;
    expect([...signals,readSignal].every(signal=>!signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({allowed:false,temporary:true,reason:'timeout'});
    expect(signals[0].aborted).toBe(true);
    expect(readSignal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(read).toHaveBeenCalledTimes(1);
    fake.harness.sdk.stub('hosts.list',async()=>[]);
    fake.harness.sdk.stub('plugins.callRpc',async()=>pool as never);
    expect(await fake.harness.behavior.callRpc('status',null)).toMatchObject({
      hosts:[{id:input.hostId,lastEvidenceAt:initialTime}],
    });
  } finally {await fake.harness.lifecycle.dispose();}
});

it('checks current policy when a concurrent update blocks a host with an in-flight allow',async()=>{
  const {fake,read,rpc,decide}=await setup();
  try {
    const entered=deferred<void>();
    const gate=deferred<void>();
    read.mockImplementationOnce(async()=>{entered.resolve();await gate.promise;return verifiedHostResult('connected');});
    const result=decide();
    await entered.promise;
    await rpc('setManualBlock',{blocked:true});
    gate.resolve();
    expect(await result).toMatchObject({allowed:false,temporary:false,reason:'manual_block'});
  } finally {await fake.harness.lifecycle.dispose();}
});

it('finishes as cancelled on disposal even when the policy request keeps waiting',async()=>{
  const {fake,decide}=await setup();
  const entered=deferred<AbortSignal>();
  fake.harness.sdk.stub('plugins.callRpc',async(args:{signal:AbortSignal})=>{entered.resolve(args.signal);return new Promise<never>(()=>{});});
  const result=decide();
  const signal=await entered.promise;
  await fake.harness.lifecycle.dispose();
  expect(signal.aborted).toBe(true);
  expect(await result).toMatchObject({allowed:false,temporary:true,reason:'cancelled'});
});

it('fails closed on unavailable policy and catalog and treats an explicit policy denial as hard',async()=>{
  const {fake,read,decide}=await setup();
  try {
    fake.harness.sdk.stub('plugins.callRpc',async()=>{throw Error('synthetic failure');});
    expect(await decide()).toMatchObject({allowed:false,temporary:true,reason:'pool_policy_unavailable'});
    fake.harness.sdk.stub('plugins.callRpc',async()=>({...pool,vpnOnlyProviders:[]}) as never);
    expect(await decide()).toMatchObject({allowed:false,temporary:false,reason:'pool_policy_denied'});
    fake.harness.sdk.stub('plugins.callRpc',async()=>pool as never);
    fake.harness.sdk.stub('hosts.list',async()=>[]);
    expect(await decide()).toMatchObject({allowed:false,temporary:true,reason:'host_unavailable'});
    expect(read).not.toHaveBeenCalled();
  } finally {await fake.harness.lifecycle.dispose();}
});

it('propagates caller cancellation through the same admission signal',async()=>{
  const {fake,handler}=await setup();
  try {
    const entered=deferred<AbortSignal>();
    fake.harness.sdk.stub('plugins.callRpc',async(args:{signal:AbortSignal})=>{entered.resolve(args.signal);return new Promise<never>(()=>{});});
    const caller=new AbortController();
    const context={experimental_caller:{kind:'client' as const},experimental_signal:caller.signal};
    const result=handler(input,context);
    const signal=await entered.promise;
    caller.abort();
    expect(signal.aborted).toBe(true);
    expect(await result).toMatchObject({allowed:false,temporary:true,reason:'cancelled'});
  } finally {await fake.harness.lifecycle.dispose();}
});

it('bounds dispatch waits and rechecks the queue on fresh evidence even when periodic state stayed connected',async()=>{
  vi.useFakeTimers();
  const {fake,read}=await setup();
  try {
    const hook=fake.harness.registrations.hooks['message.dispatch']!;
    const dispatch=()=>hook(makeMessageDispatchHookContext({
      requestedExecution:{providerId:input.provider},host:{id:input.hostId,name:'Test host'},
    }));
    const late=deferred<ReturnType<typeof verifiedHostResult>>();
    read.mockImplementationOnce(()=>late.promise);
    const queued=dispatch();
    await vi.advanceTimersByTimeAsync(2500);
    expect(await queued).toEqual({action:'wait',reason:'VPN Guard: timeout on selected host'});
    expect(read.mock.calls[0][0].signal?.aborted).toBe(true);
    late.resolve(verifiedHostResult('connected'));
    await vi.advanceTimersByTimeAsync(0);

    const recheck=vi.spyOn(fake.bb.experimental_hooks,'recheck').mockImplementation(async()=>{
      expect(await dispatch()).toEqual({action:'proceed'});
    });
    const cycle=fake.harness.behavior.runService('reconcile');
    cycle.controller.abort();
    await cycle.done;
    expect(recheck).toHaveBeenCalledExactlyOnceWith('message.dispatch');
    expect(read).toHaveBeenCalledTimes(3);
    const logs=fake.harness.logEntries.map(entry=>entry.message);
    expect(logs).toContain('VPN Guard dispatch action=wait reason=timeout');
    expect(logs).toContain('VPN Guard dispatch action=proceed reason=connected');
  } finally {await fake.harness.lifecycle.dispose();}
});
