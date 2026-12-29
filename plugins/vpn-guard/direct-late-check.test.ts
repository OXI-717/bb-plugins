import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,it,vi} from 'vitest';
import {DIRECT_READ_OUTCOMES} from '../../shared/direct-read-outcomes.js';
import plugin from './server.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

const direct='host-direct',vpn='host-vpn';
const connected={id:direct,status:'connected',lifecycle:{phase:'active'}};
const httpError=(status:number,code:string)=>Object.assign(new Error('Request failed'),{status,code});
const disposals:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{vi.useRealTimers();vi.restoreAllMocks();for(const dispose of disposals.splice(0))await dispose();});

async function guard(mode:'enforce'|'observe'='enforce') {
  const evidence=vi.fn(async():Promise<unknown>=>verifiedHostResult('connected'));
  const get=vi.fn(async(_args:{hostId:string;signal?:AbortSignal}):Promise<unknown>=>connected);
  const list=vi.fn(async()=>[direct,vpn].map(id=>makeHostResponse({id})));
  const policy=vi.fn(async():Promise<unknown>=>({vpnGuardEnabled:true,vpnPolicyVersion:2,vpnOnlyProviders:['claude']}));
  const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{hosts:{list,get},plugins:{list:async()=>({plugins:[]}),callRpc:policy},
    threads:{listRunning:async()=>[]}} as never,experimental_callHostRpc:evidence as never});
  const debug=vi.spyOn(fake.bb.log,'debug'),register=vi.spyOn(fake.bb.rpc,'register');
  await plugin(fake.bb);
  const handlers=register.mock.calls[0]![1] as any;
  disposals.push(()=>fake.harness.lifecycle.dispose());
  const rpc=fake.harness.behavior.callRpc;
  await rpc('setHosts',{hostIds:[direct,vpn]});await rpc('setDirectHosts',{hostIds:[direct]});await rpc('setMode',{mode});
  const ask=(method:'networkDecisionV2'|'networkDecisionV5',hostId=direct)=>rpc(method,{hostId,provider:'claude'});
  const logged=()=>debug.mock.calls.map(([line])=>String(line)).filter(line=>line.startsWith('VPN Guard direct check '))
    .map(line=>JSON.parse(line.slice(line.indexOf('{'))) as Record<string,unknown>);
  // BB hands the caller's signal to the handler. The test host does not.
  const leavingAsk=(signal:AbortSignal)=>handlers.networkDecisionV5({hostId:direct,provider:'claude'},
    {experimental_caller:{kind:'plugin',pluginId:'account-pool-balanced'},experimental_signal:signal}) as Promise<unknown>;
  const pooler={experimental_caller:{kind:'plugin',pluginId:'account-pool-balanced'}};
  // An older BB passes no context at all.
  const policyAsk=(hostId:string,...context:[unknown?])=>handlers.networkDecisionV6({hostId,provider:'claude'},context.length?context[0]:pooler) as Promise<unknown>;
  const late=()=>fake.harness.logEntries.filter(entry=>entry.message.startsWith('VPN Guard late check '))
    .map(entry=>JSON.parse(entry.message.slice(entry.message.indexOf('{'))) as Record<string,unknown>);
  return {rpc,ask,leavingAsk,policyAsk,late,get,list,policy,evidence,logged};
}
const v2Refusal={schema:'bb-vpn-guard/network-decision/2',hostId:direct,allowed:false,reason:'vpn_unavailable'};
const temporary=(reason:string)=>({schema:'bb-vpn-guard/network-decision/5',hostId:direct,allowed:false,temporary:true,reason});
const refusal=(reason:string,hostId=direct)=>({schema:'bb-vpn-guard/network-decision/5',hostId,allowed:false,temporary:false,reason});

it('reports a direct check that ran out of time as unanswered, while V2 keeps its answer',async()=>{
  const g=await guard();vi.useFakeTimers();
  g.get.mockImplementation(()=>new Promise(()=>{}));
  const answers=Promise.all([g.ask('networkDecisionV5'),g.ask('networkDecisionV2')]);
  await vi.advanceTimersByTimeAsync(3501);
  expect(await answers).toEqual([temporary('timeout'),v2Refusal]);
  expect(g.logged()).toContainEqual(expect.objectContaining({provider:'claude',reason:'timeout'}));
});

it('does not count a check whose caller left in time as late, and still counts the next real one',async()=>{
  const g=await guard();vi.useFakeTimers();
  g.get.mockImplementation(()=>new Promise(()=>{}));
  const leave=async(afterMs:number)=>{
    const caller=new AbortController(),asked=g.leavingAsk(caller.signal);
    await vi.advanceTimersByTimeAsync(afterMs);
    // BB aborts with a plain string when the connection is closed.
    caller.abort('Client connection prematurely closed.');
    return asked;
  };
  for(const afterMs of [0,7,400,3_400])expect(await leave(afterMs)).toEqual(temporary('timeout'));
  expect(g.late()).toEqual([]);
  expect(g.logged().map(line=>line.reason)).toEqual(['canceled','canceled','canceled','canceled']);
  const run=async()=>{const asked=g.ask('networkDecisionV5');await vi.advanceTimersByTimeAsync(3_501);expect(await asked).toEqual(temporary('timeout'));};
  await run();
  expect(g.late()).toEqual([expect.objectContaining({handler:'networkDecision',step:'hosts_list'})]);
  expect(g.late()[0]!.elapsedMs).toBeGreaterThanOrEqual(3_500);
  // A cancel is no answer either: the series goes on without a second line.
  await leave(5);await run();
  expect(g.late()).toHaveLength(1);
  expect(g.logged().at(-1)).toMatchObject({reason:'timeout'});
});

it('counts a check as late when its caller left only after the time was over',async()=>{
  const g=await guard(),caller=new AbortController();
  const clock=performance.now.bind(performance);let stalled=0;
  vi.spyOn(performance,'now').mockImplementation(()=>clock()+stalled);
  g.get.mockImplementation(async()=>{stalled+=3900;caller.abort();return connected;});
  expect(await g.leavingAsk(caller.signal)).toEqual(temporary('timeout'));
  expect(g.late()).toEqual([expect.objectContaining({handler:'networkDecision',step:'hosts_list'})]);
  expect(g.logged()[0]).toMatchObject({reason:'timeout'});
});

it('reports a confirmation that a stalled event loop delivered too late as unanswered',async()=>{
  const g=await guard();
  const clock=performance.now.bind(performance);let stalled=0;
  vi.spyOn(performance,'now').mockImplementation(()=>clock()+stalled);
  // The machine answers, but the loop stood still for 3.9 s before the answer was handled.
  g.get.mockImplementation(async()=>{stalled+=3900;return connected;});
  expect(await g.ask('networkDecisionV5')).toEqual(temporary('timeout'));
  expect(await g.ask('networkDecisionV2')).toEqual(v2Refusal);
  expect(g.logged()[0]!.deadlineOverrunMs).toBeGreaterThan(300);
  g.get.mockImplementation(async()=>connected);
  expect(await g.ask('networkDecisionV5')).toMatchObject({allowed:true,temporary:false,reason:'direct'});
});

it('reports a catalog read that failed before the deadline as unanswered and names its transport code',async()=>{
  const g=await guard();
  g.get.mockRejectedValue(Object.assign(new TypeError('fetch failed'),{cause:Object.assign(new Error('other side closed'),{code:'UND_ERR_SOCKET'})}));
  expect(await g.ask('networkDecisionV5')).toEqual(temporary('check_failed'));
  expect(await g.ask('networkDecisionV2')).toEqual(v2Refusal);
  expect(g.logged()[0]).toMatchObject({reason:'check_failed',errorCode:'UND_ERR_SOCKET'});
  // Only a code of fixed form is written, never the text of an error.
  g.get.mockRejectedValue(Object.assign(new TypeError('fetch failed'),{cause:{code:'https://machine.example/private'}}));
  await g.ask('networkDecisionV5');
  expect(g.logged().at(-1)).toMatchObject({reason:'check_failed',errorCode:null});
  g.get.mockRejectedValue(httpError(503,'unavailable'));
  expect(await g.ask('networkDecisionV5')).toEqual(temporary('check_failed'));
});

it('keeps a machine that is not connected apart from one outside the catalog',async()=>{
  const g=await guard();
  for(const answer of [{...connected,status:'disconnected'},{...connected,lifecycle:{phase:'suspending'}}]){
    g.get.mockResolvedValue(answer);
    expect(await g.ask('networkDecisionV5')).toEqual(temporary('host_unavailable'));
    expect(await g.ask('networkDecisionV2')).toEqual(v2Refusal);
  }
  g.get.mockResolvedValue({...connected,id:'host-other'});
  expect(await g.ask('networkDecisionV5')).toEqual(refusal('vpn_unavailable'));
  for(const error of [httpError(404,'host_not_found'),httpError(410,'gone'),httpError(403,'forbidden')]){
    g.get.mockRejectedValue(error);
    expect(await g.ask('networkDecisionV5')).toEqual(refusal('vpn_unavailable'));
    expect(await g.ask('networkDecisionV2')).toEqual(v2Refusal);
  }
});

it('answers with the manual block as soon as it is set during an unanswered check',async()=>{
  const g=await guard();
  g.get.mockImplementation(()=>new Promise(()=>{}));
  const pending=g.ask('networkDecisionV5');
  await vi.waitFor(()=>expect(g.get).toHaveBeenCalled());
  await g.rpc('setHostManualBlock',{hostId:direct,blocked:true});
  expect(await pending).toEqual(refusal('manual_block'));
  expect(await g.ask('networkDecisionV2')).toEqual({...v2Refusal,reason:'manual_block'});
});

it('reports the block and not the lateness when both happen during one stall',async()=>{
  const g=await guard();
  const clock=performance.now.bind(performance);let stalled=0;
  vi.spyOn(performance,'now').mockImplementation(()=>clock()+stalled);
  g.get.mockImplementationOnce(async()=>{await g.rpc('setManualBlock',{blocked:true});stalled+=3900;return connected;});
  expect(await g.ask('networkDecisionV5')).toEqual(refusal('manual_block'));
});

it('requires VPN from a machine that stops being direct during an unanswered check',async()=>{
  const g=await guard();
  g.get.mockImplementation(()=>new Promise(()=>{}));
  g.evidence.mockResolvedValue(verifiedHostResult('disconnected'));
  const pending=g.ask('networkDecisionV5');
  await vi.waitFor(()=>expect(g.get).toHaveBeenCalled());
  await g.rpc('setDirectHosts',{hostIds:[]});
  expect(await pending).toEqual(refusal('vpn_unavailable'));
});

it('never calls a refusal temporary for a machine that requires VPN',async()=>{
  const g=await guard();
  const same=async(allowed:boolean,reason:string)=>{
    expect(await g.ask('networkDecisionV2',vpn)).toEqual({schema:'bb-vpn-guard/network-decision/2',hostId:vpn,allowed,reason});
    expect(await g.ask('networkDecisionV5',vpn)).toEqual({schema:'bb-vpn-guard/network-decision/5',hostId:vpn,allowed,temporary:false,reason});
  };
  await same(true,'connected');
  g.evidence.mockResolvedValue(verifiedHostResult('disconnected'));await same(false,'vpn_unavailable');
  g.evidence.mockResolvedValue(verifiedHostResult('unknown'));await same(false,'vpn_unavailable');
  for(const error of [new Error('Host request timed out'),httpError(502,'host_unavailable'),new TypeError('fetch failed')]){
    g.evidence.mockRejectedValue(error);await same(false,'vpn_unavailable');
  }
  g.evidence.mockResolvedValue(verifiedHostResult('connected'));
  g.list.mockRejectedValue(new TypeError('fetch failed'));await same(false,'vpn_unavailable');
  g.list.mockResolvedValue([makeHostResponse({id:direct})]);await same(false,'vpn_unavailable');
  g.list.mockResolvedValue([makeHostResponse({id:vpn})]);
  g.policy.mockRejectedValue(new Error('timed out'));await same(false,'vpn_unavailable');
  await g.rpc('setHostManualBlock',{hostId:vpn,blocked:true});await same(false,'manual_block');
  await g.rpc('setHostManualBlock',{hostId:vpn,blocked:false});
  await g.rpc('setMode',{mode:'observe'});await same(true,'observe');
  await g.rpc('setHosts',{hostIds:[direct]});await same(true,'outside_scope');
});

it('gives Account Pooler its policy for a direct machine without reading the machine first',async()=>{
  const g=await guard();
  const answer=(allowed:boolean,reason:string,hostId=direct)=>({schema:'bb-vpn-guard/network-decision/6',hostId,allowed,temporary:false,reason,elapsedMs:expect.any(Number)});
  g.get.mockImplementation(()=>new Promise(()=>{}));
  expect(await g.policyAsk(direct)).toEqual(answer(true,'direct'));
  expect(g.get).not.toHaveBeenCalled();
  // Every refusal is there at once, and nothing of the earlier answer is kept.
  await g.rpc('setHostManualBlock',{hostId:direct,blocked:true});
  expect(await g.policyAsk(direct)).toEqual(answer(false,'manual_block'));
  await g.rpc('setHostManualBlock',{hostId:direct,blocked:false});
  expect(await g.policyAsk(direct)).toEqual(answer(true,'direct'));
  // A machine that is no longer direct needs its VPN, in the same way as for V5.
  await g.rpc('setDirectHosts',{hostIds:[]});g.evidence.mockResolvedValue(verifiedHostResult('disconnected'));
  expect(await g.policyAsk(direct)).toEqual(answer(false,'vpn_unavailable'));
  for(const state of ['connected','disconnected','unknown'] as const){
    g.evidence.mockResolvedValue(verifiedHostResult(state));
    const {schema:_,...v5}=await g.ask('networkDecisionV5',vpn) as Record<string,unknown>;
    expect(await g.policyAsk(vpn)).toEqual({...answer(false,''),...v5});
  }
});

it('reads the direct machine itself for every other caller of V6',async()=>{
  const g=await guard();
  for(const context of [undefined,{experimental_caller:{kind:'client'}},{experimental_caller:{kind:'plugin',pluginId:'another-plugin'}}]){
    g.get.mockClear().mockResolvedValue(connected);
    expect(await g.policyAsk(direct,context)).toMatchObject({allowed:true,reason:'direct'});
    expect(g.get).toHaveBeenCalledTimes(1);
    g.get.mockResolvedValue({...connected,status:'disconnected'});
    expect(await g.policyAsk(direct,context)).toMatchObject({allowed:false,temporary:true,reason:'host_unavailable'});
  }
});

it.each(DIRECT_READ_OUTCOMES)('answers V5 by the table both plugins share: $name',async({read,answer})=>{
  const g=await guard();vi.useFakeTimers();
  g.get.mockImplementation(({hostId})=>read(hostId));
  const asked=g.ask('networkDecisionV5');
  await vi.advanceTimersByTimeAsync(3_500);
  expect(await asked).toEqual({schema:'bb-vpn-guard/network-decision/5',hostId:direct,...answer});
  expect(g.get).toHaveBeenCalledTimes(1);
});
