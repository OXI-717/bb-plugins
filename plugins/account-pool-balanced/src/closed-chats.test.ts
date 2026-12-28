import {makeMessageDispatchHookContext} from '@get-bb/plugin-sdk/testing';
import {describe,expect,it,vi} from 'vitest';
import {CLOSED_REASON,REPEAT_REASON,UNSURE_REASON} from './closed-chats.js';
import {bb,OTHER} from './closed-chats-test-fixture.js';
import {EXECUTOR} from './native-owner-test-fixture.js';
import {MOVED_CHAT_HINT} from './moved-chat-hint.js';

/** Gives what must not happen the time to happen. */
const settle=()=>new Promise(resolve=>setTimeout(resolve,50));

describe('a message to a chat whose account is closed',()=>{
  it('waits with the reason and goes out by itself once the account is on again',async()=>{
    const f=await bb();
    expect(await f.send('one','first')).toBe('sent');
    await f.disable();
    expect(await f.send('one','second')).toBe('queued');
    expect(await f.send('one','third')).toBe('queued');
    expect(f.waiting('one')).toEqual([['second',CLOSED_REASON],['third',CLOSED_REASON]]);
    expect(f.chat('one').status).toBe('idle');
    await f.enable();
    await vi.waitFor(()=>expect(f.chat('one').delivered).toEqual(['first','second','third'].map(text=>`${text} @ ${EXECUTOR.id}`)),3_000);
    expect(f.waiting('one')).toEqual([]);
  });
  it('goes out on the new account after the owner moved the chat, and never before',async()=>{
    const f=await bb();
    await f.send('one','first');await f.disable();await f.send('one','second');
    await f.recheck();await settle();
    expect(f.chat('one').delivered).toHaveLength(1);
    await f.move('one');
    await vi.waitFor(()=>expect(f.chat('one').delivered).toEqual([`first @ ${EXECUTOR.id}`,`second @ ${OTHER.id}`]),3_000);
  });
  it('waits also when the account no longer serves the project, until it does again',async()=>{
    const f=await bb();
    await f.send('one','first');
    const projects=(rules:object[])=>f.cli('account','projects',EXECUTOR.accountId,JSON.stringify({onlySelected:true,rules}));
    expect((await projects([{projectId:'project-two',role:'inherit'}])).exitCode).toBe(0);
    expect(await f.send('one','second')).toBe('queued');
    expect(f.waiting('one')).toEqual([['second',CLOSED_REASON]]);
    await projects([{projectId:'project-one',role:'inherit'}]);
    await vi.waitFor(()=>expect(f.chat('one').delivered).toHaveLength(2),3_000);
  });
  it('is not held for a new chat, an open account, a bypassed chat or another provider',async()=>{
    const f=await bb();
    await f.send('one','first');await f.disable();
    expect(await f.send('new','first')).toBe('sent');
    expect(f.chat('new').delivered).toEqual([`first @ ${OTHER.id}`]);
    const hook=f.pool.host.harness.registrations.hooks['message.dispatch']!;
    const ask=(providerId:string,attempt:'start-turn'|'join-turn'='start-turn')=>hook(makeMessageDispatchHookContext({thread:{id:'one',status:'idle'},project:{id:'project-one'},
      host:{id:'host-one'},requestedExecution:{providerId},attempt} as never));
    expect(await ask('claude-code')).toEqual({action:'proceed'});
    // It joins an answer that goes on where it began.
    expect(await ask('acp-agy','join-turn')).toEqual({action:'proceed'});
    expect(await ask('acp-agy')).toMatchObject({action:'wait'});
    await f.cli('bypass','one');
    expect(await ask('acp-agy')).toEqual({action:'proceed'});
  });
  it('waits through a restart of the plugin',async()=>{
    const f=await bb();
    await f.send('one','first');await f.disable();await f.send('one','second');
    await f.restart();
    await f.start();
    expect(f.waiting('one')).toEqual([['second',CLOSED_REASON]]);
    await f.enable();
    await vi.waitFor(()=>expect(f.chat('one').delivered).toHaveLength(2),3_000);
  });
  it('is not lost when it was due while the plugin was being updated',async()=>{
    const f=await bb({executors:[EXECUTOR]});
    await f.send('one','first');await f.disable();
    f.blind('one','second');
    await f.restart();
    await vi.waitFor(()=>expect(f.waiting('one')).toEqual([['second',CLOSED_REASON]]),3_000);
    await f.enable();
    await vi.waitFor(()=>expect(f.chat('one').delivered).toEqual([`first @ ${EXECUTOR.id}`,`second @ ${EXECUTOR.id}`]),3_000);
    expect(f.retry).toHaveBeenCalledTimes(1);
  });
  it('is kept while the state of its account cannot be read',async()=>{
    const f=await bb();
    await f.send('one','first');
    const {kv}=f.pool.host.bb.storage,get=kv.get.bind(kv);
    let broken=true;
    kv.get=(async(key:string)=>{if(broken&&key.endsWith(':one'))throw Error('Storage is busy');return get(key);}) as typeof kv.get;
    expect(await f.send('one','second')).toBe('queued');
    expect(f.waiting('one')).toEqual([['second',UNSURE_REASON]]);
    broken=false;
    await f.recheck();
    expect(f.chat('one').delivered).toHaveLength(2);
  });
  it('leaves the refusal as it was for a client that starts without the queue of BB',async()=>{
    const f=await bb();
    await f.send('one','first');await f.disable();
    expect(await f.past('one','second')).toBe('failed');
    expect(f.failure('one')).toContain('httpStatus=403 code=native-chat-account-unavailable');
  });
});

describe('a turn that a closed account has refused',()=>{
  async function refused(by?:string){
    const f=await bb();
    await f.send('one','first');await f.disable();await f.past('one','lost',by);
    expect(f.chat('one').status).toBe('error');
    return f;
  }
  it('is repeated once after the account is on again, before what waited behind it',async()=>{
    const f=await refused();
    expect(await f.send('one','later')).toBe('queued');
    await f.enable();
    await vi.waitFor(()=>expect(f.chat('one').delivered).toEqual(['first','lost','later'].map(text=>`${text} @ ${EXECUTOR.id}`)),3_000);
    await f.disable();await f.enable();await f.recheck();await settle();
    expect(f.retry).toHaveBeenCalledTimes(1);
    expect(f.retry.mock.calls[0]![0]).toMatchObject({threadId:'one',reason:REPEAT_REASON});
    // The bridge of BB keeps the refused launch until the chat is stopped.
    expect(f.stops).toContain('one');
    expect(f.chat('one').delivered).toHaveLength(3);
  });
  it('is repeated once on the new account after a move',async()=>{
    const f=await refused();
    await f.move('one');
    await vi.waitFor(()=>expect(f.chat('one').delivered).toEqual([`first @ ${EXECUTOR.id}`,`lost @ ${OTHER.id}`]),3_000);
    await f.enable();await settle();
    expect(f.retry).toHaveBeenCalledTimes(1);
  });
  it('is found after a restart, also when the account was opened just before it',async()=>{
    const f=await refused();
    f.silence(true);
    await f.enable();await settle();
    expect(f.retry).not.toHaveBeenCalled();
    f.silence(false);
    await f.restart();
    // Its other messages wait for it, whoever sends them first.
    const started=f.start();
    await started;
    expect(f.chat('one').delivered).toEqual([`first @ ${EXECUTOR.id}`,`lost @ ${EXECUTOR.id}`]);
    await f.start();
    expect(f.retry).toHaveBeenCalledTimes(1);
  });
  it('is looked for again when BB does not answer, and the messages behind it wait',async()=>{
    const f=await refused();
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    f.silence(true);
    await f.enable();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await f.send('one','later')).toBe('queued');
    // Another change must not make it forget the first one.
    await f.disable(OTHER.accountId);
    await vi.advanceTimersByTimeAsync(2_000);
    f.silence(false);f.failStop();
    for(let round=0;round<3;round++)await vi.advanceTimersByTimeAsync(32_000);
    vi.useRealTimers();
    await vi.waitFor(()=>expect(f.chat('one').delivered.map(text=>text.split(' ')[0])).toEqual(['first','lost','later']),3_000);
    expect(f.retry).toHaveBeenCalledTimes(1);
  });
  it('keeps its place when another account changes before the interrupted repeat is tried again',async()=>{
    const f=await refused();
    f.failStop();
    await f.enable();await settle();
    expect(f.retry).not.toHaveBeenCalled();
    await f.send('one','later');
    await f.disable(OTHER.accountId);
    await vi.waitFor(()=>expect(f.chat('one').delivered.map(text=>text.split(' ')[0])).toEqual(['first','lost','later']),5_000);
    expect(f.retry).toHaveBeenCalledTimes(1);
  });
  it('is left alone when it is not lost: other accounts, a newer turn, a person who stopped it, an automation',async()=>{
    const f=await refused();
    // Another account changes: this chat is still closed, or was forgotten long ago.
    await f.disable(OTHER.accountId);await f.enable(OTHER.accountId);await settle();
    expect(f.retry).not.toHaveBeenCalled();
    f.chat('one').rows.push({type:'system/thread/interrupted',seq:1_000,createdAt:Date.now(),data:{}});
    await f.enable();await settle();
    expect(f.retry).not.toHaveBeenCalled();
    const automated=await refused('automations');
    await automated.enable();await settle();
    expect(automated.retry).not.toHaveBeenCalled();
    const other=await refused();
    other.chat('one').rows.at(-1)!.data.detail='exited unexpectedly (code 1)';
    await other.enable();await settle();
    expect(other.retry).not.toHaveBeenCalled();
  });
});

describe('a refused turn that must not be repeated',()=>{
  const HOUR=3_600_000,texts=(f:Awaited<ReturnType<typeof bb>>)=>f.chat('one').delivered.map(text=>text.split(' ')[0]);
  async function refused(ageMs=0){
    const f=await bb();
    await f.send('one','first');await f.disable();await f.past('one','lost');
    f.age('one',ageMs);
    return f;
  }
  for(const [name,open] of [
    ['the account is switched on',f=>f.enable()],
    ['the chat is moved',f=>f.move('one')],
    ['the plugin starts',async f=>{f.silence(true);await f.enable();await settle();f.silence(false);await f.restart();await f.start();}],
  ] as Array<[string,(f:Awaited<ReturnType<typeof bb>>)=>Promise<unknown>]>){
    it(`is one of more than 24 hours ago when ${name}; what waits in the queue goes out`,async()=>{
      const f=await refused(25*HOUR);
      expect(await f.providerRetry('one')).toBe('queued');
      expect(await f.send('one','later')).toBe('queued');
      await open(f);
      await vi.waitFor(()=>expect(texts(f)).toEqual(['first','later']),4_000);
      await settle();
      expect(f.retry).not.toHaveBeenCalled();
      expect(f.waiting('one')).toEqual([]);
    });
    it(`is repeated when it was refused 23 hours ago and ${name}`,async()=>{
      const f=await refused(23*HOUR);
      await open(f);
      await vi.waitFor(()=>expect(texts(f)).toEqual(['first','lost']),4_000);
    });
  }
  it('is one the owner has declined: not at the move, not after another change, not after a restart',async()=>{
    const f=await refused();
    expect(await f.providerRetry('one')).toBe('queued');
    await f.move('one',OTHER.accountId,EXECUTOR.accountId,{repeatFailedTurn:false});
    await vi.waitFor(()=>expect(f.waiting('one')).toEqual([]),4_000);
    await f.enable();await f.disable(OTHER.accountId);await f.enable(OTHER.accountId);await settle();
    await f.restart();await f.start();
    expect(texts(f)).toEqual(['first']);
    expect(f.retry).not.toHaveBeenCalled();
    await f.send('one','new');
    expect(texts(f)).toEqual(['first','new']);
  });
  it('is not sent either when BB queues it only after the change',async()=>{
    const declined=await refused();
    await declined.move('one',OTHER.accountId,EXECUTOR.accountId,{repeatFailedTurn:false});
    const old=await refused(25*HOUR);
    await old.enable();await settle();
    for(const f of [declined,old]){
      for(const reason of ['Provider unavailable','Temporary connection failure. Retry 1/3.'])
        expect(await f.providerRetry('one',reason)).toBe('rejected');
      expect(texts(f)).toEqual(['first']);
    }
  });
  it('leaves its place to the messages that wait behind it',async()=>{
    const f=await refused();
    await f.send('one','later');
    await f.move('one',OTHER.accountId,EXECUTOR.accountId,{repeatFailedTurn:false});
    await vi.waitFor(()=>expect(f.chat('one').delivered).toEqual([`first @ ${EXECUTOR.id}`,`later @ ${OTHER.id}`]),4_000);
    expect(f.retry).not.toHaveBeenCalled();
  });
  it('is repeated after all when the move did not happen, and when the owner agreed to it',async()=>{
    const f=await refused();
    await expect(f.move('one','unknown',EXECUTOR.accountId,{repeatFailedTurn:false})).rejects.toThrow();
    await f.enable();
    await vi.waitFor(()=>expect(texts(f)).toEqual(['first','lost']),4_000);
    const agreed=await refused();
    await agreed.move('one',OTHER.accountId,EXECUTOR.accountId,{repeatFailedTurn:true});
    await vi.waitFor(()=>expect(texts(agreed)).toEqual(['first','lost']),4_000);
  });
  it('keeps the chat where it is when BB cannot say which turn that was',async()=>{
    const f=await refused();
    f.hideLog(true);
    await expect(f.move('one',OTHER.accountId,EXECUTOR.accountId,{repeatFailedTurn:false})).rejects.toThrow('BB does not answer');
    f.hideLog(false);
    expect((await f.list()).map(chat=>chat.id)).toEqual(['one']);
  });
  it('is named to the page only while Pooler would repeat it',async()=>{
    const f=await refused();
    expect(await f.list()).toMatchObject([{id:'one',refusedTurn:true}]);
    expect((await f.choices('one')).refusedTurn).toBe(true);
    f.age('one',25*HOUR);
    expect((await f.list())[0]).not.toHaveProperty('refusedTurn');
    expect(await f.choices('one')).not.toHaveProperty('refusedTurn');
    const declined=await refused();
    await declined.move('one',OTHER.accountId,EXECUTOR.accountId,{repeatFailedTurn:false});
    expect((await declined.list(OTHER.accountId))[0]).not.toHaveProperty('refusedTurn');
    const other=await bb();
    await other.send('one','first');
    expect((await other.list())[0]).not.toHaveProperty('refusedTurn');
  });
});

describe('the header of a chat whose account is closed',()=>{
  const header=async(f:Awaited<ReturnType<typeof bb>>)=>{
    const {native}=await f.pool.client('thread.account',{threadId:'one'}) as {native:{closed?:string;account:{label:string}}};
    const choices=await f.choices('one') as {closed?:string;currentAccountId:string;accounts:Array<{accountId:string}>};
    expect(choices.closed).toBe(native.closed);
    return [native.account.label,native.closed,choices.currentAccountId,choices.accounts.map(account=>account.accountId)];
  };
  it('says so until the account is on again or the chat has been moved, also after a restart',async()=>{
    const f=await bb();
    await f.send('one','first');
    const open=[EXECUTOR.label,undefined,EXECUTOR.accountId,[EXECUTOR.accountId,OTHER.accountId]];
    expect(await header(f)).toEqual(open);
    await f.disable();
    const off=[EXECUTOR.label,'off',EXECUTOR.accountId,[OTHER.accountId]];
    expect(await header(f)).toEqual(off);
    await f.restart();
    expect(await header(f)).toEqual(off);
    await f.enable();
    expect(await header(f)).toEqual(open);
    await f.disable();
    expect(await f.move('one')).not.toHaveProperty('closed');
    expect(await header(f)).toEqual([OTHER.label,undefined,OTHER.accountId,[OTHER.accountId]]);
  });
  it('tells an account that is on but does not serve the project from one that is off',async()=>{
    const f=await bb();
    await f.send('one','first');
    await f.cli('account','projects',EXECUTOR.accountId,JSON.stringify({onlySelected:true,rules:[{projectId:'project-two',role:'inherit'}]}));
    expect((await header(f))[1]).toBe('denied');
    await f.disable();
    expect((await header(f))[1]).toBe('off');
  });
});

describe('the chats of one account',()=>{
  it('are listed with their names, their state and the accounts they can go to, without archived ones',async()=>{
    const f=await bb();
    for(const id of ['one','two','three','gone'])await f.send(id,'first');
    f.chat('two').title=null;f.chat('gone').archivedAt=1;
    expect((await f.list()).map(chat=>[chat.id,chat.closed])).toEqual(expect.arrayContaining([['one',false],['two',false],['three',false]]));
    await f.disable();
    await f.send('one','second');await f.past('two','second');
    const chats=await f.list();
    expect(chats).toHaveLength(3);
    const byId=(id:string)=>chats.find(chat=>chat.id===id);
    expect(byId('one')).toMatchObject({accountId:EXECUTOR.accountId,title:'Chat one',project:'Example project',state:'idle',queued:1,closed:true,choices:[{accountId:OTHER.accountId}]});
    expect(byId('two')).toMatchObject({title:null,state:'failed',queued:0,closed:true});
    expect(await f.list(OTHER.accountId)).toEqual([]);
    await f.move('one');
    await vi.waitFor(async()=>expect((await f.list(OTHER.accountId)).map(chat=>chat.id)).toEqual(['one']));
    expect(await f.pool.client('native.accountChats',{accountId:'unknown'})).toBeNull();
  });
  it('are counted for all accounts with one look at BB, as the card lists them',async()=>{
    const f=await bb();
    for(const id of ['one','two','three','gone'])await f.send(id,'first');
    f.chat('gone').archivedAt=1;
    expect(await f.count()).toEqual({});
    await f.disable();await f.disable(OTHER.accountId);
    const {calls}=f.pool.host.harness.sdk,before=calls.length;
    expect(await f.count()).toEqual({[EXECUTOR.accountId]:3});
    expect(calls.slice(before).map(call=>call.path)).toEqual(['threads.list']);
    expect((await f.list()).filter(chat=>chat.closed)).toHaveLength(3);
    await f.enable(OTHER.accountId);await f.move('one');
    expect(await f.count()).toEqual({[EXECUTOR.accountId]:2});
    await f.enable();
    expect(await f.count()).toEqual({});
  });
  it('are printed when the account is switched off, and can be read as JSON',async()=>{
    const f=await bb();
    expect((await f.disable()).stdout).toBe(`Disabled ${EXECUTOR.accountId}.\n`);
    await f.enable();
    await f.send('one','first');
    const {stdout}=await f.disable();
    expect(stdout).toContain(`Disabled ${EXECUTOR.accountId}.\nChats waiting for a closed account: 1.`);
    expect(stdout).toContain('one  Chat one · idle');
    for(const args of [[EXECUTOR.accountId],[]])
      expect(JSON.parse((await f.cli('account','chats',...args,'--json')).stdout!)).toMatchObject({waiting:1,chats:[{id:'one',accountId:EXECUTOR.accountId,state:'idle'}]});
    expect(JSON.parse((await f.cli('account','chats',OTHER.accountId,'--json')).stdout!)).toEqual({waiting:0,chats:[]});
    expect((await f.cli('account','chats','unknown')).exitCode).toBe(1);
    f.silence(true);
    await f.enable();
    expect(await f.disable()).toMatchObject({exitCode:0,stdout:expect.stringContaining('could not be listed')});
  });
  it('lose a process that only waits, although a message is held in the queue',async()=>{
    const f=await bb();
    const {token,leaseId}=await f.pool.admit({hostId:'host-one',projectId:'project-one',threadId:'one'});
    const poll=async()=>(await f.pool.host.harness.behavior.fetchHttp('POST','/native/agy',{headers:{'x-bb-account-pool-token':token,'x-bb-native-stop-if-idle':'1'},
      body:JSON.stringify({action:'poll',leaseId})})).json() as Promise<{state:string;stopIfIdle?:boolean}>;
    f.chat('one').status='active';
    await poll();
    await f.disable();
    expect((await poll()).stopIfIdle).toBeUndefined();
    f.chat('one').status='idle';
    expect(await f.send('one','later')).toBe('queued');
    expect(await poll()).toMatchObject({state:'active',stopIfIdle:true});
  });
  it('say why a chat cannot be moved now, and move it once its answer has ended',async()=>{
    const f=await bb();
    f.chat('one').status='active';
    // A launcher that never said that it can stop when asked.
    const {poll,end}=await f.pool.admit({hostId:'host-one',projectId:'project-one',threadId:'one'});
    await poll();
    await f.disable();
    expect(await f.list()).toMatchObject([{id:'one',closed:true,choices:[{accountId:OTHER.accountId,blocked:'launcher'}]}]);
    await expect(f.move('one')).rejects.toThrow('native-chat-launcher-outdated');
    // The answer goes on, and the refused order leaves nothing behind that would end the process later.
    expect(f.stops).toEqual([]);
    expect(await (await poll()).json()).toMatchObject({state:'active'});
    f.chat('one').status='idle';
    await f.pool.host.harness.behavior.emitThreadEvent('thread.idle',{thread:f.thread('one'),lastAssistantText:null} as never);
    expect(f.stops).toEqual([]);
    // No answer runs: the window and the card offer the move, for one chat and for all.
    expect((await f.list())[0]!.choices).toEqual([expect.not.objectContaining({blocked:expect.anything()})]);
    expect((await f.choices('one') as {accounts:object[]}).accounts).toEqual([expect.not.objectContaining({blocked:expect.anything()})]);
    // BB has stopped the chat, but the process is still there.
    await expect(f.move('one')).rejects.toThrow('native-chat-launcher-outdated');
    expect(f.stops).toEqual(['one']);
    expect((await f.list())[0]).toMatchObject({accountId:EXECUTOR.accountId});
    f.whenStopped(end);
    await f.move('one');
    expect(await f.send('one','next')).toBe('sent');
    expect(f.chat('one').delivered).toEqual([`next @ ${OTHER.id}`]);
  });
});

describe('the agent of a moved chat',()=>{
  it('is told once that it remembers nothing, also after a restart of the plugin',async()=>{
    const f=await bb();
    await f.send('one','first');await f.send('two','first');await f.disable();await f.send('one','second');
    await f.move('one');
    await vi.waitFor(()=>expect(f.chat('one').delivered).toHaveLength(2),3_000);
    await f.send('one','third');
    // Moved without a message; the first one comes after the restart.
    await f.move('two');await f.restart();
    await f.send('two','second');await f.send('two','third');await f.send('new','first');
    expect(f.hints).toEqual([['first',null],['first',null],['second',MOVED_CHAT_HINT],['third',null],['second',MOVED_CHAT_HINT],['third',null],['first',null]]);
    expect(MOVED_CHAT_HINT.length).toBeLessThan(4_096);
  });
  it('is told also when the first message after a restart goes past the pool',async()=>{
    const f=await bb();
    await f.send('one','first');await f.move('one');await f.restart();
    await f.past('one','second');await f.past('one','third');
    expect(f.hints.map(([,hint])=>hint)).toEqual([null,MOVED_CHAT_HINT,null]);
  });
  it('is told nothing when the chat went back to its history, or only waited',async()=>{
    const f=await bb();
    await f.send('one','first');
    await f.move('one');await f.move('one',EXECUTOR.accountId,OTHER.accountId);
    await f.send('one','second');
    await f.disable();await f.send('one','third');await f.enable();
    await vi.waitFor(()=>expect(f.chat('one').delivered).toHaveLength(3),3_000);
    expect(f.hints.map(([,hint])=>hint)).toEqual([null,null,null]);
  });
});
