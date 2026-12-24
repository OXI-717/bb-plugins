import {expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import {NativeSessions,nativeHttp,NATIVE_LEASE_MS,type NativeCaller} from './native-sessions.js';
import {NativeQuota} from './native-quota.js';

const executor={id:'official-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],
  catalogCallerIds:['catalog-one'],projectIds:['project-one'],enabled:true,autopilotAllowed:false};
const catalog:NativeCaller={hostId:'catalog-one',projectId:'project-one'};
const task:NativeCaller={hostId:'host-one',projectId:'project-one',threadId:'thread-one'};
const acquire=(sessionId=randomUUID())=>({action:'acquire',executorId:executor.id,sessionId,kind:'catalog'});
const poll=(leaseId:string)=>({action:'poll',leaseId});
const release=(leaseId:string)=>({action:'release',leaseId,stopped:true});
type Reply={leaseId:string;state:string;error?:string};

async function fixture(){
  let now=1_800_000_000_000;
  const data=new Map<string,unknown>();
  const kv={get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:async(key:string,value:unknown)=>{data.set(key,structuredClone(value));}};
  const open=async()=>{const value=new NativeSessions(kv,()=>now);await value.initialize();return value;};
  let sessions=await open();
  await sessions.configure(executor);
  await sessions.setManaged(true);
  const post=async(body:object,who=catalog)=>{
    const response=await nativeHttp(new Request('http://localhost/native/agy',{
      method:'POST',headers:{authorization:'Bearer synthetic'},body:JSON.stringify(body)}),sessions,async()=>who);
    return {status:response.status,body:await response.json() as Reply};
  };
  return {post,now:()=>now,advance:(ms:number)=>{now+=ms;},sessions:()=>sessions,
    restart:async()=>{sessions=await open();},
    /** Pooler handles the request in full; the client never sees the answer. */
    lose:async(body:object)=>{await post(body);},
    states:async()=>(await sessions.snapshot()).leases.map(lease=>lease.state)};
}
/** What the installed launcher does: start only on active, always release a known lease. */
async function launch(f:Awaited<ReturnType<typeof fixture>>){
  const {leaseId,state}=(await f.post(acquire())).body;
  try{
    return state==='active'||(await f.post(poll(leaseId))).body.state==='active';
  }finally{await f.post(release(leaseId));}
}

it('frees a catalog slot by itself when the acquire reply is lost',async()=>{
  const f=await fixture();
  await f.lose(acquire());
  expect(await f.states()).toEqual(['queued']);
  // No client was told to start, so waiting is enough proof. Nobody asks the host.
  f.advance(NATIVE_LEASE_MS);
  expect(await launch(f)).toBe(true);
  expect(await f.states()).toEqual([]);
  expect(await f.sessions().uncertainLeases()).toEqual([]);
});

it('gives a retried acquire the same waiting lease and starts it only on a poll',async()=>{
  const f=await fixture(),input=acquire();
  await f.lose(input);
  const retried=(await f.post(input)).body;
  expect(retried.state).toBe('queued');
  expect(await f.states()).toEqual(['queued']);
  expect((await f.post(poll(retried.leaseId))).body).toMatchObject({leaseId:retried.leaseId,state:'active'});
});

it('refuses a late client instead of letting it start without a slot',async()=>{
  const f=await fixture();
  const late=(await f.post(acquire())).body;
  expect(late.state).toBe('queued');
  f.advance(NATIVE_LEASE_MS);
  const current=(await f.post(acquire())).body;
  expect((await f.post(poll(current.leaseId))).body.state).toBe('active');
  expect(await f.post(poll(late.leaseId))).toEqual({status:403,body:{error:'native-lease-denied'}});
  expect((await f.post(poll(current.leaseId))).body.state).toBe('active');
});

it('frees the slot when the poll reply is lost and the launcher releases its known lease',async()=>{
  for(const wait of [0,NATIVE_LEASE_MS]){
    const f=await fixture();
    const {leaseId}=(await f.post(acquire())).body;
    await f.lose(poll(leaseId));
    expect(await f.states()).toEqual(['active']);
    f.advance(wait);
    expect((await f.post(release(leaseId))).status).toBe(200);
    expect(await launch(f)).toBe(true);
  }
});

it('never frees a slot by age once a process may be running',async()=>{
  const f=await fixture();
  const {leaseId}=(await f.post(acquire())).body;
  expect((await f.post(poll(leaseId))).body.state).toBe('active');
  f.advance(100*NATIVE_LEASE_MS);
  await f.sessions().reconcileNativeProcesses(async()=>true);
  expect((await f.post(acquire())).body.state).toBe('queued');
  expect(await f.sessions().uncertainLeases()).toMatchObject([{leaseId,kind:'catalog',reason:'no-binding'}]);
  expect(await f.post(poll(leaseId))).toMatchObject({status:409,body:{error:'native-stop-unconfirmed'}});
});

it('keeps both rules across a Pooler restart',async()=>{
  const lost=await fixture();
  await lost.lose(acquire());
  await lost.restart();
  expect(await lost.states()).toEqual(['queued']);
  lost.advance(NATIVE_LEASE_MS);
  await lost.restart();
  expect(await lost.states()).toEqual([]);

  const waiting=await fixture();
  const {leaseId}=(await waiting.post(acquire())).body;
  await waiting.restart();
  expect((await waiting.post(poll(leaseId))).body.state).toBe('active');
  await waiting.restart();
  expect(await waiting.states()).toEqual(['uncertain']);
});

it('still starts tasks and catalogs with a process binding on acquire',async()=>{
  const f=await fixture();
  expect((await f.post({...acquire(),kind:'task'},task)).body.state).toBe('active');
  const catalogProcess={groupId:4321,bootId:'00000000-0000-0000-0000-000000000001'};
  expect((await f.post({...acquire(),catalogProcess})).body.state).toBe('active');
});

it('collects quota again after the lost lease has lapsed',async()=>{
  const f=await fixture();
  const target={accountId:executor.accountId,executorId:executor.id,hostId:executor.hostId};
  const quota=new NativeQuota(async()=>[target],async()=>{
    if(!await launch(f))throw Error('no slot');
    return {...target,schema:'oxi/native-account-quota/1',observedAt:f.now(),
      rows:['fiveHour','weekly'].map(window=>({group:'Gemini Pro',window,remainingPercent:80,resetAt:f.now()+86_400_000}))};
  },f.now);
  await f.lose(acquire());
  await quota.refreshAccount([target],true);
  expect(quota.statusAccount([target])).toMatchObject({quota:null,status:{error:'collection-failed'}});
  f.advance(210_000);
  await quota.refreshAccount([target],true);
  expect(quota.statusAccount([target])).toMatchObject({quota:{observedAt:f.now()},status:{stale:false,error:null}});
  expect(await f.states()).toEqual([]);
});
