import {afterEach, expect, it, vi} from 'vitest';
import {AccountAdmission} from './account-admission.js';
afterEach(()=>vi.useRealTimers());
const signal=()=>new AbortController().signal;
it('bounds shared slots, FIFO, independent accounts, and idempotent release',async()=>{
 const gate=new AccountAdmission(()=>2);
 const first=await gate.acquire('a',signal(),()=>null),second=await gate.acquire('a',signal(),()=>null);
 const order:number[]=[];
 const third=gate.acquire('a',signal(),()=>null).then(r=>{order.push(3);return r;});
 const fourth=gate.acquire('a',signal(),()=>null).then(r=>{order.push(4);return r;});
 const other=await gate.acquire('b',signal(),()=>null);
 expect(gate.waiting('a')).toBe(2);expect(order).toEqual([]);
 first();first();const releaseThird=await third;expect(order).toEqual([3]);
 second();const releaseFourth=await fourth;expect(order).toEqual([3,4]);
 releaseThird();releaseFourth();other();expect(gate.reserved('a')).toBe(0);
});
it('abort removes a waiter without consuming a later slot; queue is bounded',async()=>{
 const gate=new AccountAdmission(()=>1,Date.now,1000,1,1);
 const release=await gate.acquire('a',signal(),()=>null),cancel=new AbortController();
 const queued=gate.acquire('a',cancel.signal,()=>null);const rejected=expect(queued).rejects.toThrow('cancel');
 await expect(gate.acquire('a',signal(),()=>null)).rejects.toMatchObject({code:'POOL_QUEUE_FULL'});
 cancel.abort(new Error('cancel'));await rejected;expect(gate.waiting('a')).toBe(0);
 release();(await gate.acquire('a',signal(),()=>null))();
});
it('waits for extended cooldown and never sends early after a concurrent response',async()=>{
 vi.useFakeTimers();vi.setSystemTime(1000);
 const gate=new AccountAdmission(()=>1),abort=new AbortController();let held=6000,admitted=false;
 const result=gate.acquire('a',abort.signal,()=>held).then(r=>{admitted=true;return r;});
 await vi.advanceTimersByTimeAsync(4000);expect(admitted).toBe(false);
 held=9000;await vi.advanceTimersByTimeAsync(1000);expect(admitted).toBe(false);
 await vi.advanceTimersByTimeAsync(3000);expect(admitted).toBe(true);(await result)();
 expect(gate.reserved('a')).toBe(0);
});
it('deadline and stop cancel both capacity and cooldown waits without leaks',async()=>{
 vi.useFakeTimers();vi.setSystemTime(1000);
 const gate=new AccountAdmission(()=>1,Date.now,500);
 const a=gate.acquire('a',signal(),()=>5000);const error=expect(a).rejects.toMatchObject({code:'POOL_QUEUE_TIMEOUT'});
 await vi.advanceTimersByTimeAsync(500);await error;expect(gate.reserved('a')).toBe(0);
 const release=await gate.acquire('a',signal(),()=>null),stop=new AbortController();
 const b=gate.acquire('a',stop.signal,()=>null);const aborted=expect(b).rejects.toThrow('stop');
 stop.abort(new Error('stop'));await aborted;release();expect(gate.waiting('a')).toBe(0);
 const cooling=new AbortController(),c=gate.acquire('a',cooling.signal,()=>5000);
 const canceled=expect(c).rejects.toThrow('stop');await Promise.resolve();cooling.abort(new Error('stop'));await canceled;
 expect(gate.reserved('a')).toBe(0);expect(vi.getTimerCount()).toBe(0);
});
it('rechecks cooldown after asynchronous guards and respects live limit reductions',async()=>{
 vi.useFakeTimers();vi.setSystemTime(1000);let limit=2;
 const gate=new AccountAdmission(()=>limit),r1=await gate.acquire('a',signal(),()=>null),r2=await gate.acquire('a',signal(),()=>null);
 let sent=false;limit=1;const pending=gate.acquire('a',signal(),()=>null).then(r=>{sent=true;return r;});
 r1();await Promise.resolve();expect(sent).toBe(false);r2();const r3=await pending;
 let ready=false;const check=gate.waitCooldown(signal(),()=>5000).then(()=>{ready=true;});
 await vi.advanceTimersByTimeAsync(3999);expect(ready).toBe(false);await vi.advanceTimersByTimeAsync(1);await check;r3();
});

it('preserves a future hold through the exact ordinary Codex quota-header path',async()=>{
 const {createCodexAdapter}=await import('./codex-adapter.js');
 const {quotaSchema,EMPTY_FAMILY_WEEKLY}=await import('./contracts.js');
 const previous=quotaSchema.parse({fiveHourUtilization:null,fiveHourResetAt:null,fiveHourStatus:null,sevenDayUtilization:null,sevenDayResetAt:null,sevenDayStatus:null,representativeClaim:null,familyWeekly:EMPTY_FAMILY_WEEKLY,limitWindows:[],observedAt:null,error:null,accountId:'11111111-1111-4111-8111-111111111111',heldUntil:9000});
 const adapter=createCodexAdapter({refreshUrl:'https://auth.example/token',usageUrl:'https://usage.example/usage'});
 const headers=new Headers({'x-codex-primary-used-percent':'15','x-codex-primary-window-minutes':'10080'});
 expect(adapter.quotaFromHeaders(previous.accountId,headers,previous,'other',1000).heldUntil).toBe(9000);
});

it('wakes existing lanes on a live limit increase without releasing active streams',async()=>{
 let limit=1;const gate=new AccountAdmission(()=>limit);
 const first=await gate.acquire('a',signal(),()=>null),other=await gate.acquire('b',signal(),()=>null);
 const second=gate.acquire('a',signal(),()=>null),otherSecond=gate.acquire('b',signal(),()=>null);
 expect(gate.waiting('a')).toBe(1);expect(gate.waiting('b')).toBe(1);
 limit=2;gate.limitsChanged();
 const releases=await Promise.all([second,otherSecond]);
 expect(gate.reserved('a')).toBe(2);expect(gate.reserved('b')).toBe(2);
 limit=1;gate.limitsChanged();expect(gate.reserved('a')).toBe(2);
 first();other();for(const release of releases)release();
 expect(gate.reserved('a')).toBe(0);expect(gate.waiting('a')).toBe(0);
});

it('takes a free slot without waiting, never overtakes the queue and releases once',async()=>{
 const gate=new AccountAdmission(()=>1);
 const first=gate.tryAcquire('a')!;
 expect(first).not.toBeNull();expect(gate.tryAcquire('a')).toBeNull();expect(gate.tryAcquire('b')).not.toBeNull();
 const queued=gate.acquire('a',signal(),()=>null);
 first();first();const second=await queued;
 expect(gate.reserved('a')).toBe(1);expect(gate.tryAcquire('a')).toBeNull();
 second();expect(gate.reserved('a')).toBe(0);
});

const shared=(slots:number,share=1,perAccount=64)=>new AccountAdmission(()=>slots,Date.now,500,perAccount,1024,share);
const join=(gate:AccountAdmission,background:boolean,from=signal())=>gate.acquire('a',from,()=>null,undefined,background);

it('holds background work to its share while slots are free and gives the share back once',async()=>{
 const gate=shared(3);const first=gate.tryAcquire('a',true)!;
 expect(first).not.toBeNull();expect(gate.tryAcquire('a',true)).toBeNull();
 let granted=false;const queued=join(gate,true).then(r=>{granted=true;return r;});
 // Neither the waiting background caller nor its share keeps the free slots from the others.
 const session=gate.tryAcquire('a')!,other=await join(gate,false);
 expect(session).not.toBeNull();expect(gate.reserved('a')).toBe(3);expect(gate.waiting('a')).toBe(1);
 session();other();await Promise.resolve();expect(granted).toBe(false);
 first();first();const second=await queued;
 expect(gate.reserved('a')).toBe(1);expect(gate.tryAcquire('a',true)).toBeNull();
 second();expect(gate.reserved('a')).toBe(0);expect(gate.waiting('a')).toBe(0);
});

it('serves waiting callers in their order and background work after all of them',async()=>{
 const gate=shared(1),busy=gate.tryAcquire('a')!,order:string[]=[];
 const callers=(['list 1','list 2','session 1','session 2'] as const).map(name=>join(gate,name.startsWith('list')).then(r=>{order.push(name);return r;}));
 expect(gate.waiting('a')).toBe(4);busy();
 for(const index of [2,3,0,1])(await callers[index]!)();
 expect(order).toEqual(['session 1','session 2','list 1','list 2']);expect(gate.reserved('a')).toBe(0);
});

it('does not close a free slot to other callers when background work fills the queue',async()=>{
 const gate=shared(2,1,1),first=gate.tryAcquire('a',true)!,queued=join(gate,true);
 await expect(join(gate,true)).rejects.toMatchObject({code:'POOL_QUEUE_FULL'});
 const session=await join(gate,false);
 expect(gate.reserved('a')).toBe(2);expect(gate.waiting('a')).toBe(1);
 await expect(join(gate,false)).rejects.toMatchObject({code:'POOL_QUEUE_FULL'});
 session();first();(await queued)();expect(gate.reserved('a')).toBe(0);
});

it('returns the background share after a cancel, a deadline and a stopped cooldown',async()=>{
 vi.useFakeTimers();vi.setSystemTime(1000);
 const gate=shared(2),first=gate.tryAcquire('a',true)!,cancel=new AbortController(),stop=new AbortController();
 const canceled=expect(join(gate,true,cancel.signal)).rejects.toThrow('cancel');
 const late=expect(join(gate,true)).rejects.toMatchObject({code:'POOL_QUEUE_TIMEOUT'});
 cancel.abort(new Error('cancel'));await canceled;
 await vi.advanceTimersByTimeAsync(500);await late;first();
 const cooling=expect(gate.acquire('a',stop.signal,()=>5000,undefined,true)).rejects.toThrow('stop');
 await Promise.resolve();expect(gate.tryAcquire('a',true)).toBeNull();
 stop.abort(new Error('stop'));await cooling;
 const again=gate.tryAcquire('a',true)!;expect(again).not.toBeNull();again();
 expect(gate.reserved('a')).toBe(0);expect(gate.waiting('a')).toBe(0);expect(vi.getTimerCount()).toBe(0);
});
