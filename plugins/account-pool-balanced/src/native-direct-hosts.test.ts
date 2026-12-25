import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createAccountPoolPlugin} from './server.js';
import {HubTokenStore} from './store.js';

// Synthetic identities only.
const hostId='host-one';
type Verdict={allowed:boolean;temporary?:boolean;reason:string};
const DIRECT:Verdict={allowed:true,reason:'direct'},BLOCK:Verdict={allowed:false,reason:'manual_block'};
const LATE:Verdict={allowed:false,temporary:true,reason:'timeout'};
const unknownMethod=()=>Object.assign(Error('unknown method'),{status:404,code:'unknown_method'});
const after=(ms:number,verdict:Verdict)=>()=>new Promise<Verdict>(resolve=>{setTimeout(()=>resolve(verdict),ms);});
const never=()=>new Promise<never>(()=>{});
const LONG='x-bb-native-max-lease-ms';

/** Requests in their key check. About once a minute it writes the last use of the key to a real file. */
const keyChecks=new Set<Promise<unknown>>();
const {authenticateContext}=HubTokenStore.prototype;
beforeEach(()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval','Date','performance']});
  vi.spyOn(HubTokenStore.prototype,'authenticateContext').mockImplementation(function(this:HubTokenStore,token){
    const check=authenticateContext.call(this,token),done=()=>{keyChecks.delete(check);};
    keyChecks.add(check);check.then(done,done);
    return check;
  });
});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();keyChecks.clear();});

/** `v5` answers the renewal of a running session, `v4` every other check. */
async function fixture({initial=DIRECT,olderGuard=false}={}){
  const state={v4:async():Promise<Verdict>=>initial,v5:async():Promise<Verdict>=>initial,calls:[] as string[]};
  // Its own directory: the shared default one keeps the key of an earlier test, last used on that test's clock.
  const dataDir=await mkdtemp(join(tmpdir(),'native-direct-hosts-'));
  const host=createFakePluginHost({pluginId:'account-pool',dataDir,sdk:{
    hosts:{list:async()=>[{id:hostId,name:'One'}],get:async({hostId:target}:{hostId:string})=>makeHostResponse({id:target})},
    plugins:{callRpc:async(request:{method:string;input?:unknown})=>{
      const input=request.input as {hostId:string;checkId?:string};
      state.calls.push(request.method);
      if(request.method==='networkDecisionV5'){
        if(olderGuard)throw unknownMethod();
        return {schema:'bb-vpn-guard/network-decision/5',hostId:input.hostId,temporary:false,...await state.v5()} as never;
      }
      if(!request.method.startsWith('networkDecisionV4'))throw unknownMethod();
      const verdict=await state.v4();
      return {schema:'bb-vpn-guard/network-decision/4',hostId:input.hostId,checkId:input.checkId,temporary:false,
        ...(verdict.allowed?{hostConfirmed:true}:{}),...verdict} as never;
    }},
  }});
  await createAccountPoolPlugin({fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
  const cli=(...args:string[])=>host.harness.behavior.runCli(args);
  const configure=async(name:string)=>{
    const executor={id:`native-${name}`,accountId:`subscription-${name}`,hostId,callerIds:[hostId],catalogCallerIds:[hostId],projectIds:['project-one'],enabled:true};
    expect((await cli('native','configure',JSON.stringify(executor))).exitCode).toBe(0);
  };
  await configure('one');
  expect((await cli('native','mode','managed')).exitCode).toBe(0);
  const token=(await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId,projectId:'project-one',threadId:'thread-one'}))
    .find(entry=>entry.name==='OXI_AGY_NATIVE_TOKEN')!.value;
  const post=async(input:object,extra:Record<string,string>={})=>{
    const response=await host.harness.behavior.fetchHttp('POST','/native/agy',{headers:{authorization:`Bearer ${token}`,...extra},body:JSON.stringify(input)});
    return {status:response.status,failure:response.headers.get('x-bb-native-guard-failure'),...await response.json() as {leaseId?:string;state?:string;ttlMs?:number;error?:string}};
  };
  expect((await cli('config','set','vpnGuardEnabled','true')).exitCode).toBe(0);
  const acquire=(name='one',kind:'task'|'catalog'='task',extra?:Record<string,string>)=>
    post({action:'acquire',executorId:`native-${name}`,sessionId:randomUUID(),kind},extra);
  const lease=await acquire();
  expect(lease).toMatchObject({status:200,state:'active'});
  const other=async(name:string)=>{await configure(name);return (await acquire(name)).leaseId!;};
  const release=(leaseId:string)=>post({action:'release',leaseId,stopped:true});
  const poll=(leaseId=lease.leaseId!)=>post({action:'poll',leaseId});
  /** The poll of a launcher that can hold a slot for ninety seconds. */
  const longPoll=(leaseId=lease.leaseId!,term='90000')=>post({action:'poll',leaseId},{[LONG]:term});
  /** Lets the time pass until the request is answered, and tells how long that took. */
  const timed=async<T>(work:Promise<T>)=>{
    const from=performance.now();let done=false;
    const result=work.finally(()=>{done=true;});result.catch(()=>{});
    await settle();
    while(!done){await vi.advanceTimersByTimeAsync(100);await settle();}
    return {...await result,ms:performance.now()-from};
  };
  const pass=async(ms:number)=>{await vi.advanceTimersByTimeAsync(ms);await settle();};
  const lines=(text:string)=>host.harness.inspection.logEntries.map(entry=>JSON.stringify(entry)).filter(line=>line.includes(text));
  return {state,cli,other,release,configure,acquire,poll,longPoll,timed,pass,lines,
    dispose:async()=>{await host.harness.lifecycle.dispose();await rm(dataDir,{recursive:true,force:true});}};
}
/** Real turns of the event loop: stream work does not follow the fake clock, and that clock stands still while a file is written. */
const settle=async()=>{
  do{
    await Promise.allSettled(keyChecks);
    for(let turn=0;turn<6;turn++)await new Promise(resolve=>setImmediate(resolve));
  }while(keyChecks.size);
};
type Fixture=Awaited<ReturnType<typeof fixture>>;
const using=async(options:Parameters<typeof fixture>[0],work:(f:Fixture)=>Promise<void>)=>{
  const f=await fixture(options);
  try{await work(f);}finally{await f.dispose();}
};

describe('a running session on a direct machine',()=>{
  it('is renewed at once while the last confirmation is fresh, and one check for all sessions runs behind it',()=>using({},async f=>{
    const leases=[undefined,await f.other('two'),await f.other('three')];
    f.state.calls.length=0;f.state.v5=never;
    const replies=await Promise.all(leases.map(leaseId=>f.timed(f.poll(leaseId))));
    for(const reply of replies)expect(reply).toMatchObject({status:200,state:'active',ms:0});
    // Later polls do not start another one either while it runs.
    await f.pass(2_000);
    expect(await f.timed(f.poll(leases[1]))).toMatchObject({status:200,ms:0});
    expect(f.state.calls).toEqual(['networkDecisionV5']);
  }));

  it('survives sixty seconds of a Guard that is always late',()=>using({},async f=>{
    // Guard's own late answer, then no answer at all.
    for(const late of [async()=>LATE,never]){
      f.state.v5=late;f.state.v4=late;
      const from=performance.now();
      while(performance.now()-from<60_000){
        expect(await f.timed(f.poll())).toMatchObject({status:200,state:'active'});
        await f.pass(4_000);
      }
      f.state.v5=async()=>DIRECT;
      await f.timed(f.poll());await f.pass(0);
    }
    expect(f.lines('without a new Guard answer')).toHaveLength(2);
  }));

  it.each([
    ['a late check',async()=>LATE],
    ['a failed check',async()=>({...LATE,reason:'check_failed'})],
    ['a machine that is not connected',async()=>({...LATE,reason:'host_unavailable'})],
    ['a call that fails',async()=>{throw Object.assign(Error('Synthetic RPC failure'),{status:503});}],
    ['no answer',never],
  ] as [string,()=>Promise<Verdict>][])('goes on after %s up to ninety seconds and is refused after that',(_,late)=>using({},async f=>{
    f.state.v5=late;f.state.v4=late;
    const start=performance.now();
    // A session that ends its wait before the limit is renewed, the next one is not.
    while(performance.now()-start<=84_000){expect(await f.timed(f.poll())).toMatchObject({status:200});await f.pass(2_000);}
    await f.pass(Math.max(0,90_100-(performance.now()-start)));
    expect(await f.timed(f.poll())).toMatchObject({status:503,error:'native-guard-unavailable'});
    // The renewals ended, not the session: an answer within its lease keeps it.
    f.state.v4=async()=>DIRECT;f.state.v5=async()=>DIRECT;
    expect(await f.timed(f.poll())).toMatchObject({status:200,state:'active'});
  }));

  it('waits for the check once the confirmation is older than thirty seconds, but keeps time to answer',()=>using({},async f=>{
    f.state.v5=after(2_000,DIRECT);
    await f.pass(15_000);
    f.state.v5=async()=>LATE;await f.timed(f.poll());
    await f.pass(15_100);
    f.state.v5=after(2_000,DIRECT);
    const waited=await f.timed(f.poll());
    expect(waited).toMatchObject({status:200});
    expect(waited.ms).toBeGreaterThanOrEqual(1_900);
    expect((await f.timed(f.poll())).ms).toBe(0);
    await f.pass(28_100);
    f.state.v5=async()=>LATE;await f.timed(f.poll());
    await f.pass(5_000);
    f.state.v5=never;
    const vain=await f.timed(f.poll());
    expect(vain).toMatchObject({status:200});
    expect(vain.ms).toBeLessThan(5_000);
  }));

  it.each(['manual_block','restore_required'])('is stopped by %s on its next poll, however fresh the confirmation is',reason=>using({},async f=>{
    const refusal={...BLOCK,reason};
    f.state.v5=after(50,refusal);f.state.v4=async()=>refusal;
    // The check behind this renewal brings the refusal.
    expect(await f.timed(f.poll())).toMatchObject({status:200});
    await f.pass(100);
    expect(await f.timed(f.poll())).toMatchObject({status:403,error:'native-guard-blocked',failure:null});
  }));

  it('is stopped at once by a refusal that arrives before the renewal is done',()=>using({},async f=>{
    f.state.v5=async()=>BLOCK;f.state.calls.length=0;
    expect(await f.timed(f.poll())).toMatchObject({status:403,error:'native-guard-blocked'});
    expect(f.state.calls).toEqual(['networkDecisionV5']);
  }));

  it('gets a refusal at once when it waits for the check',()=>using({},async f=>{
    f.state.v5=async()=>LATE;
    await f.pass(20_000);await f.timed(f.poll());await f.pass(11_000);
    f.state.v5=async()=>BLOCK;f.state.calls.length=0;
    expect(await f.timed(f.poll())).toMatchObject({status:403,error:'native-guard-blocked'});
    expect(f.state.calls).toEqual(['networkDecisionV5']);
  }));

  it('is stopped by a refusal that another request for its machine received',()=>using({},async f=>{
    // The new session asks Guard on its own; its refusal counts for the machine.
    f.state.v5=never;f.state.v4=async()=>BLOCK;
    await f.configure('two');
    expect(await f.timed(f.acquire('two'))).toMatchObject({status:403});
    expect(await f.timed(f.poll())).toMatchObject({status:403,error:'native-guard-blocked'});
  }));

  it('does not get its confirmation back from a check that began before a refusal',()=>using({},async f=>{
    let answer!:(value:Verdict)=>void;
    f.state.v5=()=>new Promise(resolve=>{answer=resolve;});
    expect(await f.timed(f.poll())).toMatchObject({status:200});
    await f.pass(100);
    f.state.v4=async()=>BLOCK;await f.configure('two');await f.timed(f.acquire('two'));
    await f.pass(100);
    answer(DIRECT);await f.pass(0);
    expect(await f.timed(f.poll())).toMatchObject({status:403});
  }));

  it.each([['a machine missing from the catalog','host_unavailable'],['a machine that now requires VPN','probe_stale']])('loses its confirmation with %s',(_,reason)=>using({},async f=>{
    f.state.v5=after(50,{allowed:false,reason:'vpn_unavailable'});
    f.state.v4=async()=>({allowed:false,temporary:true,reason});
    expect(await f.timed(f.poll())).toMatchObject({status:200});
    await f.pass(100);
    expect(await f.timed(f.poll())).toMatchObject({status:503,error:'native-guard-unavailable'});
  }));

  it('goes back to the ordinary check when its machine is no longer a direct one',()=>using({},async f=>{
    f.state.v5=after(50,{allowed:true,reason:'connected'});f.state.v4=async()=>({allowed:true,reason:'connected'});
    await f.timed(f.poll());await f.pass(100);f.state.calls.length=0;
    expect(await f.timed(f.poll())).toMatchObject({status:200});
    expect(f.state.calls).toEqual(['networkDecisionV4Poll']);
    f.state.v4=async()=>LATE;
    expect(await f.timed(f.poll())).toMatchObject({status:503});
  }));

  it('is still refused at once when it was released or its account is taken out of service',()=>using({},async f=>{
    const lease=await f.other('two');
    expect(await f.timed(f.poll(lease))).toMatchObject({status:200});
    await f.release(lease);
    expect(await f.timed(f.poll(lease))).toMatchObject({status:403,error:'native-lease-denied'});
    expect((await f.cli('native','mode','off')).exitCode).toBe(0);
    expect((await f.timed(f.poll())).status).toBeGreaterThanOrEqual(400);
  }));

  it('forgets the confirmation when the network policy of Pooler changes',()=>using({},async f=>{
    f.state.v5=async()=>LATE;f.state.v4=async()=>LATE;
    expect((await f.cli('config','set','vpnGuardEnabled','false')).exitCode).toBe(0);
    expect((await f.cli('config','set','vpnGuardEnabled','true')).exitCode).toBe(0);
    expect(await f.timed(f.poll())).toMatchObject({status:503});
  }));

  it('with an older Guard is renewed for thirty seconds only, because that Guard does not say whose check was late',()=>using({olderGuard:true},async f=>{
    expect(await f.timed(f.poll())).toMatchObject({status:200,ms:0});
    f.state.v4=async()=>LATE;
    await f.pass(20_000);
    expect(await f.timed(f.poll())).toMatchObject({status:200,ms:0});
    await f.pass(11_000);
    expect(await f.timed(f.poll())).toMatchObject({status:503});
  }));
});

describe('everything else asks Guard as before',()=>{
  it('a machine that requires VPN is refused by the first late check',()=>using({initial:{allowed:true,reason:'connected'}},async f=>{
    f.state.calls.length=0;
    expect(await f.timed(f.poll())).toMatchObject({status:200});
    f.state.v4=async()=>LATE;f.state.v5=async()=>DIRECT;
    expect(await f.timed(f.poll())).toMatchObject({status:503,failure:'timeout'});
    expect(new Set(f.state.calls)).toEqual(new Set(['networkDecisionV4Poll']));
  }));

  it('a new session, a waiting one and the model list get nothing from the confirmation',()=>using({},async f=>{
    const waiting=await f.acquire(),catalog=await f.acquire('one','catalog');
    expect([waiting.state,catalog.state]).toEqual(['queued','queued']);
    f.state.v4=async()=>LATE;f.state.v5=async()=>DIRECT;f.state.calls.length=0;
    await f.configure('two');
    expect(await f.timed(f.acquire('two'))).toMatchObject({status:200,state:'queued'});
    expect(await f.timed(f.poll(waiting.leaseId))).toMatchObject({state:'queued'});
    expect(await f.timed(f.poll(catalog.leaseId))).toMatchObject({state:'queued'});
    expect(f.state.calls).toEqual(['networkDecisionV4','networkDecisionV4','networkDecisionV4']);
  }));
});

describe('a launcher that can hold its slot for ninety seconds',()=>{
  it('gets the long term with its first heartbeat and outlasts sixty seconds without a server, not a hundred',()=>using({},async f=>{
    await f.configure('two');
    const {leaseId,ttlMs}=await f.acquire('two','task',{[LONG]:'90000'});
    // The start of a session is confirmed for the usual term.
    expect(ttlMs).toBe(30_000);
    expect(await f.timed(f.longPoll(leaseId))).toMatchObject({status:200,state:'active',ttlMs:90_000});
    await f.pass(60_000);
    expect(await f.timed(f.longPoll(leaseId))).toMatchObject({status:200,state:'active',ttlMs:90_000});
    await f.pass(100_000);
    expect(await f.timed(f.longPoll(leaseId))).toMatchObject({status:409,error:'native-stop-unconfirmed'});
  }));

  it('an older launcher and an unknown request keep thirty seconds',()=>using({},async f=>{
    expect(await f.timed(f.poll())).toMatchObject({status:200,ttlMs:30_000});
    for(const term of ['1','60000','90001','1e5','true'])expect(await f.timed(f.longPoll(undefined,term))).toMatchObject({status:200,ttlMs:30_000});
    await f.pass(31_000);
    expect(await f.timed(f.poll())).toMatchObject({status:409});
  }));

  it('gets thirty seconds on a machine that requires VPN',()=>using({initial:{allowed:true,reason:'connected'}},async f=>{
    for(let i=0;i<3;i++){expect(await f.timed(f.longPoll())).toMatchObject({status:200,state:'active',ttlMs:30_000});await f.pass(4_000);}
  }));

  it('gets thirty seconds for a waiting session and the model list',()=>using({},async f=>{
    const waiting=await f.acquire('one','task',{[LONG]:'90000'});
    expect(await f.timed(f.longPoll(waiting.leaseId))).toMatchObject({state:'queued',ttlMs:30_000});
    await f.configure('two');
    const catalog=await f.acquire('two','catalog',{[LONG]:'90000'});
    for(let i=0;i<2;i++)expect(await f.timed(f.longPoll(catalog.leaseId))).toMatchObject({state:'active',ttlMs:30_000});
  }));

  it('is stopped by a refusal, a release and maintenance as fast as before',()=>using({},async f=>{
    const lease=await f.other('two');
    for(const id of [undefined,lease])expect(await f.timed(f.longPoll(id))).toMatchObject({ttlMs:90_000});
    await f.release(lease);
    expect(await f.timed(f.longPoll(lease))).toMatchObject({status:403,error:'native-lease-denied'});
    f.state.v5=async()=>BLOCK;f.state.v4=async()=>BLOCK;
    // The poll that starts the check may still pass; the next one meets its answer.
    await f.timed(f.longPoll());await f.pass(4_000);
    expect(await f.timed(f.longPoll())).toMatchObject({status:403,error:'native-guard-blocked'});
    f.state.v5=async()=>DIRECT;f.state.v4=async()=>DIRECT;
    expect((await f.cli('native','mode','off')).exitCode).toBe(0);
    expect((await f.timed(f.longPoll())).status).toBeGreaterThanOrEqual(400);
  }));

  it('goes back to thirty seconds when its machine requires VPN, and keeps the slot while the lost reply could count',()=>using({},async f=>{
    expect(await f.timed(f.longPoll())).toMatchObject({ttlMs:90_000});
    f.state.v5=async()=>({allowed:false,reason:'vpn_unavailable'});f.state.v4=async()=>({allowed:true,reason:'connected'});
    await f.timed(f.longPoll());await f.pass(4_000);
    expect(await f.timed(f.longPoll())).toMatchObject({status:200,ttlMs:30_000});
    // This reply may not have arrived: the launcher would then run on under the earlier term.
    await f.pass(60_000);
    expect(await f.timed(f.longPoll())).toMatchObject({status:200,state:'active',ttlMs:30_000});
  }));
});
