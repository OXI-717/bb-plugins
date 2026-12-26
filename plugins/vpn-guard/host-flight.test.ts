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

const transport=()=>Object.assign(Error('Connection reset'),{code:'ECONNRESET'});
async function setup() {
  const get=vi.fn(async({hostId}:{hostId:string;signal?:AbortSignal})=>makeHostResponse({id:hostId}));
  const catalog=vi.fn(async(_args?:{signal?:AbortSignal})=>hosts.map(id=>makeHostResponse({id})));
  const read=vi.fn(async(_call:{hostId:string;signal?:AbortSignal;timeoutMs?:number}):Promise<HostRead>=>verifiedHostResult('connected'));
  const fake=createFakePluginHost({
    pluginId:'vpn-guard',
    sdk:{
      hosts:{list:catalog,get:get as never},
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
  return {fake,catalog,get,read,rpc,handlers,dispatch,native,nativeV4,readsFor};
}
const dispose=(s:Awaited<ReturnType<typeof setup>>)=>s.fake.harness.lifecycle.dispose();
const poolCaller={experimental_caller:{kind:'plugin' as const,pluginId:'account-pool-balanced'}};

afterEach(()=>vi.useRealTimers());

it.each([3000,6000])('charges %i ms queued before active poll RPC entry to the transmitted deadline',async queueMs=>{
  vi.useFakeTimers();
  const s=await setup();
  try{
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const deadlineAt=Date.now()+7500;
    await vi.advanceTimersByTimeAsync(queueMs);
    const input={hostId:hosts[1],provider:'agy' as const,checkId:checkIds[0]!,deadlineAt};
    const answer=s.handlers.networkDecisionV4Poll(input,poolCaller);
    await expect(answer).resolves.toMatchObject({allowed:true,hostConfirmed:true,reason:'direct'});
    expect(s.fake.harness.logEntries).toContainEqual(expect.objectContaining({level:'info',message:
      expect.stringContaining(`"checkId":"${input.checkId}","remainingMs":${7500-queueMs}`)}));
    s.get.mockClear();
    await vi.advanceTimersByTimeAsync(7500-queueMs);
    await expect(s.handlers.networkDecisionV4Poll(input,poolCaller)).resolves.toMatchObject({allowed:false,temporary:true,reason:'timeout'});
    expect(s.get).not.toHaveBeenCalled();
    expect(s.fake.harness.logEntries).toContainEqual(expect.objectContaining({level:'warn',message:
      expect.stringContaining(`"checkId":"${input.checkId}","remainingMs":0,"budgetMs":0,"reason":"timeout"`)}));
  }finally{await dispose(s);}
});

it('rate limits standard poll diagnostics without logging input identifiers or changing a denial',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try{
    const hostId=hosts[1];
    await s.rpc('setDirectHosts',{hostIds:[hostId]});
    const poll=(index:number)=>s.handlers.networkDecisionV4Poll({hostId,provider:'agy',checkId:checkIds[index]!,deadlineAt:Date.now()+7500},poolCaller);
    const diagnostics=()=>s.fake.harness.logEntries.filter(entry=>entry.message.startsWith('VPN Guard poll RPC '));
    await expect(poll(0)).resolves.toMatchObject({allowed:true});
    expect(diagnostics().map(entry=>entry.level)).toEqual(['debug']);
    const slowHost=deferred<ReturnType<typeof makeHostResponse>>();
    s.get.mockReturnValueOnce(slowHost.promise);
    const slow=poll(1);
    await vi.advanceTimersByTimeAsync(1500);
    slowHost.resolve(makeHostResponse({id:hostId}));
    await expect(slow).resolves.toMatchObject({allowed:true});
    expect(diagnostics().map(entry=>entry.level)).toEqual(['debug','info']);
    await s.rpc('setHostManualBlock',{hostId,blocked:true});
    for(const index of [2,3,4])await expect(poll(index)).resolves.toMatchObject({allowed:false,temporary:false,reason:'manual_block'});
    expect(diagnostics().map(entry=>entry.level)).toEqual(['debug','info','warn','debug','debug']);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(poll(5)).resolves.toMatchObject({allowed:false,reason:'manual_block'});
    const warnings=diagnostics().filter(entry=>entry.level==='warn');
    expect(warnings).toHaveLength(2);
    expect(warnings[0]?.message).toContain(`"checkId":"${checkIds[2]}","remainingMs":7500`);
    expect(warnings[1]?.message).toContain(`"checkId":"${checkIds[5]}","remainingMs":7500`);
    for(const {message} of diagnostics()){
      expect(message).not.toContain(hostId);
      expect(message).not.toMatch(/deadlineAt|provider|evidence/);
    }
  }finally{await dispose(s);}
});

it('aborts an in-flight active poll on a new manual block and ignores its later positive host reply',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try{
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const gate=deferred<ReturnType<typeof makeHostResponse>>();
    s.get.mockImplementationOnce(()=>gate.promise);
    const decision=s.handlers.networkDecisionV4Poll({hostId:hosts[1],provider:'agy',checkId:checkIds[0]!,deadlineAt:Date.now()+7500},poolCaller);
    await vi.advanceTimersByTimeAsync(6000);
    const signal=s.get.mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(false);
    await s.rpc('setHostManualBlock',{hostId:hosts[1],blocked:true});
    await expect(decision).resolves.toMatchObject({allowed:false,temporary:false,reason:'manual_block'});
    expect(signal?.aborted).toBe(true);
    gate.resolve(makeHostResponse({id:hosts[1]}));
  }finally{await dispose(s);}
});

const vpnPoll=(s:Awaited<ReturnType<typeof setup>>,ms=7500,experimental_signal?:AbortSignal)=>{
  const context={...poolCaller,experimental_signal};
  return s.handlers.networkDecisionV4Poll({hostId:hosts[0],provider:'agy',checkId:checkIds[0]!,deadlineAt:Date.now()+ms},context);
};

it('allows a VPN poll after slow policy and evidence reads within one deadline',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try{
    s.fake.harness.sdk.stub('plugins.callRpc',async()=>{
      await new Promise(resolve=>setTimeout(resolve,3000));
      return pool as never;
    });
    s.read.mockImplementation(async()=>{
      // A permission waits one turn, a millisecond of the fake clock, for the other read.
      await new Promise(resolve=>setTimeout(resolve,4199));
      return verifiedHostResult('connected');
    });
    const answer=vpnPoll(s);
    await vi.advanceTimersByTimeAsync(7200);
    await expect(answer).resolves.toMatchObject({allowed:true,reason:'connected',hostConfirmed:true,
      timings:{totalMs:7200,poolPolicyMs:3000,readStateRpcMs:4200}});
  }finally{await dispose(s);}
});

it.each(['no_route','no_core','probe_failed','manual_block','pool_policy_denied','pool_policy_unavailable'] as const)(
  'returns %s immediately on a VPN poll',async reason=>{
    vi.useFakeTimers();
    const s=await setup();
    try{
      if(reason==='manual_block')await s.rpc('setHostManualBlock',{hostId:hosts[0],blocked:true});
      else if(reason.startsWith('pool_policy'))s.fake.harness.sdk.stub('plugins.callRpc',async()=>{
        if(reason==='pool_policy_unavailable')throw Error('offline');
        return {...pool,vpnGuardEnabled:false} as never;
      });
      else s.read.mockResolvedValueOnce({state:'disconnected',evidence:{state:'disconnected',reason,
        assurance:'unverified',updatedAt:Date.now(),probeAt:Date.now(),failedProbeAt:Date.now()}});
      const answer=await vpnPoll(s);
      expect(answer).toMatchObject({allowed:false,temporary:reason==='pool_policy_unavailable',reason,timings:{totalMs:0}});
      if(reason.startsWith('pool_policy')){
        expect(answer).not.toHaveProperty('hostConfirmed');
        // The machine is asked for together with the policy. Nobody waits for that answer here.
        expect(s.get).toHaveBeenCalledTimes(1);
        expect(s.read).not.toHaveBeenCalled();
      }
    }finally{await dispose(s);}
  });

it.each([0,3200])('respects %i ms remaining on a VPN poll',async ms=>{
  vi.useFakeTimers();
  const s=await setup();
  try{
    s.read.mockImplementation(()=>new Promise(()=>{}));
    const pending=vpnPoll(s,ms);
    await vi.advanceTimersByTimeAsync(ms);
    await expect(pending).resolves.toMatchObject({allowed:false,temporary:true,reason:'timeout',timings:{totalMs:ms}});
    if(!ms)expect(s.read).not.toHaveBeenCalled();
  }finally{await dispose(s);}
});

it.each(['caller','policy'])('aborts pending VPN evidence on %s interruption',async source=>{
  vi.useFakeTimers();
  const s=await setup();
  try{
    const caller=new AbortController();
    const gate=deferred<HostRead>();
    // The second one began after three seconds of silence.
    s.read.mockImplementationOnce(()=>gate.promise).mockImplementationOnce(()=>gate.promise);
    const pending=vpnPoll(s,7500,caller.signal);
    await vi.advanceTimersByTimeAsync(3100);
    const signal=s.read.mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(false);
    if(source==='caller')caller.abort();
    else await s.rpc('setHostManualBlock',{hostId:hosts[0],blocked:true});
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(true);
    gate.resolve(verifiedHostResult('connected'));
    const answer=await pending;
    expect(answer).toMatchObject({allowed:false,temporary:source==='caller',reason:source==='caller'?'cancelled':'manual_block'});
    expect(answer).not.toHaveProperty('hostConfirmed');
  }finally{await dispose(s);}
});

it('caps VPN evidence at 7.5 seconds for active polls and rejects other RPC callers',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try{
    const request={hostId:hosts[0],provider:'agy' as const,checkId:checkIds[0]!,deadlineAt:Date.now()+12000};
    await expect(s.handlers.networkDecisionV4Poll(request,{experimental_caller:{kind:'client'}})).rejects.toThrow('reserved');
    s.read.mockImplementation(()=>new Promise(()=>{}));
    const pending=s.handlers.networkDecisionV4Poll(request,poolCaller);
    await vi.advanceTimersByTimeAsync(7500);
    await expect(pending).resolves.toMatchObject({allowed:false,temporary:true,reason:'timeout',timings:{totalMs:7500}});
    expect(s.read.mock.calls[0]?.[0].signal?.aborted).toBe(true);
  }finally{await dispose(s);}
});

it('coalesces in-flight exact reads per machine without retaining a completed result',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.get.mockImplementation(async({hostId})=>{await gate.promise;return makeHostResponse({id:hostId});});
    const a=s.nativeV4(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(1000);
    const b=s.nativeV4(hosts[1],checkIds[1]!);
    await vi.advanceTimersByTimeAsync(1);
    const c=s.nativeV4(hosts[0],checkIds[2]!);
    await vi.advanceTimersByTimeAsync(0);
    gate.resolve();
    expect((await Promise.all([a,b,c])).map(r=>r.timings)).toMatchObject([
      {hostsListJoined:false},{hostsListJoined:false},{hostsListJoined:false},
    ]);
    expect(s.catalog).not.toHaveBeenCalled();
    expect(s.get).toHaveBeenCalledTimes(2);
    s.get.mockResolvedValueOnce(makeHostResponse({id:hosts[0],status:'disconnected'}));
    expect(await s.nativeV4(hosts[0],checkIds[3]!)).toMatchObject({allowed:false,reason:'host_unavailable'});
  } finally {await dispose(s);}
});

it('joins pending evidence even after 250 ms, then checks again after settlement',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.read.mockClear();
    s.read.mockImplementationOnce(async()=>{await gate.promise;return verifiedHostResult('connected');});
    const a=s.nativeV4(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(300);
    const b=s.nativeV4(hosts[0],checkIds[1]!);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.read).toHaveBeenCalledTimes(1);
    gate.resolve();
    expect(await a).toMatchObject({allowed:true,timings:{readStateJoined:false}});
    expect(await b).toMatchObject({allowed:true,timings:{readStateJoined:true}});
    s.read.mockResolvedValueOnce(verifiedHostResult('disconnected','no_route'));
    expect(await s.nativeV4(hosts[0],checkIds[2]!)).toMatchObject({allowed:false,reason:'no_route'});
  } finally {await dispose(s);}
});

it.each([
  ['connected', (id:string)=>makeHostResponse({id}), 'proceed'],
  ['wrong id', ()=>makeHostResponse({id:hosts[0]}), 'wait'],
  ['missing lifecycle', (id:string)=>({id,status:'connected'}), 'wait'],
  ['inactive lifecycle', (id:string)=>({id,status:'connected',lifecycle:{phase:'suspending'}}), 'wait'],
  ['missing status', (id:string)=>({id,lifecycle:{phase:'active'}}), 'wait'],
  ['disconnected', (id:string)=>makeHostResponse({id,status:'disconnected'}), 'wait'],
  ['transport failure', ()=>{throw transport();}, 'wait'],
])('uses only the direct dispatch point lookup: %s',async(_name,response,action)=>{
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const lookup=vi.fn(async({hostId}:{hostId:string})=>response(hostId));
    s.fake.harness.sdk.stub('hosts.get',lookup as never);
    s.catalog.mockClear();s.read.mockClear();
    expect(await s.dispatch(hosts[1])).toMatchObject({action});
    expect(lookup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({hostId:hosts[1]}));
    expect(s.catalog).not.toHaveBeenCalled();
    expect(s.read).not.toHaveBeenCalled();
  } finally {await dispose(s);}
});

it('joins a pending direct lookup across caller deadlines and reads again after it completes',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const gate=deferred<void>();
    s.get.mockImplementationOnce(async({hostId})=>{await gate.promise;return makeHostResponse({id:hostId});});
    const first=s.dispatch(hosts[1]);
    await vi.advanceTimersByTimeAsync(900);
    const second=s.dispatch(hosts[1]);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await first).toMatchObject({action:'wait',reason:expect.stringContaining('timeout')});
    expect(s.get).toHaveBeenCalledTimes(1);
    expect(s.get.mock.calls[0]![0].signal?.aborted).toBe(false);
    gate.resolve();
    expect(await second).toEqual({action:'proceed'});
    s.get.mockRejectedValueOnce(transport());
    expect(await s.dispatch(hosts[1])).toMatchObject({action:'wait'});
    expect(s.get).toHaveBeenCalledTimes(2);
  } finally {await dispose(s);}
});

it('ignores a positive direct lookup when a machine block is committed during the await',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const gate=deferred<void>();
    s.get.mockImplementationOnce(async({hostId})=>{await gate.promise;return makeHostResponse({id:hostId});});
    const pending=s.dispatch(hosts[1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.get).toHaveBeenCalledTimes(1);
    await s.rpc('setHostManualBlock',{hostId:hosts[1],blocked:true});
    gate.resolve();
    expect(await pending).toMatchObject({action:'wait',reason:expect.stringContaining('manual block')});
    expect(s.get).toHaveBeenCalledTimes(1);
  } finally {await dispose(s);}
});

it('does not share a pending direct lookup across policy generations or bypass VPN after revocation',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const gate=deferred<void>();
    s.get.mockImplementationOnce(async({hostId})=>{await gate.promise;return makeHostResponse({id:hostId});});
    const old=s.dispatch(hosts[1]);
    await vi.advanceTimersByTimeAsync(0);
    const newEpoch=deferred<void>();
    s.get.mockImplementation(async({hostId})=>{await newEpoch.promise;return makeHostResponse({id:hostId});});
    await s.rpc('setHostManualBlock',{hostId:hosts[0],blocked:true});
    const current=s.dispatch(hosts[1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.get).toHaveBeenCalledTimes(2);
    s.read.mockResolvedValue(verifiedHostResult('disconnected','no_route'));
    await s.rpc('setDirectHosts',{hostIds:[]});
    gate.resolve();
    newEpoch.resolve();
    expect(await old).toMatchObject({action:'wait',reason:expect.stringContaining('no_route')});
    expect(await current).toMatchObject({action:'wait',reason:expect.stringContaining('no_route')});
  } finally {await dispose(s);}
});

it.each([[0,250],[0.99999,500]])('requests at most one fast recheck per wait episode (jitter %s)',async (value,delay)=>{
  vi.useFakeTimers();
  const random=vi.spyOn(Math,'random').mockReturnValue(value);
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    s.get.mockRejectedValue(transport());
    const before=s.fake.harness.recheckCount;
    expect(await s.dispatch(hosts[1])).toMatchObject({action:'wait'});
    expect(s.fake.harness.recheckCount).toBe(before);
    await vi.advanceTimersByTimeAsync(delay-1);
    expect(s.fake.harness.recheckCount).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.fake.harness.recheckCount).toBe(before+1);
    expect(await s.dispatch(hosts[1])).toMatchObject({action:'wait'});
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.fake.harness.recheckCount).toBe(before+1);
  } finally {random.mockRestore();await dispose(s);}
});

it.each(['policy','dispose'] as const)('cancels a pending direct retry on %s',async(boundary)=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    s.get.mockRejectedValue(transport());
    expect(await s.dispatch(hosts[1])).toMatchObject({action:'wait'});
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    if(boundary==='policy')await s.rpc('setHostManualBlock',{hostId:hosts[1],blocked:true});
    else await dispose(s);
    expect(vi.getTimerCount()).toBe(0);
    const before=s.fake.harness.recheckCount;
    await vi.advanceTimersByTimeAsync(600);
    expect(s.fake.harness.recheckCount).toBe(before);
  } finally {if(boundary==='policy')await dispose(s);}
});

it('does not queue a fast recheck for a VPN evidence denial',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    s.read.mockResolvedValue(verifiedHostResult('disconnected','no_route'));
    const before=s.fake.harness.recheckCount;
    expect(await s.dispatch(hosts[0])).toMatchObject({action:'wait'});
    await vi.advanceTimersByTimeAsync(600);
    expect(s.fake.harness.recheckCount).toBe(before);
  } finally {await dispose(s);}
});

it('reports hook frequency and list waiter timeouts without IDs or counting point timeouts as lists',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    s.catalog.mockImplementation(()=>new Promise<never>(()=>{}));
    s.get.mockImplementation(()=>new Promise<never>(()=>{}));
    const decisions=Promise.all([s.dispatch(hosts[0]),s.dispatch(hosts[1]),s.dispatch(hosts[1],'kimi')]);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await decisions).toMatchObject([{action:'wait'},{action:'wait'},{action:'proceed'}]);
    await vi.advanceTimersByTimeAsync(57_500);
    await s.dispatch(hosts[0],'kimi');
    const logs=s.fake.harness.logEntries.map(entry=>entry.message);
    const snapshots=logs.filter(message=>message.startsWith('VPN Guard dispatch metrics '));
    expect(snapshots).toHaveLength(1);
    expect(JSON.parse(snapshots[0]!.slice(snapshots[0]!.indexOf('{')))).toEqual({
      handler:'message.dispatch',elapsedMs:60_000,hookCalls:3,protectedHookCalls:2,hostsListTimeouts:1,
    });
    const slow=logs.filter(message=>message.startsWith('VPN Guard admission timing '));
    expect(slow).toHaveLength(2);
    expect(slow.every(message=>message.includes('"handler":"message.dispatch"'))).toBe(true);
    expect([...slow,...snapshots].join('\n')).not.toMatch(/host-(alpha|beta)/);
  } finally {await dispose(s);}
});

it('fits a delayed connected catalog read into the V4 budget only',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    s.read.mockClear();
    s.get.mockImplementation(async({hostId})=>{
      await new Promise(resolve=>setTimeout(resolve,3400));
      return makeHostResponse({id:hostId});
    });
    const direct=s.nativeV4(hosts[1],checkIds[0]!);
    const protectedCheck=s.nativeV4(hosts[0],checkIds[1]!);
    const dispatch=s.dispatch(hosts[1]);
    await vi.advanceTimersByTimeAsync(3400);
    expect(await protectedCheck).toMatchObject({allowed:true,hostConfirmed:true,reason:'connected',timings:{totalMs:3400}});
    expect(await dispatch).toMatchObject({action:'wait'});
    expect(await direct).toMatchObject({allowed:true,hostConfirmed:true,reason:'direct',timings:{totalMs:3400}});
    expect(s.read).toHaveBeenCalledTimes(1);
    s.get.mockResolvedValueOnce(makeHostResponse({id:hosts[1],status:'disconnected'}));
    expect(await s.nativeV4(hosts[1],checkIds[2]!)).toMatchObject({allowed:false,reason:'host_unavailable'});
  } finally {await dispose(s);}
});

it('honors a definitive point denial during the extra direct V4 time even if the list later connects',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    s.fake.harness.sdk.stub('hosts.get',async()=>{
      await new Promise(resolve=>setTimeout(resolve,1100));
      throw {status:403};
    });
    s.catalog.mockImplementationOnce(async()=>{
      await new Promise(resolve=>setTimeout(resolve,3400));
      return hosts.map(id=>makeHostResponse({id}));
    });
    const pending=s.nativeV4(hosts[1],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(3400);
    const denied=await pending;
    expect(denied).toMatchObject({allowed:false,reason:'host_unavailable'});
    expect(denied).not.toHaveProperty('hostConfirmed');
  } finally {await dispose(s);}
});

it('does not continue a direct check when the machine becomes VPN-required',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    await s.rpc('setDirectHosts',{hostIds:[hosts[1]]});
    const gate=deferred<void>();
    s.get.mockImplementationOnce(async()=>{await gate.promise;return makeHostResponse({id:hosts[1]});});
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
    s.get.mockImplementationOnce(async()=>{await gate.promise;return makeHostResponse({id:hosts[1]});});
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
    s.read.mockResolvedValue(verifiedHostResult('disconnected','no_route'));
    await s.rpc('setHostManualBlock',{hostId:hosts[1],blocked:true});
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
    s.get.mockResolvedValueOnce(makeHostResponse({id:hosts[1]}));
    const missing=await s.nativeV4(hosts[0],checkIds[4]!);
    expect(missing).toMatchObject({allowed:false,temporary:true,reason:'host_unavailable'});
    expect(missing).not.toHaveProperty('hostConfirmed');
    s.get.mockResolvedValueOnce(makeHostResponse({id:hosts[0],status:'disconnected'}));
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
    expect(line).toContain('"handler":"networkDecisionV3"');
    expect(line).not.toContain(checkIds[0]);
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
    if(slow==='catalog')s.get.mockImplementationOnce(async({hostId})=>{await late.promise;return makeHostResponse({id:hostId});});
    else {
      s.get.mockImplementationOnce(async({hostId})=>{await new Promise(resolve=>setTimeout(resolve,400));return makeHostResponse({id:hostId});});
      s.read.mockImplementation(async()=>{await late.promise;return {...verifiedHostResult('connected'),timing:{executionMs:5}};});
    }
    const context={experimental_caller:{kind:'client' as const}};
    const pending=s.handlers.networkDecisionV4({hostId:hosts[0],provider:'agy',checkId:checkIds[0]},context) as Promise<Record<string,unknown>>;
    await vi.advanceTimersByTimeAsync(4000);
    const result=await pending;
    expect(result).toMatchObject({allowed:false,temporary:true,reason:'timeout'});
    expect(result).not.toHaveProperty('hostConfirmed');
    const expected=slow==='catalog'
      ?{poolPolicyMs:300,hostsListMs:null,readStateRpcMs:null,readStateHostMs:null,stageAtTimeout:stage,stageElapsedMs:3700}
      :{poolPolicyMs:300,hostsListMs:400,readStateRpcMs:null,readStateHostMs:null,stageAtTimeout:stage,stageElapsedMs:3600};
    expect(result.timings).toEqual({totalMs:4000,hostsListJoined:false,readStateJoined:false,...expected});
    const snapshot=structuredClone(result);
    // A late reply after the decision was returned must not alter it.
    late.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(result).toEqual(snapshot);
  } finally {await dispose(s);}
});

it('skips disconnected machines during status and keeps admission local to the requested machine',async()=>{
  const s=await setup();
  try {
    s.catalog.mockResolvedValue([makeHostResponse({id:hosts[0]}),makeHostResponse({id:hosts[1],status:'disconnected'})]);
    const snapshot=await s.rpc('status',null);
    expect(snapshot).toMatchObject({hosts:[
      {id:hosts[0],available:true,vpn:'connected'},
      {id:hosts[1],available:false,vpn:'unknown',rpc:null,evidence:null},
    ]});
    expect(await s.dispatch(hosts[0])).toEqual({action:'proceed'});
    s.get.mockResolvedValueOnce(makeHostResponse({id:hosts[1],status:'disconnected'}));
    expect(await s.nativeV4(hosts[1],checkIds[0]!)).toMatchObject({allowed:false,temporary:true,reason:'host_unavailable'});
    expect(s.readsFor(hosts[1])).toBe(0);
    s.read.mockRejectedValueOnce(Object.assign(Error('offline'),{code:'host_unavailable'}));
    expect(await s.rpc('status',null)).toMatchObject({hosts:[
      {id:hosts[0],available:false,vpn:'unknown',rpc:{category:'host_unavailable'}},
      {id:hosts[1],available:false},
    ]});
    s.catalog.mockResolvedValue([makeHostResponse({id:hosts[0]})]);
    expect(await s.nativeV4(hosts[0],checkIds[1]!)).toMatchObject({allowed:true});
  } finally {await dispose(s);}
});

it('starts V4 with one shared point read per host and still requires VPN evidence',async()=>{
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.get.mockImplementation(async({hostId})=>{await gate.promise;return makeHostResponse({id:hostId});});
    s.read.mockResolvedValue(verifiedHostResult('disconnected','no_route'));
    const group=Promise.all(checkIds.map((id,i)=>s.nativeV4(hosts[i%2],id)));
    await vi.waitFor(()=>expect(s.get).toHaveBeenCalledTimes(2));
    gate.resolve();
    for(const result of await group)expect(result).toMatchObject({allowed:false,reason:'no_route',hostConfirmed:true});
    expect(s.get).toHaveBeenCalledTimes(2);
    expect(s.catalog).not.toHaveBeenCalled();
    expect(s.read).toHaveBeenCalledTimes(2);
  } finally {await dispose(s);}
});

it.each([
  {status:403},{status:404},{status:410},{code:'host_unavailable'},{code:'host_not_found'},
  {status:401,code:'ECONNRESET'},{body:{code:'host_not_found'},code:'ETIMEDOUT'},
  {status:500},{code:'unknown_method'},new Error('ECONNRESET'),new DOMException('Stopped','AbortError'),
])('refuses a failed point read without consulting a positive list (%#)',async error=>{
  const s=await setup();
  try {
    s.get.mockRejectedValueOnce(error);
    expect(await s.nativeV4(hosts[0],checkIds[0])).toMatchObject({allowed:false,reason:'host_unavailable'});
    expect(s.catalog).not.toHaveBeenCalled();
    expect(s.read).not.toHaveBeenCalled();
  } finally {await dispose(s);}
});

it('requires a fresh exact active match after a transport failure and never caches success',async()=>{
  const s=await setup();
  try {
    const active=makeHostResponse({id:hosts[0]});
    const inactive=makeHostResponse({id:hosts[0]});
    inactive.lifecycle.phase='creating';
    s.get.mockResolvedValueOnce(active).mockRejectedValueOnce(transport()).mockResolvedValueOnce(inactive);
    for(const [i,allowed] of [true,false,false].entries())
      expect(await s.nativeV4(hosts[0],checkIds[i])).toMatchObject({allowed});
    expect(s.get).toHaveBeenCalledTimes(3);
    expect(s.catalog).not.toHaveBeenCalled();
    expect(s.read).toHaveBeenCalledTimes(1);
  } finally {await dispose(s);}
});

it.each(['wrong','offline','creating','missing lifecycle','null'])('rejects a %s single-machine response without reading VPN',async kind=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const machine=makeHostResponse({id:kind==='wrong'?hosts[1]:hosts[0],status:kind==='offline'?'disconnected':'connected'});
    if(kind==='creating')machine.lifecycle.phase='creating';
    s.get.mockResolvedValueOnce(kind==='null'?null as never:kind==='missing lifecycle'?{...machine,lifecycle:undefined} as never:machine);
    const pending=s.nativeV4(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(2500);
    const result=await pending;
    expect(result).toMatchObject({allowed:false,reason:'host_unavailable'});
    expect(result).not.toHaveProperty('hostConfirmed');
    expect(s.read).not.toHaveBeenCalled();
  } finally {await dispose(s);}
});

it('keeps the delayed point read for V3',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const lookup=vi.fn(async()=>makeHostResponse({id:hosts[0]}));
    s.fake.harness.sdk.stub('hosts.get',lookup as never);
    s.catalog.mockImplementationOnce(()=>new Promise<never>(()=>{})).mockResolvedValue([]);
    const pending=s.native(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await pending).toMatchObject({allowed:true});
    expect(await s.native(hosts[0],checkIds[1]!)).toMatchObject({allowed:false,reason:'host_unavailable'});
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {await dispose(s);}
});

it('cancels the V3 point lookup when the original list reports a disconnect',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    let signal:AbortSignal|undefined;
    s.fake.harness.sdk.stub('hosts.get',async(args:{signal:AbortSignal})=>{
      signal=args.signal;return new Promise<never>(()=>{});
    });
    const slow=deferred<void>();
    s.catalog.mockImplementationOnce(async()=>{
      await slow.promise;
      return [makeHostResponse({id:hosts[0],status:'disconnected'})];
    });
    const pending=s.native(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(1850);
    expect(signal?.aborted).toBe(false);
    slow.resolve();
    expect(await pending).toMatchObject({allowed:false,reason:'host_unavailable'});
    expect(signal?.aborted).toBe(true);
    expect(s.read).not.toHaveBeenCalled();
  } finally {await dispose(s);}
});

it('does not use a stale list response after an authoritative missing-host error',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    s.fake.harness.sdk.stub('hosts.get',async()=>{throw {status:404,body:{code:'host_not_found'}};});
    s.catalog.mockImplementationOnce(async()=>{
      await new Promise(resolve=>setTimeout(resolve,2000));
      return [makeHostResponse({id:hosts[0]})];
    });
    const pending=s.nativeV4(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await pending).toMatchObject({allowed:false,reason:'host_unavailable'});
    expect(s.read).not.toHaveBeenCalled();
  } finally {await dispose(s);}
});

it('does not start a second lookup when policy has used up the time reserve',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const lookup=vi.fn(async()=>makeHostResponse({id:hosts[0]}));
    s.fake.harness.sdk.stub('hosts.get',lookup as never);
    s.fake.harness.sdk.stub('plugins.callRpc',async()=>{await new Promise(resolve=>setTimeout(resolve,600));return pool as never;});
    s.catalog.mockImplementationOnce(()=>new Promise<never>(()=>{}));
    const pending=s.native(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await pending).toMatchObject({allowed:false,reason:'timeout'});
    expect(lookup).not.toHaveBeenCalled();
  } finally {await dispose(s);}
});

it('keeps the original deadline and records only point joins on a stalled shared lookup',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const lookup=vi.fn(async()=>new Promise<never>(()=>{}));
    s.fake.harness.sdk.stub('hosts.get',lookup);
    s.catalog.mockImplementation(()=>new Promise<never>(()=>{}));
    const group=Promise.all(checkIds.slice(0,2).map(id=>s.nativeV4(hosts[0],id)));
    await vi.advanceTimersByTimeAsync(4000);
    const results=await group;
    for(const result of results){
      expect(result).toMatchObject({allowed:false,reason:'timeout',timings:{totalMs:4000,stageAtTimeout:'hosts_list'}});
      expect(result).not.toHaveProperty('hostConfirmed');
    }
    const logs=s.fake.harness.logEntries.map(e=>e.message).filter(m=>m.startsWith('VPN Guard admission timing '));
    expect(logs.some(m=>m.includes('"hostsListJoined":false')&&m.includes('"lookupJoined":true'))).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(s.read).not.toHaveBeenCalled();
  } finally {await dispose(s);}
});

it('preserves the timeout stage when execution resumes after the deadline before the timer callback',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  const clock=vi.spyOn(performance,'now').mockReturnValue(0);
  try {
    // The machine answers after the policy, which is asked at the same time.
    s.get.mockImplementationOnce(async()=>{
      await new Promise(resolve=>setTimeout(resolve,1));
      clock.mockReturnValue(4300);
      return makeHostResponse({id:hosts[0]});
    });
    const pending=s.nativeV4(hosts[0],checkIds[0]!);
    await vi.advanceTimersByTimeAsync(1);
    const result=await pending;
    expect(result).toMatchObject({allowed:false,reason:'timeout',timings:{totalMs:4300,stageAtTimeout:'hosts_list'}});
    const line=s.fake.harness.logEntries.map(e=>e.message).find(m=>m.startsWith('VPN Guard admission timing '))!;
    expect(JSON.parse(line.slice(line.indexOf('{')))).toMatchObject({deadlineOverrunMs:300,maxTimerLagMs:4050});
  } finally {clock.mockRestore();await dispose(s);}
});

it('cancelling one wait during the V4 lookup does not cancel its peer',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const caller=new AbortController();
    const gate=deferred<void>();
    let target:AbortSignal|undefined;
    s.fake.harness.sdk.stub('hosts.get',async(args:{signal:AbortSignal})=>{
      target=args.signal;
      await gate.promise;
      return makeHostResponse({id:hosts[0]}) as never;
    });
    s.catalog.mockImplementation(()=>new Promise<never>(()=>{}));
    const context={experimental_caller:{kind:'client' as const},experimental_signal:caller.signal};
    const cancelled=s.handlers.networkDecisionV4({hostId:hosts[0],provider:'agy',checkId:checkIds[0]},context);
    const kept=s.nativeV4(hosts[0],checkIds[1]!);
    await vi.advanceTimersByTimeAsync(1900);
    caller.abort();
    expect(await cancelled).toMatchObject({allowed:false,reason:'cancelled'});
    expect(target?.aborted).toBe(false);
    gate.resolve();
    expect(await kept).toMatchObject({allowed:true,hostConfirmed:true});
    expect(s.read).toHaveBeenCalledTimes(1);
  } finally {await dispose(s);}
});

it('stops an in-flight lookup from granting access after a manual block',async()=>{
  vi.useFakeTimers();
  const s=await setup();
  try {
    const gate=deferred<void>();
    s.fake.harness.sdk.stub('hosts.get',async()=>{
      await gate.promise;
      return makeHostResponse({id:hosts[0]}) as never;
    });
    const pending=s.nativeV4(hosts[0],checkIds[1]!);
    await vi.advanceTimersByTimeAsync(1900);
    await s.rpc('setHostManualBlock',{hostId:hosts[0],blocked:true});
    gate.resolve();
    expect(await pending).toMatchObject({allowed:false,temporary:false,reason:'manual_block'});
  } finally {await dispose(s);}
});

it('isolates V4 point reads by generation and discards a stale transport failure',async()=>{
  const s=await setup();
  const gate=deferred<void>();
  try {
    s.get.mockImplementationOnce(async()=>{await gate.promise;throw transport();});
    const old=s.nativeV4(hosts[0],checkIds[0]);
    await vi.waitFor(()=>expect(s.get).toHaveBeenCalledTimes(1));
    await s.rpc('setHostManualBlock',{hostId:hosts[1],blocked:true});
    s.catalog.mockClear();
    const fresh=s.nativeV4(hosts[0],checkIds[1]);
    await vi.waitFor(()=>expect(s.get).toHaveBeenCalledTimes(2));
    expect(await fresh).toMatchObject({allowed:true});
    gate.resolve();
    expect(await old).toMatchObject({allowed:true});
    expect(s.get).toHaveBeenCalledTimes(3);
    expect(s.catalog).not.toHaveBeenCalled();
  } finally {gate.resolve();await dispose(s);}
});
