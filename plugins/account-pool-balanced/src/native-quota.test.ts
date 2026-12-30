import {expect,it,onTestFinished,vi} from 'vitest';
import {NativeQuota} from './native-quota.js';
import {registerUsageSource} from './usage-source.js';
import {usageFetchMethod,usageListMethod} from './usage-contract.js';
import type {AccountPoolHub} from './hub.js';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';

const time=1_800_000_000_000;
const primary={accountId:'google-primary',executorId:'agy-primary',hostId:'host-one'};
const reserve={...primary,accountId:'google-reserve',executorId:'agy-reserve'};
const report={...primary,schema:'oxi/native-account-quota/1',observedAt:time,rows:[
  {group:'Gemini Pro',window:'fiveHour',remainingPercent:0,resetAt:time+1000},
  {group:'Gemini Pro',window:'weekly',remainingPercent:80,resetAt:time+86_400_000},
]};

it('publishes one managed resource per enrolled account, with real zero and independent resets',async()=>{
  let now=time;
  let targets=[primary,reserve];
  const collect=vi.fn(async () => report);
  const quotas=new NativeQuota(async()=>targets,collect,()=>now);
  const host=createFakePluginHost({pluginId:'account-pool'});
  onTestFinished(()=>host.harness.lifecycle.dispose());
  const hub={status:async()=>({accounts:[]})} as unknown as AccountPoolHub;
  registerUsageSource(host.bb,hub,false,quotas);
  const {callRpc}=host.harness.behavior;
  const listing=await callRpc(usageListMethod,null);
  expect(listing).toMatchObject({resources:[
    {id:'managed-agy:google-primary',accountKey:null,providerId:'acp-agy'},
    {id:'managed-agy:google-reserve',accountKey:null,providerId:'acp-agy'},
  ]});
  expect(collect).not.toHaveBeenCalled();
  const resourceId='managed-agy:google-primary';
  const read=()=>callRpc(usageFetchMethod,{resourceId,refresh:false});
  expect(await read()).toMatchObject({observedAt:time,usage:{status:'ok',windows:[
    {kind:'five-hour',usedPercent:100,resetsAt:new Date(time+1000).toISOString()},
    {kind:'weekly',usedPercent:20,resetsAt:new Date(time+86_400_000).toISOString()},
  ]}});
  expect(collect).toHaveBeenCalledExactlyOnceWith(primary, expect.any(AbortSignal));
  now+=1000;
  expect(await read()).toMatchObject({usage:{windows:[{kind:'weekly'}]}});
  now+=5*60_000;
  expect(await read()).toMatchObject({observedAt:time,usage:{status:'error'}});
  targets=[reserve];
  await expect(read()).rejects.toThrow('no longer exists');
});

it('notifies after a newer quota snapshot is readable, without repeating cached observations',async()=>{
  let now=time;
  let value=report;
  const observations:(number|undefined)[]=[];
  const quota=new NativeQuota(async()=>[primary],async()=>value,()=>now,()=>{
    observations.push(quota.readAccount([primary])?.observedAt);
  });
  await quota.refreshAccount([primary]);
  now+=61_000;
  await quota.refreshAccount([primary],true);
  expect(observations).toEqual([time]);
  now+=61_000;
  value={...report,observedAt:now,rows:report.rows.map(row=>({...row,resetAt:row.resetAt+now-time}))};
  await quota.refreshAccount([primary],true);
  expect(observations).toEqual([time,now]);
});

it('does not attach foreign host, executor or account evidence to a row',async()=>{
  for(const bad of [{...report,hostId:'other'},{...report,executorId:'other'},{...report,accountId:'other'}]){
    const quota=new NativeQuota(async()=>[primary],async()=>bad,()=>time);
    await quota.refreshAccount([primary]);
    expect(quota.readAccount([primary])).toBeNull();
  }
});

it('deduplicates requests and discards an in-flight result after the account is disabled',async()=>{
  let finish!:(value:typeof report)=>void;
  let targets=[primary,reserve];
  const collect=vi.fn(async()=>new Promise<typeof report>(resolve=>{finish=resolve;}));
  const quota=new NativeQuota(async()=>targets,collect,()=>time);
  const first=quota.refreshAccount([primary]);
  const concurrent=quota.refreshAccount([primary],true);
  await vi.waitFor(() => expect(collect).toHaveBeenCalledExactlyOnceWith(primary, expect.any(AbortSignal)));
  targets=[reserve];
  finish(report);
  await Promise.all([first,concurrent]);
  expect(quota.readAccount([primary])).toBeNull();
});

it('uses another enrolled executor for the same subscription if the first host lacks a collector',async()=>{
  const mac={...primary,hostId:'host-mac',executorId:'agy-mac'};
  const collect=vi.fn(async (target:typeof primary)=>{
    if(target.hostId===mac.hostId)throw Error('unsupported runtime');
    return report;
  });
  const quota=new NativeQuota(async()=>[mac,primary,reserve],collect,()=>time);
  await quota.refreshAccount([mac,primary]);
  expect(collect.mock.calls.map(([target])=>target)).toEqual([mac,primary]);
  expect(quota.readAccount([mac,primary])?.rows).toEqual(report.rows);
  expect(quota.readAccount([reserve])).toBeNull();
});

it('queues another account on the same host and fulfills its first widget request',async()=>{
  let finish!:(value:typeof report)=>void;
  const collect=vi.fn(async (target:typeof primary)=>{
    if(target.accountId===primary.accountId)
      return new Promise<typeof report>(resolve=>{finish=resolve;});
    return {...report,...reserve};
  });
  const quota=new NativeQuota(async()=>[primary,reserve],collect,()=>time);
  const host=createFakePluginHost({pluginId:'account-pool'});
  onTestFinished(()=>host.harness.lifecycle.dispose());
  registerUsageSource(host.bb,{status:async()=>({accounts:[]})} as unknown as AccountPoolHub,false,quota);
  const first=quota.refreshAccount([primary]);
  const second=host.harness.behavior.callRpc(usageFetchMethod,{resourceId:'managed-agy:google-reserve',refresh:true});
  await vi.waitFor(() => expect(collect).toHaveBeenCalledExactlyOnceWith(primary, expect.any(AbortSignal)));
  finish(report);
  await expect(second).resolves.toMatchObject({observedAt:time,usage:{status:'ok'}});
  await first;
  expect(collect.mock.calls.map(([target])=>target)).toEqual([primary,reserve]);
});

it('collects each eligible account without a UI read and skips pulls during maintenance',async()=>{
  let open=false;
  const collect=vi.fn(async()=>report);
  const quota=new NativeQuota(async()=>[primary,{...primary,hostId:'another-host'}],collect,()=>time,undefined,{
    canCollect:()=>open,
  });
  await quota.refreshAll();
  expect(collect).not.toHaveBeenCalled();
  open=true;
  await quota.refreshAll();
  expect(collect).toHaveBeenCalledExactlyOnceWith(primary, expect.any(AbortSignal));
  expect(quota.statusAccount([primary])).toMatchObject({quota:{observedAt:time},status:{stale:false,error:null}});
});

it('retains the last good sample across a failed background pull and restart',async()=>{
  let now=time;
  let stored:unknown;
  const storage={load:async()=>stored,save:async(value:unknown)=>{stored=structuredClone(value);}};
  const collect=vi.fn().mockResolvedValueOnce(report).mockRejectedValue(Error('raw collector output'));
  const create=()=>new NativeQuota(async()=>[primary],collect,()=>now,undefined,{storage});
  const quota=create();
  await quota.initialize();
  await quota.refreshAll();
  now+=5*60_000;
  await quota.refreshAll();
  const restored=create();
  await restored.initialize();
  expect(restored.readAccount([primary])).toBeNull();
  expect(restored.statusAccount([primary])).toEqual({
    quota:{observedAt:time,rows:report.rows},
    status:{observedAt:time,stale:true,error:'collection-failed'},
    failedSince:time+5*60_000,
  });
  expect(JSON.stringify(stored)).not.toContain('raw collector output');
});

it('keeps the start of a failure while its reason changes and drops it after a measurement',async()=>{
  let now=time;
  let answer:()=>unknown=()=>{throw Error('raw collector output');};
  const quota=new NativeQuota(async()=>[primary],async()=>answer(),()=>now);
  const since=()=>{const {status,failedSince}=quota.statusAccount([primary]);return [status.error,failedSince];};
  expect(since()).toEqual([null,undefined]);
  await quota.refreshAll();
  expect(since()).toEqual(['collection-failed',time]);
  now+=5*60_000;
  answer=()=>({});
  await quota.refreshAll();
  expect(since()).toEqual(['invalid-report',time]);
  now+=5*60_000;
  answer=()=>({...report,observedAt:now,rows:report.rows.map(row=>({...row,resetAt:now+3_600_000}))});
  await quota.refreshAll();
  expect(since()).toEqual([null,undefined]);
  now+=5*60_000;
  answer=()=>({});
  await quota.refreshAll();
  expect(since()).toEqual(['invalid-report',now]);
});

it('counts a failure of one worker only after the last measurement by another',async()=>{
  let now=time;
  const second={...primary,executorId:'second-worker'};
  const failing=new Set([primary.executorId]);
  const quota=new NativeQuota(async()=>[primary,second],async target=>{
    if(failing.has(target.executorId))throw Error('offline');
    return {...report,...target,observedAt:now,rows:report.rows.map(row=>({...row,resetAt:now+3_600_000}))};
  },()=>now);
  await quota.refreshAccount([primary,second]);
  expect(quota.statusAccount([primary,second])).toMatchObject({status:{error:null},failedSince:undefined});
  now+=5*60_000;
  failing.add(second.executorId);
  await quota.refreshAccount([primary,second]);
  expect(quota.statusAccount([primary,second])).toMatchObject({status:{error:'collection-failed'},failedSince:now});
});

it('persists and deduplicates all crossed thresholds per group, window and reset',async()=>{
  let now=time;
  let remainingPercent=30;
  let resetAt=time+600_000;
  let stored:unknown;
  const storage={load:async()=>stored,save:async(value:unknown)=>{stored=structuredClone(value);}};
  const alert=vi.fn();
  const collect=async()=>({...report,observedAt:now,rows:report.rows.map((row,index)=>({
    ...row,remainingPercent:index===0?remainingPercent:100,resetAt:index===0?resetAt:row.resetAt,
  }))});
  const create=()=>new NativeQuota(async()=>[primary],collect,()=>now,undefined,{storage,onThresholds:events=>events.forEach(event=>alert(event))});
  let quota=create();
  await quota.initialize();
  await quota.refreshAll();
  expect(alert.mock.calls.map(([event])=>event.threshold)).toEqual([70]);
  now+=61_000;
  remainingPercent=9;
  await quota.refreshAll();
  expect(alert.mock.calls.map(([event])=>event.threshold)).toEqual([70,85,90]);
  quota=create();
  await quota.initialize();
  now+=61_000;
  await quota.refreshAll();
  expect(alert).toHaveBeenCalledTimes(3);
  resetAt+=600_000;
  now+=61_000;
  await quota.refreshAll();
  expect(alert.mock.calls.map(([event])=>event.threshold)).toEqual([70,85,90,70,85,90]);
  expect(new Set(alert.mock.calls.map(([event])=>event.id)).size).toBe(6);
  expect(JSON.stringify(alert.mock.calls)).not.toContain('Gemini Pro');
});

it('does not send an event until the new threshold and sample can be recorded together',async()=>{
  let now=time;
  let stored:unknown;
  const storage={
    load:async()=>stored,
    save:vi.fn().mockRejectedValueOnce(Error('raw storage output')).mockImplementation(async value=>{
      stored=structuredClone(value);
    }),
  };
  const publish=vi.fn();
  const quota=new NativeQuota(async()=>[primary],async()=>({
    ...report,observedAt:now,rows:report.rows.map(row=>({...row,resetAt:row.resetAt+now-time})),
  }),()=>now,undefined,{storage,onThresholds:publish});
  await expect(quota.refreshAll()).rejects.toThrow('Native quota refresh could not be saved.');
  expect(quota.statusAccount([primary])).toMatchObject({status:{stale:true,error:'storage-unavailable'},failedSince:time});
  expect(publish).not.toHaveBeenCalled();
  now+=61_000;
  await quota.refreshAll();
  expect(publish).toHaveBeenCalledOnce();
  expect(quota.statusAccount([primary])).toMatchObject({status:{stale:false,error:null},failedSince:undefined});
  expect(quota.recentAlerts([primary]).map(event=>event.threshold)).toEqual([70,85,90]);
});

it.each(['shutdown','executor disabled'] as const)('suppresses late alerts when %s occurs during storage',async reason=>{
  let active=true;
  let finishSave!:()=>void;
  const store=vi.fn(async()=>new Promise<void>(resolve=>{finishSave=resolve;}));
  const notify=vi.fn();
  const quota=new NativeQuota(async()=>active?[primary]:[],async()=>report,()=>time,undefined,{
    storage:{load:async()=>undefined,save:store},onThresholds:notify,
  });
  const control=new AbortController();
  const service=quota.run(()=>210_000,control.signal,vi.fn());
  let shared:Promise<void>|undefined;
  try {
    await vi.waitFor(()=>expect(store).toHaveBeenCalledOnce());
    shared=quota.refreshAccount([primary],true);
    if(reason==='shutdown')control.abort();
    else active=false;
    finishSave();
    await shared;
    expect(notify).not.toHaveBeenCalled();
    expect(quota.recentAlerts(await quota.inventory()).map(event=>event.threshold))
      .toEqual(active?[70,85,90]:[]);
  } finally {
    finishSave?.();
    control.abort();
    await service;
    await shared;
  }
});

it('shuts down while a background tick shares a request started by the UI',async()=>{
  let finish!:()=>void;
  const notify=vi.fn();
  const collect=vi.fn(async()=>new Promise<typeof report>(resolve=>{finish=()=>resolve(report);}));
  const quota=new NativeQuota(async()=>[primary],collect,()=>time,undefined,{onThresholds:notify});
  const ui=quota.refreshAccount([primary],true);
  const control=new AbortController();
  let stopped=false;
  const refresh=vi.spyOn(quota,'refreshAccount');
  await vi.waitFor(()=>expect(collect).toHaveBeenCalledOnce());
  const service=quota.run(()=>210_000,control.signal,vi.fn()).then(()=>{stopped=true;});
  try {
    await vi.waitFor(()=>expect(refresh).toHaveBeenCalledOnce());
    control.abort();
    await vi.waitFor(()=>expect(stopped).toBe(true),{timeout:300});
    expect(collect.mock.lastCall?.at(1)).toMatchObject({aborted:true});
  } finally {
    finish();
    await Promise.all([service,ui]);
  }
  expect(notify).not.toHaveBeenCalled();
});

it('gives the latest measurement of an account, whichever executor made it and however old it is',async()=>{
  let now=time;
  const twin={...primary,executorId:'agy-twin'};
  const quota=new NativeQuota(async()=>[primary,twin],async target=>({...report,...target,observedAt:now,
    rows:report.rows.map(row=>({...row,resetAt:row.resetAt+now-time}))}),()=>now);
  expect(quota.latest('google-primary')).toBeUndefined();
  await quota.refreshAccount([primary]);
  now=time+90_000;
  await quota.refreshAccount([twin],true);
  expect(quota.latest('google-primary')).toMatchObject({observedAt:now,executorId:'agy-twin'});
  now=time+86_400_000;
  expect(quota.latest('google-primary')).toMatchObject({observedAt:time+90_000});
  expect(quota.latest('google-reserve')).toBeUndefined();
});
