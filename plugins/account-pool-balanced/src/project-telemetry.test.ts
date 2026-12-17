import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createAccountPoolPlugin} from './server.js';
import {QuotaStore} from './store.js';

const context={projectId:'alpha',threadId:'thread-a'};
const status=['status','--read-only','--json'];
const cleanups:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0))await cleanup();});

async function fixture(){
  const dataDir=await mkdtemp(path.join(tmpdir(),'pool-scope-'));
  const get=vi.fn(async()=>({id:'thread-a',projectId:'alpha',deletedAt:null}));
  const host=createFakePluginHost({pluginId:'pool-test',dataDir,sdk:{
    threads:{get:get as never},hosts:{list:async()=>[{id:'host-one',name:'One'}]},
  }});
  cleanups.push(async()=>{await host.harness.lifecycle.dispose();await rm(dataDir,{recursive:true,force:true});});
  await createAccountPoolPlugin({fetch:vi.fn(async()=>Response.json({}))})(host.bb);
  const {runCli,callRpc}=host.harness.behavior;
  const key=(await readFile(path.join(dataDir,'plugins','pool-test','secrets','accounts','management','operator.env'),'utf8')).trim().split('=')[1]!;
  const unlock=async(scope:'manage'|'read')=>(await callRpc('management.unlock',{key,scope,ttlSeconds:60}) as {token:string}).token;
  const admin=await unlock('manage');
  const execute=(token:string,argv:string[])=>runCli(['management','execute','--request',JSON.stringify({token,argv})],context);
  const add=async(projectId:string,used:number)=>{
    const a=await callRpc('account.add',{provider:'claude',source:{kind:'api-key',apiKey:'synthetic-value-'+projectId},label:projectId,priority:100}) as {id:string};
    await callRpc('account.setProjects',{accountId:a.id,projects:{onlySelected:true,rules:[{projectId,role:'reserve'}]}});
    const quotas=new QuotaStore(host.bb.storage.database());
    quotas.put({...quotas.get(a.id),observedAt:Date.now()-1,fiveHourUtilization:used,fiveHourResetAt:Date.now()+60000});
    return a.id;
  };
  const configure=async(id:string,accountId:string,p:string)=>{
    const entry={id,accountId,hostId:'host-one',enabled:true,projectIds:[p],callerIds:[id],catalogCallerIds:[id]};
    expect((await execute(admin,['native','configure',JSON.stringify(entry)])).exitCode).toBe(0);
  };
  return {runCli,callRpc,unlock,execute,add,configure,get,admin};
}

it('limits quotas, effective roles, mixed native executors and readiness IDs to the bound project',async()=>{
  const f=await fixture();
  const foreign=await f.add('other',.13), own=await f.add('alpha',.5);
  await f.configure('other-worker','foreign-native','other');
  await f.configure('other-shared','shared-native','other');
  await f.configure('own-worker','shared-native','alpha');
  expect((await f.execute(f.admin,['native','mode','managed'])).exitCode).toBe(0);
  for(const args of [status,[...status,'--project','alpha']]){
    const response=await f.runCli(args,context);
    expect(response.exitCode).toBe(0);
    expect(response.stdout).not.toContain(foreign);
    expect(response.stdout).not.toMatch(/foreign-native|other-worker|other-shared|"remainingPercent":\s*87\b/);
    const result=JSON.parse(response.stdout);
    expect(result).toMatchObject({scope:'project',projectId:'alpha',accounts:[
      {accountId:own,role:'reserve',windows:[{remainingPercent:50}]},
    ],native:{accounts:[{accountId:'shared-native'}]}});
    expect(result).not.toHaveProperty('httpInFlight');
  }
  const ready=await f.runCli(['readiness','--read-only','--project','alpha','--json'],context);
  expect(ready.exitCode).toBe(0);
  expect(ready.stdout).not.toContain(foreign);
  expect(ready.stdout).not.toContain('foreign-native');
  expect(JSON.parse(ready.stdout)).toMatchObject({scope:'project',projectId:'alpha',entries:expect.arrayContaining([
    expect.objectContaining({provider:'claude',accountIds:[own]}),
    expect.objectContaining({provider:'agy',accountIds:['shared-native']}),
  ])});
  const leases=await f.runCli(['native','leases','--json'],context);
  expect(leases.exitCode).toBe(0);
  expect(leases.stdout).not.toContain('foreign-native');
  expect(leases.stdout).toContain('shared-native');
  await f.callRpc('routing.set',{provider:'claude',enabled:false});
  const off=await f.runCli(status,context);
  expect(JSON.parse(off.stdout).accounts).toEqual([]);
});

it('refuses missing, mismatched and forged scopes and unbound RPC input',async()=>{
  const f=await fixture();
  expect((await f.runCli(['native','leases','--json'],{})).exitCode).toBe(1);
  for(const args of [status,['readiness','--read-only','--json']]){
    for(const flags of [['--all-projects'],['--monitor'],['--project','other'],['--project','alpha','--project','alpha'],['--project',''],['--project']])
      expect((await f.runCli([...args,...flags],context)).exitCode).toBe(1);
    for(const ctx of [{},{threadId:context.threadId},{projectId:context.projectId},{...context,projectId:'other'},{...context,threadId:'other'}])
      expect((await f.runCli(args,ctx)).exitCode).toBe(1);
    expect((await f.runCli([...args,'--project','alpha'],{})).exitCode).toBe(1);
  }
  f.get.mockRejectedValueOnce(Error('private lookup error'));
  const denied=await f.runCli(status,context);
  expect(denied.exitCode).toBe(1);
  expect(JSON.stringify(denied)).not.toContain('private lookup error');
  for(const method of ['readiness.get','status.readOnly'])
    await expect(f.callRpc(method,{projectId:'other'})).rejects.toThrow();
});

it('requires a current read grant for overview, foreign projects and exact legacy monitor shape',async()=>{
  const f=await fixture();
  const foreign=await f.add('other',.13);
  const token=await f.unlock('read');
  const all=[...status,'--all-projects'];
  const overview=JSON.parse((await f.execute(token,all)).stdout);
  expect(overview).toMatchObject({scope:'all',projectId:null,accounts:[{accountId:foreign}]});
  const monitor=JSON.parse((await f.execute(token,['status','--read-only','--monitor','--json'])).stdout);
  expect(Object.keys(monitor).sort()).toEqual(['accounts','httpInFlight','native','sampledAt','schemaVersion']);
  expect(monitor.accounts[0].accountId).toBe(foreign);
  expect(JSON.parse((await f.execute(token,[...status,'--project','other'])).stdout)).toMatchObject({scope:'project',projectId:'other',accounts:[{accountId:foreign}]});
  expect((await f.execute(token,[...all,'--project','alpha'])).exitCode).toBe(1);
  expect(await f.callRpc('management.call',{token,method:'status.readOnly',input:{projectId:'other'}})).toMatchObject({ok:true,result:{scope:'project',projectId:'other',accounts:[{accountId:foreign}]}});
  expect(await f.callRpc('management.call',{token,method:'readiness.get',input:{projectId:'other'}})).toMatchObject({
    ok:true,result:expect.arrayContaining([expect.objectContaining({scope:'project',projectId:'other',provider:'claude',accountIds:[foreign]})]),
  });
  await f.callRpc('management.lock',{token});
  expect((await f.execute(token,all)).exitCode).toBe(1);
});
