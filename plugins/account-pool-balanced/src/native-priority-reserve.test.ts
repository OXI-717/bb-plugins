import {describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {NativeSessions,nativeHttp,NATIVE_LEASE_MS,type NativeCaller} from './native-sessions.js';
import {GuardRequiredError} from './network-errors.js';
import {nativeManagementAuditSchema,nativePriorityReserveUpdateInputSchema} from './native-management-wire.js';

// Synthetic identities only. No real host, account, thread or process is used.
const STATE_KEY='native-agy-sessions-v1',SLOTS_KEY='native-agy-slots-v1',AUDIT_KEY='native-agy-management-audit-v1';
const executor={id:'executor-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one','external_worker'],
  catalogCallerIds:['host-one'],projectIds:['project-one'],enabled:true,autopilotAllowed:true};
const second={...executor,id:'executor-two',accountId:'subscription-two'};
const PRIORITY=Array.from({length:10},(_,index)=>`thread-priority-${index+1}`);
const thread=(threadId:string,extra:object={}):NativeCaller=>({hostId:'host-one',projectId:'project-one',threadId,...extra});
const acquire=(executorId=executor.id,extra:object={})=>({action:'acquire',executorId,sessionId:randomUUID(),...extra});
const poll=(leaseId:string)=>({action:'poll',leaseId});
const release=(leaseId:string)=>({action:'release',leaseId,stopped:true});
const waits=(reason:string,active:number,capacity:number)=>({reason,active,capacity,uncertain:0,diagnostic:0});

function keyed(){
  const data=new Map<string,unknown>();
  return {data,get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:async(key:string,value:unknown)=>{data.set(key,structuredClone(value));}};
}
type Slots={capacity:Record<string,number>;reserve:Record<string,{reservedSlots:number;priorityThreadIds:string[]}>};
async function fixture({capacity=1,reserved=0,priority=[] as string[],admit=undefined as ConstructorParameters<typeof NativeSessions>[2],kv=keyed()}={}){
  let now=1000;
  const start=async()=>{const next=new NativeSessions(kv,()=>now,admit);await next.initialize();return next;};
  let sessions=await start();
  await sessions.configure(executor);
  await sessions.setManaged(true);
  const target={
    get sessions(){return sessions;},kv,at:(value:number)=>{now=value;},now:()=>now,
    restart:async()=>{sessions=await start();return sessions;},
    setCapacity:async(maxConcurrentSessions:number,accountId=executor.accountId)=>sessions.updateAccount({accountId,
      expectedRevision:(await sessions.accounts()).selectionRevision,maxConcurrentSessions}),
    capacity:async()=>(await sessions.accounts()).accounts[0]!.maxConcurrentSessions,
    setReserve:async(reservedSlots:number,priorityThreadIds:string[],accountId=executor.accountId)=>sessions.updatePriorityReserve({accountId,
      expectedRevision:(await sessions.priorityReserve(accountId))!.revision,reservedSlots,priorityThreadIds},'bb-client'),
    start:async(threadId:string,extra:object={})=>{
      const who=thread(threadId,extra),lease=await sessions.request(who,acquire());
      return {who,id:lease.leaseId!,state:lease.state,wait:lease.wait,
        poll:()=>sessions.request(who,poll(lease.leaseId!)),release:()=>sessions.request(who,release(lease.leaseId!))};
    },
    fill:async(count:number,prefix='thread-ordinary')=>{
      const started=[];
      for(let index=1;index<=count;index++)started.push(await target.start(`${prefix}-${index}`));
      return started;
    },
    states:async()=>(await sessions.snapshot()).leases.map(lease=>lease.state),
    slots:()=>kv.data.get(SLOTS_KEY) as Slots|undefined,
  };
  if(capacity>1)await target.setCapacity(capacity);
  if(priority.length)expect(await target.setReserve(reserved,priority)).toMatchObject({state:'saved'});
  return target;
}

// The lease record exactly as 0.4.148 reads it at startup: strict fields and a
// capacity of at most 16. That release does not start when this check fails.
const previousReleaseState=z.object({
  managed:z.boolean(),executors:z.array(z.unknown()).max(32),
  preferredExecutors:z.record(z.string(),z.string()).default({}),accountRouting:z.record(z.string(),z.unknown()).default({}),
  accountConcurrency:z.record(z.string(),z.number().int().min(2).max(16)).optional(),
  leases:z.array(z.unknown()).max(128),events:z.array(z.unknown()).max(256),
}).strict();

describe('storage of a capacity above 16 and of the reserve',()=>{
  it('keeps both across a restart and leaves the lease record readable by the previous release',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:PRIORITY.slice(0,2)});
    await target.start(PRIORITY[0]!);
    const stored=target.kv.data.get(STATE_KEY);
    expect(previousReleaseState.parse(stored)).toMatchObject({accountConcurrency:{'subscription-one':16}});
    expect(JSON.stringify(stored)).not.toMatch(/reserved|priorityThread/i);
    expect(target.slots()).toEqual({capacity:{'subscription-one':24},
      reserve:{'subscription-one':{reservedSlots:6,priorityThreadIds:['thread-priority-1','thread-priority-2']}}});
    await target.restart();
    expect(await target.capacity()).toBe(24);
    expect(await target.sessions.priorityReserve('subscription-one')).toMatchObject({maxConcurrentSessions:24,reservedSlots:6,
      priorityThreadIds:['thread-priority-1','thread-priority-2']});
    // Startup rewrites the lease record; it must stay readable then too.
    expect(previousReleaseState.safeParse(target.kv.data.get(STATE_KEY)).success).toBe(true);
  });

  it('writes no separate record for an account that needs none',async()=>{
    const target=await fixture({capacity:16});
    await target.start('thread-ordinary');
    expect(target.slots()).toBeUndefined();
    expect(target.kv.data.get(STATE_KEY)).toMatchObject({accountConcurrency:{'subscription-one':16}});
  });

  it('lets a number chosen in the previous release win after the next upgrade, for good',async()=>{
    const target=await fixture({capacity:24});
    // The previous release rewrites its own record and never touches the separate one.
    const older=target.kv.data.get(STATE_KEY) as {accountConcurrency:Record<string,number>};
    target.kv.data.set(STATE_KEY,{...older,accountConcurrency:{'subscription-one':8}});
    await target.restart();
    expect(await target.capacity()).toBe(8);
    await target.setCapacity(16);
    await target.restart();
    expect(await target.capacity()).toBe(16);
  });

  it('keeps at least one ordinary session when the previous release lowered the number below the reserve',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:[PRIORITY[0]!]});
    const older=target.kv.data.get(STATE_KEY) as {accountConcurrency:Record<string,number>};
    target.kv.data.set(STATE_KEY,{...older,accountConcurrency:{'subscription-one':4}});
    await target.restart();
    // The form shows what is in force, not a number the account cannot honour.
    expect(await target.sessions.priorityReserve('subscription-one')).toMatchObject({maxConcurrentSessions:4,reservedSlots:3});
    expect((await target.start('thread-ordinary-1')).state).toBe('active');
    expect((await target.start('thread-ordinary-2')).wait).toEqual(waits('account-capacity',1,1));
    // Raising the number is always allowed, even while it is still below the stored reserve.
    await target.setCapacity(5);
    expect(await target.sessions.priorityReserve('subscription-one')).toMatchObject({maxConcurrentSessions:5,reservedSlots:4});
    await target.setCapacity(24);
    expect(await target.sessions.priorityReserve('subscription-one')).toMatchObject({maxConcurrentSessions:24,reservedSlots:6});
  });

  const valid={capacity:{'subscription-one':24},reserve:{'subscription-one':{reservedSlots:6,priorityThreadIds:['thread-priority-1']}}};
  it.each<[string,unknown]>([
    ['text','broken'],
    ['a list',[]],
    ['a missing part',{capacity:valid.capacity}],
    ['a field of a later release',{...valid,later:true}],
    ['a capacity above the limit',{...valid,capacity:{'subscription-one':25}}],
    ['a capacity the lease record holds itself',{...valid,capacity:{'subscription-one':16}}],
    ['a reserve above the limit',{...valid,reserve:{'subscription-one':{reservedSlots:24,priorityThreadIds:['thread-priority-1']}}}],
    ['a reserve without a thread',{...valid,reserve:{'subscription-one':{reservedSlots:6,priorityThreadIds:[]}}}],
    ['a repeated thread',{...valid,reserve:{'subscription-one':{reservedSlots:6,priorityThreadIds:['thread-priority-1','thread-priority-1']}}}],
    ['an invalid thread',{...valid,reserve:{'subscription-one':{reservedSlots:6,priorityThreadIds:['thread one']}}}],
    ['too many threads',{...valid,reserve:{'subscription-one':{reservedSlots:6,priorityThreadIds:Array.from({length:33},(_,i)=>`thread-${i}`)}}}],
    ['too many accounts',{capacity:Object.fromEntries(Array.from({length:33},(_,i)=>[`subscription-${i}`,24])),reserve:{}}],
  ])('starts with 16 sessions and no reserve when the separate record is %s',async(_name,broken)=>{
    const target=await fixture({capacity:24,reserved:6,priority:['thread-priority-1']});
    target.kv.data.set(SLOTS_KEY,broken);
    const unreadable=vi.fn();
    const restarted=new NativeSessions(target.kv,target.now);
    restarted.onSlotsUnreadable=unreadable;
    await restarted.initialize();
    expect(unreadable).toHaveBeenCalledOnce();
    expect((await restarted.accounts()).accounts[0]).toMatchObject({maxConcurrentSessions:16});
    expect(await restarted.priorityReserve('subscription-one')).toMatchObject({maxConcurrentSessions:16,reservedSlots:0,priorityThreadIds:[]});
    // Ordinary work does not replace what this release cannot read; an explicit change does.
    expect((await restarted.request(thread('thread-ordinary'),acquire())).state).toBe('active');
    expect(target.kv.data.get(SLOTS_KEY)).toEqual(broken);
    await restarted.updateAccount({accountId:'subscription-one',expectedRevision:(await restarted.accounts()).selectionRevision,maxConcurrentSessions:20});
    expect(target.kv.data.get(SLOTS_KEY)).toEqual({capacity:{'subscription-one':20},reserve:{}});
  });

  it('does not report a missing record as unreadable',async()=>{
    const unreadable=vi.fn();
    const sessions=new NativeSessions(keyed());
    sessions.onSlotsUnreadable=unreadable;
    await sessions.initialize();
    expect(unreadable).not.toHaveBeenCalled();
  });

  it('stores the separate record before the lease record and fails loudly when it cannot',async()=>{
    const target=await fixture({capacity:16});
    const writes:string[]=[],write=target.kv.set;
    target.kv.set=async(key,value)=>{writes.push(key);await write(key,value);};
    await target.setCapacity(24);
    expect(writes).toEqual([SLOTS_KEY,STATE_KEY]);
    // Only a change of these settings costs the extra write.
    writes.length=0;
    await target.start('thread-ordinary');
    // Where the chat's history is and its last account for display are records of their own, after the lease.
    expect(writes).toEqual([STATE_KEY,'native-agy-thread-home:thread-ordinary','native-agy-usage-v1','native-agy-thread-accounts-v1']);
    writes.length=0;
    await target.restart();
    expect(writes).toEqual([STATE_KEY]);
    target.kv.set=async(key,value)=>{if(key===SLOTS_KEY)throw Error('disk');await write(key,value);};
    await expect(target.setReserve(6,['thread-priority-1'])).rejects.toThrow('native-storage-unavailable');
    // What was not stored is never shown as the settings in force.
    await expect(target.sessions.priorityReserve('subscription-one')).rejects.toThrow('native-storage-unavailable');
    await target.restart();
    expect(await target.sessions.priorityReserve('subscription-one')).toMatchObject({maxConcurrentSessions:24,reservedSlots:0,priorityThreadIds:[]});
  });

  it('stays far below the store limit with every account at its largest',async()=>{
    const target=await fixture();
    const long=(index:number,width=80)=>`${index}`.padStart(width,'a');
    for(let index=0;index<31;index++){
      const accountId=long(index);
      await target.sessions.configure({...executor,id:`executor-${index}`,accountId});
      await target.setCapacity(24,accountId);
      expect(await target.setReserve(23,Array.from({length:32},(_,item)=>long(index*100+item)),accountId)).toMatchObject({state:'saved'});
    }
    const size=Buffer.byteLength(JSON.stringify(target.slots()));
    expect(size).toBeGreaterThan(80*1024);
    expect(size).toBeLessThan(96*1024);
  });

  it('drops both with the last executor of the account',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:['thread-priority-1']});
    await target.sessions.configure({...executor,accountId:'subscription-other'});
    expect(target.slots()).toEqual({capacity:{},reserve:{}});
    expect(await target.sessions.priorityReserve('subscription-one')).toBeNull();
    // The account starts from the defaults if it ever comes back.
    await target.sessions.configure(executor);
    expect(await target.sessions.priorityReserve('subscription-one')).toMatchObject({maxConcurrentSessions:1,reservedSlots:0,priorityThreadIds:[]});
  });

  it('drops both after the next upgrade when the previous release removed that last executor',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:['thread-priority-1']});
    const {accountConcurrency:_,...older}=target.kv.data.get(STATE_KEY) as {accountConcurrency:object};
    target.kv.data.set(STATE_KEY,{...older,executors:[{...executor,accountId:'subscription-other'}]});
    await target.restart();
    expect(target.slots()).toEqual({capacity:{},reserve:{}});
    await target.sessions.configure(executor);
    expect(await target.sessions.priorityReserve('subscription-one')).toMatchObject({maxConcurrentSessions:1,reservedSlots:0,priorityThreadIds:[]});
  });
});

describe('admission with a reserve',()=>{
  it('stops ordinary threads at 18 of 24 and admits a priority thread at once',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:PRIORITY});
    const ordinary=await target.fill(19);
    expect(ordinary.map(lease=>lease.state)).toEqual([...Array(18).fill('active'),'queued']);
    // The counters name the limit this caller met, not the whole account.
    expect(ordinary[18]!.wait).toEqual(waits('account-capacity',18,18));
    const priority=await target.fill(6,'thread-priority');
    expect(priority.map(lease=>lease.state)).toEqual(Array(6).fill('active'));
    expect((await ordinary[18]!.poll()).state).toBe('queued');
    const seventh=await target.start(PRIORITY[6]!);
    expect(seventh).toMatchObject({state:'queued',wait:waits('account-capacity',24,24)});
    expect((await ordinary[18]!.poll()).wait).toEqual(waits('account-capacity',24,24));
    // A slot left by an ordinary thread goes to the priority thread, although the ordinary one came first.
    await ordinary[0]!.release();
    expect((await ordinary[18]!.poll()).state).toBe('queued');
    expect((await seventh.poll()).state).toBe('active');
  });

  it('puts priority threads before ordinary ones and keeps their own order',async()=>{
    const target=await fixture({capacity:2,reserved:0,priority:PRIORITY});
    const [first,other]=await target.fill(2);
    const ordinary=await target.start('thread-ordinary-3');
    const earlier=await target.start('thread-priority-1'),later=await target.start('thread-priority-2');
    expect([ordinary,earlier,later].map(lease=>lease.state)).toEqual(['queued','queued','queued']);
    await first!.release();
    for(const lease of [ordinary,later])expect(await lease.poll()).toMatchObject({state:'queued',wait:waits('queued-ahead',1,2)});
    expect((await earlier.poll()).state).toBe('active');
    await other!.release();
    expect((await ordinary.poll()).state).toBe('queued');
    expect((await later.poll()).state).toBe('active');
    await earlier.release();
    expect((await ordinary.poll()).state).toBe('active');
  });

  it('lets more priority threads than reserved slots use free ordinary slots',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:PRIORITY});
    expect((await target.fill(10,'thread-priority')).every(lease=>lease.state==='active')).toBe(true);
    const ordinary=await target.fill(15);
    expect(ordinary.map(lease=>lease.state)).toEqual([...Array(14).fill('active'),'queued']);
    expect(ordinary[14]!.wait).toEqual(waits('account-capacity',24,24));
  });

  it('does not take the reserve from ordinary threads twice: with all six in use they still get 18',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:PRIORITY});
    await target.fill(6,'thread-priority');
    const ordinary=await target.fill(18);
    expect(ordinary.every(lease=>lease.state==='active')).toBe(true);
    expect(await target.states()).toEqual(Array(24).fill('active'));
  });

  it('keeps plain FIFO and whole-account counters where no reserve is set',async()=>{
    const target=await fixture({capacity:3});
    const leases=[...await target.fill(3),await target.start('thread-priority-1'),await target.start('thread-ordinary-4')];
    expect(leases[3]).toMatchObject({state:'queued',wait:waits('account-capacity',3,3)});
    await leases[0]!.release();
    expect((await leases[4]!.poll()).wait).toEqual(waits('queued-ahead',2,3));
    expect((await leases[3]!.poll()).state).toBe('active');
  });

  it('applies to its own account only',async()=>{
    const target=await fixture({capacity:2,reserved:1,priority:['thread-priority-1']});
    await target.sessions.configure(second);
    await target.setCapacity(2,'subscription-two');
    const on=async(threadId:string)=>{
      const who=thread(threadId),lease=await target.sessions.request(who,acquire(second.id));
      return {state:lease.state,poll:()=>target.sessions.request(who,poll(lease.leaseId!)),release:()=>target.sessions.request(who,release(lease.leaseId!))};
    };
    const leases=[await on('thread-ordinary-1'),await on('thread-ordinary-2'),await on('thread-ordinary-3'),await on('thread-priority-1')];
    expect(leases.map(lease=>lease.state)).toEqual(['active','active','queued','queued']);
    // The list of one account gives no place in the queue of another.
    await leases[0]!.release();
    expect((await leases[3]!.poll()).wait).toEqual(waits('queued-ahead',1,2));
    expect((await leases[2]!.poll()).state).toBe('active');
  });

  // Only a task lease of an authenticated, listed thread qualifies. Everything else is ordinary.
  it.each<[string,NativeCaller]>([
    ['an unlisted thread',thread('thread-ordinary-x')],
    ['an identifier that merely contains a listed one',thread('thread-priority-11')],
    ['a listed identifier in another case',thread('Thread-Priority-1')],
    ['an autopilot run, even with a listed thread',thread('thread-priority-1',{purpose:'autopilot'})],
    ['an external client without a thread',{hostId:'external_worker',projectId:'project-one'}],
    ['a machine without a thread',{hostId:'host-one',projectId:'project-one'}],
  ])('treats %s as ordinary',async(_name,who)=>{
    const target=await fixture({capacity:3,reserved:1,priority:['thread-priority-1','thread-priority-2']});
    const [first]=await target.fill(2);
    const lease=await target.sessions.request(who,acquire());
    expect(lease).toMatchObject({state:'queued',wait:waits('account-capacity',2,2)});
    await first!.release();
    expect((await target.sessions.request(who,poll(lease.leaseId!))).state).toBe('active');
    // It took an ordinary slot, not the reserved one.
    expect((await target.start('thread-ordinary-3')).state).toBe('queued');
    expect((await target.start('thread-priority-2')).state).toBe('active');
  });

  it('leaves the catalog slot outside the reserve in both directions',async()=>{
    const target=await fixture({capacity:2,reserved:1,priority:['thread-priority-1']});
    const catalog=async(threadId:string)=>{
      const who=thread(threadId),lease=await target.sessions.request(who,acquire(executor.id,{kind:'catalog'}));
      return {...lease,poll:()=>target.sessions.request(who,poll(lease.leaseId!)),release:()=>target.sessions.request(who,release(lease.leaseId!))};
    };
    await target.start('thread-ordinary-1');
    const running=await catalog('thread-ordinary-1');
    expect((await running.poll()).state).toBe('active');
    // A listed thread that asks for the catalog waits for the single catalog slot like anyone else.
    const earlier=await catalog('thread-ordinary-2'),listed=await catalog('thread-priority-1');
    expect(listed).toMatchObject({state:'queued',wait:waits('account-capacity',1,1)});
    await running.release();
    expect((await listed.poll()).wait).toEqual(waits('queued-ahead',0,1));
    expect((await earlier.poll()).state).toBe('active');
    expect((await target.start('thread-priority-1')).state).toBe('active');
  });

  it('gives a diagnostic no priority and lets it hold the account as before',async()=>{
    const target=await fixture({capacity:3,reserved:1,priority:['thread-priority-1']});
    const input={accountId:executor.accountId,executorId:executor.id,hostId:'host-one',projectId:'project-one'};
    await target.sessions.probe(input,async()=>true,async launch=>{
      const lease=await target.sessions.request({hostId:'host-one',projectId:'project-one'},acquire(executor.id,{kind:'diagnostic'}),launch.token);
      expect(lease.state).toBe('active');
      expect(await target.start('thread-priority-1')).toMatchObject({state:'queued',wait:{reason:'diagnostic',diagnostic:1}});
      return {...input,status:'stop-unconfirmed',verified:false,observedAt:target.now(),catalog:[]};
    });
  });

  it('is there beside an unconfirmed stop, which keeps its place in the ordinary share',async()=>{
    const target=await fixture({capacity:2,reserved:1,priority:['thread-priority-1']});
    await target.start('thread-ordinary-1');
    target.at(target.now()+NATIVE_LEASE_MS);
    expect(await target.start('thread-ordinary-2')).toMatchObject({state:'queued',wait:{reason:'uncertain',active:0,capacity:1,uncertain:1}});
    expect(await target.start('thread-priority-1')).toMatchObject({state:'active'});
  });

  it('still refuses a second session of one thread, priority or not',async()=>{
    const target=await fixture({capacity:4,reserved:2,priority:['thread-priority-1']});
    await target.start('thread-priority-1');
    await expect(target.start('thread-priority-1')).rejects.toThrow('native-thread-already-bound');
  });

  it('does not let a priority thread without network permission hold up an ordinary one',async()=>{
    let blocked=false;
    const target=await fixture({capacity:2,reserved:0,priority:['thread-priority-1'],
      admit:async(_host,who)=>{if(blocked&&who.threadId==='thread-priority-1')throw new GuardRequiredError('agy',true,'timeout');}});
    const [first]=await target.fill(2);
    blocked=true;
    const priority=await target.start('thread-priority-1');
    expect(priority).toMatchObject({state:'queued',wait:{reason:'guard-unavailable'}});
    const ordinary=await target.start('thread-ordinary-3');
    await first!.release();
    expect((await ordinary.poll()).state).toBe('active');
  });

  it('keeps room in the full lease table for priority threads whose slot is free',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:PRIORITY});
    // A session that already runs needs no second place: five of 128 stay free, not six.
    await target.start(PRIORITY[0]!);
    const ordinary=await target.fill(122);
    expect(ordinary.filter(lease=>lease.state==='active')).toHaveLength(18);
    await expect(target.start('thread-ordinary-last')).rejects.toThrow('native-queue-full');
    for(const id of PRIORITY.slice(1,6))expect((await target.start(id)).state).toBe('active');
    await expect(target.start(PRIORITY[6]!)).rejects.toThrow('native-queue-full');
  });

  it('keeps no more places in the lease table than the listed threads can take',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:PRIORITY.slice(0,2)});
    await target.fill(126);
    await expect(target.start('thread-ordinary-last')).rejects.toThrow('native-queue-full');
    for(const id of PRIORITY.slice(0,2))expect((await target.start(id)).state).toBe('active');
  });

  it('never leaves ordinary threads without room in the lease table, however large the reserves are',async()=>{
    const target=await fixture({capacity:24,reserved:23,priority:PRIORITY});
    for(let index=0;index<8;index++){
      const accountId=`subscription-extra-${index}`;
      await target.sessions.configure({...executor,id:`executor-extra-${index}`,accountId});
      await target.setCapacity(24,accountId);
      await target.setReserve(23,PRIORITY,accountId);
    }
    expect((await target.fill(64)).at(-1)!.state).toBe('queued');
    await expect(target.start('thread-ordinary-last')).rejects.toThrow('native-queue-full');
  });

  it('holds its promise through random arrivals and departures',async()=>{
    const total=5,reserved=2,listed=PRIORITY.slice(0,4);
    const target=await fixture({capacity:total,reserved,priority:listed});
    let seed=20261222;
    // mulberry32: the same walk on every run.
    const random=(limit:number)=>{
      seed=(seed+0x6D2B79F5)|0;
      let mixed=Math.imul(seed^(seed>>>15),1|seed);
      mixed=(mixed+Math.imul(mixed^(mixed>>>7),61|mixed))^mixed;
      return ((mixed^(mixed>>>14))>>>0)%limit;
    };
    const open=new Map<string,Awaited<ReturnType<typeof target.start>>>();
    for(let step=0;step<600;step++){
      const name=random(2)?listed[random(listed.length)]!:`thread-ordinary-${random(8)}`;
      const known=open.get(name);
      if(!known)open.set(name,await target.start(name));
      else if(random(3)===0){await known.release();open.delete(name);}
      else known.state=(await known.poll()).state;
      const active=[...open].filter(([,lease])=>lease.state==='active').map(([id])=>id);
      const priority=active.filter(id=>listed.includes(id)).length;
      expect(active.length).toBeLessThanOrEqual(total);
      expect(active.length-priority).toBeLessThanOrEqual(total-reserved);
      // The promise itself: below the reserve there is always a free slot for the next priority thread.
      if(priority<reserved)expect(total-active.length).toBeGreaterThan(0);
      const absent=listed.find(id=>!open.has(id));
      if(priority<reserved&&absent!==undefined&&![...open].some(([id,lease])=>listed.includes(id)&&lease.state==='queued')){
        const woken=await target.start(absent);
        expect(woken.state).toBe('active');
        await woken.release();
      }
    }
  });
});

describe('changes while sessions run',()=>{
  it('applies a new reserve to a full account without evicting anyone',async()=>{
    const target=await fixture({capacity:24});
    const ordinary=await target.fill(24);
    const waiting=await target.start('thread-ordinary-25'),priority=await target.start('thread-priority-1');
    expect([waiting.state,priority.state]).toEqual(['queued','queued']);
    expect(await target.setReserve(6,PRIORITY)).toMatchObject({state:'saved'});
    expect((await target.states()).filter(state=>state==='active')).toHaveLength(24);
    for(const lease of ordinary)expect((await lease.poll()).state).toBe('active');
    // The very next free slot belongs to the priority thread.
    await ordinary[0]!.release();
    expect((await waiting.poll()).state).toBe('queued');
    expect((await priority.poll()).state).toBe('active');
    // Ordinary threads return only below their share of 18.
    for(const lease of ordinary.slice(1,6))await lease.release();
    expect((await waiting.poll()).wait).toEqual(waits('account-capacity',18,18));
    await ordinary[6]!.release();
    expect((await waiting.poll()).state).toBe('active');
  });

  it('admits a waiting thread at its next poll once it is on the list',async()=>{
    const target=await fixture({capacity:3,reserved:1,priority:['thread-priority-1']});
    await target.fill(2);
    const waiting=await target.start('thread-late');
    expect(waiting.wait).toEqual(waits('account-capacity',2,2));
    await target.setReserve(1,['thread-priority-1','thread-late']);
    expect((await waiting.poll()).state).toBe('active');
  });

  it('counts a session as ordinary once its thread leaves the list, and lets it run',async()=>{
    const target=await fixture({capacity:3,reserved:1,priority:['thread-priority-1','thread-priority-2']});
    const kept=await target.start('thread-priority-1');
    await target.start('thread-ordinary-1');
    await target.setReserve(1,['thread-priority-2']);
    expect((await kept.poll()).state).toBe('active');
    expect((await target.start('thread-ordinary-2')).wait).toEqual(waits('account-capacity',2,2));
    expect((await target.start('thread-priority-2')).state).toBe('active');
  });

  it('raises the capacity to 24 while 16 sessions run, and admits the queue',async()=>{
    const target=await fixture({capacity:16});
    const running=await target.fill(16),waiting=await target.start('thread-ordinary-17');
    expect(waiting.state).toBe('queued');
    await target.setCapacity(24);
    expect((await waiting.poll()).state).toBe('active');
    for(const lease of running)expect((await lease.poll()).state).toBe('active');
  });

  it('refuses to lower the capacity to the reserve or below, until the reserve is reduced',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:['thread-priority-1']});
    for(const capacity of [6,1])await expect(target.setCapacity(capacity)).rejects.toMatchObject({status:409,code:'native-reserve-exceeds-capacity'});
    expect(await target.capacity()).toBe(24);
    await target.setCapacity(7);
    expect(await target.sessions.priorityReserve('subscription-one')).toMatchObject({maxConcurrentSessions:7,reservedSlots:6});
    await target.setReserve(0,[]);
    await target.setCapacity(1);
    expect(await target.capacity()).toBeUndefined();
  });

  it('names the reserve as the obstacle even while the account is busy, and the sessions otherwise',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:['thread-priority-1']});
    const running=await target.start('thread-ordinary');
    await expect(target.setCapacity(6)).rejects.toThrow('native-reserve-exceeds-capacity');
    await expect(target.setCapacity(7)).rejects.toThrow('native-executor-busy');
    await running.release();
    await target.setCapacity(7);
  });

  it('notifies the interface about a saved reserve',async()=>{
    const changed=vi.fn();
    const sessions=new NativeSessions(keyed(),()=>1000,undefined,undefined,undefined,changed);
    await sessions.initialize();
    await sessions.configure(executor);
    changed.mockClear();
    const current=(await sessions.priorityReserve('subscription-one'))!;
    await sessions.updatePriorityReserve({accountId:'subscription-one',expectedRevision:current.revision,reservedSlots:0,priorityThreadIds:['thread-priority-1']},'bb-client');
    expect(changed).toHaveBeenCalledOnce();
  });
});

describe('editing the reserve',()=>{
  const input={accountId:'subscription-one',expectedRevision:'a'.repeat(64),reservedSlots:6,priorityThreadIds:['thread-priority-1']};
  it.each<[string,object]>([
    ['a reserve without a thread',{priorityThreadIds:[]}],
    ['a negative reserve',{reservedSlots:-1}],
    ['a fractional reserve',{reservedSlots:1.5}],
    ['a reserve of the whole limit',{reservedSlots:24}],
    ['a repeated thread',{priorityThreadIds:['thread-priority-1','thread-priority-1']}],
    ['33 threads',{priorityThreadIds:Array.from({length:33},(_,index)=>`thread-${index}`)}],
    ['an empty identifier',{priorityThreadIds:['']}],
    ['an identifier with a space',{priorityThreadIds:['thread one']}],
    ['an identifier of 81 characters',{priorityThreadIds:['a'.repeat(81)]}],
    ['an unknown field',{everyone:true}],
    ['a malformed revision',{expectedRevision:'latest'}],
  ])('refuses %s before anything is read',async(_name,patch)=>{
    const target=await fixture({capacity:24});
    expect(nativePriorityReserveUpdateInputSchema.safeParse({...input,...patch}).success).toBe(false);
    await expect(target.sessions.updatePriorityReserve({...input,...patch},'bb-client')).rejects.toThrow();
    expect(target.slots()).toEqual({capacity:{'subscription-one':24},reserve:{}});
  });

  it('accepts the largest list, and a list without a reserve',()=>{
    for(const patch of [{priorityThreadIds:Array.from({length:32},(_,index)=>`thread-${index}`)},{reservedSlots:0},{reservedSlots:0,priorityThreadIds:[]},{reservedSlots:23}])
      expect(nativePriorityReserveUpdateInputSchema.safeParse({...input,...patch}).success).toBe(true);
  });

  it('refuses a reserve that would leave ordinary threads nothing',async()=>{
    const target=await fixture({capacity:6});
    expect(await target.setReserve(6,['thread-priority-1'])).toEqual({state:'refused',code:'reserve-exceeds-capacity'});
    expect(await target.setReserve(5,['thread-priority-1'])).toMatchObject({state:'saved',reserve:{reservedSlots:5,maxConcurrentSessions:6}});
    const single=await fixture();
    expect(await single.setReserve(1,['thread-priority-1'])).toEqual({state:'refused',code:'reserve-exceeds-capacity'});
  });

  it('refuses an unknown account and an edit that changes nothing',async()=>{
    const target=await fixture({capacity:4,reserved:1,priority:['thread-priority-1','thread-priority-2']});
    expect(await target.sessions.priorityReserve('subscription-none')).toBeNull();
    expect(await target.sessions.updatePriorityReserve({...input,accountId:'subscription-none'},'bb-client')).toEqual({state:'refused',code:'account-not-found'});
    // The order of the list carries no meaning.
    expect(await target.setReserve(1,['thread-priority-2','thread-priority-1'])).toEqual({state:'refused',code:'unchanged'});
    expect((await target.sessions.snapshot()).managementAudit).toHaveLength(1);
  });

  it('refuses a request based on settings that changed meanwhile: the reserve, the capacity or another account',async()=>{
    const target=await fixture({capacity:8,reserved:2,priority:['thread-priority-1']});
    const stale=(await target.sessions.priorityReserve('subscription-one'))!;
    const change={...input,expectedRevision:stale.revision,reservedSlots:3};
    // Two edits of the same version: exactly one wins.
    const results=await Promise.all([target.sessions.updatePriorityReserve(change,'bb-client'),target.sessions.updatePriorityReserve({...change,reservedSlots:4},'bb-client')]);
    expect(results.map(result=>result.state)).toEqual(['saved','refused']);
    expect(results[1]).toEqual({state:'refused',code:'reserve-changed'});
    expect(await target.sessions.priorityReserve('subscription-one')).toMatchObject({reservedSlots:3});
    const beforeCapacity=(await target.sessions.priorityReserve('subscription-one'))!;
    await target.setCapacity(9);
    expect(await target.sessions.updatePriorityReserve({...change,expectedRevision:beforeCapacity.revision,reservedSlots:1},'bb-client')).toEqual({state:'refused',code:'reserve-changed'});
    await target.sessions.configure(second);
    const other=(await target.sessions.priorityReserve('subscription-two'))!;
    expect(await target.sessions.updatePriorityReserve({...change,expectedRevision:other.revision,reservedSlots:1},'bb-client')).toEqual({state:'refused',code:'reserve-changed'});
    // Two untouched accounts look alike, and still the version of one is not a version of the other.
    await target.sessions.configure({...second,id:'executor-three',accountId:'subscription-three'});
    expect(await target.sessions.updatePriorityReserve({...change,accountId:'subscription-three',expectedRevision:other.revision,reservedSlots:0},'bb-client'))
      .toEqual({state:'refused',code:'reserve-changed'});
  });

  it('records who changed what under the audit key, and only what was stored',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:['thread-priority-1','thread-priority-2']});
    const audit=vi.fn();
    target.sessions.onManagementAudit=audit;
    const current=(await target.sessions.priorityReserve('subscription-one'))!;
    expect(await target.sessions.updatePriorityReserve({accountId:'subscription-one',expectedRevision:current.revision,reservedSlots:4,
      priorityThreadIds:['thread-priority-2','thread-priority-3']},'operator-cli')).toEqual({state:'saved',
      reserve:{accountId:'subscription-one',maxConcurrentSessions:24,reservedSlots:4,priorityThreadIds:['thread-priority-2','thread-priority-3'],revision:expect.stringMatching(/^[a-f0-9]{64}$/)},
      added:['thread-priority-3'],removed:['thread-priority-1']});
    const entry={at:target.now(),action:'priority-reserve-update',origin:'operator-cli',accountId:'subscription-one',
      reservedSlots:{from:6,to:4},added:['thread-priority-3'],removed:['thread-priority-1']};
    expect(audit).toHaveBeenCalledExactlyOnceWith(entry);
    expect(nativeManagementAuditSchema.safeParse(entry).success).toBe(true);
    expect(target.kv.data.get(AUDIT_KEY)).toEqual({entries:[
      {...entry,origin:'bb-client',reservedSlots:{from:0,to:6},added:['thread-priority-1','thread-priority-2'],removed:[]},entry]});
    // The other owner actions keep their single origin.
    expect(nativeManagementAuditSchema.safeParse({at:1,action:'executor-callers-update',origin:'operator-cli',accountId:'a',executorId:'b',
      added:{callerIds:[],catalogCallerIds:[]},removed:{callerIds:[],catalogCallerIds:[]}}).success).toBe(false);
  });

  it('removes the entry when both parts are cleared',async()=>{
    const target=await fixture({capacity:4,reserved:1,priority:['thread-priority-1']});
    expect(await target.setReserve(0,[])).toMatchObject({state:'saved',reserve:{reservedSlots:0,priorityThreadIds:[]},removed:['thread-priority-1']});
    expect(target.slots()).toEqual({capacity:{},reserve:{}});
    expect(await target.sessions.snapshot()).not.toHaveProperty('priorityReserve');
    await target.fill(4);
    expect(await target.states()).toEqual(Array(4).fill('active'));
  });

  it('shows operators the whole policy and the account summary only its size',async()=>{
    const target=await fixture({capacity:24,reserved:6,priority:['thread-priority-1']});
    expect((await target.sessions.snapshot()).priorityReserve).toEqual({'subscription-one':{reservedSlots:6,priorityThreadIds:['thread-priority-1']}});
    const accounts=await target.sessions.accounts(true);
    expect(accounts.accounts[0]).toMatchObject({maxConcurrentSessions:24,reservedSlots:6});
    expect(JSON.stringify(accounts)).not.toContain('thread-priority-1');
    const without=await fixture({capacity:24});
    expect((await without.sessions.accounts()).accounts[0]).not.toHaveProperty('reservedSlots');
  });
});

describe('what a waiting caller learns',()=>{
  it('returns a reason and four counters, never the list or another session',async()=>{
    const target=await fixture({capacity:3,reserved:1,priority:['thread-priority-secret']});
    await target.start('thread-priority-secret');
    await target.fill(2);
    const observed:unknown[]=[];
    const reply=await nativeHttp(new Request('http://pool.example/native/agy',{method:'POST',
      headers:{authorization:'Bearer synthetic-token','x-bb-native-priority':'1','x-bb-thread-id':'thread-priority-secret'},
      body:JSON.stringify(acquire())}),target.sessions,async()=>thread('thread-ordinary-3'),event=>observed.push(event));
    const body=await reply.json();
    expect(body).toMatchObject({state:'queued',wait:waits('account-capacity',3,3)});
    expect(Object.keys(body.wait).sort()).toEqual(['active','capacity','diagnostic','reason','uncertain']);
    expect(JSON.stringify([body,observed])).not.toContain('thread-priority-secret');
    // The body cannot carry a claim either: unknown fields are refused.
    for(const claim of [{priority:true},{threadId:'thread-priority-secret'},{caller:thread('thread-priority-secret')}]){
      const refused=await nativeHttp(new Request('http://pool.example/native/agy',{method:'POST',headers:{authorization:'Bearer synthetic-token'},
        body:JSON.stringify(acquire(executor.id,claim))}),target.sessions,async()=>thread('thread-ordinary-4'));
      expect(refused.status).toBe(400);
    }
  });

  it('explains the wait of an ordinary thread in the lease summary',async()=>{
    const target=await fixture({capacity:3,reserved:1,priority:['thread-priority-1']});
    await target.fill(3);
    const summary=(await target.sessions.accounts(true)).accounts[0]!;
    expect(summary).toMatchObject({active:2,queued:1});
    expect(summary.leases!.map(lease=>lease.waitReason)).toEqual([undefined,undefined,'account-capacity']);
  });
});
