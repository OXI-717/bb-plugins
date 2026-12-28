import {describe,expect,it,vi} from 'vitest';
import {CLOSED_REASON,MOVED_REASON,MOVING_REASON,moveReason} from './closed-chats.js';
import {bb,OTHER} from './closed-chats-test-fixture.js';
import {movedChatHint} from './moved-chat-hint.js';
import type {NativeAutoMove,NativeThreadAccount} from './native-accounts.js';
import {EXECUTOR} from './native-owner-test-fixture.js';

// Synthetic identities and measurements only. The agent, its launcher and BB are fakes.
const HOUR=3_600_000,MINUTE=60_000,THIRD={...EXECUTOR,id:'executor-third',accountId:'subscription-third',label:'Third Google'};
type Fixture=Awaited<ReturnType<typeof bb>>;
const HALF_A_MINUTE=30_000;

/** Half of the week of both accounts is used, so a cap of the owner opens and closes them. */
async function pool({on=true,executors=[EXECUTOR,OTHER] as Array<typeof EXECUTOR>}={}){
  const f=await bb({executors});
  /** As if the quota had just been read. The plugin keeps it only for accounts it knows, so it takes it at a start. */
  const measure=async()=>{
    const at=f.pool.now(),reports=executors.map(({id,accountId,hostId})=>({schema:'oxi/native-account-quota/1',
      executorId:id,accountId,hostId,observedAt:at,rows:[{group:'Gemini Models',window:'fiveHour',remainingPercent:90,resetAt:at+2*HOUR},
        {group:'Gemini Models',window:'weekly',remainingPercent:50,resetAt:at+150*HOUR}]}));
    f.database().prepare('INSERT OR REPLACE INTO pool_native_quota_state (id, state_json) VALUES (1, ?)').run(JSON.stringify({version:1,failures:[],alerts:[],reports}));
    await f.restart();
  };
  await measure();
  if(on)expect((await f.cli('config','set','pinnedFailover','true')).exitCode).toBe(0);
  return Object.assign(f,{measure});
}
const cap=async(f:Fixture,percent:number|null,accountId=EXECUTOR.accountId)=>
  expect((await f.cli('account','cap',accountId,...(percent===null?['off']:[String(percent/100),String(percent/100)]))).exitCode).toBe(0);
const header=async(f:Fixture)=>(await f.pool.client('thread.account',{threadId:'one'}) as {native:NativeThreadAccount}).native;
/** The moves that Pooler has made itself, the oldest first. */
const moves=async(f:Fixture)=>(JSON.parse((await f.cli('journal','--json')).stdout!) as {entries:Array<{action:string;origin:string;threadId:string|null;
  before:{selectedAccountId:string};after:{selectedAccountId:string;moveReason?:string}}>}).entries
  .filter(entry=>entry.action==='native.move-thread'&&entry.origin==='pooler').reverse()
  .map(entry=>[entry.threadId,entry.before.selectedAccountId,entry.after.selectedAccountId,entry.after.moveReason]);
const delivered=(f:Fixture,...expected:Array<[string,typeof EXECUTOR]>)=>vi.waitFor(()=>
  expect(f.chat('one').delivered).toEqual(expected.map(([text,executor])=>`${text} @ ${executor.id}`)),4_000);
/** Gives what must not happen the time to happen. */
const settle=()=>new Promise(resolve=>setTimeout(resolve,50));

/** The groups of models that Google counts apart: the used share of the week, or null for one that nobody has used. */
const spend=async(f:Fixture,of:Record<string,{gemini:number|null;claude:number|null}>)=>{
  const at=f.pool.now(),reports=[EXECUTOR,OTHER].map(({id,accountId,hostId})=>({schema:'oxi/native-account-quota/1',executorId:id,accountId,hostId,observedAt:at,
    rows:([['Gemini Models','gemini'],['Claude and GPT models','claude']] as const).flatMap(([group,key])=>of[accountId]![key]===null?[]:[
      {group,window:'fiveHour',remainingPercent:90,resetAt:at+2*HOUR},{group,window:'weekly',remainingPercent:100-of[accountId]![key]!,resetAt:at+(key==='gemini'?20:30)*HOUR}])}));
  f.database().prepare('INSERT OR REPLACE INTO pool_native_quota_state (id, state_json) VALUES (1, ?)').run(JSON.stringify({version:1,failures:[],alerts:[],reports}));
  await f.restart();
};
const GEMINI='gemini-example',CLAUDE='claude-example',MINE=EXECUTOR.accountId,THEIRS=OTHER.accountId;

describe('the group of models a chat uses',()=>{
  it('decides about the move of each chat, and a change of the model counts from the next message',async()=>{
    const f=await pool();
    for(const [id,model] of [['one',GEMINI],['two',CLAUDE]] as const){f.chat(id).model=model;await f.send(id,'first');}
    await spend(f,{[MINE]:{gemini:100,claude:20},[THEIRS]:{gemini:10,claude:20}});
    // The chat with a Claude model goes on where its memory is.
    expect(await f.send('two','second')).toBe('sent');
    expect(await f.send('one','second')).toBe('queued');
    await delivered(f,['first',EXECUTOR],['second',OTHER]);
    expect(await moves(f)).toEqual([['one',MINE,THEIRS,'quota']]);
    f.chat('two').model=GEMINI;
    expect(await f.send('two','third')).toBe('queued');
    await vi.waitFor(()=>expect(f.chat('two').delivered.at(-1)).toBe(`third @ ${OTHER.id}`),4_000);
  });
  it('lets a chat stay that takes a model of the other group instead of moving',async()=>{
    const f=await pool();
    f.chat('one').model=GEMINI;await f.send('one','first');
    await spend(f,{[MINE]:{gemini:100,claude:null},[THEIRS]:{gemini:10,claude:null}});
    f.chat('one').model=CLAUDE;
    expect(await f.send('one','second')).toBe('sent');
    expect(await moves(f)).toEqual([]);
  });
  it('is named while the chat waits, with the other group if that one is free',async()=>{
    const f=await pool();
    f.chat('one').model=GEMINI;await f.send('one','first');
    await spend(f,{[MINE]:{gemini:100,claude:null},[THEIRS]:{gemini:100,claude:100}});
    const opens=f.pool.now()+20*HOUR,time=new Date(opens).toISOString().slice(0,16).replace('T',' ');
    expect(await f.send('one','second')).toBe('queued');
    expect(f.waiting('one')).toEqual([['second',`Лимит Gemini исчерпан, ждём до ${time} UTC. Можно выбрать модель Claude / The Gemini limit is reached, waits until ${time} UTC. A Claude model can go on`]]);
    expect((await header(f)).autoMove).toEqual({because:'quota',blocked:'no-target',until:opens,group:'gemini',otherFree:true});
    expect((await header(f)).account!.admission).toMatchObject({state:'exhausted',group:'gemini',opensAt:opens,
      groups:[{group:'gemini',state:'exhausted',opensAt:opens},{group:'claude',state:'open',opensAt:null}]});
    expect((await f.list())[0]!.choices[0]!.admission).toMatchObject({state:'exhausted',group:'gemini'});
  });
  it('is not guessed: while BB cannot tell the model the earlier rule holds, and the log says so once',async()=>{
    const f=await pool();
    await f.send('one','first');
    await spend(f,{[MINE]:{gemini:100,claude:20},[THEIRS]:{gemini:10,claude:20}});
    for(const text of ['second','third'])expect(await f.send('one',text)).toBe('sent');
    expect(await moves(f)).toEqual([]);
    expect(f.logEntries().filter(entry=>JSON.stringify(entry).includes('which Antigravity quota this chat spends'))).toHaveLength(1);
  });
});

describe('a begun chat whose account does not take its next message',()=>{
  it('moves by itself ten seconds after the account was switched off, and says so everywhere once',async()=>{
    const f=await pool();
    await f.send('one','first');await f.disable();
    expect((await header(f)).autoMove).toEqual({because:'closed',to:{label:OTHER.label},at:expect.any(Number)});
    expect(await f.send('one','second')).toBe('queued');
    expect(f.waiting('one')[0]![1]).toContain('через несколько секунд чат перейдёт на другой');
    f.pool.advance(9_000);await f.recheck();await settle();
    expect(await moves(f)).toEqual([]);
    f.pool.advance(1_000);await f.recheck();
    expect(f.waiting('one')).toEqual([['second',MOVING_REASON]]);
    await delivered(f,['first',EXECUTOR],['second',OTHER]);
    expect(f.stops).toEqual(['one']);
    expect(await moves(f)).toEqual([['one',EXECUTOR.accountId,OTHER.accountId,'closed']]);
    expect((await f.cli('journal')).stdout).toContain(`pooler (one)\tclosed: ${EXECUTOR.accountId} -> ${OTHER.accountId}`);
    expect((await header(f)).historyLost).toMatchObject({reason:'moved',by:'pool',because:'closed',from:EXECUTOR.label,pending:false});
    expect(await header(f)).not.toHaveProperty('autoMove');
    await f.send('one','third');
    expect(f.hints).toEqual([['first',null],['second',movedChatHint('closed')],['third',null]]);
    expect(movedChatHint('closed')).toContain('bb thread log --self');
  });
  it('moves at once when the limit of the account is reached, and does not come back when it is lifted',async()=>{
    const f=await pool();
    await f.send('one','first');await cap(f,40);
    expect(await f.send('one','second')).toBe('queued');
    await delivered(f,['first',EXECUTOR],['second',OTHER]);
    // Both accounts open and close in turn: the chat stays where it is.
    await cap(f,null);
    for(let round=0;round<5;round++){
      f.pool.advance(HALF_A_MINUTE);
      expect(await f.send('one',`more ${round}`)).toBe('sent');
    }
    await cap(f,40,OTHER.accountId);
    expect(await f.send('one','last')).toBe('queued');
    expect(f.waiting('one')[0]![1]).toContain('чат уже переходил недавно');
    for(let hour=0;hour<5;hour++){
      f.pool.advance(HOUR);await f.measure();
      for(let round=0;round<5;round++){f.pool.advance(HALF_A_MINUTE);await f.recheck();}
    }
    await settle();
    expect(await moves(f)).toEqual([['one',EXECUTOR.accountId,OTHER.accountId,'quota']]);
    expect((await header(f)).autoMove).toMatchObject({because:'quota',blocked:'cooldown'});
    f.pool.advance(HOUR);await f.measure();await f.recheck();
    await vi.waitFor(()=>expect(f.chat('one').delivered.at(-1)).toBe(`last @ ${EXECUTOR.id}`),4_000);
    expect(await moves(f)).toHaveLength(2);
  });
  it('moves when its account is closed to its project, and only where the project may go',async()=>{
    const f=await pool({executors:[EXECUTOR,{...OTHER,projectIds:['project-two']},{...THIRD,callerIds:['host-two']}]});
    await f.send('one','first');
    await f.cli('account','projects',EXECUTOR.accountId,JSON.stringify({onlySelected:true,rules:[{projectId:'project-two',role:'inherit'}]}));
    f.pool.advance(MINUTE);
    expect(await f.send('one','second')).toBe('queued');
    await settle();
    expect(f.waiting('one')[0]![1]).toContain('других свободных нет');
    expect(await moves(f)).toEqual([]);
    expect((await f.cli('native','configure',JSON.stringify(OTHER))).exitCode).toBe(0);
    await f.recheck();
    await delivered(f,['first',EXECUTOR],['second',OTHER]);
  });
  it('stays without a message, and its account shows what would happen',async()=>{
    const f=await pool();
    await f.send('one','first');
    expect(await f.list()).toMatchObject([{id:'one',closed:false,autoMove:{because:'closed',to:{accountId:OTHER.accountId,label:OTHER.label}}}]);
    await f.disable();
    for(let round=0;round<20;round++){f.pool.advance(HOUR);await f.recheck();}
    await f.restart();await f.start();
    expect(f.stops).toEqual([]);
    expect(await moves(f)).toEqual([]);
    expect(await f.list()).toMatchObject([{id:'one',closed:true,autoMove:{because:'closed',to:{accountId:OTHER.accountId}}}]);
    // It does not wait for the owner.
    expect(await f.count()).toEqual({});
    expect((await f.cli('account','chats',EXECUTOR.accountId)).stdout).toContain(`Chats that move to another account with their next message: 1.`);
    expect(JSON.parse((await f.cli('account','chats',EXECUTOR.accountId,'--json')).stdout!)).toMatchObject({waiting:0,chats:[{id:'one'}]});
  });
  it('finishes the answer that runs on the account first',async()=>{
    const f=await pool();
    const lease=await f.pool.admit({hostId:'host-one',projectId:'project-one',threadId:'one'});
    const poll=async()=>(await lease.poll({'x-bb-native-stop-if-idle':'1'})).json() as Promise<{state:string;stopIfIdle?:boolean}>;
    f.chat('one').status='active';
    await poll();
    await f.disable();await cap(f,40);f.pool.advance(10_000);
    expect(await f.send('one','second')).toBe('queued');
    await f.recheck();await settle();
    expect(await poll()).toEqual(expect.objectContaining({state:'active'}));
    expect((await poll()).stopIfIdle).toBeUndefined();
    expect(f.stops).toEqual([]);
    expect(await moves(f)).toEqual([]);
    f.chat('one').status='idle';
    await f.recheck();
    await delivered(f,['second',OTHER]);
  });
  it('waits without a single move while both accounts are closed, and goes on where one opens',async()=>{
    const f=await pool();
    await f.send('one','first');await f.disable();await cap(f,40,OTHER.accountId);
    f.pool.advance(MINUTE);
    expect(await f.send('one','second')).toBe('queued');
    for(let hour=0;hour<4;hour++){
      f.pool.advance(HOUR);await f.measure();
      for(let round=0;round<8;round++){f.pool.advance(HALF_A_MINUTE);await f.recheck();}
    }
    await settle();
    expect(f.waiting('one')[0]![1]).toMatch(/^Аккаунт чата закрыт, других свободных нет; ждёт до 20\d\d-\d\d-\d\d \d\d:\d\d UTC \//);
    expect(await f.count()).toEqual({[EXECUTOR.accountId]:1});
    expect(await moves(f)).toEqual([]);
    expect(f.stops).toEqual([]);
    expect(f.chat('one').status).toBe('idle');
    await f.enable();
    await delivered(f,['first',EXECUTOR],['second',EXECUTOR]);
  });
  it('unloads an idle process that cannot be asked to stop, and moves as soon as it has ended',async()=>{
    const f=await pool();
    const {poll,end}=await f.pool.admit({hostId:'host-one',projectId:'project-one',threadId:'one'});
    f.chat('one').status='active';
    await poll();
    await f.disable();f.pool.advance(11_000);
    f.whenStopped(end);
    // Its answer runs: not even a waiting message ends it.
    expect(await f.send('one','second')).toBe('queued');
    await f.recheck();await settle();
    expect(f.stops).toEqual([]);
    f.chat('one').status='idle';
    expect((await header(f)).autoMove).toEqual({because:'closed',to:{label:OTHER.label}});
    await f.recheck();
    await delivered(f,['second',OTHER]);
    expect(await moves(f)).toHaveLength(1);
  });
  it('waits with a reason when there is no second account or the process stays open',async()=>{
    const alone=await pool({executors:[EXECUTOR]});
    await alone.send('one','first');await alone.disable();alone.pool.advance(MINUTE);
    expect(await alone.send('one','second')).toBe('queued');
    expect(alone.waiting('one')[0]![1]).toBe('Аккаунт чата закрыт, других свободных нет / The account of this chat is closed, no other one is free');
    const old=await pool();
    const {poll}=await old.pool.admit({hostId:'host-one',projectId:'project-one',threadId:'one'});
    old.chat('one');
    // It never said that it can stop when asked.
    await poll();
    await old.disable();old.pool.advance(11_000);
    expect(await old.send('one','second')).toBe('queued');
    // BB has stopped the chat, but the process is still there. It is not stopped again and again.
    await vi.waitFor(async()=>expect((await header(old)).autoMove).toEqual({because:'closed',blocked:'launcher'}),4_500);
    for(let round=0;round<5;round++){await old.recheck();await settle();}
    expect(old.stops).toEqual(['one']);
    expect(old.waiting('one')).toEqual([['second','Аккаунт чата закрыт, старый процесс чата ещё открыт / The account of this chat is closed, an old process of the chat is still open']]);
    for(const f of [alone,old]){
      expect(await moves(f)).toEqual([]);
      expect(f.retry).not.toHaveBeenCalled();
      expect(f.chat('one').status).toBe('idle');
    }
  },15_000);
  it('stays when the switch of the owner is off, as before',async()=>{
    const f=await pool({on:false});
    await f.send('one','first');await f.disable();f.pool.advance(HOUR);
    expect(await f.send('one','second')).toBe('queued');
    expect(f.waiting('one')).toEqual([['second',CLOSED_REASON]]);
    expect(await header(f)).not.toHaveProperty('autoMove');
    expect((await f.list())[0]).not.toHaveProperty('autoMove');
    expect(await f.count()).toEqual({[EXECUTOR.accountId]:1});
    await f.recheck();await settle();
    expect(await moves(f)).toEqual([]);
    // The owner turns it on: the message needs no other push.
    await f.cli('config','set','pinnedFailover','true');await f.recheck();
    await delivered(f,['first',EXECUTOR],['second',OTHER]);
  });
  it('goes where the owner sends it when both happen at once',async()=>{
    const f=await pool({executors:[EXECUTOR,OTHER,THIRD]});
    await f.send('one','first');await f.disable();f.pool.advance(11_000);
    expect(await f.send('one','second')).toBe('queued');
    expect(f.waiting('one')).toEqual([['second',MOVING_REASON]]);
    const moved=await f.move('one',THIRD.accountId).then(()=>true,()=>false);
    await vi.waitFor(()=>expect(f.chat('one').delivered).toHaveLength(2),4_000);await settle();
    // Whoever is first moves it, and the other one changes nothing.
    expect(f.chat('one').delivered[1]).toBe(`second @ ${moved?THIRD.id:OTHER.id}`);
    expect(await moves(f)).toHaveLength(moved?0:1);
    expect(f.retry).not.toHaveBeenCalled();
  });
  it('ends its move after a restart that came between the move and the stop of the old process',async()=>{
    const f=await pool();
    await f.send('one','first');await cap(f,40);
    f.failStop();
    expect(await f.send('one','second')).toBe('queued');
    await vi.waitFor(async()=>expect(await moves(f)).toHaveLength(1),4_000);
    expect(f.stops).toEqual([]);
    await f.restart();
    await f.recheck();
    await delivered(f,['first',EXECUTOR],['second',OTHER]);
    expect(f.stops).toEqual(['one']);
    expect(f.hints.at(-1)).toEqual(['second',movedChatHint('quota')]);
    expect(await moves(f)).toHaveLength(1);
  });
});

describe('a turn that was refused before it started',()=>{
  const refusal='Command turn.submit failed: AGY session-refused reason=quota-reserved';
  it.each(['closed','quota'])('is repeated once on the new account: %s',async because=>{
    const f=await pool();
    await f.send('one','first');
    if(because==='closed'){await f.disable();f.pool.advance(11_000);}else await cap(f,40);
    expect(await f.past('one','lost')).toBe('failed');
    if(because==='quota'){
      // The words of the launcher, as BB keeps them.
      f.chat('one').rows.at(-1)!.data.detail=refusal;
      await f.start();
    }
    await f.send('one','later');
    await delivered(f,['first',EXECUTOR],['lost',OTHER],['later',OTHER]);
    await f.enable();await f.start();await settle();
    expect(f.retry).toHaveBeenCalledTimes(1);
    expect(f.retry.mock.calls[0]![0]).toMatchObject({reason:MOVED_REASON});
    expect(await moves(f)).toEqual([['one',EXECUTOR.accountId,OTHER.accountId,because]]);
  });
  it('waits for its time and is not forgotten when no account takes it at first',async()=>{
    const f=await pool();
    await f.send('one','first');await f.disable();await f.disable(OTHER.accountId);f.pool.advance(MINUTE);
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    expect(await f.past('one','lost')).toBe('failed');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.retry).not.toHaveBeenCalled();
    await f.enable(OTHER.accountId);
    for(let round=0;round<4;round++){f.pool.advance(MINUTE);await vi.advanceTimersByTimeAsync(MINUTE);}
    vi.useRealTimers();
    await delivered(f,['first',EXECUTOR],['lost',OTHER]);
    expect(f.retry).toHaveBeenCalledTimes(1);
  });
  it('is not one that Google ended half way: only the next message moves the chat',async()=>{
    const f=await pool();
    await f.send('one','first');await cap(f,40);
    await f.past('one','half');
    f.chat('one').rows.at(-1)!.data.detail='You have exhausted your capacity on this model. quota-exhausted';
    await f.start();await settle();
    expect(f.retry).not.toHaveBeenCalled();
    expect(await moves(f)).toEqual([]);
    await f.send('one','next');
    await delivered(f,['first',EXECUTOR],['next',OTHER]);
    expect(f.retry).not.toHaveBeenCalled();
  });
});

it('every reason in the queue is in two languages and fits the limit of BB',()=>{
  const all:NativeAutoMove[]=(['closed','quota','schedule'] as const).flatMap(because=>[{because,to:{}},{because,to:{},at:1},
    ...(['no-target','launcher','unconfirmed','cooldown'] as const).flatMap(blocked=>[{because,blocked}]),
    ...(['no-target','cooldown'] as const).map(blocked=>({because,blocked,until:Date.UTC(2026,11,31,23,59)}))]);
  for(const text of all.map(moveReason)){
    expect(text).toMatch(/^[А-Я][^/]+ \/ [A-Z][^/]+$/);
    expect(text.length).toBeLessThanOrEqual(200);
  }
});
