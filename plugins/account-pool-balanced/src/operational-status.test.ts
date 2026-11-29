import {expect,it,vi} from 'vitest';
import {NativeQuota} from './native-quota.js';
import {readOperationalStatus} from './operational-status.js';
import type {Account, AccountQuota} from './contracts.js';
import type {NativeSessions} from './native-sessions.js';

it('projects cached quota numbers and opaque IDs while excluding arbitrary provider text',async()=>{
  const now=1_800_000_000_000;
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
    mixedProjects:false,projectsRevision:'configuration-fingerprint',executors:[],active:0,queued:0,uncertain:0,
  }]};
  const target={accountId:'google-one',executorId:'agy-one',hostId:'host-one'};
  const collect=vi.fn(async()=>({...target,schema:'oxi/native-account-quota/1',observedAt:now,
    rows:[
      {group:'display@example.invalid',window:'fiveHour',remainingPercent:90,resetAt:now+500},
      {group:'display@example.invalid',window:'weekly',remainingPercent:70,resetAt:now+1000},
    ]}));
  const nativeQuota=new NativeQuota(async()=>[target],collect,()=>now);
  const read=()=>readOperationalStatus({
    accounts:{list:async()=>[account]},quotas:{get:()=>quota},
    nativeSessions:{accounts:async()=>native,quotaTargets:async()=>[{...target,label:'private@example.invalid'}]},nativeQuota,
    now:()=>now,httpInFlight:()=>2,nativeAdmission:()=>'open',
  });
  expect((await read()).native.accounts[0].windows).toEqual([]);
  expect(collect).not.toHaveBeenCalled();
  await nativeQuota.refreshAccount([target]);
  const status=await read();
  expect(status.accounts).toEqual([{accountId,provider:'opencode-go',enabled:true,windows:[
    {windowMinutes:300,remainingPercent:0,resetAt:now+1,observedAt:now},
    {windowMinutes:43_200,remainingPercent:75,resetAt:now+1000,observedAt:now},
  ]}]);
  expect(status.native.accounts[0]).toEqual({accountId:'google-one',taskCapacity:1,catalogCapacity:1,
    active:0,queued:0,uncertain:0,leases:[],windows:[
      {windowMinutes:300,groupId:expect.stringMatching(/^[a-f0-9]{16}$/),remainingPercent:90,resetAt:now+500,observedAt:now},
      {windowMinutes:10_080,groupId:expect.stringMatching(/^[a-f0-9]{16}$/),remainingPercent:70,resetAt:now+1000,observedAt:now},
    ]});
  expect(JSON.stringify(status)).not.toMatch(/example\.invalid|arbitrary text|private provider body|configuration-fingerprint/);
  expect(collect).toHaveBeenCalledOnce();
});
