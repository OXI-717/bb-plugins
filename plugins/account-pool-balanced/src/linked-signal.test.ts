// Adapted from plugins/vpn-guard/linked-signal.test.ts in this repository (MIT).
import {getEventListeners} from 'node:events';
import {expect,it} from 'vitest';
import {followSignals,linkSignals,withSignals} from './linked-signal.js';

const listeners=(...signals:AbortSignal[])=>signals.map(signal=>getEventListeners(signal,'abort').length);

it.each([0,1])('ends with source %i, passes its reason on and lets go of the other one',index=>{
  const sources=[new AbortController(),new AbortController()],reason=new Error('stop');
  const {signal}=linkSignals(sources[0]!.signal,undefined,null,sources[1]!.signal);
  expect(signal.aborted).toBe(false);
  let heard=0;signal.addEventListener('abort',()=>{heard++;});
  sources[index]!.abort(reason);sources[1-index]!.abort(new Error('later'));
  expect(signal.reason).toBe(reason);
  expect(heard).toBe(1);
  expect(listeners(sources[0]!.signal,sources[1]!.signal)).toEqual([0,0]);
});

it('is over at once when a source already is, and holds nothing on the others',()=>{
  const plugin=new AbortController(),reason=new Error('gone');
  const {signal,release}=linkSignals(plugin.signal,AbortSignal.abort(reason),new AbortController().signal);
  expect(signal.reason).toBe(reason);
  expect(listeners(plugin.signal)).toEqual([0]);
  release();
});

it('leaves nothing on a source after the release, however often it is linked',()=>{
  const plugin=new AbortController();
  const links=Array.from({length:50},()=>linkSignals(plugin.signal,plugin.signal,AbortSignal.timeout(60_000)));
  expect(listeners(plugin.signal)).toEqual([50]);
  for(const {release} of links){release();release();}
  expect(listeners(plugin.signal)).toEqual([0]);
  plugin.abort();
  expect(links.some(({signal})=>signal.aborted)).toBe(false);
});

it('aborts a controller that the caller also ends on its own',()=>{
  const plugin=new AbortController(),own=new AbortController();
  const release=followSignals(own,[plugin.signal]);
  own.abort(new Error('own'));plugin.abort(new Error('plugin'));
  expect(own.signal.reason).toMatchObject({message:'own'});
  release();
});

it('links work until its promise settles, also when it fails',async()=>{
  const plugin=new AbortController();
  const during=withSignals([plugin.signal],async signal=>{await Promise.resolve();return [signal.aborted,...listeners(plugin.signal)];});
  expect(await during).toEqual([false,1]);
  await expect(withSignals([plugin.signal],()=>{throw new Error('work');})).rejects.toThrow('work');
  expect(listeners(plugin.signal)).toEqual([0]);
  const ended=withSignals([plugin.signal],signal=>new Promise((_,reject)=>{signal.addEventListener('abort',()=>reject(signal.reason));}));
  plugin.abort(new Error('stop'));
  await expect(ended).rejects.toThrow('stop');
});
