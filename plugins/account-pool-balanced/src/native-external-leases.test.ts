import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ExternalClients} from './external-clients.js';
import {createExternalTaskInspector} from './native-external-task.js';
import {NativeSessions,nativeHttp,NATIVE_LEASE_MS,EXTERNAL_AUDIT,EXTERNAL_BYTES,EXTERNAL_RELEASES,type NativeCaller,type NativeExternalTaskVerifier} from './native-sessions.js';
import type {NativeExternalTaskCheck} from './native-probe-wire.js';

// Synthetic identities only: an operator-issued external client, one Linux
// executor host and one subscription. No real launcher, host or account is used.
const external:NativeCaller={hostId:'external_launcher',projectId:'project-one',purpose:'autopilot'};
const executor={id:'linux-official',accountId:'subscription-one',hostId:'linux-host',callerIds:['external_launcher','linux-host'],
  projectIds:['project-one'],enabled:true,autopilotAllowed:true};
const launch={bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',controllerPid:23456,pidNamespace:'pid:[4026531836]',
  unit:'oxi-agy-0123456789abcdef0123456789abcdef.service'};
const header=(value:typeof launch=launch)=>`linux-systemd/${value.bootId}/${value.controllerPid}/${value.pidNamespace}/${value.unit}`;
const poolScope=createHash('sha256').update(JSON.stringify([executor.hostId,executor.id,executor.accountId])).digest('hex');
const acquire=(sessionId:string=randomUUID(),executorId=executor.id)=>({action:'acquire',executorId,sessionId,kind:'task'});
const stopped=(leaseId:string)=>({action:'release',leaseId,stopped:true});
const verdict=(value:Awaited<ReturnType<NativeExternalTaskVerifier>>)=>vi.fn<NativeExternalTaskVerifier>(async()=>value);
const local=vi.fn(async()=>true);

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
  await sessions.setManaged(true);
  return {sessions,kv,at:(value:number)=>{now=value;},restart:async()=>{
    const next=new NativeSessions(kv,()=>now);
    await next.initialize();
    return next;
  }};
}
function post(sessions:NativeSessions,input:unknown,identity:NativeCaller|null=external,process:string|null=null,macProcess:string|null=null){
  const headers=new Headers({'x-bb-account-pool-token':'fixture-credential'});
  if(process!==null)headers.set('x-bb-native-linux-task-process',process);
  if(macProcess!==null)headers.set('x-bb-native-task-process',macProcess);
  return nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',headers,body:JSON.stringify(input)}),sessions,
    async token=>token==='fixture-credential'?identity:null);
}
async function admitted(sessions:NativeSessions,sessionId:string=randomUUID(),identity=external,process=header()){
  const response=await post(sessions,acquire(sessionId),identity,process);
  expect(response.status).toBe(200);
  const body=await response.json();
  expect(body.state).toBe('active');
  return {leaseId:body.leaseId as string,sessionId};
}

beforeEach(()=>{local.mockClear();});

describe('external task leases',()=>{
  it('recovers an abandoned external task only on host evidence for that launch',async()=>{
    const {sessions,at}=await fixture();
    const {leaseId,sessionId}=await admitted(sessions);
    const verify=verdict({verdict:'stopped'});
    sessions.verifyExternalTask=verify;

    // An unexpired lease is never examined.
    expect(await sessions.checkStopped(leaseId,local)).toEqual({state:'kept',reason:'lease-active'});
    expect(verify).not.toHaveBeenCalled();

    at(1000+NATIVE_LEASE_MS);
    expect(await sessions.uncertainLeases()).toEqual([{leaseId,executorId:executor.id,kind:'task',ageMs:NATIVE_LEASE_MS,reason:'stop-unconfirmed'}]);
    expect(await sessions.reconcileNativeProcesses(local)).toBe(1);
    // The assigned host comes from the server record; the claim, lease, session
    // and pool scope reach the host exactly once.
    expect(verify).toHaveBeenCalledExactlyOnceWith(executor.hostId,{...launch,leaseId,sessionId,poolScope});
    expect(local).not.toHaveBeenCalled();
    expect(await sessions.uncertainLeases()).toEqual([]);
    expect(await sessions.checkStopped(leaseId,local)).toEqual({state:'absent'});
    expect((await post(sessions,acquire(),external,header({...launch,unit:'oxi-agy-ffffffffffffffffffffffffffffffff.service'}))).status).toBe(200);
  });

  it.each([
    ['rebooted',{verdict:'rebooted'}],
    ['stopped',{verdict:'stopped'}],
  ] as const)('releases on a %s verdict through check-stopped',async(_name,value)=>{
    const {sessions,at}=await fixture();
    const {leaseId}=await admitted(sessions);
    sessions.verifyExternalTask=verdict(value);
    at(1000+NATIVE_LEASE_MS);
    expect(await sessions.checkStopped(leaseId,local)).toEqual({state:'released'});
  });

  it.each([
    'receipt-missing','receipt-unavailable','receipt-untrusted','receipt-mismatch','namespace-mismatch',
    'controller-alive','unit-active','unit-substituted','cgroup-populated','host-check-failed','unsupported-host',
  ] as const)('keeps the lease and reports %s',async reason=>{
    const {sessions,at}=await fixture();
    const {leaseId}=await admitted(sessions);
    sessions.verifyExternalTask=verdict({verdict:'kept',reason});
    at(1000+NATIVE_LEASE_MS);
    expect(await sessions.reconcileNativeProcesses(local)).toBe(0);
    expect(await sessions.checkStopped(leaseId,local)).toEqual({state:'kept',reason});
    expect(await sessions.uncertainLeases()).toMatchObject([{leaseId,reason}]);
    // The whole account stays blocked while the stop is unconfirmed.
    const waiting=await (await post(sessions,acquire(),external)).json();
    expect(waiting).toMatchObject({state:'queued',wait:{reason:'uncertain',uncertain:1}});
  });

  it.each([
    ['an unavailable host',async()=>{throw Error('offline');}],
    ['an unknown verdict',async()=>({verdict:'released'})],
    ['a boolean',async()=>true],
    ['a kept verdict without a reason',async()=>({verdict:'kept'})],
    ['a stopped verdict with extra fields',async()=>({verdict:'stopped',reason:'receipt-missing'})],
    ['nothing',async()=>undefined],
  ])('keeps the lease on %s',async(_name,answer)=>{
    const {sessions,at}=await fixture();
    const {leaseId}=await admitted(sessions);
    sessions.verifyExternalTask=answer as unknown as NativeExternalTaskVerifier;
    at(1000+NATIVE_LEASE_MS);
    expect(await sessions.checkStopped(leaseId,local)).toEqual({state:'kept',reason:'host-unavailable'});
  });

  it('keeps the lease without a configured host verifier',async()=>{
    const {sessions,at}=await fixture();
    const {leaseId}=await admitted(sessions);
    at(1000+NATIVE_LEASE_MS);
    expect(await sessions.checkStopped(leaseId,local)).toEqual({state:'kept',reason:'host-unavailable'});
    expect(local).not.toHaveBeenCalled();
  });

  it('acknowledges a repeated release from the owner and nobody else',async()=>{
    const {sessions}=await fixture();
    const {leaseId}=await admitted(sessions);
    const first=await post(sessions,stopped(leaseId));
    expect([first.status,await first.text()]).toEqual([200,'{"released":true}']);
    // A lost response, a new launcher process or a new boot: same token, same lease.
    for(let attempt=0;attempt<3;attempt++){
      const again=await post(sessions,stopped(leaseId));
      expect([again.status,await again.text()]).toEqual([200,'{"released":true}']);
    }
    expect(await (await post(sessions,{action:'release',leaseId,completed:true})).text()).toBe('{"released":true}');
    for(const other of [{...external,hostId:'external_other'},{...external,projectId:'project-two'},{hostId:external.hostId,projectId:external.projectId},
      {...external,threadId:'thread-one'}] as NativeCaller[]){
      const denied=await post(sessions,stopped(leaseId),other);
      expect([denied.status,await denied.json()]).toEqual([403,{error:'native-lease-denied'}]);
    }
    const unknown=await post(sessions,stopped(randomUUID()));
    expect([unknown.status,await unknown.json()]).toEqual([403,{error:'native-lease-denied'}]);
    // The process header is an acquire-only claim.
    expect((await post(sessions,stopped(leaseId),external,header())).status).toBe(403);
    expect((await post(sessions,{action:'poll',leaseId},external,header())).status).toBe(403);
  });

  it('acknowledges a release that arrives after host recovery, a restart and a second recovery pass',async()=>{
    const {sessions,at,restart}=await fixture();
    const {leaseId}=await admitted(sessions);
    sessions.verifyExternalTask=verdict({verdict:'stopped'});
    at(1000+NATIVE_LEASE_MS);
    expect(await sessions.reconcileNativeProcesses(local)).toBe(1);
    expect(await sessions.reconcileNativeProcesses(local)).toBe(0);
    expect(await (await post(sessions,stopped(leaseId))).text()).toBe('{"released":true}');
    const restarted=await restart();
    restarted.verifyExternalTask=verdict({verdict:'stopped'});
    expect(await restarted.reconcileNativeProcesses(local)).toBe(0);
    expect(await (await post(restarted,stopped(leaseId))).text()).toBe('{"released":true}');
    expect((await post(restarted,stopped(leaseId),{...external,hostId:'external_other'})).status).toBe(403);
    expect(await restarted.uncertainLeases()).toEqual([]);
  });

  it('acknowledges a release for a waiting lease that lapsed and for an operator attestation',async()=>{
    const {sessions,at}=await fixture();
    const first=await admitted(sessions);
    const second=launch.unit.replace('0123','4567');
    const waiting=await (await post(sessions,acquire(),external,header({...launch,unit:second}))).json();
    expect(waiting.state).toBe('queued');
    at(1000+NATIVE_LEASE_MS);
    expect(await (await post(sessions,stopped(waiting.leaseId))).text()).toBe('{"released":true}');
    await sessions.attestStopped(first.leaseId);
    expect(await (await post(sessions,stopped(first.leaseId))).text()).toBe('{"released":true}');
  });

  it('forgets release acknowledgements after fourteen days',async()=>{
    const {sessions,at}=await fixture();
    const {leaseId}=await admitted(sessions);
    await post(sessions,stopped(leaseId));
    at(1000+14*86_400_000-1);
    expect((await post(sessions,stopped(leaseId))).status).toBe(200);
    at(1000+14*86_400_000+1);
    expect((await post(sessions,stopped(leaseId))).status).toBe(403);
  });

  it('keeps the acknowledgement record far below the storage limit with identifiers of maximum length',async()=>{
    const long=(prefix:string)=>prefix+'x'.repeat(80-prefix.length);
    const wide={...executor,id:long('e'),accountId:long('a'),hostId:long('h'),callerIds:[long('external_')],projectIds:[long('p')]};
    const owner:NativeCaller={hostId:long('external_'),projectId:long('p'),purpose:'autopilot'};
    const kv=keyed();
    let now=1000;
    const sessions=new NativeSessions(kv,()=>now);
    await sessions.initialize();
    await sessions.configure(wide);
    await sessions.setManaged(true);
    const leases:string[]=[];
    for(let index=0;index<EXTERNAL_RELEASES+20;index++){
      now++;
      const unit=`oxi-agy-${index.toString(16).padStart(32,'0')}.service`;
      const {leaseId}=await (await post(sessions,acquire(randomUUID(),wide.id),owner,header({...launch,unit}))).json();
      expect((await post(sessions,stopped(leaseId),owner)).status).toBe(200);
      leases.push(leaseId);
    }
    const stored=kv.data.get('native-agy-external-v1') as {releases:unknown[];audit:unknown[]};
    expect([stored.releases.length,stored.audit.length]).toEqual([EXTERNAL_RELEASES,EXTERNAL_AUDIT]);
    const bytes=Buffer.byteLength(JSON.stringify(stored));
    // Worst case for schema-valid identifiers; the store limit is 256 KiB.
    expect(bytes).toBeLessThanOrEqual(EXTERNAL_BYTES);
    expect(EXTERNAL_BYTES).toBeLessThan(200*1024);
    // The newest acknowledgements survive; the oldest give way.
    expect((await post(sessions,stopped(leases.at(-1)!),owner)).status).toBe(200);
    expect((await post(sessions,stopped(leases[20]),owner)).status).toBe(200);
    expect((await post(sessions,stopped(leases[0]),owner)).status).toBe(403);

    // The size backstop drops audit entries first and keeps every acknowledgement.
    const inner=(sessions as unknown as {external:{releases:unknown[];audit:unknown[]}}).external;
    const entry=structuredClone(inner.audit[0]);
    inner.audit=Array.from({length:4000},()=>structuredClone(entry));
    now++;
    const {leaseId}=await (await post(sessions,acquire(randomUUID(),wide.id),owner,header())).json();
    expect((await post(sessions,stopped(leaseId),owner)).status).toBe(200);
    const fitted=kv.data.get('native-agy-external-v1') as {releases:unknown[];audit:unknown[]};
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(EXTERNAL_BYTES);
    expect(fitted.releases.length).toBe(EXTERNAL_RELEASES);
    expect(fitted.audit.length).toBeGreaterThan(0);
    expect(fitted.audit.length).toBeLessThan(4000);
    // A restart reads the fitted record back.
    const restarted=new NativeSessions(kv,()=>now);
    await restarted.initialize();
    expect((await post(restarted,stopped(leaseId),owner)).status).toBe(200);
  },30_000);

  it('remembers a waiting lease that lapsed while the plugin was down before it stores the lease list',async()=>{
    const {sessions,kv,at}=await fixture();
    await admitted(sessions);
    const waiting=await (await post(sessions,acquire(),external,header({...launch,unit:launch.unit.replace('0123','4567')}))).json();
    expect(waiting.state).toBe('queued');
    at(1000+NATIVE_LEASE_MS);
    const writes:string[]=[];
    const set=kv.set;
    kv.set=async(key,value)=>{writes.push(key);await set(key,value);};
    const restarted=new NativeSessions(kv,()=>1000+NATIVE_LEASE_MS);
    await restarted.initialize();
    expect(writes).toEqual(['native-agy-external-v1','native-agy-sessions-v1']);
    // The reply to the first attempt is lost; every repeat is acknowledged.
    for(let attempt=0;attempt<3;attempt++)expect(await (await post(restarted,stopped(waiting.leaseId))).text()).toBe('{"released":true}');
    // A failed acknowledgement write never reports success.
    const {leaseId}=(await restarted.uncertainLeases())[0];
    kv.set=async key=>{if(key==='native-agy-external-v1')throw Error('store-failed');};
    expect((await post(restarted,stopped(leaseId))).status).toBe(503);
    kv.set=set;
    const again=new NativeSessions(kv,()=>1000+NATIVE_LEASE_MS);
    await again.initialize();
    expect(await again.uncertainLeases()).toMatchObject([{leaseId}]);
    expect(await (await post(again,stopped(leaseId))).text()).toBe('{"released":true}');
    expect(await (await post(again,stopped(leaseId))).text()).toBe('{"released":true}');
  });

  it('keeps a persisted lease bound across a Pooler restart and refuses a restarted controller',async()=>{
    const {sessions,at,restart}=await fixture();
    const {leaseId,sessionId}=await admitted(sessions);
    const restarted=await restart();
    // The restart quarantines the lease; the launcher is told to stop its unit.
    expect(await (await post(restarted,{action:'poll',leaseId})).json()).toEqual({error:'native-stop-unconfirmed'});
    const verify=verdict({verdict:'kept',reason:'unit-active'});
    restarted.verifyExternalTask=verify;
    expect(await restarted.checkStopped(leaseId,local)).toEqual({state:'kept',reason:'lease-not-expired'});
    expect(verify).not.toHaveBeenCalled();
    // A restarted controller cannot rebind the session to a new process.
    for(const changed of [{...launch,controllerPid:23457},{...launch,unit:launch.unit.replace('0123','4567')},
      {...launch,bootId:'7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5'},{...launch,pidNamespace:'pid:[4026531999]'}]){
      expect(await (await post(restarted,acquire(sessionId),external,header(changed))).json()).toEqual({error:'native-session-bound'});
    }
    expect(await (await post(restarted,acquire(sessionId),external)).json()).toEqual({error:'native-session-bound'});
    at(1000+NATIVE_LEASE_MS);
    expect(await restarted.checkStopped(leaseId,local)).toEqual({state:'kept',reason:'unit-active'});
    expect(verify).toHaveBeenCalledExactlyOnceWith(executor.hostId,{...launch,leaseId,sessionId,poolScope});
    // Completion cannot free an expired lease; the owner's own cleanup can.
    expect(await (await post(restarted,{action:'release',leaseId,completed:true})).json()).toEqual({error:'native-stop-unconfirmed'});
    expect(await (await post(restarted,stopped(leaseId))).text()).toBe('{"released":true}');
    expect(await (await post(restarted,stopped(leaseId))).text()).toBe('{"released":true}');
  });

  it('never applies host evidence to a lease that changed during the check',async()=>{
    const {sessions,at}=await fixture();
    const {leaseId,sessionId}=await admitted(sessions);
    at(1000+NATIVE_LEASE_MS);
    let replacement:string|undefined;
    sessions.verifyExternalTask=async()=>{
      // The owner cleans up and starts the same session again while the host answers.
      expect(await (await post(sessions,stopped(leaseId))).text()).toBe('{"released":true}');
      replacement=(await admitted(sessions,sessionId)).leaseId;
      return {verdict:'stopped'};
    };
    expect(await sessions.checkStopped(leaseId,local)).toEqual({state:'absent'});
    expect(replacement).not.toBe(leaseId);
    expect((await sessions.accounts(true)).accounts[0]).toMatchObject({active:1,uncertain:0,leases:[{leaseId:replacement,phase:'active'}]});

    // The final comparison is the last line of defence: a lease that differs
    // in any bound field from the one the host examined is kept. The public
    // API cannot produce these states, so the stored lease is edited directly.
    at(1000+2*NATIVE_LEASE_MS);
    const stored=()=>(sessions as unknown as {state:{leases:Array<Record<string,unknown>>}}).state.leases[0];
    for(const edit of [
      (lease:Record<string,unknown>)=>{lease.deadline=(lease.deadline as number)-1;},
      (lease:Record<string,unknown>)=>{lease.sessionId=randomUUID();},
      (lease:Record<string,unknown>)=>{lease.caller={...external,hostId:'external_other'};},
      (lease:Record<string,unknown>)=>{lease.externalTaskProcess={...launch,controllerPid:23457};},
      (lease:Record<string,unknown>)=>{lease.executor={...(lease.executor as object),accountId:'subscription-two'};},
    ]){
      const before=structuredClone(stored());
      sessions.verifyExternalTask=async()=>{edit(stored());return {verdict:'stopped'};};
      expect(await sessions.checkStopped(replacement!,local)).toEqual({state:'kept',reason:'lease-changed'});
      Object.assign(stored(),before);
    }
    // Shutdown during the check applies nothing either.
    sessions.verifyExternalTask=async()=>{await sessions.close();return {verdict:'stopped'};};
    expect((await sessions.checkStopped(replacement!,local)).state).toBe('kept');
    expect(await sessions.uncertainLeases()).toMatchObject([{leaseId:replacement}]);
  });

  it('accepts the launch claim only from an external task caller and only once per unit',async()=>{
    const {sessions}=await fixture();
    await sessions.configure({...executor,callerIds:['external_launcher','external_second','linux-host','mac'],catalogCallerIds:['external_launcher']});
    const denied=async(input:unknown,identity:NativeCaller,process:string|null,mac:string|null=null)=>{
      const response=await post(sessions,input,identity,process,mac);
      expect([response.status,await response.json()]).toEqual([403,{error:'native-task-process-denied'}]);
    };
    // Ordinary host and thread callers keep their existing rules.
    await denied(acquire(),{hostId:'mac',projectId:'project-one'},header());
    await denied(acquire(),{hostId:'linux-host',projectId:'project-one'},header());
    await denied(acquire(),{hostId:'mac',projectId:'project-one',threadId:'thread-one'},header());
    // The external claim is Linux systemd only, for task leases only.
    await denied(acquire(),external,null,`${launch.bootId}/23456`);
    await denied({...acquire(),kind:'catalog'},external,header());
    expect((await post(sessions,acquire(),external,header(),`${launch.bootId}/23456`)).status).toBe(400);
    expect((await post(sessions,acquire(),external,header().replace('.service','.scope'))).status).toBe(400);
    expect((await post(sessions,acquire(),external,header().replace('linux-systemd/','linux-systemd/../'))).status).toBe(400);
    expect((await sessions.snapshot()).leases).toEqual([]);

    await admitted(sessions);
    // One unit belongs to one lease, whoever asks.
    await denied(acquire(),external,header());
    await denied(acquire(),{...external,hostId:'external_second'},header());
    await denied(acquire(),external,header({...launch,controllerPid:23457}));
  });

  it('keeps legacy external leases and old records on their existing rules',async()=>{
    const {sessions,kv,at,restart}=await fixture();
    // A legacy external client sends no process claim.
    const legacy=await (await post(sessions,acquire(),external)).json();
    expect(legacy.state).toBe('active');
    const verify=verdict({verdict:'stopped'});
    sessions.verifyExternalTask=verify;
    at(1000+NATIVE_LEASE_MS);
    expect(await sessions.reconcileNativeProcesses(local)).toBe(0);
    expect(await sessions.checkStopped(legacy.leaseId,local)).toEqual({state:'kept',reason:'no-binding'});
    expect(verify).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    expect(await (await post(sessions,stopped(legacy.leaseId))).text()).toBe('{"released":true}');
    // No acknowledgement memory for a lease without a launch claim.
    expect(await (await post(sessions,stopped(legacy.leaseId))).json()).toEqual({error:'native-lease-denied'});

    // A stored record that carries the thread-scoped binding under an external
    // caller is not upgraded into the external contract.
    const state=structuredClone(kv.data.get('native-agy-sessions-v1')) as {leases:unknown[]};
    const leaseId=randomUUID();
    state.leases.push({id:leaseId,sessionId:randomUUID(),executor:{...executor,catalogCallerIds:[]},kind:'task',caller:external,
      state:'uncertain',deadline:1000,createdAt:1000,taskProcess:launch});
    kv.data.set('native-agy-sessions-v1',state);
    const restarted=await restart();
    restarted.verifyExternalTask=verify;
    expect(await restarted.checkStopped(leaseId,local)).toEqual({state:'kept',reason:'no-binding'});
    expect(verify).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  });

  it('keeps thread recovery replies and ordinary thread leases unchanged',async()=>{
    const {sessions,at}=await fixture();
    const thread:NativeCaller={hostId:'linux-host',projectId:'project-one',threadId:'thread-one'};
    const response=await post(sessions,acquire(),thread,header());
    const {leaseId}=await response.json();
    sessions.verifyExternalTask=verdict({verdict:'stopped'});
    at(1000+NATIVE_LEASE_MS);
    const scope={hostId:'linux-host',projectId:'project-one',threadId:'thread-one'};
    // The thread path keeps its exact reply and its own verifier.
    expect(await sessions.checkThreadStopped(scope,leaseId,async()=>false)).toEqual({state:'kept'});
    expect(await sessions.checkThreadStopped(scope,leaseId,local)).toEqual({state:'released'});
    expect(local).toHaveBeenCalledExactlyOnceWith('linux-host',launch);
    // An ordinary caller still gets 403 for a repeated release.
    expect(await (await post(sessions,stopped(leaseId),thread)).json()).toEqual({error:'native-lease-denied'});
  });

  it('records a bounded audit trail without process details or credentials',async()=>{
    const {sessions,at}=await fixture();
    const seen:unknown[]=[];
    sessions.onExternalAudit=entry=>seen.push(entry);
    const {leaseId}=await admitted(sessions);
    sessions.verifyExternalTask=verdict({verdict:'kept',reason:'unit-active'});
    at(1000+NATIVE_LEASE_MS);
    await sessions.reconcileNativeProcesses(local);
    await sessions.reconcileNativeProcesses(local);
    sessions.verifyExternalTask=verdict({verdict:'stopped'});
    await sessions.reconcileNativeProcesses(local);
    await post(sessions,stopped(leaseId));
    const base={leaseId,executorId:executor.id,accountId:executor.accountId,hostId:executor.hostId,projectId:'project-one',callerId:'external_launcher'};
    const audit=(await sessions.snapshot()).externalAudit;
    expect(audit).toEqual([
      {...base,at:1000,event:'claimed'},
      {...base,at:1000+NATIVE_LEASE_MS,event:'kept',reason:'unit-active'},
      {...base,at:1000+NATIVE_LEASE_MS,event:'recovered'},
    ]);
    // A repeated release is logged, not stored: retries cannot push events out.
    expect(seen).toEqual([...audit!,{at:1000+NATIVE_LEASE_MS,event:'release-replayed',leaseId,projectId:'project-one',callerId:'external_launcher'}]);
    const text=JSON.stringify(seen);
    for(const secret of ['fixture-credential',launch.unit,launch.bootId,String(launch.controllerPid),launch.pidNamespace])expect(text).not.toContain(secret);
    // A throwing observer never changes the outcome.
    sessions.onExternalAudit=()=>{throw Error('log-failed');};
    expect((await post(sessions,stopped(leaseId))).status).toBe(200);
  });
});

describe('external launcher contract',()=>{
  let root:string;
  afterEach(async()=>{await rm(root,{recursive:true,force:true});});

  it('survives lost replies, a crash and a restart with a real client token and receipt files',async()=>{
    root=await mkdtemp(path.join(tmpdir(),'external-contract-'));
    const segments=['var','lib','oxi-agy-native','task-receipts'];
    const receipts=path.join(root,...segments);
    const cgroups=path.join(root,'cgroup');
    await mkdir(receipts,{recursive:true});
    for(let depth=1;depth<segments.length;depth++)await chmod(path.join(root,...segments.slice(0,depth)),0o755);
    await chmod(receipts,0o750);
    await mkdir(path.join(cgroups,'system.slice'),{recursive:true});
    await writeFile(path.join(cgroups,'cgroup.controllers'),'cpu\n');
    // The host model: which controllers and units are alive, and the boot.
    const host={boot:launch.bootId,controllers:new Set<number>(),units:new Map<string,string>()};
    const inspect=createExternalTaskInspector({anchor:root,segments,trustedUid:process.getuid!(),cgroupRoot:cgroups,platform:()=>'linux',
      bootId:async()=>host.boot,pidNamespace:async()=>launch.pidNamespace,processGone:pid=>!host.controllers.has(pid),
      systemctl:async unit=>host.units.has(unit)
        ? `LoadState=loaded\nActiveState=active\nMainPID=4242\nControlGroup=/system.slice/${unit}\nInvocationID=${host.units.get(unit)}\n`
        : 'LoadState=not-found\nActiveState=inactive\nMainPID=0\nControlGroup=\nInvocationID=\n'});

    const clients=new ExternalClients(path.join(root,'clients'));
    const tokenFile=path.join(root,'launcher.token');
    await clients.add('launcher',tokenFile,'project-one','autopilot');
    const token=(await readFile(tokenFile,'utf8')).trim();
    const kv=keyed();
    let now=1000;
    const boot=async()=>{
      const sessions=new NativeSessions(kv,()=>now);
      await sessions.initialize();
      const hosts:string[]=[];
      sessions.verifyExternalTask=async(hostId,check)=>{hosts.push(hostId);return inspect(check);};
      return {sessions,hosts};
    };
    let pool=await boot();
    await pool.sessions.configure(executor);
    await pool.sessions.setManaged(true);

    // A synthetic launcher that follows the documented contract. `lose` drops
    // the reply after the server has processed the request.
    const call=async(body:unknown,process?:string,lose=false)=>{
      const headers=new Headers({'x-bb-account-pool-token':token});
      if(process)headers.set('x-bb-native-linux-task-process',process);
      const response=await nativeHttp(new Request('https://pool.example/native/agy',{method:'POST',headers,body:JSON.stringify(body)}),
        pool.sessions,async presented=>{const caller=await clients.tokens.authenticateContext(presented);return caller?.accountScope?null:caller;});
      if(lose)throw Error('reply lost');
      return {status:response.status,text:await response.text()};
    };
    const start=async(pid:number,unit:string,sessionId:string,receipt=true)=>{
      const claim={...launch,controllerPid:pid,unit};
      host.controllers.add(pid);
      // The acquire reply is lost once; the retry returns the same lease.
      await expect(call(acquire(sessionId),header(claim),true)).rejects.toThrow('reply lost');
      const reply=JSON.parse((await call(acquire(sessionId),header(claim))).text);
      expect(reply).toMatchObject({state:'active',hostId:executor.hostId,accountId:executor.accountId,ttlMs:NATIVE_LEASE_MS});
      const invocationId=createHash('sha256').update(unit).digest('hex').slice(0,32);
      if(receipt){
        const file=path.join(receipts,`${unit}.json`);
        await writeFile(file,JSON.stringify({version:1,outcome:'bound',unit,bootId:host.boot,controllerPid:pid,pidNamespace:launch.pidNamespace,
          leaseId:reply.leaseId,sessionId,poolScope,workerIdentity:{invocationId}}));
        await chmod(file,0o640);
      }
      host.units.set(unit,invocationId);
      return reply.leaseId as string;
    };
    const unit=(digit:string)=>`oxi-agy-${digit.repeat(32)}.service`;
    const redeliver=async(leaseId:string,failures:number)=>{
      const queue=[stopped(leaseId)];
      let attempts=0;
      while(queue.length){
        attempts++;
        try{
          const reply=await call(queue[0],undefined,attempts<=failures);
          expect(reply).toEqual({status:200,text:'{"released":true}'});
          queue.shift();
        }catch{/* Keep the release queued until it is acknowledged. */}
      }
      return attempts;
    };

    // 1. A short usage run: the release reply is lost twice and redelivered.
    const usage=await start(3001,unit('1'),randomUUID());
    host.units.delete(unit('1'));host.controllers.delete(3001);
    expect(await redeliver(usage,2)).toBe(3);

    // 2. The launcher crashes after the launch and never releases. The live
    // unit keeps the slot; once it is gone the host evidence frees it.
    const crashed=await start(3002,unit('2'),randomUUID());
    host.controllers.delete(3002);
    now+=NATIVE_LEASE_MS;
    expect(await pool.sessions.checkStopped(crashed,local)).toEqual({state:'kept',reason:'unit-active'});
    host.units.delete(unit('2'));
    expect(await pool.sessions.reconcileNativeProcesses(local)).toBe(1);
    expect(pool.hosts).toEqual([executor.hostId,executor.hostId]);
    // The restarted launcher still redelivers its queued release and is acknowledged.
    expect(await redeliver(crashed,0)).toBe(1);

    // 3. A claim without a receipt is never freed by the host, even with
    // nothing left running. Only the owner's release frees it.
    const unbound=await start(3003,unit('3'),randomUUID(),false);
    host.units.delete(unit('3'));host.controllers.delete(3003);
    now+=NATIVE_LEASE_MS;
    expect(await pool.sessions.checkStopped(unbound,local)).toEqual({state:'kept',reason:'receipt-missing'});
    expect(JSON.parse((await call(acquire(randomUUID()),header({...launch,controllerPid:3009,unit:unit('9')}))).text))
      .toMatchObject({state:'queued',wait:{reason:'uncertain'}});
    now+=NATIVE_LEASE_MS;
    expect(await redeliver(unbound,1)).toBe(2);

    // 4. Pooler restarts and the machine reboots while a task is running.
    const running=await start(3004,unit('4'),randomUUID());
    pool=await boot();
    expect((await call({action:'poll',leaseId:running})).text).toBe('{"error":"native-stop-unconfirmed"}');
    now+=NATIVE_LEASE_MS;
    expect(await pool.sessions.checkStopped(running,local)).toEqual({state:'kept',reason:'controller-alive'});
    host.boot='7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
    expect(await pool.sessions.checkStopped(running,local)).toEqual({state:'released'});
    expect(await redeliver(running,0)).toBe(1);

    // A revoked client gets no acknowledgement at all.
    await clients.revoke('launcher');
    expect((await call(stopped(running))).status).toBe(401);
    expect(local).not.toHaveBeenCalled();
  });
});
