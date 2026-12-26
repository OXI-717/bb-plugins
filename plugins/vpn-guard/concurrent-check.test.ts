import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import plugin from './server.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

const hostId='host-vpn',checkId='782953f8-e669-4941-ba70-d78499a2530d';
const POLICY={vpnGuardEnabled:true,vpnPolicyVersion:2,vpnOnlyProviders:['agy']};
const ACTIVE={id:hostId,status:'connected',lifecycle:{phase:'active'}};
const never=()=>new Promise<never>(()=>{});
const after=<T>(ms:number,value:()=>T)=>()=>new Promise<T>(resolve=>{setTimeout(()=>resolve(value()),ms);});
const disposals:Array<()=>Promise<unknown>>=[];
beforeEach(()=>{vi.useFakeTimers();});
afterEach(async()=>{vi.useRealTimers();for(const dispose of disposals.splice(0))await dispose();});

/** A machine that needs VPN. Every answer takes the given time, as on a server whose event loop is busy. */
async function guard() {
  const answers={
    policy:async():Promise<unknown>=>POLICY,machine:async():Promise<unknown>=>ACTIVE,
    list:async()=>[makeHostResponse({id:hostId})],state:async():Promise<unknown>=>verifiedHostResult('connected'),
  };
  const signals:{policy?:AbortSignal;machine?:AbortSignal;state?:AbortSignal}={};
  const fake=createFakePluginHost({pluginId:'vpn-guard',sdk:{
    hosts:{list:async()=>answers.list(),get:async(input:{signal?:AbortSignal})=>{signals.machine=input.signal;return answers.machine();}},
    plugins:{list:async()=>({plugins:[]}),callRpc:async(input:{signal?:AbortSignal})=>{signals.policy=input.signal;return answers.policy();}},
    threads:{listRunning:async()=>[]},
  } as never,experimental_callHostRpc:(async(call:{signal?:AbortSignal})=>{signals.state=call.signal;return answers.state();}) as never});
  await plugin(fake.bb);
  disposals.push(()=>fake.harness.lifecycle.dispose());
  const rpc=fake.harness.behavior.callRpc;
  await rpc('setHosts',{hostIds:[hostId]});await rpc('setMode',{mode:'enforce'});
  // Changing the mode reads the VPN once itself.
  delete signals.state;
  const timed=async<T>(work:Promise<T>)=>{
    const from=performance.now();let ms:number|undefined;
    void work.finally(()=>{ms=performance.now()-from;}).catch(()=>{});
    for(let step=0;ms===undefined&&step<200;step++)await vi.advanceTimersByTimeAsync(50);
    return {...await work as {timings:{poolPolicyMs:number;hostsListMs:number}},ms:ms!};
  };
  return {answers,signals,rpc,
    ask:()=>timed(rpc('networkDecisionV4',{hostId,provider:'agy',checkId}))};
}

it('asks for the policy and the machine together, and for the VPN after both',async()=>{
  const g=await guard();
  g.answers.policy=after(1_200,()=>POLICY);g.answers.machine=after(1_200,()=>ACTIVE);
  g.answers.state=after(1_200,()=>verifiedHostResult('connected'));
  const reply=await g.ask();
  expect(reply).toMatchObject({allowed:true,reason:'connected',hostConfirmed:true});
  // Three answers one after another would take 3.6 seconds of the 4 there are.
  expect(reply.ms).toBeGreaterThanOrEqual(2_400);
  expect(reply.ms).toBeLessThan(2_600);
  expect(reply.timings.poolPolicyMs).toBeCloseTo(1_200,-2);
  expect(reply.timings.hostsListMs).toBeCloseTo(1_200,-2);
});

it.each(['policy','machine','state'] as const)('gives no permission while the %s answer is missing',async missing=>{
  const g=await guard();
  g.answers[missing]=never;
  expect(await g.ask()).toMatchObject({allowed:false,temporary:true,reason:'timeout'});
});

it.each([
  ['the policy denies','policy',async()=>({...POLICY,vpnOnlyProviders:[]}),{temporary:false,reason:'pool_policy_denied'}],
  ['the policy cannot be read','policy',async()=>{throw Error('Synthetic failure');},{temporary:true,reason:'pool_policy_unavailable'}],
  ['the machine is offline','machine',async()=>({...ACTIVE,status:'disconnected'}),{temporary:true,reason:'host_unavailable'}],
] as const)('refuses at once when %s and reads no VPN',async(_,which,answer,expected)=>{
  const g=await guard();
  if(which==='policy')g.answers.machine=never;
  g.answers[which]=answer;
  const reply=await g.ask();
  expect(reply).toMatchObject({allowed:false,...expected});
  expect(reply.ms).toBeLessThan(500);
  expect(g.signals.state).toBeUndefined();
});

it('leaves no unhandled failure when the policy refuses before the machine read fails',async()=>{
  const g=await guard(),seen:unknown[]=[],note=(error:unknown)=>{seen.push(error);};
  process.on('unhandledRejection',note);
  try {
    g.answers.policy=async()=>({...POLICY,vpnOnlyProviders:[]});
    g.answers.machine=()=>new Promise((_,reject)=>{setTimeout(()=>reject(Error('Synthetic failure')),300);});
    expect(await g.ask()).toMatchObject({allowed:false,reason:'pool_policy_denied'});
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await new Promise(resolve=>setImmediate(resolve));
    expect(seen).toEqual([]);
  } finally {process.off('unhandledRejection',note);}
});

it('names the refusal of the policy first, also when the machine answers earlier',async()=>{
  const g=await guard();
  g.answers.machine=async()=>({...ACTIVE,status:'disconnected'});
  g.answers.policy=after(600,()=>({...POLICY,vpnOnlyProviders:[]}));
  expect(await g.ask()).toMatchObject({allowed:false,reason:'pool_policy_denied'});
});
