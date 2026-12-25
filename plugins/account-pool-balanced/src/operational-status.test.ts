import {expect,it,vi} from 'vitest';
import {NativeQuota} from './native-quota.js';
import {readOperationalStatus} from './operational-status.js';
import type {Account, AccountQuota, QuotaCheck} from './contracts.js';
import type {NativeSessions} from './native-sessions.js';

it('projects cached quota numbers and opaque IDs while excluding arbitrary provider text',async()=>{
  const now=1_800_000_000_000;
  let sampledAt=now;
  const accountId='11111111-1111-4111-8111-111111111111';
  const account:Account={id:accountId,provider:'opencode-go',kind:'api-key',label:'private@example.invalid',
    email:'private@example.invalid',accountUuid:null,subscriptionType:null,rateLimitTier:null,enabled:true,autopilotAllowed:false,
    priority:100,createdAt:now,lastUsedAt:null,lastUsedHostId:null,role:'primary',cap:null};
  const quota:AccountQuota={accountId,observedAt:now,fiveHourUtilization:1,fiveHourResetAt:now+1,
    fiveHourStatus:'allowed',sevenDayUtilization:.2,sevenDayResetAt:now,sevenDayStatus:'expired',
    representativeClaim:'arbitrary text',familyWeekly:{fable:null,sonnet:null,opus:null,haiku:null,other:null},heldUntil:null,error:'private provider body',
    limitWindows:[{slot:'secondary',windowMinutes:43_200,observedAt:now,utilization:.25,
      resetAt:now+1000,status:'arbitrary text',source:'usage'}]};
  const native:Awaited<ReturnType<NativeSessions['accounts']>>={managed:true,selectionRevision:'private-revision',accounts:[{
    accountId:'google-one',label:'private@example.invalid',projects:{onlySelected:true,rules:[]},
    mixedProjects:false,projectsRevision:'configuration-fingerprint',executors:[{id:'agy-one',enabled:true,autopilotAllowed:false,projectIds:[]}] as never,active:0,queued:0,uncertain:0,
  }]};
  const target={accountId:'google-one',executorId:'agy-one',hostId:'host-one'};
  const collect=vi.fn(async()=>({...target,schema:'oxi/native-account-quota/1',observedAt:now,
    rows:[
      {group:'display@example.invalid',window:'fiveHour',remainingPercent:90,resetAt:now+500},
      {group:'display@example.invalid',window:'weekly',remainingPercent:70,resetAt:now+1000},
    ]}));
  const nativeQuota=new NativeQuota(async()=>[target],collect,()=>sampledAt);
  const read=(provider:Account['provider']=account.provider, observation=quota)=>readOperationalStatus({
    accounts:{list:async()=>[{...account,provider}]},quotas:{get:()=>observation},
    nativeSessions:{accounts:async()=>native,quotaTargets:async()=>[{...target,label:'private@example.invalid'}]},nativeQuota,
    now:()=>sampledAt,httpInFlight:()=>2,nativeAdmission:()=>'open',
  });
  expect((await read()).native.accounts[0].windows).toEqual([]);
  expect(collect).not.toHaveBeenCalled();
  await nativeQuota.refreshAccount([target]);
  const status=await read();
  expect(status.accounts).toEqual([{accountId,provider:'opencode-go',enabled:true,role:'primary',windows:[
    {windowMinutes:300,remainingPercent:0,resetAt:now+1,observedAt:now},
    {windowMinutes:43_200,remainingPercent:75,resetAt:now+1000,observedAt:now},
  ]}]);
  expect(status.native.accounts[0]).toEqual({accountId:'google-one',role:'primary',taskCapacity:1,catalogCapacity:1,
    active:0,queued:0,uncertain:0,leases:[],quotaStatus:{observedAt:now,stale:false,error:null},windows:[
      {windowMinutes:300,groupId:expect.stringMatching(/^[a-f0-9]{16}$/),remainingPercent:90,resetAt:now+500,observedAt:now,stale:false},
      {windowMinutes:10_080,groupId:expect.stringMatching(/^[a-f0-9]{16}$/),remainingPercent:70,resetAt:now+1000,observedAt:now,stale:false},
    ]});
  expect(JSON.stringify(status)).not.toMatch(/example\.invalid|arbitrary text|private provider body|configuration-fingerprint/);
  const fiveHour={...quota.limitWindows[0],windowMinutes:60,slot:'primary' as const};
  const kimi=await read('kimi',{...quota,limitWindows:[fiveHour]});
  expect(kimi.accounts[0].windows).toEqual([]);
  const cursor=await read('cursor',{...quota,fiveHourUtilization:null,sevenDayResetAt:now+4000,limitWindows:[]});
  expect(cursor.accounts[0]).toMatchObject({windows:[],billingCycle:{
    remainingPercent:80,resetAt:now+4000,observedAt:now,stale:true,
  }});
  const proof={provider:'cursor' as const,source:'usage' as const,observedAt:now,
    windows:[{id:'billingCycle',durationMinutes:null,remainingPercent:35,resetAt:now+900_000}]};
  const cycle=async(observedAt:number,resetAt=now+900_000)=> (await read('cursor',{...quota,error:null,
    providerBudgetEvidence:{...proof,observedAt,windows:[{...proof.windows[0],resetAt}]}})).accounts[0];
  expect(await cycle(now)).toMatchObject({billingCycle:{remainingPercent:35,observedAt:now,resetAt:now+900_000,stale:false}});
  expect(await cycle(now-600_001)).toMatchObject({billingCycle:{stale:true}});
  expect(await cycle(now-1,now)).toMatchObject({billingCycle:{stale:true}});
  expect(await cycle(now+1)).not.toHaveProperty('billingCycle');
  expect((await read('codex',{...quota,providerBudgetEvidence:proof})).accounts[0]).not.toHaveProperty('billingCycle');
  const globalWeek={id:'weekly',durationMinutes:10_080,remainingPercent:80,resetAt:now+4000};
  const claude=await read('claude',{...quota,limitWindows:[],providerBudgetEvidence:{
    provider:'claude',source:'usage',observedAt:now,
    windows:[globalWeek,{...globalWeek,id:'family:opus',remainingPercent:10}],
  }});
  expect(claude.accounts[0].windows.find(window=>window.windowMinutes===10_080)?.remainingPercent).toBe(80);
  sampledAt+=300_000;
  expect((await read()).native.accounts[0]).toMatchObject({
    quotaStatus:{observedAt:now,stale:true,error:null},
    windows:[{remainingPercent:90,stale:true},{remainingPercent:70,stale:true}],
  });
  expect(collect).toHaveBeenCalledOnce();
});

it('says since when the quota of an account cannot be read',async()=>{
  const since=1_800_000_000_000;
  const now=since+60_000;
  const account=(id:string,provider:Account['provider']):Account=>({id,provider,kind:'oauth',label:'private@example.invalid',email:null,
    accountUuid:null,subscriptionType:null,rateLimitTier:null,enabled:true,autopilotAllowed:false,priority:1,createdAt:since,
    lastUsedAt:null,lastUsedHostId:null,role:'primary',cap:null});
  const failed={quotaCollection:'error' as const,quotaFailure:{reason:'http' as const,httpStatus:400},quotaFailedSince:since};
  const checks:Record<string,QuotaCheck>={devin:failed,grok:{quotaCollection:'no-data'}};
  const target={accountId:'google-one',executorId:'agy-one',hostId:'host-one'};
  let time=since;
  const nativeQuota=new NativeQuota(async()=>[target],async()=>{throw Error('private@example.invalid');},()=>time);
  await nativeQuota.refreshAccount([target]);
  time=now;
  const status=await readOperationalStatus({
    accounts:{list:async()=>[account('devin','devin'),account('grok','grok'),account('codex','codex')]},
    quotas:{get:accountId=>({accountId,observedAt:null,fiveHourUtilization:null,fiveHourResetAt:null,fiveHourStatus:null,
      sevenDayUtilization:null,sevenDayResetAt:null,sevenDayStatus:null,representativeClaim:null,
      familyWeekly:{fable:null,sonnet:null,opus:null,haiku:null,other:null},heldUntil:null,error:null,limitWindows:[]})},
    nativeSessions:{accounts:async()=>({managed:true,selectionRevision:'r',accounts:[{accountId:'google-one',
      projects:{onlySelected:false,rules:[]},mixedProjects:false,projectsRevision:'r',active:0,queued:0,uncertain:0,
      executors:[{id:'agy-one',enabled:true,autopilotAllowed:false}]}]}),quotaTargets:async()=>[{...target,label:undefined}]},
    nativeQuota,quotaCheck:id=>checks[id],now:()=>now,httpInFlight:()=>0,nativeAdmission:()=>'open',
  });
  const plain={enabled:true,role:'primary',windows:[]};
  expect(status.accounts).toEqual([{accountId:'devin',provider:'devin',...plain,...failed},
    {accountId:'grok',provider:'grok',...plain,quotaCollection:'no-data'},{accountId:'codex',provider:'codex',...plain}]);
  expect(status.native.accounts[0]).toMatchObject({
    quotaStatus:{observedAt:null,stale:true,error:'collection-failed'},quotaFailedSince:since,windows:[],
  });
  expect(JSON.stringify(status)).not.toContain('example.invalid');
});

it('projects only admitted native reports, roles and quota alerts',async()=>{
  const now=1_800_000_000_000;
  const target=(id:string)=>({accountId:id,executorId:id+'-worker',hostId:'one'});
  const targets=['visible','hidden'].map(target);
  const quota=new NativeQuota(async()=>targets,async t=>({...t,schema:'oxi/native-account-quota/1',observedAt:now,
    rows:[{group:'private',window:'weekly',remainingPercent:t.accountId==='visible'?9:7,resetAt:now+60000},
      {group:'private',window:'fiveHour',remainingPercent:50,resetAt:now+60000}]}),()=>now);
  for(const t of targets)await quota.refreshAccount([t]);
  expect(quota.recentAlerts(targets).some(a=>a.accountId==='hidden')).toBe(true);
  const snapshot=await readOperationalStatus({
    accounts:{list:async()=>[]},quotas:{get:vi.fn()},
    nativeSessions:{accounts:async()=>({managed:true,selectionRevision:'revision',accounts:[{
      accountId:'visible',role:'primary',active:0,queued:0,uncertain:0,projectsRevision:'r',mixedProjects:false,
      projects:{onlySelected:true,rules:[{projectId:'alpha',role:'reserve'}]},
      executors:[{id:'visible-worker',enabled:true,autopilotAllowed:false}],
    }]}),quotaTargets:async()=>targets.map(t=>({...t,label:undefined}))},
    nativeQuota:quota,now:()=>now,httpInFlight:()=>1,nativeAdmission:()=>'open',
  },{id:'alpha',enabled:async()=>true});
  expect(snapshot.native.accounts).toMatchObject([{accountId:'visible',role:'reserve',windows:[{remainingPercent:9},{remainingPercent:50}]}]);
  expect(snapshot.native.quotaAlerts.length).toBeGreaterThan(0);
  expect(JSON.stringify(snapshot)).not.toContain('hidden');
});

it('reports global roles only for visible accounts and keeps credentials out of status',async()=>{
  const now=1_800_000_000_000;
  const base:Account={id:'11111111-1111-4111-8111-111111111111',provider:'codex',kind:'oauth',label:'a',email:null,accountUuid:null,
    subscriptionType:null,rateLimitTier:null,enabled:true,autopilotAllowed:false,priority:1,createdAt:now,lastUsedAt:null,lastUsedHostId:null,role:'primary',cap:null};
  const reserve={...base,id:'33333333-3333-4333-8333-333333333333',role:'reserve' as const,
    projects:{onlySelected:false,rules:[{projectId:'project-one',role:'primary' as const}]},
    email:'fixture@example.invalid',credentials:'synthetic-input'};
  const draft={...base,id:'44444444-4444-4444-8444-444444444444',draft:true as const};
  const off={...base,id:'22222222-2222-4222-8222-222222222222',enabled:false};
  const empty:AccountQuota={accountId:base.id,observedAt:null,fiveHourUtilization:null,fiveHourResetAt:null,fiveHourStatus:null,
    sevenDayUtilization:null,sevenDayResetAt:null,sevenDayStatus:null,representativeClaim:null,
    familyWeekly:{fable:null,sonnet:null,opus:null,haiku:null,other:null},heldUntil:null,error:null,limitWindows:[]};
  const executor=(id:string,enabled:boolean)=>({id,enabled,autopilotAllowed:false,projectIds:[],catalogCallerIds:[],callerIds:[]});
  const nativeAccount=(accountId:string,enabled:boolean,leases:unknown[]=[])=>({accountId,projects:{onlySelected:false,rules:[]},
    mixedProjects:false,projectsRevision:'r',executors:[executor('x-'+accountId,enabled)],active:0,queued:0,uncertain:0,leases});
  const lease={leaseId:'lease-1',hostId:'h',executorId:'x-google-held',threadId:null,phase:'uncertain',kind:'task',ageMs:1};
  const status=await readOperationalStatus({
    accounts:{list:async()=>[base,reserve,off,draft]},quotas:{get:()=>empty},
    nativeSessions:{accounts:async()=>({managed:true,selectionRevision:'r',accounts:[
      {...nativeAccount('google-on',true),role:'primary'},
      {...nativeAccount('google-reserve',true),role:'reserve',label:'fixture@example.invalid',credentials:'synthetic-input'},
      nativeAccount('google-off',false),nativeAccount('google-held',false,[lease]),
    ]}) as never,quotaTargets:async()=>[]},
    nativeQuota:new NativeQuota(async()=>[],async()=>({})),
    now:()=>now,httpInFlight:()=>0,nativeAdmission:()=>'open',
  });
  expect(JSON.stringify(status)).not.toMatch(/example\.invalid|synthetic-input|project-one|email|credentials/i);
  expect(status.accounts.map(({accountId,role})=>({accountId,role}))).toEqual([
    {accountId:base.id,role:'primary'},{accountId:reserve.id,role:'reserve'},
  ]);
  // A disabled native account stays visible only while it still holds a lease to recover.
  expect(status.native.accounts.map(({accountId,role})=>({accountId,role}))).toEqual([
    {accountId:'google-on',role:'primary'},{accountId:'google-reserve',role:'reserve'},
    {accountId:'google-held',role:'primary'},
  ]);
});
