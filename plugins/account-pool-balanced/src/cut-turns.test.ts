import {makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {describe,expect,it,vi} from 'vitest';
import {bb,OTHER} from './closed-chats-test-fixture.js';
import {CONTINUATION,CONTINUE_WITHIN_MS,isCut,neverReached} from './cut-turns.js';
import {EXECUTOR} from './native-owner-test-fixture.js';

const SECOND=1_000,MINUTE=60*SECOND;
const poll=(attempt:number,budget:number,age:number,result='transport-timeout')=>
  `Pooler admission phase=poll attempt=${attempt} request=11111111-2222-4333-8444-555555555555 budgetMs=${budget} lastPollAgeMs=${age} class=${result}`;
const GAVE_UP='Pooler active admission poll failed: Pooler admission response timed out';
/** As BB 0.52 has recorded them; only the identifiers are made up. */
const CUT=`ACP agent "agy-managed acp" exited unexpectedly (code 70): Native stop ms=1218 sigkill=no\n${poll(1,7568,10016)}\n${poll(2,40,17544)}\n${GAVE_UP}`;
const CUT_UNCONFIRMED=`ACP agent "agy-managed acp" exited unexpectedly (code 70): Native stop ms=3115 sigkill=no\nNative process stop unconfirmed; Pooler slot remains held\n${poll(1,10888,13751)}\n${poll(2,97,24542)}\n${GAVE_UP}`;
const RELEASE='Pooler admission phase=release attempt=1 request=11111111-2222-4333-8444-555555555555 budgetMs=5999 lastPollAgeMs=88818 class=transport-timeout';
const CUT_DIRECT=`ACP agent "agy-managed acp" exited unexpectedly (code 70): Native stop ms=118 sigkill=yes\nNative process stopped; Pooler release unconfirmed\n${poll(7,199,84699)}\n${RELEASE}\nAGY session-refused reason=poll-failed`;
const ACQUIRE=(result:string)=>`Pooler admission phase=acquire attempt=1 request=11111111-2222-4333-8444-555555555555 budgetMs=9983 lastPollAgeMs=none class=${result}`;
const NOT_REACHED=`ACP agent "agy-managed" exited (code 70, signal null): ${ACQUIRE('transport-timeout')}\nAGY session-refused reason=admission-timeout`;

describe('the report of the launcher',()=>{
  it.each([['on a machine with VPN',CUT],['with an unconfirmed stop',CUT_UNCONFIRMED],['on a direct machine',CUT_DIRECT],
    ['after a gateway without an answer',CUT.replace('class=transport-timeout','class=http httpStatus=502')]])('is a cut turn: %s',(_name,text)=>expect(isCut(text)).toBe(true));
  it.each([
    ['another code 70','ACP agent "agy-managed acp" exited unexpectedly (code 70): Native ACP read failed'],
    ['another exit code',CUT.replace('code 70','code 1')],
    ['a refused poll',CUT.replace('class=transport-timeout','class=refused-or-invalid')],
    ['a denied poll',CUT_DIRECT.replace('class=transport-timeout','class=http httpStatus=403')],
    ['a closed account',CUT.replace(GAVE_UP,`${GAVE_UP}: native-chat-account-unavailable`)],
    ['a pause of the machine',CUT.replace(GAVE_UP,'Pooler active admission poll failed: Pooler admission temporarily unavailable (HTTP 503: POOL_MAINTENANCE)')],
    ['a machine that Guard has blocked',CUT.replace(GAVE_UP,'Pooler active admission poll failed: native-guard-blocked')],
    ['a cancelled session','ACP agent "agy-managed acp" exited unexpectedly (code 70): Native stop ms=10 sigkill=no\nNative session cancelled'],
    ['a launch that did not reach Pooler',NOT_REACHED],
    ['the same words inside other text',`The log says: ${CUT}`],
    ['no stop of a running session',CUT.replace('Native stop ms=1218 sigkill=no\n','')],
  ])('is not a cut turn: %s',(_name,text)=>expect(isCut(text)).toBe(false));
  it('tells a launch without any answer from a refused one',()=>{
    expect(neverReached(NOT_REACHED)).toBe(true);
    for(const text of [CUT,NOT_REACHED.replace('transport-timeout','http httpStatus=403'),NOT_REACHED.replace('transport-timeout','refused-or-invalid'),'Not logged in'])expect(neverReached(text)).toBe(false);
  });
});

const release=(attempt:number,result:string)=>`Pooler admission phase=release attempt=${attempt} request=11111111-2222-4333-8444-555555555555 budgetMs=2518 lastPollAgeMs=none class=${result}`;
/** As BB has recorded it. The launcher keeps three failures, and those of the release have pushed out the polls. */
const PUSHED_OUT=`ACP agent "agy-managed acp" exited unexpectedly (code 70): Native stop ms=913 sigkill=no
Native process stopped; Pooler release unconfirmed
Pooler admission phase=release attempt=2 request=11111111-2222-4333-8444-555555555555 budgetMs=7598 lastPollAgeMs=none class=http httpStatus=503
Pooler admission phase=release attempt=3 request=11111111-2222-4333-8444-555555555555 budgetMs=2518 lastPollAgeMs=none class=transport-timeout
Pooler admission phase=release attempt=4 request=11111111-2222-4333-8444-555555555555 budgetMs=1012 lastPollAgeMs=none class=http httpStatus=403
Pooler active admission poll failed: Pooler admission response timed out`;
describe('the reason of the launcher',()=>{
  const report=(failures:string[],reason:string)=>['ACP agent "agy-managed acp" exited unexpectedly (code 70): Native stop ms=913 sigkill=no',...failures,reason].join('\n');
  const failed=(reason:string)=>`Pooler active admission poll failed: ${reason}`,http=(status:string)=>`Pooler admission temporarily unavailable (HTTP ${status})`;
  const NONE=[release(2,'http httpStatus=503'),release(3,'transport-timeout'),release(4,'http httpStatus=403')];
  const REPORTS:Array<[string,string[]]>=[['no poll',NONE],['one poll',[poll(4,97,24542),release(1,'transport-timeout'),release(2,'http httpStatus=403')]],
    ['two polls',[poll(3,3888,20751),poll(4,97,24542),release(1,'http httpStatus=403')]],['three polls',[poll(2,7888,16751),poll(3,3888,20751),poll(4,97,24542)]]];
  it('is taken as it was recorded, although no poll is left',()=>expect(isCut(PUSHED_OUT)).toBe(true));
  describe.each(REPORTS)('with %s in the report',(_name,failures)=>{
    it.each(['Pooler admission response timed out','Pooler admission transport failure (timeout)','Pooler admission transport failure (connection refused)',
      'Pooler admission transport failure (connection lost)',http('502'),http('503'),http('504'),http('503: plugin is being replaced'),
      http('503: native-guard-unavailable, Guard: timeout')])('is a lost connection: %s',reason=>expect(isCut(report(failures,failed(reason)))).toBe(true));
    it.each([http('408'),http('429'),http('500'),http('503: POOL_MAINTENANCE'),http('503: native-guard-unavailable, Guard: invalid_decision'),http('503: native-guard-unavailable'),
      http('503: native-guard-required'),http('503: native-storage-unavailable'),http('409: native-quota-exhausted, opens at 2026-12-30T20:00:00Z'),
      'Pooler admission refused (HTTP 403)','Pooler admission refused (HTTP 403: native-guard-blocked)','Pooler admission refused (HTTP 403: native-lease-denied)',
      'Pooler admission refused (HTTP 403: native-chat-account-unavailable)','Pooler admission refused (HTTP 409: native-chat-account-moved)','Pooler admission refused (HTTP 503: POOL_MAINTENANCE)',
      'Invalid Pooler admission response','Pooler redirect refused','Pooler admission unavailable; no fallback or replay','Pooler admission deadline expired',
      'Pooler admission deadline expired while queued: the machine is paused','Pooler admission response timed out: something new','','a new text'])
      ('is something else: %s',reason=>{expect(isCut(report(failures,failed(reason)))).toBe(false);expect(isCut(report(failures,reason))).toBe(false);});
    it.each(['Native session cancelled','Native admission poll unconfirmed','Native admission poll is no longer current','Native admission changed','AGY session-refused reason=other',
      'AGY session-refused reason=paused','AGY session-refused reason=account-disabled','AGY session-refused reason=guard-denied','AGY session-refused reason=admission-timeout'])
      ('is something else: %s',reason=>expect(isCut(report(failures,reason))).toBe(false));
    it('is a lost connection when no time was left for another poll',()=>expect(isCut(report(failures,'Pooler active admission poll ran out of time'))).toBe(true));
    it('is a lost connection when a server names only the poll',()=>expect(isCut(report(failures,'AGY session-refused reason=poll-failed'))).toBe(true));
    it.each(['DNS failure','TLS failure','transport error'])('is a lost connection without a route: %s',kind=>{
      const polls=failures.map((line,index)=>/phase=poll/.test(line)&&!/phase=poll/.test(failures[index+1]??'')?line.replace(/class=.*/,'class=refused-or-invalid'):line);
      expect(isCut(report(polls,`Pooler admission transport failure (${kind})`))).toBe(true);
    });
  });
  it('is not guessed when a server names only the poll and the report does not show that nobody answered',()=>{
    const named='AGY session-refused reason=poll-failed';
    for(const failures of [[],[release(1,'http httpStatus=403')],[poll(1,9000,4000,'http httpStatus=403')],[poll(1,9000,4000,'refused-or-invalid')],
      [poll(1,9000,4000,'refused-or-invalid'),release(1,'transport-timeout'),release(2,'http httpStatus=403')],
      [release(1,'http httpStatus=403'),release(2,'transport-timeout'),release(3,'transport-timeout')]])expect(isCut(report(failures,named))).toBe(false);
  });
  it('is no cut turn when the next message of a waiting process has not been admitted',()=>{
    for(const kind of ['DNS failure','TLS failure','transport error'])
      expect(isCut(report([ACQUIRE('transport-or-transient'),ACQUIRE('transport-or-transient')],`Pooler admission transport failure (${kind})`))).toBe(false);
  });
  it('needs the stop of a running process, also when its end is not known',()=>{
    expect(isCut(PUSHED_OUT.replace('sigkill=no','sigkill=unknown'))).toBe(true);
    expect(isCut(PUSHED_OUT.replace('Native stop ms=913 sigkill=no\n',''))).toBe(false);
    expect(isCut(PUSHED_OUT.replace('code 70','code 1'))).toBe(false);
  });
});

/** A chat whose running turn the launcher has ended. */
async function cut(detail=CUT,options:{kept?:boolean;told?:boolean}={},by?:string){
  const f=await bb();
  f.long.add('one');
  await f.send('one','first',by);
  const release=await f.breakOff('one',detail,options);
  return {...f,release,sent:()=>f.sendMessage.mock.calls.length,
    /** Pooler does not get an answer about the machine. */
    offline:(value:boolean)=>{f.host().harness.sdk.stub('hosts.get',(async({hostId}:{hostId:string})=>{if(value)throw Error('Host is not connected');return makeHostResponse({id:hostId,name:'One'});}) as never);}};
}
const FIRST=`first @ ${EXECUTOR.id}`,GOES_ON=`${CONTINUATION} @ ${EXECUTOR.id}`;

describe('a turn that the launcher has cut off',()=>{
  it('goes on in the same session with a text of its own, and the first message is not sent again',async()=>{
    const f=await cut();
    await f.pass(5*SECOND);
    expect(f.sent()).toBe(0);
    await f.pass(6*SECOND);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
    expect(f.sendMessage.mock.calls[0]![0]).toEqual({threadId:'one',mode:'start',input:[{type:'text',text:CONTINUATION,mentions:[],visibility:'agent-only'}]});
    expect(f.retry).not.toHaveBeenCalled();
    expect(f.chat('one').status).toBe('active');
    expect(f.logs()).toContain('(1/3)');
  });
  it('tells the agent that the command may have run already',()=>{
    expect(CONTINUATION).toMatch(/прерван обрывом связи[\s\S]*Не запускай её повторно вслепую[\s\S]*проверь состояние[\s\S]*продолжай/);
    expect(CONTINUATION).toMatch(/cut off by a lost connection[\s\S]*Do not run it again blindly[\s\S]*check the state/);
  });
  it.each([['a closed account','agy: httpStatus=403 code=native-lease-denied'],['a sign-in','Not logged in'],['a launch that did not reach Pooler',NOT_REACHED]])('leaves other failures alone: %s',async(_name,detail)=>{
    const f=await cut(detail);
    await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
  });
});

describe('the admission of the machine',()=>{
  it('comes first: nothing is sent while the machine does not answer',async()=>{
    const f=await cut();
    f.offline(true);
    await f.pass(11*SECOND);await f.pass(MINUTE);await f.pass(5*MINUTE);
    expect(f.sent()).toBe(0);
    f.offline(false);
    await f.pass(MINUTE);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  it('needs the confirmed end of the old process',async()=>{
    const f=await cut(CUT_UNCONFIRMED,{kept:true});
    await f.pass(11*SECOND);await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
    await f.release();
    await f.pass(MINUTE);
    expect(f.sent()).toBe(1);
  });
  it('is not given by an account that is switched off',async()=>{
    const f=await cut();
    await f.disable();await f.disable(OTHER.accountId);
    await f.pass(11*SECOND);await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
    await f.enable();
    await f.pass(MINUTE);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  it('is of no use after a move: the other account has no memory of the work',async()=>{
    const f=await cut();
    await f.disable();await f.move('one');
    await f.pass(11*SECOND);await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
  });
  it('comes too late after six hours',async()=>{
    const f=await cut();
    f.offline(true);await f.pass(11*SECOND);f.offline(false);
    await f.pass(CONTINUE_WITHIN_MS);
    expect(f.sent()).toBe(0);
    expect(f.logs()).toContain('6 hours');
  });
});

describe('the limit',()=>{
  it('is three continuations for one message, each after a longer wait',async()=>{
    const f=await cut();
    for(const [index,wait] of [11*SECOND,2*MINUTE+SECOND,10*MINUTE+SECOND].entries()){
      await f.pass(wait-5*SECOND);
      expect(f.sent()).toBe(index);
      await f.pass(6*SECOND);
      expect(f.sent()).toBe(index+1);
      await f.breakOff('one',CUT);
    }
    await f.pass(30*MINUTE);
    expect(f.sent()).toBe(3);
    expect(f.logs()).toContain('after 3 continuations');
    // A new message of a person begins anew.
    await f.send('one','second');await f.breakOff('one',CUT);
    await f.pass(11*SECOND);
    expect(f.sent()).toBe(4);
  });
  it('counts on when a person has repeated the turn',async()=>{
    const f=await cut();
    await f.pass(11*SECOND);await f.breakOff('one',CUT);
    const last=f.chat('one').rows.filter(row=>row.type==='client/turn/requested').at(-1)!;
    await f.launch('one',{id:'by-hand',text:'Please continue.',retryOf:last.data.requestId as string,reason:'Manual'});
    await f.breakOff('one',CUT);
    await f.pass(11*SECOND);
    expect(f.sent()).toBe(1);
    await f.pass(2*MINUTE);
    expect(f.sent()).toBe(2);
    expect(f.logs()).toContain('(2/3)');
  });
  it('includes a continuation that did not reach Pooler',async()=>{
    const f=await cut();
    await f.pass(11*SECOND);await f.breakOff('one',NOT_REACHED);
    await f.pass(2*MINUTE+SECOND);
    expect(f.sent()).toBe(2);
    expect(f.logs()).toContain('(2/3)');
  });
});

describe('a person comes first',()=>{
  it('who has written',async()=>{
    const f=await cut();
    f.long.clear();
    await f.send('one','second');
    await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
    expect(f.chat('one').delivered).toEqual([FIRST,`second @ ${EXECUTOR.id}`]);
  });
  it('whose message waits in the queue, but not an agent',async()=>{
    for(const [initiator,times] of [['user',0],['agent',1]] as const){
      const f=await cut();
      f.chat('one').queue.push({id:'waiting',text:'later',waiting:'busy',initiator});
      await f.pass(11*SECOND);
      expect(f.sent()).toBe(times);
    }
  });
  it('who has asked for a retry, or BB itself',async()=>{
    const f=await cut();
    f.chat('one').queue.push({id:'retry',text:'first',retryOf:f.chat('one').rows[0]!.data.requestId as string,reason:'Provider unavailable',waiting:'time'});
    await f.pass(11*SECOND);await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
  });
  it('who has stopped the chat',async()=>{
    const f=await cut();
    f.row('one','system/thread/interrupted',{reason:'manual-stop'});
    await f.pass(11*SECOND);
    expect(f.sent()).toBe(0);
  });
  it('who has stopped the chat before its process ended',async()=>{
    const f=await bb();
    f.long.add('one');await f.send('one','first');
    f.row('one','system/thread/interrupted',{reason:'manual-stop'});
    await f.breakOff('one',CUT);
    await f.pass(11*SECOND);
    expect(f.sendMessage).not.toHaveBeenCalled();
  });
  it('who has archived the chat',async()=>{
    const f=await cut();
    f.chat('one').archivedAt=f.pool.now();
    await f.pass(11*SECOND);
    f.chat('one').archivedAt=null;
    await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
  });
  it('who still has a question to answer',async()=>{
    const f=await cut();
    f.questions.set('one',[{id:'question'}]);
    await f.pass(11*SECOND);await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
    f.questions.clear();
    await f.pass(MINUTE);
    expect(f.sent()).toBe(1);
  });
  it.each([['interrupted',0],['resolved',1]] as const)('whose question the cut has left %s',async(status,times)=>{
    const f=await bb();
    f.long.add('one');await f.send('one','first');
    f.row('one','system/interaction/lifecycle',{interaction:{id:'question',status:'pending'}});
    f.row('one','system/interaction/lifecycle',{interaction:{id:'question',status}});
    await f.breakOff('one',CUT);
    await f.pass(11*SECOND);
    expect(f.sendMessage).toHaveBeenCalledTimes(times);
  });
  it('who writes while the machine is being checked',async()=>{
    const f=await cut();
    f.long.clear();
    f.host().harness.sdk.stub('hosts.get',(async({hostId}:{hostId:string})=>{
      if(f.chat('one').delivered.length===1){f.chat('one').delivered.push('asked');f.row('one','client/turn/requested',{requestId:'by-person',input:[{type:'text',text:'second'}]});}
      return makeHostResponse({id:hostId,name:'One'});
    }) as never);
    await f.pass(11*SECOND);
    expect(f.chat('one').delivered).toEqual([FIRST,'asked']);
    expect(f.sent()).toBe(0);
  });
  it('and automations repeat their own work',async()=>{
    const f=await cut(CUT,{},'automations');
    await f.pass(11*SECOND);
    expect(f.sent()).toBe(0);
  });
});

describe('a continuation is sent once',()=>{
  it('after a reload of the plugin, and what failed during the reload is found',async()=>{
    for(const told of [true,false]){
      const f=await cut(CUT,{told});
      await f.restart();
      await f.pass(11*SECOND);
      if(!told)await f.pass(11*SECOND);
      expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
      await f.restart();await f.pass(MINUTE);
      expect(f.sent()).toBe(1);
    }
  });
  it.each([['seconds before the plugin is replaced',true],['while the plugin is replaced',false]])('although the turn was cut %s, and its polls are not in the report',async(_name,told)=>{
    const f=await cut(PUSHED_OUT,{told});
    f.pool.advance(3*SECOND);
    await f.restart();
    await f.pass(8*SECOND);
    // The service has just found it, so the ten seconds begin now.
    if(!told)await f.pass(11*SECOND);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  it('although BB does not answer when the new plugin looks for cut turns',async()=>{
    const f=await cut(PUSHED_OUT,{told:false});
    await f.restart();
    f.silence(true);
    const run=f.host().harness.behavior.runService('cut-turn-recovery');
    await new Promise(resolve=>setTimeout(resolve,100));
    f.silence(false);
    await run.done;
    await f.pass(11*SECOND);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  },15_000);
  it('although BB has lost the answer',async()=>{
    const f=await cut();
    f.failSend('after');
    await f.pass(11*SECOND);await f.pass(2*MINUTE);
    expect(f.sent()).toBe(1);
  });
  it('although BB has lost the answer and the message waits for a slot',async()=>{
    const f=await cut();
    f.fullSlots(true);f.failSend('after');
    await f.pass(11*SECOND);
    f.fullSlots(false);await f.recheck();
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  it('while BB has not answered yet, also through a reload',async()=>{
    const f=await cut();
    f.sendMessage.mockImplementationOnce(()=>new Promise(()=>{}));
    await f.pass(11*SECOND);
    expect(f.sendMessage).toHaveBeenCalledTimes(1);
    await f.restart();
    await f.pass(30*SECOND);
    expect(f.sendMessage).toHaveBeenCalledTimes(1);
    await f.pass(31*SECOND);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  it('and again when BB has not taken it',async()=>{
    const f=await cut();
    f.failSend('before');
    await f.pass(11*SECOND);
    expect(f.chat('one').delivered).toEqual([FIRST]);
    await f.pass(MINUTE);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  it('while it waits for a slot, also through a reload',async()=>{
    const f=await cut();
    f.fullSlots(true);
    await f.pass(11*SECOND);
    expect(f.chat('one').queue).toHaveLength(1);
    await f.restart();
    await f.pass(2*MINUTE);await f.pass(2*MINUTE);
    expect(f.sent()).toBe(1);
    f.fullSlots(false);await f.recheck();
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  /** The continuation waits for a slot, and Pooler does not look at the chat again by itself. */
  async function waiting(){
    const f=await cut();
    f.fullSlots(true);await f.pass(11*SECOND);f.fullSlots(false);
    const [ours]=f.chat('one').queue;
    expect(ours!.text).toBe(CONTINUATION);
    return {...f,ours:ours!.id,left:()=>f.chat('one').queue.map(row=>row.id),
      newer:(more:object={})=>{f.chat('one').queue.push({id:'newer',text:'second',waiting:'No free slot',...more});},
      /** The message of the person goes out next, by itself. */
      alone:async()=>{
        expect(f.chat('one').queue.map(row=>row.id)).toEqual(['newer']);
        await f.recheck();
        expect(f.chat('one').delivered).toEqual([FIRST,`second @ ${EXECUTOR.id}`]);
        expect(f.sent()).toBe(1);
      }};
  }
  it('and gives way to a message of a person that came while it waited for a slot',async()=>{
    const f=await waiting();
    f.newer();
    await f.recheckOne('one',f.ours);
    await f.alone();
  });
  it('and gives way to a message of a person in the same group',async()=>{
    const f=await waiting();
    f.newer();
    expect(await f.askGroup('one')).toMatchObject({action:'wait'});
    await f.alone();
  });
  it('and gives way to a message of a person that comes while the pool checks the account',async()=>{
    const f=await waiting(),{kv}=f.host().bb.storage,read=kv.get.bind(kv);
    let came=0;
    // Only the check of the account reads the storage.
    const spy=vi.spyOn(kv,'get').mockImplementation((async(key:string)=>{if(!came++)f.newer();return read(key);}) as never);
    await f.recheckOne('one',f.ours);
    spy.mockRestore();
    expect(came).toBeGreaterThan(0);
    await f.alone();
  });
  it('and gives way to a retry that came while it waited for a slot',async()=>{
    const f=await waiting();
    f.newer({retryOf:'first',reason:'Provider unavailable'});
    await f.recheckOne('one',f.ours);
    expect(f.chat('one').delivered).toEqual([FIRST]);
    expect(f.left()).toEqual(['newer']);
  });
  it.each([['six hours have passed',(f:Awaited<ReturnType<typeof waiting>>)=>{f.pool.advance(6*60*MINUTE);}],
    ['a question is open',(f:Awaited<ReturnType<typeof waiting>>)=>{f.questions.set('one',[{id:'question'}]);}]] as const)('and leaves the queue when %s before the slot opens',async(_name,change)=>{
    const f=await waiting();
    change(f);
    await f.recheckOne('one',f.ours);
    expect(f.chat('one').delivered).toEqual([FIRST]);
    expect(f.left()).toEqual([]);
  });
  it.each([['refuses to answer',false],['does not answer in time',true]])('and stays in the queue while BB %s',async(_name,hangs)=>{
    const f=await waiting();
    if(hangs)f.host().harness.sdk.stub('threads.queue.list',(()=>new Promise(()=>{})) as never);else f.silence(true);
    await f.recheckOne('one',f.ours);
    f.silence(false);if(hangs)f.connect();
    expect(f.left()).toEqual([f.ours]);
    await f.recheck();
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  },15_000);
  it('and leaves the queue when a person was faster',async()=>{
    const f=await cut();
    f.fullSlots(true);await f.pass(11*SECOND);f.fullSlots(false);
    await f.past('one','second');
    // BB asks once more before it sends what has waited.
    f.chat('one').status='error';
    const [waiting]=f.chat('one').queue;
    await f.recheck();
    expect(f.chat('one').delivered).toEqual([FIRST,`second @ ${EXECUTOR.id}`]);
    expect(waiting!.text).toBe(CONTINUATION);
    f.chat('one').status='active';
    await f.host().harness.behavior.emitThreadEvent('thread.active',{thread:f.thread('one')} as never);
  });
});
