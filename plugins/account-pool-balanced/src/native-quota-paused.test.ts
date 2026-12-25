import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {randomUUID} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {GuardRequiredError} from './network-errors.js';
import {NativeQuota,type NativeQuotaCandidate} from './native-quota.js';
import {NativeSessions,nativeHttp,type NativeCaller} from './native-sessions.js';
import {quotaMachines} from './quota-machines.js';
import {createAccountPoolPlugin} from './server.js';
import {usageListMethod} from './usage-contract.js';

const NOW=1_800_000_000_000;
const off={id:'off-one',accountId:'google-one',hostId:'server-host',callerIds:['server-host'],
  catalogCallerIds:['catalog-one'],projectIds:['project-one'],enabled:false,autopilotAllowed:false};
const due={accountId:off.accountId,executorId:off.id,hostId:off.hostId};
const catalog:NativeCaller={hostId:'catalog-one',projectId:'project-one'};
const task:NativeCaller={hostId:'server-host',projectId:'project-one',threadId:'thread-one'};
type Reply={leaseId:string;state:string;error?:string};

async function fixture(guard?:()=>Promise<void>){
  let now=NOW;
  const data=new Map<string,unknown>();
  const kv={get:async<T>(key:string)=>structuredClone(data.get(key)) as T,
    set:async(key:string,value:unknown)=>{data.set(key,structuredClone(value));}};
  const sessions=new NativeSessions(kv,()=>now,guard);
  await sessions.initialize();
  await sessions.configure(off);
  await sessions.setManaged(true);
  const post=async(body:object,{who=catalog,reading}:{who?:NativeCaller|null;reading?:string}={})=>{
    const response=await nativeHttp(new Request('http://localhost/native/agy',{method:'POST',
      headers:{authorization:'Bearer synthetic',...(reading===undefined?{}:{'x-bb-native-quota-reading':reading})},body:JSON.stringify(body)}),sessions,async()=>who);
    return {status:response.status,body:await response.json() as Reply};
  };
  return {sessions,post,advance:(ms:number)=>{now+=ms;},stored:()=>structuredClone(Object.fromEntries(data))};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
const acquire=(kind:'catalog'|'task'='catalog',sessionId=randomUUID())=>({action:'acquire',executorId:off.id,sessionId,kind});
const refused={status:403,body:{error:'native-executor-denied'}};

/** What the launcher does for a quota: take the place, wait for its turn, give the place back. */
async function reads(f:Fixture,reading?:string){
  const got=await f.post(acquire(),{reading});
  if(got.status!==200)return got;
  const active=await f.post({action:'poll',leaseId:got.body.leaseId});
  await f.post({action:'release',leaseId:got.body.leaseId,stopped:true});
  return active;
}

it('lists a switched off executor only on the machine of this server',async()=>{
  const {sessions}=await fixture();
  await sessions.configure({...off,id:'off-far',accountId:'google-far',hostId:'far-host'});
  await sessions.configure({...off,id:'on-far',accountId:'google-far',hostId:'other-host',enabled:true});
  expect((await sessions.quotaTargets('server-host')).map(({executorId,...rest})=>[executorId,'paused' in rest])).toEqual([['off-one',true],['on-far',false]]);
  expect((await sessions.quotaTargets(null)).map(target=>target.executorId)).toEqual(['on-far']);
  await sessions.setManaged(false);
  expect(await sessions.quotaTargets('server-host')).toEqual([]);
});

it('admits the one reading Pooler asked for, and leaves the executor switched off',async()=>{
  const f=await fixture();
  const before=await f.sessions.snapshot();
  const settings=()=>{const {executors,managed}=f.stored()['native-agy-sessions-v1'] as {executors:unknown;managed:unknown};return {executors,managed};};
  const stored=settings();
  let used='';
  expect(await f.sessions.readQuota(due,async reading=>{
    used=reading;
    const got=await f.post(acquire(),{reading});
    expect(got).toMatchObject({status:200,body:{state:'queued'}});
    expect((await f.sessions.accounts()).accounts[0]!.executors[0]!.enabled).toBe(false);
    expect(await f.sessions.available(task)).toBe(false);
    expect(await f.sessions.executorFor(task)).toBeNull();
    expect(await f.sessions.catalogExecutorFor('catalog-one')).toBeNull();
    expect(await f.post({action:'poll',leaseId:got.body.leaseId})).toMatchObject({status:200,body:{state:'active'}});
    await f.post({action:'release',leaseId:got.body.leaseId,stopped:true});
    // One reading, one session.
    expect(await reads(f,reading)).toEqual(refused);
    return 'report';
  })).toBe('report');
  expect(await reads(f,used)).toEqual(refused);
  const after=await f.sessions.snapshot();
  expect({...after,events:null}).toEqual({...before,events:null});
  expect(settings()).toEqual(stored);
});

it.each([['switched off',false],['switched on',true]] as const)('refuses the header without a valid permit; the executor is %s',async(_name,enabled)=>{
  const f=await fixture();
  await f.sessions.configure({...off,enabled});
  const other={...off,id:'off-two',accountId:'google-two'};
  await f.sessions.configure(other);
  for(const reading of ['1','',randomUUID()])expect(await reads(f,reading)).toEqual(refused);
  await f.sessions.readQuota(due,async reading=>{
    expect(await reads(f,randomUUID())).toEqual(refused);
    // A chat never gets anything from it, a model list does not know it.
    expect(await f.post(acquire('task'),{who:task,reading})).toEqual(refused);
    expect(await f.post({...acquire(),executorId:other.id},{reading})).toEqual(refused);
    expect((await f.post(acquire())).status).toBe(enabled?200:403);
  });
});

it('ties the permit to the account and the machine, and lets it expire',async()=>{
  const f=await fixture();
  await f.sessions.readQuota({...due,accountId:'google-two'},async reading=>{expect(await reads(f,reading)).toEqual(refused);});
  await f.sessions.readQuota({...due,hostId:'mac-host'},async reading=>{expect(await reads(f,reading)).toEqual(refused);});
  await f.sessions.readQuota(due,async reading=>{
    f.advance(60_000);
    expect(await reads(f,reading)).toEqual(refused);
  });
  await f.sessions.readQuota(due,async reading=>{
    f.advance(59_999);
    expect(await reads(f,reading)).toMatchObject({body:{state:'active'}});
    await expect(f.sessions.readQuota(due,async()=>'second')).rejects.toThrow('native-executor-busy');
  });
});

it('puts the key, the caller, the project and VPN Guard before the permit',async()=>{
  const guard=vi.fn(async()=>{});
  const f=await fixture(guard);
  await f.sessions.readQuota(due,async reading=>{
    expect(await f.post(acquire(),{who:null,reading})).toEqual({status:401,body:{error:'native-unauthorized'}});
    expect(await f.post(acquire(),{who:{...catalog,hostId:'stranger'},reading})).toEqual(refused);
    expect(await f.post(acquire(),{who:{...catalog,projectId:'other'},reading})).toEqual(refused);
    expect(guard).not.toHaveBeenCalled();
    guard.mockRejectedValueOnce(new GuardRequiredError('agy'));
    expect(await reads(f,reading)).toEqual({status:403,body:{error:'native-guard-blocked'}});
    // The refused session has used the permit.
    expect(await reads(f,reading)).toEqual(refused);
  });
});

it('repeats an acquire whose answer was lost, and stops the lease with the reading',async()=>{
  const f=await fixture();
  const input=acquire();
  let leaseId='';
  await f.sessions.readQuota(due,async reading=>{
    ({leaseId}=(await f.post(input,{reading})).body);
    expect((await f.post(input,{reading})).body.leaseId).toBe(leaseId);
  });
  expect(await f.post({action:'poll',leaseId})).toEqual(refused);
  expect((await f.post({action:'release',leaseId,stopped:true})).status).toBe(200);
});

it('keeps one catalog place for the account',async()=>{
  const f=await fixture();
  await f.sessions.configure({...off,enabled:true});
  const list=(await f.post(acquire())).body.leaseId;
  await f.post({action:'poll',leaseId:list});
  await f.sessions.readQuota(due,async reading=>{
    const {leaseId}=(await f.post(acquire(),{reading})).body;
    expect((await f.post({action:'poll',leaseId})).body.state).toBe('queued');
    await f.post({action:'release',leaseId:list,stopped:true});
    expect((await f.post({action:'poll',leaseId})).body.state).toBe('active');
    await f.post({action:'release',leaseId,stopped:true});
  });
});

it('names a launcher that does not show the permit, and works with it as before when the executor is on',async()=>{
  const f=await fixture();
  const old=async()=>{expect(await reads(f)).toEqual(refused);};
  expect(await f.sessions.readQuota(due,async()=>{await old();throw Error('refused');})).toEqual({failure:'launcher-outdated'});
  expect(await f.sessions.readQuota(due,async()=>{await old();return {failure:'admission-failed'};})).toEqual({failure:'launcher-outdated'});
  // A model list asked for at the same moment does not blame a launcher that does show it.
  expect(await f.sessions.readQuota(due,async reading=>{await old();await reads(f,reading);return {failure:'client-failed'};})).toEqual({failure:'client-failed'});
  await expect(f.sessions.readQuota(due,async()=>{throw Error('unknown');})).rejects.toThrow('unknown');
  await f.sessions.configure({...off,enabled:true});
  expect(await f.sessions.readQuota(due,async()=>(await reads(f)).body.state)).toBe('active');
});

it('writes down who switched an executor on or off',async()=>{
  const f=await fixture();
  const seen:unknown[]=[];
  f.sessions.onManagementAudit=entry=>{seen.push(entry);};
  const entry=(from:boolean,to:boolean)=>({at:NOW,action:'executor-enabled-update',accountId:'google-one',executorId:'off-one',hostId:'server-host',enabled:{from,to}});
  const update=async(executor:object,by?:Parameters<NativeSessions['updateAccount']>[1])=>
    f.sessions.updateAccount({accountId:'google-one',expectedRevision:(await f.sessions.accounts()).selectionRevision,executor:{id:'off-one',...executor}},by);
  await update({enabled:true});
  await f.sessions.configure(off,{origin:'operator-cli',threadId:'thr_one'});
  // Nothing changed.
  await f.sessions.configure(off,{origin:'operator-cli'});
  await update({enabled:false});
  await update({autopilotAllowed:true});
  await expect(f.sessions.updateAccount({accountId:'google-one',expectedRevision:'old',executor:{id:'off-one',enabled:true}})).rejects.toThrow();
  await f.sessions.configure({...off,id:'new-one',accountId:'google-new',label:'private@example.invalid',enabled:true},{origin:'operator-cli'});
  const expected=[{...entry(false,true),origin:'bb-client'},{...entry(true,false),origin:'operator-cli',threadId:'thr_one'},
    {at:NOW,action:'executor-autopilot-update',origin:'bb-client',accountId:'google-one',executorId:'off-one',hostId:'server-host',allowed:{from:false,to:true}}];
  expect(seen).toEqual(expected);
  expect((await f.sessions.snapshot()).managementAudit).toEqual(expected);
  expect(JSON.stringify(seen)).not.toContain('example.invalid');
});

const mac:NativeQuotaCandidate={accountId:'google-one',executorId:'on-mac',hostId:'mac-host',unsupported:true};
const server:NativeQuotaCandidate={accountId:'google-one',executorId:'off-one',hostId:'server-host',paused:true};
const report=(target:NativeQuotaCandidate,observedAt=NOW)=>({schema:'oxi/native-account-quota/1',accountId:target.accountId,
  executorId:target.executorId,hostId:target.hostId,observedAt,rows:[
    {group:'Gemini Pro',window:'fiveHour',remainingPercent:40,resetAt:NOW+3_600_000},
    {group:'Gemini Pro',window:'weekly',remainingPercent:80,resetAt:NOW+86_400_000}]});

it('reads the quota where it can and asks no other machine',async()=>{
  const collect=vi.fn(async()=>report(server) as unknown);
  const quota=new NativeQuota(async()=>[mac,server],collect,()=>NOW);
  await quota.refreshAll();
  expect(collect.mock.calls.map(call=>(call as unknown[])[0])).toEqual([{accountId:'google-one',executorId:'off-one',hostId:'server-host'}]);
  expect(quota.statusAccount([mac,server])).toMatchObject({quota:{observedAt:NOW},status:{stale:false,error:null}});
  expect(quota.statusAccount([mac,server]).status).not.toHaveProperty('reason');
});

it('asks a switched off executor only when the working one gives nothing',async()=>{
  const working={...server,executorId:'on-two',hostId:'host-two',paused:false};
  let fails=false;
  const collect=vi.fn(async(target:NativeQuotaCandidate)=>{
    if(fails&&target.executorId==='on-two')return {failure:'client-timeout'};
    return report(target);
  });
  const quota=new NativeQuota(async()=>[server,working],collect,()=>NOW);
  await quota.refreshAccount([server,working],true);
  expect(collect.mock.calls.map(([target])=>target.executorId)).toEqual(['on-two']);
  fails=true;
  const other=new NativeQuota(async()=>[server,working],collect,()=>NOW);
  collect.mockClear();
  await other.refreshAccount([server,working],true);
  expect(collect.mock.calls.map(([target])=>target.executorId)).toEqual(['on-two','off-one']);
  expect(other.statusAccount([server,working]).status.error).toBeNull();
});

it('says that no machine of the account can read its quota',async()=>{
  const collect=vi.fn(async()=>({}));
  const quota=new NativeQuota(async()=>[mac],collect,()=>NOW);
  await quota.refreshAll();
  expect(collect).not.toHaveBeenCalled();
  expect(quota.statusAccount([mac]).status).toMatchObject({error:'collection-failed',reason:'unsupported-machine'});
});

it('keeps the reason until a reading succeeds or the account is removed, and logs a new one once',async()=>{
  let now=NOW;
  let targets=[server];
  let value:unknown={failure:'profile-missing'};
  const onFailure=vi.fn();
  const changed=vi.fn();
  const quota=new NativeQuota(async()=>targets,async()=>{if(value===null)throw Error('private');return value;},()=>now,changed,{onFailure});
  const status=async()=>{now+=61_000;await quota.refreshAccount([server],true);return quota.statusAccount([server]).status;};
  expect(await status()).toMatchObject({error:'collection-failed',reason:'profile-missing'});
  await status();
  expect(onFailure.mock.calls).toEqual([[{executorId:'off-one',reason:'profile-missing'}]]);
  changed.mockClear();
  value={failure:'guard-denied'};
  expect((await status()).reason).toBe('guard-denied');
  expect(changed).toHaveBeenCalledOnce();
  value=null;
  expect(await status()).not.toHaveProperty('reason');
  expect(onFailure).toHaveBeenCalledTimes(2);
  value={failure:'some text of the client'};
  expect(await status()).toMatchObject({error:'invalid-report'});
  value={failure:'guard-denied'};
  await status();
  value=report(server,now+61_000);
  expect(await status()).toMatchObject({error:null});
  value={failure:'guard-denied'};
  await status();
  targets=[];
  await quota.inventory();
  targets=[server];
  expect(quota.statusAccount([server]).status).not.toHaveProperty('reason');
});

it('learns the machines from BB, keeps the last answer and never waits twice',async()=>{
  let now=NOW;
  let fail=false;
  const hosts=vi.fn(async()=>{
    if(fail)throw Error('unavailable');
    return [{id:'mac-host',os:{family:'macos'}},{id:'server-host',os:{family:'linux'}},{id:'unknown',os:null},{id:'older'},{other:1}];
  });
  const name=vi.fn(async():Promise<string|null>=>fail?null:'server-host');
  const machines=quotaMachines({server:name,hosts},()=>now);
  const known={server:'server-host',unsupported:new Set(['mac-host'])};
  expect(await Promise.all([machines(),machines()])).toEqual([known,known]);
  now+=59_000;
  await machines();
  expect(hosts).toHaveBeenCalledOnce();
  fail=true;
  now+=2_000;
  expect(await machines()).toEqual(known);
  await vi.waitFor(()=>expect(hosts).toHaveBeenCalledTimes(2));
  await new Promise(resolve=>setTimeout(resolve,0));
  expect(await machines()).toEqual(known);
  hosts.mockImplementation(()=>new Promise(()=>{}));
  now+=11_000;
  expect(await machines()).toEqual(known);
  expect(hosts).toHaveBeenCalledTimes(3);
});

it('measures a switched off account of this server and does not ask a Mac',async()=>{
  const machine=(id:string,family:string)=>({...makeHostResponse({id}),os:{family}});
  const all=[machine('server-host','linux'),machine('mac-host','macos')];
  const readings:string[]=[];
  const host=createFakePluginHost({pluginId:'account-pool',
    sdk:{hosts:{list:async()=>all,get:async({hostId}:{hostId:string})=>all.find(entry=>entry.id===hostId)!} as never,
      system:{config:async()=>({primaryHostId:'server-host'})} as never},
    experimental_callHostRpc:async({input})=>{const {reading,...target}=input as NativeQuotaCandidate&{reading:string};readings.push(reading);return report(target);}});
  const {behavior,inspection,lifecycle}=host.harness;
  let service:ReturnType<typeof behavior.runService>|undefined;
  try{
    await createAccountPoolPlugin({now:()=>NOW,fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    for(const entry of [{...off,enabled:true},off,{...off,id:'on-mac',hostId:'mac-host',callerIds:['mac-host'],enabled:true},
      {...off,id:'only-mac',accountId:'google-mac',hostId:'mac-host',callerIds:['mac-host'],enabled:true},
      {...off,id:'only-off',accountId:'google-off'}])
      expect((await behavior.runCli(['native','configure',JSON.stringify(entry)],{threadId:'thr_cli'})).exitCode).toBe(0);
    expect((await behavior.runCli(['native','mode','managed'])).exitCode).toBe(0);
    const journal=JSON.parse((await behavior.runCli(['native','status','--json'])).stdout) as {managementAudit:object[]};
    expect(journal.managementAudit).toEqual([{at:NOW,action:'executor-enabled-update',origin:'operator-cli',threadId:'thr_cli',
      accountId:'google-one',executorId:'off-one',hostId:'server-host',enabled:{from:true,to:false}}]);
    service=behavior.runService('native-quota');
    await vi.waitFor(()=>expect(inspection.experimental_hostRpcCalls).toHaveLength(2));
    expect(inspection.experimental_hostRpcCalls.map(call=>call.hostId)).toEqual(['server-host','server-host']);
    expect(new Set(readings).size).toBe(2);
    await vi.waitFor(async()=>{
      const {accounts}=await behavior.callRpc('native.accounts',null) as {accounts:{accountId:string;quotaStatus:object}[]};
      expect(Object.fromEntries(accounts.map(account=>[account.accountId,account.quotaStatus]))).toEqual({
        'google-one':{observedAt:NOW,stale:false,error:null},
        'google-off':{observedAt:NOW,stale:false,error:null},
        'google-mac':{observedAt:null,stale:true,error:'collection-failed',reason:'unsupported-machine'},
      });
    });
    const {resources}=await behavior.callRpc(usageListMethod,null) as {resources:{id:string}[]};
    expect(resources.map(resource=>resource.id)).toEqual(['managed-agy:google-one','managed-agy:google-mac']);
    const env=await behavior.resolveProviderEnv('acp-agy',{hostId:'server-host',projectId:'project-one',threadId:'thread-one'});
    expect(env.find(entry=>entry.name==='OXI_AGY_NATIVE_EXECUTOR')?.value??'').not.toMatch(/^o(ff-one|nly-off)$/);
  }finally{
    service?.controller.abort();
    await service?.done;
    await lifecycle.dispose();
  }
});
