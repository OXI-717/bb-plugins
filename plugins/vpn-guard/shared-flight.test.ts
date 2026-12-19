import {afterEach,expect,it,vi} from 'vitest';
import {SHARED_READ_JOIN_WINDOW_MS,SharedReadTimeoutError,sharedFlight} from './shared-flight.js';

afterEach(()=>vi.useRealTimers());
const never=()=>new Promise<never>(()=>{});

it('settles an abandoned read that ignores cancellation and removes its lifetime listener',async()=>{
  const lifetime=new AbortController();
  const add=vi.spyOn(lifetime.signal,'addEventListener');
  const remove=vi.spyOn(lifetime.signal,'removeEventListener');
  const seen:AbortSignal[]=[];
  const flight=sharedFlight<string,number>((_key,signal)=>{seen.push(signal);return never();},{lifetime:lifetime.signal});
  const caller=new AbortController();
  const pending=flight.run('k',{generation:0,signal:caller.signal});
  expect(flight.inFlight()).toBe(1);
  await Promise.resolve();
  caller.abort();
  await expect(pending).rejects.toMatchObject({name:'AbortError'});
  expect(seen[0]!.aborted).toBe(true);
  expect(flight.inFlight()).toBe(0);
  await Promise.resolve();await Promise.resolve();
  const lifetimeAdds=add.mock.calls.filter(([type])=>type==='abort').map(([,listener])=>listener);
  const lifetimeRemoves=remove.mock.calls.filter(([type])=>type==='abort').map(([,listener])=>listener);
  for(const listener of lifetimeAdds)expect(lifetimeRemoves).toContain(listener);
});

it('keeps strict pending joins isolated by generation and removes a flight at underlying settlement',async()=>{
  const reads:Array<{promise:Promise<number>;resolve:(value:number)=>void}>=[];
  const flight=sharedFlight<string,number>(()=>{
    let resolve!:(value:number)=>void;
    const promise=new Promise<number>(done=>{resolve=done;});
    reads.push({promise,resolve});
    return promise;
  },{extendDeadline:true,joinWindowMs:Infinity});
  const earlier=flight.run('host',{generation:1});
  const later=flight.run('host',{generation:2});
  const joined=flight.run('host',{generation:1});
  await Promise.resolve();
  expect(reads).toHaveLength(2);
  const fresh=reads[0]!.promise.then(()=>flight.run('host',{generation:1}));
  reads[0]!.resolve(1);
  reads[1]!.resolve(2);
  expect(await earlier).toMatchObject({value:1,joined:false});
  expect(await joined).toMatchObject({value:1,joined:true});
  expect(await later).toMatchObject({value:2,joined:false});
  expect(reads).toHaveLength(3);
  reads[2]!.resolve(3);
  expect(await fresh).toMatchObject({value:3,joined:false});
});

it('keeps each caller limit, settles on its own deadline and never retains a value',async()=>{
  vi.useFakeTimers();
  const signals:AbortSignal[]=[];
  const flight=sharedFlight<string,number>(async(_key,signal)=>{signals.push(signal);return never();});
  const first=flight.run('k',{generation:0,timeoutMs:1000});
  first.catch(()=>undefined);
  await vi.advanceTimersByTimeAsync(100);
  const second=flight.run('k',{generation:0,timeoutMs:1000});
  second.catch(()=>undefined);
  // A caller that would outlive the read's fixed deadline starts its own read.
  const longer=flight.run('k',{generation:0,timeoutMs:2000});
  longer.catch(()=>undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(signals).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(900);
  await expect(first).rejects.toBeInstanceOf(SharedReadTimeoutError);
  expect(signals[0]!.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(100);
  await expect(second).rejects.toBeInstanceOf(SharedReadTimeoutError);
  expect(signals[0]!.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  await expect(longer).rejects.toBeInstanceOf(SharedReadTimeoutError);
  expect(flight.inFlight()).toBe(0);
  let value=0;
  const fresh=sharedFlight<string,number>(async()=>++value);
  expect((await fresh.run('k',{generation:0})).value).toBe(1);
  expect((await fresh.run('k',{generation:0})).value).toBe(2);
});

it('extends a read without its own timeout to a later joiner limit',async()=>{
  vi.useFakeTimers();
  let calls=0;
  let release:(value:number)=>void=()=>{};
  const flight=sharedFlight<string,number>(()=>{calls+=1;return new Promise(resolve=>{release=resolve;});},{extendDeadline:true});
  const bounded=flight.run('k',{generation:0,timeoutMs:500});
  bounded.catch(()=>undefined);
  await vi.advanceTimersByTimeAsync(50);
  const unbounded=flight.run('k',{generation:0});
  await vi.advanceTimersByTimeAsync(5000);
  await expect(bounded).rejects.toBeInstanceOf(SharedReadTimeoutError);
  release(7);
  expect(await unbounded).toMatchObject({value:7,joined:true});
  expect(calls).toBe(1);
});

it('joins only the same key and generation inside the window',async()=>{
  vi.useFakeTimers();
  const releases:((value:number)=>void)[]=[];
  const flight=sharedFlight<string,number>(()=>new Promise(resolve=>{releases.push(resolve);}));
  const a=flight.run('k',{generation:1,timeoutMs:2000});
  await vi.advanceTimersByTimeAsync(10);
  const b=flight.run('k',{generation:1,timeoutMs:2000});
  const c=flight.run('k',{generation:2,timeoutMs:2000});
  const d=flight.run('other',{generation:2,timeoutMs:2000});
  await vi.advanceTimersByTimeAsync(SHARED_READ_JOIN_WINDOW_MS+1);
  const e=flight.run('k',{generation:2,timeoutMs:2000});
  await vi.advanceTimersByTimeAsync(0);
  expect(releases).toHaveLength(4);
  releases.forEach((release,index)=>release(index));
  expect(await Promise.all([a,b,c,d,e])).toEqual([
    expect.objectContaining({value:0,joined:false}),expect.objectContaining({value:0,joined:true}),
    expect.objectContaining({value:1,joined:false}),expect.objectContaining({value:2,joined:false}),
    expect.objectContaining({value:3,joined:false}),
  ]);
});

it('ends every waiter on disposal and refuses new callers',async()=>{
  const lifetime=new AbortController();
  const flight=sharedFlight<string,number>(()=>never(),{lifetime:lifetime.signal});
  const a=flight.run('k',{generation:0});
  const b=flight.run('k',{generation:0});
  lifetime.abort();
  await expect(a).rejects.toMatchObject({name:'AbortError'});
  await expect(b).rejects.toMatchObject({name:'AbortError'});
  expect(flight.inFlight()).toBe(0);
  await expect(flight.run('k',{generation:0})).rejects.toMatchObject({name:'AbortError'});
});
