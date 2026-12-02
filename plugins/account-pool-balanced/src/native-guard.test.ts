import {randomUUID} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {createGuardNetworkCheck,type GuardRead} from './guard-network.js';
import {acceptNativeGuardDecision} from './native-guard.js';

const hostId='host_example';
const checkId=randomUUID();
const decision={schema:'bb-vpn-guard/network-decision/3',hostId,checkId};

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
  const read=vi.fn<GuardRead>((_provider,_signal,trace)=>new Promise(resolve=>{
    setTimeout(()=>resolve({...decision,checkId:trace.checkId,allowed:true,temporary:false,reason:'connected'}),20);
  }));
  const observe=vi.fn();
  const check=createGuardNetworkCheck(read,5,observe,'native');
  await expect(check('agy')).rejects.toMatchObject({
    nativeDenial:{checkId:expect.any(String),reason:'timeout'},
  });
  const [,signal,trace]=read.mock.calls[0]!;
  expect(signal.aborted).toBe(true);
  expect(read).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({checkId:trace.checkId,reason:'timeout'}));
});
