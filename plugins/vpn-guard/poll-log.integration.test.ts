import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import plugin from './server.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

// Synthetic identities only.
const direct='host-alpha',vpn='host-beta';
const pool={vpnGuardEnabled:true,vpnPolicyVersion:2,vpnOnlyProviders:['agy']};
const caller={experimental_caller:{kind:'plugin' as const,pluginId:'account-pool-balanced'}};

async function setup() {
  const get=vi.fn(async({hostId}:{hostId:string})=>makeHostResponse({id:hostId}));
  const fake=createFakePluginHost({
    pluginId:'vpn-guard',
    sdk:{
      hosts:{list:async()=>[direct,vpn].map(id=>makeHostResponse({id})),get:get as never},
      plugins:{callRpc:async()=>pool as never},
      threads:{listRunning:async()=>[]},
    },
    experimental_callHostRpc:(async()=>verifiedHostResult('connected')) as never,
  });
  const register=vi.spyOn(fake.bb.rpc,'register');
  await plugin(fake.bb);
  const handlers=register.mock.calls[0]![1];
  register.mockRestore();
  const rpc=fake.harness.behavior.callRpc;
  await rpc('setHosts',{hostIds:[direct,vpn]});
  await rpc('setDirectHosts',{hostIds:[direct]});
  await rpc('setMode',{mode:'enforce'});
  let next=0;
  const poll=(hostId=direct,signal?:AbortSignal,queuedMs=0)=>handlers.networkDecisionV4Poll({
    hostId,provider:'agy',checkId:`00000000-0000-4000-8000-${String(next++).padStart(12,'0')}`,deadlineAt:Date.now()+7500-queuedMs,
  },{...caller,experimental_signal:signal} as typeof caller);
  const messages=(prefix:string)=>fake.harness.logEntries.filter(entry=>entry.message.startsWith(prefix));
  const lines=()=>messages('VPN Guard poll RPC ').map(entry=>JSON.parse(entry.message.slice('VPN Guard poll RPC '.length)) as Record<string,unknown>);
  const summaries=()=>messages('VPN Guard poll summary ').map(entry=>JSON.parse(entry.message.slice('VPN Guard poll summary '.length)) as Record<string,unknown>);
  return {fake,get,rpc,poll,lines,summaries,messages,dispose:()=>fake.harness.lifecycle.dispose()};
}
beforeEach(()=>{vi.useFakeTimers();});
afterEach(()=>{vi.useRealTimers();});

it('replaces 100 unchanged quick polls with one line and one periodic summary',async()=>{
  const s=await setup();
  try{
    for(let index=0;index<100;index++)
      await expect(s.poll()).resolves.toMatchObject({allowed:true,temporary:false,reason:'direct',hostConfirmed:true});
    expect(s.lines()).toHaveLength(1);
    expect(s.summaries()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.summaries()).toEqual([{windowMs:60_000,polls:99,p95Ms:expect.any(Number),maxMs:expect.any(Number),reason:'direct',reasons:{direct:99}}]);
    expect(s.messages('VPN Guard poll summary ')[0]).toMatchObject({level:'debug'});
    expect(s.messages('VPN Guard poll summary ')[0]!.message).not.toContain(direct);
    // An idle minute writes nothing.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(s.summaries()).toHaveLength(1);
  }finally{await s.dispose();}
});

it('does not mistake alternating machines for decision changes',async()=>{
  const s=await setup();
  try{
    for(let index=0;index<20;index++) {
      await expect(s.poll(direct)).resolves.toMatchObject({allowed:true,reason:'direct'});
      await expect(s.poll(vpn)).resolves.toMatchObject({allowed:true,reason:'connected'});
    }
    expect(s.lines().map(line=>line.reason)).toEqual(['direct','connected']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.summaries()).toMatchObject([{polls:38,reasons:{direct:19,connected:19}}]);
  }finally{await s.dispose();}
});

it('logs every denial and the recovery at once',async()=>{
  const s=await setup();
  try{
    await s.poll();await s.poll();
    await s.rpc('setHostManualBlock',{hostId:direct,blocked:true});
    for(let index=0;index<3;index++) {
      await expect(s.poll()).resolves.toMatchObject({allowed:false,temporary:false,reason:'manual_block'});
      expect(s.lines()).toHaveLength(2+index);
    }
    await s.rpc('setHostManualBlock',{hostId:direct,blocked:false});
    await expect(s.poll()).resolves.toMatchObject({allowed:true,reason:'direct'});
    expect(s.lines().map(line=>[line.previousReason,line.reason])).toEqual([
      [undefined,'direct'],['direct','manual_block'],[undefined,'manual_block'],[undefined,'manual_block'],['manual_block','direct'],
    ]);
    expect(s.messages('VPN Guard poll RPC ').map(entry=>entry.level)).toEqual(['debug','warn','debug','debug','debug']);
  }finally{await s.dispose();}
});

it('logs a change between two allowed reasons at once',async()=>{
  const s=await setup();
  try{
    await s.poll();await s.poll();
    await s.rpc('setDirectHosts',{hostIds:[]});
    await expect(s.poll()).resolves.toMatchObject({allowed:true,reason:'connected'});
    expect(s.lines().map(line=>line.reason)).toEqual(['direct','connected']);
  }finally{await s.dispose();}
});

it.each([[249,1],[250,2]])('separates a %i ms poll from quick ones',async(delay,expected)=>{
  const s=await setup();
  try{
    await s.poll();
    s.get.mockImplementationOnce(async({hostId})=>{
      await new Promise(resolve=>setTimeout(resolve,delay));
      return makeHostResponse({id:hostId});
    });
    const answer=s.poll();
    await vi.advanceTimersByTimeAsync(delay);
    await expect(answer).resolves.toMatchObject({allowed:true,reason:'direct'});
    expect(s.lines()).toHaveLength(expected);
  }finally{await s.dispose();}
});

it.each([[249,1],[250,2]])('separates a poll delivered after %i ms from quick ones',async(queuedMs,expected)=>{
  const s=await setup();
  try{
    await s.poll();
    await expect(s.poll(direct,undefined,queuedMs)).resolves.toMatchObject({allowed:true,reason:'direct'});
    expect(s.lines()).toHaveLength(expected);
  }finally{await s.dispose();}
});

it('logs a cancelled poll without treating it as the machine decision',async()=>{
  const s=await setup();
  try{
    await s.poll();
    await expect(s.poll(direct,AbortSignal.abort())).resolves.toMatchObject({allowed:false,reason:'cancelled'});
    await expect(s.poll()).resolves.toMatchObject({allowed:true,reason:'direct'});
    expect(s.lines().map(line=>line.reason)).toEqual(['direct','cancelled']);
  }finally{await s.dispose();}
});

it('drops the pending summary and its timer on disposal',async()=>{
  const s=await setup();
  await s.poll();
  const idle=vi.getTimerCount();
  await s.poll();
  expect(vi.getTimerCount()).toBe(idle+1);
  await s.dispose();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(s.summaries()).toHaveLength(0);
});

it('keeps the decision when the log sink throws',async()=>{
  const s=await setup();
  try{
    s.fake.bb.log.debug=()=>{throw Error('log unavailable');};
    for(let index=0;index<3;index++)await expect(s.poll()).resolves.toMatchObject({allowed:true,reason:'direct'});
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(s.poll()).resolves.toMatchObject({allowed:true,reason:'direct'});
  }finally{await s.dispose();}
});
