import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { RequestJournal, newTrace, type Observation, MAX_ROWS } from './request-journal.js';
import { TrafficHistory, HOUR_MS, HISTORY_MAX_ROWS, HISTORY_MAX_BYTES, HISTORY_TTL_MS, MAX_OVERLOAD_DETAILS } from './traffic-history.js';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const c of cleanups.splice(0).reverse()) await c(); });
async function fixture() {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(),'traffic-history-'));
 let now = 1900000000000;
 const file = path.join(dir,'history.json'), history = new TrafficHistory(file,()=>now);
 await history.initialize(); cleanups.push(()=>fs.rm(dir,{recursive:true,force:true}));
 const trace = newTrace('codex','host_synthetic123','proj_abcdef1234','thr_abcdef1234','gpt-6-sol','other');
 const event = (f: Partial<Observation> = {}): Observation => ({...trace,at:now,event:'request',attempt:0,accountId:null,status:null,durationMs:null,
  inFlight:0,accountInFlight:0,retryAfterMs:null,retryAfterSupplied:null,quotaEvidence:null,holdSource:null,heldUntil:null,outcome:null,failover:null,errorClass:null,...f});
 return {dir,file,history,event,now,setNow:(v:number)=>{now=v;},clock:()=>now};
}
const account = '11111111-1111-4111-8111-111111111111';
it('retains logical starts and selected-account dispatch metrics independently of event-ring eviction', async()=>{
 const f=await fixture(),j=new RequestJournal(path.join(f.dir,'recent.json'),f.clock);await j.initialize();cleanups.push(()=>j.close());
 for(let i=0;i<MAX_ROWS+17;i++) {
  j.record(f.event());j.record(f.event({event:'attempt',attempt:1,accountId:account,accountInFlight:1}));
  j.record(f.event({event:'upstream',attempt:1,accountId:account,status:i<3?429:200,accountInFlight:2}));
  j.record(f.event({event:'stream-end',attempt:1,accountId:account,status:200,outcome:'complete',durationMs:2000}));
 }
 const out=j.snapshot();expect(out.rows).toHaveLength(MAX_ROWS);expect(out.truncated).toBe(true);
 expect(j.historySnapshot().rows).toHaveLength(2);
 expect(j.historySnapshot().rows.find(r=>r.accountId===null)).toMatchObject({requests:MAX_ROWS+17,attempts:0});
 expect(j.historySnapshot().rows.find(r=>r.accountId===account)).toMatchObject({requests:0,attempts:MAX_ROWS+17,upstream429:3,peakAccountInFlight:2,streamMs:(MAX_ROWS+17)*2000});
 await j.flush();const restored=new RequestJournal(path.join(f.dir,'recent.json'),f.clock);await restored.initialize();cleanups.push(()=>restored.close());
 expect(restored.historySnapshot().rows).toEqual(j.historySnapshot().rows);
});
it('aggregates clients/projects and separates provider/account buckets, retries, auth errors, queue failures and canceled streams',async()=>{
 const f=await fixture();
 for(const fields of [{},{event:'attempt',accountId:account},{event:'upstream',accountId:account,status:429},
  {event:'attempt',accountId:account},{event:'upstream',accountId:account,status:403},{event:'upstream',accountId:account,status:502},
  {event:'local-held',accountId:account,status:429},{event:'hold',accountId:account,status:429},
  {event:'queue-wait',accountId:account,status:503,durationMs:900},
  {event:'stream-end',accountId:account,outcome:'canceled',durationMs:1000},
  {event:'result',accountId:account,status:403}]) f.history.record(f.event(fields as Partial<Observation>));
 f.history.record(f.event({provider:'claude',accountId:account}));
 f.history.record(f.event({accountId:account,clientHash:'a'.repeat(24)}));
 f.history.record(f.event({accountId:account,projectId:'proj_other123'}));
 const rows=f.history.snapshot().rows;expect(rows).toHaveLength(3);
 expect(rows.find(r=>r.provider==='codex'&&r.accountId===account&&r.clientHash===null&&r.projectId===null)).toMatchObject({requests:2,attempts:2,upstreamResponses:3,upstream429:1,upstreamAuthErrors:1,upstream5xx:1,localHeld429:1,queueWaits:1,queueFailures:1,queueWaitMs:900,streamEnds:1,streamCanceled:1,streamMs:1000});
});
it('expires full hour buckets without traffic and rejects future/backfilled events',async()=>{
 const f=await fixture();f.history.record(f.event());await f.history.flush();
 f.setNow(f.now+HISTORY_TTL_MS);expect(f.history.snapshot().rows).toEqual([]);
 f.history.record(f.event({at:f.now}));f.history.record(f.event({at:f.now+HISTORY_TTL_MS+1}));expect(f.history.snapshot().rows).toEqual([]);
 await f.history.flush();expect(JSON.parse(await fs.readFile(f.file,'utf8')).rows).toEqual([]);
});
it('bounds high-cardinality data, discloses omissions and keeps already admitted buckets accurate',async()=>{
 const f=await fixture();
 for(let i=0;i<HISTORY_MAX_ROWS+9;i++)f.history.record(f.event({accountId:`00000000-0000-4000-8000-${i.toString().padStart(12,'0')}`}));
 f.history.record(f.event({accountId:'00000000-0000-4000-8000-000000000000'}));
 expect(f.history.snapshot()).toMatchObject({truncated:true,capacityDroppedEvents:9});
 expect(f.history.snapshot()).toMatchObject({totalRows:HISTORY_MAX_ROWS,rowsTruncated:true,nextOffset:100});
 expect(f.history.snapshot().rows).toHaveLength(100);
 expect(f.history.snapshot().rows[0].requests).toBe(2);
 await f.history.flush();expect((await fs.stat(f.file)).size).toBeLessThan(HISTORY_MAX_BYTES);
 f.setNow(f.now+HOUR_MS);f.history.record(f.event());
 expect(f.history.snapshot()).toMatchObject({capacityEvictedBuckets:HISTORY_MAX_ROWS});
 expect(f.history.snapshot().rows).toHaveLength(1);
 f.setNow(f.now+HISTORY_TTL_MS+HOUR_MS);f.history.record(f.event());expect(f.history.snapshot().rows).toHaveLength(1);
});
it('stores no arbitrary text, model, thread, request ID, quota headers or provider error body in long-term data',async()=>{
 const f=await fixture(),j=new RequestJournal(path.join(f.dir,'recent.json'),f.clock);await j.initialize();cleanups.push(()=>j.close());
 j.record({...f.event(),prompt:'synthetic private prompt',authorization:'synthetic secret'});
 j.record({...f.event(),clientHash:'synthetic secret',event:'request'});
 await j.flush();const text=await fs.readFile(f.file,'utf8');
 expect(text).not.toMatch(/synthetic|authorization|prompt|requestId|threadId|model|codexQuota/);
 expect((await fs.stat(f.file)).mode&0o777).toBe(0o600);
 expect((await fs.stat(f.dir)).mode&0o777).toBe(0o700);
 expect(j.historySnapshot().rows[0].requests).toBe(1);
});
it('isolates slow/failing writes, coalesces them and retries persistence without losing in-memory counts',async()=>{
 const f=await fixture();let release!:()=>void;
 const write=vi.spyOn(fs,'writeFile').mockImplementationOnce(()=>new Promise<void>(r=>{release=r;}));
 f.history.record(f.event());expect(write).not.toHaveBeenCalled();
 const flush=f.history.flush();f.history.record(f.event());const same=f.history.flush();expect(write).toHaveBeenCalledTimes(1);
 release();await Promise.all([flush,same]);write.mockRestore();
 expect(f.history.snapshot().storageFailuresSinceStart).toBe(1); // chmod fails on the synthetic unwritten file.
 await f.history.flush();const restored=new TrafficHistory(f.file,f.clock);await restored.initialize();expect(restored.snapshot().rows[0].requests).toBe(2);
});
it('rejects corrupt, oversized and duplicate persisted rows, removes orphan temporary snapshots, and never logs raw failures',async()=>{
 const f=await fixture();f.history.record(f.event());await f.history.flush();const valid=JSON.parse(await fs.readFile(f.file,'utf8'));
 for(const text of ['synthetic secret', 'x'.repeat(HISTORY_MAX_BYTES+1),JSON.stringify({...valid,rows:[...valid.rows,...valid.rows]})]) {
  await fs.writeFile(f.file,text);await fs.writeFile(f.file+'.tmp','synthetic secret');const other=new TrafficHistory(f.file,f.clock);await other.initialize();
  expect(other.snapshot()).toMatchObject({rows:[],storageFailuresSinceStart:1});await expect(fs.stat(f.file+'.tmp')).rejects.toMatchObject({code:'ENOENT'});
 }
});
it('restores without deriving longer history from the truncated legacy ring',async()=>{
 const f=await fixture();await fs.writeFile(path.join(f.dir,'recent.json'),JSON.stringify({rows:[f.event()]}));
 const j=new RequestJournal(path.join(f.dir,'recent.json'),f.clock);await j.initialize();cleanups.push(()=>j.close());
 expect(j.snapshot().rows).toHaveLength(1);expect(j.historySnapshot().rows).toEqual([]);
});
it('drains newer dirty history after a held older write on graceful journal close',async()=>{
 const f=await fixture(),recent=path.join(f.dir,'recent.json');
 const j=new RequestJournal(recent,f.clock);await j.initialize();
 let release!:()=>void,blocked=false;
 const gate=new Promise<void>(resolve=>{release=resolve;}),original=fs.writeFile;
 const write=vi.spyOn(fs,'writeFile').mockImplementation(async(file,data,options)=>{
  if(String(file)===f.file+'.tmp'&&!blocked){blocked=true;await gate;}
  return original(file,data,options);
 });
 j.record(f.event());const older=j.flush();expect(blocked).toBe(true);
 j.record(f.event());const closing=j.close();
 release();await Promise.all([older,closing]);write.mockRestore();
 const restored=new RequestJournal(recent,f.clock);await restored.initialize();cleanups.push(()=>restored.close());
 expect(restored.historySnapshot().rows[0].requests).toBe(2);
});
it('counts exact 503, real switches and refresh outcomes separately with bounded last-error signals',async()=>{
 const f=await fixture();
 for(const status of [503,503,502,429,200])f.history.record(f.event({event:'upstream',accountId:account,status}));
 for(const switchOutcome of ['dispatched','dispatched','accepted'] as const)f.history.record(f.event({event:'account-switch',accountId:account,switchOutcome}));
 for(const authOutcome of ['succeeded','transient-failed','reauth-required','failed'] as const)f.history.record(f.event({event:'auth-refresh',accountId:account,authOutcome,clientHash:null}));
 expect(f.history.summary().providers[0]).toMatchObject({upstream503:2,upstream5xx:3,upstream429:1,accountSwitches:2,accountSwitchSuccesses:1,authRefreshes:4,authRefreshSucceeded:1,authRefreshTransient:1,authRefreshRejected:1,authRefreshFailed:1});
 expect(f.history.summary().recentPressure[0]).toMatchObject({lastUpstream503At:f.now,lastAuthRefreshFailureAt:f.now});
});
it('reads older snapshots with new counters zero and explicit newer coverage, then preserves that coverage',async()=>{
 const f=await fixture();f.history.record(f.event());await f.history.flush();
 const data=JSON.parse(await fs.readFile(f.file,'utf8'));delete data.extendedCountersStartedAt;
 for(const row of data.rows)for(const key of Object.keys(row))if(/^(authRefresh|accountSwitch|upstream503|lastUpstream503|lastAuthRefresh)/.test(key))delete row[key];
 await fs.writeFile(f.file,JSON.stringify(data));const now=f.now+1000;
 const old=new TrafficHistory(f.file,()=>now);await old.initialize();
 expect(old.snapshot()).toMatchObject({startedAt:f.now,extendedCountersStartedAt:now});expect(old.snapshot().rows[0]).toMatchObject({upstream503:0,authRefreshes:0,accountSwitches:0});
 old.record(f.event({at:now,event:'upstream',status:503}));await old.flush();
 const restored=new TrafficHistory(f.file,()=>now+1000);await restored.initialize();expect(restored.snapshot().extendedCountersStartedAt).toBe(now);
 expect(restored.snapshot().rows[0].upstream503).toBe(1);
});
it('fits fourteen days of 128 synthetic accounts with spare rows despite client churn',async()=>{
 const f=await fixture();const start=Math.floor(f.now/HOUR_MS)*HOUR_MS;
 for(let h=0;h<336;h++){
  f.setNow(start+h*HOUR_MS);
  for(let a=0;a<128;a++)for(let c=0;c<2;c++)f.history.record(f.event({at:f.clock(),accountId:`00000000-0000-4000-8000-${a.toString().padStart(12,'0')}`,clientHash:c.toString().repeat(24)}));
 }
 expect(f.history.summary()).toMatchObject({totalRows:336*128,truncated:false});
 expect(f.history.summary().maxRows).toBeGreaterThan(336*128*1.25);
});
it('merges legacy client/project buckets without losing sums or pressure maxima',async()=>{
 const f=await fixture();f.history.record(f.event({event:'upstream',accountId:account,status:429,accountInFlight:2}));await f.history.flush();
 const data=JSON.parse(await fs.readFile(f.file,'utf8'));
 data.rows=[{...data.rows[0],clientHash:'a'.repeat(24)},{...data.rows[0],clientHash:'b'.repeat(24),peakAccountInFlight:5}];
 await fs.writeFile(f.file,JSON.stringify(data));const restored=new TrafficHistory(f.file,f.clock);await restored.initialize();
 expect(restored.snapshot().rows).toHaveLength(1);
 expect(restored.snapshot().rows[0]).toMatchObject({clientHash:null,projectId:null,upstream429:2,peakAccountInFlight:5,lastUpstream429At:f.now});
 await restored.flush();const again=new TrafficHistory(f.file,f.clock);await again.initialize();expect(again.snapshot().rows).toEqual(restored.snapshot().rows);
});

it('retains a Codex SSE overload separately from HTTP 503 after reloading history', async () => {
 const f=await fixture();
 f.history.record(f.event({provider:'codex',event:'upstream',accountId:account,status:200}));
 f.history.record(f.event({provider:'codex',event:'stream-end',accountId:account,status:200,outcome:'error',codexSseOverload:'server_is_overloaded'}));
 f.history.record(f.event({provider:'codex',event:'upstream',accountId:account,status:503}));
 await f.history.flush();
 const restored=new TrafficHistory(f.file,()=>f.now);await restored.initialize();
 const row=restored.snapshot().rows.find(row=>row.provider==='codex'&&row.accountId===account);
 expect(row).toMatchObject({upstreamResponses:2,codexSseOverloads:1,streamErrors:1,streamCanceled:0,upstream503:1,upstream5xx:1});
});

it('keeps bounded hourly model detail after ring eviction, with no replay on restart', async()=>{
 const f=await fixture(), recent=path.join(f.dir,'recent.json');
 const j=new RequestJournal(recent,f.clock);await j.initialize();cleanups.push(()=>j.close());
 const hour=Math.floor(f.now/HOUR_MS)*HOUR_MS;
 const other='22222222-2222-4222-8222-222222222222';
 const end=f.event({event:'stream-end',status:200,outcome:'error',accountId:account,codexSseOverload:'server_is_overloaded'});
 j.record(end);
 j.record({...end,event:'result'});
 j.record({...end,provider:'claude'});
 j.record({...end,model:'gpt-5.3',codexSseOverload:'service_unavailable_error'});
 for(let i=0;i<MAX_ROWS;i++)j.record(f.event());
 f.setNow(f.now+HOUR_MS);
 j.record({...end,at:f.clock(),accountId:other});
 j.record({...end,at:f.clock(),codexSseOverload:'service_unavailable_error'});
 await j.close();
 const restored=new RequestJournal(recent,f.clock);await restored.initialize();cleanups.push(()=>restored.close());
 expect(restored.historySnapshot().rows.filter(r=>r.codexOverloads)).toHaveLength(3);
 expect(restored.historySummary(hour,hour+HOUR_MS).codexOverloads).toHaveLength(2);
 const period=restored.historySummary(hour,hour+2*HOUR_MS);
 expect(period.codexOverloads).toEqual(expect.arrayContaining([
  {accountId:account,model:end.model,server_is_overloaded:1,service_unavailable_error:1},
  {accountId:account,model:'gpt-5.3',server_is_overloaded:0,service_unavailable_error:1},
  {accountId:other,model:end.model,server_is_overloaded:1,service_unavailable_error:0},
 ]));
 expect(period.codexOverloadCoverage).toMatchObject({total:4,omitted:0});
 f.setNow(f.clock()+HISTORY_TTL_MS);
 expect(restored.historySummary(hour,hour+2*HOUR_MS).codexOverloads).toEqual([]);
});

it('preserves legacy totals and discloses missing, unknown and excess model detail',async()=>{
 const f=await fixture();
 const end=f.event({event:'stream-end',accountId:account,codexSseOverload:'server_is_overloaded'});
 f.history.record(end);await f.history.flush();
 const data=JSON.parse(await fs.readFile(f.file,'utf8'));
 delete data.rows[0].codexOverloads; delete data.overloadDetailStartedAt;
 await fs.writeFile(f.file,JSON.stringify(data));
 f.setNow(f.now+100);
 const restored=new TrafficHistory(f.file,f.clock);await restored.initialize();
 for(let i=0;i<11;i++)restored.record({...end,model:'gpt-'+i});
 restored.record({...end,model:null});
 restored.record({...end,model:'gpt-0'});
 await restored.flush();
 const again=new TrafficHistory(f.file,()=>f.clock()+100);await again.initialize();
 const report=again.periodSummary(0,f.clock());
 expect(report.codexOverloadCoverage).toMatchObject({total:14,omitted:5,startedAt:f.clock()});
 expect(report.codexOverloads).toHaveLength(8);
 expect(report.codexOverloads[0]).toMatchObject({model:'gpt-0',server_is_overloaded:2});
 expect(again.summary().providers[0]?.codexSseOverloads).toBe(14);
});

it('bounds all overload details across restarts and frees expired capacity',async()=>{
 const f=await fixture();
 const end=f.event({event:'stream-end',codexSseOverload:'service_unavailable_error'});
 for(let i=0;i<MAX_OVERLOAD_DETAILS;i++)f.history.record({...end,accountId:`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`});
 await f.history.flush();
 expect((await fs.stat(f.file)).size).toBeLessThan(HISTORY_MAX_BYTES);
 const restored=new TrafficHistory(f.file,f.clock);await restored.initialize();
 restored.record({...end,accountId:account});
 const period=restored.periodSummary(0,f.clock());
 expect(restored.snapshot().overloadDetails).toBe(MAX_OVERLOAD_DETAILS);
 expect(period.codexOverloads).toHaveLength(512);
 expect(period.codexOverloadCoverage.omitted).toBe(MAX_OVERLOAD_DETAILS+1-512);
 f.setNow(f.now+HISTORY_TTL_MS);
 restored.record({...end,accountId:account,at:f.clock()});
 expect(restored.snapshot().rows[0]?.codexOverloads).toHaveLength(1);
});

it('ignores malformed or duplicated detail without dropping historical totals',async()=>{
 const f=await fixture();
 f.history.record(f.event({event:'stream-end',accountId:account,codexSseOverload:'service_unavailable_error'}));
 await f.history.flush();
 const data=JSON.parse(await fs.readFile(f.file,'utf8'));
 const detail=data.rows[0].codexOverloads[0];
 for(const invalid of [[detail,detail],[{...detail,model:'private alias'}],[{...detail,service_unavailable_error:2}]]){
  data.rows[0].codexOverloads=invalid;
  await fs.writeFile(f.file,JSON.stringify(data));
  const restored=new TrafficHistory(f.file,f.clock);await restored.initialize();
  expect(restored.periodSummary(0,f.clock())).toMatchObject({
   storageFailuresSinceStart:1,codexOverloads:[],codexOverloadCoverage:{total:1,omitted:1},
  });
 }
});
it('counts reads of a model list apart from requests to a model and keeps their refusals',async()=>{
 const f=await fixture();
 for(const requestKind of ['models','responses'] as const) for(const fields of [{},{event:'attempt',attempt:1,accountId:account,accountInFlight:1},
  {event:'upstream',attempt:1,accountId:account,status:429,accountInFlight:1},{event:'stream-end',attempt:1,accountId:account,status:429,outcome:'error',durationMs:5}])
  f.history.record(f.event({requestKind,...fields} as Partial<Observation>));
 const rows=f.history.snapshot().rows;
 expect(rows.find(r=>r.accountId===null)).toMatchObject({requests:1,catalogRequests:1});
 expect(rows.find(r=>r.accountId===account)).toMatchObject({attempts:1,firstDispatches:1,upstreamResponses:1,streamEnds:1,streamErrors:1,
  catalogAttempts:1,catalogErrors:1,upstream429:2,peakAccountInFlight:1});
});
it('opens a history written before model list reads were counted apart',async()=>{
 const f=await fixture();f.history.record(f.event());await f.history.flush();
 const {catalogSplitStartedAt,...saved}=JSON.parse(await fs.readFile(f.file,'utf8'));expect(catalogSplitStartedAt).toBe(f.now);
 for(const row of saved.rows)for(const key of Object.keys(row))if(key.startsWith('catalog'))delete row[key];
 await fs.writeFile(f.file,JSON.stringify(saved));
 f.setNow(f.now+HOUR_MS);const again=new TrafficHistory(f.file,f.clock);await again.initialize();
 expect(again.snapshot()).toMatchObject({startedAt:f.now,catalogSplitStartedAt:f.now+HOUR_MS,storageFailuresSinceStart:0,rows:[{requests:1,catalogRequests:0}]});
});
