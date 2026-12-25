import {randomUUID} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {createGuardNetworkCheck,type GuardRead} from './guard-network.js';
import {acceptNativeGuardDecision} from './native-guard.js';

const hostId='host_example';
const checkId=randomUUID();
const decision={schema:'bb-vpn-guard/network-decision/3',hostId,checkId};

it('gives arrivals after a stall one new native check before the expired timer runs',async()=>{
  let now=0;
  const clock=vi.spyOn(performance,'now').mockImplementation(()=>now);
  try {
    const releases:Array<()=>void>=[];
    const read=vi.fn<GuardRead>(()=>new Promise(resolve=>releases.push(()=>resolve({
      schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct',
    }))));
    const check=createGuardNetworkCheck(read,4500,undefined,'native');
    const old=check('agy').catch(error=>error);
    await Promise.resolve();
    now=4500;
    const fresh=check('agy').catch(error=>error);
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    releases[0]!();
    expect(await old).toMatchObject({failureReason:'timeout'});
    const other=check('agy').catch(error=>error);
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    releases[1]!();
    expect(await Promise.all([fresh,other])).toEqual(['direct','direct']);
  } finally {clock.mockRestore();}
});

it('binds Guard outcomes to the current host and check and rejects contradictory decisions',()=>{
  expect(acceptNativeGuardDecision({...decision,allowed:true,temporary:false,reason:'connected'},hostId,checkId))
    .toMatchObject({allowed:true,reason:'connected'});
  for(const payload of [
    {...decision,checkId:randomUUID(),allowed:true,temporary:false,reason:'connected'},
    {...decision,hostId:'host_other',allowed:true,temporary:false,reason:'connected'},
    {...decision,allowed:true,temporary:true,reason:'connected'},
    {...decision,allowed:false,temporary:true,reason:'no_route'},
    {...decision,allowed:false,temporary:false,reason:'host_unavailable'},
  ])expect(()=>acceptNativeGuardDecision(payload,hostId,checkId)).toThrow('invalid_decision');
  expect(()=>acceptNativeGuardDecision({...decision,allowed:false,temporary:false,reason:'no_route'},hostId,checkId))
    .toThrow('VPN_GUARD_BLOCKED');
  expect(()=>acceptNativeGuardDecision({...decision,allowed:false,temporary:true,reason:'host_unavailable'},hostId,checkId))
    .toThrow('VPN_GUARD_UNAVAILABLE');
});

it('bounds a native RPC that does not honor cancellation and emits the same check ID',async()=>{
  // A real budget on a clock the test moves. A budget of a few real milliseconds can be over, or be
  // refused for a rounding error of the clock, before the check has started.
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    const read=vi.fn<GuardRead>((_provider,_signal,trace)=>new Promise(resolve=>{
      setTimeout(()=>resolve({...decision,checkId:trace.checkId,allowed:true,temporary:false,reason:'connected'}),20_000);
    }));
    const observe=vi.fn();
    const check=createGuardNetworkCheck(read,4500,observe,'native');
    const outcome=check('agy').then(()=>'allowed',error=>error);
    await vi.advanceTimersByTimeAsync(4499);
    expect(read).toHaveBeenCalledTimes(1);
    const [,signal,trace]=read.mock.calls[0]!;
    expect(signal.aborted).toBe(false);
    expect(observe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({checkId:trace.checkId,reason:'timeout'}));
    expect(await outcome).toMatchObject({nativeDenial:{checkId:trace.checkId,reason:'timeout'}});
    // The answer that comes after all changes nothing.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(1);
  } finally {vi.useRealTimers();}
});

it.each(['poll','acquire'])('does not deliver a late allow to an expired waiter sharing with a live %s',async kind=>{
  const clock=vi.spyOn(performance,'now').mockReturnValue(0);
  try {
    let finish!:()=>void;
    const read=vi.fn<GuardRead>(()=>new Promise(resolve=>{finish=()=>resolve({
      schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct',
    });}));
    const check=createGuardNetworkCheck(read,4500,undefined,'native');
    const first=check('agy',{signal:new AbortController().signal,deadline:500}).catch(error=>error);
    const peer=check('agy',kind==='poll'?{signal:new AbortController().signal,deadline:2500}:undefined);
    await Promise.resolve();
    clock.mockReturnValue(500);
    finish();
    expect(await first).toMatchObject({failureReason:'timeout'});
    expect(await peer).toBe('direct');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][1].aborted).toBe(false);
  } finally {clock.mockRestore();}
});

it('starts fresh when the last poll budget elapsed before the flight timer',async()=>{
  const clock=vi.spyOn(performance,'now').mockReturnValue(0);
  try {
    const read=vi.fn<GuardRead>().mockImplementationOnce(()=>new Promise(()=>{})).mockResolvedValue({
      schema:'bb-vpn-guard/network-decision/2',hostId,allowed:true,reason:'direct',
    });
    const check=createGuardNetworkCheck(read,4500,undefined,'native');
    const old=check('agy',{signal:new AbortController().signal,deadline:500}).catch(error=>error);
    await Promise.resolve();
    clock.mockReturnValue(500);
    const fresh=check('agy',{signal:new AbortController().signal,deadline:5000});
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0][1].aborted).toBe(true);
    expect(await old).toMatchObject({failureReason:'timeout'});
    expect(await fresh).toBe('direct');
  } finally {clock.mockRestore();}
});
