import {expect,it,vi} from 'vitest';
import {GROK_HOME_TIMEOUT_MS,GROK_HOME_TTL_MS,grokHomeCache} from './grok-home-cache.js';

it('stays below the 5 s provider environment budget',()=>{
  expect(GROK_HOME_TIMEOUT_MS).toBeLessThanOrEqual(3_000);
});

it('asks each machine once, coalesces concurrent reads and re-verifies after the TTL',async()=>{
  let now=0;
  const read=vi.fn(async(hostId:string)=>`/data/${hostId}/grok-acp-home`);
  const cache=grokHomeCache(read,()=>now);
  const [a,b]=await Promise.all([cache.get('mac'),cache.get('mac')]);
  expect([a,b]).toEqual(['/data/mac/grok-acp-home','/data/mac/grok-acp-home']);
  expect(await cache.get('mac')).toBe('/data/mac/grok-acp-home');
  expect(read).toHaveBeenCalledTimes(1);
  expect(await cache.get('lw')).toBe('/data/lw/grok-acp-home');
  expect(read).toHaveBeenCalledTimes(2);
  now=GROK_HOME_TTL_MS+1;
  await cache.get('mac');
  expect(read).toHaveBeenCalledTimes(3);
});

it('fails within its own deadline and does not cache a failure',async()=>{
  let fail=true;
  const read=vi.fn((_hostId:string,signal:AbortSignal)=>fail
    ?new Promise<string>((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
    :Promise.resolve('/data/mac/grok-acp-home'));
  const cache=grokHomeCache(read,Date.now,20);
  const started=performance.now();
  await expect(cache.get('mac')).rejects.toThrow(/timed out/);
  expect(performance.now()-started).toBeLessThan(1_000);
  fail=false;
  expect(await cache.get('mac')).toBe('/data/mac/grok-acp-home');
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not hang when the host call ignores its abort signal',async()=>{
  const cache=grokHomeCache(()=>new Promise<string>(()=>{}),Date.now,20);
  await expect(cache.get('mac')).rejects.toThrow(/timed out/);
});
