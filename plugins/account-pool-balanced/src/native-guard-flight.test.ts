import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {randomUUID} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {createAccountPoolPlugin} from './management-test-fixture.js';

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
  const calls:string[]=[];
  const host=createFakePluginHost({pluginId:'account-pool',sdk:{
    hosts:{list:catalog},
    plugins:{callRpc:async(request:GuardRequest)=>{
      if(request.pluginId!=='vpn-guard')throw Error('Unexpected RPC');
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
  catalog.mockClear();calls.length=0;
  return {host,catalog,calls,post,cli,poll:(signal?:AbortSignal)=>post({action:'poll',leaseId},signal)};
}
const v4=(request:GuardRequest,decision:Record<string,unknown>)=>{
  const {hostId:target,checkId}=request.input as {hostId:string;checkId:string};
  return {schema:'bb-vpn-guard/network-decision/4',hostId:target,checkId,temporary:false,...decision};
};

it('skips the Pooler catalog read when the current Guard confirmed the host in its own check',async()=>{
  const f=await fixture(async request=>{
    if(request.method!=='networkDecisionV4')throw unknownMethod();
    return v4(request,{allowed:true,reason:'connected',hostConfirmed:true,
      timings:{totalMs:12,poolPolicyMs:1,hostsListMs:2,readStateRpcMs:8,readStateHostMs:3,hostsListJoined:false,readStateJoined:false}});
  });
  try {
    expect((await f.poll()).status).toBe(200);
    expect(f.calls).toEqual(['networkDecisionV4']);
    expect(f.catalog).not.toHaveBeenCalled();
  } finally {await f.host.harness.lifecycle.dispose();}
});

it('shares one Guard flight and no catalog read across eight concurrent polls',async()=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const f=await fixture(async request=>{
    if(request.method!=='networkDecisionV4')throw unknownMethod();
    await gate;
    return v4(request,{allowed:true,reason:'connected',hostConfirmed:true});
  });
  try {
    const polls=Array.from({length:8},()=>f.poll());
    await vi.waitFor(()=>expect(f.calls).toHaveLength(1));
    await new Promise(resolve=>setTimeout(resolve,5));
    release();
    expect((await Promise.all(polls)).map(response=>response.status)).toEqual(Array(8).fill(200));
    expect(f.calls).toEqual(['networkDecisionV4']);
    expect(f.catalog).not.toHaveBeenCalled();
  } finally {await f.host.harness.lifecycle.dispose();}
});

it.each([
  ['outside scope',{allowed:true,reason:'outside_scope'}],
  ['observe',{allowed:true,reason:'observe'}],
  ['an untrusted confirmation on outside scope',{allowed:true,reason:'outside_scope',hostConfirmed:true}],
  ['an untrusted confirmation on a manual block',{allowed:false,reason:'manual_block',hostConfirmed:true}],
])('still requires Pooler enrollment for %s',async(_label,decision)=>{
  const f=await fixture(async request=>{
    if(request.method!=='networkDecisionV4')throw unknownMethod();
    return v4(request,decision);
  });
  try {
    f.catalog.mockResolvedValue([]);
    const refused=await f.poll();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({error:'native-guard-unavailable'});
    expect(refused.headers.get('x-bb-native-guard-failure')).toBe('rpc_failed');
    expect(f.catalog).toHaveBeenCalledTimes(1);
    f.catalog.mockResolvedValue([{id:hostId,name:'One'}]);
    expect((await f.poll()).status).toBe(decision.allowed?200:403);
    expect(f.catalog).toHaveBeenCalledTimes(2);
  } finally {await f.host.harness.lifecycle.dispose();}
});

it('keeps the enrollment failure ahead of an unconfirmed Guard denial',async()=>{
  const f=await fixture(async request=>v4(request,{allowed:false,temporary:true,reason:'host_unavailable'}));
  try {
    f.catalog.mockResolvedValue([]);
    const refused=await f.poll();
    expect(refused.status).toBe(503);
    expect(refused.headers.get('x-bb-native-guard-failure')).toBe('rpc_failed');
    expect(f.catalog).toHaveBeenCalledTimes(1);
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

it('falls back to V3 then V2 for older Guard versions with the original enrollment order',async()=>{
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
    expect(f.calls).toEqual(['networkDecisionV4','networkDecisionV3']);
    expect(f.catalog).toHaveBeenCalledTimes(1);
    // A missing V4 is remembered briefly; permissions are not.
    expect((await f.poll()).status).toBe(200);
    expect(f.calls).toEqual(['networkDecisionV4','networkDecisionV3','networkDecisionV3']);
    expect(f.catalog).toHaveBeenCalledTimes(2);
    version='v2';
    expect((await f.poll()).status).toBe(200);
    expect(f.calls.slice(3)).toEqual(['networkDecisionV3','networkDecisionV2']);
    f.catalog.mockResolvedValue([]);
    expect((await f.poll()).status).toBe(503);
    expect(f.calls.slice(5)).toEqual([]);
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
    expect(f.calls).toEqual(['networkDecisionV4']);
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
    expect(f.calls).toEqual(['networkDecisionV4']);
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
    expect(f.catalog).toHaveBeenCalledTimes(1);
    expect(signals).toHaveLength(2);
  } finally {release();await f.host.harness.lifecycle.dispose();}
});

it('never starts enrollment after a stalled Guard RPC exhausts the monotonic budget',async()=>{
  const f=await fixture(async request=>{
    clock.mockReturnValue(4500);
    return v4(request,{allowed:true,reason:'outside_scope'});
  });
  const clock=vi.spyOn(performance,'now').mockReturnValue(0);
  try {
    const reply=await f.poll();
    expect(reply.headers.get('x-bb-native-guard-failure')).toBe('timeout');
    expect(f.catalog).not.toHaveBeenCalled();
  } finally {clock.mockRestore();await f.host.harness.lifecycle.dispose();}
});

it('aborts an unfinished enrollment read at the poll deadline and admits a fresh poll',async()=>{
  const f=await fixture(async request=>v4(request,{allowed:true,reason:'outside_scope'}));
  vi.useFakeTimers();
  try {
    f.catalog.mockImplementationOnce(()=>new Promise(()=>{}));
    const pending=f.poll();
    await vi.advanceTimersByTimeAsync(4499);
    const signal=f.catalog.mock.calls[0]?.[0]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect((await pending).headers.get('x-bb-native-guard-failure')).toBe('timeout');
    expect((await f.poll()).status).toBe(200);
    expect(f.catalog).toHaveBeenCalledTimes(2);
  } finally {vi.useRealTimers();await f.host.harness.lifecycle.dispose();}
});
