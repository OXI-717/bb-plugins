import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createGuardNetworkCheck,GUARD_MAX_CHECKS,type GuardDiagnostic} from './guard-network.js';
import {nativeGuardRead,type NativeGuardAccess} from './native-guard.js';

// Synthetic identities only.
const HOST='host-one',POLL_MS=8000,CHECK_MS=7750;
type Call={at:number;signal:AbortSignal;checkId:string;answer:(decision:Record<string,unknown>)=>void;fail:(error:unknown)=>void};
const allow={allowed:true,temporary:false,reason:'connected',hostConfirmed:true};
const block={allowed:false,temporary:false,reason:'manual_block'};
const temporary=(reason:string)=>({allowed:false,temporary:true,reason});

let skew=0;
beforeEach(()=>{
  vi.useFakeTimers();skew=0;
  const clock=performance.now.bind(performance);
  vi.spyOn(performance,'now').mockImplementation(()=>clock()+skew);
});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
/** The server loop stands still: time passes, but no timer and no reply is handled. */
const pause=(ms:number)=>{skew+=ms;};
const pass=(ms:number)=>vi.advanceTimersByTimeAsync(ms);

function fixture(mode:'active-poll'|'native'='active-poll'){
  const calls:Call[]=[],events:GuardDiagnostic[]=[];
  let live=0,most=0,auto:((call:Call)=>void)|undefined;
  const getHost=vi.fn(async(id:string):Promise<unknown>=>({id,status:'connected',lifecycle:{phase:'active'}}));
  const access:NativeGuardAccess={getHost,
    callGuard:(_method,input,signal)=>new Promise((resolve,reject)=>{
      live++;most=Math.max(most,live);
      let open=true;const close=()=>{if(open){open=false;live--;}};
      signal.addEventListener('abort',close,{once:true});
      const call:Call={at:performance.now(),signal,checkId:String(input.checkId),
        answer:decision=>{close();resolve({schema:'bb-vpn-guard/network-decision/4',hostId:HOST,checkId:input.checkId,...decision});},
        fail:error=>{close();reject(error);}};
      calls.push(call);auto?.(call);
    }),
    v4:{available:()=>true,markMissing:()=>{}},poll:{available:()=>true,markMissing:()=>{}},v5:{available:()=>true,markMissing:()=>{}}};
  const check=createGuardNetworkCheck(nativeGuardRead(HOST,access),mode==='native'?4500:CHECK_MS,event=>events.push(event),mode);
  /** One poll as `NativeSessions` runs it: its signal fires at its own deadline. */
  const poll=(budget=POLL_MS)=>{
    const started=performance.now(),deadline=started+budget,controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),budget);
    const result={started,deadline,at:NaN,outcome:'pending',failure:undefined as string|undefined};
    const done=(outcome:string,failure?:string)=>{clearTimeout(timer);Object.assign(result,{at:performance.now(),outcome,failure});};
    void check('agy',{signal:controller.signal,deadline}).then(()=>done('allowed'),
      error=>done(error.code,error.failureReason));
    return result;
  };
  return {calls,events,getHost,check,poll,most:()=>most,auto:(next:typeof auto)=>{auto=next;}};
}

it('refuses only the polls whose own time ended in a group of fifteen behind one slow check',async()=>{
  const f=fixture(),polls:ReturnType<typeof f.poll>[]=[];
  // The first check never answers. The second one needs 7 s, longer than the first callers have left.
  f.auto(call=>{if(f.calls.length>1)setTimeout(()=>call.answer(allow),7000);});
  for(let index=0;index<15;index++){polls.push(f.poll());await pass(300);}
  await pass(20_000);
  const refused=polls.filter(poll=>poll.outcome!=='allowed');
  expect(refused.length).toBeGreaterThan(0);expect(refused.length).toBeLessThan(5);
  for(const poll of refused){
    expect(poll).toMatchObject({outcome:'VPN_GUARD_UNAVAILABLE',failure:'timeout'});
    // Nobody is refused while a new check could still fit.
    expect(poll.deadline-poll.at).toBeLessThan(500);
  }
  for(const poll of polls)expect(poll.at).toBeLessThanOrEqual(poll.deadline);
  // Everybody who asked after the slow check could no longer cover them was admitted.
  expect(polls.slice(refused.length).map(poll=>poll.outcome)).toEqual(Array(15-refused.length).fill('allowed'));
  expect(f.most()).toBeLessThanOrEqual(GUARD_MAX_CHECKS);
  expect(vi.getTimerCount()).toBe(0);
});

it('gives a poll that comes at the end of a stalled check its own check',async()=>{
  const f=fixture(),first=f.poll();
  await pass(7000);
  const late=f.poll();await pass(0);
  expect(f.calls).toHaveLength(2);
  await pass(750);
  expect(first).toMatchObject({outcome:'VPN_GUARD_UNAVAILABLE',failure:'timeout'});
  expect(late.outcome).toBe('pending');
  f.calls[1]!.answer(allow);await pass(0);
  expect(late.outcome).toBe('allowed');
});

it('joins a check that lasts as long as the caller may wait, however old it is',async()=>{
  const f=fixture(),first=f.poll();
  await pass(5000);
  // Most of this poll, or of its lease, is already spent.
  const short=f.poll(2500);await pass(0);
  expect(f.calls).toHaveLength(1);
  f.calls[0]!.answer(allow);await pass(0);
  expect([first.outcome,short.outcome]).toEqual(['allowed','allowed']);
});

it('refuses at once, retryably and without a Guard call when a new check cannot fit',async()=>{
  const f=fixture(),poll=f.poll(400);
  await pass(0);
  expect(poll).toMatchObject({outcome:'VPN_GUARD_UNAVAILABLE',failure:'timeout'});
  expect(f.calls).toHaveLength(0);expect(vi.getTimerCount()).toBe(0);
});

it('never runs more checks than the limit and asks again for callers that outlive them',async()=>{
  const f=fixture(),polls=[f.poll()];
  for(let index=0;index<6;index++){await pass(1200);polls.push(f.poll());}
  expect(f.calls).toHaveLength(2);
  // Both checks stall. The callers of the last one still have time when it ends.
  await pass(1749);expect(f.calls.length).toBeLessThanOrEqual(3);
  f.auto(call=>setTimeout(()=>call.answer(allow),50));
  await pass(4000);
  const last=polls.slice(3);
  expect(last.map(poll=>poll.outcome)).toEqual(last.map(()=>'allowed'));
  expect(f.most()).toBe(GUARD_MAX_CHECKS);
  await pass(10_000);expect(vi.getTimerCount()).toBe(0);
});

it('survives a pause before the check is queued: an expired check is not joined',async()=>{
  const f=fixture(),stalled=f.poll();await pass(0);
  // Its end passes during the pause, and its timer has not run when the next polls ask.
  pause(CHECK_MS+50);
  const short=f.poll(1000),full=f.poll();await pass(0);
  expect(f.calls).toHaveLength(3);expect(f.calls[0]!.signal.aborted).toBe(true);
  f.calls[0]!.answer(allow);await pass(0);
  expect([short.outcome,full.outcome]).toEqual(['pending','pending']);
  f.calls[1]!.answer(allow);f.calls[2]!.answer(allow);await pass(0);
  expect([short.outcome,full.outcome]).toEqual(['allowed','allowed']);
  // 200 ms are too few for another check of the first poll.
  await pass(200);
  expect(stalled).toMatchObject({outcome:'VPN_GUARD_UNAVAILABLE',failure:'timeout'});
});

it('survives a pause after the check is queued: a late permission admits nobody by itself',async()=>{
  const f=fixture(),first=f.poll();await pass(700);
  const second=f.poll();await pass(0);expect(f.calls).toHaveLength(1);
  // The answer came during the pause and is read after the check has ended.
  pause(7100);f.calls[0]!.answer(allow);await pass(0);
  expect(first.outcome).not.toBe('allowed');
  // The second poll has 900 ms left. It needs a fresh permission and gets one.
  expect(second.outcome).toBe('pending');expect(f.calls).toHaveLength(2);
  f.calls[1]!.answer(allow);await pass(0);
  expect(second.outcome).toBe('allowed');
  await pass(1000);expect(first).toMatchObject({outcome:'VPN_GUARD_UNAVAILABLE',failure:'timeout'});
  expect(vi.getTimerCount()).toBe(0);
});

it('does not admit a caller whose own time ended before a permission arrives',async()=>{
  const f=fixture(),short=f.poll(3000),long=f.poll();await pass(0);
  expect(f.calls).toHaveLength(2);
  // Both the timer of the short poll and the permission are late.
  pause(3100);f.calls[1]!.answer(allow);await pass(0);
  expect(long.outcome).toBe('allowed');
  expect(short).toMatchObject({outcome:'VPN_GUARD_UNAVAILABLE',failure:'timeout'});
});

it('lets the permission of a later check admit earlier callers, never the other way round',async()=>{
  const f=fixture(),early=f.poll();await pass(3000);
  const late=f.poll();await pass(0);
  f.calls[0]!.answer(allow);await pass(0);
  expect([early.outcome,late.outcome]).toEqual(['allowed','pending']);
  await pass(1500);const later=f.poll();await pass(0);expect(f.calls).toHaveLength(3);
  f.calls[2]!.answer(allow);await pass(0);
  expect([late.outcome,later.outcome]).toEqual(['allowed','allowed']);
  expect(f.calls[1]!.signal.aborted).toBe(true);
  expect(f.events.map(event=>event.outcome)).toEqual(['allowed','allowed','superseded']);
});

it.each([
  ['an explicit prohibition',block,'VPN_GUARD_BLOCKED'],
  ['a lost VPN route',{allowed:false,temporary:false,reason:'no_route'},'VPN_GUARD_BLOCKED'],
  ['an expired confirmation',temporary('probe_stale'),'VPN_GUARD_UNAVAILABLE'],
  ['a changed network epoch',temporary('epoch_changed'),'VPN_GUARD_UNAVAILABLE'],
  ['a reply for another machine',{...allow,hostId:'host-two'},'VPN_GUARD_UNAVAILABLE'],
])('refuses the whole group at once on %s, whichever check reports it',async(_label,decision,code)=>{
  for(const reporter of [0,1]){
    const f=fixture(),polls:ReturnType<typeof f.poll>[]=[];
    for(let index=0;index<15;index++){polls.push(f.poll());await pass(200);}
    expect(f.calls).toHaveLength(2);
    const at=performance.now();
    f.calls[reporter]!.answer(decision);await pass(0);
    f.calls[1-reporter]!.answer(allow);await pass(0);
    expect(polls.map(poll=>poll.outcome)).toEqual(Array(15).fill(code));
    expect(polls.every(poll=>poll.at===at)).toBe(true);
    // A refusal is an answer. Nobody asks again.
    await pass(20_000);expect(f.calls).toHaveLength(2);
  }
});

it.each([
  ['replaced',async()=>({id:'host-two',status:'connected',lifecycle:{phase:'active'}})],
  ['disconnected',async()=>({id:HOST,status:'disconnected',lifecycle:{phase:'active'}})],
  ['removed',async()=>{throw Object.assign(Error('gone'),{status:404});}],
])('refuses the whole group when the machine is %s',async(_label,lookup)=>{
  const f=fixture(),early=f.poll();await pass(2000);
  const late=f.poll();await pass(0);expect(f.calls).toHaveLength(2);
  f.getHost.mockImplementationOnce(lookup);
  f.calls[1]!.answer({allowed:true,temporary:false,reason:'connected'});await pass(0);
  f.calls[0]!.answer(allow);await pass(0);
  expect([early.outcome,late.outcome]).toEqual(['VPN_GUARD_UNAVAILABLE','VPN_GUARD_UNAVAILABLE']);
});

it('keeps a check without an answer to its own callers',async()=>{
  const f=fixture(),early=f.poll();await pass(2000);
  const late=f.poll();await pass(0);
  f.calls[0]!.fail(Object.assign(Error('transport'),{status:503}));await pass(0);
  expect(early).toMatchObject({outcome:'VPN_GUARD_UNAVAILABLE',failure:'rpc_failed'});
  expect(late.outcome).toBe('pending');
  f.calls[1]!.answer(allow);await pass(0);expect(late.outcome).toBe('allowed');
});

it('spreads the refusals of one group and recovers after a pause without a burst of checks',async()=>{
  const f=fixture(),group=Array.from({length:15},()=>f.poll());
  await pass(CHECK_MS+250);
  expect(f.calls).toHaveLength(1);
  const times=group.map(poll=>poll.at);
  expect(group.every(poll=>poll.failure==='timeout'&&poll.at<=poll.deadline)).toBe(true);
  // One check ended for all, yet their answers do not leave in one tick.
  expect(new Set(times).size).toBeGreaterThanOrEqual(10);
  // The loop stops for 11.5 s; the retries of the whole group come back together.
  pause(11_500);
  f.auto(call=>setTimeout(()=>call.answer(allow),1200));
  const retries:ReturnType<typeof f.poll>[]=[];
  for(let index=0;index<15;index++){retries.push(f.poll());await pass(30);}
  await pass(5000);
  expect(retries.map(poll=>poll.outcome)).toEqual(Array(15).fill('allowed'));
  expect(f.calls).toHaveLength(2);
  expect(f.most()).toBe(1);expect(vi.getTimerCount()).toBe(0);
});

it('keeps the limit of an acquire although it asks again after a stalled check',async()=>{
  const f=fixture('native');
  const first=f.check('agy').catch(error=>error.failureReason);
  await pass(1300);
  void f.check('agy').catch(()=>{});await pass(1300);
  const started=performance.now();
  let ended=NaN;
  const last=f.check('agy').catch(error=>{ended=performance.now();return error.failureReason;});
  await pass(0);expect(f.calls).toHaveLength(2);
  await pass(10_000);
  expect(await first).toBe('timeout');expect(await last).toBe('timeout');
  expect(ended-started).toBeLessThanOrEqual(4501);
  expect(f.most()).toBe(GUARD_MAX_CHECKS);expect(vi.getTimerCount()).toBe(0);
});
