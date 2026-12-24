import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {AUTOMATION_FAILURE_CONFIRM_MS} from './automation-contract.js';
import {guardWithController,guardWithDirectScheduler} from './automation-test-host.js';
import {OBSERVATION_GRACE_MS} from './observation.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

type Guard=Awaited<ReturnType<typeof guardWithController>>;
let s:Guard;
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});});
afterEach(async()=>{await s.dispose();vi.useRealTimers();});

const fail=()=>s.answer(()=>{throw Object.assign(new Error('Synthetic controller outage'),{code:'rpc_error'});});
/** One periodic cycle that reaches the controller; returns the pause Guard announced after it. */
async function attempt() {
  const before=s.calls.length;
  await s.cycle();
  const {retryAt}=await s.settle();
  expect(s.calls.length).toBeGreaterThan(before);
  return retryAt===null?null:retryAt-Date.now();
}
async function failRepeatedly(times:number) {
  const pauses:number[]=[];
  for(let index=0;index<times;index++) {
    if(index>0)s.advance(pauses.at(-1)!);
    pauses.push((await attempt())!);
  }
  return pauses;
}
async function connected(options?:Parameters<typeof guardWithController>[0]) {
  s=await guardWithController(options);
  await s.connect();await s.settle();
}

it('keeps the quick pace for a short outage, then slows down to one attempt a minute',async()=>{
  await connected();fail();
  const pauses=await failRepeatedly(12);
  expect(pauses).toEqual([5_000,5_000,5_000,5_000,5_000,5_000,10_000,20_000,40_000,60_000,60_000,60_000]);
  // Blips are confirmed as an outage only after this window, so its pace stays unchanged.
  expect(pauses.slice(0,6).reduce((sum,pause)=>sum+pause,0)).toBe(AUTOMATION_FAILURE_CONFIRM_MS);
});

it('leaves the controller alone until the announced retry',async()=>{
  await connected();fail();
  expect((await failRepeatedly(8)).at(-1)).toBe(20_000);
  const before=s.calls.length;
  s.advance(19_999);await s.cycle();await s.settle();
  expect(s.calls).toHaveLength(before);
  s.advance(1);await s.cycle();await s.settle();
  expect(s.calls).toHaveLength(before+1);
});

it('returns to the quick pace after a success',async()=>{
  await connected();fail();
  s.advance((await failRepeatedly(9)).at(-1)!);
  s.answer((_call,reply)=>reply());
  expect(await attempt()).toBeNull();
  fail();
  expect(await attempt()).toBe(5_000);
});

it('applies a new policy at once and returns to the quick pace',async()=>{
  await connected();fail();
  expect((await failRepeatedly(9)).at(-1)).toBe(40_000);
  const before=s.calls.length;
  await s.rpc('setMode',{mode:'enforce'});
  const {retryAt}=await s.settle();
  expect(s.calls).toHaveLength(before+1);
  expect(retryAt!-Date.now()).toBe(5_000);
});

it('applies a VPN change at once and returns to the quick pace',async()=>{
  await connected({hosts:['host-a','host-b']});fail();
  expect((await failRepeatedly(9)).at(-1)).toBe(40_000);
  const before=s.calls.length;
  s.evidence(hostId=>hostId==='host-b'?verifiedHostResult('disconnected','no_route'):verifiedHostResult('connected'));
  await s.cycle();
  const {retryAt}=await s.settle();
  expect(s.calls).toHaveLength(before+1);
  expect(retryAt!-Date.now()).toBe(5_000);
});

it('runs an operator action at once and returns to the quick pace',async()=>{
  await connected();fail();
  expect((await failRepeatedly(9)).at(-1)).toBe(40_000);
  await expect(s.rpc('automationAction',{action:'pause'})).rejects.toThrow('controller unavailable');
  const {retryAt}=await s.settle();
  expect(s.actions().at(-1)).toBe('pause');
  expect(retryAt!-Date.now()).toBe(5_000);
});

it('never slows down a hold that protection needs',async()=>{
  await connected();
  await s.rpc('setManualBlock',{blocked:true});await s.settle();
  fail();
  expect(new Set(await failRepeatedly(12))).toEqual(new Set([5_000]));
  expect(s.actions().slice(-12)).toEqual(Array(12).fill('hold'));
});

it('places a newly needed hold without waiting for a slowed retry',async()=>{
  s=await guardWithDirectScheduler();
  s.offline.add('scheduler');await s.cycle();await s.settle();
  const lostAt=Date.now();
  fail();s.advance(5_000);
  const pauses=await failRepeatedly(9);
  expect(pauses.at(-1)).toBe(40_000);
  const elapsed=Date.now()-lostAt;
  expect(elapsed).toBeLessThan(OBSERVATION_GRACE_MS);
  s.answer((_call,reply)=>reply());
  s.advance(OBSERVATION_GRACE_MS-elapsed+1);
  expect((await s.status()).automations.retryAt).toBeGreaterThan(Date.now());
  await s.cycle();
  expect(await s.settle()).toMatchObject({held:true,error:null});
  expect(s.actions().at(-1)).toBe('hold');
});
