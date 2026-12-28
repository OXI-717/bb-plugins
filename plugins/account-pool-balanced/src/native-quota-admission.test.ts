import {randomUUID} from 'node:crypto';
import {describe,expect,it,vi} from 'vitest';
import {nativeAccountsSchema,nativeThreadAccountSchema} from './native-accounts.js';
import {NativeSessions,NATIVE_IDLE_SEARCH_MS,nativeHttp,type NativeCaller,type NativeHttpRejection} from './native-sessions.js';
import type {NativeQuotaView} from './native-quota-wire.js';

// Synthetic identities and measurements only. No real host, account, thread or process is used.
const HOUR=3_600_000,START=Date.UTC(2026,0,7,12);
const STATE='native-agy-sessions-v1',CAPS='native-agy-caps-v1',LIST='native-agy-thread-accounts-v1',HOME='native-agy-thread-home:';
const BOOT='1858e38e-2aa0-4f82-a565-1e154b3adcf9';
const executor=(name:string,extra:object={})=>({id:`executor-${name}`,accountId:`account-${name}`,hostId:'host-one',
  callerIds:['host-one'],projectIds:['project-one'],enabled:true,autopilotAllowed:true,...extra});
const thread=(threadId:string,projectId='project-one'):NativeCaller=>({hostId:'host-one',projectId,threadId});
const quota=(now:number,short:number,week=10):NativeQuotaView=>({observedAt:now,rows:[
  {group:'Gemini Models',window:'fiveHour',remainingPercent:100-short,resetAt:START+2*HOUR},
  {group:'Gemini Models',window:'weekly',remainingPercent:100-week,resetAt:START+80*HOUR}]});
const flat={early:.6,late:.6};

function keyed(entries:[string,unknown][]=[]){
  const data=new Map<string,unknown>(entries);
  return {data,get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:async(key:string,value:unknown)=>{data.set(key,structuredClone(value));}};
}
type Reply={status:number;leaseId?:string;state?:string;ttlMs?:number;stopIfIdle?:true;error?:string;opensAt:string|null;wait?:{reason:string}};
async function fixture({names=['one'],kv=keyed(),capacity=1,extra={} as Record<string,object>,autoMoves=false}={}){
  let now=START;
  const readings=new Map<string,NativeQuotaView|undefined>(),busy=new Set<string>(),rejections:NativeHttpRejection[]=[];
  const network=vi.fn(async(_hostId:string)=>{});
  const models=new Map<string,string>();
  const turnState=vi.fn(async({threadId}:{threadId:string})=>({finished:!busy.has(threadId),since:Number(threadId.split('-').at(-1))||0}));
  const start=async()=>{
    // Guard has confirmed the machine as direct. Only a launcher that asks for the long term gets it.
    const next=new NativeSessions(kv,()=>now,async(hostId,_caller,budget)=>{await network(hostId);if(budget)budget.direct=true;});
    next.turnState=turnState;
    next.readModel=async threadId=>{const model=models.get(threadId);if(model==='fails')throw Error('BB does not answer');return model??null;};
    next.autoMoves=()=>autoMoves;
    await next.initialize();
    next.setQuotaSource(accountId=>readings.get(accountId));
    return next;
  };
  let sessions=await start();
  const update=async(name:string,change:object)=>sessions.updateAccount({accountId:`account-${name}`,
    expectedRevision:(await sessions.accounts()).selectionRevision,...change});
  for(const name of names){
    await sessions.configure(executor(name,extra[name]));
    readings.set(`account-${name}`,quota(now,10));
    if(capacity>1)await update(name,{maxConcurrentSessions:capacity});
  }
  await sessions.setManaged(true);
  const send=async(who:NativeCaller,input:object,headers:Record<string,string>={}):Promise<Reply>=>{
    const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',
      headers:{authorization:'Bearer fixture-credential',...headers},body:JSON.stringify(input)}),sessions,async()=>who,event=>{rejections.push(event);});
    return {status:response.status,opensAt:response.headers.get('x-bb-native-opens-at'),...await response.json() as object};
  };
  const target={
    kv,readings,models,busy,network,turnState,rejections,update,send,
    get sessions(){return sessions;},now:()=>now,at:(value:number)=>{now=value;},
    /** An update stops the old version first; a crash does not. */
    restart:async(how:'update'|'crash'='update')=>{if(how==='update')await sessions.close();sessions=await start();},
    use:(name:string,short:number,week?:number)=>{readings.set(`account-${name}`,quota(now,short,week));},
    role:(name:string,role:'primary'|'reserve',priority=0)=>update(name,{role,priority}),
    move:(threadId:string,name:string,seen:string)=>sessions.moveThread({hostId:'host-one',projectId:'project-one',threadId},`account-${name}`,`account-${seen}`),
    choices:(threadId:string)=>sessions.threadChoices({hostId:'host-one',projectId:'project-one',threadId}),
    cap:(name:string,cap:object|null=flat)=>update(name,{cap}),
    account:async(name:string)=>nativeAccountsSchema.parse(await sessions.accounts()).accounts.find(a=>a.accountId===`account-${name}`)!,
    choice:(threadId:string,projectId?:string)=>sessions.executorFor(thread(threadId,projectId)),
    acquire:(threadId:string,name='one',headers={})=>send(thread(threadId),{action:'acquire',executorId:`executor-${name}`,sessionId:randomUUID()},headers),
    /** What a launch does: BB asks for the account, then the launcher asks for the slot. */
    launch:async(threadId:string,headers={})=>{
      const executorId=await sessions.executorFor(thread(threadId));
      return {executorId,...await send(thread(threadId),{action:'acquire',executorId,sessionId:randomUUID()},headers)};
    },
    poll:(threadId:string,leaseId:string,headers:Record<string,string>={})=>send(thread(threadId),{action:'poll',leaseId},headers),
    release:(threadId:string,leaseId:string)=>send(thread(threadId),{action:'release',leaseId,stopped:true}),
    /** The process goes on without a slot until its next prompt. */
    rest:(threadId:string,leaseId:string)=>send(thread(threadId),{action:'release',leaseId,completed:true}),
    owner:async(threadId:string)=>(await sessions.threadAccount({hostId:'host-one',projectId:'project-one',threadId}))?.accountId,
    header:async(threadId:string)=>nativeThreadAccountSchema.nullable().parse((await sessions.threadAccount(
      {hostId:'host-one',projectId:'project-one',threadId}))?.view??null),
    reserve:async(reservedSlots:number,priorityThreadIds:string[],name='one')=>{
      const accountId=`account-${name}`,{revision}=(await sessions.priorityReserve(accountId))!;
      expect(await sessions.updatePriorityReserve({accountId,expectedRevision:revision,reservedSlots,priorityThreadIds},'bb-client')).toMatchObject({state:'saved'});
    },
  };
  return target;
}
const STOPS={'x-bb-native-stop-if-idle':'1'};
const LONG={...STOPS,'x-bb-native-max-lease-ms':'90000'};

describe('one account',()=>{
  it.each([[59,200,undefined],[60,409,'native-quota-reserved'],[75,409,'native-quota-reserved'],[100,409,'native-quota-exhausted']])(
    'answers a new session at %i %% of a 60 %% cap with %i',async(used,status,error)=>{
      const target=await fixture();
      await target.cap('one');
      target.use('one',used);
      const reply=await target.launch('thread-1');
      expect(reply).toMatchObject({executorId:'executor-one',status,...(error?{error}:{state:'active'})});
      expect(reply.opensAt).toBe(error?new Date(START+2*HOUR).toISOString():null);
      if(error)expect(target.rejections.at(-1)).toMatchObject({status:409,code:error,opensAt:START+2*HOUR});
    });

  it('has no cap by default and starts at 99 %',async()=>{
    const target=await fixture();
    target.use('one',99);
    expect(await target.launch('thread-1')).toMatchObject({status:200,state:'active'});
    expect(await target.account('one')).toMatchObject({cap:null});
  });

  it('never cuts a session that already runs',async()=>{
    const target=await fixture();
    const {leaseId}=await target.launch('thread-1');
    await target.cap('one');
    target.use('one',100);
    expect(await target.poll('thread-1',leaseId!)).toMatchObject({status:200,state:'active'});
  });

  it('tells a waiting session that the quota is over, and it keeps no place',async()=>{
    const target=await fixture();
    await target.cap('one');
    const first=await target.launch('thread-1'),waiting=await target.acquire('thread-2');
    expect(waiting).toMatchObject({state:'queued'});
    target.use('one',80);
    await target.release('thread-1',first.leaseId!);
    expect(await target.poll('thread-2',waiting.leaseId!)).toMatchObject({status:409,error:'native-quota-reserved'});
    expect(await target.release('thread-2',waiting.leaseId!)).toMatchObject({status:200});
    target.use('one',10);
    expect(await target.launch('thread-3')).toMatchObject({state:'active'});
  });

  it('lets the next prompt of a process that is still running pass the cap, also after a restart',async()=>{
    const target=await fixture();
    await target.cap('one');
    const own={'x-bb-native-task-process':`${BOOT}/4321`};
    let lease=await target.launch('thread-1',own);
    await target.rest('thread-1',lease.leaseId!);
    target.use('one',80);
    // Another process of the same chat is a new start.
    expect(await target.acquire('thread-1','one',{'x-bb-native-task-process':`${BOOT}/4322`})).toMatchObject({error:'native-quota-reserved'});
    lease={...lease,...await target.acquire('thread-1','one',own)};
    expect(lease).toMatchObject({status:200,state:'active'});
    await target.rest('thread-1',lease.leaseId!);
    await target.restart();
    expect(await target.acquire('thread-1','one',own)).toMatchObject({status:200,state:'active'});
  });

  it('starts with an unknown or an old measurement and says so',async()=>{
    const target=await fixture({capacity:3});
    target.readings.delete('account-one');
    expect((await target.account('one')).admission).toEqual({state:'quota-unknown',opensAt:null,closedBy:null});
    const {leaseId}=await target.launch('thread-1');
    await target.release('thread-1',leaseId!);
    target.use('one',100);
    target.at(START+10*60_000);
    expect(await target.account('one')).toMatchObject({admission:{state:'quota-unknown'},quotaWindows:{fiveHour:{utilization:1,stale:true}}});
  });
});

describe('choice between accounts',()=>{
  it('takes the next of two and of three accounts when the one before is closed',async()=>{
    for(const names of [['one','two'],['one','two','three']]){
      const target=await fixture({names});
      for(const name of names)await target.cap(name);
      expect(await target.choice('thread-1')).toBe('executor-one');
      target.use('one',80);
      expect(await target.choice('thread-2')).toBe('executor-two');
      target.use('two',100);
      if(names.length===3)expect(await target.choice('thread-3')).toBe('executor-three');
    }
  });

  it('names the account that opens first when all are closed, with the reason and the time',async()=>{
    const target=await fixture({names:['one','two']});
    await target.cap('one');await target.cap('two');
    // The first one waits for its week, the second one only for its short window.
    target.use('one',10,80);target.use('two',80,10);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',status:409,error:'native-quota-reserved',
      opensAt:new Date(START+2*HOUR).toISOString()});
    expect(await target.header('thread-1')).toMatchObject({phase:'ended',
      refused:{reason:'reserve-only',opensAt:START+2*HOUR,at:START}});
    expect(await target.owner('thread-1')).toBe('account-two');
    // Below the cap again: the note is gone with its reason.
    target.use('two',10);
    expect((await target.header('thread-1'))?.refused).toBeUndefined();
    expect(await target.launch('thread-1')).toMatchObject({state:'active'});
  });

  it('never goes to an account without access to the project, however free it is',async()=>{
    const target=await fixture({names:['one','two'],extra:{two:{projectIds:['project-two']}}});
    await target.cap('one');
    target.use('one',80);target.use('two',0);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',error:'native-quota-reserved'});
    expect(await target.acquire('thread-2','two')).toMatchObject({status:403});
    expect(await target.choice('thread-3','project-two')).toBe('executor-two');
    expect(await target.choice('thread-3','project-three')).toBeNull();
  });

  it('prefers fresh quota to an old or a missing one, and an unknown one to a closed one',async()=>{
    const target=await fixture({names:['one','two'],capacity:4});
    await target.cap('two');
    target.readings.delete('account-one');
    expect(await target.choice('thread-1')).toBe('executor-two');
    target.readings.set('account-one',quota(START-10*60_000,0));
    expect(await target.choice('thread-2')).toBe('executor-two');
    target.use('two',80);
    expect(await target.choice('thread-3')).toBe('executor-one');
  });

  it('prefers a free slot to a queue',async()=>{
    const target=await fixture({names:['one','two']});
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',state:'active'});
    expect((await target.account('one')).admission).toEqual({state:'slots-full',opensAt:null,closedBy:null,
      groups:[{group:'gemini',state:'open',opensAt:null},{group:'claude',state:'open',opensAt:null}]});
    expect(await target.launch('thread-2')).toMatchObject({executorId:'executor-two',state:'active'});
  });

  it('gives the last slot to one of several simultaneous starts, and the others another account',async()=>{
    const target=await fixture({names:['one','two','three']});
    const starts=await Promise.all(['thread-1','thread-2','thread-3'].map(id=>target.launch(id)));
    expect(starts.map(s=>s.executorId).sort()).toEqual(['executor-one','executor-three','executor-two']);
    expect(starts.map(s=>s.state)).toEqual(['active','active','active']);
  });

  it('queues all but one when the last slot is on the only account',async()=>{
    const target=await fixture();
    const starts=await Promise.all(['thread-1','thread-2','thread-3'].map(id=>target.launch(id)));
    expect(starts.map(s=>s.state).sort()).toEqual(['active','queued','queued']);
  });

  it('holds a chosen place for a launch that never came only for a short time',async()=>{
    const target=await fixture({names:['one','two']});
    expect(await target.choice('thread-1')).toBe('executor-one');
    expect(await target.choice('thread-1')).toBe('executor-one');
    expect(await target.choice('thread-2')).toBe('executor-two');
    target.at(START+45_000);
    expect(await target.choice('thread-3')).toBe('executor-one');
  });
});

describe('a personal reserve',()=>{
  const roles=async(capacity=1)=>{
    const target=await fixture({names:['reserve','main'],capacity});
    await target.role('main','primary');await target.role('reserve','reserve');
    return target;
  };

  it('stays untouched while it is closed to ordinary chats: they are refused with the time of the main account',async()=>{
    const target=await roles();
    await target.cap('reserve',{early:0,late:0});
    target.use('reserve',0,0);
    for(const used of [100,80]){
      await target.cap('main');
      target.use('main',used);
      const error=used===100?'native-quota-exhausted':'native-quota-reserved';
      expect(await target.launch(`thread-${used}`)).toMatchObject({executorId:'executor-main',status:409,error,opensAt:new Date(START+2*HOUR).toISOString()});
      expect(await target.header(`thread-${used}`)).toMatchObject({refused:{opensAt:START+2*HOUR}});
    }
    // Nor with a direct request, with unknown quota, or because the main account is full.
    expect(await target.acquire('thread-3','reserve')).toMatchObject({error:'native-quota-reserved',opensAt:null});
    target.readings.clear();
    expect(await target.acquire('thread-3','reserve')).toMatchObject({error:'native-quota-reserved'});
    expect(await target.launch('thread-4')).toMatchObject({executorId:'executor-main',state:'active'});
    expect(await target.launch('thread-5')).toMatchObject({executorId:'executor-main',state:'queued'});
    expect(await target.account('reserve')).toMatchObject({role:'reserve',active:0,admission:{state:'reserve-only',opensAt:null}});
  });

  it('serves its priority threads although it is closed to the others',async()=>{
    const target=await roles(4);
    await target.cap('reserve',{early:0,late:0});
    await target.reserve(1,['thread-priority-1'],'reserve');
    target.use('main',100);
    expect(await target.launch('thread-priority-1')).toMatchObject({executorId:'executor-reserve',state:'active'});
  });

  it('is used within its cap only when the main account cannot work',async()=>{
    const target=await roles(4);
    await target.cap('reserve');
    // Much more left on the reserve, or no fresh quota of the main one: the role still decides.
    target.use('main',95);target.use('reserve',0,0);
    expect(await target.choice('thread-1')).toBe('executor-main');
    target.readings.delete('account-main');
    expect(await target.choice('thread-2')).toBe('executor-main');
    target.use('main',100);
    expect(await target.choice('thread-3')).toBe('executor-reserve');
    target.use('reserve',60);
    expect(await target.launch('thread-4')).toMatchObject({status:409});
  });

  it('goes first while the quota of the main account cannot be read and it was nearly spent when last seen',async()=>{
    const old=(week:number,resetAt=START+80*HOUR):NativeQuotaView=>({observedAt:START-HOUR,rows:[
      {group:'Gemini Models',window:'fiveHour',remainingPercent:95,resetAt:START+HOUR},
      {group:'Gemini Models',window:'weekly',remainingPercent:100-week,resetAt}]});
    const last=async(reading:NativeQuotaView,prepare=async(_target:Awaited<ReturnType<typeof roles>>)=>{})=>{
      const target=await roles(2);
      await target.role('main','primary',0);await target.role('reserve','reserve',10);
      await prepare(target);
      target.readings.set('account-main',reading);
      return (await target.launch('thread-new')).executorId;
    };
    expect(await last(old(90))).toBe('executor-reserve');
    expect(await last(old(97))).toBe('executor-reserve');
    // A short failure to read the quota does not send chats to the reserve.
    expect(await last(old(89))).toBe('executor-main');
    // The weekly window has been reset since.
    expect(await last(old(97,START-1))).toBe('executor-main');
    // Nothing else to go to: closed for good, switched off, without fresh quota, without a free slot.
    expect(await last(old(97),async t=>{await t.cap('reserve',{early:0,late:0});})).toBe('executor-main');
    expect(await last(old(97),async t=>{await t.sessions.configure(executor('reserve',{enabled:false}));})).toBe('executor-main');
    expect(await last(old(97),async t=>{t.readings.delete('account-reserve');})).toBe('executor-main');
    expect(await last(old(97),async t=>{for(const id of ['thread-1','thread-2'])await t.acquire(id,'reserve');})).toBe('executor-main');
    const single=await fixture();
    single.readings.set('account-one',old(97));
    expect(await single.launch('thread-new')).toMatchObject({executorId:'executor-one',state:'active'});
  });

  it('is never chosen while it is switched off',async()=>{
    const target=await roles();
    await target.sessions.configure(executor('reserve',{enabled:false}));
    target.use('main',100);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-main',error:'native-quota-exhausted'});
  });

  it('with unknown quota does not replace a main account that only has no free slot',async()=>{
    const target=await roles();
    await target.launch('thread-1');
    target.readings.delete('account-reserve');
    expect(await target.launch('thread-2')).toMatchObject({executorId:'executor-main',state:'queued'});
    target.use('reserve',10);
    expect(await target.launch('thread-3')).toMatchObject({executorId:'executor-reserve',state:'active'});
  });
});

describe('a chat moved by the owner',()=>{
  const begun=async()=>{
    const target=await fixture({names:['one','two']});
    const {leaseId}=await target.launch('thread-1');
    await target.poll('thread-1',leaseId!,STOPS);
    return {...target,target,leaseId:leaseId!};
  };

  it('goes on with the chosen account from its next message, says so, and stays there',async()=>{
    const {target,leaseId}=await begun();
    expect(await target.choices('thread-1')).toMatchObject({currentAccountId:'account-one',accounts:[{accountId:'account-one'},{accountId:'account-two',role:'primary',admission:{state:'open'}}]});
    await target.move('thread-1','two','one');
    // The answer in progress is finished where it is.
    expect(await target.poll('thread-1',leaseId)).toMatchObject({state:'active'});
    expect(await target.header('thread-1')).toMatchObject({phase:'active',historyLost:{reason:'moved',at:START,pending:true}});
    expect(await target.choices('thread-1')).toMatchObject({currentAccountId:'account-two'});
    await target.restart();
    expect(await target.choice('thread-1')).toBe('executor-two');
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
    await target.restart();
    expect(await target.header('thread-1')).toMatchObject({historyLost:{reason:'moved',at:START,pending:false}});
    expect(await target.choice('thread-1')).toBe('executor-two');
  });

  it('starts nothing more on the account it left, waiting sessions included',async()=>{
    const target=await fixture({names:['one','two']});
    const first=await target.launch('thread-1');
    await target.release('thread-1',first.leaseId!);
    const other=await target.acquire('thread-2'),waiting=await target.launch('thread-1');
    expect([other.state,waiting.state]).toEqual(['active','queued']);
    await target.move('thread-1','two','one');
    expect(await target.poll('thread-1',waiting.leaseId!)).toMatchObject({status:409,error:'native-chat-account-moved'});
    expect(await target.acquire('thread-1')).toMatchObject({status:409,error:'native-chat-account-moved'});
    await target.release('thread-1',waiting.leaseId!);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
  });

  it.each([['before anything has started there',false],['also after the chat has started there',true]])(
    'refuses a waiting session of the account it left, asked again or polled, %s',async(_,started)=>{
      const target=await fixture({names:['one','two']});
      const first=await target.launch('thread-1');
      await target.release('thread-1',first.leaseId!);
      const other=await target.acquire('thread-2'),request={action:'acquire',executorId:'executor-one',sessionId:randomUUID()};
      const waiting=await target.send(thread('thread-1'),request);
      expect(waiting.state).toBe('queued');
      await target.move('thread-1','two','one');
      if(started){
        const next=await target.launch('thread-1');
        expect(next).toMatchObject({executorId:'executor-two',state:'active'});
        await target.release('thread-1',next.leaseId!);
      }
      await target.release('thread-2',other.leaseId!);
      // The slot is free now, so nothing but the move keeps the session out.
      for(const reply of [await target.send(thread('thread-1'),request),await target.poll('thread-1',waiting.leaseId!),await target.acquire('thread-1')])
        expect(reply).toMatchObject({status:409,error:'native-chat-account-moved'});
      expect(await target.choice('thread-1')).toBe('executor-two');
    });

  it('finishes the answer that was running at the move, and that answer does not take the chat back',async()=>{
    const target=await fixture({names:['one','two']});
    const request={action:'acquire',executorId:'executor-one',sessionId:randomUUID()};
    const running=await target.send(thread('thread-1'),request);
    await target.poll('thread-1',running.leaseId!,STOPS);
    await target.move('thread-1','two','one');
    const next=await target.launch('thread-1');
    expect(next).toMatchObject({executorId:'executor-two',state:'active'});
    await target.release('thread-1',next.leaseId!);
    expect(await target.send(thread('thread-1'),request)).toMatchObject({state:'active',leaseId:running.leaseId});
    expect(await target.poll('thread-1',running.leaseId!)).toMatchObject({state:'active'});
    expect(await target.choice('thread-1')).toBe('executor-two');
  });

  it('does not start on the account it left when the move comes during the network check',async()=>{
    let pass=()=>{},waiting=false;
    const sessions=new NativeSessions(keyed(),()=>START,async()=>{if(waiting)await new Promise<void>(resolve=>{pass=resolve;});});
    await sessions.initialize();
    for(const name of ['one','two'])await sessions.configure(executor(name));
    await sessions.setManaged(true);
    const who=thread('thread-1'),scope={hostId:'host-one',projectId:'project-one',threadId:'thread-1'};
    const start=()=>sessions.request(who,{action:'acquire',executorId:'executor-one',sessionId:randomUUID()});
    const first=await start();
    await sessions.request(who,{action:'release',leaseId:first.leaseId,stopped:true});
    // A new session, and one that already waits for its slot.
    const other=await sessions.request(thread('thread-2'),{action:'acquire',executorId:'executor-one',sessionId:randomUUID()});
    const queued=await start();
    expect(queued.state).toBe('queued');
    await sessions.request(thread('thread-2'),{action:'release',leaseId:other.leaseId,stopped:true});
    for(const request of [()=>sessions.request(who,{action:'poll',leaseId:queued.leaseId}),start]){
      waiting=true;
      const pending=request().then(()=>'started',error=>(error as Error).message);
      await new Promise(resolve=>setTimeout(resolve,20));
      await sessions.moveThread(scope,'account-two','account-one');
      waiting=false;pass();
      expect(await pending).toBe('native-chat-account-moved');
      await sessions.moveThread(scope,'account-one','account-two');
    }
  });

  it('keeps its history when the owner moves it back before the next message',async()=>{
    const {target,leaseId}=await begun();
    await target.release('thread-1',leaseId);
    await target.move('thread-1','two','one');
    await target.move('thread-1','one','two');
    expect((await target.header('thread-1'))?.historyLost).toBeUndefined();
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',state:'active'});
    expect((await target.header('thread-1'))?.historyLost).toBeUndefined();
  });

  it('is refused for a stale view, a closed account and a chat without an account',async()=>{
    const {target}=await begun();
    await expect(target.move('thread-1','one','two')).rejects.toThrow('native-chat-account-changed');
    await expect(target.move('thread-9','two','one')).rejects.toThrow('native-chat-without-account');
    await target.sessions.configure(executor('two',{enabled:false}));
    await expect(target.move('thread-1','two','one')).rejects.toThrow('native-executor-denied');
    expect((await target.choices('thread-1')).accounts).toHaveLength(1);
    expect(await target.choice('thread-1')).toBe('executor-one');
  });

  it('is not reported as moved when that cannot be stored',async()=>{
    const {target}=await begun();
    const set=target.kv.set;
    target.kv.set=async()=>{throw Error('disk full');};
    await expect(target.move('thread-1','two','one')).rejects.toThrow('native-storage-unavailable');
    target.kv.set=set;
    expect(await target.choices('thread-1')).toMatchObject({currentAccountId:'account-one'});
  });
});

describe('a chat whose account was removed',()=>{
  it('goes on with another account, and the header keeps saying why the agent forgot it',async()=>{
    const target=await fixture({names:['one','two']});
    const {leaseId}=await target.launch('thread-1');
    await target.release('thread-1',leaseId!);
    await target.sessions.configure(executor('one',{enabled:false}));
    await target.sessions.removeAccount('account-one');
    expect(await target.header('thread-1')).toMatchObject({phase:'ended',account:null,historyLost:{reason:'account-removed',pending:true}});
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
    await target.restart();
    expect(await target.header('thread-1')).toMatchObject({pinned:true,historyLost:{reason:'account-removed',pending:false}});
  });

  it('gets an account of its machine by itself, also with several equal ones and when the removal was in 0.4.160',async()=>{
    // That release removed the account from its list of threads and left no trace of it.
    const target=await fixture({names:['one','two']});
    expect(target.kv.data.has(HOME+'thread-old')).toBe(false);
    expect(await target.launch('thread-old')).toMatchObject({executorId:'executor-one',state:'active'});
    expect((await target.header('thread-old'))?.historyLost).toBeUndefined();
    // Without a permitted account there is nothing to start with, and nothing is guessed.
    expect(await target.choice('thread-new','project-three')).toBeNull();
  });
});

describe('a chat that has begun',()=>{
  it('stays with the account of its history and is refused there, also after a restart',async()=>{
    const target=await fixture({names:['one','two']});
    await target.cap('one');
    const first=await target.launch('thread-1');
    await target.release('thread-1',first.leaseId!);
    target.use('one',80);
    for(let round=0;round<2;round++){
      expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',error:'native-quota-reserved'});
      expect(await target.header('thread-1')).toMatchObject({pinned:true,refused:{reason:'reserve-only',opensAt:START+2*HOUR}});
      await target.restart();
    }
    expect(await target.launch('thread-2')).toMatchObject({executorId:'executor-two',state:'active'});
  });

  it('says that its account is switched off instead of losing the history elsewhere',async()=>{
    const target=await fixture({names:['one','two']});
    const first=await target.launch('thread-1');
    await target.release('thread-1',first.leaseId!);
    await target.sessions.configure(executor('one',{enabled:false}));
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',status:403,error:'native-chat-account-unavailable',opensAt:null});
    expect(await target.header('thread-1')).toMatchObject({refused:{reason:'account-unavailable',opensAt:null}});
    await target.sessions.configure(executor('one'));
    expect((await target.header('thread-1'))?.refused).toBeUndefined();
    expect(await target.launch('thread-1')).toMatchObject({state:'active'});
  });
});

describe('the process that a moved chat leaves behind',()=>{
  const begun=async(headers:Record<string,string>|null=STOPS,threadId='thread-1')=>{
    const target=await fixture({names:['one','two']});
    const asked:unknown[]=[];
    target.sessions.onIdleStopAsked=entry=>{asked.push(entry);};
    const leaseId=(await target.launch(threadId)).leaseId!;
    if(headers)await target.poll(threadId,leaseId,headers);
    return {target,asked,leaseId,poll:(own=STOPS as Record<string,string>)=>target.poll(threadId,leaseId,own)};
  };
  const other=async(target:Awaited<ReturnType<typeof fixture>>)=>(await target.choices('thread-1')).accounts.find(a=>a.accountId==='account-two')!;

  it('is asked to stop when it is idle, although nobody waits for its slot',async()=>{
    const {target,asked,leaseId,poll}=await begun();
    expect((await poll()).stopIfIdle).toBeUndefined();
    await target.move('thread-1','two','one');
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
    // Only the launcher's own report ends it, and until then it is asked again.
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
    expect(asked).toEqual([{accountId:'account-one',threadId:'thread-1',reason:'moved'}]);
    await target.release('thread-1',leaseId);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
    expect(await target.header('thread-1')).toMatchObject({historyLost:{reason:'moved',pending:false}});
  });

  it('finishes its answer first',async()=>{
    const {target,poll}=await begun();
    target.busy.add('thread-1');
    await target.move('thread-1','two','one');
    for(let i=0;i<3;i++){const reply=await poll();expect(reply.state).toBe('active');expect(reply.stopIfIdle).toBeUndefined();}
    target.busy.delete('thread-1');
    expect((await poll()).stopIfIdle).toBe(true);
  });

  it('answers a message that arrives together with the move, and stops after it',async()=>{
    const {target,leaseId,poll}=await begun();
    await target.move('thread-1','two','one');
    expect((await poll()).stopIfIdle).toBe(true);
    // The message was at the launcher first, so it ignored the request and goes on.
    target.busy.add('thread-1');
    const reply=await poll();
    expect(reply).toMatchObject({status:200,state:'active'});
    expect(reply.stopIfIdle).toBeUndefined();
    expect(await target.choice('thread-1')).toBe('executor-two');
    target.busy.delete('thread-1');
    expect((await poll()).stopIfIdle).toBe(true);
    await target.release('thread-1',leaseId);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
  });

  it('is asked nothing while BB does not answer',async()=>{
    const {target,poll}=await begun();
    await target.move('thread-1','two','one');
    target.turnState.mockRejectedValueOnce(Error('offline'));
    expect((await poll()).stopIfIdle).toBeUndefined();
    expect((await poll()).stopIfIdle).toBe(true);
  });

  it('is asked after a failed turn and in a priority thread too',async()=>{
    const {target,poll}=await begun();
    target.turnState.mockResolvedValue({finished:false,failed:true,since:0} as never);
    // Without a move a failed turn proves nothing.
    expect((await poll()).stopIfIdle).toBeUndefined();
    await target.move('thread-1','two','one');
    expect((await poll()).stopIfIdle).toBe(true);
    const priority=await fixture({names:['one','two'],capacity:4});
    await priority.reserve(1,['thread-1']);
    const lease=(await priority.launch('thread-1')).leaseId!;
    await priority.poll('thread-1',lease,STOPS);
    await priority.move('thread-1','two','one');
    expect((await priority.poll('thread-1',lease,STOPS)).stopIfIdle).toBe(true);
  });

  it('keeps the chat where it is when its launcher cannot stop, until that process has ended',async()=>{
    const {target,leaseId,poll}=await begun({});
    expect(await other(target)).toMatchObject({blocked:'launcher'});
    await expect(target.move('thread-1','two','one')).rejects.toThrow('native-chat-launcher-outdated');
    expect(await target.choice('thread-1')).toBe('executor-one');
    expect((await poll({})).stopIfIdle).toBeUndefined();
    expect((await target.header('thread-1'))?.historyLost).toBeUndefined();
    // The launcher has been updated meanwhile, or the process is gone.
    await poll();
    expect((await other(target)).blocked).toBeUndefined();
    await poll({});
    await target.release('thread-1',leaseId);
    expect((await other(target)).blocked).toBeUndefined();
    await target.move('thread-1','two','one');
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
  });

  it('is not judged before its launcher has been heard, also after a restart',async()=>{
    const {target,poll}=await begun(null);
    for(let round=0;round<2;round++){
      expect(await other(target)).toMatchObject({blocked:'unconfirmed'});
      await expect(target.move('thread-1','two','one')).rejects.toThrow('native-chat-process-unconfirmed');
      await poll();
      expect((await other(target)).blocked).toBeUndefined();
      await target.restart();
    }
  });

  it('is still asked after a restart of Pooler',async()=>{
    const {target,poll}=await begun();
    await target.move('thread-1','two','one');
    await target.restart();
    // The first poll only makes the session active again.
    expect(await poll()).toMatchObject({state:'active'});
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
  });

  it('holds the chat too when it keeps no slot between prompts, until its host reports the end',async()=>{
    const {target,leaseId}=await begun(null,'thread-2');
    await target.release('thread-2',leaseId);
    const lease=await target.acquire('thread-1','one',{'x-bb-native-task-process':`${BOOT}/4321`});
    await target.rest('thread-1',lease.leaseId!);
    // Nobody can ask this process anything: it does not poll.
    expect(await other(target)).toMatchObject({blocked:'launcher'});
    await expect(target.move('thread-1','two','one')).rejects.toThrow('native-chat-launcher-outdated');
    const stopped=vi.fn(async()=>{throw Error('offline');});
    target.sessions.processStopped=stopped;
    expect(await other(target)).toMatchObject({blocked:'launcher'});
    // As on a Mac: BB unloads the idle chat, its host reports the end, and then the owner's move is made.
    let ended=false;
    target.sessions.processStopped=async()=>ended;
    const unload=vi.fn(async(_threadId:string)=>{setTimeout(()=>{ended=true;},100);return true;});
    target.sessions.unload=unload;
    // Not for an order that is refused anyway.
    await expect(target.move('thread-1','two','two')).rejects.toThrow('native-chat-account-changed');
    await expect(target.move('thread-1','unknown','one')).rejects.toThrow('native-executor-denied');
    expect(unload).not.toHaveBeenCalled();
    expect(stopped).toHaveBeenCalledWith('host-one',expect.objectContaining({groupId:4321}));
    await target.move('thread-1','two','one');
    expect(unload.mock.calls).toEqual([['thread-1']]);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
  });

  it('goes on with the whole history when the owner moves the chat back in time',async()=>{
    const {target,poll}=await begun();
    await target.move('thread-1','two','one');
    expect((await poll()).stopIfIdle).toBe(true);
    const [one,two]=(await target.choices('thread-1')).accounts;
    expect(one).toMatchObject({accountId:'account-one',keepsHistory:true});
    expect(two!.keepsHistory).toBeUndefined();
    expect(one!.blocked).toBeUndefined();
    // Going back needs nothing from the launcher.
    await poll({});
    await target.move('thread-1','one','two');
    const reply=await poll();
    expect(reply.state).toBe('active');
    expect(reply.stopIfIdle).toBeUndefined();
    expect(await target.header('thread-1')).toMatchObject({phase:'active',pinned:true});
    expect((await target.header('thread-1'))?.historyLost).toBeUndefined();
    await target.restart();
    expect((await poll()).stopIfIdle).toBeUndefined();
  });
});

describe('a chat whose account has been closed to it',()=>{
  const open=async(headers:Record<string,string>=STOPS)=>{
    const target=await fixture({names:['one','two']});
    const asked:unknown[]=[];
    target.sessions.onIdleStopAsked=entry=>{asked.push(entry);};
    const leaseId=(await target.launch('thread-1')).leaseId!;
    const poll=(own=headers)=>target.poll('thread-1',leaseId,own);
    await poll();
    return {target,asked,leaseId,poll,enable:(enabled:boolean)=>target.sessions.setEnabled('account-one',enabled),
      left:async()=>(await target.account('one')).summary!.closedChats};
  };
  const projects=(projectId:string)=>({onlySelected:true,rules:[{projectId,role:'inherit' as const}]});

  it.each<[string,(target:Awaited<ReturnType<typeof fixture>>,served:boolean)=>Promise<unknown>]>([
    ['switched off',(target,served)=>target.sessions.setEnabled('account-one',served)],
    ['without its project',(target,served)=>target.sessions.setAccountProjects('account-one',projects(served?'project-one':'project-two'))],
  ])('finishes its answer, stops when idle and is refused until the account serves it again: %s',async(_,serve)=>{
    const {target,asked,leaseId,poll,left}=await open();
    target.busy.add('thread-1');
    await serve(target,false);
    for(let i=0;i<3;i++){
      const reply=await poll();
      expect(reply).toMatchObject({status:200,state:'active'});
      expect(reply.stopIfIdle).toBeUndefined();
    }
    expect(await left()).toEqual({open:1,lasting:0});
    target.busy.delete('thread-1');
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
    expect(asked).toEqual([{accountId:'account-one',threadId:'thread-1',reason:'closed'}]);
    await target.release('thread-1',leaseId);
    expect(await left()).toBeUndefined();
    // Its history is here, so it is not given to the other account.
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',status:403,error:'native-chat-account-unavailable'});
    expect(await target.header('thread-1')).toMatchObject({refused:{reason:'account-unavailable'}});
    expect(await target.launch('thread-2')).toMatchObject({executorId:'executor-two',state:'active'});
    await serve(target,true);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',state:'active'});
    expect((await target.header('thread-1'))?.historyLost).toBeUndefined();
  });

  it('is an automated run after automation was switched off, and no ordinary chat',async()=>{
    const target=await fixture({capacity:2});
    await target.sessions.setAutopilotAllowed('account-one',true,(await target.account('one')).summary!.autopilotAllowed);
    const run:NativeCaller={...thread('thread-run'),purpose:'autopilot'};
    const {leaseId}=await target.send(run,{action:'acquire',executorId:'executor-one',sessionId:randomUUID()});
    const chat=(await target.launch('thread-1')).leaseId!;
    const poll=()=>target.send(run,{action:'poll',leaseId},STOPS);
    expect((await poll()).stopIfIdle).toBeUndefined();
    await target.sessions.setAutopilotAllowed('account-one',false,true);
    target.busy.add('thread-run');
    expect((await poll()).stopIfIdle).toBeUndefined();
    target.busy.delete('thread-run');
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
    expect((await target.poll('thread-1',chat,STOPS)).stopIfIdle).toBeUndefined();
  });

  it('goes on when the account serves it again before it has stopped',async()=>{
    const {target,asked,poll,enable,left}=await open();
    await enable(false);
    expect((await poll()).stopIfIdle).toBe(true);
    await enable(true);
    for(let i=0;i<2;i++){
      const reply=await poll();
      expect(reply).toMatchObject({status:200,state:'active'});
      expect(reply.stopIfIdle).toBeUndefined();
    }
    expect(await left()).toBeUndefined();
    await enable(false);
    expect((await poll()).stopIfIdle).toBe(true);
    expect(asked).toHaveLength(2);
    await enable(true);
    expect(await target.choice('thread-1')).toBe('executor-one');
  });

  it('goes on with a launcher that cannot stop, and the account says so',async()=>{
    const {target,leaseId,poll,enable,left}=await open({});
    expect(await left()).toBeUndefined();
    await enable(false);
    const reply=await poll();
    expect(reply).toMatchObject({status:200,state:'active'});
    expect(reply.stopIfIdle).toBeUndefined();
    expect(await left()).toEqual({open:1,lasting:1});
    // An updated launcher can be asked.
    expect((await poll(STOPS)).stopIfIdle).toBe(true);
    expect(await left()).toEqual({open:1,lasting:0});
    await target.release('thread-1',leaseId);
    expect(await left()).toBeUndefined();
  });

  it('lets nobody wait for its slot',async()=>{
    const {target,leaseId,enable,poll,left}=await open();
    const waiting=await target.acquire('thread-2');
    expect(waiting).toMatchObject({state:'queued'});
    await enable(false);
    expect(await target.poll('thread-2',waiting.leaseId!)).toMatchObject({status:403});
    expect(await left()).toEqual({open:1,lasting:0});
    expect((await poll()).stopIfIdle).toBe(true);
    await target.release('thread-1',leaseId);
    expect(await target.poll('thread-2',waiting.leaseId!)).toMatchObject({status:403});
  });

  it('is asked after a failed turn, but not while BB does not answer, and still after a restart of Pooler',async()=>{
    const {target,poll,enable}=await open();
    await enable(false);
    target.turnState.mockRejectedValueOnce(Error('offline'));
    expect((await poll()).stopIfIdle).toBeUndefined();
    target.turnState.mockResolvedValueOnce({finished:false,failed:true,since:0} as never);
    expect((await poll()).stopIfIdle).toBe(true);
    await target.restart();
    // The first poll only makes the session active again.
    expect((await poll()).stopIfIdle).toBeUndefined();
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
  });
});

describe('a moved chat whose process was promised ninety seconds',()=>{
  const moved=async()=>{
    const target=await fixture({names:['one','two']});
    const leaseId=(await target.launch('thread-1')).leaseId!;
    const poll=()=>target.poll('thread-1',leaseId,LONG),pass=(ms:number)=>target.at(target.now()+ms);
    expect(await poll()).toMatchObject({state:'active',ttlMs:90_000});
    await target.move('thread-1','two','one');
    return {target,leaseId,poll,pass};
  };
  const lost=async(target:Awaited<ReturnType<typeof fixture>>)=>(await target.header('thread-1'))?.historyLost;

  it('stops at its next heartbeat, and nobody waits for the rest of the term',async()=>{
    const {target,leaseId,poll,pass}=await moved();
    pass(5_000);
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
    await target.release('thread-1',leaseId);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
    expect(await target.acquire('thread-2')).toMatchObject({state:'active'});
    expect(await lost(target)).toMatchObject({reason:'moved',pending:false});
  });

  it('is asked to stop after a silence that only the long term outlasts, once its answer is finished',async()=>{
    const {target,poll,pass}=await moved();
    target.busy.add('thread-1');
    pass(80_000);
    const reply=await poll();
    expect(reply).toMatchObject({state:'active',ttlMs:90_000});
    expect(reply.stopIfIdle).toBeUndefined();
    target.busy.delete('thread-1');
    pass(80_000);
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
  });

  it.each(['still runs','has stopped'])('loses nothing when the owner moves it back before the next message, and its process %s',async how=>{
    const {target,leaseId,poll,pass}=await moved();
    expect(await poll()).toMatchObject({stopIfIdle:true});
    if(how==='has stopped')await target.release('thread-1',leaseId);
    await target.move('thread-1','one','two');
    expect(await lost(target)).toBeUndefined();
    if(how==='has stopped'){
      expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-one',state:'active'});
      expect(await lost(target)).toBeUndefined();
      return;
    }
    // Neither the earlier request nor a crash brings the stop back, and the long term goes on.
    for(let round=0;round<2;round++){
      pass(80_000);
      expect((await poll()).state).toBe('active');
      const reply=await poll();
      expect(reply).toMatchObject({state:'active',ttlMs:90_000});
      expect(reply.stopIfIdle).toBeUndefined();
      expect(await target.choice('thread-1')).toBe('executor-one');
      await target.restart('crash');
    }
    expect(await lost(target)).toBeUndefined();
  });

  it('is still asked to stop when Pooler crashes right after the move',async()=>{
    const {target,leaseId,poll,pass}=await moved();
    await target.restart('crash');
    pass(80_000);
    // The first heartbeat only makes the session active again, for the usual term.
    const first=await poll();
    expect(first).toMatchObject({state:'active',ttlMs:30_000});
    expect(first.stopIfIdle).toBeUndefined();
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
    await target.release('thread-1',leaseId);
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
    expect(await lost(target)).toMatchObject({reason:'moved',pending:false});
  });

  it('does not hold the chat when Pooler crashes right after the move and the process never comes back',async()=>{
    const {target,poll,pass}=await moved();
    await target.restart('crash');
    pass(90_000);
    expect(await poll()).toMatchObject({status:409,error:'native-stop-unconfirmed'});
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',state:'active'});
    // The old slot stays taken until the end of that process is confirmed.
    expect(await target.acquire('thread-2')).toMatchObject({state:'queued',wait:{reason:'uncertain'}});
  });
});

describe('priority threads',()=>{
  it('spend the rest above the cap, but not an exhausted window',async()=>{
    const target=await fixture({capacity:4});
    await target.cap('one');
    await target.reserve(1,['thread-priority-1']);
    target.use('one',95);
    expect(await target.launch('thread-1')).toMatchObject({error:'native-quota-reserved'});
    const priority=await target.launch('thread-priority-1');
    expect(priority).toMatchObject({status:200,state:'active'});
    await target.release('thread-priority-1',priority.leaseId!);
    target.use('one',100);
    expect(await target.launch('thread-priority-1')).toMatchObject({status:409,error:'native-quota-exhausted'});
  });

  it('go to an open account first and leave the rest for later',async()=>{
    const target=await fixture({names:['one','two'],capacity:4});
    await target.cap('one');
    for(const name of ['one','two'])await target.reserve(1,['thread-priority-1','thread-priority-2'],name);
    target.use('one',80);
    expect(await target.choice('thread-priority-1')).toBe('executor-two');
    target.use('two',100);
    expect(await target.choice('thread-priority-2')).toBe('executor-one');
  });
});

describe('room for waiting sessions',()=>{
  /** Sixteen sessions that hold their slot between prompts. */
  async function full({reserved=0,priority=[] as string[],headers=STOPS as Record<string,string>}={}){
    const target=await fixture({capacity:16});
    if(priority.length)await target.reserve(reserved,priority);
    const own=new Map<string,string>();
    for(const id of [...priority.filter(id=>id.startsWith('thread-held')),...Array.from({length:16},(_,i)=>`thread-${i+1}`)].slice(0,16)){
      const lease=await target.acquire(id);
      expect(lease.state).toBe('active');
      own.set(id,lease.leaseId!);
    }
    const round=async()=>{
      const asked:string[]=[];
      for(const [id,leaseId] of own)if((await target.poll(id,leaseId,headers)).stopIfIdle)asked.push(id);
      return asked;
    };
    const settle=async()=>{for(let i=0;i<20;i++)await Promise.resolve();await new Promise(resolve=>setTimeout(resolve,5));};
    return {...target,target,own,round,settle};
  }

  it('asks as many of sixteen idle sessions as wait, the longest idle first, and frees nothing itself',async()=>{
    const {target,own,round,settle}=await full();
    await round();
    const ordinary=await target.acquire('thread-20'),second=await target.acquire('thread-21');
    expect([ordinary.state,second.state]).toEqual(['queued','queued']);
    await settle();
    // The first waiter started the search; the second one is counted by the next, some seconds later.
    expect(await round()).toEqual(['thread-1']);
    target.at(START+NATIVE_IDLE_SEARCH_MS);
    await target.poll('thread-20',ordinary.leaseId!);
    await settle();
    expect(await round()).toEqual(['thread-1','thread-2']);
    // Asked again and again, still not released: only the launcher can report the stop.
    expect(await round()).toEqual(['thread-1','thread-2']);
    expect((await target.sessions.snapshot()).leases.filter(l=>l.state==='active')).toHaveLength(own.size);
    expect(await target.poll('thread-20',ordinary.leaseId!)).toMatchObject({state:'queued'});
    await target.release('thread-1',own.get('thread-1')!);own.delete('thread-1');
    expect(await target.poll('thread-20',ordinary.leaseId!)).toMatchObject({state:'active'});
    expect(await round()).toEqual(['thread-2']);
    await target.release('thread-2',own.get('thread-2')!);own.delete('thread-2');
    expect(await target.poll('thread-21',second.leaseId!)).toMatchObject({state:'active'});
    expect(await round()).toEqual([]);
  });

  it('gives the freed slot to the priority thread, although the ordinary one waited longer',async()=>{
    const {target,own,round,settle}=await full();
    await target.reserve(0,['thread-priority-1']);
    await round();
    const ordinary=await target.acquire('thread-20'),priority=await target.acquire('thread-priority-1');
    expect([ordinary.state,priority.state]).toEqual(['queued','queued']);
    await target.poll('thread-priority-1',priority.leaseId!);
    await settle();
    const [first]=await round();
    await target.release(first!,own.get(first!)!);
    expect(await target.poll('thread-20',ordinary.leaseId!)).toMatchObject({state:'queued'});
    expect(await target.poll('thread-priority-1',priority.leaseId!)).toMatchObject({state:'active'});
  });

  it('never asks a priority thread, a busy one or one whose state BB does not tell',async()=>{
    const {target,own,round,settle}=await full({reserved:1,priority:['thread-held-1']});
    for(const id of own.keys())if(id!=='thread-held-1')target.busy.add(id);
    await round();
    const waiting=await target.acquire('thread-20');
    await target.poll('thread-20',waiting.leaseId!);
    await settle();
    expect(await round()).toEqual([]);
    expect(target.turnState.mock.calls.some(([scope])=>scope.threadId==='thread-held-1')).toBe(false);
    target.busy.clear();
    target.turnState.mockRejectedValue(Error('BB does not answer'));
    target.at(START+NATIVE_IDLE_SEARCH_MS);
    await target.poll('thread-20',waiting.leaseId!);
    await settle();
    expect(await round()).toEqual([]);
  });

  it('takes the request back when work resumes between the choice and the stop',async()=>{
    const {target,own,round,settle}=await full();
    for(const id of own.keys())if(id!=='thread-5')target.busy.add(id);
    await round();
    const waiting=await target.acquire('thread-20');
    await target.poll('thread-20',waiting.leaseId!);
    await settle();
    target.busy.add('thread-5');
    expect(await round()).toEqual([]);
    // Idle again: a new choice is needed, the old one does not come back.
    target.busy.delete('thread-5');
    expect(await round()).toEqual([]);
    target.at(START+NATIVE_IDLE_SEARCH_MS);
    await target.poll('thread-20',waiting.leaseId!);
    await settle();
    expect(await round()).toEqual(['thread-5']);
    // A turn that failed meanwhile makes no room for others: its owner may still want to retry there.
    target.turnState.mockResolvedValueOnce({finished:false,failed:true,since:0} as never);
    expect(await round()).toEqual([]);
    // A prompt that arrived at the launcher first wins: it goes on, and the slot stays with it.
    target.busy.add('thread-5');
    expect(await target.poll('thread-5',own.get('thread-5')!,STOPS)).toMatchObject({state:'active'});
    expect((await target.poll('thread-5',own.get('thread-5')!,STOPS)).stopIfIdle).toBeUndefined();
    expect(await target.poll('thread-20',waiting.leaseId!)).toMatchObject({state:'queued'});
  });

  it('takes the request back when nobody waits any more',async()=>{
    const {target,round,settle}=await full();
    await round();
    const waiting=await target.acquire('thread-20');
    await target.poll('thread-20',waiting.leaseId!);
    await settle();
    await target.release('thread-20',waiting.leaseId!);
    expect(await round()).toEqual([]);
  });

  it('does not free a slot for a session that the quota keeps out',async()=>{
    const {target,round,settle}=await full();
    await target.cap('one');
    await round();
    const waiting=await target.acquire('thread-20');
    target.use('one',80);
    await settle();
    expect(await target.poll('thread-20',waiting.leaseId!)).toMatchObject({error:'native-quota-reserved'});
    expect(await round()).toEqual([]);
  });

  it('leaves a launcher that did not announce the signal exactly as before',async()=>{
    const {target,round,settle}=await full({headers:{}});
    await round();
    const waiting=await target.acquire('thread-20');
    for(let i=1;i<=3;i++){
      target.at(START+i*NATIVE_IDLE_SEARCH_MS);
      await target.poll('thread-20',waiting.leaseId!);
      await settle();
      expect(await round()).toEqual([]);
    }
    expect(target.turnState).not.toHaveBeenCalled();
  });
});

describe('the end of a lease during a check',()=>{
  it('is a temporary refusal, not an answer about a lease that is gone',async()=>{
    let now=START,hanging=false;
    const sessions=new NativeSessions(keyed(),()=>now,async()=>{if(hanging)await new Promise(()=>{});});
    await sessions.initialize();
    await sessions.configure(executor('one'));
    await sessions.setManaged(true);
    const {leaseId}=await sessions.request(thread('thread-1'),{action:'acquire',executorId:'executor-one',sessionId:randomUUID()});
    hanging=true;now+=29_800;
    const started=performance.now();
    const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',headers:{authorization:'Bearer fixture-credential'},
      body:JSON.stringify({action:'poll',leaseId})}),sessions,async()=>thread('thread-1'));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({error:'native-guard-unavailable'});
    expect(performance.now()-started).toBeLessThan(2_000);
  });
});

describe('stored state',()=>{
  it('keeps the caps and the account of each chat across a restart',async()=>{
    const target=await fixture({names:['one','two']});
    await target.cap('one',{early:.4,late:.8});
    await target.launch('thread-1');
    await target.restart();
    expect((await target.account('one')).cap).toEqual({early:.4,late:.8});
    expect(target.kv.data.get(HOME+'thread-1')).toEqual({hostId:'host-one',projectId:'project-one',executorId:'executor-one',accountId:'account-one',at:START});
    await target.cap('one',null);
    await target.restart();
    expect((await target.account('one')).cap).toBeNull();
  });

  it('writes nothing new into the records an earlier release reads strictly',async()=>{
    const target=await fixture();
    await target.launch('thread-1');
    const before=Object.keys(target.kv.data.get(STATE) as object).sort();
    await target.cap('one');
    expect(Object.keys(target.kv.data.get(STATE) as object).sort()).toEqual(before);
    expect(JSON.stringify(target.kv.data.get(STATE))).not.toMatch(/early|late"/);
    expect(target.kv.data.get(CAPS)).toEqual({caps:{'account-one':flat}});
  });

  it('starts from the records of 0.4.160: no caps, and old chats keep their account',async()=>{
    const {kv}=await fixture({names:['one','two']});
    // That release stored the leases and a list of threads, and none of the new records.
    const old=keyed([[STATE,kv.data.get(STATE)],[LIST,{entries:[
      {hostId:'host-one',projectId:'project-one',threadId:'thread-old',accountId:'account-two',at:START-HOUR}]}]]);
    const target=await fixture({names:[],kv:old});
    for(const name of ['one','two'])target.use(name,10);
    expect((await target.account('one'))).toMatchObject({cap:null,admission:{state:'open',opensAt:null}});
    expect(await target.choice('thread-old')).toBe('executor-two');
    expect(await target.choice('thread-new')).toBe('executor-one');
    expect(await target.header('thread-old')).toMatchObject({pinned:true,phase:'ended'});
    expect(await target.owner('thread-old')).toBe('account-two');
  });

  it('runs without caps and reports it when their record cannot be read',async()=>{
    const target=await fixture();
    await target.cap('one');
    target.kv.data.set(CAPS,{caps:{'account-one':{early:2,late:.1}}});
    const next=new NativeSessions(target.kv,target.now),unreadable=vi.fn();
    next.onCapsUnreadable=unreadable;
    await next.initialize();
    expect(unreadable).toHaveBeenCalledOnce();
    expect((await next.accounts()).accounts[0]).toMatchObject({cap:null});
  });
});

describe('a chat that Pooler moves itself',()=>{
  const SIX=6*HOUR,chat={hostId:'host-one',projectId:'project-one',threadId:'thread-1'};
  /** `one` has served the chat, which now waits for its next message. */
  async function begun({names=['one','two'],extra={} as Record<string,object>,autoMoves=true}={}){
    const target=await fixture({names,extra,autoMoves});
    const {leaseId}=await target.launch('thread-1');
    await target.release('thread-1',leaseId!);
    return {target,
      off:(name:string,enabled=false)=>target.sessions.configure(executor(name,{...extra[name],enabled})),
      /** A measurement of this moment. */
      read:(name:string,short:number,week=10)=>{const now=target.now();target.readings.set(`account-${name}`,{observedAt:now,rows:[
        {group:'Gemini Models',window:'fiveHour',remainingPercent:100-short,resetAt:now+2*HOUR},
        {group:'Gemini Models',window:'weekly',remainingPercent:100-week,resetAt:START+80*HOUR}]});},
      move:(who:Pick<NativeCaller,'purpose'>={})=>target.sessions.autoMove({...chat,...who}),
      next:async()=>(await target.sessions.chatHome(chat))!.autoMove,
      /** The next message starts and ends there. */
      serve:async()=>{const {executorId,status,leaseId}=await target.launch('thread-1');if(leaseId)await target.release('thread-1',leaseId);return [executorId,status];}};
  }
  type Begun=Awaited<ReturnType<typeof begun>>;

  it.each<[string,string,(f:Begun)=>unknown]>([
    ['five hours','quota',f=>f.read('one',100)],
    ['the week','quota',f=>f.read('one',10,100)],
    ['a cap','quota',async f=>{await f.target.cap('one');f.read('one',70);}],
    ['the schedule','schedule',f=>f.target.sessions.setPolicy('account-one',{enabled:true,fiveHourKeep:null,weeklyKeep:null,reserveDrainHours:null,schedule:{timeZone:'UTC',intervals:[{days:[0,1,2,3,4,5,6],start:'00:00',end:'00:01'}]}})],
    ['the switch','closed',f=>f.off('one')],
    ['the project','closed',f=>f.target.sessions.configure(executor('one',{projectIds:['project-two']}))],
    ['the machine','closed',f=>f.target.sessions.configure(executor('one',{callerIds:['host-two']}))],
  ])('leaves an account that is closed by %s, and starts on the other one',async(_name,because,close)=>{
    const f=await begun();
    expect(await f.next()).toBeUndefined();
    await close(f);
    if(because==='closed'){
      // A short switch-off costs the chat nothing.
      expect(await f.next()).toMatchObject({because,to:{accountId:'account-two'},at:START+10_000});
      expect(await f.move()).toBeNull();
      f.target.at(START+10_000);
    }
    expect(await f.next()).toEqual({because,to:{accountId:'account-two'}});
    expect(await f.move()).toEqual({because,from:'account-one',to:'account-two'});
    expect(await f.move()).toBeNull();
    expect(await f.target.header('thread-1')).toMatchObject({historyLost:{reason:'moved',pending:true,by:'pool',because}});
    expect(f.target.sessions.startsWithoutMemory('thread-1')).toBe(because);
    expect(await f.serve()).toEqual(['executor-two',200]);
    expect(await f.target.header('thread-1')).toMatchObject({historyLost:{pending:false,by:'pool',because}});
    expect(f.target.sessions.startsWithoutMemory('thread-1')).toBeNull();
  });

  it('stays when only a slot, the quota reading or the switch of the owner is missing',async()=>{
    const f=await begun();
    const busy=await f.target.acquire('thread-2');
    expect(busy).toMatchObject({state:'active'});
    expect(await f.next()).toBeUndefined();expect(await f.move()).toBeNull();
    f.target.readings.delete('account-one');
    expect(await f.next()).toBeUndefined();expect(await f.move()).toBeNull();
    // Its process has not been seen for long: the end is not confirmed.
    f.target.at(START+HOUR);
    expect(await f.next()).toBeUndefined();expect(await f.move()).toBeNull();
    expect(await f.target.owner('thread-1')).toBe('account-one');
    const off=await begun({autoMoves:false});
    off.read('one',100);
    expect(await off.next()).toBeUndefined();expect(await off.move()).toBeNull();
    f.read('one',100);
    expect(await f.move()).toMatchObject({to:'account-two'});
  });

  it('stays while no other account takes it, and names the first time that can change that',async()=>{
    const f=await begun();
    f.read('one',10,100);f.read('two',100);
    for(let poll=0;poll<200;poll++)expect(await f.move()).toBeNull();
    expect(await f.next()).toEqual({because:'quota',blocked:'no-target',until:START+2*HOUR});
    f.read('two',10);
    const {leaseId}=await f.target.acquire('thread-2','two');
    // A slot has no time of its own.
    expect(await f.next()).toEqual({because:'quota',blocked:'no-target',until:null});
    expect(await f.move()).toBeNull();
    expect(await f.target.owner('thread-1')).toBe('account-one');
    await f.target.release('thread-2',leaseId!);
    expect(await f.move()).toMatchObject({to:'account-two'});
  });

  it('goes only where a new chat of its project, machine and kind may go',async()=>{
    for(const extra of [{projectIds:['project-two']},{callerIds:['host-two']}]){
      const f=await begun({extra:{two:extra}});
      f.read('one',100);
      expect(await f.next()).toMatchObject({blocked:'no-target'});
      expect(await f.move()).toBeNull();
    }
    const f=await begun({extra:{two:{autopilotAllowed:false}}});
    f.read('one',100);
    expect(await f.move({purpose:'autopilot'})).toBeNull();
    expect(await f.move()).toMatchObject({to:'account-two'});
    // The same choice as for a new chat: the reserve comes last.
    const three=await begun({names:['one','two','three']});
    await three.target.role('two','reserve');
    three.read('one',100);
    expect(await three.target.choice('thread-new')).toBe('executor-three');
    // That new chat has the only slot now, and its place is not taken away.
    expect(await three.move()).toMatchObject({to:'account-two'});
    const free=await begun({names:['one','two','three']});
    await free.target.role('two','reserve');
    free.read('one',100);
    expect(await free.move()).toMatchObject({to:'account-three'});
  });

  it('goes only after the network check of the new account has agreed',async()=>{
    const f=await begun();
    f.read('one',100);
    f.target.network.mockRejectedValueOnce(Error('Guard does not answer'));
    await expect(f.move()).rejects.toThrow();
    expect(await f.target.owner('thread-1')).toBe('account-one');
    expect(await f.move()).toMatchObject({to:'account-two'});
  });

  it('leaves the word to the owner who moves it or opens its account at the same moment',async()=>{
    for(const change of [
      (f:Begun)=>f.target.move('thread-1','three','one'),
      (f:Begun)=>{f.read('one',10);},
    ]){
      const f=await begun({names:['one','two','three']});
      await f.target.role('three','reserve');
      f.read('one',100);
      f.target.network.mockImplementationOnce(async()=>{await change(f);});
      expect(await f.move()).toBeNull();
      expect(['account-one','account-three']).toContain(await f.target.owner('thread-1'));
      expect(await f.target.header('thread-1')).not.toHaveProperty('historyLost.by');
    }
  });

  it('does not come back when the first account opens, and leaves a spent one again after six hours at the earliest',async()=>{
    const f=await begun();
    f.read('one',100);
    await f.move();expect(await f.serve()).toEqual(['executor-two',200]);
    f.read('one',10);
    expect(await f.next()).toBeUndefined();expect(await f.move()).toBeNull();
    f.target.at(START+HOUR);
    f.read('one',10);f.read('two',10,100);
    expect(await f.next()).toEqual({because:'quota',blocked:'cooldown',until:START+SIX});
    await f.target.restart();
    for(const at of [START+2*HOUR,START+SIX-1]){
      f.target.at(at);f.read('one',10);f.read('two',10,100);
      expect(await f.move()).toBeNull();
    }
    f.target.at(START+SIX);f.read('one',10);
    expect(await f.move()).toEqual({because:'quota',from:'account-two',to:'account-one'});
    // A closed account does not have to be waited for that long.
    expect(await f.serve()).toEqual(['executor-one',200]);
    await f.off('one');
    f.read('two',10);f.target.at(START+SIX+10_000);
    expect(await f.move()).toEqual({because:'closed',from:'account-one',to:'account-two'});
  });

  it('goes back to its history at once when nothing has started on the new account yet',async()=>{
    const f=await begun();
    f.read('one',100);await f.move();
    f.read('one',10);f.read('two',100);
    expect(await f.move()).toEqual({because:'quota',from:'account-two',to:'account-one'});
    expect(await f.target.header('thread-1')).not.toHaveProperty('historyLost');
    expect(f.target.sessions.startsWithoutMemory('thread-1')).toBeNull();
    expect(await f.serve()).toEqual(['executor-one',200]);
  });

  it('is still on its way after a restart',async()=>{
    const f=await begun();
    Object.assign(f.target.kv,{list:async(prefix:string)=>[...f.target.kv.data.keys()].filter(key=>key.startsWith(prefix))});
    f.read('one',100);await f.move();
    await f.target.restart('crash');
    expect(f.target.sessions.movedChatIds()).toEqual(['thread-1']);
    expect(f.target.sessions.startsWithoutMemory('thread-1')).toBe('quota');
    expect(await f.serve()).toEqual(['executor-two',200]);
  });

  it('ends a process that rests without a slot through BB, and moves only when its host reports the end',async()=>{
    const target=await fixture({names:['one','two'],autoMoves:true});
    const {leaseId}=await target.launch('thread-1',{'x-bb-native-task-process':`${BOOT}/4321`});
    await target.rest('thread-1',leaseId!);
    await target.cap('one');target.use('one',80);
    const next=async()=>(await target.sessions.chatHome(chat))!.autoMove,unload=vi.fn(async(_threadId:string)=>false);
    target.sessions.unload=unload;
    let ended=false;
    target.sessions.processStopped=async()=>ended;
    expect(await next()).toEqual({because:'quota',to:{accountId:'account-two'}});
    // An answer has begun meanwhile, or BB cannot reach the machine.
    expect(await target.sessions.autoMove(chat)).toBeNull();
    expect(await next()).toEqual({because:'quota',blocked:'launcher'});
    expect(await target.sessions.autoMove(chat)).toBeNull();
    expect(unload).toHaveBeenCalledTimes(1);
    expect(await target.owner('thread-1')).toBe('account-one');
    target.at(START+60_000);
    unload.mockImplementation(async()=>{setTimeout(()=>{ended=true;},100);return true;});
    expect(await target.sessions.autoMove(chat)).toEqual({because:'quota',from:'account-one',to:'account-two'});
    expect(unload).toHaveBeenLastCalledWith('thread-1');
    expect(await target.launch('thread-1')).toMatchObject({executorId:'executor-two',status:200});
  });

  it('leaves the answer of a launcher alone, whether or not that can stop when asked',async()=>{
    for(const [headers,blocked] of [[{},'launcher'],[STOPS,undefined]] as Array<[Record<string,string>,string|undefined]>){
      const target=await fixture({names:['one','two'],autoMoves:true});
      const {leaseId}=await target.launch('thread-1',headers);
      await target.poll('thread-1',leaseId!,headers);
      await target.cap('one');target.use('one',80);
      const moved=await target.sessions.autoMove(chat);
      expect((await target.sessions.chatHome(chat))!.autoMove).toEqual(blocked?{because:'quota',blocked}:undefined);
      if(blocked)expect(moved).toBeNull();else expect(moved).toMatchObject({to:'account-two'});
      // The answer that runs is finished where it is.
      expect(await target.poll('thread-1',leaseId!,headers)).toMatchObject({status:200,state:'active'});
    }
  });
});

describe('two groups of models on one account',()=>{
  /** The used share of both windows of a group; null while nobody has used it, as the client then leaves it out. */
  const both=(now:number,gemini:number|null,claude:number|null):NativeQuotaView=>({observedAt:now,rows:([['Gemini Models',gemini,2],['Claude and GPT models',claude,3]] as const)
    .flatMap(([group,used,hours])=>used===null?[]:[{group,window:'fiveHour' as const,remainingPercent:100-used,resetAt:START+hours*HOUR},
      {group,window:'weekly' as const,remainingPercent:100-used/2,resetAt:START+80*HOUR}])});
  const GEMINI='gemini-example',CLAUDE='claude-example';
  const models=async({names=['one'],autoMoves=false}={})=>{
    const target=await fixture({names,capacity:8,autoMoves});
    for(const id of ['thread-1','thread-3','thread-5'])target.models.set(id,GEMINI);
    for(const id of ['thread-2','thread-4','thread-6'])target.models.set(id,CLAUDE);
    return target;
  };

  it('refuses a Gemini chat when only Gemini is spent, and says when Gemini opens',async()=>{
    const target=await models();
    target.readings.set('account-one',both(START,100,30));
    expect(await target.launch('thread-1')).toMatchObject({status:409,error:'native-quota-exhausted',opensAt:new Date(START+2*HOUR).toISOString()});
    expect((await target.header('thread-1'))!.refused).toEqual({reason:'exhausted',opensAt:START+2*HOUR,at:START,group:'gemini',otherFree:true});
    expect(await target.launch('thread-2')).toMatchObject({status:200,state:'active'});
  });

  it('starts a Claude chat on an account whose Gemini is spent and whose Claude nobody has used',async()=>{
    const target=await models();
    target.readings.set('account-one',both(START,100,null));
    expect(await target.launch('thread-2')).toMatchObject({status:200,state:'active'});
    expect(await target.launch('thread-1')).toMatchObject({status:409,error:'native-quota-exhausted'});
    const account=await target.account('one');
    expect(account.admission).toMatchObject({state:'open',groups:[{group:'gemini',state:'exhausted',opensAt:START+2*HOUR},{group:'claude',state:'open',opensAt:null}]});
    expect(account.summary).toMatchObject({status:'ready',eligible:true,modelGroups:[
      {name:'Gemini Models',group:'gemini',state:'exhausted',fiveHour:{utilization:1,resetAt:START+2*HOUR,closed:true},weekly:{utilization:.5}},
      {name:'Claude and GPT models',group:'claude',state:'open',fiveHour:{utilization:0,resetAt:null,closed:false},weekly:{utilization:0,resetAt:null}}]});
  });

  it.each([['Gemini',[70,10],'thread-1','thread-2'],['Claude',[10,70],'thread-2','thread-1']] as const)(
    'the cap of the owner that %s has reached leaves the other group alone',async(_name,[gemini,claude],closed,open)=>{
      const target=await models();
      await target.cap('one');
      target.readings.set('account-one',both(START,gemini,claude));
      expect(await target.launch(closed)).toMatchObject({status:409,error:'native-quota-reserved'});
      expect(await target.launch(open)).toMatchObject({status:200,state:'active'});
    });

  it('gives each new chat the account that has quota for its model',async()=>{
    const target=await models({names:['one','two']});
    target.readings.set('account-one',both(START,100,20));target.readings.set('account-two',both(START,20,100));
    expect(await target.choice('thread-1')).toBe('executor-two');
    expect(await target.choice('thread-2')).toBe('executor-one');
    // Nobody has Gemini left: the account that opens first for Gemini is named, not the one that opens first for Claude.
    target.readings.set('account-two',{observedAt:START,rows:[{group:'Gemini Models',window:'fiveHour',remainingPercent:0,resetAt:START+HOUR},
      {group:'Gemini Models',window:'weekly',remainingPercent:50,resetAt:START+80*HOUR}]});
    expect(await target.choice('thread-3')).toBe('executor-two');
  });

  it('reads the model anew for every turn of a chat',async()=>{
    const target=await models();
    target.readings.set('account-one',both(START,20,20));
    const {leaseId}=await target.launch('thread-1');
    await target.release('thread-1',leaseId!);
    target.readings.set('account-one',both(START,100,20));
    expect(await target.launch('thread-1')).toMatchObject({status:409});
    target.models.set('thread-1',CLAUDE);
    expect(await target.launch('thread-1')).toMatchObject({status:200,state:'active'});
  });

  it('keeps the group of a waiting session, also after a restart',async()=>{
    const target=await models();
    await target.update('one',{maxConcurrentSessions:1});
    const first=await target.launch('thread-2'),gemini=await target.acquire('thread-1'),claude=await target.acquire('thread-4');
    expect([gemini.state,claude.state]).toEqual(['queued','queued']);
    await target.release('thread-2',first.leaseId!);
    await target.restart();
    target.readings.set('account-one',both(START,100,20));
    expect(await target.poll('thread-1',gemini.leaseId!)).toMatchObject({status:409,error:'native-quota-exhausted'});
    expect(await target.poll('thread-4',claude.leaseId!)).toMatchObject({status:200,state:'active'});
  });

  it.each([['no answer','fails'],['a model of no known group','unknown-example']])('goes by both groups as before with %s',async(_name,model)=>{
    const target=await models();
    target.models.set('thread-1',model);target.models.set('thread-3',model);
    target.readings.set('account-one',both(START,100,20));
    expect(await target.launch('thread-1')).toMatchObject({status:200});
    target.readings.set('account-one',both(START,100,null));
    expect(await target.launch('thread-3')).toMatchObject({status:409,error:'native-quota-exhausted'});
    expect((await target.header('thread-3'))!.refused).toEqual({reason:'exhausted',opensAt:START+2*HOUR,at:START});
  });

  it('does not take a group for unused while the client reports one under an unknown name',async()=>{
    const target=await models();
    const reading=both(START,100,null);
    reading.rows.push({group:'Renamed models',window:'weekly',remainingPercent:0,resetAt:START+80*HOUR});
    target.readings.set('account-one',reading);
    expect(await target.launch('thread-2')).toMatchObject({status:409,error:'native-quota-exhausted'});
    expect((await target.account('one')).admission).not.toHaveProperty('groups');
  });

  it('knows nothing about an unused group from an old reading',async()=>{
    const target=await models();
    target.readings.set('account-one',both(START-10*60_000,100,null));
    expect((await target.account('one')).admission).toEqual({state:'quota-unknown',opensAt:null,closedBy:null});
  });

  it('takes the word of a client only where BB knows no model',async()=>{
    const target=await models(),external:NativeCaller={hostId:'host-one',projectId:'project-one'};
    target.readings.set('account-one',both(START,100,20));
    const ask=(who:NativeCaller,model?:string)=>target.send(who,{action:'acquire',executorId:'executor-one',sessionId:randomUUID()},model?{'x-bb-native-model':model}:{});
    expect(await ask(external,GEMINI)).toMatchObject({status:409,error:'native-quota-exhausted'});
    expect(await ask(external,CLAUDE)).toMatchObject({status:200});
    // Without the header, or with something that is no model, everything is as it was.
    expect(await ask(external)).toMatchObject({status:200});
    expect(await ask(external,'not a model')).toMatchObject({status:200});
    expect(await ask(thread('thread-1'),CLAUDE)).toMatchObject({status:409});
  });

  it.each([['Gemini',[70,10],CLAUDE],['Claude',[10,70],GEMINI]] as const)('keeps the limit that %s has reached for a client that only claims the other model',async(_name,[gemini,claude],claim)=>{
    const target=await models(),external:NativeCaller={hostId:'host-one',projectId:'project-one'};
    const ask=()=>target.send(external,{action:'acquire',executorId:'executor-one',sessionId:randomUUID()},{'x-bb-native-model':claim});
    target.readings.set('account-one',both(START,gemini,claude));
    expect(await ask()).toMatchObject({status:200});
    await target.cap('one');
    expect(await ask()).toMatchObject({status:409,error:'native-quota-reserved',opensAt:new Date(START+(gemini>claude?2:3)*HOUR).toISOString()});
    // What BB says about the model of a chat is no claim.
    expect(await target.launch(claim===CLAUDE?'thread-2':'thread-1')).toMatchObject({status:200,state:'active'});
  });

  it('hears the model of a waiting client again after a restart, from its next poll',async()=>{
    const target=await models(),external:NativeCaller={hostId:'host-one',projectId:'project-one'},headers={'x-bb-native-model':CLAUDE};
    await target.update('one',{maxConcurrentSessions:1});
    const first=await target.launch('thread-2'),waiting=await target.send(external,{action:'acquire',executorId:'executor-one',sessionId:randomUUID()},headers);
    expect(waiting.state).toBe('queued');
    await target.release('thread-2',first.leaseId!);
    await target.restart();
    target.readings.set('account-one',both(START,100,null));
    expect(await target.send(external,{action:'poll',leaseId:waiting.leaseId},headers)).toMatchObject({status:200,state:'active'});
  });

  it('applies the weekly rule to each group and closes an unused one only when the rule begins with zero',async()=>{
    const target=await models(),rule=(ceiling:number)=>target.sessions.setWeeklyBudget({accountId:'account-one',expected:null,change:{kind:'rule',
      rule:{mode:'scheduled',ceiling,steps:[{hoursBeforeReset:24,ceiling:90}]}}});
    target.readings.set('account-one',both(START,80,null));
    await rule(30);
    // 40 % of the week of Gemini is used.
    expect(await target.launch('thread-1')).toMatchObject({status:409,error:'native-quota-reserved'});
    expect(await target.launch('thread-2')).toMatchObject({status:200});
    expect((await target.account('one')).summary!.modelGroups![1]).toMatchObject({state:'open',weekly:{limit:.3,closed:false}});
    const strict=await models();
    strict.readings.set('account-one',both(START,80,null));
    await strict.sessions.setWeeklyBudget({accountId:'account-one',expected:null,change:{kind:'rule',rule:{mode:'scheduled',ceiling:0,steps:[{hoursBeforeReset:24,ceiling:90}]}}});
    expect(await strict.launch('thread-2')).toMatchObject({status:409,error:'native-quota-reserved'});
  });
});
