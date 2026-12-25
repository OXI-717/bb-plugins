import {randomUUID} from 'node:crypto';
import {makeThreadResponse} from '@get-bb/plugin-sdk/testing';
import {describe,expect,it} from 'vitest';
import {NativeSessions,NATIVE_LEASE_MS,NATIVE_THREAD_ACCOUNTS} from './native-sessions.js';
import {EXECUTOR,startNativeOwnerPool} from './native-owner-test-fixture.js';

const scope={hostId:'host-one',projectId:'project-one',threadId:'thread-one'};
const LIST='native-agy-thread-accounts-v1';
function storage(){
  const data=new Map<string,unknown>();
  return {data,get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:async(key:string,value:unknown)=>{data.set(key,structuredClone(value));}};
}
async function sessions(kv=storage()){
  let now=1000;
  const native=new NativeSessions(kv,()=>now);
  await native.initialize();
  await native.configure(EXECUTOR);await native.setManaged(true);
  const acquire=(threadId=scope.threadId)=>native.request({...scope,threadId},{action:'acquire',executorId:EXECUTOR.id,sessionId:randomUUID()});
  const release=(leaseId:string,threadId=scope.threadId)=>native.request({...scope,threadId},{action:'release',leaseId,stopped:true});
  return {native,kv,acquire,release,clock:(value:number)=>{now=value;}};
}

describe('the account of one managed thread',()=>{
  it('follows the lease through waiting, active, unconfirmed and ended',async()=>{
    const f=await sessions();
    const read=async()=>(await f.native.threadAccount(scope))?.view;
    expect(await read()).toBeUndefined();
    const blocker=await f.acquire('thread-two');
    f.clock(2000);
    const own=await f.acquire();
    expect(await read()).toEqual({phase:'queued',since:2000,waitReason:'account-capacity',
      account:{label:'Example Google',role:'primary',used:1,capacity:1,
        quotaWindows:{fiveHour:null,weekly:null},admission:{state:'slots-full',opensAt:null,closedBy:null}}});
    await f.release(blocker.leaseId!,'thread-two');
    f.clock(3000);
    await f.native.request(scope,{action:'poll',leaseId:own.leaseId!});
    expect(await read()).toMatchObject({phase:'active',since:2000,account:{used:1}});
    f.clock(3000+NATIVE_LEASE_MS);
    expect(await read()).toMatchObject({phase:'uncertain',account:{used:1}});
    await f.release(own.leaseId!);
    expect(await read()).toMatchObject({phase:'ended',since:3000,account:{label:'Example Google',used:0}});
  });
  it('never answers for another thread, project or machine',async()=>{
    const f=await sessions();
    const lease=await f.acquire();
    const others=[{...scope,threadId:'thread-two'},{...scope,projectId:'project-two'},{...scope,hostId:'host-two'}];
    for(const other of others)expect(await f.native.threadAccount(other)).toBeNull();
    await f.release(lease.leaseId!);
    for(const other of others)expect(await f.native.threadAccount(other)).toBeNull();
    expect(await f.native.threadAccount(scope)).not.toBeNull();
  });
  it('does not remember a thread that only waited',async()=>{
    const f=await sessions();
    await f.acquire('thread-two');
    await f.release((await f.acquire()).leaseId!);
    expect(await f.native.threadAccount(scope)).toBeNull();
  });
  it('keeps the last account over a restart, and learns it from a lease of an earlier release',async()=>{
    const f=await sessions();
    await f.acquire();
    f.kv.data.delete(LIST);
    const upgraded=new NativeSessions(f.kv,()=>5000);
    await upgraded.initialize();
    expect(f.kv.data.get(LIST)).toEqual({entries:[{...scope,accountId:EXECUTOR.accountId,at:1000}]});
    f.kv.data.set('native-agy-sessions-v1',{...f.kv.data.get('native-agy-sessions-v1') as object,leases:[]});
    const restarted=new NativeSessions(f.kv,()=>6000);
    await restarted.initialize();
    expect((await restarted.threadAccount(scope))?.view).toMatchObject({phase:'ended',since:1000});
  });
  it('bounds the list, drops an unreadable one and survives a failed write',async()=>{
    const kv=storage();
    // Only accounts of the registry stay in the list.
    await sessions(kv);
    kv.data.set(LIST,{entries:Array.from({length:NATIVE_THREAD_ACCOUNTS},(_,index)=>({...scope,threadId:`old-${index}`,accountId:EXECUTOR.accountId,at:1}))});
    const full=await sessions(kv);
    await full.acquire();
    const {entries}=kv.data.get(LIST) as {entries:{threadId:string}[]};
    expect(entries).toHaveLength(NATIVE_THREAD_ACCOUNTS);
    expect([entries[0]!.threadId,entries.at(-1)!.threadId]).toEqual(['old-1','thread-one']);

    const broken=storage();
    broken.data.set(LIST,{entries:'broken'});
    const set=broken.set;
    broken.set=async(key,value)=>{if(key===LIST)throw Error('full');await set(key,value);};
    const f=await sessions(broken);
    await f.release((await f.acquire()).leaseId!);
    expect((await f.native.threadAccount(scope))?.view.phase).toBe('ended');
  });
});

describe('thread.account for Antigravity',()=>{
  it('names the leased account without identifiers, and keeps bypass and unmanaged answers',async()=>{
    const pool=await startNativeOwnerPool();
    try{
      pool.host.harness.sdk.stub('threads.get',(async({threadId}:{threadId:string})=>({...makeThreadResponse({id:threadId,providerId:'acp-agy',
        projectId:threadId==='thread-foreign'?'project-two':'project-one'}),environment:{hostId:threadId==='thread-remote'?'host-two':'host-one'}})) as never);
      const read=(threadId='thread-one')=>pool.client('thread.account',{threadId});
      const none={state:'unobserved',account:null,lastUsedAt:null};
      expect(await read()).toEqual(none);
      const lease=await pool.admit();
      const active=await read() as {native:object};
      expect(active).toMatchObject({...none,native:{phase:'active',account:{label:'Example Google',role:'primary',used:1,capacity:1,quotaStatus:{observedAt:null}}}});
      for(const secret of [lease.token,lease.leaseId,EXECUTOR.id,EXECUTOR.accountId,'project-one','host-one'])expect(JSON.stringify(active)).not.toContain(secret);
      for(const threadId of ['thread-two','thread-foreign','thread-remote'])expect(await read(threadId)).toEqual(none);
      const choices=await pool.client('thread.accountChoices',{threadId:'thread-one'});
      expect(choices).toMatchObject({available:false,accounts:[],native:{currentAccountId:EXECUTOR.accountId,
        accounts:[{accountId:EXECUTOR.accountId,label:'Example Google',role:'primary',admission:{state:'slots-full'}}]}});
      const move={threadId:'thread-one',accountId:EXECUTOR.accountId,expectedAccountId:EXECUTOR.accountId};
      // The loss of the history has to be accepted in the request itself.
      await expect(pool.client('native.moveThread',move)).rejects.toThrow();
      await expect(pool.client('native.moveThread',{...move,historyLoss:'accepted',accountId:'account-unknown'})).rejects.toThrow('native-executor-denied');
      expect(await pool.client('native.moveThread',{...move,historyLoss:'accepted'})).toMatchObject({currentAccountId:EXECUTOR.accountId});
      await pool.client('bypass.set',{threadId:'thread-one',bypassed:true});
      expect(await read()).toEqual({...none,state:'bypassed'});
      await pool.client('bypass.set',{threadId:'thread-one',bypassed:false});
      expect(await read()).toMatchObject({native:{phase:'active'}});
      expect((await pool.runCli(['native','mode','off'])).exitCode).toBe(0);
      expect(await read()).toEqual(none);
    }finally{await pool.dispose();}
  });
  it('stops the process a moved chat left behind once BB shows its answer as finished or failed',async()=>{
    const OTHER={...EXECUTOR,id:'executor-other',accountId:'subscription-other',label:'Other Google'};
    const pool=await startNativeOwnerPool([EXECUTOR,OTHER]);
    try{
      let change:object={status:'active'};
      pool.host.harness.sdk.stub('threads.get',(async({threadId}:{threadId:string})=>({...makeThreadResponse({id:threadId,providerId:'acp-agy',projectId:'project-one'}),
        queuedMessageCount:0,updatedAt:1,...change,environment:{hostId:'host-one'}})) as never);
      const lease=await pool.admit();
      const poll=async()=>{
        pool.advance(6000);
        const response=await pool.host.harness.behavior.fetchHttp('POST','/native/agy',{
          headers:{'x-bb-account-pool-token':lease.token,'x-bb-native-stop-if-idle':'1'},body:JSON.stringify({action:'poll',leaseId:lease.leaseId})});
        return (await response.json() as {stopIfIdle?:boolean}).stopIfIdle===true;
      };
      /** The answer about the thread arrives between two polls. */
      const asked=async()=>{await poll();await new Promise(resolve=>setTimeout(resolve,20));return poll();};
      const move={threadId:'thread-one',accountId:OTHER.accountId,expectedAccountId:EXECUTOR.accountId,historyLoss:'accepted'};
      // Before its first poll a launcher has not said what it can do.
      await expect(pool.client('native.moveThread',move)).rejects.toThrow('native-chat-process-unconfirmed');
      change={status:'idle'};
      expect(await asked()).toBe(false);
      expect(await pool.client('native.moveThread',move)).toMatchObject({currentAccountId:OTHER.accountId});
      for(const running of [{status:'active'},{status:'idle',queuedMessageCount:1},{status:'error',queuedMessageCount:1},{status:'idle',providerId:'acp-other'}]){
        change=running;
        expect(await asked(),JSON.stringify(running)).toBe(false);
      }
      change={status:'error'};
      expect(await asked()).toBe(true);
    }finally{await pool.dispose();}
  });
});
