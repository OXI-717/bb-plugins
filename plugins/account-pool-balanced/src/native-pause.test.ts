import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe,expect,it,vi} from 'vitest';
import {CLOSED_REASON,PAUSED_REASON,pauseReason,ROOM_REASON} from './closed-chats.js';
import {bb,OTHER} from './closed-chats-test-fixture.js';
import {EXECUTOR,SECOND_EXECUTOR} from './native-owner-test-fixture.js';
import {NativePauses} from './native-pause.js';

const settle=()=>new Promise(resolve=>setTimeout(resolve,50));
const MINUTE=60_000;
type Stand=Awaited<ReturnType<typeof bb>>;
const pause=async(f:Stand,minutes=20,hostId='host-one')=>{
  const answer=await f.cli('native','pause',hostId,'--minutes',String(minutes),'--json');
  expect(answer.exitCode,answer.stderr).toBe(0);
  return JSON.parse(answer.stdout!) as {state:string;until:number;startedAt:number;running:number;starting:number};
};
const resume=async(f:Stand,hostId='host-one')=>JSON.parse((await f.cli('native','resume',hostId,'--json')).stdout!) as {state:string};
const slots=async(f:Stand,maxConcurrentSessions:number,accountId=EXECUTOR.accountId)=>{
  const {selectionRevision}=await f.pool.client('native.accounts',null) as {selectionRevision:string};
  await f.pool.client('native.updateAccount',{accountId,maxConcurrentSessions,expectedRevision:selectionRevision});
};
const only=()=>bb({executors:[EXECUTOR]});

describe('a pause of the Antigravity accounts of one machine',()=>{
  it('holds a new chat like a message to an old one, and both start by themselves after it',async()=>{
    const f=await only();
    await f.send('old','first');
    const {until}=await pause(f);
    expect(await f.send('new','hello')).toBe('queued');
    expect(await f.send('old','second')).toBe('queued');
    expect(f.waiting('new')).toEqual([['hello',pauseReason(until)]]);
    expect(f.waiting('old')).toEqual([['second',pauseReason(until)]]);
    await f.recheck();
    expect(f.starts).toHaveLength(1);
    f.pool.advance(20*MINUTE);
    await f.recheck();
    expect(f.chat('new').delivered).toEqual([`hello @ ${EXECUTOR.id}`]);
    expect(f.chat('old').delivered).toEqual([`first @ ${EXECUTOR.id}`,`second @ ${EXECUTOR.id}`]);
    expect([f.chat('new').status,f.chat('old').status]).toEqual(['idle','idle']);
  });
  it('wakes what waits at its end without anybody asking',async()=>{
    const f=await only();
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    await pause(f,2);await f.send('new','hello');
    f.pool.advance(2*MINUTE);
    await vi.advanceTimersByTimeAsync(2*MINUTE);
    vi.useRealTimers();
    await vi.waitFor(()=>expect(f.chat('new').delivered).toHaveLength(1),3_000);
  });
  it('ends by itself although BB was restarted in the middle of it',async()=>{
    const f=await only();
    await pause(f,10);await f.send('new','hello');
    f.pool.advance(4*MINUTE);
    await f.restart();
    await f.recheck();
    expect(f.waiting('new')).toHaveLength(1);
    f.pool.advance(6*MINUTE);
    await f.recheck();
    expect(f.chat('new').delivered).toHaveLength(1);
  });
  it('is over when BB comes back after its end',async()=>{
    const f=await only();
    await pause(f,10);await f.send('new','hello');
    f.pool.advance(11*MINUTE);
    await f.restart();await f.start();
    await vi.waitFor(()=>expect(f.chat('new').delivered).toHaveLength(1),3_000);
  });
  it('asked for again never lasts longer than 30 minutes from its start, and never gets shorter',async()=>{
    const f=await only(),first=await pause(f,20);
    expect(first.until-first.startedAt).toBe(20*MINUTE);
    f.pool.advance(15*MINUTE);
    expect(await pause(f,30)).toMatchObject({startedAt:first.startedAt,until:first.startedAt+30*MINUTE});
    expect(await pause(f,1)).toMatchObject({until:first.startedAt+30*MINUTE});
    f.pool.advance(15*MINUTE);
    expect(JSON.parse((await f.cli('native','pauses','--json')).stdout!)).toEqual({pauses:[]});
  });
  it('refuses more than 30 minutes, no whole minutes and a machine without accounts',async()=>{
    const f=await only();
    for(const minutes of ['31','0','1.5','x'])expect((await f.cli('native','pause','host-one','--minutes',minutes,'--json')).exitCode).not.toBe(0);
    expect((await f.cli('native','pause','host-nobody','--json')).exitCode).not.toBe(0);
    expect((await f.cli('native','resume','host-nobody','--json')).exitCode).not.toBe(0);
    expect(await resume(f)).toEqual({state:'not-paused',hostId:'host-one'});
  });
  it('can be ended early, and what waited goes on at once',async()=>{
    const f=await only();
    await pause(f);await f.send('new','hello');
    expect(await resume(f)).toMatchObject({state:'resumed'});
    await vi.waitFor(()=>expect(f.chat('new').delivered).toHaveLength(1),3_000);
  });
  it('does not concern another machine',async()=>{
    const f=await bb({executors:[EXECUTOR,SECOND_EXECUTOR]});
    f.chat('there').host='host-two';
    await pause(f);
    expect(await f.send('there','hello')).toBe('sent');
    expect(await f.send('here','hello')).toBe('queued');
    await resume(f);await pause(f,10,'host-two');
    expect(await f.send('there','more')).toBe('queued');
    expect(await f.send('here2','hello')).toBe('sent');
  });
  it('leaves the accounts as they are: one that is off stays off and answers for itself',async()=>{
    const f=await bb();
    await f.send('one','first');await f.disable();
    await pause(f);
    expect(await f.send('one','second')).toBe('queued');
    expect(f.waiting('one')).toEqual([['second',CLOSED_REASON]]);
    await resume(f);await f.recheck();
    expect(f.waiting('one')).toEqual([['second',CLOSED_REASON]]);
    // A new chat without any account fails as ever, and does not count as one that is about to start.
    await f.disable(OTHER.accountId);await pause(f);
    await f.send('two','hello');
    expect(await f.pool.client('native.accounts',null)).toMatchObject({pauses:[{running:0,starting:0}]});
    await f.enable(OTHER.accountId);
    const {accounts}=await f.pool.client('native.accounts',null) as {accounts:Array<{accountId:string;executors:Array<{enabled:boolean}>}>};
    expect(accounts.map(({accountId,executors})=>[accountId,executors[0]!.enabled])).toEqual([[EXECUTOR.accountId,false],[OTHER.accountId,true]]);
  });
  it('never moves a chat to another account, also when Pooler may move chats itself',async()=>{
    const f=await bb();
    await f.cli('config','set','pinnedFailover','true');
    await f.send('one','first');
    await pause(f);
    await f.send('one','second');
    f.pool.advance(5*MINUTE);await f.recheck();await settle();
    // Even if the owner closes the account meanwhile, the chat does not give up its memory for a place that rests too.
    await f.disable();f.pool.advance(MINUTE);await f.recheck();await settle();
    expect(f.waiting('one')[0]![1]).toMatch(/^Пауза Antigravity/);
    await f.enable();await resume(f);
    await vi.waitFor(()=>expect(f.chat('one').delivered).toEqual([`first @ ${EXECUTOR.id}`,`second @ ${EXECUTOR.id}`]),3_000);
  });
  it('leaves a chat with a refused turn where it is until the pause is over, and then moves it once',async()=>{
    const f=await bb();
    await f.cli('config','set','pinnedFailover','true');
    await f.send('one','first');await f.disable();f.pool.advance(11_000);
    await pause(f);
    expect(await f.past('one','lost')).toBe('failed');
    f.pool.advance(MINUTE);await f.start();await settle();
    expect(await f.pool.client('thread.account',{threadId:'one'})).toMatchObject({native:{closed:'off',autoMove:{because:'closed',blocked:'no-target'}}});
    expect(f.retry).not.toHaveBeenCalled();
    await resume(f);f.pool.advance(MINUTE);await f.start();
    await vi.waitFor(()=>expect(f.chat('one').delivered).toEqual([`first @ ${EXECUTOR.id}`,`lost @ ${OTHER.id}`]),4_000);
    expect(f.retry).toHaveBeenCalledTimes(1);
  });
  it('shows the machine, its end and what is still open, and tells the readiness of new chats',async()=>{
    const f=await only();
    f.long.add('busy');await f.send('busy','work');
    const {until}=await pause(f);
    expect(await f.pool.client('native.accounts',null)).toMatchObject({pauses:[{hostId:'host-one',until,running:1,starting:0}]});
    const readiness=async()=>(JSON.parse((await f.cli('readiness','--json')).stdout!) as Array<{provider:string;reason:string}>).find(({provider})=>provider==='agy')?.reason;
    expect(await readiness()).toBe('paused');
    await f.finish('busy');
    expect(await f.pool.client('native.accounts',null)).toMatchObject({pauses:[{running:0}]});
    await resume(f);
    expect(await f.pool.client('native.accounts',null)).not.toHaveProperty('pauses');
    expect(await readiness()).not.toBe('paused');
  });
  it('is not confirmed when it cannot be stored',async()=>{
    const f=await only(),{kv}=f.pool.host.bb.storage,set=kv.set.bind(kv);
    kv.set=(async(key:string,value:never)=>{if(key==='native-agy-pauses-v1')throw Error('disk');return set(key,value);}) as never;
    expect((await f.cli('native','pause','host-one','--json')).exitCode).not.toBe(0);
    kv.set=set as never;
    expect(await f.send('new','hello')).toBe('sent');
  });
  it('is written to the journal of the owner',async()=>{
    const f=await only();
    await pause(f,7);await resume(f);
    const {entries}=await f.pool.client('journal.list',{}) as {entries:Array<{action:string;targetId:string;after:unknown}>};
    expect(entries.slice(0,2).map(({action,targetId,after})=>[action,targetId,after])).toEqual([
      ['native.resume','host-one',{hostId:'host-one'}],['native.pause','host-one',{hostId:'host-one',pauseMinutes:7}]]);
  });
});

describe('«Send now» during a pause',()=>{
  it('puts the turn of a new chat back into the queue with the pause as its reason, and it goes on once',async()=>{
    const f=await only(),{until}=await pause(f);
    expect(await f.past('new','hello')).toBe('failed');
    await vi.waitFor(()=>expect(f.waiting('new')).toEqual([['hello',pauseReason(until)]]),3_000);
    expect(f.chat('new').queue[0]!.reason).toBe(PAUSED_REASON);
    f.pool.advance(20*MINUTE);await f.recheck();await f.recheck();
    expect(f.chat('new').delivered).toEqual([`hello @ ${EXECUTOR.id}`]);
    expect(f.waiting('new')).toEqual([]);
    // The refusal is not remembered beyond the start.
    await vi.waitFor(async()=>expect((await f.pool.host.bb.storage.kv.get('native-agy-pauses-v1') as {refused:object}).refused).toEqual({}),3_000);
  });
  it('may be pressed again and again',async()=>{
    const f=await only();
    await pause(f);
    await f.past('new','hello');
    for(let press=0;press<3;press++){
      await vi.waitFor(()=>expect(f.chat('new').queue).toHaveLength(1),3_000);
      const [message]=f.chat('new').queue.splice(0);
      f.pool.advance(1_000);
      expect(await f.launch('new',message!)).toBe('failed');
    }
    await vi.waitFor(()=>expect(f.chat('new').queue).toHaveLength(1),3_000);
    f.pool.advance(20*MINUTE);await f.recheck();
    expect(f.chat('new').delivered).toHaveLength(1);
  });
  it('is repeated also when BB was restarted right after the refusal',async()=>{
    const f=await only();
    await pause(f);
    f.silence(true);await f.past('new','hello');f.silence(false);
    expect(f.waiting('new')).toEqual([]);
    await f.restart();await f.start();
    await vi.waitFor(()=>expect(f.chat('new').queue).toHaveLength(1),3_000);
    f.pool.advance(20*MINUTE);await f.recheck();
    expect(f.chat('new').delivered).toHaveLength(1);
  });
  it('repeats nothing that failed for another reason after the pause',async()=>{
    const f=await only();
    await pause(f);await f.past('new','hello');
    await vi.waitFor(()=>expect(f.chat('new').queue).toHaveLength(1),3_000);
    f.pool.advance(20*MINUTE);await f.recheck();
    f.pool.advance(1_000);f.blind('new','later');
    await f.start();await settle();
    expect(f.retry).toHaveBeenCalledTimes(1);
  });
  it('repeats no turn that had failed before a start was refused, and none for a start beside a running session',async()=>{
    const f=await only(),scope=(threadId:string)=>({hostId:'host-one',projectId:'project-one',threadId});
    const refused=async(threadId:string)=>{expect((await f.pool.admit(scope(threadId))).leaseId).toBeUndefined();f.pool.advance(1_000);await f.start();await settle();};
    f.blind('failed','hello');f.long.add('busy');await f.send('busy','work');
    f.pool.advance(1_000);await pause(f);
    await refused('failed');
    await refused('busy');
    // Its own failure is not taken for the pause either.
    f.chat('busy').status='error';f.chat('busy').rows.push({type:'system/error',seq:1_000,createdAt:f.pool.now(),data:{message:'The model has stopped answering'}});
    await f.start();await settle();
    expect(f.retry).not.toHaveBeenCalled();
    expect([f.waiting('failed'),f.waiting('busy')]).toEqual([[],[]]);
  });
});

describe('a session that is running or starting when the pause begins',()=>{
  it('finishes its answer, and a chat that BB has just let through still starts',async()=>{
    const f=await only();
    await slots(f,4);
    f.long.add('busy');await f.send('busy','work');
    const hook=f.pool.host.harness.registrations.hooks['message.dispatch']!,{makeMessageDispatchHookContext}=await import('@get-bb/plugin-sdk/testing');
    expect(await hook(makeMessageDispatchHookContext({thread:{id:'late',status:'idle'},project:{id:'project-one'},host:{id:'host-one'},
      requestedExecution:{providerId:'acp-agy'},attempt:'start-turn'} as never))).toEqual({action:'proceed'});
    expect(await pause(f)).toMatchObject({running:1,starting:1});
    expect(await f.past('late','hello')).toBe('sent');
    await f.finish('busy');
    expect(f.chat('busy').status).toBe('idle');
    // The next message of the same chat waits.
    expect(await f.send('late','more')).toBe('queued');
  });
  it('is asked to stop once it is idle, so that the machine comes to rest',async()=>{
    const f=await only(),warm=await f.pool.admit();
    f.chat('thread-one').status='idle';
    f.chat('thread-one').rows.push({type:'client/turn/requested',seq:0,createdAt:f.pool.now(),data:{requestId:'r'}});
    const poll=async()=>(await warm.poll({'x-bb-native-stop-if-idle':'1'})).json() as Promise<{stopIfIdle?:true}>;
    expect(await poll()).not.toHaveProperty('stopIfIdle');
    await pause(f);
    f.chat('thread-one').status='active';
    expect(await poll()).not.toHaveProperty('stopIfIdle');
    f.chat('thread-one').status='idle';
    expect(await poll()).toMatchObject({stopIfIdle:true});
  });
  it('gives its place to a chat that waits for one, not to those that a pause holds on another machine',async()=>{
    const f=await bb({executors:[EXECUTOR,{...SECOND_EXECUTOR,accountId:EXECUTOR.accountId}]});
    await slots(f,2);
    const ids=['thread-one','thread-two'],warm=await Promise.all(ids.map(threadId=>f.pool.admit({hostId:'host-one',projectId:'project-one',threadId})));
    for(const id of ids){f.chat(id).status='idle';f.chat(id).rows.push({type:'client/turn/requested',seq:0,createdAt:f.pool.now(),data:{requestId:'r'}});}
    const asked=async()=>(await Promise.all(warm.map(async session=>(await (await session.poll({'x-bb-native-stop-if-idle':'1'})).json() as {stopIfIdle?:true}).stopIfIdle))).filter(Boolean).length;
    expect(await asked()).toBe(0);
    await pause(f,20,'host-two');
    f.chat('there').host='host-two';
    expect(await f.send('there','hello')).toBe('queued');
    f.long.add('here');
    expect(await f.send('here','hello')).toBe('sent');
    await settle();
    expect(await asked()).toBe(1);
    expect(await asked()).toBe(1);
  });
});

describe('after a pause',()=>{
  it('starts as many chats as there are free slots, the oldest first, and loses none',async()=>{
    const f=await only();
    await slots(f,2);
    await pause(f);
    const ids=['a','b','c','d','e'];
    for(const id of ids){f.long.add(id);await f.send(id,'hello');f.pool.advance(1_000);}
    f.pool.advance(20*MINUTE);
    await f.recheck();
    expect(f.starts).toEqual(['a active','b active']);
    expect(['c','d','e'].map(id=>f.waiting(id)[0]![1])).toEqual([ROOM_REASON,ROOM_REASON,ROOM_REASON]);
    // One sent after the pause does not push in.
    f.long.add('later');
    await f.finish('a');
    expect(await f.send('later','hello')).toBe('queued');
    f.pool.advance(5_000);await f.recheck();
    expect(f.starts).toEqual(['a active','b active','c active']);
    for(const id of ['b','c','d','e','later']){await f.finish(id);f.pool.advance(5_000);await f.recheck();}
    expect(f.starts.join()).toBe([...ids,'later'].map(id=>`${id} active`).join());
    expect([...f.chats.values()].every(chat=>chat.status==='idle'&&!chat.queue.length)).toBe(true);
  });
  it('lets nobody pass those it has held before BB asks for them again',async()=>{
    const f=await only();
    await pause(f);
    f.long.add('a');await f.send('a','hello');f.pool.advance(1_000);await f.send('b','hello');
    f.pool.advance(20*MINUTE);
    // The slot is free, and BB has not come round to the held messages yet.
    for(const id of ['c','d'])expect(await f.send(id,'hello')).toBe('queued');
    expect(f.waiting('c')[0]![1]).toBe(ROOM_REASON);
    expect(f.starts).toEqual([]);
    await f.recheck();
    expect(f.starts).toEqual(['a active']);
    await f.finish('a');f.pool.advance(5_000);await f.recheck();
    expect(f.starts).toEqual(['a active','b active','c active','d active']);
  });
  it('does not wait for a held message that its owner has deleted',async()=>{
    const f=await only();
    await pause(f);await f.send('a','hello');f.chat('a').queue.splice(0);
    f.pool.advance(MINUTE);await resume(f);
    expect(await f.send('b','hello')).toBe('queued');
    f.pool.advance(16_000);await f.recheck();
    expect(f.starts).toEqual(['b active']);
  });
  it('sends new chats straight on again when nothing waits any more',async()=>{
    const f=await only();
    await pause(f);await f.send('a','hello');await resume(f);await f.recheck();
    f.pool.advance(20_000);f.long.add('b');
    expect(await f.send('b','hello')).toBe('sent');
    // As without a pause: Pooler's own queue takes the next one.
    f.long.add('c');
    expect(await f.send('c','hello')).toBe('sent');
    expect(f.starts.slice(-2)).toEqual(['b active','c queued']);
  });
});

describe('a client without a chat in BB',()=>{
  it('waits in the queue of Pooler, learns the end of the pause and then starts',async()=>{
    const external={...EXECUTOR,callerIds:['host-one','external_worker'],catalogCallerIds:['external_worker'],autopilotAllowed:true},f=await bb({executors:[external]});
    const directory=await fs.mkdtemp(path.join(tmpdir(),'pool-pause-'));
    try{
    const file=path.join(directory,'token'),added=await f.cli('client','add','worker','--project','project-one','--purpose','autopilot','--output',file);
    expect(added.exitCode,added.stderr).toBe(0);
    const token=(await fs.readFile(file,'utf8')).trim();
    const send=async(body:object)=>{const answer=await f.pool.host.harness.behavior.fetchHttp('POST','/native/agy',{headers:{'x-bb-account-pool-token':token},body:JSON.stringify(body)});
      return {code:answer.status,...await answer.json() as {state:string;leaseId:string;wait?:unknown}};};
    const {until}=await pause(f),mine=await send({action:'acquire',executorId:EXECUTOR.id,sessionId:randomUUID()});
    expect(mine).toMatchObject({code:200,state:'queued',wait:{reason:'paused',pausedUntil:until}});
    // Reading the models or the quota starts no session of the account, so it goes on.
    const reading=await send({action:'acquire',executorId:EXECUTOR.id,sessionId:randomUUID(),kind:'catalog'});
    expect(reading.code).toBe(200);
    expect(await send({action:'poll',leaseId:reading.leaseId})).toMatchObject({state:'active'});
    await send({action:'release',leaseId:reading.leaseId});
    // It holds up neither the count of what still runs nor a chat that may start.
    expect(await f.pool.client('native.accounts',null)).toMatchObject({pauses:[{running:0,starting:0}]});
    f.pool.advance(20_000);
    expect(await send({action:'poll',leaseId:mine.leaseId})).toMatchObject({state:'queued'});
    await resume(f);
    expect(await send({action:'poll',leaseId:mine.leaseId})).toMatchObject({state:'active'});
    }finally{await fs.rm(directory,{recursive:true,force:true});}
  });
});

describe('the record of the pauses',()=>{
  const store=(value:unknown=null)=>{const data=new Map<string,unknown>([['native-agy-pauses-v1',value]]);
    return {data,get:async<T>(key:string)=>data.get(key) as T,set:async(key:string,next:unknown)=>{data.set(key,structuredClone(next));}};};
  it('that cannot be read means no pause, with a warning',async()=>{
    for(const broken of ['x',{pauses:{'host-one':{startedAt:1}}},{pauses:{},refused:{'thread one':1}}]){
      const pauses=new NativePauses(store(broken),()=>5),warned=vi.fn();
      pauses.onUnreadable=warned;await pauses.open();
      expect([pauses.active('host-one'),warned.mock.calls.length]).toEqual([null,1]);
      pauses.close();
    }
  });
  it('with a clock set back does not hold anybody',async()=>{
    let now=1_000_000;const pauses=new NativePauses(store(),()=>now);
    await pauses.start('host-one',MINUTE);now-=MINUTE;
    expect(pauses.active('host-one')).toBeNull();
    pauses.close();
  });
  it('stays small and forgets after a day',async()=>{
    let now=0;const kept=store(),pauses=new NativePauses(kept,()=>now);
    await pauses.start('host-one',MINUTE);
    for(let index=0;index<300;index++)await pauses.refuse(`thread-${index}`);
    const read=()=>kept.data.get('native-agy-pauses-v1') as {pauses:object;refused:object};
    expect(Object.keys(read().refused)).toHaveLength(256);
    expect(pauses.refusedAt('thread-299')).toBe(0);
    now=25*60*MINUTE;await pauses.refuse('thread-new');
    expect(read()).toEqual({pauses:{},refused:{'thread-new':now}});
    pauses.close();
  });
});
