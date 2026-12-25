import {beforeEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {NativeSessions,nativeHttp,NATIVE_LEASE_MS,NATIVE_OWNER_QUIET_MS,NATIVE_LIVE_VERDICT_HOLD_MS,NATIVE_MANAGEMENT_AUDIT,NATIVE_MANAGEMENT_AUDIT_BYTES,
  type NativeCaller,type NativeExternalTaskVerifier} from './native-sessions.js';
import {NATIVE_RELEASE_ACKNOWLEDGEMENT,nativeManagementAuditSchema,type NativeLeaseDetail} from './native-management-wire.js';

// Synthetic identities only. No real host, account, launcher or process is used.
const caller:NativeCaller={hostId:'host-one',projectId:'project-one',threadId:'thread-one'};
const executor={id:'executor-one',accountId:'subscription-one',hostId:'host-one',label:'Example Google',
  callerIds:['host-one','external_launcher'],catalogCallerIds:['host-one'],projectIds:['project-one'],enabled:true,autopilotAllowed:true};
const other={id:'executor-two',accountId:'subscription-two',hostId:'host-two',callerIds:['host-two'],projectIds:['project-one'],enabled:true,autopilotAllowed:false};
const AUDIT_KEY='native-agy-management-audit-v1';
const STATE_KEY='native-agy-sessions-v1';
function keyed(){
  const data=new Map<string,unknown>();
  return {data,get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:async(key:string,value:unknown)=>{data.set(key,structuredClone(value));}};
}
async function fixture(kv=keyed()){
  let now=1000;
  const sessions=new NativeSessions(kv,()=>now);
  await sessions.initialize();
  await sessions.configure(executor);
  await sessions.configure(other);
  await sessions.setManaged(true);
  return {sessions,kv,at:(value:number)=>{now=value;},now:()=>now,restart:async()=>{
    const next=new NativeSessions(kv,()=>now);
    await next.initialize();
    return next;
  }};
}
const acquire=(executorId=executor.id,extra:object={})=>({action:'acquire',executorId,sessionId:randomUUID(),...extra});
const poll=(leaseId:string)=>({action:'poll',leaseId});
const never=vi.fn(async()=>{throw Error('unexpected host call');});
beforeEach(()=>{never.mockClear();});
const request=(detail:NativeLeaseDetail,patch:object={})=>({leaseId:detail.leaseId,accountId:detail.accountId,executorId:detail.executorId,
  expectedRevision:detail.revision,acknowledgement:NATIVE_RELEASE_ACKNOWLEDGEMENT,...patch} as never);
/** One task lease without a process binding whose heartbeat stopped long ago. */
async function abandoned(target:Awaited<ReturnType<typeof fixture>>,who:NativeCaller=caller){
  const lease=await target.sessions.request(who,acquire());
  expect(lease.state).toBe('active');
  target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
  const detail=await target.sessions.leaseDetail(lease.leaseId!);
  return {leaseId:lease.leaseId!,detail:detail!};
}

describe('emergency release of one uncertain lease',()=>{
  it('shows the lease as the owner must see it and frees exactly that lease',async()=>{
    const target=await fixture();
    const audit=vi.fn();
    target.sessions.onManagementAudit=audit;
    const {leaseId,detail}=await abandoned(target);
    expect(detail).toEqual({leaseId,accountId:'subscription-one',accountLabel:'Example Google',executorId:'executor-one',
      executorHostId:'host-one',kind:'task',phase:'uncertain',caller:{hostId:'host-one',projectId:'project-one',threadId:'thread-one'},
      ageMs:NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS,reason:'no-binding',revision:expect.stringMatching(/^[a-f0-9]{64}$/)});
    // A second uncertain lease on another account must stay untouched.
    const second=await target.sessions.request({hostId:'host-two',projectId:'project-one',threadId:'thread-two'},acquire(other.id));
    target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
    const fresh=(await target.sessions.leaseDetail(leaseId))!;
    expect(fresh.revision).toBe(detail.revision);
    expect(await target.sessions.releaseUncertain(request(fresh),never)).toEqual({state:'released',mode:'emergency'});
    expect(never).not.toHaveBeenCalled();
    expect(await target.sessions.leaseDetail(leaseId)).toBeNull();
    const accounts=(await target.sessions.accounts()).accounts;
    expect(accounts.map(account=>[account.accountId,account.uncertain])).toEqual([['subscription-one',0],['subscription-two',1]]);
    expect((await target.sessions.leaseDetail(second.leaseId!))?.phase).toBe('uncertain');
    expect(audit).toHaveBeenCalledOnce();
    const entry=audit.mock.calls[0]![0];
    expect(entry).toEqual({at:target.now(),action:'lease-emergency-release',origin:'bb-client',leaseId,accountId:'subscription-one',
      executorId:'executor-one',hostId:'host-one',callerId:'host-one',projectId:'project-one',kind:'task',
      ageMs:fresh.ageMs,reason:'no-binding'});
    expect(nativeManagementAuditSchema.safeParse(entry).success).toBe(true);
    const snapshot=await target.sessions.snapshot();
    expect(snapshot.managementAudit).toEqual([entry]);
    expect(snapshot.events.at(-1)).toMatchObject({event:'attested-stopped',executorId:'executor-one'});
    // The account admits new work again.
    const next=await target.sessions.request({...caller,threadId:'thread-next'},acquire());
    expect(next.state).toBe('active');
  });

  it('reports a stop proved by the ordinary host check as verified, never as an emergency',async()=>{
    const target=await fixture();
    const audit=vi.fn();
    target.sessions.onManagementAudit=audit;
    const process={bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',groupId:23456};
    const lease=await target.sessions.request({hostId:'host-one',projectId:'project-one'},acquire(executor.id,{kind:'catalog',catalogProcess:process}));
    target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
    const detail=(await target.sessions.leaseDetail(lease.leaseId!))!;
    expect(detail).toMatchObject({kind:'catalog',phase:'uncertain',reason:'stop-unconfirmed'});
    const verify=vi.fn(async()=>true);
    expect(await target.sessions.releaseUncertain(request(detail),verify)).toEqual({state:'released',mode:'verified'});
    expect(verify).toHaveBeenCalledExactlyOnceWith('host-one',process);
    expect(audit).not.toHaveBeenCalled();
    expect((await target.sessions.snapshot()).events.at(-1)).toMatchObject({event:'released'});
    expect((await target.sessions.snapshot()).managementAudit).toBeUndefined();
  });

  it('keeps a local process when the host returns stopped=false, including a subsequent outage',async()=>{
    const target=await fixture();
    const process={bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',groupId:23456};
    const lease=await target.sessions.request(caller,acquire(),undefined,process);
    target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
    const detail=(await target.sessions.leaseDetail(lease.leaseId!))!;
    const expected={state:'refused',code:'process-alive',live:'stop-unconfirmed'};
    expect(await target.sessions.releaseUncertain(request(detail),async()=>false)).toEqual(expected);
    expect(await target.sessions.releaseUncertain(request(detail),async()=>{throw Error('offline');})).toEqual(expected);
    expect((await target.sessions.snapshot()).managementAudit).toBeUndefined();
  });

  it('protects the process of a diagnostic that has not returned yet',async()=>{
    const target=await fixture();
    const input={accountId:executor.accountId,executorId:executor.id,hostId:executor.hostId,projectId:'project-one'};
    const attempt=vi.fn();
    await target.sessions.probe(input,async()=>true,async launch=>{
      const lease=await target.sessions.request({hostId:input.hostId,projectId:input.projectId},
        acquire(executor.id,{kind:'diagnostic'}),launch.token);
      target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
      const detail=(await target.sessions.leaseDetail(lease.leaseId!))!;
      attempt(await target.sessions.releaseUncertain(request(detail),never));
      return {...input,status:'stop-unconfirmed',verified:false,observedAt:target.now(),catalog:[]};
    });
    expect(attempt).toHaveBeenCalledExactlyOnceWith({state:'refused',code:'process-alive',live:'probe-running'});
  });

  it('rechecks admission when a caller is removed during the guard check',async()=>{
    let resume!:()=>void;
    const pending=new Promise<void>(resolve=>{resume=resolve;});
    const sessions=new NativeSessions(keyed(),()=>1000,()=>pending);
    await sessions.initialize();
    await sessions.configure(executor);
    await sessions.setManaged(true);
    const current=(await sessions.executorCallers(executor.accountId,executor.id))!;
    const acquiring=sessions.request(caller,acquire());
    const edit=await sessions.updateCallers({accountId:executor.accountId,executorId:executor.id,
      expectedRevision:current.revision,callerIds:['host-three'],catalogCallerIds:[]});
    resume();
    await expect(acquiring).rejects.toThrow('native-executor-denied');
    expect(edit.state).toBe('saved');
    expect((await sessions.snapshot()).leases).toEqual([]);
  });

  it('serializes competing emergency confirmations and audits only the winner',async()=>{
    const target=await fixture();
    const {detail}=await abandoned(target);
    const release=()=>target.sessions.releaseUncertain(request(detail),never);
    expect(await Promise.all([release(),release()])).toEqual([
      {state:'released',mode:'emergency'},{state:'refused',code:'lease-gone'},
    ]);
    expect((await target.sessions.snapshot()).managementAudit).toHaveLength(1);
  });

  it('runs the ordinary check first and releases without proof only when the host cannot confirm',async()=>{
    const target=await fixture();
    const process={bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',groupId:23456};
    const lease=await target.sessions.request({hostId:'host-one',projectId:'project-one'},acquire(executor.id,{kind:'catalog',catalogProcess:process}));
    target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
    const detail=(await target.sessions.leaseDetail(lease.leaseId!))!;
    const verify=vi.fn(async()=>{throw Error('host offline');});
    expect(await target.sessions.releaseUncertain(request(detail),verify)).toEqual({state:'released',mode:'emergency'});
    expect(verify).toHaveBeenCalledOnce();
    expect((await target.sessions.snapshot()).managementAudit).toMatchObject([{action:'lease-emergency-release',reason:'host-unavailable',kind:'catalog'}]);
  });

  // Gate table: every row must be refused, and none may change the lease.
  describe('refusals',()=>{
    const cases:Array<[string,(target:Awaited<ReturnType<typeof fixture>>,lease:{leaseId:string;detail:NativeLeaseDetail})=>Promise<object>|object,object]>=[
      ['an unknown lease',(_,{detail})=>request(detail,{leaseId:randomUUID()}),{state:'refused',code:'lease-gone'}],
      ['another account in the request',(_,{detail})=>request(detail,{accountId:'subscription-two'}),{state:'refused',code:'lease-mismatch'}],
      ['another executor in the request',(_,{detail})=>request(detail,{executorId:'executor-two'}),{state:'refused',code:'lease-mismatch'}],
      ['a revision of another record',(_,{detail})=>request(detail,{expectedRevision:'f'.repeat(64)}),{state:'refused',code:'lease-changed'}],
    ];
    it.each(cases)('refuses %s',async(_name,build,expected)=>{
      const target=await fixture();
      const lease=await abandoned(target);
      const audit=vi.fn();
      target.sessions.onManagementAudit=audit;
      expect(await target.sessions.releaseUncertain(await build(target,lease) as never,never)).toEqual(expected);
      expect((await target.sessions.leaseDetail(lease.leaseId))?.revision).toBe(lease.detail.revision);
      expect(audit).not.toHaveBeenCalled();
      expect(never).not.toHaveBeenCalled();
    });

    it('refuses a replayed request after the lease is gone and records nothing twice',async()=>{
      const target=await fixture();
      const {detail}=await abandoned(target);
      const audit=vi.fn();
      target.sessions.onManagementAudit=audit;
      expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'released',mode:'emergency'});
      expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'lease-gone'});
      expect(audit).toHaveBeenCalledOnce();
      // A later lease of the same caller is a new record: the old request cannot reach it.
      const again=await abandoned(target);
      expect(await target.sessions.releaseUncertain(request(detail,{leaseId:again.leaseId}),never)).toEqual({state:'refused',code:'lease-changed'});
      expect((await target.sessions.leaseDetail(again.leaseId))?.phase).toBe('uncertain');
    });

    it('refuses the revision of one lease presented for another',async()=>{
      const target=await fixture();
      const first=await target.sessions.request(caller,acquire());
      const second=await target.sessions.request({hostId:'host-two',projectId:'project-one',threadId:'thread-two'},acquire(other.id));
      target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
      const a=(await target.sessions.leaseDetail(first.leaseId!))!,b=(await target.sessions.leaseDetail(second.leaseId!))!;
      expect(a.revision).not.toBe(b.revision);
      expect(await target.sessions.releaseUncertain(request(a,{expectedRevision:b.revision}),never)).toEqual({state:'refused',code:'lease-changed'});
      expect(await target.sessions.releaseUncertain(request(b,{leaseId:a.leaseId}),never)).toEqual({state:'refused',code:'lease-mismatch'});
      expect((await target.sessions.accounts()).accounts.map(account=>account.uncertain)).toEqual([1,1]);
    });

    it('refuses a queued and an active lease, with the current revision as well',async()=>{
      const target=await fixture();
      const active=await target.sessions.request(caller,acquire());
      const queued=await target.sessions.request({...caller,threadId:'thread-waiting'},acquire());
      expect([active.state,queued.state]).toEqual(['active','queued']);
      for(const [leaseId,phase] of [[active.leaseId!,'active'],[queued.leaseId!,'queued']] as const){
        const detail=(await target.sessions.leaseDetail(leaseId))!;
        expect(detail).toMatchObject({phase,live:'lease-active',reason:'lease-active'});
        expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'not-uncertain',live:'lease-active'});
      }
      expect((await target.sessions.accounts()).accounts[0]).toMatchObject({active:1,queued:1,uncertain:0});
    });

    it('refuses a request prepared before the lease became uncertain',async()=>{
      const target=await fixture();
      const lease=await target.sessions.request(caller,acquire());
      const early=(await target.sessions.leaseDetail(lease.leaseId!))!;
      target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
      expect(await target.sessions.releaseUncertain(request(early),never)).toEqual({state:'refused',code:'lease-changed'});
      expect((await target.sessions.leaseDetail(lease.leaseId!))?.phase).toBe('uncertain');
    });

    it('refuses while the lease deadline has not passed, as after a restart',async()=>{
      const target=await fixture();
      const lease=await target.sessions.request(caller,acquire());
      // A restart quarantines an active lease at once; its process may be running.
      const restarted=await target.restart();
      const detail=(await restarted.leaseDetail(lease.leaseId!))!;
      expect(detail).toMatchObject({phase:'uncertain',live:'lease-not-expired'});
      expect(await restarted.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'process-alive',live:'lease-not-expired'});
      // Contact lives in memory: right after a restart a running owner has not shown up yet.
      target.at(target.now()+NATIVE_LEASE_MS);
      const grace=(await restarted.leaseDetail(lease.leaseId!))!;
      expect(grace.live).toBe('restart-grace');
      expect(await restarted.releaseUncertain(request(grace),never)).toEqual({state:'refused',code:'process-alive',live:'restart-grace'});
      target.at(target.now()+NATIVE_OWNER_QUIET_MS-NATIVE_LEASE_MS);
      const later=(await restarted.leaseDetail(lease.leaseId!))!;
      expect(later.live).toBeUndefined();
      expect(later.revision).toBe(detail.revision);
      expect(await restarted.releaseUncertain(request(later),never)).toEqual({state:'released',mode:'emergency'});
    });

    it('lets a restarted pool hear from a running owner before anything can be released',async()=>{
      const target=await fixture();
      const lease=await target.sessions.request(caller,acquire());
      target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
      const restarted=await target.restart();
      target.at(target.now()+NATIVE_OWNER_QUIET_MS-1);
      await expect(restarted.request(caller,poll(lease.leaseId!))).rejects.toThrow('native-stop-unconfirmed');
      target.at(target.now()+1);
      const detail=(await restarted.leaseDetail(lease.leaseId!))!;
      expect(await restarted.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'process-alive',live:'owner-contact'});
    });

    it('refuses while the owner of the lease still addresses it',async()=>{
      const target=await fixture();
      const lease=await target.sessions.request(caller,acquire());
      target.at(target.now()+NATIVE_LEASE_MS);
      // The client is alive: it keeps polling and is told to stop.
      await expect(target.sessions.request(caller,poll(lease.leaseId!))).rejects.toThrow('native-stop-unconfirmed');
      target.at(target.now()+NATIVE_OWNER_QUIET_MS-1);
      const detail=(await target.sessions.leaseDetail(lease.leaseId!))!;
      expect(detail).toMatchObject({phase:'uncertain',live:'owner-contact'});
      expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'process-alive',live:'owner-contact'});
      // Somebody else naming the lease is not its owner and proves nothing.
      await expect(target.sessions.request({...caller,threadId:'thread-other'},poll(lease.leaseId!))).rejects.toThrow('native-lease-denied');
      target.at(target.now()+1);
      const quiet=(await target.sessions.leaseDetail(lease.leaseId!))!;
      expect(quiet.live).toBeUndefined();
      expect(quiet.revision).toBe(detail.revision);
      expect(await target.sessions.releaseUncertain(request(quiet),never)).toEqual({state:'released',mode:'emergency'});
    });

    it('refuses when the owner comes back during the host check',async()=>{
      const target=await fixture();
      const process={bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',groupId:23456};
      const owner={hostId:'host-one',projectId:'project-one'};
      const lease=await target.sessions.request(owner,acquire(executor.id,{kind:'catalog',catalogProcess:process}));
      target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
      const detail=(await target.sessions.leaseDetail(lease.leaseId!))!;
      const verify=vi.fn(async()=>{
        await expect(target.sessions.request(owner,poll(lease.leaseId!))).rejects.toThrow('native-stop-unconfirmed');
        return false;
      });
      expect(await target.sessions.releaseUncertain(request(detail),verify)).toEqual({state:'refused',code:'process-alive',live:'owner-contact'});
      expect((await target.sessions.leaseDetail(lease.leaseId!))?.phase).toBe('uncertain');
    });

    it('reports a lease its owner released during the host check as gone',async()=>{
      const target=await fixture();
      const process={bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',groupId:23456};
      const owner={hostId:'host-one',projectId:'project-one'};
      const lease=await target.sessions.request(owner,acquire(executor.id,{kind:'catalog',catalogProcess:process}));
      target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
      const detail=(await target.sessions.leaseDetail(lease.leaseId!))!;
      const audit=vi.fn();
      target.sessions.onManagementAudit=audit;
      const verify=vi.fn(async()=>{
        await target.sessions.request(owner,{action:'release',leaseId:lease.leaseId!,stopped:true});
        return false;
      });
      expect(await target.sessions.releaseUncertain(request(detail),verify)).toEqual({state:'refused',code:'lease-gone'});
      expect(audit).not.toHaveBeenCalled();
    });

    it.each(['controller-alive','unit-active','unit-substituted','cgroup-populated'] as const)(
      'refuses an external launch the host reports as %s',async reason=>{
        const target=await fixture();
        const external:NativeCaller={hostId:'external_launcher',projectId:'project-one',purpose:'autopilot'};
        const header='linux-systemd/1858e38e-2aa0-4f82-a565-1e154b3adcf9/23456/pid:[4026531836]/oxi-agy-0123456789abcdef0123456789abcdef.service';
        const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',
          headers:{'x-bb-account-pool-token':'fixture-credential','x-bb-native-linux-task-process':header},
          body:JSON.stringify({...acquire(),kind:'task'})}),target.sessions,async()=>external);
        const {leaseId}=await response.json() as {leaseId:string};
        target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
        const verdicts:Array<Awaited<ReturnType<NativeExternalTaskVerifier>>>=[{verdict:'kept',reason}];
        target.sessions.verifyExternalTask=async()=>verdicts[0]!;
        const detail=(await target.sessions.leaseDetail(leaseId))!;
        expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'process-alive',live:reason});
        expect((await target.sessions.leaseDetail(leaseId))).toMatchObject({phase:'uncertain',reason,live:reason});
        // A quick second check that merely fails to see the process changes nothing.
        for(const next of [{verdict:'kept',reason:'host-check-failed'},{verdict:'kept',reason:'receipt-missing'}] as const){
          verdicts[0]=next;
          expect(await target.sessions.checkStopped(leaseId,never)).toEqual({state:'kept',reason:next.reason});
          const repeat=(await target.sessions.leaseDetail(leaseId))!;
          expect(repeat).toMatchObject({reason:next.reason,live:reason});
          expect(await target.sessions.releaseUncertain(request(repeat),never)).toEqual({state:'refused',code:'process-alive',live:reason});
        }
        target.sessions.verifyExternalTask=async()=>{throw Error('host offline');};
        expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'process-alive',live:reason});
        target.at(target.now()+NATIVE_LIVE_VERDICT_HOLD_MS-1);
        expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'process-alive',live:reason});
        // Only after the hold, with no sign of life since, does the owner's word suffice.
        target.at(target.now()+1);
        target.sessions.verifyExternalTask=async()=>verdicts[0]!;
        const later=(await target.sessions.leaseDetail(leaseId))!;
        expect(later.live).toBeUndefined();
        expect(await target.sessions.releaseUncertain(request(later),never)).toEqual({state:'released',mode:'emergency'});
        const stored=(await target.sessions.snapshot());
        expect(stored.managementAudit).toMatchObject([{reason:'receipt-missing',callerId:'external_launcher'}]);
        // The launcher's late release is still acknowledged.
        expect(await target.sessions.request(external,{action:'release',leaseId,stopped:true})).toEqual({released:true});
      });

    it('refuses while a keyring unlock for the lease is still running',async()=>{
      let now=1000;
      const kv=keyed();
      const sessions=new NativeSessions(kv,()=>now,undefined,()=>{},()=>new Promise<void>(()=>{}));
      await sessions.initialize();
      await sessions.configure({...executor,execution:{runtimeId:'runtime-one',gatewayId:'gateway-one',runtimeSha256:'a'.repeat(64),profile:{id:'fixture-exit',version:1}},
        unlock:{profile:'fixture-profile',operation:'prepared-native-keyring-unlock'}});
      await sessions.setManaged(true);
      try{
        const lease=await sessions.request(caller,acquire());
        await sessions.request(caller,{action:'unlock-start',leaseId:lease.leaseId!});
        now+=NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS;
        const detail=(await sessions.leaseDetail(lease.leaseId!))!;
        expect(detail).toMatchObject({phase:'uncertain',live:'unlock-running',reason:'unlock-unconfirmed'});
        expect(await sessions.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'process-alive',live:'unlock-running'});
      }finally{await sessions.close();}
    });

    it.each([
      ['no acknowledgement',{acknowledgement:undefined}],
      ['another acknowledgement',{acknowledgement:'yes'}],
      ['a list of leases',{leaseId:[randomUUID(),randomUUID()]}],
      ['an unknown field',{all:true}],
      ['an empty revision',{expectedRevision:''}],
      ['an empty account',{accountId:''}],
    ])('rejects a request with %s before reading any lease',async(_name,patch)=>{
      const target=await fixture();
      const {leaseId,detail}=await abandoned(target);
      await expect(target.sessions.releaseUncertain(request(detail,patch),never)).rejects.toThrow();
      expect((await target.sessions.leaseDetail(leaseId))?.phase).toBe('uncertain');
    });

    it('refuses while another check of the same lease has not answered',async()=>{
      const target=await fixture();
      const external:NativeCaller={hostId:'external_launcher',projectId:'project-one',purpose:'autopilot'};
      const header='linux-systemd/1858e38e-2aa0-4f82-a565-1e154b3adcf9/23456/pid:[4026531836]/oxi-agy-0123456789abcdef0123456789abcdef.service';
      const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',
        headers:{'x-bb-account-pool-token':'fixture-credential','x-bb-native-linux-task-process':header},
        body:JSON.stringify({...acquire(),kind:'task'})}),target.sessions,async()=>external);
      const {leaseId}=await response.json() as {leaseId:string};
      target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
      let answer!:(value:Awaited<ReturnType<NativeExternalTaskVerifier>>)=>void;
      const slow=new Promise<Awaited<ReturnType<NativeExternalTaskVerifier>>>(resolve=>{answer=resolve;});
      let calls=0;
      target.sessions.verifyExternalTask=async()=>calls++===0?slow:{verdict:'kept',reason:'receipt-missing'};
      const background=target.sessions.reconcileNativeProcesses(never);
      await vi.waitFor(()=>expect(calls).toBe(1));
      const detail=(await target.sessions.leaseDetail(leaseId))!;
      // The request's own check answers at once; the earlier one is still out.
      expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'check-running'});
      answer({verdict:'kept',reason:'unit-active'});
      await background;
      expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'refused',code:'process-alive',live:'unit-active'});
      expect((await target.sessions.leaseDetail(leaseId))?.phase).toBe('uncertain');
    });

    it('records no success when the lease write fails after the trail could have been written',async()=>{
      const target=await fixture();
      const {detail}=await abandoned(target);
      const audit=vi.fn();
      target.sessions.onManagementAudit=audit;
      const set=target.kv.set;
      vi.spyOn(target.kv,'set').mockImplementation(async(key,value)=>{if(key===STATE_KEY)throw Error('write failed');await set(key,value);});
      await expect(target.sessions.releaseUncertain(request(detail),never)).rejects.toThrow('native-storage-unavailable');
      expect(target.kv.data.has(AUDIT_KEY)).toBe(false);
      expect(audit).not.toHaveBeenCalled();
      // The stored lease is still there for the next start.
      vi.restoreAllMocks();
      const restarted=await target.restart();
      expect((await restarted.leaseDetail(detail.leaseId))?.phase).toBe('uncertain');
      expect((await restarted.snapshot()).managementAudit).toBeUndefined();
    });

    it('keeps a stored release when only the trail cannot be written, and writes the trail later',async()=>{
      const target=await fixture();
      const {detail}=await abandoned(target);
      const audit=vi.fn(),unstored=vi.fn();
      target.sessions.onManagementAudit=audit;
      target.sessions.onManagementAuditUnstored=unstored;
      const set=target.kv.set;
      const spy=vi.spyOn(target.kv,'set').mockImplementation(async(key,value)=>{if(key===AUDIT_KEY)throw Error('write failed');await set(key,value);});
      expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'released',mode:'emergency'});
      expect(audit).toHaveBeenCalledOnce();
      expect(unstored).toHaveBeenCalledOnce();
      expect(target.kv.data.has(AUDIT_KEY)).toBe(false);
      expect((target.kv.data.get(STATE_KEY) as {leases:unknown[]}).leases).toEqual([]);
      spy.mockRestore();
      expect((await target.sessions.snapshot()).managementAudit).toHaveLength(1);
      expect(target.kv.data.get(AUDIT_KEY)).toMatchObject({entries:[{leaseId:detail.leaseId}]});
      expect(audit).toHaveBeenCalledOnce();
    });

    it('fails loudly when the release cannot be stored',async()=>{
      const target=await fixture();
      const {detail}=await abandoned(target);
      const audit=vi.fn();
      target.sessions.onManagementAudit=audit;
      vi.spyOn(target.kv,'set').mockRejectedValue(Error('write failed'));
      await expect(target.sessions.releaseUncertain(request(detail),never)).rejects.toThrow('native-storage-unavailable');
      await expect(target.sessions.leaseDetail(detail.leaseId)).rejects.toThrow('native-storage-unavailable');
    });
  });

  it('reads the lease without writing and never returns process identifiers',async()=>{
    const target=await fixture();
    const process={bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',groupId:23456};
    const lease=await target.sessions.request({hostId:'host-one',projectId:'project-one'},acquire(executor.id,{kind:'catalog',catalogProcess:process}));
    target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
    const writes=vi.spyOn(target.kv,'set');
    const detail=await target.sessions.leaseDetail(lease.leaseId!);
    expect(writes).not.toHaveBeenCalled();
    expect(Object.keys(detail!).sort()).toEqual(['accountId','accountLabel','ageMs','caller','executorHostId','executorId','kind','leaseId','phase','reason','revision']);
    const text=JSON.stringify(detail);
    for(const secret of [process.bootId,String(process.groupId),'sessionId','callerIds'])expect(text).not.toContain(secret);
    expect(await target.sessions.leaseDetail(randomUUID())).toBeNull();
  });

  it('keeps the audit trail across a restart under its own key and leaves the lease record format alone',async()=>{
    const target=await fixture();
    const {detail}=await abandoned(target);
    const before=Object.keys(target.kv.data.get(STATE_KEY) as object).sort();
    await target.sessions.releaseUncertain(request(detail),never);
    const stored=target.kv.data.get(STATE_KEY) as {events:Array<{event:string}>};
    // An earlier Pooler reads this record strictly: no new field and no new event name.
    expect(Object.keys(stored).sort()).toEqual(before);
    expect(new Set(stored.events.map(event=>event.event))).toEqual(new Set(['queued','active','uncertain','attested-stopped']));
    expect(target.kv.data.get(AUDIT_KEY)).toMatchObject({entries:[{action:'lease-emergency-release',leaseId:detail.leaseId}]});
    const restarted=await target.restart();
    expect((await restarted.snapshot()).managementAudit).toMatchObject([{action:'lease-emergency-release',leaseId:detail.leaseId}]);
    // An unreadable trail is dropped, never fatal.
    target.kv.data.set(AUDIT_KEY,{entries:[{action:'unknown'}]});
    expect((await (await target.restart()).snapshot()).managementAudit).toBeUndefined();
  });

  it('expires the audit trail even when there are no new owner actions',async()=>{
    const target=await fixture();
    const {detail}=await abandoned(target);
    await target.sessions.releaseUncertain(request(detail),never);
    target.at(target.now()+14*86400000);
    expect((await target.sessions.snapshot()).managementAudit).toBeUndefined();
    expect(target.kv.data.get(AUDIT_KEY)).toEqual({entries:[]});
  });

  it('bounds the audit trail',async()=>{
    const target=await fixture();
    for(let index=0;index<NATIVE_MANAGEMENT_AUDIT+3;index++){
      const {detail}=await abandoned(target,{...caller,threadId:`thread-${index}`});
      expect(await target.sessions.releaseUncertain(request(detail),never)).toEqual({state:'released',mode:'emergency'});
    }
    expect((await target.sessions.snapshot()).managementAudit).toHaveLength(NATIVE_MANAGEMENT_AUDIT);
  });
});

describe('caller lists of one executor',()=>{
  const view=async(target:Awaited<ReturnType<typeof fixture>>,executorId=executor.id,accountId=executor.accountId)=>
    target.sessions.executorCallers(accountId,executorId);
  const update=(current:{revision:string},patch:object={})=>({accountId:executor.accountId,executorId:executor.id,expectedRevision:current.revision,
    callerIds:executor.callerIds,catalogCallerIds:executor.catalogCallerIds,...patch} as never);

  it('returns the two lists and nothing else of the executor',async()=>{
    const target=await fixture();
    const writes=vi.spyOn(target.kv,'set');
    expect(await view(target)).toEqual({accountId:'subscription-one',executorId:'executor-one',hostId:'host-one',
      callerIds:['host-one','external_launcher'],catalogCallerIds:['host-one'],leases:{active:0,queued:0,uncertain:0},
      revision:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect(writes).not.toHaveBeenCalled();
    expect(await view(target,'executor-one','subscription-two')).toBeNull();
    expect(await view(target,'missing')).toBeNull();
    // The ordinary account summary still carries no caller authority.
    expect(JSON.stringify(await target.sessions.accounts(true))).not.toContain('external_launcher');
  });

  it('saves added and removed callers and leaves every other setting as it was',async()=>{
    const target=await fixture();
    const audit=vi.fn();
    target.sessions.onManagementAudit=audit;
    await target.sessions.updateAccount({accountId:'subscription-one',expectedRevision:(await target.sessions.accounts()).selectionRevision,role:'reserve',priority:7,maxConcurrentSessions:2});
    const before=structuredClone(target.kv.data.get(STATE_KEY)) as {executors:Array<Record<string,unknown>>};
    const current=(await view(target))!;
    const selection=(await target.sessions.accounts()).selectionRevision;
    const result=await target.sessions.updateCallers(update(current,{callerIds:['external_launcher','host-three'],catalogCallerIds:['host-one','host-three']}));
    expect(result).toEqual({state:'saved',
      callers:{...current,callerIds:['external_launcher','host-three'],catalogCallerIds:['host-one','host-three'],revision:expect.stringMatching(/^[a-f0-9]{64}$/)},
      added:{callerIds:['host-three'],catalogCallerIds:['host-three']},removed:{callerIds:['host-one'],catalogCallerIds:[]}});
    if(result.state!=='saved')throw Error('unreachable');
    expect(result.callers.revision).not.toBe(current.revision);
    expect(await view(target)).toEqual(result.callers);
    const after=structuredClone(target.kv.data.get(STATE_KEY)) as typeof before;
    const mask=(state:typeof before)=>({...state,executors:state.executors.map(e=>e.id==='executor-one'?{...e,callerIds:null,catalogCallerIds:null}:e)});
    expect(mask(after)).toEqual(mask(before));
    expect(after.executors.find(e=>e.id==='executor-one')).toMatchObject({callerIds:['external_launcher','host-three'],catalogCallerIds:['host-one','host-three']});
    expect((await target.sessions.accounts()).selectionRevision).not.toBe(selection);
    expect(audit).toHaveBeenCalledExactlyOnceWith({at:target.now(),action:'executor-callers-update',origin:'bb-client',
      accountId:'subscription-one',executorId:'executor-one',
      added:{callerIds:['host-three'],catalogCallerIds:['host-three']},removed:{callerIds:['host-one'],catalogCallerIds:[]}});
    // Admission follows the saved lists: the removed caller is refused, the added one admitted.
    await expect(target.sessions.request(caller,acquire())).rejects.toThrow('native-executor-denied');
    expect((await target.sessions.request({hostId:'host-three',projectId:'project-one',threadId:'thread-three'},acquire())).state).toBe('active');
  });

  it.each([
    ['an executor of another account',{accountId:'subscription-two'},{state:'refused',code:'executor-not-found'}],
    ['an unknown executor',{executorId:'missing'},{state:'refused',code:'executor-not-found'}],
    ['a stale revision',{expectedRevision:'e'.repeat(64),callerIds:['host-three']},{state:'refused',code:'executor-changed'}],
    ['the lists already stored',{},{state:'refused',code:'unchanged'}],
    ['the same lists in another order',{callerIds:['external_launcher','host-one']},{state:'refused',code:'unchanged'}],
  ])('refuses %s',async(_name,patch,expected)=>{
    const target=await fixture();
    const current=(await view(target))!;
    const audit=vi.fn();
    target.sessions.onManagementAudit=audit;
    const before=structuredClone(target.kv.data.get(STATE_KEY));
    expect(await target.sessions.updateCallers(update(current,patch))).toEqual(expected);
    expect(target.kv.data.get(STATE_KEY)).toEqual(before);
    expect(audit).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty task list',{callerIds:[]}],
    ['a duplicate',{callerIds:['host-one','host-one']}],
    ['a duplicate catalog caller',{catalogCallerIds:['host-one','host-one']}],
    ['an identifier with a space',{callerIds:['host one']}],
    ['an identifier with a path',{callerIds:['../host']}],
    ['an empty identifier',{catalogCallerIds:['']}],
    ['an identifier of 81 characters',{callerIds:['a'.repeat(81)]}],
    ['17 callers',{callerIds:Array.from({length:17},(_,index)=>`host-${index}`)}],
    ['an unknown field',{enabled:false}],
    ['a missing revision',{expectedRevision:undefined}],
  ])('rejects %s',async(_name,patch)=>{
    const target=await fixture();
    const current=(await view(target))!;
    const before=structuredClone(target.kv.data.get(STATE_KEY));
    await expect(target.sessions.updateCallers(update(current,patch))).rejects.toThrow();
    expect(target.kv.data.get(STATE_KEY)).toEqual(before);
  });

  it('rejects another executor’s revision even when both belong to the same account',async()=>{
    const target=await fixture();
    await target.sessions.configure({...other,accountId:executor.accountId});
    const sibling=(await view(target,other.id))!;
    const current=(await view(target))!;
    expect(await target.sessions.updateCallers(update(sibling,{callerIds:sibling.callerIds}))).toEqual({state:'refused',code:'executor-changed'});
    expect(await view(target)).toEqual(current);
    expect(await view(target,other.id)).toEqual(sibling);
  });

  it('serializes simultaneous edits based on the same lists',async()=>{
    const target=await fixture();
    const current=(await view(target))!;
    const edit=(id:string)=>target.sessions.updateCallers(update(current,{callerIds:[id]}));
    const [first,second]=await Promise.all([edit('host-three'),edit('host-four')]);
    expect(first.state).toBe('saved');
    expect(second).toEqual({state:'refused',code:'executor-changed'});
    expect((await view(target))?.callerIds).toEqual(['host-three']);
    expect((await target.sessions.snapshot()).managementAudit).toHaveLength(1);
  });

  it('refuses a request based on lists another session has replaced, and its replay',async()=>{
    const target=await fixture();
    const current=(await view(target))!;
    const first=await target.sessions.updateCallers(update(current,{callerIds:['host-one','external_launcher','host-three']}));
    expect(first.state).toBe('saved');
    // The second editor still holds the earlier revision.
    expect(await target.sessions.updateCallers(update(current,{callerIds:['host-one']}))).toEqual({state:'refused',code:'executor-changed'});
    expect(await target.sessions.updateCallers(update(current,{callerIds:['host-one','external_launcher','host-three']}))).toEqual({state:'refused',code:'executor-changed'});
    expect((await view(target))?.callerIds).toEqual(['host-one','external_launcher','host-three']);
  });

  it('refuses a request based on an executor whose other settings changed meanwhile',async()=>{
    const target=await fixture();
    const current=(await view(target))!;
    await target.sessions.updateAccount({accountId:'subscription-one',expectedRevision:(await target.sessions.accounts()).selectionRevision,executor:{id:'executor-one',autopilotAllowed:false}});
    expect(await target.sessions.updateCallers(update(current,{callerIds:['host-three']}))).toEqual({state:'refused',code:'executor-changed'});
    // A change of another account does not disturb this editor.
    const next=(await view(target))!;
    await target.sessions.updateAccount({accountId:'subscription-two',expectedRevision:(await target.sessions.accounts()).selectionRevision,priority:3});
    expect((await target.sessions.updateCallers(update(next,{callerIds:['host-three']}))).state).toBe('saved');
  });

  it('refuses while the executor holds a lease in any state and reports the counts',async()=>{
    const target=await fixture();
    const active=await target.sessions.request(caller,acquire());
    await target.sessions.request({...caller,threadId:'thread-waiting'},acquire());
    const current=(await view(target))!;
    expect(current.leases).toEqual({active:1,queued:1,uncertain:0});
    expect(await target.sessions.updateCallers(update(current,{callerIds:['host-three']}))).toEqual({state:'refused',code:'executor-busy',leases:{active:1,queued:1,uncertain:0}});
    target.at(target.now()+NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
    // The waiter lapsed; the abandoned task still holds the executor.
    const later=(await view(target))!;
    expect(later.leases).toEqual({active:0,queued:0,uncertain:1});
    expect(later.revision).toBe(current.revision);
    expect(await target.sessions.updateCallers(update(later,{callerIds:['host-three']}))).toEqual({state:'refused',code:'executor-busy',leases:{active:0,queued:0,uncertain:1}});
    // A lease on another executor does not block this one.
    const detail=(await target.sessions.leaseDetail(active.leaseId!))!;
    await target.sessions.releaseUncertain(request(detail),never);
    await target.sessions.request({hostId:'host-two',projectId:'project-one',threadId:'thread-two'},acquire(other.id));
    expect((await target.sessions.updateCallers(update(later,{callerIds:['host-three']}))).state).toBe('saved');
  });

  it('fails loudly when the lists cannot be stored',async()=>{
    const target=await fixture();
    const current=(await view(target))!;
    vi.spyOn(target.kv,'set').mockRejectedValue(Error('write failed'));
    await expect(target.sessions.updateCallers(update(current,{callerIds:['host-three']}))).rejects.toThrow('native-storage-unavailable');
  });
});

describe('audit trail size',()=>{
  it('stays far below the store limit with the largest possible caller edits',async()=>{
    const target=await fixture();
    const wide=(prefix:string)=>Array.from({length:16},(_,index)=>`${prefix}${String(index).padStart(2,'0')}`.padEnd(80,'x'));
    const sets=[{callerIds:wide('a'),catalogCallerIds:wide('b')},{callerIds:wide('c'),catalogCallerIds:wide('d')}];
    let largest=0;
    for(let index=0;index<NATIVE_MANAGEMENT_AUDIT+1;index++){
      const current=(await target.sessions.executorCallers(executor.accountId,executor.id))!;
      const result=await target.sessions.updateCallers({accountId:executor.accountId,executorId:executor.id,expectedRevision:current.revision,...sets[index%2]!});
      expect(result.state).toBe('saved');
      const stored=target.kv.data.get(AUDIT_KEY) as {entries:object[]};
      const bytes=Buffer.byteLength(JSON.stringify(stored));
      expect(bytes).toBeLessThanOrEqual(NATIVE_MANAGEMENT_AUDIT_BYTES);
      largest=Math.max(largest,Buffer.byteLength(JSON.stringify(stored.entries.at(-1))));
    }
    const stored=target.kv.data.get(AUDIT_KEY) as {entries:Array<{added:{callerIds:string[]};removed:{callerIds:string[]}}>};
    // Each of the last edits adds and removes 16 identifiers in both lists.
    expect(stored.entries.at(-1)).toMatchObject({added:sets[0],removed:sets[1]});
    // The count limit alone would not have been enough: 64 such entries pass 256 KiB.
    expect(largest*NATIVE_MANAGEMENT_AUDIT).toBeGreaterThan(256*1024);
    expect(NATIVE_MANAGEMENT_AUDIT_BYTES).toBeLessThan(128*1024);
    expect(stored.entries.length).toBeGreaterThan(1);
    expect(stored.entries.length).toBeLessThan(NATIVE_MANAGEMENT_AUDIT);
    expect((largest+1)*(stored.entries.length+1)).toBeGreaterThan(NATIVE_MANAGEMENT_AUDIT_BYTES);
    // The trail is still readable after a restart.
    expect((await (await target.restart()).snapshot()).managementAudit).toHaveLength(stored.entries.length);
  });
});

describe('caller edits and executor choice',()=>{
  const base={projectIds:['project-one'],enabled:true,autopilotAllowed:false};
  const first={...base,id:'first',accountId:'account-first',hostId:'host-one',callerIds:['host-one'],catalogCallerIds:['host-one']};
  const second={...base,id:'second',accountId:'account-second',hostId:'host-one',callerIds:['host-nine']};
  const third={...base,id:'third',accountId:'account-third',hostId:'host-one',callerIds:['host-nine']};
  async function pool(...executors:object[]){
    const kv=keyed();
    const sessions=new NativeSessions(kv,()=>1000);
    await sessions.initialize();
    for(const item of executors)await sessions.configure(item);
    await sessions.setManaged(true);
    const edit=async(id:string,accountId:string,patch:{callerIds?:string[];catalogCallerIds?:string[]})=>{
      const current=(await sessions.executorCallers(accountId,id))!;
      return sessions.updateCallers({accountId,executorId:id,expectedRevision:current.revision,
        callerIds:current.callerIds,catalogCallerIds:current.catalogCallerIds,...patch});
    };
    const route=async(accountId:string,priority:number)=>sessions.updateAccount({accountId,expectedRevision:(await sessions.accounts()).selectionRevision,priority});
    return {sessions,kv,edit,route};
  }
  const who={hostId:'host-one',projectId:'project-one'};

  it('refuses a new overlap of callers and projects on one host when nothing decides between the executors',async()=>{
    const {sessions,kv,edit}=await pool(first,second);
    expect(await sessions.executorFor(who)).toBe('first');
    const before=structuredClone(kv.data.get(STATE_KEY));
    expect(await edit('second','account-second',{callerIds:['host-nine','host-one']})).toEqual({state:'refused',code:'callers-ambiguous'});
    expect(kv.data.get(STATE_KEY)).toEqual(before);
    expect(await sessions.executorFor(who)).toBe('first');
    // With an explicit choice on that host the same edit is unambiguous.
    await sessions.prefer('first',(await sessions.accounts()).selectionRevision);
    expect((await edit('second','account-second',{callerIds:['host-nine','host-one']})).state).toBe('saved');
    expect(await sessions.executorFor(who)).toBe('first');
  });

  it('allows the same callers on executors whose projects do not meet',async()=>{
    const {sessions,edit}=await pool(first,{...second,projectIds:['project-two']});
    expect((await edit('second','account-second',{callerIds:['host-nine','host-one']})).state).toBe('saved');
    expect(await sessions.executorFor(who)).toBe('first');
    expect(await sessions.executorFor({hostId:'host-one',projectId:'project-two'})).toBe('second');
  });

  it('judges the overlap by the routing rules once accounts have them',async()=>{
    const {sessions,edit,route}=await pool(first,second);
    await route('account-first',5);
    await route('account-second',5);
    expect(await edit('second','account-second',{callerIds:['host-nine','host-one']})).toEqual({state:'refused',code:'callers-ambiguous'});
    await route('account-second',9);
    expect((await edit('second','account-second',{callerIds:['host-nine','host-one']})).state).toBe('saved');
    expect(await sessions.executorFor(who)).toBe('first');
  });

  it('refuses a removal that leaves the remaining executors tied',async()=>{
    const {sessions,edit,route}=await pool({...first,callerIds:['host-one','host-nine']},second,third);
    await route('account-first',1);
    await route('account-second',5);
    await route('account-third',5);
    const caller={hostId:'host-nine',projectId:'project-one'};
    expect(await sessions.executorFor(caller)).toBe('first');
    expect(await edit('first','account-first',{callerIds:['host-one']})).toEqual({state:'refused',code:'callers-ambiguous'});
    expect(await sessions.executorFor(caller)).toBe('first');
  });

  it('does not hold an earlier ambiguity against an edit that leaves it alone or resolves it',async()=>{
    const {sessions,edit}=await pool(first,{...second,callerIds:['host-nine','host-one']});
    // Two equal accounts of one machine: the earlier one serves.
    expect(await sessions.executorFor(who)).toBe('first');
    expect((await edit('second','account-second',{callerIds:['host-nine','host-one','host-five']})).state).toBe('saved');
    expect((await edit('second','account-second',{callerIds:['host-nine','host-five']})).state).toBe('saved');
    expect(await sessions.executorFor(who)).toBe('first');
  });

  it('refuses a second catalog executor on a host that has one',async()=>{
    const {sessions,edit}=await pool(first,second);
    expect(await sessions.catalogExecutorFor('host-one','project-one')).toBe('first');
    expect(await edit('second','account-second',{catalogCallerIds:['host-nine']})).toEqual({state:'refused',code:'callers-ambiguous'});
    expect(await sessions.catalogExecutorFor('host-one','project-one')).toBe('first');
    // The same list on another host does not compete.
    const apart=await pool(first,{...second,hostId:'host-two'});
    expect((await apart.edit('second','account-second',{catalogCallerIds:['host-nine']})).state).toBe('saved');
  });

  it('does not count a disabled executor as a competitor',async()=>{
    const {sessions,edit}=await pool(first,{...second,enabled:false});
    expect((await edit('second','account-second',{callerIds:['host-nine','host-one']})).state).toBe('saved');
    expect(await sessions.executorFor(who)).toBe('first');
  });
});
