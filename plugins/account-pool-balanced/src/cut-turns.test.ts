import {makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {describe,expect,it,vi} from 'vitest';
import {bb,KEY_LOCKED,OTHER} from './closed-chats-test-fixture.js';
import {CONTINUATION,CONTINUE_WITHIN_MS,isCut,keyWasLocked,neverReached,wasHandedOver} from './cut-turns.js';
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
      'Invalid Pooler admission response','Pooler redirect refused','Pooler admission unavailable; no fallback or replay',
      'Pooler admission deadline expired while queued: the machine is paused','Pooler admission response timed out: something new','','a new text'])
      ('is something else: %s',reason=>{expect(isCut(report(failures,failed(reason)))).toBe(false);expect(isCut(report(failures,reason))).toBe(false);});
    it.each(['Native session cancelled','Native admission poll unconfirmed','Native admission poll is no longer current','Native admission changed','AGY session-refused reason=other',
      'AGY session-refused reason=paused','AGY session-refused reason=account-disabled','AGY session-refused reason=guard-denied','AGY session-refused reason=admission-timeout'])
      ('is something else: %s',reason=>expect(isCut(report(failures,reason))).toBe(false));
    it('is no poll that the term of a launch has ended',()=>expect(isCut(report(failures,failed('Pooler admission deadline expired')))).toBe(false));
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

/** As BB has recorded them: a launcher that stood still for 80 seconds, and one that was stopped again and again. Of the second
 * the numbers of the first poll are made up. */
const TERM_OVER=`ACP agent "agy-managed acp" exited unexpectedly (code 70): Native stop ms=50 sigkill=no\n${poll(1,0,83402,'deadline')}\nPooler admission deadline expired`;
const TERM_OVER_SECOND=`ACP agent "agy-managed acp" exited unexpectedly (code 70): Native stop ms=1060 sigkill=no\n${poll(1,8712,16240)}\n${poll(2,0,29239,'deadline')}\nPooler admission deadline expired`;
const TERM_OVER_SERVER=TERM_OVER.replace('Pooler admission deadline expired','AGY session-refused reason=admission-timeout');
describe('a term that ran out',()=>{
  const OVER='Pooler admission deadline expired',NAMED='AGY session-refused reason=admission-timeout';
  const report=(...lines:string[])=>['ACP agent "agy-managed acp" exited unexpectedly (code 70): Native stop ms=50 sigkill=no',...lines].join('\n');
  const lost=[release(1,'transport-timeout'),release(2,'transport-or-transient'),release(3,'transport-timeout')];
  it.each([['after a long stop',TERM_OVER],['after a poll without an answer',TERM_OVER_SECOND],['on a server',TERM_OVER_SERVER],
    ['when the slot could not be given back at once',report(poll(2,0,29239,'deadline'),...lost.slice(1),OVER)],
    ['when that has pushed the polls out',report(...lost,OVER)],
    ['behind a gateway without an answer',report(poll(1,8000,16000,'http httpStatus=502'),poll(2,0,29239,'deadline'),OVER)]])
    ('is a cut turn: %s',(_name,text)=>expect(isCut(text)).toBe(true));
  it.each([
    ['a queue',report(poll(1,0,0,'deadline').replace('=0 class','=none class'),`${OVER} while queued for a native slot`)],
    ['a queue behind other chats',report(poll(1,0,0,'deadline'),`${OVER} while queued: account capacity reached (1/1)`)],
    ['a pause of the machine',report(poll(1,0,0,'deadline'),`${OVER} while queued: the machine is paused`)],
    ['a queue of a server',report(poll(1,0,0,'deadline'),'AGY session-refused reason=queue-timeout')],
    ['a pause of a server',report(poll(1,0,0,'deadline'),'AGY session-refused reason=paused')],
    ['a prompt that was not admitted',report(ACQUIRE('deadline'),'Pooler acquire deadline expired')],
    ['the same on a server',report(ACQUIRE('deadline'),NAMED)],
    ['no request in the report',report(OVER)],['no request in the report of a server',report(NAMED)],
    ['a server that may have meant its launch',report(...lost,NAMED)],
    ['a refused poll before',report(poll(1,9000,4000,'http httpStatus=403'),poll(2,0,29239,'deadline'),OVER)],
    ['a poll that met a pause or Guard before',report(poll(1,9000,4000,'http httpStatus=503'),poll(2,0,29239,'deadline'),OVER)],
    ['no stop of a running session',TERM_OVER.replace('Native stop ms=50 sigkill=no\n','')],
    ['another exit code',TERM_OVER.replace('code 70','code 1')],
  ])('is something else: %s',(_name,text)=>expect(isCut(text)).toBe(false));
});
describe('a key that is locked away',()=>{
  it('is known by the words of the launcher',()=>{
    expect(keyWasLocked(KEY_LOCKED)).toBe(true);
    expect(keyWasLocked(KEY_LOCKED.replace('~/.ssh/id_rsa','~/.ssh/id_rsa ~/.ssh/id_ed25519_sk'))).toBe(true);
    for(const text of [KEY_LOCKED,TERM_OVER])expect(isCut(text)).toBe(text===TERM_OVER);
  });
  it.each([
    ['a session that ran',KEY_LOCKED.replace('exited (code 70, signal null)','exited unexpectedly (code 70)')],
    ['another exit code',KEY_LOCKED.replace('code 70','code 1')],
    ['a stop of a running session',KEY_LOCKED.replace('null): ','null): Native stop ms=50 sigkill=no\n')],
    ['a request to Pooler',`${KEY_LOCKED}\n${ACQUIRE('transport-timeout')}`],
    ['no key at all',KEY_LOCKED.replace(/macOS.*$/,'В ~/.ssh нет обычного ключа SSH')],
    ['an unknown server',KEY_LOCKED.replace(/ключ не принят.*$/,'ключ сервера не подтверждён. Сверьте его с записанным, прежде чем подключаться')],
    ['no network',KEY_LOCKED.replace(/ключ не принят.*$/,'сервер недоступен. Проверьте сеть и VPN этой машины, затем повторите')],
    ['no reason',KEY_LOCKED.replace(/: ключ не принят.*$/,'')],
    ['more words',`${KEY_LOCKED} ещё раз`],['other words before',KEY_LOCKED.replace('Mac Pooler','The Mac Pooler')],
  ])('is not taken from: %s',(_name,text)=>expect(keyWasLocked(text)).toBe(false));
});
describe('the message of the turn',()=>{
  const AT=1_000_000_000,LAUNCH=(text:string)=>text.replace('exited unexpectedly (code 70)','exited (code 70, signal null)');
  const handed=(text:string,ran:number)=>wasHandedOver(text,AT-ran,AT);
  it('has not reached the agent when its launch was cut',()=>{
    for(const text of [CUT,CUT_DIRECT,PUSHED_OUT,TERM_OVER,TERM_OVER_SERVER]){
      expect(handed(text,10*MINUTE)).toBe(true);
      expect(handed(LAUNCH(text),10*MINUTE)).toBe(false);
    }
  });
  it('was still with the launcher of a server when Pooler has not answered since',()=>{
    // The last answer came 88.8 seconds before the end; here 83.4 seconds and the stop before it. BB hears of the end a moment later.
    expect(handed(CUT_DIRECT,89_817)).toBe(false);expect(handed(CUT_DIRECT,89_818)).toBe(true);
    expect(handed(TERM_OVER_SERVER,84_451)).toBe(false);expect(handed(TERM_OVER_SERVER,84_452)).toBe(true);
  });
  it('was still with the launcher of a server when Pooler has never answered a poll',()=>{
    const never=(text:string)=>text.replace(/lastPollAgeMs=\d+/g,'lastPollAgeMs=none');
    expect(handed(never(TERM_OVER_SERVER),MINUTE)).toBe(false);
    // Elsewhere the first poll follows the message.
    expect(handed(never(TERM_OVER),MINUTE)).toBe(true);
  });
});

/** A chat whose running turn the launcher has ended. */
async function cut(detail=CUT,options:{kept?:boolean;told?:boolean;ran?:number;slept?:number}={},by?:string){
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
  it.each([['after a long stop',TERM_OVER],['after a poll without an answer',TERM_OVER_SECOND],['on a server',TERM_OVER_SERVER]])('goes on when its term ran out: %s',async(_name,detail)=>{
    const f=await cut(detail);
    await f.pass(11*SECOND);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  it.each([CUT,TERM_OVER])('is left alone when the launch was cut and the agent has not got the message',async text=>{
    const f=await cut(text.replace('exited unexpectedly (code 70)','exited (code 70, signal null)'));
    await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
  });
  it.each([CUT_DIRECT,TERM_OVER_SERVER])('is left alone when a server has not handed over the message yet',async text=>{
    const f=await cut(text,{ran:40*SECOND});
    await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
  });
  it('gets the message of Pooler again when that has not reached the agent',async()=>{
    const f=await cut(TERM_OVER_SERVER);
    await f.pass(11*SECOND);
    await f.breakOff('one',TERM_OVER_SERVER,{ran:40*SECOND});
    await f.pass(2*MINUTE+SECOND);
    expect(f.sent()).toBe(2);
    expect(f.logs()).toContain('(2/3)');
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
  it('counts the six hours from the cut, not from the report of a computer that has slept',async()=>{
    for(const detail of [CUT,TERM_OVER])for(const [slept,times] of [[5*60*MINUTE,1],[9*60*MINUTE,0]] as const){
      const f=await cut(detail,{slept});
      // BB has recorded the failure just now.
      expect(f.chat('one').rows.at(-1)!.createdAt).toBe(f.pool.now());
      await f.pass(11*SECOND);await f.pass(MINUTE);
      expect(f.sent()).toBe(times);
      expect(f.logs().includes('more than 6 hours ago')).toBe(times===0);
    }
  });
  it('and goes on counting from the cut while the computer is not admitted yet',async()=>{
    const f=await cut(TERM_OVER,{slept:5*60*MINUTE});
    f.offline(true);await f.pass(11*SECOND);await f.pass(61*MINUTE);f.offline(false);
    await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
  });
  it('counts them also when nobody has confirmed the end of the old process',async()=>{
    const f=await cut(TERM_OVER,{kept:true,slept:9*60*MINUTE});
    await f.release();
    await f.pass(11*SECOND);await f.pass(MINUTE);
    expect(f.sent()).toBe(0);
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

describe('a continuation that a locked key has stopped',()=>{
  /** The turn was cut, and the screen of the Mac was locked before it could go on. */
  async function locked(options:Parameters<typeof cut>[1]={}){
    const f=await cut(CUT,options);
    f.key.ready=false;f.key.accepted=false;
    await f.pass(11*SECOND);
    expect(f.sent()).toBe(1);
    return {...f,unlock:()=>{f.key.ready=true;f.key.accepted=true;},
      errors:()=>f.chat('one').rows.filter(row=>row.type==='system/error').length,
      reasons:()=>f.logEntries().filter(entry=>JSON.stringify(entry).includes('the continuation did not start')).length};
  }
  type Locked=Awaited<ReturnType<typeof locked>>;
  it('goes on when the key is there, and names the reason once',async()=>{
    const f=await locked();
    for(let minute=0;minute<40;minute++)await f.pass(MINUTE);
    expect(f.sent()).toBe(1);
    expect([f.errors(),f.reasons()]).toEqual([1,1]);
    // Every minute for half an hour, then every five minutes.
    expect(f.key.asked.length).toBeGreaterThanOrEqual(30);expect(f.key.asked.length).toBeLessThanOrEqual(33);
    expect(new Set(f.key.asked)).toEqual(new Set(['host-one']));
    f.unlock();
    await f.pass(5*MINUTE);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
    expect([f.errors(),f.reasons()]).toEqual([1,1]);
  },30_000);
  it('has not used up one of the three',async()=>{
    const f=await locked();
    f.unlock();await f.pass(MINUTE+SECOND);
    expect(f.logs()).not.toContain('(2/3)');
    for(const wait of [2*MINUTE,10*MINUTE]){await f.breakOff('one',CUT);await f.pass(wait+SECOND);}
    expect(f.logs()).toContain('(3/3)');
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON,GOES_ON,GOES_ON]);
    await f.breakOff('one',CUT);await f.pass(30*MINUTE);
    expect(f.sent()).toBe(4);
  });
  it('waits no longer than six hours after the cut',async()=>{
    const f=await locked({slept:5*60*MINUTE});
    await f.pass(50*MINUTE);
    f.unlock();
    await f.pass(11*MINUTE);
    expect(f.sent()).toBe(1);
    expect(f.logs()).toContain('was not available within 6 hours');
  });
  it.each<[string,(f:Locked)=>unknown]>([
    ['writes',async f=>{f.key.accepted=true;f.long.clear();await f.send('one','second');}],
    ['stops the chat',f=>f.row('one','system/thread/interrupted',{reason:'manual-stop'})],
    ['archives the chat',f=>{f.chat('one').archivedAt=f.pool.now();}],
    ['has a message in the queue',f=>f.chat('one').queue.push({id:'waiting',text:'later',waiting:'busy',initiator:'user'})],
  ])('gives way to a person who %s',async(_name,act)=>{
    const f=await locked();
    await act(f);
    f.unlock();
    await f.pass(MINUTE+SECOND);await f.pass(5*MINUTE);
    expect(f.sent()).toBe(1);
    expect(f.chat('one').delivered).not.toContain(GOES_ON);
  });
  it('is not sent while the machine does not answer',async()=>{
    const f=await locked();
    f.unlock();f.key.ready=Error('Host is not connected');
    await f.pass(MINUTE+SECOND);
    expect(f.sent()).toBe(1);
    f.key.ready=true;
    await f.pass(MINUTE+SECOND);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  it('survives a reload of the plugin without another word',async()=>{
    const f=await locked();
    await f.restart();
    await f.pass(MINUTE+SECOND);
    expect([f.sent(),f.errors()]).toEqual([1,1]);
    expect(f.logs()).not.toContain('the continuation did not start');
    f.unlock();await f.pass(MINUTE+SECOND);
    expect(f.chat('one').delivered).toEqual([FIRST,GOES_ON]);
  });
  it('is left to a person when the key is refused although the machine has it',async()=>{
    const f=await locked();
    f.key.ready=true;
    for(const [index,wait] of [1,5,15,30,60].entries()){
      await f.pass(wait*MINUTE-SECOND);expect(f.sent()).toBe(index+1);
      await f.pass(2*SECOND);expect(f.sent()).toBe(index+2);
    }
    await f.pass(60*MINUTE);await f.pass(60*MINUTE);
    expect(f.sent()).toBe(6);expect(f.reasons()).toBe(1);
    expect(f.logs()).toContain('has refused the SSH key again');
  });
  it('is not the message of a person, which is not sent again',async()=>{
    const f=await bb();
    f.key.accepted=false;
    await f.send('one','first');
    f.key.accepted=true;
    await f.pass(MINUTE);await f.pass(5*MINUTE);
    expect(f.sendMessage).not.toHaveBeenCalled();expect(f.retry).not.toHaveBeenCalled();
    expect(f.key.asked).toEqual([]);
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
    f.pool.advance(100*SECOND);
    f.row('one','system/interaction/lifecycle',{interaction:{id:'question',status:'pending'}});
    f.row('one','system/interaction/lifecycle',{interaction:{id:'question',status}});
    await f.breakOff('one',CUT,{ran:0});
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
