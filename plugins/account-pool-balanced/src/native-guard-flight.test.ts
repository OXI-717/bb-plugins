import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {randomUUID} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {createAccountPoolPlugin} from './server.js';

// Synthetic identities only.
const hostId='host-one';
type GuardRequest={pluginId:string;method:string;input?:unknown;signal?:AbortSignal};
const unknownMethod=()=>Object.assign(Error('unknown method'),{status:404,code:'unknown_method'});
const owner='11111111-1111-4111-8111-111111111111';

async function fixture(guard:(request:GuardRequest)=>Promise<unknown>) {
  // The lease is acquired under a plain allow so each test starts from an active lease.
  let answer=async(request:GuardRequest):Promise<unknown>=>request.method==='networkDecisionV4'
    ? v4(request,{allowed:true,reason:'connected',hostConfirmed:true}) : Promise.reject(unknownMethod());
  const catalog=vi.fn(async(_args?:{signal?:AbortSignal})=>[{id:hostId,name:'One'}]);
  const point=vi.fn(async({hostId:target}: {hostId:string;signal?:AbortSignal})=>makeHostResponse({id:target}));
  const calls:string[]=[];
  const host=createFakePluginHost({pluginId:'account-pool',sdk:{
    hosts:{list:catalog,get:point},
    plugins:{callRpc:async(request:GuardRequest)=>{
      if(request.pluginId!=='vpn-guard')throw Error('Unexpected RPC');
      // Only sessions on a direct machine use V5, see native-direct-hosts.test.ts.
      if(request.method==='networkDecisionV5')throw unknownMethod();
      calls.push(request.method);
      return answer(request) as never;
    }},
  }});
  await createAccountPoolPlugin({fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
  const cli=(...args:string[])=>host.harness.behavior.runCli(args);
  const executor={id:'native-one',accountId:'subscription-one',hostId,callerIds:[hostId],projectIds:['project-one'],enabled:true};
  expect((await cli('native','configure',JSON.stringify(executor))).exitCode).toBe(0);
  expect((await cli('native','mode','managed')).exitCode).toBe(0);
  const token=(await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId,projectId:'project-one',threadId:'thread-one'}))
    .find(entry=>entry.name==='OXI_AGY_NATIVE_TOKEN')!.value;
  const post=(input:object,signal?:AbortSignal)=>host.harness.behavior.fetchHttp('POST','/native/agy',{signal,headers:{authorization:`Bearer ${token}`},body:JSON.stringify(input)});
  expect((await cli('config','set','vpnGuardEnabled','true')).exitCode).toBe(0);
  const acquired=await post({action:'acquire',executorId:executor.id,sessionId:randomUUID()});
  expect(acquired.status).toBe(200);
  const {leaseId,state}=await acquired.json() as {leaseId:string;state:string};
  expect(state).toBe('active');
  answer=guard;
  catalog.mockClear();point.mockClear();calls.length=0;
  const acquirePeer=async(index:number,kind:'task'|'catalog'='task')=>{
    const peer={...executor,id:`native-peer-${index}`,accountId:`subscription-peer-${index}`,catalogCallerIds:[hostId]};
    expect((await cli('native','configure',JSON.stringify(peer))).exitCode).toBe(0);
    const response=await post({action:'acquire',executorId:peer.id,sessionId:randomUUID(),kind});
    expect(response.status).toBe(200);
    let lease=await response.json() as {leaseId:string;state:string};
    // A catalog lease without a process binding becomes active on its first poll.
    if(kind==='catalog')lease=await (await post({action:'poll',leaseId:lease.leaseId})).json() as typeof lease;
    expect(lease.state).toBe('active');
    return lease.leaseId;
  };
  return {host,catalog,point,calls,leaseId,post,cli,acquirePeer,poll:(signal?:AbortSignal)=>post({action:'poll',leaseId},signal)};
}
const v4=(request:GuardRequest,decision:Record<string,unknown>)=>{
  const {hostId:target,checkId}=request.input as {hostId:string;checkId:string};
  return {schema:'bb-vpn-guard/network-decision/4',hostId:target,checkId,temporary:false,...decision};
};

it('does not replace a confirmed Guard prohibition with an enrollment RPC failure',async()=>{
  const f=await fixture(async request=>v4(request,{allowed:false,reason:'manual_block'}));
  try {
    f.catalog.mockRejectedValue(new Error('Transport unavailable'));
    const response=await f.poll();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({error:'native-guard-blocked'});
    expect(response.headers.has('x-bb-native-guard-failure')).toBe(false);
    expect(response.headers.get('x-bb-native-guard-reason')).toBe('manual_block');
    expect(f.catalog).not.toHaveBeenCalled();
    expect(f.point).not.toHaveBeenCalled();
  } finally {await f.host.harness.lifecycle.dispose();}
});

it.each(['manual_block','no_route'])('does not mask %s if an event-loop stall delays the timeout timer',async reason=>{
  const f=await fixture(async request=>{
    clock.mockReturnValue(8000);
    return v4(request,{allowed:false,reason});
  });
  const clock=vi.spyOn(performance,'now').mockReturnValue(0);
  try{
    const response=await f.poll();
    expect(response.status).toBe(403);
    expect(response.headers.has('x-bb-native-guard-failure')).toBe(false);
    expect(f.point).not.toHaveBeenCalled();
  }finally{clock.mockRestore();await f.host.harness.lifecycle.dispose();}
});

it.each([[504,'timeout'],[429,'rpc_failed'],[503,'rpc_failed']])('reports local RPC %i as retryable (%s) with no downgrade',async(status,failure)=>{
  const f=await fixture(async()=>{throw Object.assign(Error('Synthetic RPC failure'),{status});});
  try{
    const response=await f.poll();
    expect(response.status).toBe(503);
    expect(response.headers.get('x-bb-native-guard-failure')).toBe(failure);
    expect(f.calls).toEqual(['networkDecisionV4Poll']);
    expect(f.point).not.toHaveBeenCalled();
  }finally{await f.host.harness.lifecycle.dispose();}
});

it('names a dropped VPN in the refusal, and only there',async()=>{
  let reason='probe_failed';
  const f=await fixture(async request=>v4(request,reason==='probe_stale'?{allowed:false,temporary:true,reason}:{allowed:false,reason}));
  try{
    const dropped=await f.poll();
    expect(dropped.status).toBe(403);
    expect(await dropped.json()).toEqual({error:'native-guard-blocked'});
    expect(dropped.headers.get('x-bb-native-guard-reason')).toBe('probe_failed');
    reason='probe_stale';
    const unconfirmed=await f.poll();
    expect(unconfirmed.status).toBe(503);
    expect(unconfirmed.headers.has('x-bb-native-guard-reason')).toBe(false);
    // An account that is off never gets as far as Guard.
    const denied=await f.post({action:'acquire',executorId:'missing-executor',sessionId:'5f0d1f2c-6c0b-4c55-9d0e-0a5f3b9f7c11'});
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({error:'native-executor-denied'});
    expect(denied.headers.has('x-bb-native-guard-reason')).toBe(false);
  }finally{await f.host.harness.lifecycle.dispose();}
});

it('detaches Guard promptly on revocation and cannot renew a released lease from a late allow',async()=>{
  let arrived!:(signal:AbortSignal)=>void;
  const entered=new Promise<AbortSignal>(resolve=>{arrived=resolve;});
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const f=await fixture(async request=>{
    arrived(request.signal!);
    await gate;
    return v4(request,{allowed:true,reason:'connected',hostConfirmed:true});
  });
  try{
    const pending=f.poll();
    const signal=await entered;
    expect((await f.post({action:'release',leaseId:f.leaseId,stopped:true})).status).toBe(200);
    const refused=await pending;
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({error:'native-lease-denied'});
    expect(signal.aborted).toBe(true);
    release();
    expect((await f.poll()).status).toBe(403);
    expect(f.calls).toEqual(['networkDecisionV4Poll']);
  }finally{release();await f.host.harness.lifecycle.dispose();}
});

it.each([3000,6000])('keeps twenty active polls alive during %i ms of local RPC latency',async latency=>{
  const checkIds:string[]=[];
  const f=await fixture(async request=>{
    if(request.method==='networkDecisionV4')return v4(request,{allowed:true,reason:'connected',hostConfirmed:true});
    expect(request.method).toBe('networkDecisionV4Poll');
    const {checkId,deadlineAt}=request.input as {checkId:string;deadlineAt:number};
    expect(deadlineAt-Date.now()).toBe(7500);
    checkIds.push(checkId);
    await new Promise(resolve=>setTimeout(resolve,latency));
    return v4(request,{allowed:true,reason:'direct',hostConfirmed:true});
  });
  try {
    const leases=[f.leaseId];
    for(let index=1;index<20;index++)leases.push(await f.acquirePeer(index));
    vi.useFakeTimers();
    const polls=leases.map(leaseId=>f.post({action:'poll',leaseId}));
    await vi.advanceTimersByTimeAsync(latency);
    const responses=await Promise.all(polls);
    expect(responses.map(response=>response.status)).toEqual(Array(20).fill(200));
    expect(checkIds).toHaveLength(1);
    const requestIds=responses.map(response=>response.headers.get('x-request-id'));
    expect(new Set(requestIds).size).toBe(20);
    const correlations=f.host.harness.inspection.logEntries.map(entry=>JSON.stringify(entry)).filter(line=>line.includes('native poll correlation'));
    expect(correlations).toHaveLength(20);
    for(const requestId of requestIds)expect(correlations.filter(line=>line.includes(requestId!)&&line.includes(checkIds[0]!))).toHaveLength(1);
    expect(f.catalog).not.toHaveBeenCalled();
    expect(f.point).not.toHaveBeenCalled();
  } finally {vi.useRealTimers();await f.host.harness.lifecycle.dispose();}
});

it('keeps catalog polls and acquires on the short Guard flight when an active task polls',async()=>{
  let delayed=false;
  const f=await fixture(async request=>{
    if(delayed){
      expect(request.input).toMatchObject(request.method==='networkDecisionV4Poll'
        ?{deadlineAt:expect.any(Number)}:{hostId});
      if(request.method!=='networkDecisionV4Poll')expect(request.input).not.toHaveProperty('deadlineAt');
      await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>{
          request.signal?.removeEventListener('abort',cancel);
          resolve();
        },6000);
        const cancel=()=>{clearTimeout(timer);reject(request.signal?.reason);};
        request.signal?.addEventListener('abort',cancel,{once:true});
      });
    }
    return v4(request,{allowed:true,reason:'connected',hostConfirmed:true});
  });
  try{
    const catalogLease=await f.acquirePeer(1,'catalog');
    f.calls.length=0;
    vi.useFakeTimers();
    delayed=true;
    const task=f.poll();
    const catalog=f.post({action:'poll',leaseId:catalogLease});
    const acquire=f.post({action:'acquire',executorId:'native-one',sessionId:randomUUID()});
    await vi.advanceTimersByTimeAsync(4500);
    expect(await Promise.race([catalog,Promise.resolve(null)])).toMatchObject({status:503});
    expect((await catalog).headers.get('x-bb-native-guard-failure')).toBe('timeout');
    expect(await Promise.race([acquire,Promise.resolve(null)])).not.toBeNull();
    expect(await Promise.race([task,Promise.resolve(null)])).toBeNull();
    expect([...f.calls].sort()).toEqual(['networkDecisionV4','networkDecisionV4Poll']);
    await vi.advanceTimersByTimeAsync(1500);
    expect((await task).status).toBe(200);
  }finally{vi.useRealTimers();await f.host.harness.lifecycle.dispose();}
});

it('does not use the poll RPC for an expired task that has not been swept yet',async()=>{
  vi.useFakeTimers();
  const f=await fixture(async request=>v4(request,{allowed:true,reason:'connected',hostConfirmed:true}));
  try{
    vi.setSystemTime(Date.now()+30001);
    const response=await f.poll();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({error:'native-stop-unconfirmed'});
    expect(f.calls).toEqual(['networkDecisionV4']);
  }finally{vi.useRealTimers();await f.host.harness.lifecycle.dispose();}
});

it('skips the Pooler catalog read when the current Guard confirmed the host in its own check',async()=>{
  const f=await fixture(async request=>{
    if(request.method!=='networkDecisionV4Poll')throw unknownMethod();
    return v4(request,{allowed:true,reason:'connected',hostConfirmed:true,
      timings:{totalMs:12,poolPolicyMs:1,hostsListMs:2,readStateRpcMs:8,readStateHostMs:3,hostsListJoined:false,readStateJoined:false}});
  });
  try {
    expect((await f.poll()).status).toBe(200);
    expect(f.calls).toEqual(['networkDecisionV4Poll']);
    expect(f.catalog).not.toHaveBeenCalled();
  } finally {await f.host.harness.lifecycle.dispose();}
});

it('shares one Guard flight and no catalog read across eight concurrent polls',async()=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const f=await fixture(async request=>{
    if(request.method!=='networkDecisionV4Poll')throw unknownMethod();
    await gate;
    return v4(request,{allowed:true,reason:'connected',hostConfirmed:true});
  });
  try {
    const polls=Array.from({length:8},()=>f.poll());
    await vi.waitFor(()=>expect(f.calls).toHaveLength(1));
    await new Promise(resolve=>setTimeout(resolve,5));
    release();
    expect((await Promise.all(polls)).map(response=>response.status)).toEqual(Array(8).fill(200));
    expect(f.calls).toEqual(['networkDecisionV4Poll']);
    expect(f.catalog).not.toHaveBeenCalled();
  } finally {await f.host.harness.lifecycle.dispose();}
});

it.each([
  ['outside scope',{allowed:true,reason:'outside_scope'}],
  ['observe',{allowed:true,reason:'observe'}],
  ['an untrusted confirmation on outside scope',{allowed:true,reason:'outside_scope',hostConfirmed:true}],
  ['an unconfirmed direct allow',{allowed:true,reason:'direct'}],
])('still requires Pooler enrollment for %s',async(_label,decision)=>{
  const f=await fixture(async request=>{
    if(request.method!=='networkDecisionV4Poll')throw unknownMethod();
    return v4(request,decision);
  });
  try {
    f.point.mockResolvedValueOnce(makeHostResponse({id:'another-host'}));
    f.point.mockResolvedValueOnce(makeHostResponse({id:hostId,status:'disconnected'}));
    const refused=await f.poll();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({error:'native-guard-unavailable'});
    expect(refused.headers.get('x-bb-native-guard-failure')).toBe('rpc_failed');
    expect((await f.poll()).status).toBe(503);
    expect((await f.poll()).status).toBe(200);
    expect(f.point).toHaveBeenCalledTimes(3);
    expect(f.catalog).not.toHaveBeenCalled();
  } finally {await f.host.harness.lifecycle.dispose();}
});

it('does not start enrollment after a validated temporary Guard denial',async()=>{
  const f=await fixture(async request=>v4(request,{allowed:false,temporary:true,reason:'host_unavailable'}));
  try {
    f.catalog.mockResolvedValue([]);
    const refused=await f.poll();
    expect(refused.status).toBe(503);
    expect(refused.headers.get('x-bb-native-guard-failure')).toBe('rpc_failed');
    expect(f.catalog).not.toHaveBeenCalled();
    expect(f.point).not.toHaveBeenCalled();
  } finally {await f.host.harness.lifecycle.dispose();}
});

it('rejects a V4 decision bound to another check or host and never treats it as confirmation',async()=>{
  const f=await fixture(async request=>({...v4(request,{allowed:true,reason:'connected',hostConfirmed:true}),checkId:randomUUID()}));
  try {
    const refused=await f.poll();
    expect(refused.status).toBe(503);
    expect(refused.headers.get('x-bb-native-guard-failure')).toBe('invalid_decision');
  } finally {await f.host.harness.lifecycle.dispose();}
});

it('falls back to V3 then V2 on unknown methods, but checks exact enrollment for every legacy allow',async()=>{
  let version:'v3'|'v2'='v3';
  const f=await fixture(async request=>{
    const {hostId:target,checkId}=request.input as {hostId:string;checkId?:string};
    if(request.method==='networkDecisionV3'&&version==='v3')
      return {schema:'bb-vpn-guard/network-decision/3',hostId:target,checkId,allowed:true,temporary:false,reason:'connected'};
    if(request.method==='networkDecisionV2')return {schema:'bb-vpn-guard/network-decision/2',hostId:target,allowed:true,reason:'connected'};
    throw unknownMethod();
  });
  try {
    expect((await f.poll()).status).toBe(200);
    expect(f.calls).toEqual(['networkDecisionV4Poll','networkDecisionV4','networkDecisionV3']);
    expect(f.point).toHaveBeenCalledTimes(1);
    // A missing V4 is remembered briefly; permissions are not.
    expect((await f.poll()).status).toBe(200);
    expect(f.calls).toEqual(['networkDecisionV4Poll','networkDecisionV4','networkDecisionV3','networkDecisionV3']);
    expect(f.point).toHaveBeenCalledTimes(2);
    version='v2';
    expect((await f.poll()).status).toBe(200);
    expect(f.calls.slice(4)).toEqual(['networkDecisionV3','networkDecisionV2']);
    f.point.mockResolvedValueOnce(makeHostResponse({id:'another-host'}));
    expect((await f.poll()).status).toBe(503);
    expect(f.calls.slice(6)).toEqual(['networkDecisionV3','networkDecisionV2']);
    expect(f.catalog).not.toHaveBeenCalled();
  } finally {await f.host.harness.lifecycle.dispose();}
});

it('logs separate Guard stage timings with the check ID for a slow or failed native check',async()=>{
  const timings={totalMs:2500,poolPolicyMs:300,hostsListMs:null,readStateRpcMs:null,readStateHostMs:null,
    hostsListJoined:false,readStateJoined:false,stageAtTimeout:'hosts_list',stageElapsedMs:2200};
  const f=await fixture(async request=>v4(request,{allowed:false,temporary:true,reason:'timeout',timings}));
  try {
    f.catalog.mockResolvedValue([{id:hostId,name:'One'}]);
    const response=await f.poll();
    expect(response.status).toBe(503);
    // Accepted as a valid V4 timeout, not rejected as an invalid decision.
    expect(response.headers.get('x-bb-native-guard-failure')).toBe('timeout');
    expect(f.catalog).not.toHaveBeenCalled();
    expect(f.calls).toEqual(['networkDecisionV4Poll']);
    const line=f.host.harness.inspection.logEntries.map(entry=>JSON.stringify(entry)).find(entry=>entry.includes('native Guard permission'));
    expect(line).toBeDefined();
    expect(line).toContain('stageAtTimeout');
    expect(line).toContain('hosts_list');
    expect(line).toContain('checkId');
    expect(line).toContain('hostLookup');
  } finally {await f.host.harness.lifecycle.dispose();}
});

it('detaches an aborted HTTP poll without cancelling a live peer',async()=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let signal:AbortSignal|undefined;
  const f=await fixture(async request=>{
    signal=request.signal;
    await gate;
    return v4(request,{allowed:true,reason:'connected',hostConfirmed:true});
  });
  try {
    const caller=new AbortController();
    const first=f.poll(caller.signal);
    const peer=f.poll();
    await vi.waitFor(()=>expect(signal).toBeDefined());
    caller.abort();
    expect(signal?.aborted).toBe(false);
    release();
    expect((await first).status).toBe(503);
    expect((await peer).status).toBe(200);
    expect(f.calls).toEqual(['networkDecisionV4Poll']);
  } finally {release();await f.host.harness.lifecycle.dispose();}
});

it('aborts the last poll RPC, ignores its late answer and starts a fresh flight',async()=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const signals:AbortSignal[]=[];
  const f=await fixture(async request=>{
    signals.push(request.signal!);
    if(signals.length===1)await gate;
    return v4(request,{allowed:true,reason:'outside_scope'});
  });
  try {
    const caller=new AbortController();
    const pending=f.poll(caller.signal);
    await vi.waitFor(()=>expect(signals).toHaveLength(1));
    caller.abort();
    await vi.waitFor(()=>expect(signals[0].aborted).toBe(true));
    expect((await pending).status).toBe(503);
    expect((await f.poll()).status).toBe(200);
    release();
    await new Promise(resolve=>setImmediate(resolve));
    expect(f.point).toHaveBeenCalledTimes(1);
    expect(signals).toHaveLength(2);
  } finally {release();await f.host.harness.lifecycle.dispose();}
});

it('never starts enrollment after a stalled Guard RPC exhausts the monotonic budget',async()=>{
  const f=await fixture(async request=>{
    clock.mockReturnValue(8000);
    return v4(request,{allowed:true,reason:'outside_scope'});
  });
  const clock=vi.spyOn(performance,'now').mockReturnValue(0);
  try {
    const reply=await f.poll();
    expect(reply.headers.get('x-bb-native-guard-failure')).toBe('timeout');
    expect(f.catalog).not.toHaveBeenCalled();
    expect(f.point).not.toHaveBeenCalled();
  } finally {clock.mockRestore();await f.host.harness.lifecycle.dispose();}
});

it('aborts an unfinished exact enrollment read at its short deadline and admits a fresh poll',async()=>{
  const f=await fixture(async request=>v4(request,{allowed:true,reason:'outside_scope'}));
  vi.useFakeTimers();
  try {
    f.point.mockImplementationOnce(()=>new Promise(()=>{}));
    const pending=f.poll();
    await vi.advanceTimersByTimeAsync(1499);
    const signal=f.point.mock.calls[0]?.[0]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect((await pending).headers.get('x-bb-native-guard-failure')).toBe('timeout');
    expect((await f.poll()).status).toBe(200);
    expect(f.point).toHaveBeenCalledTimes(2);
    expect(f.catalog).not.toHaveBeenCalled();
  } finally {vi.useRealTimers();await f.host.harness.lifecycle.dispose();}
});

const pollLines=(f:Awaited<ReturnType<typeof fixture>>)=>f.host.harness.inspection.logEntries
  .map(entry=>JSON.stringify(entry)).filter(line=>/native (poll|Guard|admission)/.test(line));

it('replaces a line per ordinary successful poll with a minute summary',async()=>{
  const f=await fixture(async request=>v4(request,{allowed:true,reason:'connected',hostConfirmed:true}));
  try{
    vi.useFakeTimers();
    for(let index=0;index<30;index++)expect((await f.poll()).status).toBe(200);
    expect(pollLines(f)).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    const lines=pollLines(f);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('native poll summary');
    expect(lines[0]!.replaceAll('\\','')).toContain('"polls":30');
  }finally{vi.useRealTimers();await f.host.harness.lifecycle.dispose();}
});

it('still writes refusals, changed decisions and recovery at once',async()=>{
  let decision:Record<string,unknown>={allowed:true,reason:'connected',hostConfirmed:true};
  const f=await fixture(async request=>v4(request,decision));
  try{
    expect((await f.poll()).status).toBe(200);
    expect(pollLines(f)).toEqual([]);
    decision={allowed:true,reason:'outside_scope'};
    expect((await f.poll()).status).toBe(200);
    expect(pollLines(f)).toEqual([expect.stringContaining('previousDecision')]);
    decision={allowed:false,reason:'manual_block'};
    const refused=await f.poll();
    expect(refused.status).toBe(403);
    expect(pollLines(f).filter(line=>line.includes('native admission rejected')&&line.includes(refused.headers.get('x-request-id')!))).toHaveLength(1);
    decision={allowed:true,reason:'outside_scope'};
    const recovered=await f.poll();
    expect(recovered.status).toBe(200);
    expect(pollLines(f).filter(line=>line.includes('native poll correlation')&&line.includes(recovered.headers.get('x-request-id')!))).toHaveLength(1);
  }finally{await f.host.harness.lifecycle.dispose();}
});

it('admits a poll that arrives at the end of a stalled check and refuses the first one retryably',async()=>{
  let stalled=false;const checks:string[]=[];
  const f=await fixture(async request=>{
    if(stalled){
      checks.push((request.input as {checkId:string}).checkId);
      if(checks.length===1)return new Promise(()=>{});
      await new Promise(resolve=>setTimeout(resolve,2000));
    }
    return v4(request,{allowed:true,reason:'connected',hostConfirmed:true});
  });
  try{
    const peer=await f.acquirePeer(1);
    vi.useFakeTimers();stalled=true;
    const first=f.poll();
    await vi.advanceTimersByTimeAsync(7000);
    const late=f.post({action:'poll',leaseId:peer});
    await vi.advanceTimersByTimeAsync(2000);
    // Installed launchers repeat an active poll only on this code with this header.
    expect((await first).status).toBe(503);
    expect(await (await first).json()).toEqual({error:'native-guard-unavailable'});
    expect((await first).headers.get('x-bb-native-guard-failure')).toBe('timeout');
    expect((await late).status).toBe(200);
    expect(checks).toHaveLength(2);
  }finally{vi.useRealTimers();await f.host.harness.lifecycle.dispose();}
});

it('refuses fifteen polls of two overlapping checks when one of them reports a prohibition',async()=>{
  let held=false;const answers:Array<(decision:Record<string,unknown>)=>void>=[];
  const f=await fixture(async request=>held
    ? new Promise(resolve=>{answers.push(decision=>resolve(v4(request,decision)));})
    : v4(request,{allowed:true,reason:'connected',hostConfirmed:true}));
  try{
    const leases=[f.leaseId];
    for(let index=1;index<15;index++)leases.push(await f.acquirePeer(index));
    vi.useFakeTimers();held=true;
    const polls:ReturnType<typeof f.post>[]=[];
    for(const leaseId of leases){polls.push(f.post({action:'poll',leaseId}));await vi.advanceTimersByTimeAsync(150);}
    expect(answers).toHaveLength(2);
    answers[0]!({allowed:false,reason:'manual_block'});await vi.advanceTimersByTimeAsync(0);
    answers[1]!({allowed:true,reason:'connected',hostConfirmed:true});
    expect((await Promise.all(polls)).map(response=>response.status)).toEqual(Array(15).fill(403));
  }finally{vi.useRealTimers();await f.host.harness.lifecycle.dispose();}
});
