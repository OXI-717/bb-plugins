import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createFakePluginHost,makeHostResponse,makeMessageDispatchHookContext} from '@get-bb/plugin-sdk/testing';
import {machineReads,SECOND_READ_AFTER_MS} from './machine-read.js';
import type {HostState} from './remote-evidence.js';
import plugin from './server.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

// Synthetic identities only.
const machine='host-alpha',other='host-beta';
const connected=()=>verifiedHostResult('connected') as HostState,off=()=>verifiedHostResult('disconnected','no_route') as HostState;
const stale=():HostState=>{const value=verifiedHostResult('connected');return {...value,evidence:{...value.evidence,updatedAt:Date.now()-91_000}} as HostState;};
const failure=(code:string)=>Object.assign(Error('Synthetic failure'),{code});
beforeEach(()=>{vi.useFakeTimers();});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});
const pass=(ms:number)=>vi.advanceTimersByTimeAsync(ms);

type Call={hostId:string;at:number;signal:AbortSignal;answer:(value:HostState)=>void;fail:(error:unknown)=>void};
function reads() {
  const calls:Call[]=[],lifetime=new AbortController();let policy=1;
  const from=performance.now();
  const target=machineReads((hostId,signal)=>new Promise((answer,fail)=>{calls.push({hostId,at:performance.now()-from,signal,answer,fail});}),lifetime.signal,()=>policy);
  const ask=(hostId=machine,timeoutMs=10_000,signal?:AbortSignal)=>{
    const asked=target.run(hostId,{generation:policy,timeoutMs,signal}).then(({value})=>value,(error:unknown)=>error as Error);
    return asked;
  };
  return {calls,target,ask,lifetime,change:()=>{policy++;target.policyChanged();},live:(hostId=machine)=>calls.filter(call=>call.hostId===hostId&&!call.signal.aborted).length};
}

describe('a machine read that hangs',()=>{
  it('gets one fresh read after three seconds, and its answer frees every check that waits',async()=>{
    const r=reads();
    const first=r.ask();await pass(2_900);
    const later=[r.ask(),r.ask()];
    expect(r.calls).toHaveLength(1);
    await pass(99);expect(r.calls).toHaveLength(1);
    // The turn that lets a waiting answer pass costs the fake clock a millisecond.
    await pass(2);expect(r.calls.map(call=>call.at)).toEqual([0,SECOND_READ_AFTER_MS+1]);
    expect(r.target.facts(machine)).toEqual({readMs:3_001,reads:2});
    await pass(200);
    const startedAt=Date.now()-200;
    r.calls[1]!.answer(connected());await pass(0);
    for(const asked of [first,...later])expect(await asked).toMatchObject({state:'connected',readAt:startedAt});
    expect(r.live()).toBe(0);
  });

  it('is never read a third time, however many checks wait and however long',async()=>{
    const r=reads();
    const asked=Array.from({length:40},()=>r.ask());
    for(let turn=0;turn<30;turn++){await pass(300);asked.push(r.ask(machine,7_500));expect(r.live()).toBeLessThanOrEqual(2);}
    expect(r.calls).toHaveLength(2);
    r.calls[0]!.fail(failure('host_rpc_timeout'));
    expect((await Promise.all(asked)).every(value=>value instanceof Error)).toBe(true);
  });

  it('may still answer itself, with the time of its own start',async()=>{
    const r=reads(),startedAt=Date.now(),asked=r.ask();
    await pass(4_000);
    r.calls[0]!.answer(connected());await pass(0);
    expect(await asked).toMatchObject({state:'connected',readAt:startedAt});
    expect(r.calls[1]!.signal.aborted).toBe(true);
  });

  it('is not repeated when the machine answers in time or the answer waits behind a stalled process',async()=>{
    const r=reads(),quick=r.ask();
    await pass(2_999);r.calls[0]!.answer(connected());expect(await quick).toMatchObject({state:'connected'});
    await pass(5_000);expect(r.calls).toHaveLength(1);
    const stalled=r.ask();await pass(0);
    // The timer comes first after a stall, the answer right behind it.
    setTimeout(()=>r.calls[1]!.answer(connected()),SECOND_READ_AFTER_MS);
    await pass(SECOND_READ_AFTER_MS);await pass(1);
    expect(await stalled).toMatchObject({state:'connected'});expect(r.calls).toHaveLength(2);
  });

  it.each([
    ['VPN off',(call:Call)=>call.answer(off()),{state:'disconnected'}],
    ['an unknown state',(call:Call)=>call.answer({state:'unknown'}),{state:'unknown'}],
    ['a permission without proof',(call:Call)=>call.answer({state:'connected'}),{state:'connected'}],
    ['old proof',(call:Call)=>call.answer(stale()),{state:'connected'}],
    ['a machine that is gone',(call:Call)=>call.fail(failure('host_unavailable')),{code:'host_unavailable'}],
    ['an answer nobody can read',(call:Call)=>call.fail(failure('invalid_output')),{code:'invalid_output'}],
  ] as [string,(call:Call)=>void,object][])('ends both reads with %s from either',async(_,answer,expected)=>{
    for(const from of [0,1]){
      const r=reads(),asked=r.ask();
      await pass(3_500);expect(r.calls).toHaveLength(2);
      answer(r.calls[from]!);await pass(0);
      expect(await asked).toMatchObject(expected);
      expect(r.live()).toBe(0);
      r.calls[1-from]!.answer(connected());await pass(0);
      expect(await asked).toMatchObject(expected);
    }
  });

  it('takes the refusal when both answer at the same moment, whichever comes first',async()=>{
    // Also one that only looks like a permission: without proof, or with an old one.
    for(const [refused,state] of [[off,'disconnected'],[()=>({state:'connected'}),'connected'],[stale,'connected']] as [()=>HostState,string][])
    for(const refusal of [0,1])for(const firstAnswer of [0,1]){
      const r=reads(),asked=r.ask();
      await pass(3_500);
      for(const index of [firstAnswer,1-firstAnswer])r.calls[index]!.answer(index===refusal?refused():connected());
      await pass(0);
      const {readAt,...answer}=await asked as HostState;
      expect(answer.state).toBe(state);expect(answer).not.toEqual(connected());
    }
  });

  it('keeps the chance of the first read when the second call fails, and a permission when the first one times out',async()=>{
    for(const code of ['host_rpc_timeout','rpc_failed']){
      const r=reads(),asked=r.ask();
      await pass(3_500);r.calls[1]!.fail(failure(code));await pass(500);
      r.calls[0]!.answer(connected());await pass(0);
      expect(await asked).toMatchObject({state:'connected'});
    }
    const r=reads(),asked=r.ask();
    await pass(3_500);
    r.calls[1]!.answer(connected());r.calls[0]!.fail(failure('host_rpc_timeout'));await pass(0);
    expect(await asked).toMatchObject({state:'connected'});
  });

  it('ends with the first call as before, so no check waits longer than today',async()=>{
    const r=reads(),asked=r.ask();
    await pass(9_900);r.calls[0]!.fail(failure('host_rpc_timeout'));
    expect(await asked).toMatchObject({code:'host_rpc_timeout'});
    expect(r.live()).toBe(0);
  });

  it('ends both reads when the policy changes, and a single one gets no second',async()=>{
    const r=reads(),pair=r.ask();
    await pass(3_500);r.change();
    expect(await pair).toMatchObject({name:'AbortError'});expect(r.live()).toBe(0);
    const single=r.ask();await pass(1_000);r.change();
    expect(r.live()).toBe(1);
    await pass(5_000);expect(r.calls).toHaveLength(3);
    r.calls[2]!.answer(connected());expect(await single).toMatchObject({state:'connected'});
  });

  it('keeps two reads at most through any number of policy changes',async()=>{
    const r=reads(),asked:Promise<unknown>[]=[];
    for(let turn=0;turn<6;turn++){asked.push(r.ask());await pass(3_100);expect(r.live()).toBeLessThanOrEqual(2);r.change();}
    for(let turn=0;turn<6;turn++){asked.push(r.ask());await pass(500);expect(r.live()).toBeLessThanOrEqual(2);r.change();}
    asked.push(r.ask());
    for(let turn=0;turn<24;turn++){await pass(500);expect(r.live()).toBeLessThanOrEqual(2);}
   await Promise.all(asked);expect(r.live()).toBe(0);
  });

  it('ends both reads when the last check leaves or the plugin stops, and never mixes machines',async()=>{
    const r=reads(),leaving=new AbortController();
    const left=r.ask(machine,10_000,leaving.signal),apart=r.ask(other);
    await pass(3_500);
    expect([r.live(),r.live(other)]).toEqual([2,2]);
    leaving.abort();await left;
    expect([r.live(),r.live(other)]).toEqual([0,2]);
    r.lifetime.abort();await apart;expect(r.live(other)).toBe(0);
    await pass(10_000);expect(r.calls).toHaveLength(4);
  });
});

const poolCaller={experimental_caller:{kind:'plugin' as const,pluginId:'account-pool-balanced'}};
async function guard() {
  const calls:Call[]=[];let respond:((call:Call)=>void)|undefined=call=>call.answer(connected());
  let policy:()=>Promise<unknown>=async()=>({vpnGuardEnabled:true,vpnPolicyVersion:2,vpnOnlyProviders:['codex','claude','agy']});
  const from=performance.now();let present=true;
  const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{
    hosts:{list:async()=>[machine,other].map(id=>makeHostResponse({id})),get:(async({hostId}:{hostId:string})=>makeHostResponse({id:hostId,...(present?{}:{status:'disconnected'})} as never)) as never},
    plugins:{callRpc:async()=>await policy() as never},threads:{listRunning:async()=>[]},
  },experimental_callHostRpc:(({hostId,signal}:{hostId:string;signal:AbortSignal})=>new Promise((answer,fail)=>{
    const call={hostId,at:performance.now()-from,signal,answer,fail};calls.push(call);respond?.(call);
  })) as never});
  const register=vi.spyOn(fake.bb.rpc,'register');
  await plugin(fake.bb);
  const handlers=register.mock.calls[0]![1] as any;
  const rpc=fake.harness.behavior.callRpc;
  await rpc('setHosts',{hostIds:[machine,other]});await rpc('setMode',{mode:'enforce'});
  calls.length=0;
  let id=0;
  const hook=fake.harness.registrations.hooks['message.dispatch']!;
  return {calls,rpc,answerWith:(next:typeof respond)=>{respond=next;},setPolicy:(next:typeof policy)=>{policy=next;},setConnected:(value:boolean)=>{present=value;},
    leavingAsk:(signal:AbortSignal)=>handlers.networkDecisionV5({hostId:machine,provider:'claude'},{...poolCaller,experimental_signal:signal}),
    poll:(remaining=7_500,signal?:AbortSignal)=>handlers.networkDecisionV4Poll({hostId:machine,provider:'agy',checkId:`00000000-0000-4000-8000-${String(++id).padStart(12,'0')}`,deadlineAt:Date.now()+remaining},{...poolCaller,experimental_signal:signal}),
    ask:(method:'networkDecision'|'networkDecisionV2'|'networkDecisionV5',provider:string)=>rpc(method,{hostId:machine,provider}) as Promise<Record<string,unknown>>,
    dispatch:(providerId:string)=>hook(makeMessageDispatchHookContext({requestedExecution:{providerId},host:{id:machine,name:'Alpha'}})),
    late:()=>fake.harness.logEntries.filter(entry=>entry.message.startsWith('VPN Guard late check ')).map(entry=>({level:entry.level,...JSON.parse(entry.message.slice(entry.message.indexOf('{'))) as {step:string;readMs:number|null}})),
    dispose:()=>fake.harness.lifecycle.dispose()};
}
const using=async(work:(g:Awaited<ReturnType<typeof guard>>)=>Promise<void>)=>{const g=await guard();try{await work(g);}finally{await g.dispose();}};
/** The first read hangs, every later one is answered after a moment. */
const hangsOnce=(answer:()=>HostState=connected)=>{let seen=0;return (call:Call)=>{if(seen++)setTimeout(()=>call.answer(answer()),200);};};

describe('Guard with a machine read that hangs',()=>{
  it('admits the poll of a running chat that joined it, as on 2026-12-25 at 11:01',()=>using(async g=>{
    // The status read began two seconds before the poll and hung for ten.
    g.answerWith(hangsOnce());
    const status=g.rpc('status',null);await pass(2_000);
    let settled:unknown;const from=performance.now();
    const poll=g.poll().then((value:unknown)=>{settled=performance.now()-from;return value;});
    await pass(7_500);
    expect(await poll).toMatchObject({allowed:true,reason:'connected'});
    expect(settled).toBeLessThanOrEqual(1_300);
    await status;expect(g.calls.filter(call=>call.hostId===machine)).toHaveLength(2);
    expect(g.late()).toEqual([]);
  }));

  it.each(['claude','codex'])('admits an ordinary %s check inside the four seconds Pooler gives it',provider=>using(async g=>{
    for(const method of ['networkDecision','networkDecisionV2','networkDecisionV5'] as const){
      g.answerWith(hangsOnce());g.calls.length=0;
      const from=performance.now();let took=Infinity;
      const asked=g.ask(method,provider).then(value=>{took=performance.now()-from;return value;});
      await pass(3_400);
      expect(await asked).toMatchObject({allowed:true,reason:'connected'});
      expect(took).toBeLessThan(4_000);expect(g.calls).toHaveLength(2);
    }
  }));

  it.each(['claude','codex'])('refuses an ordinary %s check when either read refuses',provider=>using(async g=>{
    g.answerWith(hangsOnce(off));
    const asked=g.ask('networkDecisionV5',provider);await pass(3_400);
    expect(await asked).toMatchObject({allowed:false,reason:'vpn_unavailable'});
  }));

  it('serves all providers and paths at once with two reads',()=>using(async g=>{
    g.answerWith(undefined);
    const checks=Array.from({length:30},(_,index)=>index%3?g.ask('networkDecisionV5',index%2?'claude':'codex'):g.poll());
    await pass(3_500);
    expect(g.calls).toHaveLength(2);
    g.calls[1]!.answer(connected());await pass(0);
    for(const check of checks)expect(await check).toMatchObject({allowed:true,reason:'connected'});
  }));

  it.each([
    ['a manual block',(g:Awaited<ReturnType<typeof guard>>)=>g.rpc('setHostManualBlock',{hostId:machine,blocked:true}),{allowed:false,reason:'manual_block'}],
    ['a change to direct mode',(g:Awaited<ReturnType<typeof guard>>)=>g.rpc('setDirectHosts',{hostIds:[machine]}),{allowed:true,reason:'direct'}],
    ['a machine out of scope',(g:Awaited<ReturnType<typeof guard>>)=>g.rpc('setHosts',{hostIds:[other]}),{allowed:true,reason:'outside_scope'}],
  ] as const)('ends both reads for every check on %s',(_,change,expected)=>using(async g=>{
    g.answerWith(undefined);
    const checks=[g.ask('networkDecisionV5','claude'),g.ask('networkDecisionV2','codex')];
    // An ordinary check has three and a half seconds in all.
    await pass(3_200);
    const pair=[...g.calls];expect(pair).toHaveLength(2);
    g.answerWith(call=>call.answer(connected()));
    await change(g);
    expect(pair.every(call=>call.signal.aborted)).toBe(true);
    for(const call of pair)call.answer(connected());
    await pass(0);
    for(const check of checks)expect(await check).toMatchObject(expected);
  }));

  it('asks again under the new policy instead of calling the machine unknown',()=>using(async g=>{
    g.answerWith(undefined);
    const status=g.rpc('status',null) as Promise<{hosts:{id:string;vpn:string}[]}>;await pass(3_500);
    g.answerWith(call=>call.answer(connected()));
    await g.rpc('setHosts',{hostIds:[other,machine]});await pass(0);
    expect((await status).hosts.map(host=>host.vpn)).toEqual(['connected','connected']);
  }));
});

describe('the time of an answer',()=>{
  it('is the start of the read that brought it, so it ends a gap that began after the check',()=>using(async g=>{
    g.answerWith(hangsOnce());
    const status=g.rpc('status',null) as Promise<{hosts:{id:string;unobservedSince:number|null}[]}>;
    await pass(1_000);
    // Another check finds the machine missing from the catalog for a moment.
    g.setConnected(false);expect(await g.poll()).toMatchObject({reason:'host_unavailable'});g.setConnected(true);
    await pass(2_500);
    expect((await status).hosts.find(host=>host.id===machine)).toMatchObject({unobservedSince:null});
  }));
});

describe('the line about late checks',()=>{
  it('is written once per series with the step, the times and the number of reads, and without a machine',()=>using(async g=>{
    g.answerWith(undefined);
    const late=async(remaining:number)=>{const poll=g.poll(remaining);await pass(Math.max(remaining,0));return poll;};
    for(let turn=0;turn<3;turn++)expect(await late(5_000)).toMatchObject({reason:'timeout'});
    expect(g.late()).toEqual([{level:'warn',handler:'networkDecisionV4Poll',checkId:expect.any(String),step:'read_state',beforeEntryMs:2_500,elapsedMs:5_000,readMs:5_000,reads:2}]);
    expect(JSON.stringify(g.late())).not.toMatch(/host-|Alpha/);
    // Another step of the same series is news, the same one is not.
    expect(await late(0)).toMatchObject({reason:'timeout'});await late(0);
    expect(g.late()[1]).toMatchObject({step:'entry',beforeEntryMs:7_500,readMs:null,reads:null});
    g.setPolicy(()=>new Promise(()=>{}));await late(4_000);
    expect(g.late().map(line=>line.step)).toEqual(['read_state','entry','pool_policy']);
  }));

  it('starts again after an answer of any kind, also a refusal, but not after a caller that left',()=>using(async g=>{
    const late=async()=>{g.answerWith(undefined);const poll=g.poll(4_000);await pass(4_000);await poll;};
    await late();
    for(const answer of [connected,off]){
      g.answerWith(call=>call.answer(answer()));await g.poll();
      await late();await late();
    }
    expect(g.late()).toHaveLength(3);
    const leaving=new AbortController(),left=g.poll(4_000,leaving.signal);
    await pass(1_000);leaving.abort();expect(await left).toMatchObject({reason:'cancelled'});
    await late();
    expect(g.late()).toHaveLength(3);
  }));

  it('counts an ordinary check whose caller left before the machine answered',()=>using(async g=>{
    g.answerWith(undefined);
    const leaving=new AbortController(),asked=g.leavingAsk(leaving.signal);
    await pass(2_000);leaving.abort();await pass(500);
    g.calls[0]!.answer(connected());await asked;
    expect(g.late()).toEqual([expect.objectContaining({handler:'networkDecision',step:'read_state',elapsedMs:2_500,reads:1})]);
  }));

  it('covers ordinary checks and new messages',()=>using(async g=>{
    g.answerWith(undefined);
    const asked=g.ask('networkDecisionV5','claude');await pass(10_000);
    expect(await asked).toMatchObject({allowed:false,reason:'vpn_unavailable'});
    expect(g.late()).toEqual([expect.objectContaining({handler:'networkDecision',step:'read_state',beforeEntryMs:null,readMs:10_000,reads:2})]);
    g.answerWith(call=>call.answer(connected()));await g.ask('networkDecisionV5','claude');
    g.answerWith(undefined);
    const sent=g.dispatch('codex');await pass(2_500);
    expect(await sent).toMatchObject({action:'wait'});
    expect(g.late()[1]).toMatchObject({handler:'message.dispatch',step:'read_state',readMs:2_500,reads:1});
  }));
});
