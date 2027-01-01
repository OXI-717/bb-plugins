import {afterEach,describe,expect,it} from 'vitest';
import type {ProviderReadiness} from './contracts.js';
import type {NativeAccounts} from './native-accounts.js';
import {EXECUTOR,SECOND_EXECUTOR,answerThreads,startNativeOwnerPool} from './native-owner-test-fixture.js';
import {nativeReadiness} from './native-readiness.js';

// Synthetic identities only.
const HOUR=3_600_000,cleanups:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup();});
type Used={gemini?:[number,number];claude?:[number,number]};
const NAMES={gemini:'Gemini Models',claude:'Claude and GPT models'} as const;
/** A pool whose accounts have these fresh readings: percent used in five hours and in the week. */
async function pool(of:Array<Used|null>,executors:object[]=[EXECUTOR,SECOND_EXECUTOR].slice(0,of.length)){
  const at=Date.now(),reports=of.flatMap((used,index)=>used===null?[]:[{schema:'oxi/native-account-quota/1',executorId:[EXECUTOR,SECOND_EXECUTOR][index]!.id,
    accountId:[EXECUTOR,SECOND_EXECUTOR][index]!.accountId,hostId:[EXECUTOR,SECOND_EXECUTOR][index]!.hostId,observedAt:at,
    rows:(['gemini','claude'] as const).flatMap(group=>(['fiveHour','weekly'] as const).flatMap((window,w)=>used[group]?
      [{group:NAMES[group],window,remainingPercent:100-used[group]![w]!,resetAt:at+(window==='weekly'?50:index+2)*HOUR}]:[]))}]);
  const target=await startNativeOwnerPool([],{state:{managed:true,executors,leases:[],events:[]},quota:{version:1,failures:[],alerts:[],reports}});
  cleanups.push(target.dispose);
  const account=async()=>(await target.client('native.accounts',null) as NativeAccounts).accounts.find(({accountId})=>accountId===EXECUTOR.accountId)!;
  const readiness=async(...args:string[])=>(JSON.parse((await target.runCli(['readiness',...args,'--json'])).stdout!) as ProviderReadiness[]);
  return {...target,at,account,readiness,agy:async(...args:string[])=>(await readiness(...args)).find(({provider})=>provider==='agy')};
}

describe('native.accounts tells each group of models apart, already judged',()=>{
  it('a group the client leaves out is free, so the account is open for it',async()=>{
    const target=await pool([{gemini:[100,64]}]),{admission,summary}=await target.account();
    expect(admission).toMatchObject({state:'open',opensAt:null,groups:[{group:'gemini',state:'exhausted',opensAt:target.at+2*HOUR},{group:'claude',state:'open',opensAt:null}]});
    expect(summary!.modelGroups).toEqual([
      {name:NAMES.gemini,group:'gemini',state:'exhausted',opensAt:target.at+2*HOUR,fiveHour:{utilization:1,resetAt:target.at+2*HOUR,limit:null,closed:true},
        weekly:{utilization:.64,resetAt:target.at+50*HOUR,limit:null,closed:false}},
      {name:NAMES.claude,group:'claude',state:'open',opensAt:null,fiveHour:{utilization:0,resetAt:null,limit:null,closed:false},weekly:{utilization:0,resetAt:null,limit:null,closed:false}}]);
  });

  it.each([['gemini','claude'],['claude','gemini']] as const)('a limit reached by %s leaves %s open',async(spent,free)=>{
    const target=await pool([{[spent]:[10,60],[free]:[10,20]}]);
    expect((await target.runCli(['account','cap',EXECUTOR.accountId,'0.5','0.5'])).exitCode).toBe(0);
    const {admission,summary}=await target.account(),of=(group:string)=>summary!.modelGroups!.find(entry=>entry.group===group);
    expect(admission!.state).toBe('open');
    expect(of(spent)).toMatchObject({state:'reserve-only',opensAt:target.at+50*HOUR,weekly:{utilization:.6,limit:.5,closed:true}});
    expect(of(free)).toMatchObject({state:'open',opensAt:null,weekly:{utilization:.2,limit:.5,closed:false}});
  });
});

describe('readiness of Antigravity',()=>{
  it('is ready while one group takes new chats, and names both',async()=>{
    const target=await pool([{gemini:[100,64]}]),all=await target.readiness();
    expect(await target.agy()).toEqual({provider:'agy',projectId:null,checkedAt:expect.any(Number),ready:true,reason:'ready',
      groups:[{group:'gemini',ready:false,opensAt:target.at+2*HOUR},{group:'claude',ready:true,opensAt:null}]});
    // The records of the other providers keep their form.
    for(const row of all.filter(({provider})=>provider!=='agy'))expect(Object.keys(row).sort()).toEqual(['checkedAt','projectId','provider','ready','reason']);
  });
  it('puts the accounts together, one group from each',async()=>{
    const target=await pool([{gemini:[100,64],claude:[5,5]},{gemini:[5,5],claude:[100,64]}]);
    expect(await target.agy()).toMatchObject({ready:true,groups:[{group:'gemini',ready:true},{group:'claude',ready:true}]});
  });
  it('is not ready when both groups are used up everywhere, and tells the first opening',async()=>{
    const target=await pool([{gemini:[100,64],claude:[100,64]},{gemini:[100,64],claude:[100,64]}]);
    expect(await target.agy()).toMatchObject({ready:false,reason:'no-selectable-account',groups:[{group:'gemini',ready:false,opensAt:target.at+2*HOUR},{group:'claude',ready:false,opensAt:target.at+2*HOUR}]});
  });
  it('starts without a reading, as a chat does',async()=>{
    expect(await (await pool([null])).agy()).toMatchObject({ready:true,groups:[{group:'gemini',ready:true},{group:'claude',ready:true}]});
  });
  it('goes by the project and by the switch of the account',async()=>{
    const target=await pool([{gemini:[5,5]}]);
    expect(await target.agy('--project','project-one')).toMatchObject({ready:true,projectId:'project-one'});
    const other=await target.agy('--project','project-other');
    expect(other).toMatchObject({ready:false,reason:'no-selectable-account'});
    expect(other).not.toHaveProperty('groups');
    await target.client('account.disable',{id:EXECUTOR.accountId});
    expect(await target.agy()).toMatchObject({ready:false,reason:'no-enabled-account'});
  });
  it('says that the pool is paused, whatever the quota',()=>{
    expect(nativeReadiness({enabled:true,accounts:[{state:'open',opensAt:null}]},null,1,true)).toEqual({provider:'agy',projectId:null,checkedAt:1,ready:false,reason:'paused'});
  });
  it('counts a full account as ready: the chat waits in its queue',()=>{
    expect(nativeReadiness({enabled:true,accounts:[{state:'slots-full',opensAt:null}]},null,1).ready).toBe(true);
  });
});

describe('the read-only snapshots of a project',()=>{
  const context={projectId:'project-one',threadId:'thread-one'};
  const scoped=async(used:Used,projects?:object)=>{
    const target=await pool([used],[{...EXECUTOR,...(projects?{projects}:{})}]);
    answerThreads(target.host.harness.sdk,[{id:'thread-one',title:null}]);
    const read=async(command:string)=>{
      const {exitCode,stdout}=await target.runCli([command,'--read-only','--project','project-one','--json'],context);
      expect(exitCode).toBe(0);
      return JSON.parse(stdout!);
    };
    return {...target,read};
  };

  it('carry the judged groups in the status, next to the fields of schema 1',async()=>{
    const target=await scoped({gemini:[100,64]}),status=await target.read('status'),[account]=status.native.accounts;
    expect(status).toMatchObject({schemaVersion:1,scope:'project',projectId:'project-one'});
    const {modelGroups,...before}=account;
    // The same answer as the page gets, not a second one.
    expect(modelGroups).toEqual((await target.account()).summary!.modelGroups);
    expect(modelGroups).toMatchObject([{group:'gemini',state:'exhausted',opensAt:target.at+2*HOUR},{group:'claude',state:'open',opensAt:null}]);
    // What a consumer of 0.4.182 reads is all there, and nothing else was added.
    expect(Object.keys(before).sort()).toEqual(['accountId','active','catalogCapacity','leases','queued','quotaStatus','role','taskCapacity','uncertain','windows']);
    expect(before.windows).toHaveLength(2);
    expect(JSON.stringify(status)).not.toContain(EXECUTOR.label);
  });

  it('name the groups of Antigravity in the readiness',async()=>{
    const target=await scoped({gemini:[100,64]}),{entries}=await target.read('readiness');
    expect(entries.find(({provider}:{provider:string})=>provider==='agy')).toMatchObject({ready:true,reason:'ready',scope:'project',accountIds:[EXECUTOR.accountId],
      groups:[{group:'gemini',ready:false,opensAt:target.at+2*HOUR},{group:'claude',ready:true,opensAt:null}]});
  });

  it('judge the account by its role in the project, both alike',async()=>{
    // A reserve keeps part of its week for others, a primary account does not.
    // The cap of a reserve grows over the working days up to 98 %, so 99 % is closed on any day of the week.
    const target=await scoped({gemini:[10,99],claude:[10,20]},{onlySelected:true,rules:[{projectId:'project-one',role:'reserve'}]});
    const [account]=(await target.read('status')).native.accounts,{entries}=await target.read('readiness');
    expect(account).toMatchObject({role:'reserve',modelGroups:[{group:'gemini',state:'reserve-only',weekly:{closed:true}},{group:'claude',state:'open',weekly:{closed:false}}]});
    expect(entries.find(({provider}:{provider:string})=>provider==='agy').groups).toEqual([
      {group:'gemini',ready:false,opensAt:account.modelGroups[0].opensAt},{group:'claude',ready:true,opensAt:null}]);
    expect((await target.account()).admission!.groups).toMatchObject([{group:'gemini',state:'open'},{group:'claude',state:'open'}]);
  });

  it('leave out a group whose name is not known',async()=>{
    const at=Date.now(),row=(window:string)=>({group:'display@example.invalid',window,remainingPercent:50,resetAt:at+HOUR});
    const target=await startNativeOwnerPool([],{state:{managed:true,executors:[EXECUTOR],leases:[],events:[]},quota:{version:1,failures:[],alerts:[],reports:[{schema:'oxi/native-account-quota/1',
      executorId:EXECUTOR.id,accountId:EXECUTOR.accountId,hostId:EXECUTOR.hostId,observedAt:at,rows:[row('fiveHour'),row('weekly')]}]}});
    cleanups.push(target.dispose);
    const {stdout}=await target.runCli(['status','--read-only','--all-projects','--json']);
    expect(JSON.parse(stdout!).native.accounts[0].windows).toHaveLength(2);
    expect(stdout).not.toMatch(/display@example|modelGroups/);
  });
});
