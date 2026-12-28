import {afterEach,describe,expect,it} from 'vitest';
import type {ProviderReadiness} from './contracts.js';
import type {NativeAccounts} from './native-accounts.js';
import {EXECUTOR,SECOND_EXECUTOR,startNativeOwnerPool} from './native-owner-test-fixture.js';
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
