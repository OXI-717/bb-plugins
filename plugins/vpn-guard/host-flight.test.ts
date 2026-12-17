import {createFakePluginHost,makeHostResponse,makeMessageDispatchHookContext} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,it,vi} from 'vitest';
import plugin from './server.js';
import {verifiedHostResult} from './vpn-test-fixture.js';
import type {VpnEvidence} from './passive-state.js';
import type {VpnState} from './vpn-evidence.js';

// Synthetic identities only.
const hosts=['host-alpha','host-beta'] as const;
const checkIds=Array.from({length:8},(_,index)=>`00000000-0000-4000-8000-00000000000${index}`);
const pool={vpnGuardEnabled:true,vpnPolicyVersion:2,vpnOnlyProviders:['codex','claude','agy']};
type HostRead={state:VpnState;evidence?:VpnEvidence;timing?:{executionMs:number}};
function deferred<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}

async function setup() {
  const catalog=vi.fn(async(_args?:{signal?:AbortSignal})=>hosts.map(id=>makeHostResponse({id})));
  const read=vi.fn(async(_call:{hostId:string;signal?:AbortSignal;timeoutMs?:number}):Promise<HostRead>=>verifiedHostResult('connected'));
  const fake=createFakePluginHost({
    pluginId:'vpn-guard',
    sdk:{
      hosts:{list:catalog},
      plugins:{callRpc:async()=>pool as never},
      threads:{listRunning:async()=>[]},
    },
    experimental_callHostRpc:read as never,
  });
  const register=vi.spyOn(fake.bb.rpc,'register');
  await plugin(fake.bb);
  const handlers=register.mock.calls[0][1];
  register.mockRestore();
  const rpc=fake.harness.behavior.callRpc;
  await rpc('setHosts',{hostIds:[...hosts]});
  await rpc('setMode',{mode:'enforce'});
  catalog.mockClear();read.mockClear();
  const hook=fake.harness.registrations.hooks['message.dispatch']!;
  const dispatch=(hostId:string,providerId='codex')=>hook(makeMessageDispatchHookContext({
    requestedExecution:{providerId},host:{id:hostId,name:hostId},
  }));
  const native=(hostId:string,checkId:string,provider='agy')=>rpc('networkDecisionV3',{hostId,provider,checkId});
  const nativeV4=async(hostId:string,checkId:string,provider='agy')=>await rpc('networkDecisionV4',{hostId,provider,checkId}) as Record<string,unknown>;
  const readsFor=(hostId:string)=>read.mock.calls.filter(([call])=>call.hostId===hostId).length;
  return {fake,catalog,read,rpc,handlers,dispatch,native,nativeV4,readsFor};
}
const dispose=(s:Awaited<ReturnType<typeof setup>>)=>s.fake.harness.lifecycle.dispose();

afterEach(()=>vi.useRealTimers());

it('coalesces staggered catalog pressure for one second without retaining a completed result',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.catalog.mockImplementation(async()=>{await gate.promise;return hosts.map(id=>makeHostResponse({id}));});
    const a=s.nativeV4(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(1000);
    const b=s.nativeV4(hosts[1],checkIds[1]!);
    await vi.advanceTimersByTimeAsync(1);
    const c=s.nativeV4(hosts[0],checkIds[2]!);
    await vi.advanceTimersByTimeAsync(0);
    gate.resolve();
    expect((await Promise.all([a,b,c])).map(r=>r.timings)).toMatchObject([
      {hostsListJoined:false},{hostsListJoined:true},{hostsListJoined:false},
    ]);
    expect(s.catalog).toHaveBeenCalledTimes(2);
    s.catalog.mockResolvedValueOnce([]);
    expect(await s.nativeV4(hosts[0],checkIds[3]!)).toMatchObject({allowed:false,reason:'host_unavailable'});
  } finally {await dispose(s);}
});

it('never widens the evidence join window or accepts a disconnected tunnel under catalog pressure',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.read.mockImplementationOnce(async()=>{await gate.promise;return verifiedHostResult('connected');});
    const a=s.nativeV4(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(300);
    s.read.mockResolvedValueOnce(verifiedHostResult('disconnected','no_route'));
    const b=s.nativeV4(hosts[0],checkIds[1]!);
    await vi.advanceTimersByTimeAsync(0);
    gate.resolve();
    await a;
    expect(await b).toMatchObject({allowed:false,reason:'no_route'});
  } finally {await dispose(s);}
});

it('fits a delayed connected direct catalog read into the V4 budget only',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    s.read.mockClear();
    s.catalog.mockImplementation(async()=>{
      await new Promise(resolve=>setTimeout(resolve,3400));
      return hosts.map(id=>makeHostResponse({id}));
    });
    const direct=s.nativeV4(hosts[1],checkIds[0]!);
    const protectedCheck=s.nativeV4(hosts[0],checkIds[1]!);
    const dispatch=s.dispatch(hosts[1]);
    await vi.advanceTimersByTimeAsync(3400);
    expect(await protectedCheck).toMatchObject({allowed:false,reason:'timeout',timings:{totalMs:2500}});
    expect(await dispatch).toMatchObject({action:'wait'});
    expect(await direct).toMatchObject({allowed:true,hostConfirmed:true,reason:'direct',timings:{totalMs:3400}});
    expect(s.read).not.toHaveBeenCalled();
    s.catalog.mockResolvedValueOnce([]);
    expect(await s.nativeV4(hosts[1],checkIds[2]!)).toMatchObject({allowed:false,reason:'host_unavailable'});
  } finally {await dispose(s);}
});

it('does not continue on a direct budget when the machine becomes VPN-required',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const gate=deferred<void>();
    s.catalog.mockImplementationOnce(async()=>{await gate.promise;return hosts.map(id=>makeHostResponse({id}));});
    const direct=s.nativeV4(hosts[1],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(3000);
    await s.rpc('setDirectHosts',{hostIds:[]});
    gate.resolve();
    const result=await direct;
    expect(result).toMatchObject({allowed:false,temporary:true,reason:'epoch_changed'});
    expect(result).not.toHaveProperty('hostConfirmed');
  } finally {await dispose(s);}
});

it('bounds direct V4 even when the SDK ignores abort and never confirms a late result',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const gate=deferred<void>();
    s.catalog.mockImplementationOnce(async()=>{await gate.promise;return hosts.map(id=>makeHostResponse({id}));});
    const check=s.nativeV4(hosts[1],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(4000);
    gate.resolve();
    const result=await check;
    expect(result).toMatchObject({allowed:false,reason:'timeout',timings:{totalMs:4000}});
    expect(result).not.toHaveProperty('hostConfirmed');
  } finally {await dispose(s);}
});

it('keeps one catalog and one evidence read for an isolated native check',async()=>{
  const s=await setup();
  try {
    expect(await s.native(hosts[0],checkIds[0]!)).toMatchObject({allowed:true,reason:'connected'});
    expect(s.catalog).toHaveBeenCalledTimes(1);
    expect(s.read).toHaveBeenCalledTimes(1);
  } finally {await dispose(s);}
});

it('shares one in-flight catalog and evidence read between eight concurrent dispatch checks on one host',async()=>{
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.read.mockImplementation(async()=>{await gate.promise;return verifiedHostResult('connected');});
    const pending=checkIds.map(()=>s.dispatch(hosts[0]));
    await vi.waitFor(()=>expect(s.read).toHaveBeenCalled());
    await new Promise(resolve=>setTimeout(resolve,5));
    gate.resolve();
    expect(await Promise.all(pending)).toEqual(checkIds.map(()=>({action:'proceed'})));
    expect(s.catalog).toHaveBeenCalledTimes(1);
    expect(s.read).toHaveBeenCalledTimes(1);
  } finally {await dispose(s);}
});

it('lets staggered checks on the real monotonic clock join the in-flight catalog and evidence reads',async()=>{
  const s=await setup();
  try {
    const catalogGate=deferred<void>();
    const readGate=deferred<void>();
    s.catalog.mockImplementation(async()=>{await catalogGate.promise;return hosts.map(id=>makeHostResponse({id}));});
    s.read.mockImplementation(async()=>{await readGate.promise;return verifiedHostResult('connected');});
    const pending:Promise<unknown>[]=[];
    // Separate ticks 5–20 ms apart while the first catalog read is still in flight.
    for(const [index,checkId] of checkIds.entries()) {
      pending.push(index%2?Promise.resolve(s.dispatch(hosts[0])):s.native(hosts[0],checkId));
      await new Promise(resolve=>setTimeout(resolve,5+(index*7)%16));
    }
    catalogGate.resolve();
    await vi.waitFor(()=>expect(s.read).toHaveBeenCalled());
    await new Promise(resolve=>setTimeout(resolve,10));
    readGate.resolve();
    const results=await Promise.all(pending);
    expect(results.filter(value=>JSON.stringify(value).includes('proceed')||JSON.stringify(value).includes('"connected"'))).toHaveLength(8);
    expect(s.catalog).toHaveBeenCalledTimes(1);
    expect(s.read).toHaveBeenCalledTimes(1);
  } finally {await dispose(s);}
});

it('shares the catalog read across hosts, providers and admission paths but keeps evidence per host',async()=>{
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.catalog.mockImplementation(async()=>{await gate.promise;return hosts.map(id=>makeHostResponse({id}));});
    const pending=Promise.all([
      s.native(hosts[0],checkIds[0]!),s.native(hosts[1],checkIds[1]!),
      s.dispatch(hosts[0],'claude'),s.dispatch(hosts[1],'codex'),
      s.rpc('networkDecisionV2',{hostId:hosts[0],provider:'codex'}),
      s.rpc('networkDecisionV2',{hostId:hosts[0],provider:'claude'}),
    ]);
    await vi.waitFor(()=>expect(s.catalog).toHaveBeenCalled());
    await new Promise(resolve=>setTimeout(resolve,5));
    gate.resolve();
    const [a,b,c,d,e,f]=await pending;
    expect(a).toMatchObject({hostId:hosts[0],allowed:true,reason:'connected'});
    expect(b).toMatchObject({hostId:hosts[1],allowed:true,reason:'connected'});
    expect([c,d]).toEqual([{action:'proceed'},{action:'proceed'}]);
    expect([e,f]).toEqual([
      {schema:'bb-vpn-guard/network-decision/2',hostId:hosts[0],allowed:true,reason:'connected'},
      {schema:'bb-vpn-guard/network-decision/2',hostId:hosts[0],allowed:true,reason:'connected'},
    ]);
    expect(s.catalog).toHaveBeenCalledTimes(1);
    expect(s.readsFor(hosts[0])).toBe(1);
    expect(s.readsFor(hosts[1])).toBe(1);
  } finally {await dispose(s);}
});

it('never reuses a completed read: sequential checks each read fresh evidence',async()=>{
  const s=await setup();
  try {
    expect(await s.native(hosts[0],checkIds[0]!)).toMatchObject({allowed:true,reason:'connected'});
    s.read.mockResolvedValueOnce(verifiedHostResult('disconnected','no_route'));
    expect(await s.native(hosts[0],checkIds[1]!)).toMatchObject({allowed:false,temporary:false,reason:'no_route'});
    expect(await s.dispatch(hosts[0])).toEqual({action:'proceed'});
    expect(s.catalog).toHaveBeenCalledTimes(3);
    expect(s.read).toHaveBeenCalledTimes(3);
  } finally {await dispose(s);}
});

it('evaluates stale and unconfirmed shared evidence separately for every caller',async()=>{
  const s=await setup();
  try {
    const gate=deferred<void>();
    const stale=verifiedHostResult('connected');
    stale.evidence.updatedAt=Date.now()-100_000;
    s.read.mockImplementationOnce(async()=>{await gate.promise;return stale;});
    const pending=Promise.all([s.native(hosts[0],checkIds[0]!),s.native(hosts[0],checkIds[1]!),s.dispatch(hosts[0])]);
    await vi.waitFor(()=>expect(s.read).toHaveBeenCalled());
    gate.resolve();
    const [first,second,dispatched]=await pending;
    expect(first).toMatchObject({checkId:checkIds[0],allowed:false,temporary:true,reason:'file_stale_or_schema'});
    expect(second).toMatchObject({checkId:checkIds[1],allowed:false,temporary:true,reason:'file_stale_or_schema'});
    expect(dispatched).toMatchObject({action:'wait'});
    expect(s.read).toHaveBeenCalledTimes(1);
    const unconfirmed=verifiedHostResult('disconnected');
    s.read.mockResolvedValueOnce(unconfirmed);
    expect(await s.native(hosts[0],checkIds[2]!)).toMatchObject({allowed:false,temporary:true,reason:'probe_unverified'});
  } finally {await dispose(s);}
});

it('cancelling one caller leaves the shared read running for the others',async()=>{
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.read.mockImplementation(async()=>{await gate.promise;return verifiedHostResult('connected');});
    const caller=new AbortController();
    const context={experimental_caller:{kind:'client' as const},experimental_signal:caller.signal};
    const cancelled=s.handlers.networkDecisionV3({hostId:hosts[0],provider:'agy',checkId:checkIds[0]},context);
    const kept=s.native(hosts[0],checkIds[1]!);
    await vi.waitFor(()=>expect(s.read).toHaveBeenCalled());
    await new Promise(resolve=>setTimeout(resolve,5));
    caller.abort();
    expect(await cancelled).toMatchObject({allowed:false,temporary:true,reason:'cancelled'});
    expect(s.read.mock.calls[0]![0].signal?.aborted).toBe(false);
    gate.resolve();
    expect(await kept).toMatchObject({checkId:checkIds[1],allowed:true,reason:'connected'});
    expect(s.read).toHaveBeenCalledTimes(1);
  } finally {await dispose(s);}
});

it('times each caller out on its own budget and cancels a read nobody waits for',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    s.read.mockImplementation(()=>new Promise<never>(()=>{}));
    const first=s.native(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(100);
    const second=s.native(hosts[0],checkIds[1]!);
    await vi.advanceTimersByTimeAsync(2400);
    expect(await first).toMatchObject({allowed:false,temporary:true,reason:'timeout'});
    expect(s.read.mock.calls[0]![0].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await second).toMatchObject({allowed:false,temporary:true,reason:'timeout'});
    expect(s.read).toHaveBeenCalledTimes(1);
    expect(s.read.mock.calls[0]![0].signal?.aborted).toBe(true);
    s.read.mockResolvedValue(verifiedHostResult('connected'));
    const after=s.native(hosts[0],checkIds[2]!);
    await vi.advanceTimersByTimeAsync(0);
    expect(await after).toMatchObject({allowed:true,reason:'connected'});
    expect(s.read).toHaveBeenCalledTimes(2);
  } finally {await dispose(s);}
});

it('does not let a check started after a policy change join a read from the earlier policy',async()=>{
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.read.mockImplementationOnce(async()=>{await gate.promise;return verifiedHostResult('connected');});
    const earlier=s.native(hosts[0],checkIds[0]!);
    await vi.waitFor(()=>expect(s.read).toHaveBeenCalledTimes(1));
    await s.rpc('setHostManualBlock',{hostId:hosts[1],blocked:true});
    s.read.mockResolvedValueOnce(verifiedHostResult('disconnected','no_route'));
    s.read.mockResolvedValue(verifiedHostResult('disconnected','no_route'));
    const later=await s.native(hosts[0],checkIds[1]!);
    expect(later).toMatchObject({allowed:false,reason:'no_route'});
    gate.resolve();
    // The earlier check reevaluates under the new policy with a fresh read.
    expect(await earlier).toMatchObject({allowed:false,reason:'no_route'});
    expect(await s.native(hosts[1],checkIds[2]!)).toMatchObject({allowed:false,reason:'manual_block'});
  } finally {await dispose(s);}
});

it('reports a host disconnect during a shared read to every waiting caller',async()=>{
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.read.mockImplementationOnce(async()=>{await gate.promise;throw Object.assign(Error('Host is not connected'),{code:'host_unavailable'});});
    const pending=Promise.all([s.native(hosts[0],checkIds[0]!),s.native(hosts[0],checkIds[1]!)]);
    await vi.waitFor(()=>expect(s.read).toHaveBeenCalled());
    gate.resolve();
    expect(await pending).toEqual([
      expect.objectContaining({allowed:false,temporary:true,reason:'host_unavailable'}),
      expect.objectContaining({allowed:false,temporary:true,reason:'host_unavailable'}),
    ]);
    expect(s.read).toHaveBeenCalledTimes(1);
  } finally {await dispose(s);}
});

it('V4 confirms the catalog host only where Guard read it and separates timings',async()=>{
  const s=await setup();
  try {
    s.read.mockResolvedValueOnce({...verifiedHostResult('connected'),timing:{executionMs:12.34}});
    const connected=await s.nativeV4(hosts[0],checkIds[0]!);
    expect(connected).toMatchObject({schema:'bb-vpn-guard/network-decision/4',hostId:hosts[0],checkId:checkIds[0],
      allowed:true,temporary:false,reason:'connected',hostConfirmed:true});
    expect(connected.timings).toEqual({
      totalMs:expect.any(Number),poolPolicyMs:expect.any(Number),hostsListMs:expect.any(Number),
      readStateRpcMs:expect.any(Number),readStateHostMs:12.3,hostsListJoined:false,readStateJoined:false,
    });
    // An older host worker reports no execution time; Guard must not invent one.
    const legacyHost=await s.nativeV4(hosts[0],checkIds[1]!);
    expect(legacyHost.timings).toMatchObject({readStateHostMs:null});
    // Outside scope and observe never read the catalog, so the host stays unconfirmed.
    expect(await s.nativeV4('host-gamma',checkIds[2]!)).not.toHaveProperty('hostConfirmed');
    await s.rpc('setMode',{mode:'observe'});
    const observe=await s.nativeV4(hosts[0],checkIds[3]!);
    expect(observe).toMatchObject({allowed:true,reason:'observe'});
    expect(observe).not.toHaveProperty('hostConfirmed');
    await s.rpc('setMode',{mode:'enforce'});
    // A host missing from the catalog is never confirmed.
    s.catalog.mockResolvedValueOnce([makeHostResponse({id:hosts[1]})]);
    const missing=await s.nativeV4(hosts[0],checkIds[4]!);
    expect(missing).toMatchObject({allowed:false,temporary:true,reason:'host_unavailable'});
    expect(missing).not.toHaveProperty('hostConfirmed');
    s.catalog.mockResolvedValueOnce([{...makeHostResponse({id:hosts[0]}),status:'disconnected'}] as never);
    expect(await s.nativeV4(hosts[0],checkIds[5]!)).not.toHaveProperty('hostConfirmed');
    // V3 output keeps its exact older shape for older Pooler clients.
    expect(Object.keys(await s.native(hosts[0],checkIds[6]!) as object).sort())
      .toEqual(['allowed','checkId','hostId','reason','schema','temporary']);
  } finally {await dispose(s);}
});

it('V4 confirms the catalog host for a connected direct host and for evidence-based denials',async()=>{
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const direct=await s.nativeV4(hosts[1],checkIds[0]!);
    expect(direct).toMatchObject({allowed:true,reason:'direct',hostConfirmed:true});
    expect(direct.timings).toMatchObject({readStateRpcMs:null,readStateHostMs:null});
    s.read.mockResolvedValueOnce(verifiedHostResult('disconnected','no_route'));
    expect(await s.nativeV4(hosts[0],checkIds[1]!)).toMatchObject({allowed:false,reason:'no_route',hostConfirmed:true});
    await s.rpc('setHostManualBlock',{hostId:hosts[0],blocked:true});
    const blocked=await s.nativeV4(hosts[0],checkIds[2]!);
    expect(blocked).toMatchObject({allowed:false,reason:'manual_block'});
    expect(blocked).not.toHaveProperty('hostConfirmed');
  } finally {await dispose(s);}
});

it('logs slow admission timings without host or evidence details',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    s.read.mockImplementationOnce(async()=>{await new Promise(resolve=>setTimeout(resolve,1200));return {...verifiedHostResult('connected'),timing:{executionMs:1100}};});
    const result=s.native(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(1200);
    expect(await result).toMatchObject({allowed:true});
    const line=s.fake.harness.logEntries.map(entry=>entry.message).find(message=>message.startsWith('VPN Guard admission timing'));
    expect(line).toBeDefined();
    expect(line).toContain(checkIds[0]);
    expect(line).toContain('"readStateHostMs":1100');
    expect(line).not.toContain(hosts[0]);
  } finally {await dispose(s);}
});

it.each([
  ['hosts_list' as const,'catalog' as const],
  ['read_state' as const,'evidence' as const],
])('keeps measured stages and the interrupted stage %s when the budget ends',async(stage,slow)=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    s.fake.harness.sdk.stub('plugins.callRpc',async()=>{await new Promise(resolve=>setTimeout(resolve,300));return pool as never;});
    const late=deferred<void>();
    if(slow==='catalog')s.catalog.mockImplementationOnce(async()=>{await late.promise;return hosts.map(id=>makeHostResponse({id}));});
    else {
      s.catalog.mockImplementationOnce(async()=>{await new Promise(resolve=>setTimeout(resolve,400));return hosts.map(id=>makeHostResponse({id}));});
      s.read.mockImplementationOnce(async()=>{await late.promise;return {...verifiedHostResult('connected'),timing:{executionMs:5}};});
    }
    const context={experimental_caller:{kind:'client' as const}};
    const pending=s.handlers.networkDecisionV4({hostId:hosts[0],provider:'agy',checkId:checkIds[0]},context) as Promise<Record<string,unknown>>;
    await vi.advanceTimersByTimeAsync(2500);
    const result=await pending;
    expect(result).toMatchObject({allowed:false,temporary:true,reason:'timeout'});
    expect(result).not.toHaveProperty('hostConfirmed');
    const expected=slow==='catalog'
      ?{poolPolicyMs:300,hostsListMs:null,readStateRpcMs:null,readStateHostMs:null,stageAtTimeout:stage,stageElapsedMs:2200}
      :{poolPolicyMs:300,hostsListMs:400,readStateRpcMs:null,readStateHostMs:null,stageAtTimeout:stage,stageElapsedMs:1800};
    expect(result.timings).toEqual({totalMs:2500,hostsListJoined:false,readStateJoined:false,...expected});
    const snapshot=structuredClone(result);
    // A late reply after the decision was returned must not alter it.
    late.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(result).toEqual(snapshot);
  } finally {await dispose(s);}
});
