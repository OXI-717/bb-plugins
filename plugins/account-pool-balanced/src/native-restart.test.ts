import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {GuardRequiredError} from './network-errors.js';
import {NativeSessions,nativeHttp,NATIVE_LEASE_MS,NATIVE_LONG_LEASE_MS,type NativeCaller,type NativeHttpRejection} from './native-sessions.js';

// Synthetic identities only. `chat` is a BB thread, `task` an operator-issued external client.
const chat:NativeCaller={hostId:'linux-host',projectId:'project-one',threadId:'thread-one'};
const task:NativeCaller={hostId:'external_launcher',projectId:'project-one',purpose:'autopilot'};
const catalogCaller:NativeCaller={hostId:'linux-host',projectId:'project-one'};
const executor={id:'official',accountId:'subscription-one',hostId:'linux-host',callerIds:['linux-host','external_launcher'],
  catalogCallerIds:['linux-host'],projectIds:['project-one'],enabled:true,autopilotAllowed:true};
const process='linux-systemd/1858e38e-2aa0-4f82-a565-1e154b3adcf9/23456/pid:[4026531836]/oxi-agy-0123456789abcdef0123456789abcdef.service';
const SESSIONS='native-agy-sessions-v1',CLOSING='native-agy-closing-v1';
const refused={status:409,body:{error:'native-stop-unconfirmed'}};

// A request measures the rest of a term on the process clock, and some tests leave it one millisecond.
beforeEach(()=>{vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});});
afterEach(()=>{vi.useRealTimers();});

async function pool(capacity=1){
  const data=new Map<string,unknown>();
  const kv={get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:vi.fn(async(key:string,value:unknown)=>{data.set(key,structuredClone(value));})};
  let now=1000;
  const admit=vi.fn(async(_hostId:string,_caller:NativeCaller,budget?:{direct?:boolean})=>{if(budget)budget.direct=true;});
  const open=async()=>{const next=new NativeSessions(kv,()=>now,admit);await next.initialize();return next;};
  const target={sessions:await open(),data,kv,admit,rejections:[] as NativeHttpRejection[],
    pass:(ms:number)=>{now+=ms;},
    /** An ordinary update stops the old version first; a crash does not. */
    restart:async(how:'update'|'crash'='update')=>{if(how==='update')await target.sessions.close();target.sessions=await open();},
    post:async(who:NativeCaller,input:unknown,header?:string,long=false)=>{
      const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',body:JSON.stringify(input),
        headers:{'x-bb-account-pool-token':'fixture-credential',...(header?{'x-bb-native-linux-task-process':header}:{}),
          ...(long?{'x-bb-native-max-lease-ms':'90000'}:{})}}),
      target.sessions,async token=>token==='fixture-credential'?who:null,event=>target.rejections.push(event));
      return {status:response.status,body:await response.json()};
    },
    poll:(who:NativeCaller,leaseId:string,long=false)=>target.post(who,{action:'poll',leaseId},undefined,long),
    start:async(who:NativeCaller,kind:'task'|'catalog'='task',header?:string)=>{
      const sessionId=randomUUID();
      const input={action:'acquire',executorId:executor.id,sessionId,kind};
      const first=await target.post(who,input,header);
      const leaseId=first.body.leaseId as string;
      if(kind==='catalog')await target.poll(who,leaseId);
      return {leaseId,sessionId,input};
    },
    state:async(leaseId:string)=>(await target.sessions.snapshot()).leases.find(l=>l.id===leaseId)?.state,
    stored:(leaseId:string)=>(data.get(SESSIONS) as {leases:{id:string;state:string}[]}).leases.find(l=>l.id===leaseId)?.state,
  };
  await target.sessions.configure(executor);
  await target.sessions.setManaged(true);
  if(capacity>1)await target.sessions.updateAccount({accountId:executor.accountId,
    expectedRevision:(await target.sessions.accounts()).selectionRevision,maxConcurrentSessions:capacity});
  return target;
}

const kinds=[
  ['a BB chat',chat,'task',undefined],
  ['an external task',task,'task',process],
  ['a catalog session',catalogCaller,'catalog',undefined],
] as const;

describe('a session that runs while Pooler restarts',()=>{
  for(const how of ['update','crash'] as const)it.each(kinds)(`goes on for %s after ${how==='update'?'an update':'a crash'}`,async(_name,who,kind,header)=>{
    const target=await pool();
    const {leaseId}=await target.start(who,kind,header);
    // Heartbeats are not stored: the lease record is older than one term by now.
    for(let i=0;i<9;i++){target.pass(4000);expect((await target.poll(who,leaseId)).body.state).toBe('active');}
    target.pass(3000);
    await target.restart(how);
    // Until the owner answers, the slot is taken and nothing is claimed about the process.
    expect(await target.state(leaseId)).toBe('uncertain');
    target.pass(1100);
    expect(await target.poll(who,leaseId)).toMatchObject({status:200,body:{leaseId,state:'active',ttlMs:NATIVE_LEASE_MS}});
    expect(await target.state(leaseId)).toBe('active');
    // A full term again, and an ordinary heartbeat writes nothing.
    target.kv.set.mockClear();
    target.pass(NATIVE_LEASE_MS-1);
    expect((await target.poll(who,leaseId)).status).toBe(200);
    expect(target.kv.set).not.toHaveBeenCalled();
  });

  it('survives two restarts in a row, also without a heartbeat between them',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    await target.restart();await target.restart();await target.restart('crash');
    target.pass(4000);
    expect((await target.poll(chat,leaseId)).status).toBe(200);
    await target.restart();
    expect((await target.poll(chat,leaseId)).status).toBe(200);
  });

  it('is not judged by an update that lies further back than its last stored renewal',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    await target.restart();
    for(let i=0;i<9;i++){target.pass(4000);expect((await target.poll(chat,leaseId)).status).toBe(200);}
    await target.restart('crash');
    expect((await target.poll(chat,leaseId)).status).toBe(200);
  });

  it('keeps the rest of a long term over an update, and is confirmed for the usual one first',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    expect((await target.poll(chat,leaseId,true)).body.ttlMs).toBe(NATIVE_LONG_LEASE_MS);
    await target.restart();
    target.pass(NATIVE_LONG_LEASE_MS-1);
    expect(await target.poll(chat,leaseId,true)).toMatchObject({status:200,body:{state:'active',ttlMs:NATIVE_LEASE_MS}});
    expect((await target.poll(chat,leaseId,true)).body.ttlMs).toBe(NATIVE_LONG_LEASE_MS);
    await target.restart();
    target.pass(NATIVE_LONG_LEASE_MS);
    expect(await target.poll(chat,leaseId,true)).toEqual(refused);
  });

  it('keeps a long term over a crash',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    target.pass(5000);
    expect((await target.poll(chat,leaseId,true)).body.ttlMs).toBe(NATIVE_LONG_LEASE_MS);
    target.pass(5000);
    await target.restart('crash');
    target.pass(NATIVE_LONG_LEASE_MS-5001);
    expect(await target.poll(chat,leaseId,true)).toMatchObject({status:200,body:{state:'active'}});
    await target.restart('crash');
    target.pass(NATIVE_LONG_LEASE_MS);
    expect(await target.poll(chat,leaseId,true)).toEqual(refused);
  });

  it.each([['long',NATIVE_LONG_LEASE_MS],['usual',NATIVE_LEASE_MS]] as const)('keeps a %s term promised after an update when a crash follows',async(_name,term)=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    const poll=async(ttlMs:number)=>expect(await target.poll(chat,leaseId,ttlMs===NATIVE_LONG_LEASE_MS))
      .toMatchObject({status:200,body:{state:'active',ttlMs}});
    await poll(NATIVE_LONG_LEASE_MS);
    target.pass(5000);
    await target.restart();
    await poll(NATIVE_LEASE_MS);
    // The term from before the update covers this reply too. The later ones reach beyond it, and none of them is stored.
    for(let left=NATIVE_LONG_LEASE_MS-term+5000;left>0;left-=5000){target.pass(5000);await poll(term);}
    target.pass(5000);
    await target.restart('crash');
    target.pass(term-5001);
    await poll(NATIVE_LEASE_MS);
  });

  it('uses the record of a stop for one start only, and leaves it readable for an earlier release',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    await target.poll(chat,leaseId,true);
    await target.restart();
    const record=structuredClone(target.data.get(CLOSING));
    expect(record).toEqual({deadlines:{[leaseId]:1000+NATIVE_LONG_LEASE_MS}});
    // Nobody has answered yet: another stop counts as before, with the same deadlines.
    await target.restart();await target.restart();
    expect(target.data.get(CLOSING)).toEqual(record);
    target.pass(NATIVE_LONG_LEASE_MS);
    expect(await target.poll(chat,leaseId,true)).toEqual(refused);
  });

  it('writes the long term down once, and gives the usual one when it cannot',async()=>{
    const target=await pool(2),other={...chat,threadId:'thread-two'};
    const {leaseId}=await target.start(chat),second=await target.start(other);
    target.kv.set.mockClear();
    target.kv.set.mockRejectedValueOnce(new Error('disk full'));
    expect(await target.poll(chat,leaseId,true)).toMatchObject({status:200,body:{state:'active',ttlMs:NATIVE_LEASE_MS}});
    for(let i=0;i<3;i++)for(const [who,id] of [[chat,leaseId],[other,second.leaseId]] as const)
      expect((await target.poll(who,id,true)).body.ttlMs).toBe(NATIVE_LONG_LEASE_MS);
    expect(target.kv.set).toHaveBeenCalledTimes(3);
    expect(target.data.get('native-agy-long-terms-v1')).toEqual({leases:[leaseId,second.leaseId]});
    await target.post(chat,{action:'release',leaseId,stopped:true});
    const third=await target.start(chat);
    expect((await target.poll(chat,third.leaseId,true)).body.ttlMs).toBe(NATIVE_LONG_LEASE_MS);
    expect(target.data.get('native-agy-long-terms-v1')).toEqual({leases:[second.leaseId,third.leaseId]});
  });

  it('does not get a longer term from restarts',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    for(let i=0;i<3;i++){target.pass(NATIVE_LEASE_MS/3);await target.restart();}
    expect(await target.poll(chat,leaseId)).toEqual(refused);
  });

  it('keeps all sessions of a full account and lets nobody in before they answered',async()=>{
    const target=await pool(2);
    const second={...chat,threadId:'thread-two'},third={...chat,threadId:'thread-three'};
    const a=await target.start(chat),b=await target.start(second);
    await target.restart();
    const waiting=await target.start(third);
    expect((await target.poll(third,waiting.leaseId)).body).toMatchObject({state:'queued',wait:{reason:'uncertain',uncertain:2}});
    expect((await target.poll(chat,a.leaseId)).body.state).toBe('active');
    expect((await target.poll(third,waiting.leaseId)).body).toMatchObject({state:'queued',wait:{reason:'account-capacity',active:1,uncertain:1}});
    expect((await target.poll(second,b.leaseId)).body.state).toBe('active');
    expect((await target.poll(third,waiting.leaseId)).body).toMatchObject({state:'queued',wait:{reason:'account-capacity',active:2,capacity:2}});
    await target.post(chat,{action:'release',leaseId:a.leaseId,stopped:true});
    expect((await target.poll(third,waiting.leaseId)).body.state).toBe('active');
  });

  it('keeps the slot of a session whose owner is gone, by the ordinary rules',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(task,'task',process);
    await target.restart();
    // As long as its machine does not confirm the stop, nothing becomes free before or after the term.
    target.sessions.verifyExternalTask=async()=>({verdict:'kept',reason:'receipt-missing'});
    expect(await target.sessions.reconcileNativeProcesses(async()=>true)).toBe(0);
    target.pass(NATIVE_LEASE_MS);
    const waiting=await target.start(chat);
    expect(target.stored(leaseId)).toBe('uncertain');
    expect((await target.poll(chat,waiting.leaseId)).body).toMatchObject({state:'queued',wait:{reason:'uncertain'}});
    expect(await target.poll(task,leaseId)).toEqual(refused);
    // Neither does another restart revive it.
    await target.restart('crash');
    expect(await target.poll(task,leaseId)).toEqual(refused);
    target.sessions.verifyExternalTask=async()=>({verdict:'stopped'});
    expect(await target.sessions.reconcileNativeProcesses(async()=>true)).toBe(1);
  });

  it('stays closed to everybody but its owner',async()=>{
    const target=await pool();
    const {leaseId,input}=await target.start(chat);
    await target.restart();
    for(const other of [{...chat,threadId:'thread-two'},{...chat,hostId:'external_launcher'},{...chat,projectId:'project-two'},
      {...chat,purpose:'autopilot' as const},task]){
      expect(await target.poll(other,leaseId)).toEqual({status:403,body:{error:'native-lease-denied'}});
      expect((await target.post(other,{action:'release',leaseId,completed:true})).status).toBe(403);
    }
    expect((await target.post(chat,input,process)).body).toEqual({error:'native-session-bound'});
    expect(await target.state(leaseId)).toBe('uncertain');
    expect((await target.poll(chat,leaseId)).status).toBe(200);
  });

  it('is checked against the network, the project and the executor before it goes on',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    await target.restart();
    target.admit.mockRejectedValueOnce(new GuardRequiredError('agy',true,'timeout'));
    expect(await target.poll(chat,leaseId)).toEqual({status:503,body:{error:'native-guard-unavailable'}});
    target.admit.mockRejectedValueOnce(new GuardRequiredError('agy',false));
    expect(await target.poll(chat,leaseId)).toEqual({status:403,body:{error:'native-guard-blocked'}});
    expect(await target.state(leaseId)).toBe('uncertain');
    await target.sessions.setManaged(false);
    expect((await target.poll(chat,leaseId)).status).toBe(503);
    await target.sessions.setManaged(true);
    // The active poll budget and the drain exception apply as before the restart.
    target.sessions.admissionCheck=active=>{if(!active?.())throw Error('maintenance');};
    expect((await target.poll(chat,leaseId)).status).toBe(200);
    expect(target.admit).toHaveBeenLastCalledWith('linux-host',chat,expect.objectContaining({active:true}));

    const state=target.data.get(SESSIONS) as {executors:{callerIds:string[]}[]};
    state.executors[0].callerIds=['external_launcher'];
    await target.restart('crash');
    expect(await target.poll(chat,leaseId)).toEqual({status:403,body:{error:'native-executor-denied'}});
  });

  it('waits for its owner again when the heartbeat is cut off while it is being stored',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    await target.restart('crash');
    const stop=new AbortController();
    target.kv.set.mockImplementationOnce(async(key,value)=>{target.data.set(key,structuredClone(value));stop.abort();});
    await expect(target.sessions.request(chat,{action:'poll',leaseId},undefined,undefined,
      {signal:stop.signal,started:performance.now(),onCheck:()=>{}})).rejects.toThrow();
    expect(await target.state(leaseId)).toBe('uncertain');
    expect((await target.poll(chat,leaseId)).status).toBe(200);
  });
});

describe('a lease that was uncertain for another reason',()=>{
  it('stays so when its term ran out before the stop, seen or not',async()=>{
    for(const seen of [true,false]){
      const target=await pool();
      const {leaseId}=await target.start(chat);
      target.pass(NATIVE_LEASE_MS);
      // The refused request sees the expiry, but only the next write would store it.
      if(seen)expect(await target.poll(chat,leaseId)).toEqual(refused);
      await target.restart();
      expect(await target.poll(chat,leaseId)).toEqual(refused);
      expect(target.stored(leaseId)).toBe('uncertain');
    }
  });

  it('stays so when its term ran out during the pause',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    await target.sessions.close();
    target.pass(NATIVE_LEASE_MS);
    await target.restart('crash');
    expect(await target.poll(chat,leaseId)).toEqual(refused);
  });

  it('stays so for an unfinished unlock, and goes on after a completed one',async()=>{
    for(const [unlock,status] of [['issued',409],['consumed',409],['uncertain',409],['completed',200]] as const){
      const target=await pool();
      const {leaseId}=await target.start(chat);
      const state=target.data.get(SESSIONS) as {leases:Record<string,unknown>[]};
      state.leases[0].unlock={requestId:randomUUID(),deadline:20_000,state:unlock};
      await target.restart('crash');
      expect((await target.poll(chat,leaseId)).status).toBe(status);
      expect(target.stored(leaseId)).toBe(status===200?'active':'uncertain');
    }
  });

  it('stays so for a diagnostic, which keeps the account to itself',async()=>{
    const target=await pool(2);
    const {leaseId}=await target.start(catalogCaller);
    (target.data.get(SESSIONS) as {leases:{kind:string}[]}).leases[0].kind='diagnostic';
    await target.restart('crash');
    expect(await target.poll(catalogCaller,leaseId)).toEqual({status:403,body:{error:'native-diagnostic-denied'}});
    const waiting=await target.start(chat);
    expect((await target.poll(chat,waiting.leaseId)).body).toMatchObject({state:'queued',wait:{reason:'uncertain'}});
  });
});

describe('a request that meets the restart',()=>{
  it('repeats an acquire with a lost reply: the lease is queued, and the first poll starts it',async()=>{
    const target=await pool();
    const {leaseId,input}=await target.start(task,'task',process);
    await target.restart();
    target.pass(1000);
    const again=await target.post(task,input,process);
    expect(again).toMatchObject({status:200,body:{leaseId,state:'queued',wait:{reason:'uncertain'}}});
    // The repetition itself neither revives nor prolongs the lease.
    expect(await target.state(leaseId)).toBe('uncertain');
    target.pass(NATIVE_LEASE_MS-1001);
    expect((await target.poll(task,leaseId)).body.state).toBe('active');
  });

  it('accepts the end of a turn from the owner, but not after the term',async()=>{
    for(const [late,status] of [[0,200],[NATIVE_LEASE_MS,409]] as const){
      const target=await pool();
      const {leaseId}=await target.start(chat);
      await target.restart();
      target.pass(late);
      expect((await target.post(chat,{action:'release',leaseId,completed:true})).status).toBe(status);
      expect(await target.state(leaseId)).toBe(status===200?undefined:'uncertain');
    }
  });

  it('answers a check that the stop cut off with a status that launchers repeat',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    target.sessions.stopping=true;
    target.admit.mockRejectedValueOnce(new GuardRequiredError('agy',true,'rpc_failed'));
    expect(await target.poll(chat,leaseId)).toEqual({status:502,body:{error:'POOL_SHUTTING_DOWN'}});
    expect(target.rejections.at(-1)).toMatchObject({status:502,code:'POOL_SHUTTING_DOWN'});
    target.admit.mockRejectedValueOnce(new GuardRequiredError('agy',false));
    expect((await target.poll(chat,leaseId)).status).toBe(403);
    expect((await target.poll(chat,leaseId)).status).toBe(200);
  });

  it('starts without a readable record of the stop',async()=>{
    const target=await pool();
    const {leaseId}=await target.start(chat);
    await target.sessions.close();
    target.data.set(CLOSING,{deadlines:'unreadable'});
    await target.restart('crash');
    expect((await target.poll(chat,leaseId)).status).toBe(200);
  });
});
