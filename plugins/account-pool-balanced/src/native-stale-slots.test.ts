import {afterEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {watchInterrupted,INTERRUPTED_CHECK_MS} from './native-interrupted.js';
import {GuardRequiredError} from './network-errors.js';
import {NativeSessions,nativeHttp,NATIVE_LEASE_MS,NATIVE_LONG_LEASE_MS,type NativeCaller,type NativeExternalTaskVerifier} from './native-sessions.js';

// Synthetic identities only: one subscription on two machines.
const machine=(name:string)=>({id:`executor-${name}`,accountId:'subscription-one',hostId:`host-${name}`,callerIds:[`host-${name}`,'external_launcher'],
  catalogCallerIds:[`host-${name}`],projectIds:['project-one'],enabled:true,autopilotAllowed:true});
const a=machine('a'),b=machine('b');
type Machine=ReturnType<typeof machine>;
const chat=(on:Machine,threadId:string):NativeCaller=>({hostId:on.hostId,projectId:'project-one',threadId});
const reader=(on:Machine):NativeCaller=>({hostId:on.hostId,projectId:'project-one'});
const task:NativeCaller={hostId:'external_launcher',projectId:'project-one',purpose:'autopilot'};
const unit=(digit:string)=>`linux-systemd/1858e38e-2aa0-4f82-a565-1e154b3adcf9/23456/pid:[4026531836]/oxi-agy-${digit.repeat(32)}.service`;
const stopped=async()=>true,alive=async()=>false,offline=async()=>{throw Error('offline');};

afterEach(()=>{vi.useRealTimers();});

const gate=()=>{
  let open=()=>{};
  return {opened:new Promise<void>(resolve=>{open=resolve;}),open:()=>open()};
};
async function pool(capacity=2){
  const data=new Map<string,unknown>();
  const kv={get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:async(key:string,value:unknown)=>{data.set(key,structuredClone(value));}};
  let now=1000;
  const admit=vi.fn(async(_hostId:string,_caller:NativeCaller,budget?:{direct?:boolean})=>{if(budget)budget.direct=true;});
  const open=async()=>{const next=new NativeSessions(kv,()=>now,admit);await next.initialize();return next;};
  const target={sessions:await open(),data,admit,pass:(ms:number)=>{now+=ms;},
    restart:async()=>{await target.sessions.close();target.sessions=await open();},
    post:async(who:NativeCaller,input:unknown,process?:string,long=false)=>{
      const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',body:JSON.stringify(input),
        headers:{'x-bb-account-pool-token':'fixture-credential',...(process?{'x-bb-native-linux-task-process':process}:{}),
          ...(long?{'x-bb-native-max-lease-ms':String(NATIVE_LONG_LEASE_MS)}:{})}}),target.sessions,async()=>who);
      return {status:response.status,body:await response.json()};
    },
    poll:(who:NativeCaller,leaseId:string,long=false)=>target.post(who,{action:'poll',leaseId},undefined,long),
    acquire:(on:Machine,who:NativeCaller,process?:string,kind='task')=>
      target.post(who,{action:'acquire',executorId:on.id,sessionId:randomUUID(),kind},process),
    start:async(on:Machine,who:NativeCaller,process?:string)=>{
      const {body}=await target.acquire(on,who,process);
      expect(body.state).toBe('active');
      return body.leaseId as string;
    },
    /** This machine falls asleep in the middle of a session. */
    lose:async(leaseId:string,...others:[NativeCaller,string][])=>{
      for(let left=NATIVE_LEASE_MS;left>0;left-=10_000){target.pass(10_000);for(const [who,id] of others)await target.poll(who,id);}
      expect(await target.state(leaseId)).toBe('uncertain');
    },
    state:async(leaseId:string)=>{
      const lease=(await target.sessions.snapshot()).leases.find(l=>l.id===leaseId);
      return lease&&(lease.state==='active'&&lease.deadline<=now?'uncertain':lease.state);
    },
    account:async()=>(await target.sessions.accounts(true)).accounts[0]!,
  };
  for(const executor of [a,b])await target.sessions.configure(executor);
  await target.sessions.setManaged(true);
  if(capacity>1)await target.sessions.updateAccount({accountId:a.accountId,
    expectedRevision:(await target.sessions.accounts()).selectionRevision,maxConcurrentSessions:capacity});
  return target;
}

describe('a session whose stop nobody has confirmed',()=>{
  it('holds its own place, and the others go on on every machine',async()=>{
    const target=await pool(3);
    const lost=await target.start(a,chat(a,'thread-lost'),unit('1'));
    await target.lose(lost);
    const second=await target.start(b,chat(b,'thread-two'));
    await target.start(a,chat(a,'thread-three'));
    expect(await target.account()).toMatchObject({active:2,uncertain:1,admission:{state:'slots-full'}});
    // Its place is not given away, and a running session can make room for the next.
    const waiting=await target.acquire(b,chat(b,'thread-four'));
    expect(waiting.body).toMatchObject({state:'queued',wait:{reason:'account-capacity',active:2,capacity:3,uncertain:1}});
    await target.post(chat(b,'thread-two'),{action:'release',leaseId:second,stopped:true});
    expect((await target.poll(chat(b,'thread-four'),waiting.body.leaseId)).body.state).toBe('active');
    expect(await target.state(lost)).toBe('uncertain');
  });

  it('leaves the account in the choice while a place is free',async()=>{
    const target=await pool(2);
    await target.lose(await target.start(a,chat(a,'thread-lost'),unit('1')));
    expect(await target.account()).toMatchObject({uncertain:1,admission:{state:'quota-unknown'},summary:{eligible:true}});
    const single=await pool(1);
    await single.lose(await single.start(a,chat(a,'thread-lost'),unit('1')));
    expect(await single.account()).toMatchObject({uncertain:1,admission:{state:'slots-full'},summary:{eligible:false}});
  });

  it('keeps its own chat closed, on this machine and on others',async()=>{
    const target=await pool(3);
    await target.lose(await target.start(a,chat(a,'thread-lost'),unit('1')));
    for(const on of [a,b])expect(await target.acquire(on,chat(on,'thread-lost'))).toEqual({status:409,body:{error:'native-thread-already-bound'}});
    await target.start(b,chat(b,'thread-two'));
  });

  it('keeps a second process of its chat waiting when that one came while there was a single place',async()=>{
    const target=await pool(1),same=chat(a,'thread-lost');
    const lost=await target.start(a,same,unit('1'));
    const second=(await target.acquire(a,same)).body.leaseId as string;
    await target.sessions.updateAccount({accountId:a.accountId,expectedRevision:(await target.sessions.accounts()).selectionRevision,maxConcurrentSessions:2});
    await target.lose(lost,[same,second]);
    expect((await target.poll(same,second)).body).toMatchObject({state:'queued',wait:{reason:'uncertain',active:0,capacity:2}});
    // It does not hold up the chats behind it either.
    await target.start(b,chat(b,'thread-two'));
    expect(await target.sessions.reconcileNativeProcesses(stopped)).toBe(1);
    await target.post(chat(b,'thread-two'),{action:'release',leaseId:(await target.account()).leases!.find(l=>l.threadId==='thread-two')!.leaseId,stopped:true});
    expect((await target.poll(same,second)).body.state).toBe('active');
  });

  it('is named as the reason once such sessions hold every place',async()=>{
    const target=await pool(2);
    const one=await target.start(a,chat(a,'thread-one'),unit('1')),two=await target.start(a,chat(a,'thread-two'),unit('2'));
    await target.lose(one);
    expect(await target.state(two)).toBe('uncertain');
    const waiting=await target.acquire(b,chat(b,'thread-three'));
    expect(waiting.body).toMatchObject({state:'queued',wait:{reason:'uncertain',active:0,capacity:2,uncertain:2}});
    expect((await target.account()).leases).toContainEqual(expect.objectContaining({leaseId:waiting.body.leaseId,waitReason:'uncertain'}));
    expect(await target.sessions.reconcileNativeProcesses(async(_host,binding)=>'unit' in binding&&binding.unit.includes('1111'))).toBe(1);
    expect((await target.poll(chat(b,'thread-three'),waiting.body.leaseId)).body.state).toBe('active');
  });

  it('lets a finished chat make room for others, but not for a second process of its own chat',async()=>{
    const target=await pool(1),same=chat(a,'thread-lost'),idle=['thread-idle','thread-rest'].map(id=>chat(b,id));
    target.sessions.turnState=async()=>({finished:true,since:0});
    const lost=await target.start(a,same,unit('1')),second=(await target.acquire(a,same)).body.leaseId as string;
    await target.sessions.updateAccount({accountId:a.accountId,expectedRevision:(await target.sessions.accounts()).selectionRevision,maxConcurrentSessions:3});
    const warm=[await target.start(b,idle[0]!),await target.start(b,idle[1]!)];
    await target.lose(lost,[same,second],[idle[0]!,warm[0]!],[idle[1]!,warm[1]!]);
    const beat=async(who:NativeCaller,leaseId:string)=>{
      const reply=await target.sessions.request(who,{action:'poll',leaseId},undefined,undefined,
        {signal:new AbortController().signal,started:performance.now(),onCheck:()=>{},stopsIfIdle:true});
      await new Promise(resolve=>setImmediate(resolve));
      return reply;
    };
    const asked=async()=>{let count=0;for(const at of [0,1])if((await beat(idle[at]!,warm[at]!)).stopIfIdle)count++;return count;};
    await asked();await beat(same,second);
    expect(await asked()).toBe(0);
    const other=chat(b,'thread-other'),waiting=(await target.acquire(b,other)).body.leaseId as string;
    await beat(other,waiting);
    expect(await asked()).toBe(1);
  });

  it('is told apart from a full account when its own launcher asks again',async()=>{
    const target=await pool(3);
    const lost=await target.start(a,task,unit('1')),rejections:unknown[]=[];
    await target.lose(lost);
    await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',body:JSON.stringify({action:'poll',leaseId:lost}),
      headers:{'x-bb-account-pool-token':'fixture-credential'}}),target.sessions,async()=>task,event=>rejections.push(event));
    expect(rejections).toMatchObject([{code:'native-stop-unconfirmed',admission:{reason:'uncertain',active:0,capacity:3,uncertain:1}}]);
  });

  it('counts in the share of ordinary chats, so the reserve stays free',async()=>{
    const target=await pool(3);
    const policy=await target.sessions.priorityReserve(a.accountId);
    expect(await target.sessions.updatePriorityReserve({accountId:a.accountId,expectedRevision:policy!.revision,reservedSlots:1,priorityThreadIds:['thread-first']},'bb-client'))
      .toMatchObject({state:'saved'});
    const one=await target.start(a,chat(a,'thread-one'),unit('1'));
    await target.start(a,chat(a,'thread-two'),unit('2'));
    await target.lose(one);
    expect((await target.acquire(b,chat(b,'thread-three'))).body).toMatchObject({state:'queued',wait:{reason:'uncertain',active:0,capacity:2}});
    await target.start(b,chat(b,'thread-first'));
  });

  it('does not stand in the way of the list of models',async()=>{
    const target=await pool(1);
    await target.lose(await target.start(a,chat(a,'thread-lost'),unit('1')));
    const listed=await target.acquire(b,reader(b),undefined,'catalog');
    expect((await target.poll(reader(b),listed.body.leaseId)).body.state).toBe('active');
  });

  it('keeps diagnostics, the exit, the projects and the removal of the account closed',async()=>{
    const target=await pool(3);
    const lost=await target.start(a,chat(a,'thread-lost'),unit('1'));
    await target.lose(lost);
    const input={accountId:a.accountId,executorId:b.id,hostId:b.hostId,projectId:'project-one',model:'model-one'},launch=vi.fn();
    await expect(target.sessions.probe(input,async()=>true,launch)).rejects.toMatchObject({code:'native-diagnostic-busy',detail:{admission:{reason:'uncertain',uncertain:1}}});
    expect(launch).not.toHaveBeenCalled();
    expect((await target.sessions.preflight({...input},async()=>({protocol:1}))).checks.idle).toBe(false);
    await expect(target.sessions.configure({...a,projectIds:['project-two']})).rejects.toMatchObject({code:'native-executor-busy'});
    await target.sessions.setEnabled(a.accountId,false);
    await expect(target.sessions.removeAccount(a.accountId)).rejects.toMatchObject({code:'native-executor-busy'});
    // The end of a turn is no proof of a stop, only the launcher's word about the process is.
    expect(await target.post(chat(a,'thread-lost'),{action:'release',leaseId:lost,completed:true})).toEqual({status:409,body:{error:'native-stop-unconfirmed'}});
    expect(await target.post(chat(a,'thread-lost'),{action:'release',leaseId:lost,stopped:true})).toEqual({status:200,body:{released:true}});
  });

  it('lets no unlock begin beside it',async()=>{
    const target=await pool(3),launch=vi.fn(async()=>{}),{sessions}=target;
    (sessions as unknown as {launchUnlock:unknown}).launchUnlock=launch;
    (sessions as unknown as {validateExecution:unknown}).validateExecution=()=>{};
    await sessions.configure({...b,execution:{runtimeId:'runtime-one',gatewayId:'gateway-one',runtimeSha256:'a'.repeat(64),profile:{id:'fixture-exit',version:1}},
      unlock:{profile:'fixture-profile',operation:'prepared-native-keyring-unlock'}});
    const locked=chat(b,'thread-locked'),mine=await target.start(b,locked),lost=await target.start(a,chat(a,'thread-lost'),unit('1'));
    await target.lose(lost,[locked,mine]);
    await expect(sessions.request(locked,{action:'unlock-start',leaseId:mine})).rejects.toMatchObject({code:'native-stop-unconfirmed'});
    expect(launch).not.toHaveBeenCalled();
    // Nor is such a session admitted.
    const next=chat(b,'thread-next');
    expect((await target.acquire(b,next)).body).toMatchObject({state:'queued',wait:{reason:'uncertain',active:1,capacity:3}});
    expect(await sessions.reconcileNativeProcesses(stopped)).toBe(1);
    await sessions.request(locked,{action:'unlock-start',leaseId:mine});
    expect(launch).toHaveBeenCalledOnce();
  });

  it('leaves the free places to ordinary chats while an unlock waits for its end',async()=>{
    const target=await pool(3),{sessions}=target;
    (sessions as unknown as {validateExecution:unknown}).validateExecution=()=>{};
    await sessions.configure({...b,execution:{runtimeId:'runtime-one',gatewayId:'gateway-one',runtimeSha256:'a'.repeat(64),profile:{id:'fixture-exit',version:1}},
      unlock:{profile:'fixture-profile',operation:'prepared-native-keyring-unlock'}});
    await target.lose(await target.start(a,chat(a,'thread-lost'),unit('1')));
    const locked=chat(b,'thread-locked'),{body}=await target.acquire(b,locked);
    expect(body).toMatchObject({state:'queued',wait:{reason:'uncertain'}});
    await target.start(a,chat(a,'thread-two'));
    // It has no claim on the last place either when an account is chosen for a new chat.
    const room=()=>(sessions as unknown as {hasRoom:(executor:unknown,caller:NativeCaller)=>boolean}).hasRoom(a,chat(a,'thread-three'));
    expect(room()).toBe(true);
    const three=await target.start(a,chat(a,'thread-three'));
    expect((await target.poll(locked,body.leaseId)).body).toMatchObject({state:'queued',wait:{reason:'uncertain',active:2,capacity:3}});
    // Without a machine that takes ordinary chats, the account stands still.
    expect(await target.account()).not.toHaveProperty('heldByStop');
    await sessions.updateAccount({accountId:a.accountId,expectedRevision:(await sessions.accounts()).selectionRevision,executor:{id:a.id,enabled:false}});
    expect(await target.account()).toMatchObject({uncertain:1,heldByStop:true});
    await sessions.updateAccount({accountId:a.accountId,expectedRevision:(await sessions.accounts()).selectionRevision,executor:{id:a.id,enabled:true}});
    // Once the stop is confirmed, it is the first in the queue again.
    expect(await sessions.reconcileNativeProcesses(stopped)).toBe(1);
    expect(room()).toBe(false);
    expect((await target.acquire(a,chat(a,'thread-four'))).body).toMatchObject({state:'queued',wait:{reason:'queued-ahead'}});
    expect((await target.poll(locked,body.leaseId)).body.state).toBe('active');
    expect(await target.state(three)).toBe('active');
  });

  it('holds the whole account for an unfinished unlock',async()=>{
    const target=await pool(3);
    const lost=await target.start(a,chat(a,'thread-lost'));
    const [lease]=(target.data.get('native-agy-sessions-v1') as {leases:Record<string,unknown>[]}).leases;
    await target.sessions.close();
    lease!.unlock={requestId:randomUUID(),deadline:20_000,state:'consumed'};
    await target.restart();
    expect((await target.acquire(b,chat(b,'thread-two'))).body).toMatchObject({state:'queued',wait:{reason:'uncertain',active:0,capacity:3}});
    expect(target.sessions.checkInterrupted(stopped).left).toBe(false);
    expect(await target.state(lost)).toBe('uncertain');
    // The owner sees that nothing starts although two places are free. A project learns only the reason.
    expect(await target.account()).toMatchObject({uncertain:1,maxConcurrentSessions:3,heldByStop:true});
    expect((await target.sessions.accounts(true,'project-one')).accounts[0]).not.toHaveProperty('heldByStop');
  });
});

describe('a session that the restart of BB has cut off',()=>{
  /** Two sessions with a process each, one per machine, right after the restart. */
  const restarted=async(capacity=2)=>{
    const target=await pool(capacity);
    const one=await target.start(a,chat(a,'thread-one'),unit('1')),two=await target.start(b,chat(b,'thread-two'),unit('2'));
    await target.restart();
    return {...target,target,one,two};
  };
  const check=(target:Awaited<ReturnType<typeof pool>>,verify:Parameters<NativeSessions['checkInterrupted']>[0])=>target.sessions.checkInterrupted(verify).done;

  it('frees the place of a dead process at once, long before its term ends',async()=>{
    const {target,one,two}=await restarted();
    const waiting=await target.acquire(a,chat(a,'thread-three'));
    expect(waiting.body).toMatchObject({state:'queued',wait:{reason:'uncertain',active:0,capacity:2,uncertain:2}});
    const verify=vi.fn(async(hostId:string)=>hostId===a.hostId);
    expect(await check(target,verify)).toBe(1);
    expect(verify.mock.calls.map(([hostId])=>hostId).sort()).toEqual([a.hostId,b.hostId]);
    expect(await target.state(one)).toBeUndefined();
    expect((await target.poll(chat(a,'thread-three'),waiting.body.leaseId)).body.state).toBe('active');
    // The other one is alive: nothing about it has changed, and its owner takes the place back.
    expect(await target.sessions.uncertainLeases()).toMatchObject([{leaseId:two,reason:'lease-not-expired'}]);
    expect((await target.poll(chat(b,'thread-two'),two)).body.state).toBe('active');
  });

  it.each([['a living process',alive],['a silent machine',offline],['an answer that is none',async()=>undefined as unknown as boolean]])(
    'changes nothing on %s: the term, the reason and the right of the owner stay',async(_name,verify)=>{
      const {target,one}=await restarted();
      const before=await target.sessions.snapshot(),detail=await target.sessions.leaseDetail(one);
      expect(await check(target,verify)).toBe(0);
      expect(await target.sessions.snapshot()).toEqual(before);
      expect(await target.sessions.leaseDetail(one)).toEqual(detail);
      target.pass(NATIVE_LEASE_MS-10_000);
      expect((await target.poll(chat(a,'thread-one'),one)).body.state).toBe('active');
    });

  it('is not asked about without a process to ask about',async()=>{
    const target=await pool();
    const lost=await target.start(a,chat(a,'thread-one'));
    await target.restart();
    const verify=vi.fn(stopped);
    expect(target.sessions.checkInterrupted(verify).left).toBe(false);
    expect(await target.sessions.reconcileNativeProcesses(verify)).toBe(0);
    expect(verify).not.toHaveBeenCalled();
    expect(await target.state(lost)).toBe('uncertain');
  });

  it.each(['before','during','after'] as const)('belongs to its owner once that one speaks: the machine answers %s the claim',async moment=>{
    const target=await pool(),who=chat(a,'thread-one');
    const one=await target.start(a,who,unit('1'));
    // The rest of a long term outlasts what a claim grants, so the claim leaves the deadline as it is.
    await target.poll(who,one,true);
    await target.restart();
    const deadline=async()=>(await target.sessions.snapshot()).leases[0]!.deadline,before=await deadline();
    const asked=gate(),answer=gate(),claimed=gate(),guard=gate();
    const checking=check(target,async()=>{asked.open();await answer.opened;return true;});
    await asked.opened;
    if(moment==='before'){
      answer.open();
      expect(await checking).toBe(1);
      expect(await target.poll(who,one)).toEqual({status:403,body:{error:'native-lease-denied'}});
      return;
    }
    target.admit.mockImplementationOnce(async()=>{claimed.open();await guard.opened;});
    const claim=target.poll(who,one);
    await claimed.opened;
    if(moment==='after'){guard.open();await claim;}
    answer.open();
    expect(await checking).toBe(0);
    guard.open();
    expect(await claim).toMatchObject({status:200,body:{state:'active'}});
    expect(await target.state(one)).toBe('active');
    expect(await deadline()).toBe(before);
    // Nor is it asked about again.
    expect(target.sessions.checkInterrupted(stopped).left).toBe(false);
  });

  it('stays with an owner whose first word met an unreachable Guard',async()=>{
    const target=await pool(),who=chat(a,'thread-one');
    const one=await target.start(a,who,unit('1'));
    await target.restart();
    target.admit.mockRejectedValueOnce(new GuardRequiredError('agy',true,'timeout'));
    expect((await target.poll(who,one)).status).toBe(503);
    const verify=vi.fn(stopped);
    expect(target.sessions.checkInterrupted(verify).left).toBe(false);
    expect(await target.sessions.reconcileNativeProcesses(verify)).toBe(0);
    expect(verify).not.toHaveBeenCalled();
    expect((await target.poll(who,one)).body.state).toBe('active');
  });

  it('is released for an external task on the verdict of its machine, and the owner still gets the acknowledgement',async()=>{
    const target=await pool(1);
    const lost=await target.start(a,task,unit('1'));
    await target.restart();
    const verdicts:Awaited<ReturnType<NativeExternalTaskVerifier>>[]=[{verdict:'kept',reason:'controller-alive'},{verdict:'kept',reason:'receipt-missing'},{verdict:'stopped'}];
    target.sessions.verifyExternalTask=async(hostId,{leaseId})=>{expect([hostId,leaseId]).toEqual([a.hostId,lost]);return verdicts.shift()!;};
    expect((await target.acquire(b,task,unit('2'))).body).toMatchObject({state:'queued',wait:{reason:'uncertain',active:0,capacity:1,uncertain:1}});
    for(const released of [0,0,1]){
      expect(await target.state(lost)).toBe('uncertain');
      expect(await check(target,stopped)).toBe(released);
    }
    expect((await target.sessions.snapshot()).externalAudit!.map(({event})=>event)).not.toContain('kept');
    expect(await target.post(task,{action:'release',leaseId:lost,stopped:true})).toEqual({status:200,body:{released:true}});
  });

  it('is asked about every two seconds until its machine is back, and a silent one holds up nobody',async()=>{
    vi.useFakeTimers({toFake:['setInterval','clearInterval']});
    const {target,one,two}=await restarted();
    const released=vi.fn(),failed=vi.fn(),calls:string[]=[];
    let answers:((stopped:boolean)=>void)|undefined,back=false;
    const verify=vi.fn((hostId:string)=>{
      calls.push(hostId);
      if(hostId===b.hostId)return new Promise<boolean>(resolve=>{answers=resolve;});
      return back?Promise.resolve(true):Promise.reject(Error('offline'));
    });
    const end=watchInterrupted(()=>target.sessions.checkInterrupted(verify),released,failed);
    const settle=async()=>{for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));};
    const tick=async()=>{target.pass(INTERRUPTED_CHECK_MS);vi.advanceTimersByTime(INTERRUPTED_CHECK_MS);await settle();};
    await settle();
    expect(calls).toEqual([a.hostId,b.hostId]);
    await tick();await tick();
    // The machine that has not answered at all is not asked twice.
    expect(calls).toEqual([a.hostId,b.hostId,a.hostId,a.hostId]);
    back=true;
    await tick();
    expect(await target.state(one)).toBeUndefined();
    expect(await target.state(two)).toBe('uncertain');
    // Its answer comes too late for the pass that asked, and counts all the same.
    answers!(true);
    await settle();
    expect(await target.state(two)).toBeUndefined();
    expect(released.mock.calls.flat().reduce((sum:number,count:number)=>sum+count,0)).toBe(2);
    const asked=calls.length;
    await tick();
    expect([calls.length,vi.getTimerCount(),failed.mock.calls.length]).toEqual([asked,0,0]);
    end();
  });

  it('goes back to the ordinary step at the end of its term',async()=>{
    vi.useFakeTimers({toFake:['setInterval','clearInterval']});
    const {target,one}=await restarted();
    const verify=vi.fn(offline);
    const end=watchInterrupted(()=>target.sessions.checkInterrupted(verify),()=>{},()=>{});
    target.pass(NATIVE_LEASE_MS);
    vi.advanceTimersByTime(INTERRUPTED_CHECK_MS);
    expect(vi.getTimerCount()).toBe(0);
    expect(await target.sessions.reconcileNativeProcesses(offline)).toBe(0);
    expect(await target.sessions.uncertainLeases()).toMatchObject([{leaseId:one,reason:'host-unavailable'},{reason:'host-unavailable'}]);
    expect(await target.sessions.reconcileNativeProcesses(stopped)).toBe(2);
    end();
  });
  it('is no longer asked about after the end of the plugin',async()=>{
    vi.useFakeTimers({toFake:['setInterval','clearInterval']});
    const {target}=await restarted();
    const verify=vi.fn(alive);
    const end=watchInterrupted(()=>target.sessions.checkInterrupted(verify),()=>{},()=>{});
    end();
    expect(vi.getTimerCount()).toBe(0);
    await target.sessions.close();
    expect(target.sessions.checkInterrupted(verify).left).toBe(false);
  });
});
