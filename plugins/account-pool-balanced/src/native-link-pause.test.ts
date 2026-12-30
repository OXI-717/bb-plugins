import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {isCut} from './cut-turns.js';
import {GuardRequiredError} from './network-errors.js';
import {NativeSessions,nativeHttp,NATIVE_LEASE_MS,NATIVE_LINK_PAUSE_MS,type NativeCaller} from './native-sessions.js';

// Synthetic identities only. The machine of these chats is confirmed through a VPN, so its term is the short one.
const chat:NativeCaller={hostId:'desk-host',projectId:'project-one',threadId:'thread-one'};
const other:NativeCaller={...chat,threadId:'thread-two'};
const executor={id:'official',accountId:'subscription-one',hostId:'desk-host',callerIds:['desk-host'],
  catalogCallerIds:['desk-host'],projectIds:['project-one'],enabled:true};
const boot='1858e38e-2aa0-4f82-a565-1e154b3adcf9';
const own=`${boot}/4242`,announce=(process:string)=>({'x-bb-native-link-pause':`180000/${process}`});
const back=(process=own)=>announce(`${process}/suspended`);
const refused={status:409,body:{error:'native-stop-unconfirmed'}};
const LAST=NATIVE_LEASE_MS+NATIVE_LINK_PAUSE_MS;

beforeEach(()=>{vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});});
afterEach(()=>{vi.useRealTimers();});

async function pool(){
  const data=new Map<string,unknown>();
  const kv={get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:vi.fn(async(key:string,value:unknown)=>{data.set(key,structuredClone(value));})};
  let now=1000;
  const admit=vi.fn(async()=>{});
  const open=async()=>{const next=new NativeSessions(kv,()=>now,admit);await next.initialize();return next;};
  const target={sessions:await open(),data,kv,admit,pass:(ms:number)=>{now+=ms;},
    restart:async(how:'update'|'crash')=>{if(how==='update')await target.sessions.close();target.sessions=await open();},
    post:async(who:NativeCaller,input:unknown,headers:Record<string,string>)=>{
      const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',body:JSON.stringify(input),
        headers:{'x-bb-account-pool-token':'fixture-credential',...headers}}),target.sessions,async()=>who);
      return {status:response.status,body:await response.json()};
    },
    poll:(leaseId:string,headers:Record<string,string>=announce(own),who=chat)=>target.post(who,{action:'poll',leaseId},headers),
    start:(headers:Record<string,string>=announce(own),who=chat,process=own)=>target.post(who,
      {action:'acquire',executorId:executor.id,sessionId:randomUUID(),kind:'task'},{'x-bb-native-task-process':process,...headers}),
    state:async(leaseId:string)=>(await target.sessions.snapshot()).leases.find(l=>l.id===leaseId)?.state,
  };
  await target.sessions.configure(executor);
  await target.sessions.setManaged(true);
  return target;
}
/** A session whose launcher was told that it may suspend, with its last answer `silent` milliseconds ago. */
async function silent(ms:number){
  const target=await pool();
  const {body}=await target.start();
  expect(body).toMatchObject({state:'active',ttlMs:NATIVE_LEASE_MS,pauseMs:NATIVE_LINK_PAUSE_MS});
  target.pass(ms);
  return {target,leaseId:body.leaseId as string};
}

describe('the permission to suspend a session',()=>{
  it('is given only to a launcher that announces it, and changes nothing else in the answer',async()=>{
    const old=await pool(),plain=await old.start({});
    expect(plain.body).not.toHaveProperty('pauseMs');
    const before=await old.poll(plain.body.leaseId,{});
    const {pauseMs,...after}=(await old.poll(plain.body.leaseId)).body;
    expect(pauseMs).toBe(NATIVE_LINK_PAUSE_MS);
    expect(after).toEqual(before.body);
  });

  it.each([
    ['another process',announce(`${boot}/4243`)],['another start of the machine',announce('2858e38e-2aa0-4f82-a565-1e154b3adcf9/4242')],
    ['another length',{'x-bb-native-link-pause':`90000/${own}`}],['no process',{'x-bb-native-link-pause':'180000'}],
    ['a process that is none',announce(`${boot}/1`)],
  ])('is not given for %s, and the session runs as usual',async(_name,headers)=>{
    const target=await pool(),{status,body}=await target.start(headers);
    expect([status,body.state,body.pauseMs]).toEqual([200,'active',undefined]);
    target.pass(NATIVE_LEASE_MS);
    expect(await target.poll(body.leaseId,announce(own))).toEqual(refused);
  });

  it('is not given to a session that waits, nor to one without a known process',async()=>{
    const target=await pool();
    await target.start();
    const waiting=await target.start(announce(`${boot}/5000`),other,`${boot}/5000`);
    expect([waiting.body.state,waiting.body.pauseMs]).toEqual(['queued',undefined]);
    const bare=await pool(),{body}=await bare.post(chat,{action:'acquire',executorId:executor.id,sessionId:randomUUID(),kind:'task'},announce(own));
    expect([body.state,body.pauseMs]).toEqual(['active',undefined]);
  });

  it('is not given when it cannot be stored',async()=>{
    const target=await pool(),set=target.kv.set.getMockImplementation()!;
    target.kv.set.mockImplementation(async(key,value)=>{if(key.includes('link-pauses'))throw Error('storage');return set(key,value);});
    const {status,body}=await target.start();
    expect([status,body.state,body.pauseMs]).toEqual([200,'active',undefined]);
  });

  it('is kept for both of two sessions that ask at the same moment',async()=>{
    const target=await pool(),set=target.kv.set.getMockImplementation()!;
    await target.sessions.configure({...executor,id:'second',accountId:'subscription-two'});
    const first=await target.start({}),second=await target.post(other,
      {action:'acquire',executorId:'second',sessionId:randomUUID(),kind:'task'},{'x-bb-native-task-process':`${boot}/5000`});
    expect([first.body.state,second.body.state]).toEqual(['active','active']);
    target.kv.set.mockImplementation(async(key,value)=>{await new Promise(done=>setImmediate(done));return set(key,value);});
    const ask=[target.poll(first.body.leaseId),target.poll(second.body.leaseId,announce(`${boot}/5000`),other)];
    for(const {body} of await Promise.all(ask))expect(body.pauseMs).toBe(NATIVE_LINK_PAUSE_MS);
    for(const how of ['running','crash'] as const){
      if(how==='crash')await target.restart(how);
      target.pass(NATIVE_LEASE_MS+5000);
      expect((await target.poll(first.body.leaseId,back())).status).toBe(200);
      expect((await target.poll(second.body.leaseId,back(`${boot}/5000`),other)).status).toBe(200);
    }
  });

  it('that could not be stored takes nothing from the next one',async()=>{
    const target=await pool(),set=target.kv.set.getMockImplementation()!;
    await target.sessions.configure({...executor,id:'second',accountId:'subscription-two'});
    const first=await target.start({}),second=await target.post(other,
      {action:'acquire',executorId:'second',sessionId:randomUUID(),kind:'task'},{'x-bb-native-task-process':`${boot}/5000`});
    let fail=true;
    target.kv.set.mockImplementation(async(key,value)=>{
      if(key.includes('link-pauses')&&fail){fail=false;throw Error('storage');}
      return set(key,value);
    });
    const [lost,kept]=await Promise.all([target.poll(first.body.leaseId),target.poll(second.body.leaseId,announce(`${boot}/5000`),other)]);
    expect([lost.body.pauseMs,kept.body.pauseMs]).toEqual([undefined,NATIVE_LINK_PAUSE_MS]);
    expect((await target.poll(first.body.leaseId)).body.pauseMs).toBe(NATIVE_LINK_PAUSE_MS);
  });

  it('is stored once, and heartbeats write nothing',async()=>{
    const {target,leaseId}=await silent(5000);
    target.kv.set.mockClear();
    for(let i=0;i<3;i++){target.pass(5000);expect((await target.poll(leaseId)).body.pauseMs).toBe(NATIVE_LINK_PAUSE_MS);}
    expect(target.kv.set).not.toHaveBeenCalled();
  });
});

describe('a session that was suspended while the connection was lost',()=>{
  it.each([1,60_000,NATIVE_LINK_PAUSE_MS])('goes on %i ms after the end of its term, on a new confirmation',async late=>{
    const {target,leaseId}=await silent(NATIVE_LEASE_MS+late);
    // Until then the stop counts as unconfirmed, and nobody gets the place.
    const next=await target.start(announce(`${boot}/5000`),other,`${boot}/5000`);
    expect(next.body.state).toBe('queued');
    expect(await target.state(leaseId)).toBe('uncertain');
    target.admit.mockClear();
    expect(await target.poll(leaseId,back())).toMatchObject({status:200,body:{leaseId,state:'active',ttlMs:NATIVE_LEASE_MS,pauseMs:NATIVE_LINK_PAUSE_MS}});
    expect(target.admit).toHaveBeenCalledTimes(1);
    expect(await target.state(leaseId)).toBe('active');
    // An ordinary term again, not a longer one.
    target.pass(NATIVE_LEASE_MS-1);
    expect((await target.poll(leaseId,back())).status).toBe(200);
  });

  it('is over once the pause has run out',async()=>{
    const {target,leaseId}=await silent(LAST+15_000);
    expect(await target.poll(leaseId,back())).toEqual(refused);
  });

  it.each([
    ['without the announcement',{},chat,refused],['for another process',back(`${boot}/4243`),chat,refused],
    ['of a launcher that has not suspended it',announce(own),chat,refused],
    ['of another chat',back(),other,{status:403,body:{error:'native-lease-denied'}}],
  ] as const)('does not come back by a poll %s',async(_name,headers,who,answer)=>{
    const {target,leaseId}=await silent(NATIVE_LEASE_MS+5000);
    expect(await target.poll(leaseId,headers,who)).toEqual(answer);
    expect(await target.state(leaseId)).toBe('uncertain');
    expect((await target.poll(leaseId,back())).status).toBe(200);
  });

  it('does not come back while Guard cannot confirm the machine, and does afterwards',async()=>{
    const {target,leaseId}=await silent(NATIVE_LEASE_MS+5000);
    target.admit.mockRejectedValueOnce(new GuardRequiredError('agy',true,'timeout'));
    expect((await target.poll(leaseId,back())).status).toBe(503);
    expect(await target.state(leaseId)).toBe('uncertain');
    target.admit.mockRejectedValueOnce(new GuardRequiredError('agy',false));
    expect((await target.poll(leaseId,back())).status).toBe(403);
    expect(await target.state(leaseId)).toBe('uncertain');
    expect((await target.poll(leaseId,back())).status).toBe(200);
  });

  it('comes back by a poll that began before the end of its term',async()=>{
    const {target,leaseId}=await silent(NATIVE_LEASE_MS-1000);
    let answer!:()=>void;
    target.admit.mockImplementationOnce(()=>new Promise<void>(resolve=>{answer=resolve;}));
    const reply=target.poll(leaseId,back());
    await vi.waitFor(()=>expect(answer).toBeDefined());
    target.pass(2000);
    expect(await target.state(leaseId)).toBe('uncertain');
    answer();
    expect(await reply).toMatchObject({status:200,body:{state:'active'}});
  });

  it.each(['update','crash'] as const)('goes on after Pooler has restarted meanwhile (%s)',async how=>{
    const before=await silent(20_000);                    // the restart comes before the term ends
    await before.target.restart(how);
    before.target.pass(NATIVE_LINK_PAUSE_MS);
    expect(await before.target.poll(before.leaseId,back())).toMatchObject({status:200,body:{state:'active'}});
    const during=await silent(NATIVE_LEASE_MS+5000);      // and here after it
    expect(await during.target.state(during.leaseId)).toBe('uncertain');
    await during.target.restart(how);
    expect(await during.target.poll(during.leaseId,{})).toEqual(refused);
    expect(await during.target.poll(during.leaseId,back())).toMatchObject({status:200,body:{state:'active'}});
    // The end of the pause holds over a restart too.
    during.target.pass(NATIVE_LEASE_MS);await during.target.state(during.leaseId);
    await during.target.restart(how);
    during.target.pass(LAST+NATIVE_LEASE_MS+15_000);
    expect(await during.target.poll(during.leaseId,back())).toEqual(refused);
  });

  it('ends when its account was closed for it, and goes on during maintenance',async()=>{
    const {target,leaseId}=await silent(NATIVE_LEASE_MS+5000);
    target.sessions.admissionCheck=active=>{if(!active?.())throw Error('maintenance');};
    expect((await target.poll(leaseId,back())).status).toBe(200);
    target.sessions.admissionCheck=()=>{};
    target.pass(NATIVE_LEASE_MS+5000);
    // Whoever takes the account away from this chat also ends its suspended session.
    vi.spyOn(target.sessions as unknown as {mayGoOn:()=>boolean},'mayGoOn').mockReturnValue(false);
    expect(await target.poll(leaseId,back())).toEqual({status:403,body:{error:'native-executor-denied'}});
  });

  it('gives its place back once the machine has confirmed the stop, and cannot return then',async()=>{
    const {target,leaseId}=await silent(NATIVE_LEASE_MS+5000);
    expect(await target.sessions.reconcileNativeProcesses(async()=>false)).toBe(0);
    expect(await target.state(leaseId)).toBe('uncertain');
    expect(await target.sessions.reconcileNativeProcesses(async()=>true)).toBe(1);
    expect(await target.poll(leaseId,back())).toEqual({status:403,body:{error:'native-lease-denied'}});
  });
});

it('a pause that ran out is reported like any other cut, so that the chat goes on by itself later',()=>{
  // The exact lines of the launcher; its own tests hold it to the same text.
  const admission='Pooler admission phase=poll attempt=4 request=1858e38e-2aa0-4f82-a565-1e154b3adcf9 budgetMs=0 lastPollAgeMs=205000 class=transport-timeout';
  const text=(poll:string)=>'ACP agent "acp-agy" exited (code 70): '+['Native link pause started leaseLeftMs=5000 processes=3',
    'Native link pause ended ms=180004 outcome=expired','Native stop ms=41 sigkill=yes',poll,
    'Pooler active admission poll failed: Pooler admission response timed out'].join('\n');
  expect(isCut(text(admission))).toBe(true);
  expect(isCut(text(admission).replace('failed: Pooler admission response timed out','failed: Pooler admission refused (HTTP 403: native-guard-blocked)'))).toBe(false);
});
