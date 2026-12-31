import {randomUUID} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {NativeQueueTrace,QUEUE_RECORDS,QUEUE_TRACE_KEY,type NativeQueueRecord} from './native-queue-trace.js';
import {NATIVE_IDLE_SEARCH_MS,NATIVE_LEASE_MS,NativeSessions,nativeHttp,type NativeCaller,type NativeTurnState} from './native-sessions.js';
import type {NativeQuotaView} from './native-quota-wire.js';

// Synthetic identities only. No real host, account, chat or process is used.
const HOUR=3_600_000,DAY=24*HOUR,START=Date.UTC(2026,0,7,12,10);
const ACCOUNT='account-one',STATE='native-agy-sessions-v1',STOPS={'x-bb-native-stop-if-idle':'1'};
const chat=(threadId:string):NativeCaller=>({hostId:'host-one',projectId:'project-one',threadId});
const task:NativeCaller={hostId:'external_launcher',projectId:'project-one',purpose:'autopilot'};
const terminal:NativeCaller={hostId:'external_terminal',projectId:'project-one'};

function store(){
  const data=new Map<string,unknown>(),broken={get:false,set:false};
  return {data,broken,get:async<T>(key:string)=>{
    if(broken.get&&key===QUEUE_TRACE_KEY)throw Error('storage');
    return structuredClone(data.get(key)) as T;
  },set:async(key:string,value:unknown)=>{
    if(broken.set&&key===QUEUE_TRACE_KEY)throw Error('storage');
    data.set(key,structuredClone(value));
  }};
}
async function fixture(capacity:number,kv=store()){
  let now=START;
  const turns=new Map<string,Partial<NativeTurnState>|'silent'>(),logged:(NativeQueueRecord&{threadId:string|null})[]=[];
  let quota:NativeQuotaView|undefined;
  const open=async()=>{
    const next=new NativeSessions(kv,()=>now,async()=>{});
    next.turnState=async({threadId})=>{
      const turn=turns.get(threadId)??{finished:true};
      if(turn==='silent')throw Error('BB does not answer');
      return {finished:false,since:now-60_000,...turn};
    };
    next.onQueueLeft=entry=>{logged.push(entry);};
    await next.initialize();
    next.setQuotaSource(()=>quota);
    return next;
  };
  let sessions=await open();
  await sessions.configure({id:'executor-one',accountId:ACCOUNT,hostId:'host-one',callerIds:['host-one','external_launcher','external_terminal'],
    projectIds:['project-one'],enabled:true,autopilotAllowed:true});
  if(capacity>1)await sessions.updateAccount({accountId:ACCOUNT,expectedRevision:(await sessions.accounts()).selectionRevision,maxConcurrentSessions:capacity});
  await sessions.setManaged(true);
  const send=async(who:NativeCaller,input:object,headers:Record<string,string>=STOPS)=>{
    const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',
      headers:{authorization:'Bearer fixture-credential',...headers},body:JSON.stringify(input)}),sessions,async()=>who);
    return {status:response.status,...await response.json() as {leaseId:string;state?:string;stopIfIdle?:true;error?:string}};
  };
  const target={kv,turns,logged,send,get sessions(){return sessions;},now:()=>now,pass:(ms:number)=>{now+=ms;},
    quota:(value:NativeQuotaView)=>{quota=value;},
    restart:async(how:'update'|'crash'='update')=>{if(how==='update')await sessions.close();sessions=await open();},
    acquire:(who:NativeCaller)=>send(who,{action:'acquire',executorId:'executor-one',sessionId:randomUUID()}),
    poll:(who:NativeCaller,leaseId:string,headers=STOPS as Record<string,string>)=>send(who,{action:'poll',leaseId},headers),
    release:(who:NativeCaller,leaseId:string)=>send(who,{action:'release',leaseId,stopped:true}),
    hold:async(who:NativeCaller,headers=STOPS as Record<string,string>)=>{
      const {leaseId,state}=await target.acquire(who);
      expect(state).toBe('active');
      await target.poll(who,leaseId,headers);
      return leaseId;
    },
    reserve:async(reservedSlots:number,priorityThreadIds:string[])=>{
      const {revision}=(await sessions.priorityReserve(ACCOUNT))!;
      expect(await sessions.updatePriorityReserve({accountId:ACCOUNT,expectedRevision:revision,reservedSlots,priorityThreadIds},'bb-client')).toMatchObject({state:'saved'});
    },
    settle:()=>new Promise(resolve=>setTimeout(resolve,10)),
    report:async(from=0,to=now+DAY)=>{await target.settle();return sessions.queueTraceReport(from,to);},
  };
  return target;
}
afterEach(()=>{vi.useRealTimers();});

describe('a session that goes without a place',()=>{
  it('leaves one record that says for each place why it could not be freed',async()=>{
    const target=await fixture(10);
    await target.reserve(1,['thread-priority']);
    await target.hold(chat('thread-dead'));
    target.pass(NATIVE_LEASE_MS-1_000);
    await target.hold(chat('thread-priority'));
    await target.hold(task);
    await target.hold(terminal);
    await target.hold(chat('thread-old-launcher'),{});
    const turns={running:{running:true},message:{held:true,since:START-HOUR},failed:{failed:true},silent:'silent'} as const;
    for(const [name,turn] of Object.entries(turns)){
      target.turns.set(`thread-${name}`,turn);
      await target.hold(chat(`thread-${name}`));
    }
    target.turns.set('thread-idle',{finished:true});
    await target.hold(chat('thread-idle'));
    target.pass(2_000);
    const waiting=await target.acquire(chat('thread-waiting'));
    expect(waiting.state).toBe('queued');
    target.pass(3_000);
    await target.release(chat('thread-waiting'),waiting.leaseId);
    const {records}=await target.report();
    expect(records).toEqual([{at:target.now(),leaseId:waiting.leaseId,accountId:ACCOUNT,hostId:'host-one',session:'chat',waitedMs:3_000,
      reason:'account-capacity',outcome:'withdrawn',used:10,limit:10,held:10,total:10,reserved:1,unconfirmed:1,
      // The priority chat and the one with an old launcher are idle too.
      idle:5,longestIdleMs:HOUR+NATIVE_LEASE_MS+4_000,asked:0,yielded:0,
      holders:{'stop-unconfirmed':1,priority:1,autopilot:1,'no-chat':1,launcher:1,running:1,'queued-message':1,'failed-turn':1,'no-answer':1,'can-be-asked':1}}]);
    expect(target.logged).toEqual([{...records[0],threadId:'thread-waiting'}]);
    expect(JSON.stringify(records)).not.toContain('thread-');
  });

  it('counts who was asked to make room, who did, and who got a place',async()=>{
    const target=await fixture(2);
    const one=await target.hold(chat('thread-1'));
    target.turns.set('thread-2',{running:true});
    await target.hold(chat('thread-2'));
    const first=await target.acquire(chat('thread-3')),second=await target.acquire(chat('thread-4'));
    await target.settle();
    expect((await target.poll(chat('thread-1'),one)).stopIfIdle).toBe(true);
    // Asked with every poll, counted once.
    expect((await target.poll(chat('thread-1'),one)).stopIfIdle).toBe(true);
    await target.release(chat('thread-1'),one);
    expect((await target.poll(chat('thread-3'),first.leaseId)).state).toBe('active');
    target.pass(5_000);
    await target.release(chat('thread-4'),second.leaseId);
    const {records,...counts}=await target.report();
    expect(counts).toEqual({countedSince:START,waited:2,started:1,left:1,freed:1,recordsOmitted:0});
    expect(records).toMatchObject([{asked:1,yielded:1,waitedMs:5_000,holders:{'can-be-asked':1,running:1}}]);
  });

  it('does not count a place as freed when the asked chat goes on, or when nobody asked it',async()=>{
    const target=await fixture(2);
    const one=await target.hold(chat('thread-1')),two=await target.hold(chat('thread-2'));
    target.turns.set('thread-2',{running:true});
    const waiting=await target.acquire(chat('thread-3'));
    await target.settle();
    expect((await target.poll(chat('thread-1'),one)).stopIfIdle).toBe(true);
    target.turns.set('thread-1',{running:true});
    expect((await target.poll(chat('thread-1'),one)).stopIfIdle).toBeUndefined();
    await target.release(chat('thread-1'),one);
    expect((await target.poll(chat('thread-3'),waiting.leaseId)).state).toBe('active');
    await target.release(chat('thread-2'),two);
    expect(await target.report()).toMatchObject({waited:1,started:1,left:0,freed:0,records:[]});
  });

  it('names a refusal, a session that asked no more, and the kind of the session',async()=>{
    const target=await fixture(1);
    await target.reserve(0,['thread-priority']);
    const holder=await target.hold(chat('thread-1'));
    const refused=await target.acquire(chat('thread-2')),lapsed=await target.acquire(task),priority=await target.acquire(chat('thread-priority'));
    target.quota({observedAt:START,rows:[{group:'Gemini Models',window:'fiveHour',remainingPercent:0,resetAt:START+HOUR},
      {group:'Gemini Models',window:'weekly',remainingPercent:50,resetAt:START+80*HOUR}]});
    expect(await target.poll(chat('thread-2'),refused.leaseId)).toMatchObject({status:409,error:'native-quota-exhausted'});
    await target.release(chat('thread-2'),refused.leaseId);
    await target.release(chat('thread-priority'),priority.leaseId);
    target.pass(NATIVE_LEASE_MS-1);
    await target.poll(chat('thread-1'),holder);
    target.pass(1);
    await target.poll(chat('thread-1'),holder);
    const {records}=await target.report();
    expect(records.map(({leaseId,session,outcome,code})=>({leaseId,session,outcome,code}))).toEqual([
      {leaseId:lapsed.leaseId,session:'autopilot',outcome:'lapsed',code:undefined},
      {leaseId:priority.leaseId,session:'priority',outcome:'withdrawn',code:undefined},
      {leaseId:refused.leaseId,session:'chat',outcome:'refused',code:'native-quota-exhausted'}]);
  });

  it('asks BB once for several that give up together',async()=>{
    const target=await fixture(1);
    await target.hold(chat('thread-1'));
    target.turns.set('thread-1',{running:true});
    const waiting=[];
    for(const id of ['thread-2','thread-3','thread-4'])waiting.push([id,(await target.acquire(chat(id))).leaseId] as const);
    await target.settle();
    const asked=vi.spyOn(target.sessions,'turnState');
    for(const [id,leaseId] of waiting)await target.release(chat(id),leaseId);
    expect((await target.report()).records).toHaveLength(3);
    expect(asked).toHaveBeenCalledTimes(1);
    target.pass(NATIVE_IDLE_SEARCH_MS);
    const late=await target.acquire(chat('thread-5'));
    await target.settle();
    asked.mockClear();
    await target.release(chat('thread-5'),late.leaseId);
    await target.settle();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('is of no concern to readings and to sessions that start at once',async()=>{
    const target=await fixture(1);
    await target.release(chat('thread-1'),await target.hold(chat('thread-1')));
    expect(await target.report()).toMatchObject({waited:0,started:0,left:0,freed:0,records:[]});
  });
});

describe('the stored record',()=>{
  it('survives an update, and a release without it runs on the same data',async()=>{
    const target=await fixture(1);
    await target.hold(chat('thread-1'));
    const before=Object.keys(target.kv.data.get(STATE) as object).sort();
    const waiting=await target.acquire(chat('thread-2'));
    await target.release(chat('thread-2'),waiting.leaseId);
    await target.restart();
    expect(await target.report()).toMatchObject({countedSince:START,waited:1,left:1,records:[{leaseId:waiting.leaseId}]});
    // All of it is in a key of its own; the state that older releases read strictly has no new field.
    expect(Object.keys(target.kv.data.get(STATE) as object).sort()).toEqual(before);
    expect(JSON.stringify(target.kv.data.get(STATE))).not.toContain('waitedMs');
  });

  it('also tells of a session that waited across a restart',async()=>{
    const target=await fixture(1);
    await target.hold(chat('thread-1'));
    const waiting=await target.acquire(chat('thread-2')),next=await target.acquire(chat('thread-3'));
    await target.sessions.close();
    await target.restart('crash');
    target.pass(1_000);
    await target.release(chat('thread-2'),waiting.leaseId);
    await target.poll(chat('thread-3'),next.leaseId);
    await target.release(chat('thread-3'),next.leaseId);
    // Counted once, before the restart.
    expect(await target.report()).toMatchObject({waited:2,left:2,records:[{leaseId:next.leaseId},{leaseId:waiting.leaseId,waitedMs:1_000,reason:'uncertain'}]});
  });

  it('keeps the record of a session whose silence is noticed only by the stop',async()=>{
    const target=await fixture(1);
    await target.hold(chat('thread-1'));
    const waiting=await target.acquire(chat('thread-2'));
    await target.settle();
    const answer=target.sessions.turnState;
    target.sessions.turnState=async(...input)=>{await target.settle();return answer(...input);};
    target.pass(NATIVE_LEASE_MS+1);
    await target.sessions.close();
    expect(target.kv.data.get(QUEUE_TRACE_KEY)).toMatchObject({records:[{leaseId:waiting.leaseId,outcome:'lapsed'}]});
  });

  it('does not matter to admission when it can be neither read nor written',async()=>{
    const kv=store();kv.broken.get=kv.broken.set=true;
    const target=await fixture(1,kv);
    const told=vi.fn(()=>{throw Error('log');});
    target.sessions.onQueueTraceUnstored=told;
    target.sessions.onQueueLeft=()=>{throw Error('log');};
    const one=await target.hold(chat('thread-1'));
    const waiting=await target.acquire(chat('thread-2')),next=await target.acquire(chat('thread-3'));
    expect(await target.release(chat('thread-2'),waiting.leaseId)).toMatchObject({status:200,released:true});
    await target.release(chat('thread-1'),one);
    expect(await target.poll(chat('thread-3'),next.leaseId)).toMatchObject({status:200,state:'active'});
    expect(await target.report()).toMatchObject({waited:2,started:1,left:1,records:[{leaseId:waiting.leaseId}]});
    await target.sessions.close();
    expect(told).toHaveBeenCalledTimes(1);
  });

  const record=(at:number,leaseId='lease'):NativeQueueRecord=>({at,leaseId,accountId:ACCOUNT,hostId:'host-one',session:'chat',waitedMs:1,reason:'account-capacity',
    outcome:'withdrawn',used:1,limit:1,held:1,total:1,reserved:0,unconfirmed:0,idle:0,longestIdleMs:null,asked:0,yielded:0,holders:{running:1}});
  const trace=async(kv=store(),start=START)=>{
    const clock={now:start},made=new NativeQueueTrace(kv,()=>clock.now);
    await made.open();
    return {kv,clock,made,leave:(leaseId:string)=>{made.waiting(leaseId,ACCOUNT,'account-capacity');made.left(leaseId,async()=>record(clock.now,leaseId));}};
  };

  it('keeps the newest hundred for two weeks',async()=>{
    const {kv,clock,made,leave}=await trace();
    for(let i=0;i<QUEUE_RECORDS+20;i++){clock.now+=1_000;leave(`lease-${i}`);}
    await made.close();
    const stored=kv.data.get(QUEUE_TRACE_KEY) as {records:{leaseId:string}[];hours:object[]};
    expect(stored.records).toHaveLength(QUEUE_RECORDS);
    expect(stored.records.at(-1)!.leaseId).toBe(`lease-${QUEUE_RECORDS+19}`);
    // The answer is shorter still and says how many it leaves out.
    const shown=made.report(0,clock.now+1);
    expect(shown).toMatchObject({left:QUEUE_RECORDS+20,recordsOmitted:QUEUE_RECORDS+20-shown.records.length});
    expect(shown.records).toHaveLength(50);
    expect(shown.records[0]!.leaseId).toBe(`lease-${QUEUE_RECORDS+19}`);
    const later=await trace(kv,clock.now+15*DAY);
    expect(later.made.report(0,later.clock.now+1)).toEqual({countedSince:later.clock.now-14*DAY,waited:0,started:0,left:0,freed:0,records:[],recordsOmitted:0});
    for(let hour=0;hour<20*24;hour++){later.clock.now+=HOUR;later.leave(`late-${hour}`);}
    await later.made.close();
    expect((kv.data.get(QUEUE_TRACE_KEY) as typeof stored).hours.length).toBeLessThanOrEqual(14*24+1);
  });

  it('orders by the time of the event, not by the end of the look',async()=>{
    const {kv,clock,made,leave}=await trace();
    let answer!:()=>void;
    const slow=new Promise<void>(resolve=>{answer=resolve;});
    made.left('slow',async()=>{await slow;return record(START,'slow');});
    for(let i=0;i<QUEUE_RECORDS;i++){clock.now+=1_000;leave(`lease-${i}`);}
    await new Promise(resolve=>setTimeout(resolve,5));
    answer();
    await made.close();
    expect(made.report(0,clock.now+1).records[0]!.leaseId).toBe(`lease-${QUEUE_RECORDS-1}`);
    const {records}=kv.data.get(QUEUE_TRACE_KEY) as {records:{leaseId:string}[]};
    expect(records).toHaveLength(QUEUE_RECORDS);
    expect(records[0]!.leaseId).toBe('lease-0');
  });

  it('answers for the hours that were asked for',async()=>{
    const {clock,made,leave}=await trace(),hour=Math.floor(START/HOUR)*HOUR;
    leave('first');clock.now+=HOUR;leave('second');
    await made.close();
    expect(made.report(hour,hour+HOUR)).toMatchObject({waited:1,left:1,records:[{leaseId:'first'}]});
    expect(made.report(hour+HOUR,hour+2*HOUR)).toMatchObject({waited:1,left:1,records:[{leaseId:'second'}]});
    expect(made.report(hour+2*HOUR,hour+3*HOUR)).toMatchObject({waited:0,records:[]});
  });

  it('takes what it can read from a damaged or newer record',async()=>{
    for(const damaged of ['text',7,[],{since:'x',hours:{},records:'x'}]){
      const kv=store();kv.data.set(QUEUE_TRACE_KEY,damaged);
      expect((await trace(kv)).made.report(0,START+HOUR)).toMatchObject({countedSince:START,waited:0,records:[]});
    }
    const kv=store();
    kv.data.set(QUEUE_TRACE_KEY,{since:START-HOUR,next:1,hours:[{at:START-HOUR,waited:2,started:1,left:1,freed:0,more:1},{at:'x'}],
      records:[{...record(START-1,'good'),more:'x',holders:{'new-kind':1}},{at:1},null]});
    expect((await trace(kv)).made.report(0,START+HOUR)).toEqual({countedSince:START-HOUR,waited:2,started:1,left:1,freed:0,recordsOmitted:0,
      records:[{...record(START-1,'good'),holders:{'new-kind':1}}]});
  });

  it('gathers what happens at once into one write, tells a failure once and writes it with the next change',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const {kv,made,leave}=await trace(),set=vi.spyOn(kv,'set'),told=vi.fn();
    made.onUnstored=told;
    kv.broken.set=true;
    leave('one');leave('two');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(set).toHaveBeenCalledTimes(1);
    leave('three');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(told).toHaveBeenCalledTimes(1);
    kv.broken.set=false;
    leave('four');
    await vi.advanceTimersByTimeAsync(1_000);
    expect((kv.data.get(QUEUE_TRACE_KEY) as {records:object[]}).records).toHaveLength(4);
    set.mockClear();
    leave('five');
    await made.close();
    expect(set).toHaveBeenCalledTimes(1);
    // A stopped version writes no more.
    made.waiting('six',ACCOUNT,'account-capacity');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(set).toHaveBeenCalledTimes(1);
  });
});
