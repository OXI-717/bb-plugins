import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createHub } from './hub.js';
import { accountPoolConfigSchema } from './contracts.js';
import { AccountStore, PoolAffinityStore, QuotaStore, QUOTA_MIGRATIONS } from './store.js';
import { codexBudgetQuota, CODEX_BUDGET_MAX_AGE_MS } from './codex-budget.js';
import { zaiBudgetQuota } from './zai-budget.js';

const epoch=1900000000000;
const cleanups:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();vi.restoreAllMocks();vi.useRealTimers();});
/** `delay` is the time of one check, `codex` adds an account of it and `down` makes its usage address fail. */
async function fixture(options:{latency?:number;pending?:boolean;codex?:boolean;delay?:(provider:string)=>number;down?:()=>boolean}={}) {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'usage-scheduler-'));
 const host=createFakePluginHost({pluginId:'fixture-pool',dataDir:dir});
 cleanups.push(async()=>{await host.harness.lifecycle.dispose();await fs.rm(dir,{recursive:true,force:true});});
 const accounts=new AccountStore(host.bb.storage.kv,path.join(dir,'secrets'));
 const common={kind:'api-key' as const,label:'Synthetic',email:null,accountUuid:null,subscriptionType:null,rateLimitTier:null,enabled:true,priority:100};
 const zai=await accounts.add({...common,provider:'zai'},{kind:'api-key',apiKey:'synthetic'});
 await accounts.add({...common,provider:'kimi'},{kind:'api-key',apiKey:'synthetic'});
 const codex=options.codex?await accounts.add({...common,provider:'codex',kind:'oauth',codexAccountId:'synthetic'},{kind:'api-key',apiKey:'synthetic'}):null;
 vi.spyOn(accounts,'readSecret').mockImplementation(async id=>id===codex?.id?{kind:'oauth',accessToken:'synthetic',refreshToken:'synthetic',expiresAt:epoch+365*86400000}:{kind:'api-key',apiKey:'synthetic'});
 const db=host.bb.storage.database();for(const sql of QUOTA_MIGRATIONS)db.exec(sql);const quotas=new QuotaStore(db);
 const calls:Array<{provider:string;at:number}>=[];
 const fetch:typeof globalThis.fetch=async(input,init)=>{
  const provider=String(input).split('/').at(-1)!;calls.push({provider,at:Date.now()-epoch});
  if(options.pending)await new Promise<void>((_resolve,reject)=>{
   const signal=init!.signal!;const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
  });
  const latency=options.latency??options.delay?.(provider)??0;
  if(latency)await new Promise<void>((resolve,reject)=>{
   const signal=init!.signal!;const abort=()=>{clearTimeout(timer);reject(signal.reason);};
   const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},latency);
   signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
  });
  if(provider==='codex')return options.down?.()?new Response(null,{status:503}):Response.json({rate_limit:{allowed:true,limit_reached:false,
   primary_window:{used_percent:20,limit_window_seconds:604800,reset_at:Math.floor(epoch/1000)+30*86400},secondary_window:null}});
  return Response.json(provider==='zai'?{code:200,success:true,data:{limits:[
   {type:'TOKENS_LIMIT',unit:3,percentage:1,nextResetTime:Date.now()+3600000},
   {type:'TOKENS_LIMIT',unit:6,percentage:14,nextResetTime:Date.now()+604800000},
  ]}}:{});
 };
 const settings=accountPoolConfigSchema.parse({vpnOnlyProviders:[],vpnPolicyVersion:2});
 const hub=createHub({route:'/pool',accounts,quotas,affinity:new PoolAffinityStore(db),getSettings:()=>settings,
  hubTokens:{authenticate:async()=>null,list:async()=>[]},fetch,now:()=>Date.now(),zaiUsagesUrl:'https://quota.invalid/zai',codexUsageUrl:'https://quota.invalid/codex',kimiUsagesUrl:'https://quota.invalid/kimi'});
 vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']});vi.setSystemTime(epoch);
 const controller=new AbortController();const service=hub.start(controller.signal);
 cleanups.push(async()=>{controller.abort();await service;});
 await vi.advanceTimersByTimeAsync(0);
 return {hub,quotas,zai,codex,calls,controller,service};
}

it('refreshes an off-phase manual ZAI seed before expiry without increasing other-provider frequency',async()=>{
 const f=await fixture();expect(f.calls).toEqual([{provider:'zai',at:0},{provider:'kimi',at:0}]);
 await vi.advanceTimersByTimeAsync(30000);await f.hub.refreshUsage(f.zai.id,true);
 await vi.advanceTimersByTimeAsync(240000);
 expect(f.calls.filter(x=>x.provider==='zai').map(x=>x.at)).toEqual([0,30000,180000]);
 expect(f.calls.filter(x=>x.provider==='kimi')).toHaveLength(1);
 expect(zaiBudgetQuota(f.quotas.get(f.zai.id),Date.now())).toMatchObject({budgetReady:true,usage:{observedAt:epoch+180000}});
 await vi.advanceTimersByTimeAsync(30000);
 expect(f.calls.filter(x=>x.provider==='zai').map(x=>x.at)).toEqual([0,30000,180000,300000]);
 expect(f.calls.filter(x=>x.provider==='kimi').map(x=>x.at)).toEqual([0,300000]);
});

it('retains freshness margin with collector latency and last-start scheduling',async()=>{
 const f=await fixture({latency:20000});
 await vi.advanceTimersByTimeAsync(300000);
 expect(f.calls.filter(x=>x.provider==='zai').map(x=>x.at)).toEqual([0,140000,280000]);
 expect(f.calls.filter(x=>x.provider==='kimi').map(x=>x.at)).toEqual([0]);
 expect(zaiBudgetQuota(f.quotas.get(f.zai.id),Date.now()).budgetReady).toBe(true);
 await vi.advanceTimersByTimeAsync(60000);
 expect(f.calls.filter(x=>x.provider==='kimi').map(x=>x.at)).toEqual([0,360000]);
});

it('coalesces a forced check with the running collector and aborts without another pass',async()=>{
 const f=await fixture({pending:true});
 const forced=f.hub.refreshUsage(f.zai.id,true,true);const rejection=expect(forced).rejects.toBeDefined();
 await vi.advanceTimersByTimeAsync(60000);expect(f.calls).toHaveLength(2);
 f.controller.abort();await f.service;await rejection;
 await vi.advanceTimersByTimeAsync(600000);expect(f.calls).toHaveLength(2);
 expect(f.quotas.get(f.zai.id).zaiUsageEvidence).toBeUndefined();
});

it('retains ZAI busy refusal and stops future scheduler passes',async()=>{
 const f=await fixture();const flights=(f.hub as unknown as {inFlightByAccount:Map<string,number>}).inFlightByAccount;
 flights.set(f.zai.id,1);await expect(f.hub.refreshUsage(f.zai.id,true,true)).rejects.toThrow('Аккаунт занят запросом');
 await vi.advanceTimersByTimeAsync(180000);expect(f.calls.filter(x=>x.provider==='zai')).toHaveLength(1);
 flights.clear();f.controller.abort();await f.service;const count=f.calls.length;
 await vi.advanceTimersByTimeAsync(600000);expect(f.calls).toHaveLength(count);
});

/** Goes on second by second and gives the ages in seconds at which the account was not ready. */
async function unready(f:Awaited<ReturnType<typeof fixture>>,seconds:number) {
 const found:number[]=[];
 for(let n=0;n<seconds;n++) {
  await vi.advanceTimersByTimeAsync(1000);
  const quota=f.quotas.get(f.codex!.id);
  if(!codexBudgetQuota(quota,Date.now()).budgetReady)found.push((Date.now()-(quota.codexUsageEvidence?.observedAt??epoch))/1000);
 }
 return found;
}
const codexCalls=(f:Awaited<ReturnType<typeof fixture>>)=>f.calls.filter(x=>x.provider==='codex').map(x=>x.at);

it.each([
 ['short checks',()=>1000],
 // The slowest account holds the next pass up, and the check of Codex itself is slow only now and then.
 ['checks as long as a new token and a request may take',(()=>{let seed=7;return (provider:string)=>{
  seed=seed*48271%2147483647;const part=seed/2147483647;return provider==='codex'?(part<0.5?200:29000):Math.floor(part*30000);};})()],
])('never lets the proof of a ready Codex account expire between two checks: %s',async(_name,delay)=>{
 const f=await fixture({codex:true,delay});
 await vi.advanceTimersByTimeAsync(60000);
 expect(await unready(f,3*3600)).toEqual([]);
 // Kimi keeps its proof for ten minutes and is asked no more often than before.
 const kimi=f.calls.filter(x=>x.provider==='kimi').map(x=>x.at);
 expect(Math.min(...kimi.slice(1).map((at,n)=>at-kimi[n]!))).toBeGreaterThanOrEqual(300000);
},60000);

it('checks Codex every three minutes',async()=>{
 const f=await fixture({codex:true});await vi.advanceTimersByTimeAsync(720000);
 expect(codexCalls(f)).toEqual([0,180000,360000,540000,720000]);
 expect(f.calls.filter(x=>x.provider==='kimi').map(x=>x.at)).toEqual([0,300000,600000]);
});

it('refuses a Codex proof after five minutes when the checks really fail',async()=>{
 let down=false;const f=await fixture({codex:true,down:()=>down});
 await vi.advanceTimersByTimeAsync(1000);down=true;
 const ages=await unready(f,600);
 expect(codexCalls(f).length).toBeGreaterThan(2);
 expect(ages[0]).toBe(CODEX_BUDGET_MAX_AGE_MS/1000+1);
 expect(ages).toHaveLength(301);
});
