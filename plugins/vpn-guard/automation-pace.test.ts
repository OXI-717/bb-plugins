import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import * as contract from './automation-contract.js';
import {deferred,guardWithController,guardWithDirectScheduler,until} from './automation-test-host.js';
import {OBSERVATION_GRACE_MS} from './observation.js';
import {verifiedHostResult} from './vpn-test-fixture.js';

type Guard=Awaited<ReturnType<typeof guardWithController>>;
let s:Guard;
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});});
afterEach(async()=>{await s?.dispose();vi.useRealTimers();});

/** Every controller answer takes this long on Guard's clock. */
const takes=(ms:number)=>s.answer((_call,reply)=>{s.advance(ms);return reply();});
/** Lets everything that is already runnable finish, including a restart that must not happen. */
const quiet=async()=>{await new Promise(done=>setTimeout(done,20));return s.settle();};
const cycle=async()=>{await s.cycle();return quiet();};
/** Connected and resting for 40 s after one routine check of 20 s. */
async function resting(options?:Parameters<typeof guardWithController>[0]) {
  s=await guardWithController(options);
  takes(20_000);await s.connect();await quiet();
  s.answer((_call,reply)=>reply());
  expect(s.actions()).toEqual(['status']);
  await cycle();
  expect(s.actions()).toEqual(['status']);
  s.calls.length=0;
}

describe('the rest after a routine check',()=>{
  beforeEach(async()=>{s=await guardWithController();});

  it('lasts twice as long as the check, up to a minute',()=>{
    expect(contract.AUTOMATION_IDLE_MAX_MS).toBe(60_000);
    expect([0,100,2_500,20_000,29_999,30_000,30_001,90_000].map(contract.automationIdleDelay))
      .toEqual([0,200,5_000,40_000,59_998,60_000,60_000,60_000]);
    expect(contract.automationIdleDelay(0.4)).toBe(1);
  });

  it('stays bounded when the measured time makes no sense',()=>{
    expect([NaN,-1,-Infinity,Infinity,Number.MAX_VALUE].map(contract.automationIdleDelay)).toEqual([0,0,0,60_000,60_000]);
  });
});

it.each([[20_000,40_000],[45_000,60_000]])('after a check of %i ms leaves the controller alone for %i ms',async(duration,rest)=>{
  s=await guardWithController();
  takes(duration);await s.connect();await quiet();
  expect(s.actions()).toEqual(['status']);
  await cycle();
  expect(s.actions()).toEqual(['status']);
  s.advance(rest-1);await cycle();
  expect(s.actions()).toEqual(['status']);
  s.advance(1);await cycle();
  expect(s.actions()).toEqual(['status','status']);
  // The next check is paced in the same way.
  s.advance(rest-1);await cycle();
  expect(s.actions()).toHaveLength(2);
});

it.each([10,2_500])('keeps the usual 5-second cycle when a check takes %i ms',async duration=>{
  s=await guardWithController();
  takes(duration);await s.connect();await quiet();
  for(let round=2;round<=4;round++) {
    // The cycle counts from the start of the check, not from its end.
    s.advance(5_000-duration);await cycle();
    expect(s.actions()).toHaveLength(round);
  }
});

it('does not start the next check from cycles that passed during a slow one',async()=>{
  s=await guardWithController();
  const finish=deferred();
  s.answer(async(_call,reply)=>{await finish.promise;return reply();});
  await s.connect();await s.reached('status');
  for(let tick=0;tick<4;tick++){s.advance(5_000);await s.cycle();}
  finish.resolve();await quiet();
  expect(s.actions()).toEqual(['status']);
  s.advance(39_999);await cycle();
  expect(s.actions()).toEqual(['status']);
  s.advance(1);await cycle();
  expect(s.actions()).toEqual(['status','status']);
});

it('is not extended by a clock that was set back',async()=>{
  await resting();
  s.advance(-3_600_000);await cycle();
  expect(s.actions()).toEqual(['status']);
});

it('leaves nothing of an old rest behind when a recovery appears',async()=>{
  await resting();
  s.journal.recoveryPending=true;s.journal.holds=[{owner:'manual',reason:'Synthetic'}];
  s.advance(40_000);await cycle();
  expect(s.actions()).toEqual(['status']);
  // The clock returns into the rest that is already over.
  s.journal.holds=[];s.advance(-10_000);await cycle();
  expect(s.actions()).toEqual(['status','status','resume']);
});

describe('while Guard rests',()=>{
  it('is not busy and accepts another controller host at once',async()=>{
    await resting({hosts:['host-a','host-b']});
    expect(await s.status()).toMatchObject({automations:{busy:false,error:null,retryAt:null,needsReconcile:false}});
    await s.rpc('setAutomationHost',{hostId:'host-b'});await quiet();
    expect((await s.status()).automationHostId).toBe('host-b');
    expect(s.calls.map(call=>[call.action,call.hostId])).toEqual([['status','host-b']]);
  });

  it('accepts another controller executable at once',async()=>{
    await resting();
    await s.rpc('setAutomationCoordination',{enabled:true,executable:'/controller/other'});await quiet();
    expect((await s.status()).automationControllerPath).toBe('/controller/other');
    expect(s.actions()).toEqual(['status']);
  });

  it('places a hold at once and releases it at once',async()=>{
    await resting();
    await s.rpc('setManualBlock',{blocked:true});
    expect(await quiet()).toMatchObject({held:true,error:null});
    expect(s.actions()).toEqual(['hold']);
    takes(20_000);
    await s.rpc('setManualBlock',{blocked:false});
    expect(await quiet()).toMatchObject({held:false,error:null});
    expect(s.actions().slice(0,3)).toEqual(['hold','release','status']);
  });

  it.each(['pause','resume'] as const)('runs an explicit %s at once and checks its result',async action=>{
    await resting();
    await s.rpc('automationAction',{action});await quiet();
    expect(s.actions()).toEqual(action==='pause'?['pause','status']:['status','resume','status']);
  });

  it('applies a saved setting at once',async()=>{
    await resting();
    await s.rpc('setMode',{mode:'enforce'});await quiet();
    expect(s.actions()).toEqual(['status']);
  });

  it('applies a VPN change at once',async()=>{
    await resting({hosts:['host-a','host-b']});
    s.evidence(hostId=>hostId==='host-b'?verifiedHostResult('disconnected','no_route'):verifiedHostResult('connected'));
    await cycle();
    expect(s.actions()).toEqual(['status']);
  });

  it('retries a failure after 5 seconds, not after the interrupted rest',async()=>{
    await resting();
    s.answer(()=>{throw Object.assign(new Error('Synthetic controller outage'),{code:'rpc_error'});});
    await s.rpc('setMode',{mode:'enforce'});
    const {retryAt}=await quiet();
    expect(retryAt!-Date.now()).toBe(5_000);
    s.advance(5_000);await cycle();
    expect(s.actions()).toEqual(['status','status']);
  });
});

it('does not rest while a recovery is pending',async()=>{
  s=await guardWithController({recoveryPending:true});
  s.journal.holds=[{owner:'manual',reason:'Synthetic'}];
  takes(20_000);await s.connect();await quiet();
  expect(s.actions()).toEqual(['status']);
  // The other owner lets go: the very next cycle finishes the recovery.
  s.journal.holds=[];
  await cycle();
  expect(s.actions()).toEqual(['status','status','resume']);
});

it('does not rest after a recovery, a hold or a release',async()=>{
  s=await guardWithController({recoveryPending:true});
  takes(20_000);await s.connect();await quiet();
  expect(s.actions()).toEqual(['status','resume']);
  await cycle();
  expect(s.actions()).toEqual(['status','resume','status']);
  await s.rpc('setManualBlock',{blocked:true});await quiet();
  s.calls.length=0;
  await cycle();
  expect(s.actions()).toEqual(['hold']);
});

it('applies a VPN change at once whatever moment of a finishing check it meets',async()=>{
  s=await guardWithController({hosts:['host-a','host-b']});
  await s.connect();await quiet();
  const missed:number[]=[];
  let state:'connected'|'disconnected'='connected';
  for(let moment=0;moment<40;moment++) {
    const answer=deferred(),reading=deferred();
    s.answer(async(_call,reply)=>{await answer.promise;return reply();});
    s.calls.length=0;s.advance(5_000);
    await s.cycle();await s.reached('status');
    state=state==='connected'?'disconnected':'connected';
    let asked=false;
    s.evidence(async hostId=>{
      if(hostId==='host-b'){asked=true;await reading.promise;return verifiedHostResult(state,'no_route');}
      return verifiedHostResult('connected');
    });
    const changed=s.cycle();
    await until(()=>{if(!asked)throw new Error('The cycle has not read the VPN yet');});
    reading.resolve();
    for(let step=0;step<moment;step++)await Promise.resolve();
    answer.resolve();
    await changed;await quiet();
    if(s.calls.length!==2)missed.push(moment);
  }
  expect(missed).toEqual([]);
});

describe('when a direct scheduler changes without any policy change',()=>{
  /** The machine is gone, but its grace period has this much left. */
  async function almostLost(left=1_000,others:string[]=[]) {
    s=await guardWithDirectScheduler(others);
    s.offline.add('scheduler');await cycle();
    s.advance(OBSERVATION_GRACE_MS-left);
  }

  it('places the hold in the middle of a rest',async()=>{
    await almostLost(30_000);
    takes(20_000);await cycle();
    s.answer((_call,reply)=>reply());s.calls.length=0;
    s.advance(10_000);await cycle();
    expect(s.actions()).toEqual([]);
    s.advance(1);await cycle();
    expect(s.actions()).toEqual(['hold']);
  });

  it('repeats a needed hold right after a slow one',async()=>{
    await almostLost();
    const finish=deferred();
    s.answer(async(call,reply)=>{if(call.action==='hold')await finish.promise;return reply();});
    s.advance(1_001);await s.cycle();await s.reached('hold');
    s.calls.length=0;
    await s.cycle();finish.resolve();await quiet();
    expect(s.actions()).toEqual(['hold']);
  });

  it('releases right after a running hold that is no longer needed',async()=>{
    await almostLost();
    const finish=deferred();
    s.answer(async(call,reply)=>{if(call.action==='hold')await finish.promise;return reply();});
    s.advance(1_001);await s.cycle();await s.reached('hold');
    s.offline.delete('scheduler');await s.cycle();
    finish.resolve();
    await s.reached('release');
    expect(await quiet()).toMatchObject({held:false,error:null});
  });

  it('places the hold even if a check finishes with a rest in the same cycle',async()=>{
    await almostLost(1_000,['other']);
    // Another machine's block makes every cycle look for threads to stop before it turns to the controller.
    await s.rpc('setHostManualBlock',{hostId:'other',blocked:true});await quiet();
    const answer=deferred();
    // This controller had already finished when the cancellation came.
    s.answer(async(call,reply)=>{if(call.action==='status'){await answer.promise;s.advance(20_000);}return reply();});
    s.calls.length=0;
    await s.cycle();await s.reached('status');
    s.onListRunning(async()=>{answer.resolve();await s.settle();});
    s.advance(1_001);await cycle();
    expect(s.actions()).toEqual(['status','hold']);
  });
});
