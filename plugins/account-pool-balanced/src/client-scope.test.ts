import type { UpstreamHosts } from './upstream-hosts.js';
import { CatalogTrace, type CatalogTimeline } from './catalog-diagnostics.js';
import { brotliCompressSync, gunzipSync, gzipSync } from 'node:zlib';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { clientAccountScopeSchema, clientRouteAllowed, type ClientAccountScope } from './client-scope.js';
import { AccountAdmission, AdmissionUnavailable } from './account-admission.js';
import { CodexModels } from './codex-models.js';
import { KEPT_ENCODING_HEADER } from './upstream-transport.js';
import { codexQuotaFromUsage } from './codex-adapter.js';
import { CODEX_BUDGET_MAX_AGE_MS } from './codex-budget.js';
import { createHub } from './hub.js';
import { RequestJournal } from './request-journal.js';
import { createAccountPoolPlugin } from './server.js';
import { accountPoolConfigSchema, type PoolProvider } from './contracts.js';
import { AccountStore, HubTokenStore, PoolAffinityStore, QuotaStore, QUOTA_MIGRATIONS } from './store.js';
import { combinedTokens } from './external-clients.js';
import { AccountEgress, EgressUnavailable, type AccountRoute } from './account-egress.js';
import { ProxySecrets } from './proxy-secrets.js';
import { GuardRequiredError } from './network-errors.js';
import { createGuardNetworkCheck,type GuardLink } from './guard-network.js';
import {codexRelay} from './codex-relay.js';
import { CURSOR_EXCHANGE_PATH, CURSOR_MOUNT_PREFIX } from './cursor-adapter.js';

const cleanups: Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();vi.restoreAllMocks();});
const syntheticId='11111111-1111-4111-8111-111111111111';
const scope=(ids=[syntheticId]):ClientAccountScope=>({schema:'bb-account-pool/client-account-scope/1',accountIds:ids,egress:{id:'fixture-vpn',version:1}});
const profile={id:'fixture-vpn',version:1,label:'Fixture',node:'fixture-node',hostIds:['fixture-host'],transport:'ssh-connect' as const,
  endpoint:'http://127.0.0.1:19081',dns:'remote' as const,ipv4:true as const,ipv6:false as const,failure:'closed' as const,
  expectedExit:['192.0.2.1'],assurance:'proxy-enforced' as const};
async function directory(){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'client-scope-'));
  // The last use of a key may still be on its way to the disk.
  cleanups.push(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:5}));return dir;}

it('strictly validates authority, normalizes sets and accepts empty deny',()=>{
  expect(clientAccountScopeSchema.parse(scope([])).accountIds).toEqual([]);
  expect(clientAccountScopeSchema.parse(scope([syntheticId,syntheticId])).accountIds).toEqual([syntheticId]);
  for(const input of [{...scope(),extra:true},{...scope(),accountIds:['bad']},{...scope(),egress:{id:'fixture-vpn',version:0}}, {...scope(),egress:{...scope().egress,direct:true}}, {...scope(),accountIds:Array(33).fill(syntheticId)}])expect(clientAccountScopeSchema.safeParse(input).success).toBe(false);
  expect(clientRouteAllowed({assigned:false,profile:null,fetch:()=>undefined},scope())).toBe(false);
  expect(clientRouteAllowed({assigned:true,profile,fetch:()=>undefined},scope())).toBe(false);
});

it('persists immutable authority through restart/rotation/grace, isolates returned copies and revokes synchronously',async()=>{
  const dir=await directory();const tokens=new HubTokenStore(dir);
  await expect(tokens.forIssuedClient('machine','project',undefined,scope())).rejects.toThrow('external');
  await expect(tokens.forIssuedClient('external_fixture',null,undefined,scope())).rejects.toThrow('project');
  const token=await tokens.forIssuedClient('external_fixture','project',undefined,scope());
  const context=await tokens.authenticateContext(token);context!.accountScope!.accountIds.length=0;
  expect(tokens.validatesAccountScope(token,scope())).toBe(true);
  for(const other of [undefined,scope([]),{...scope(),egress:{id:'other',version:1}}])await expect(tokens.forIssuedClient('external_fixture','project',undefined,other)).rejects.toThrow('binding differs');
  await tokens.rotate('external_fixture');
  const rotated=await tokens.forIssuedClient('external_fixture','project',undefined,scope());
  expect(tokens.validatesAccountScope(token,scope())).toBe(true);
  const restored=new HubTokenStore(dir);expect((await restored.authenticateContext(token))!.accountScope).toEqual(scope());
  const both=combinedTokens(new HubTokenStore(await directory()),tokens);
  expect(both.validatesAccountScope(token,scope())).toBe(true);
  await tokens.remove('external_fixture');expect(both.validatesAccountScope(token,scope())).toBe(false);
  expect(await tokens.authenticateContext(rotated)).toBeNull();
});

it.each([null,false,{}, {accountIds:['invalid']}, {...scope(),accountIds:['invalid']}, {...scope(),extra:true}])('rejects malformed persisted scope %j instead of restoring unscoped authority',async invalid=>{
  const dir=await directory();const tokens=new HubTokenStore(dir);await tokens.forIssuedClient('external_fixture','project',undefined,scope());
  const file=path.join(dir,(await fs.readdir(dir)).find(n=>n.endsWith('.json'))!);
  const record=JSON.parse(await fs.readFile(file,'utf8'));record.accountScope=invalid;await fs.writeFile(file,JSON.stringify(record));
  await expect(new HubTokenStore(dir).initialize()).rejects.toThrow();
});

async function fixture(provider:PoolProvider='claude',ids?:string[],proxyScope=false) {
  const dir=await directory();const host=createFakePluginHost({pluginId:'fixture-pool',dataDir:dir});cleanups.push(()=>host.harness.lifecycle.dispose());
  const accounts=new AccountStore(host.bb.storage.kv,path.join(dir,'accounts'));
  const common={provider,kind:'api-key' as const,label:'Fixture',email:null,accountUuid:null,subscriptionType:null,rateLimitTier:null,enabled:true};
  const add=(key:string,priority:number)=>accounts.add({...common,kind:provider==='codex'?'oauth':'api-key',priority,...(provider==='codex'?{codexAccountId:key}:{})},provider==='codex'
    ?{kind:'oauth',accessToken:key,refreshToken:'fixture-refresh',expiresAt:1900000000000+86400000}
    :{kind:'api-key',apiKey:key});
  const personal=await add('fixture-personal',100);
  const allowed=await add('fixture-permitted',200);
  const db=host.bb.storage.database();for(const sql of QUOTA_MIGRATIONS)db.exec(sql);
  const affinity=new PoolAffinityStore(db),quotas=new QuotaStore(db),tokens=new HubTokenStore(path.join(dir,'tokens'));
  const authority:ClientAccountScope={...scope(ids??[allowed.id]),...(proxyScope?{schema:'bb-account-pool/client-proxy-scope/1' as const}:{})};const token=await tokens.forIssuedClient('external_fixture','project',undefined,authority);
  const legacy=await tokens.forIssuedClient('external_fixture_legacy','project');
  const egressErrors = vi.fn();
  const egressUnavailable = vi.fn();
  const diagnostics = vi.fn();
  const timings = vi.fn<(read: CatalogTimeline) => void>();
  const enrolled = vi.fn(async (_id: string) => true);
  let status=200;
  const seen:string[]=[];
  const refreshes:object[]=[];
  const direct=vi.fn<typeof fetch>(async(url,init)=>{
    if(String(url).endsWith('/oauth/token')){
      refreshes.push(JSON.parse(String(init?.body)));
      return Response.json({error:'invalid_grant'},{status:401});
    }
    if(String(url).includes('exchange_user_api_key'))return Response.json({accessToken:'fixture-minted'});
    const headers=new Headers(init?.headers);
    seen.push(headers.get('x-api-key')??headers.get('authorization')!);
    if (provider === 'codex' && init?.method === 'GET' && status === 200) return catalog();
    return Response.json({id:'fixture-response'},{status});
  });
  let route:AccountRoute={assigned:true,assertCurrent:()=>{},profile:proxyScope?httpProfile:profile,fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>direct(...args)):direct(...args)};
  const fallback=vi.fn<typeof fetch>(async()=>{throw Error('Unexpected personal transport');});
  let guardAction:(link?:(value:GuardLink)=>void)=>Promise<void>=async()=>{};
  let pinnedAccount: string | null = null;
  let manual: string | null = null;
  const routes = new Map<string, AccountRoute>();
  const acquire = vi.fn(async (id:string, _session?:string|null) => routes.get(id) ?? route);
  const settings=accountPoolConfigSchema.parse({vpnOnlyProviders:[],vpnPolicyVersion:2,vpnGuardEnabled:true});
  let now=1900000000000;
  const journal=new RequestJournal(path.join(dir,'recent.json'),()=>now);
  await journal.initialize();
  cleanups.push(()=>journal.close());
  const quotaRouteMatches = vi.fn(() => true);
  const hub=createHub({route:'/pool',journal,accounts,quotas,affinity,hubTokens:tokens,getSettings:()=>settings,onCatalog:diagnostics,onCatalogTiming:timings,
    isMachineToken:key=>tokens.validatesCredential(key),isHostEnrolled:enrolled,
    quotaRouteMatches,
    accountRoute:acquire,allowsReserve:()=>manual===null,manualRouteAccount:async()=>manual,pinnedRouteAccount:()=>pinnedAccount,onUpstreamError:egressErrors,onEgressUnavailable:egressUnavailable,guardCheck:async(_provider,_waiter,link)=>{await guardAction(link);return 'direct';},fetch:fallback,fetchIpv4:fallback,now:()=>now});
  vi.spyOn(hub,'refreshUsage').mockResolvedValue();
  const controller=new AbortController();const done=hub.start(controller.signal);cleanups.push(async()=>{controller.abort();await done;});await new Promise(r=>setImmediate(r));
  const request=async(key=token,parent?:string,method='POST',signal?:AbortSignal)=>{
    const r=await hub.handle(new Request('http://localhost/pool/v1/'+(method==='GET'?'models':'messages'),{method,signal,headers:{authorization:`Bearer ${key}`,'content-type':'application/json','x-account-id':personal.id,'x-bb-project-id':'other',...(provider==='cursor'?{'x-cursor-rpc-path':'aiserver.v1.AiService/AvailableModels'}:{})},...(method==='GET'?{}:{body:JSON.stringify({accountId:personal.id,accountScope:scope([personal.id]),metadata:{user_id:JSON.stringify({session_id:parent?'child':'same',...(parent?{parent_session_id:parent}:{})})}})})}),provider);
    const text=await r.text();return {status:r.status,text};};
  return {hub,quotaRouteMatches,diagnostics,timings,enrolled,routes,acquire,manual:(id:string|null)=>manual=id,journal,egressErrors,egressUnavailable,request,settings,advance:(ms:number)=>{now+=ms;hub.admissionLimitsChanged();},allowed,personal,accounts,affinity,tokens,token,legacy,seen,refreshes,quotas,fallback,authority,transport:direct,
    stop:()=>controller.abort(),status:(s:number)=>status=s,route:(r:AccountRoute)=>route=r,pin:(accountId: string)=>pinnedAccount=accountId,onGuard:(fn:typeof guardAction)=>guardAction=fn};
}

it('cannot widen an exhausted scoped pin even when another account uses the same exit',async()=>{
  const f=await fixture();
  f.pin(f.allowed.id);
  f.quotas.put({...f.quotas.get(f.allowed.id),fiveHourUtilization:1,fiveHourResetAt:2000000000000});
  const denied = await f.request();
  expect(denied.status).toBe(403);
  expect(denied.text).toContain('Provider quota exhausted');
  expect(denied.text).not.toMatch(/pinnedFailover|Other permitted accounts/);
  expect(f.seen).toEqual([]);
  expect(f.fallback).not.toHaveBeenCalled();
});

it('mentions only the availability of scoped alternatives without BB controls', async () => {
  const f = await fixture();
  const key = await f.tokens.forIssuedClient('external_pair', 'project', undefined, scope([f.allowed.id, f.personal.id]));
  f.pin(f.allowed.id);
  f.quotaRouteMatches.mockReturnValue(false);
  f.quotas.put({...f.quotas.get(f.allowed.id), fiveHourUtilization: 1, fiveHourResetAt: 2000000000000});
  const denied = await f.request(key);
  expect(denied.status).toBe(403);
  expect(denied.text).toContain('Other permitted accounts are available');
  expect(denied.text).not.toMatch(/«Пул»|thread header|fixture/i);
  expect(denied.text).not.toContain(f.personal.id);
  expect(f.seen).toEqual([]);
  expect(f.fallback).not.toHaveBeenCalled();
});

it('ignores client claims and personal active/parent affinity; leaves legacy active persistence untouched',async()=>{
  const f=await fixture();
  expect((await f.request(f.legacy)).status).toBe(200);
  expect((await f.request()).status).toBe(200);
  expect((await f.request(f.token,'same')).status).toBe(200);
  expect((await f.request(f.legacy)).status).toBe(200);
  expect(f.seen).toEqual(['fixture-personal','fixture-permitted','fixture-permitted','fixture-personal']);
  expect(f.affinity.loadProjectActiveAccounts().get('claude:project')?.accountId).toBe(f.personal.id);
  expect(f.fallback).not.toHaveBeenCalled();
});
it.each([{ids:[]},{ids:['22222222-2222-4222-8222-222222222222']}])('denies empty or nonexistent accounts without fallback (%j)',async ({ids})=>{
  const f=await fixture('claude',ids);expect((await f.request()).status).not.toBe(200);expect(f.seen).toEqual([]);expect(f.fallback).not.toHaveBeenCalled();
});
it.each([false,true])('lending an account to all projects never adds it to a client account scope (proxy=%s)',async proxyScope=>{
  const f=await fixture('claude',undefined,proxyScope);
  await f.accounts.setProjects(f.personal.id,{onlySelected:true,rules:[{projectId:'elsewhere',role:'inherit'}]});
  await f.accounts.setDrainOnce(f.personal.id,true,true);
  expect((await f.request()).status).toBe(200);
  // A project client without a scope is admitted by the flag, above the accounts of its own project.
  expect((await f.request(f.legacy)).status).toBe(200);
  await f.accounts.setEnabled(f.allowed.id,false);
  // The lent account stays invisible to the scoped client, which finds nothing exactly as without the flag.
  const refused=await f.request();
  expect(refused.status).toBe(503);
  expect(refused.text).toContain('POOL_NO_ACCOUNTS');
  expect(f.seen).toEqual(['fixture-permitted','fixture-personal']);
  expect(f.fallback).not.toHaveBeenCalled();
});
it.each(['disabled','project','quota','purpose'] as const)('retains the %s gate on permitted accounts',async gate=>{
  const f=await fixture();
  if(gate==='disabled')await f.accounts.setEnabled(f.allowed.id,false);
  if(gate==='project')await f.accounts.setProjects(f.allowed.id,{onlySelected:true,rules:[{projectId:'other',role:'inherit'}]});
  if(gate==='quota')f.quotas.put({...f.quotas.get(f.allowed.id),error:'fixture unavailable'});
  let key=f.token;
  if(gate==='purpose')key=await f.tokens.forIssuedClient('external_auto','project','autopilot',f.authority);
  expect((await f.request(key)).status).not.toBe(200);expect(f.seen).toEqual([]);
});
it.each([401,429,503])('never fails over outside scope on upstream %s',async status=>{
  const f=await fixture();f.status(status);expect((await f.request()).status).toBe(status);
  expect(f.seen).toHaveLength(1);expect(f.seen.every(key=>key==='fixture-permitted')).toBe(true);expect(f.fallback).not.toHaveBeenCalled();
});
it.each(['unassigned','missing-transport'] as const)('denies %s route before credentials or inference',async mode=>{
  const f=await fixture();const read=vi.spyOn(f.accounts,'readSecret');
  f.route(mode==='unassigned'?{assigned:false,profile:null,fetch:()=>undefined}:{assigned:true,profile,fetch:()=>undefined});
  expect((await f.request()).status).toBe(503);expect(read).not.toHaveBeenCalled();expect(f.seen).toEqual([]);
});
it.each([
  {name:'wrong-id',patch:{id:'other-exit'}},
  {name:'wrong-version',patch:{version:2}},
  {name:'wrong-assurance',patch:{assurance:'observe'}},
  {name:'wrong-failure',patch:{failure:'open'}},
  {name:'wrong-transport',patch:{transport:'direct'}},
])('denies $name independently with an available transport before reading credentials',async ({patch})=>{
  const f=await fixture();const read=vi.spyOn(f.accounts,'readSecret');
  // Invalid metadata is deliberate: isolate each guard while every other gate passes.
  const route={assigned:true,profile:{...profile,...patch},fetch:()=>f.transport} as unknown as AccountRoute;
  expect(route.fetch(true)).toBe(f.transport);
  f.route(route);
  expect((await f.request()).status).toBe(503);
  expect(read).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();expect(f.fallback).not.toHaveBeenCalled();expect(f.seen).toEqual([]);
});
it('rechecks revocation after network guard before dispatch',async()=>{
  const f=await fixture();f.onGuard(async()=>{await f.tokens.remove('external_fixture');});
  expect((await f.request()).status).toBe(403);expect(f.seen).toEqual([]);
});
it.each(['claude','codex'] as const)('runs %s model enumeration through the same scoped dispatch',async provider=>{
  const f=await fixture(provider);expect((await f.request(f.token,undefined,'GET')).status).toBe(200);
  expect(f.seen).toEqual([provider==='codex'?'Bearer fixture-permitted':'fixture-permitted']);
});
it.each([200,401,429,503])('Codex dispatch %s refreshes only on 401 and keeps the sole permitted account',async status=>{
  const f=await fixture('codex');f.status(status);expect((await f.request()).status).toBe(status);
  expect(f.seen).toEqual(['Bearer fixture-permitted']);
  expect(f.refreshes).toEqual(status===401?[expect.objectContaining({grant_type:'refresh_token',refresh_token:'fixture-refresh'})]:[]);
  expect(f.fallback).not.toHaveBeenCalled();
});
it.each(['codex','zai','cursor'] as const)('service %s evidence excludes personal accounts and makes no readiness assertion',async provider=>{
  const f=await fixture(provider);const request=new Request('http://localhost/budget',{headers:{authorization:`Bearer ${f.token}`}});
  const response=provider==='codex'?await f.hub.codexBudget(request,true,async()=>false):provider==='zai'?await f.hub.zaiBudget(request,true,async()=>false):await f.hub.providerBudget(request,provider,true,async()=>false);
  expect(response.status).toBe(200);const body=await response.json();expect(JSON.stringify(body)).not.toContain(f.personal.id);expect(body.accounts.map((a:{accountId:string})=>a.accountId)).toEqual([f.allowed.id]);expect(body.route.ready).toBe(false);expect(f.seen).toEqual([]);
});

it('CLI issues scoped private credentials, rejects invalid scope, exchange retains authority and native rejects it',async()=>{
  const dir=await directory();const transport=vi.fn<typeof fetch>(async()=>{throw Error('No upstream');});
  const host=createFakePluginHost({pluginId:'account-pool-balanced',dataDir:dir,sdk:{hosts:{list:async()=>[]},system:{providerStates:async()=>({providers:[]})}}});cleanups.push(()=>host.harness.lifecycle.dispose());
  await createAccountPoolPlugin({fetch:transport,fetchIpv4:transport})(host.bb);
  const out=path.join(dir,'client.token');
  const issue=(name:string,fields:string[],file=out)=>host.harness.behavior.runCli(['client','add',name,'--output',file,...fields]);
  expect((await issue('bad',['--project','project','--account-scope-json','{"accountIds":[]}'])).exitCode).not.toBe(0);
  expect((await issue('unbound',['--account-scope-json',JSON.stringify(scope())])).exitCode).not.toBe(0);
  const issued=await issue('fixture',['--project','project','--account-scope-json',JSON.stringify(scope())],path.join(dir,'good.token'));expect(issued.exitCode).toBe(0);
  const token=(await fs.readFile(path.join(dir,'good.token'),'utf8')).trim();expect(issued.stdout).not.toContain(token);expect((await fs.stat(path.join(dir,'good.token'))).mode&0o777).toBe(0o600);
  const headers={authorization:`Bearer ${token}`,'content-type':'application/json'};
  const exchanged=await host.harness.behavior.fetchHttp('POST',`/${CURSOR_MOUNT_PREFIX}${CURSOR_EXCHANGE_PATH}`,{headers,body:'{}'});
  expect(await exchanged.json()).toEqual({accessToken:token,refreshToken:token});
  const native=await host.harness.behavior.fetchHttp('POST','/native/agy',{headers,body:'{}'});expect(native.status).toBe(401);expect(transport).not.toHaveBeenCalled();
});

it('fences revocation during metadata lock acquisition, with no await between check and send',async()=>{
  const f=await fixture();const snapshot=f.accounts.withSnapshot.bind(f.accounts);
  vi.spyOn(f.accounts,'withSnapshot').mockImplementationOnce(async action=>{
    await f.tokens.remove('external_fixture');return snapshot(action);
  });
  expect((await f.request()).status).toBe(403);expect(f.seen).toEqual([]);
});
it('rechecks account eligibility during metadata lock acquisition before dispatch',async()=>{
  const f=await fixture();const snapshot=f.accounts.withSnapshot.bind(f.accounts);
  vi.spyOn(f.accounts,'withSnapshot').mockImplementationOnce(async action=>{
    await f.accounts.setEnabled(f.allowed.id,false);return snapshot(action);
  });
  expect((await f.request()).status).toBe(403);
  expect((await f.accounts.get(f.allowed.id))!.enabled).toBe(false);
  expect(f.transport).not.toHaveBeenCalled();expect(f.fallback).not.toHaveBeenCalled();expect(f.seen).toEqual([]);
});
it('routes Cursor control/model enumeration with the same account authority and scoped refresh transport',async()=>{
  const f=await fixture('cursor');expect((await f.request()).status).toBe(200);
  expect(f.seen).toEqual(['Bearer fixture-minted']);expect(f.fallback).not.toHaveBeenCalled();
});

it('refuses to join credential refresh started through a different egress',async()=>{
  const f=await fixture('cursor');await f.accounts.setEnabled(f.personal.id,false);let enter!:()=>void,unblock!:()=>void;
  const reached=new Promise<void>(r=>enter=r),gate=new Promise<void>(r=>unblock=r);
  f.transport.mockImplementationOnce(async()=>{enter();await gate;return Response.json({accessToken:'fixture-minted'});});
  f.route({assigned:true,profile:{...profile,id:'other-exit'},fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args)});
  const pending=f.request(f.legacy);await reached;
  f.route({assigned:true,profile,fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args)});
  try {expect((await f.request()).status).toBe(503);expect(f.seen).toEqual([]);}
  finally {unblock();await pending;}
});

const httpProfile={id:profile.id,version:1,label:'Fixture HTTP',hostIds:['fixture-host'],transport:'http-connect' as const,
  endpoint:'http://proxy.example:18444/',secretRef:syntheticId,failure:'closed' as const};
it('denies ordinary HTTP before provider secret access and preserves legacy behavior',async()=>{
  const f=await fixture();f.route({assigned:true,profile:httpProfile,fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args)});
  const read=vi.spyOn(f.accounts,'readSecret');
  expect((await f.request()).status).toBe(503);expect(read).not.toHaveBeenCalled();
  expect(f.transport).not.toHaveBeenCalled();expect(f.fallback).not.toHaveBeenCalled();
  expect(clientRouteAllowed({assigned:true,profile:httpProfile,fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args)})).toBe(true);
});
it('refuses lost HTTP acceptance at the metadata fence without replay',async()=>{
  const f=await fixture();let accepted=true;
  f.route({assigned:true,profile:httpProfile,fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args),scopeAccepted:(id)=>id===f.allowed.id&&accepted});
  const snapshot=f.accounts.withSnapshot.bind(f.accounts);
  vi.spyOn(f.accounts,'withSnapshot').mockImplementationOnce(async action=>{accepted=false;return snapshot(action);});
  expect((await f.request()).status).toBe(503);
  expect(f.transport).not.toHaveBeenCalled();expect(f.fallback).not.toHaveBeenCalled();
});
it('rechecks after recordUsed before reading the provider secret',async()=>{
  const f=await fixture();let accepted=true;
  f.route({assigned:true,profile:httpProfile,fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args),scopeAccepted:id=>id===f.allowed.id&&accepted});
  const record=f.accounts.recordUsed.bind(f.accounts),read=vi.spyOn(f.accounts,'readSecret');
  vi.spyOn(f.accounts,'recordUsed').mockImplementationOnce(async(...args)=>{const result=await record(...args);accepted=false;return result;});
  expect((await f.request()).status).toBe(503);expect(read).not.toHaveBeenCalled();
  expect(f.transport).not.toHaveBeenCalled();expect(f.fallback).not.toHaveBeenCalled();
});
it('permits only an accepted HTTP account and rechecks at transport start after the snapshot',async()=>{
  const f=await fixture();let accepted=true;
  f.route({assigned:true,profile:httpProfile,scopeAccepted:id=>id===f.allowed.id&&accepted,
    fetch:(_ipv4,beforeSend)=>async(...args)=>{accepted=false;return beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args);}});
  expect((await f.request()).status).toBe(503);
  expect(f.transport).not.toHaveBeenCalled();expect(f.fallback).not.toHaveBeenCalled();
});
it('uses the existing assigned HTTP transport when its synthetic source remains accepted',async()=>{
  const f=await fixture();
  f.route({assigned:true,profile:httpProfile,fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args),scopeAccepted:id=>id===f.allowed.id});
  expect((await f.request()).status).toBe(200);expect(f.seen).toEqual(['fixture-permitted']);
  expect(f.fallback).not.toHaveBeenCalled();
});
it('refuses lost acceptance at credential-refresh transport start without replay',async()=>{
  const f=await fixture('cursor');let accepted=true;
  f.route({assigned:true,profile:httpProfile,scopeAccepted:id=>id===f.allowed.id&&accepted,
    fetch:(_ipv4,beforeSend)=>async(...args)=>{accepted=false;return beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args);}});
  expect((await f.request()).status).toBe(503);
  expect(f.transport).not.toHaveBeenCalled();expect(f.fallback).not.toHaveBeenCalled();
});

// Suspend actual request flow, mutate authority, then resume each await boundary.
for(const boundary of ['root-readback','host-read'] as const){
  for(const provider of ['claude','cursor'] as const){
    it.each(['credential','disabled','project','quota','scope'] as const)(`fences %s during ${boundary} before ${provider} transport`,async mutation=>{
      const f=await fixture(provider);let armed=false,accepted=true,enter!:()=>void,resume!:()=>void;
      const reached=new Promise<void>(r=>enter=r),gate=new Promise<void>(r=>resume=r);
      const read=f.accounts.readSecret.bind(f.accounts);
      vi.spyOn(f.accounts,'readSecret').mockImplementation(async(...args)=>{const value=await read(...args);armed=true;return value;});
      const pause=async()=>{if(armed){armed=false;enter();await gate;}};
      f.route({assigned:true,profile:httpProfile,scopeAccepted:id=>id===f.allowed.id&&accepted,
        prepareScope:async()=>{if(boundary==='root-readback')await pause();},
        fetch:(_ipv4,beforeSend)=>async(...args)=>{
          if(boundary==='host-read')await pause();
          const started=beforeSend?.(()=>f.transport(...args));
          return started??f.transport(...args);
        }});
      const pending=f.request();
      try {
        await reached;
        if(mutation==='credential')await f.tokens.remove('external_fixture');
        if(mutation==='disabled')await f.accounts.setEnabled(f.allowed.id,false);
        if(mutation==='project')await f.accounts.setProjects(f.allowed.id,{onlySelected:true,rules:[{projectId:'other',role:'inherit'}]});
        if(mutation==='quota')f.quotas.put({...f.quotas.get(f.allowed.id),error:'fixture unavailable'});
        if(mutation==='scope')accepted=false;
      }finally{resume();}
      expect((await pending).status).toBe(mutation==='scope'?503:403);
      expect(f.transport).not.toHaveBeenCalled();expect(f.fallback).not.toHaveBeenCalled();
    });
  }
}

for(const boundary of ['root-readback','host-read'] as const){
  it.each(['release','deadline'] as const)(`respects a new model hold during ${boundary}: %s`,async outcome=>{
    const f=await fixture('codex');let armed=false,enter!:()=>void;
    const reached=new Promise<void>(r=>enter=r);
    const read=f.accounts.readSecret.bind(f.accounts);
    vi.spyOn(f.accounts,'readSecret').mockImplementation(async(...args)=>{const value=await read(...args);armed=true;return value;});
    const hold=async()=>{if(armed){armed=false;await Promise.resolve();f.quotas.put({...f.quotas.get(f.allowed.id),heldUntil:1900000000000+60000});enter();}};
    f.route({assigned:true,profile:httpProfile,scopeAccepted:id=>id===f.allowed.id,
      prepareScope:async()=>{if(boundary==='root-readback')await hold();},
      fetch:(_ipv4,beforeSend)=>async(...args)=>{if(boundary==='host-read')await hold();return beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args);}});
    const pending=f.request();await reached;await new Promise(r=>setImmediate(r));
    expect(f.transport).not.toHaveBeenCalled();
    // Metadata changes must remain possible while cooldown waits.
    await f.accounts.setEnabled(f.allowed.id,true);
    if(outcome==='release')f.advance(60001);else f.advance(15*60000+1);
    expect((await pending).status).toBe(outcome==='release'?200:503);
    expect(f.transport).toHaveBeenCalledTimes(outcome==='release'?1:0);
    expect(f.fallback).not.toHaveBeenCalled();
  });
}

it('cancels scoped cooldown before any transport start',async()=>{
  const f=await fixture('codex'),controller=new AbortController();let enter!:()=>void;
  const reached=new Promise<void>(r=>enter=r);
  f.route({assigned:true,profile:httpProfile,scopeAccepted:id=>id===f.allowed.id,
    fetch:(_ipv4,beforeSend)=>async(...args)=>{
      await Promise.resolve();f.quotas.put({...f.quotas.get(f.allowed.id),heldUntil:1900000060000});enter();
      return beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args);
    }});
  const pending=f.request(f.token,undefined,'POST',controller.signal);await reached;await new Promise(r=>setImmediate(r));
  expect(f.transport).not.toHaveBeenCalled();controller.abort();
  expect((await pending).status).toBe(499);expect(f.transport).not.toHaveBeenCalled();
});
it('records Claude spacing at actual dispatch after delayed host validation',async()=>{
  const f=await fixture();f.settings.claudeRequestStartIntervalMs=1000;
  f.route({assigned:true,profile:httpProfile,scopeAccepted:id=>id===f.allowed.id,
    fetch:(_ipv4,beforeSend)=>async(...args)=>{await Promise.resolve();f.advance(2000);return beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args);}});
  expect((await f.request()).status).toBe(200);
  const second=f.request();await new Promise(r=>setImmediate(r));
  expect(f.transport).toHaveBeenCalledTimes(1);
  f.advance(1001);expect((await second).status).toBe(200);
  expect(f.transport).toHaveBeenCalledTimes(2);
});


it('keeps VPN scope required and makes proxy scope an explicit strict authority',()=>{
  const proxy={...scope(),schema:'bb-account-pool/client-proxy-scope/1'};
  expect(clientAccountScopeSchema.parse(proxy)).toEqual(proxy);
  const {egress,...missingRoute}=scope();
  for(const invalid of [missingRoute,{...missingRoute,schema:proxy.schema},{...proxy,extra:true},
    {...proxy,accountIds:['bad']},{...proxy,accountIds:Array(33).fill(syntheticId)},
    {...proxy,egress:{...egress,version:0}},{...proxy,egress:{...egress,optional:true}}])
    expect(clientAccountScopeSchema.safeParse(invalid).success).toBe(false);
});
it('proxy scope preserves exact authority on restart/rotation and requires replacement to change it',async()=>{
  const dir=await directory(),tokens=new HubTokenStore(dir);
  const authority:ClientAccountScope={...scope(),schema:'bb-account-pool/client-proxy-scope/1'};
  const token=await tokens.forIssuedClient('external_proxy','project',undefined,authority);
  for(const other of [undefined,scope(),{...authority,accountIds:[]},{...authority,egress:{id:'other',version:1}}])
    await expect(tokens.forIssuedClient('external_proxy','project',undefined,other)).rejects.toThrow('binding differs');
  await tokens.rotate('external_proxy');
  const fresh=await tokens.forIssuedClient('external_proxy','project',undefined,authority);
  const restored=new HubTokenStore(dir);
  expect((await restored.authenticateContext(token))?.accountScope).toEqual(authority);
  expect((await restored.authenticateContext(fresh))?.accountScope).toEqual(authority);
  await restored.remove('external_proxy');
  expect(await restored.authenticateContext(token)).toBeNull();
  expect(await restored.authenticateContext(fresh)).toBeNull();
});
it.each([200,401,429,503])('proxy-scoped Codex %s refreshes only on 401 without changing accounts or calling the VPN observer',async status=>{
  const f=await fixture('codex',undefined,true);f.status(status);
  const prepare=vi.fn(async()=>{throw Error('VPN observer must not be called');});
  f.route({assigned:true,profile:httpProfile,prepareScope:prepare,scopeAccepted:()=>false,
    fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>f.transport(...args)):f.transport(...args)});
  expect((await f.request()).status).toBe(status);
  expect(f.seen).toEqual(['Bearer fixture-permitted']);
  expect(f.refreshes).toEqual(status===401?[expect.objectContaining({grant_type:'refresh_token',refresh_token:'fixture-refresh'})]:[]);
  expect(f.fallback).not.toHaveBeenCalled();expect(prepare).not.toHaveBeenCalled();
});
it('checks client revocation again before the OAuth exchange after a proxy-scoped 401',async()=>{
  const f=await fixture('codex',undefined,true);
  f.status(401);
  const dispatch=f.transport.getMockImplementation()!;
  f.transport.mockImplementationOnce(async(...args)=>{
    const response=await dispatch(...args);
    await f.tokens.remove('external_fixture');
    return response;
  });
  expect((await f.request()).status).toBe(503);
  expect(f.seen).toEqual(['Bearer fixture-permitted']);
  expect(f.refreshes).toEqual([]);
  expect(f.fallback).not.toHaveBeenCalled();
});

it.each(['disabled','deleted','project','quota','purpose'] as const)('proxy scope denies unavailable permitted account (%s) with another eligible account present',async gate=>{
  const f=await fixture('codex',undefined,true);
  if(gate==='disabled')await f.accounts.setEnabled(f.allowed.id,false);
  if(gate==='deleted')await f.accounts.remove(f.allowed.id);
  if(gate==='project')await f.accounts.setProjects(f.allowed.id,{onlySelected:true,rules:[{projectId:'other',role:'inherit'}]});
  if(gate==='quota')f.quotas.put({...f.quotas.get(f.allowed.id),error:'fixture unavailable'});
  const key=gate==='purpose'?await f.tokens.forIssuedClient('external_auto','project','autopilot',f.authority):f.token;
  expect((await f.request(key)).status).not.toBe(200);
  expect(f.seen).toEqual([]);expect(f.fallback).not.toHaveBeenCalled();
});
it.each([{ids:[]},{ids:['22222222-2222-4222-8222-222222222222']}])('proxy scope denies empty/missing account set %j',async({ids})=>{
  const f=await fixture('codex',ids,true);
  expect((await f.request()).status).not.toBe(200);expect(f.seen).toEqual([]);expect(f.fallback).not.toHaveBeenCalled();
});
it.each([
  {name:'unassigned',assigned:false,profile:null},
  {name:'wrong-id',assigned:true,profile:{...httpProfile,id:'other'}},
  {name:'wrong-version',assigned:true,profile:{...httpProfile,version:2}},
  {name:'wrong-transport',assigned:true,profile},
  {name:'wrong-failure',assigned:true,profile:{...httpProfile,failure:'open'}},
])('proxy scope denies $name with no direct or other-account fallback',async metadata=>{
  const f=await fixture('codex',undefined,true),read=vi.spyOn(f.accounts,'readSecret');
  f.route({...metadata,fetch:()=>f.transport} as unknown as AccountRoute);
  expect((await f.request()).status).toBe(503);
  expect(read).not.toHaveBeenCalled();expect(f.seen).toEqual([]);expect(f.fallback).not.toHaveBeenCalled();
});
it('proxy scope checks models, inherited affinity and final account eligibility',async()=>{
  const f=await fixture('codex',undefined,true);
  expect((await f.request(f.legacy)).status).toBe(200);
  expect((await f.request(f.token,'same')).status).toBe(200);
  expect((await f.request(f.token,undefined,'GET')).status).toBe(200);
  expect(f.seen).toEqual(['Bearer fixture-personal','Bearer fixture-permitted','Bearer fixture-permitted']);
  const snapshot=f.accounts.withSnapshot.bind(f.accounts);
  vi.spyOn(f.accounts,'withSnapshot').mockImplementationOnce(async action=>{
    await f.accounts.setEnabled(f.allowed.id,false);return snapshot(action);
  });
  expect((await f.request()).status).toBe(403);expect(f.seen).toHaveLength(3);
  expect(f.fallback).not.toHaveBeenCalled();
});
it('proxy scope fences credential revocation at final send',async()=>{
  const f=await fixture('codex',undefined,true),snapshot=f.accounts.withSnapshot.bind(f.accounts);
  vi.spyOn(f.accounts,'withSnapshot').mockImplementationOnce(async action=>{
    await f.tokens.remove('external_fixture');return snapshot(action);
  });
  expect((await f.request()).status).toBe(403);expect(f.seen).toEqual([]);expect(f.fallback).not.toHaveBeenCalled();
});

it('CLI issues private project-bound proxy authority and revokes its credential',async()=>{
  const dir=await directory(),transport=vi.fn<typeof fetch>(async()=>{throw Error('No upstream');});
  const host=createFakePluginHost({pluginId:'account-pool-balanced',dataDir:dir,sdk:{hosts:{list:async()=>[]},system:{providerStates:async()=>({providers:[]})}}});
  cleanups.push(()=>host.harness.lifecycle.dispose());
  await createAccountPoolPlugin({fetch:transport,fetchIpv4:transport})(host.bb);
  const file=path.join(dir,'proxy.token'),authority={...scope(),schema:'bb-account-pool/client-proxy-scope/1'};
  const issued=await host.harness.behavior.runCli(['client','add','proxy','--output',file,'--project','project','--account-scope-json',JSON.stringify(authority)]);
  expect(issued.exitCode).toBe(0);
  const token=(await fs.readFile(file,'utf8')).trim();
  expect(issued.stdout).not.toContain(token);expect((await fs.stat(file)).mode&0o777).toBe(0o600);
  const command = ['client', 'codex-quota', 'proxy'];
  const snapshot = await host.harness.behavior.runCli(command);
  expect(snapshot.stdout).not.toContain(token);
  const expected = JSON.parse(snapshot.stdout);
  expect(expected).toMatchObject({ accountScope: authority, projectId: 'project', enabled: true, source: 'default' });
  expect(expected.summary.ru).toBe('Внутренний порог Pooler на ключ не действует: так по умолчанию. Своего предела остатка нет.');
  expect(expected.summary.en).toBe("Pooler's internal threshold does not apply to this key: this is the default. It has no remaining limit of its own.");
  const limits = JSON.parse((await host.harness.behavior.runCli(['client', 'limits', 'proxy'])).stdout);
  await host.harness.behavior.runCli(['client', 'limits', 'proxy', '--change-json',
    JSON.stringify({ expected: limits, limits: { minAccountRemaining5hPercent: 30 } })]);
  // The complete answer, with its summary, is the snapshot to send back.
  const refuse = () => host.harness.behavior.runCli([...command, '--change-json', JSON.stringify({ expected, enabled: false })]);
  const refused = JSON.parse((await refuse()).stdout);
  expect(refused).toMatchObject({ enabled: false, source: 'operator' });
  expect(refused.summary.ru).toBe('Внутренний порог Pooler действует на ключ: так решил оператор. Свой предел остатка: 5 ч — 30%.');
  expect(refused.summary.en).toBe("Pooler's internal threshold applies to this key: an operator decided so. Own remaining limit: 5 h — 30%.");
  expect((await refuse()).exitCode).toBe(1);
  const headers={authorization:`Bearer ${token}`,'content-type':'application/json'};
  const exchange=()=>host.harness.behavior.fetchHttp('POST',`/${CURSOR_MOUNT_PREFIX}${CURSOR_EXCHANGE_PATH}`,{headers,body:'{}'});
  expect((await exchange()).status).toBe(200);
  expect((await host.harness.behavior.runCli(['client','revoke','proxy'])).exitCode).toBe(0);
  expect((await exchange()).status).toBe(401);expect(transport).not.toHaveBeenCalled();
});
it.each(['text/plain; charset=UTF-8', 'application/octet-stream'])('records a late overloaded Codex stream for an external proxy scope with %s', async (contentType) => {
  const f = await fixture('codex', undefined, true);
  const encode = (text: string) => new TextEncoder().encode(text);
  const created = 'event: response.created\ndata: {"type":"response.created","response":{"output":[]}}\n\n';
  const error = 'event: error\ndata: {"type":"error","error":{"type":"service_unavailable_error","code":"server_is_overloaded"}}\n\n';
  const failed = 'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n';
  let source!: ReadableStreamDefaultController<Uint8Array>;
  f.transport.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
    start(controller) { source = controller; source.enqueue(encode(created)); },
  }), { headers: { 'content-type': contentType } }));
  const response = await f.hub.handle(new Request('https://pool.example/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5.3-codex', store: false, stream: true }),
  }), 'codex');
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decode = (x: Uint8Array | undefined) => new TextDecoder().decode(x);
  expect(decode((await reader.read()).value)).toBe(created);
  source.enqueue(encode(error.slice(0, 27)));
  source.enqueue(encode(error.slice(27) + failed));
  source.close();
  let remainder = '';
  for (let next = await reader.read(); !next.done; next = await reader.read()) remainder += decode(next.value);
  expect(remainder).toBe(error + failed);
  expect(f.transport).toHaveBeenCalledOnce();
  expect(f.fallback).not.toHaveBeenCalled();
  expect(f.hub.observations()).toMatchObject({
    rows: expect.arrayContaining([expect.objectContaining({
      event: 'stream-end', accountId: f.allowed.id, status: 200, outcome: 'error',
      codexSseOverload: 'server_is_overloaded',
    })]),
  });
  expect(f.journal.historySnapshot().rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ accountId: f.allowed.id, codexSseOverloads: 1, streamErrors: 1 }),
  ]));
});

it.each(['retry-once', 'guard-deny', 'revoked', 'rebound', 'nontransient'] as const)(
  'scoped CONNECT enforces %s before sending any origin POST',
  async scenario => {
    const f = await fixture('codex', undefined, true);
    const dir = await directory();
    const host = createFakePluginHost({ pluginId: 'fixture-egress', dataDir: dir });
    cleanups.push(() => host.harness.lifecycle.dispose());
    const proxy = http.createServer();
    const connections: number[] = [];
    let tcp = 0;
    proxy.on('connection', () => { tcp++; });
    proxy.on('connect', (request, socket) => {
      expect(request.url).toBe('chatgpt.com:443');
      connections.push(tcp);
      const status = scenario === 'nontransient' ? 407 : 502;
      socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Length: 0\r\n\r\n`);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    cleanups.push(() => new Promise<void>(resolve => proxy.close(() => resolve())));
    const address = proxy.address();
    if (!address || typeof address === 'string') throw Error('Fixture proxy unavailable');
    const egress = new AccountEgress(host.bb.storage.kv, async () => 'fixture-host',
      async id => id === f.allowed.id, new ProxySecrets(path.join(dir, 'proxy')));
    cleanups.push(() => egress.close());
    const ref = await egress.registerProxy({ id: profile.id, label: 'Fixture', url: `http://127.0.0.1:${address.port}/` });
    await egress.bind(f.allowed.id, ref);
    f.route(await egress.acquire(f.allowed.id));
    f.onGuard(async () => {
      if (connections.length !== 1) return;
      if (scenario === 'guard-deny') throw new GuardRequiredError('codex');
      if (scenario === 'revoked') await f.tokens.remove('external_fixture');
      if (scenario === 'rebound') await egress.bind(f.allowed.id, null);
    });
    const response = await f.hub.handle(new Request('https://pool.example/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.3-codex', store: false, stream: true }),
    }), 'codex');
    expect(response.status).toBe(scenario === 'revoked' ? 403 : 503);
    expect(connections).toEqual(scenario === 'retry-once' ? [1, 2] : [1]);
    expect(f.egressErrors.mock.calls.map(([, , context]) => [context.stage, context.egressAttempt]))
      .toEqual(scenario === 'retry-once' ? [['egress_connect', 1], ['egress_connect', 2]] : [['egress_connect', 1]]);
    expect(f.fallback).not.toHaveBeenCalled();
  },
);

it.each(['early-overload','early-missing', 'late-overload', 'reset-after-retry', 'reset-on-first-post'] as const)(
  'scoped Codex repeats a POST only for a confirmed early overload (%s)',
  async scenario => {
    const f = await fixture('codex', undefined, true);
    const dir = await directory();
    const host = createFakePluginHost({ pluginId: 'fixture-egress', dataDir: dir });
    cleanups.push(() => host.harness.lifecycle.dispose());
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    const config = path.join(dir, 'openssl.cnf');
    await fs.writeFile(config, '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
    await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', key, '-out', cert, '-config', config], { timeout: 10_000 });
    const [pem, privateKey] = await Promise.all([fs.readFile(cert, 'utf8'), fs.readFile(key)]);
    const oldTrust = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...oldTrust, pem]);
    cleanups.push(async () => { tls.setDefaultCACertificates(oldTrust); });
    const created = 'event: response.created\ndata: {"type":"response.created","response":{"output":[]}}\n\n';
    const failed = 'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"server_is_overloaded"}}}\n\n';
    const posts: string[] = [];
    let finish!: () => void;
    const origin = https.createServer({ cert: pem, key: privateKey }, (request, response) => {
      request.resume();
      request.once('end', () => {
        posts.push(request.method + ' ' + request.url);
        if (scenario.startsWith('early-')) {
          response.writeHead(200, scenario==='early-missing'?{}:{ 'content-type':'text/plain; charset=UTF-8' });
          if (posts.length > 1) return response.end(replayComplete);
          const {first,last} = sizedPrelude(51538);
          response.write(first);
          setTimeout(()=>response.end(last), 500);
          return;
        }
        if (scenario !== 'late-overload') return request.socket.destroy();
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        response.write(created);
        finish = () => response.end(failed);
      });
    });
    origin.listen(0, '127.0.0.1');
    await once(origin, 'listening');
    cleanups.push(() => new Promise<void>(resolve => origin.close(() => resolve())));
    const originAddress = origin.address();
    if (!originAddress || typeof originAddress === 'string') throw Error('Fixture origin unavailable');
    f.settings.codexUpstreamBaseUrl = `https://127.0.0.1:${originAddress.port}`;
    vi.spyOn((f.hub as unknown as { options: { upstreamHosts: UpstreamHosts } }).options.upstreamHosts, 'allows').mockReturnValue(true);
    const proxy = http.createServer();
    let connects = 0;
    proxy.on('connect', (request, socket, head) => {
      expect(request.url).toBe(`127.0.0.1:${originAddress.port}`);
      if (++connects === 1 && scenario !== 'reset-on-first-post' && !scenario.startsWith('early-')) return socket.end('HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n');
      const target = net.connect(originAddress.port, '127.0.0.1');
      socket.on('error', () => target.destroy());
      target.on('error', () => socket.destroy());
      socket.once('close', () => target.destroy());
      target.once('close', () => socket.destroy());
      target.once('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) target.write(head);
        socket.pipe(target).pipe(socket);
      });
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    cleanups.push(() => new Promise<void>(resolve => proxy.close(() => resolve())));
    const proxyAddress = proxy.address();
    if (!proxyAddress || typeof proxyAddress === 'string') throw Error('Fixture proxy unavailable');
    const egress = new AccountEgress(host.bb.storage.kv, async () => 'fixture-host',
      async id => id === f.allowed.id, new ProxySecrets(path.join(dir, 'proxy')));
    cleanups.push(() => egress.close());
    const ref = await egress.registerProxy({ id: profile.id, label: 'Fixture', url: `http://127.0.0.1:${proxyAddress.port}/` });
    await egress.bind(f.allowed.id, ref);
    f.acquire.mockImplementation((id,key)=>egress.acquire(id,key));
    if (scenario.startsWith('early-')) Object.assign(f.settings, {
      codexScopedReplayWindowMs:12000, codexScopedReplayProjectId:'project',
    });
    const response = await f.hub.handle(new Request('https://pool.example/plugins/fixture/http/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${f.token}`, 'content-type':'application/json', accept:'text/event-stream', 'user-agent':'fixture' },
      body: JSON.stringify({ model:'gpt-5.3-codex', store:false, stream:true, instructions:'fixture', input:'x'.repeat(48000),
        tools:[1,2,3].map(i=>({type:'function',name:'tool'+i})), reasoning:{effort:'medium'} }),
    }), 'codex');
    if (scenario.startsWith('early-')) {
      expect(await response.text()).toBe(replayComplete);
      expect(f.acquire.mock.calls).toEqual([[f.allowed.id,null],[f.allowed.id,null]]);
      expect(posts).toEqual(['POST /responses','POST /responses']);
      expect(f.journal.snapshot().rows.find(row=>row.codexSseOverload)).toMatchObject({
        upstream_content_type:scenario==='early-missing'?'missing':'text/plain; charset=UTF-8',
      });
      expect(f.fallback).not.toHaveBeenCalled();
      return;
    }
    if (scenario === 'late-overload') {
      expect(response.status).toBe(200);
      finish();
      expect(await response.text()).toBe(created + failed);
      expect(f.journal.historySnapshot().rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ accountId: f.allowed.id, codexSseOverloads: 1, streamErrors: 1 }),
      ]));
    } else {
      expect(response.status).toBe(503);
      const attempt = scenario === 'reset-on-first-post' ? 1 : 2;
      expect(f.egressErrors.mock.calls[attempt - 1]?.[2]).toMatchObject({ stage: 'egress_headers', egressAttempt: attempt });
    }
    expect(connects).toBe(scenario === 'reset-on-first-post' ? 1 : 2);
    expect(posts).toEqual(['POST /responses']);
    expect(f.fallback).not.toHaveBeenCalled();
  }, 15_000,
);

it('proxy scope refuses proxy transport failure without replay',async()=>{
  const f=await fixture('codex',undefined,true);
  f.transport.mockRejectedValueOnce(new EgressUnavailable());
  expect((await f.request()).status).toBe(503);
  expect(f.transport).toHaveBeenCalledTimes(1);expect(f.seen).toEqual([]);expect(f.fallback).not.toHaveBeenCalled();
});

it('reports why an assigned egress failed without changing the client response',async()=>{
  const f=await fixture('codex',undefined,true);
  f.transport.mockRejectedValueOnce(new EgressUnavailable('proxy_connect_failed',{phase:'egress_connect',elapsedMs:41.6,
    cause:Object.assign(new Error('http://user:private-value@proxy.example:8080/'),{code:'ECONNREFUSED',address:'192.0.2.9'})}))
    .mockRejectedValueOnce(new EgressUnavailable());
  const reply=await f.request();
  expect(reply.status).toBe(503);
  expect(JSON.parse(reply.text)).toEqual({error:{type:'api_error',code:'POOL_EGRESS_UNAVAILABLE',
    message:'[POOL_EGRESS_UNAVAILABLE] Assigned account egress unavailable; no fallback or replay.'}});
  expect(f.egressUnavailable).toHaveBeenCalledExactlyOnceWith({provider:'codex',operation:'model',requestId:expect.any(String),
    requestMs:expect.any(Number),reason:'proxy_connect_failed',phase:'egress_connect',elapsedMs:42,errorCode:'ECONNREFUSED',errorCategory:'connect'});
  expect(JSON.stringify(f.egressUnavailable.mock.calls)).not.toMatch(/private|proxy\.example|192\.0\.2/);
  // The same response, whatever the reason.
  expect(await f.request()).toEqual(reply);
  expect(f.egressUnavailable.mock.calls[1]![0]).toMatchObject({reason:'unspecified'});
});

it('keeps the refusal when the egress reporter fails',async()=>{
  const f=await fixture('codex',undefined,true);
  f.egressUnavailable.mockImplementation(()=>{throw new Error('logger failed');});
  f.transport.mockRejectedValueOnce(new EgressUnavailable('binding_changed',{phase:'dispatch'}));
  expect((await f.request()).status).toBe(503);
});

it.each([false, true])('refuses a revoked legacy key at dispatch (assigned route: %s)', async assigned => {
  const f = await fixture();
  if (!assigned) f.route({assigned: false, profile: null, fetch: () => undefined});
  let revoked = false;
  f.onGuard(async () => {
    if (revoked) return;
    revoked = true;
    await f.tokens.remove('external_fixture_legacy');
  });
  expect((await f.request(f.legacy)).status).toBe(403);
  expect(f.seen).toEqual([]);
  expect(f.fallback).not.toHaveBeenCalled();
});

it('does not retry or refresh upstream after revoking a legacy client during its first attempt', async () => {
  const f = await fixture('codex');
  f.status(401);
  const send = f.transport.getMockImplementation()!;
  f.transport.mockImplementationOnce(async (...args) => {
    const response = await send(...args);
    await f.tokens.remove('external_fixture_legacy');
    return response;
  });
  expect((await f.request(f.legacy)).status).not.toBe(200);
  expect(f.transport).toHaveBeenCalledTimes(1);
  expect(f.refreshes).toEqual([]);
  expect(f.fallback).not.toHaveBeenCalled();
});

const replayFrame = (type: string, value: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
const replayMetadata = replayFrame('response.created', { response: { output: [] } }) +
  replayFrame('response.metadata', { response_id: 'resp_fixture', sequence_number: 1, metadata: {
    openai_chatgpt_moderation_metadata: { generation: {}, prompt: {}, tool_call: {}, tool_response: {} },
  } });
const replayFailed = replayFrame('error', { code: 'server_is_overloaded' }) +
  replayFrame('response.failed', { response: { status: 'failed', output: [], error: { code: 'server_is_overloaded' } } });
const replayComplete = replayFrame('response.output_text.delta', { delta: 'fixture' }) +
  replayFrame('response.completed', {});
const replayStream = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { headers: { 'content-type': 'text/plain; charset=UTF-8' } });

async function scopedReplayFixture() {
  const f = await fixture('codex', undefined, true);
  Object.assign(f.settings, { codexScopedReplayWindowMs: 12_000, codexScopedReplayProjectId: 'project', maxConcurrentRequestsPerAccount: 1 });
  const send = (payload: object = {}, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    f.hub.handle(new Request('https://pool.example/v1/responses', {
      method: 'POST', signal, headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model: 'gpt-5.3-codex', store: false, stream: true, ...payload }),
    }), 'codex');
  return { ...f, send };
}

async function settleUntil(check: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Expected request phase did not start');
}

it.each(['pass', 'overload again', 'guard denial', 'deadline', 'caller cancel', 'revoked', 'disabled', 'exception withdrawn'] as const)(
  'scoped replay re-enters admission once, then handles %s', async mode => {
    const f = await scopedReplayFixture();
    if (mode === 'pass' || mode === 'exception withdrawn') {
      f.settings.fiveHourSwitchThreshold = .4;
      f.quotas.put({ ...f.quotas.get(f.allowed.id), limitWindows: [shortWindow(.5)] });
    }
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const cancel = new AbortController();
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const bytes = new TextEncoder();
      f.transport.mockResolvedValueOnce(replayStream(new ReadableStream({
        start(c) { source = c; c.enqueue(bytes.encode(replayMetadata)); },
      })));
      if (mode === 'deadline') f.transport.mockImplementationOnce(() => new Promise(() => {}));
      else if (mode==='overload again') f.transport.mockImplementation(async()=>replayStream(replayMetadata+replayFailed));
      else f.transport.mockResolvedValueOnce(replayStream(replayComplete));
      let checks = 0, deny = false;
      f.onGuard(async () => { checks++; if (deny) throw new GuardRequiredError('codex'); });
      const result = f.send({}, {}, cancel.signal);
      await settleUntil(() => checks >= 2);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(f.transport).toHaveBeenCalledTimes(1);
      source.enqueue(bytes.encode(replayFailed));source.close();
      await settleUntil(() => f.journal.snapshot().rows.some(row => row.event === 'stream-end' && row.codexSseOverload !== undefined));
      expect(f.journal.snapshot().rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ event:'stream-end', attempt:1, accountId:f.allowed.id, accountInFlight:0, outcome:'error' }),
      ]));
      deny = mode === 'guard denial';
      if (mode === 'caller cancel') cancel.abort();
      if (mode === 'exception withdrawn') {
        const expected = await f.tokens.clientQuotaPolicy('external_fixture');
        await f.tokens.clientQuotaPolicy('external_fixture', { expected, enabled: false });
      }
      if (mode === 'revoked') await f.tokens.remove('external_fixture');
      if (mode === 'disabled') f.settings.codexScopedReplayWindowMs = 0;
      await vi.advanceTimersByTimeAsync(1_499);
      expect(f.transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2);
      if (mode === 'pass' || mode === 'overload again' || mode === 'deadline') {
        await settleUntil(() => f.transport.mock.calls.length === 2);
        expect(f.transport.mock.calls.map(([, options]) => new Headers(options?.headers).get('authorization')))
          .toEqual(['Bearer fixture-permitted', 'Bearer fixture-permitted']);
      }
      if (mode === 'deadline') await vi.advanceTimersByTimeAsync(20_499);
      if (mode==='overload again') await vi.advanceTimersByTimeAsync(2100);
      const response = await result;
      expect(response.status).toBe(mode === 'deadline' ? 504 : mode === 'guard denial' || mode === 'exception withdrawn' ? 503 : mode === 'caller cancel' ? 499 : mode === 'revoked' || mode === 'disabled' ? 403 : 200);
      const body = await response.text();
      if (mode === 'pass') {
        expect(body).toBe(replayComplete);
        expect(f.journal.snapshot().rows.filter(row => row.event === 'stream-end')).toEqual([
          expect.objectContaining({attempt:1,status:200,outcome:'error',codexSseOverload:'server_is_overloaded'}),
          expect.objectContaining({attempt:2,status:200,outcome:'complete'}),
        ]);
      }
      if (mode === 'overload again') {
        expect(body).toBe(replayMetadata + replayFailed);
        expect(f.journal.snapshot().rows.filter(row => row.codexSseOverload !== undefined)).toHaveLength(3);
      }
      if (mode === 'guard denial' || mode === 'caller cancel' || mode === 'revoked' || mode === 'disabled' || mode === 'exception withdrawn') expect(f.transport).toHaveBeenCalledTimes(1);
      expect(f.fallback).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  },
);

const noReplayCases: Array<{
  payload?: object; headers?: Record<string, string>; project?: string; window?: number;
  text?: string; failure?: boolean;
}> = [
  { payload:{previous_response_id:'resp_fixture'} },
  { payload:{conversation:'fixture'} },
  { payload:{store:true} },
  { payload:{background:true} },
  { payload:{stream:false} },
  { project:'a-different-project' },
  { window:0 },
  { text:replayFrame('response.reasoning_summary_text.delta', {delta:'fixture'}) + replayFailed },
  { text:replayComplete + replayFailed },
  { failure:true },
];
it.each(noReplayCases)('does not replay prohibited, disabled, or non-SSE failures (%j)', async scenario => {
  const f = await scopedReplayFixture();
  if (scenario.project) f.settings.codexScopedReplayProjectId = scenario.project;
  if (scenario.window !== undefined) f.settings.codexScopedReplayWindowMs = scenario.window;
  if (scenario.failure) f.transport.mockRejectedValueOnce(new Error('synthetic TCP failure'));
  else f.transport.mockResolvedValueOnce(replayStream(replayMetadata + (scenario.text ?? replayFailed)));
  const response = await f.send(scenario.payload, scenario.headers);
  expect(response.status).toBe(scenario.failure ? 502 : 200);
  await response.text();
  expect(f.transport).toHaveBeenCalledTimes(1);
  expect(f.fallback).not.toHaveBeenCalled();
});

async function internalReplayFixture() {
  const f = await fixture('codex', undefined, true);
  const token = await f.tokens.forThread('fixture-host', 'project', 'thr_fixture');
  f.pin(f.allowed.id);
  Object.assign(f.settings, { codexScopedReplayWindowMs: 12_000, codexScopedReplayProjectId: 'project', maxConcurrentRequestsPerAccount: 1 });
  const send = (payload: object = {}, credential = token, headers: Record<string, string> = {}) =>
    f.hub.handle(new Request('https://pool.example/v1/responses', {
      method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model: 'gpt-5.3-codex', store: false, stream: true, ...payload }),
    }), 'codex');
  return { ...f, send, threadToken: token };
}

it.each(['pass', 'guard denied', 'egress changed', 'no assigned transport', 'pin changed', 'account disabled', 'deadline'] as const)(
  'internal BB replay preserves the assigned route and handles %s', async mode => {
    const f = await internalReplayFixture();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const bytes = new TextEncoder();
      f.transport.mockResolvedValueOnce(replayStream(new ReadableStream({
        start(c) { source = c; c.enqueue(bytes.encode(replayMetadata)); },
      })));
      if (mode === 'deadline') f.transport.mockImplementationOnce(() => new Promise(() => {}));
      else f.transport.mockResolvedValueOnce(replayStream(replayComplete));
      let checks = 0, deny = false;
      f.onGuard(async () => { checks++; if (deny) throw new GuardRequiredError('codex'); });
      const responsePending = f.send({ prompt_cache_key: 'fixture-cache' }, f.threadToken, { 'session-id': 'fixture-session' });
      const delivered = vi.fn();
      void responsePending.then(delivered);
      await settleUntil(() => checks >= 2);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(delivered).not.toHaveBeenCalled();
      source.enqueue(bytes.encode(replayFailed));source.close();
      await settleUntil(() => f.journal.snapshot().rows.some(row => row.event === 'stream-end' && row.codexSseOverload !== undefined));
      expect(f.journal.snapshot().rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ event:'stream-end', threadId:'thr_fixture', attempt:1, accountId:f.allowed.id, accountInFlight:0, outcome:'error' }),
      ]));
      deny = mode === 'guard denied';
      if (mode === 'egress changed' || mode === 'no assigned transport') f.route({
        assigned: true, profile: { ...httpProfile, version: mode === 'egress changed' ? 2 : 1 },
        fetch: () => mode === 'no assigned transport' ? undefined : f.transport,
      });
      if (mode === 'pin changed') f.pin(f.personal.id);
      if (mode === 'account disabled') await f.accounts.setEnabled(f.allowed.id, false);
      await vi.advanceTimersByTimeAsync(1_499);
      expect(f.transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2);
      if (mode === 'pass' || mode === 'deadline') {
        await settleUntil(() => f.transport.mock.calls.length === 2);
        expect(f.transport.mock.calls.map(([, options]) => new Headers(options?.headers).get('authorization')))
          .toEqual(['Bearer fixture-permitted', 'Bearer fixture-permitted']);
        expect(f.transport.mock.calls[0]?.[1]?.body).toEqual(f.transport.mock.calls[1]?.[1]?.body);
      }
      if (mode === 'deadline') await vi.advanceTimersByTimeAsync(20_499);
      const response = await responsePending;
      expect(response.status).toBe(mode === 'pass' ? 200 : mode === 'deadline' ? 504 : 503);
      const body = await response.text();
      if (mode === 'pass') {
        expect(body).toBe(replayComplete);
        expect(checks).toBeGreaterThanOrEqual(5);
        expect(f.journal.snapshot().rows.filter(row => row.event === 'stream-end')).toEqual([
          expect.objectContaining({attempt:1,status:200,outcome:'error',codexSseOverload:'server_is_overloaded'}),
          expect.objectContaining({attempt:2,status:200,outcome:'complete'}),
        ]);
      } else if (mode !== 'deadline') expect(f.transport).toHaveBeenCalledTimes(1);
      expect(f.fallback).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  },
);

const internalNoReplayCases: Array<{
  payload?: object; headers?: Record<string, string>; prefix?: string;
  disabled?: boolean; project?: string; legacy?: boolean; transportFailure?: boolean;
}> = [
  { payload: {previous_response_id:'resp_fixture'} },
  { payload: {conversation:'fixture'} },
  { payload: {store:true} },
  { payload: {store:null} },
  { prefix: replayComplete },
  { prefix: replayFrame('response.reasoning_summary_text.delta', {delta:'fixture'}) },
  { prefix: replayFrame('response.function_call_arguments.delta', {delta:'fixture'}) },
  { prefix: replayFrame('response.metadata', {metadata:{unknown:true}}) },
  { disabled: true },
  { project: 'different-project' },
  { legacy: true, headers: {'x-bb-thread-id':'thr_fixture','x-bb-project-id':'project'} },
  { transportFailure: true },
];
it.each(internalNoReplayCases)('internal BB replay rejects unsafe, unrelated, or disabled requests (%j)', async scenario => {
  const f = await internalReplayFixture();
  if (scenario.disabled) f.settings.codexScopedReplayWindowMs = 0;
  if (scenario.project) f.settings.codexScopedReplayProjectId = scenario.project;
  const body = replayMetadata + (scenario.prefix ?? '') + replayFailed;
  if (scenario.transportFailure) f.transport.mockRejectedValueOnce(new Error('synthetic TCP failure'));
  else f.transport.mockResolvedValueOnce(replayStream(body));
  const response = await f.send(scenario.payload, scenario.legacy ? f.legacy : f.threadToken, scenario.headers);
  expect(response.status).toBe(scenario.transportFailure ? 502 : 200);
  if (!scenario.transportFailure) expect(await response.text()).toBe(body);
  expect(f.transport).toHaveBeenCalledTimes(1);
  expect(f.fallback).not.toHaveBeenCalled();
});

it.each(['silent', 'late overload'] as const)('internal BB does not replay a %s prelude', async mode => {
  const f = await internalReplayFixture();
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const bytes = new TextEncoder();
    f.transport.mockResolvedValueOnce(replayStream(new ReadableStream({
      start(c) { source = c; if (mode === 'late overload') c.enqueue(bytes.encode(replayMetadata)); },
    })));
    let checks = 0;
    f.onGuard(async () => { checks++; });
    const queued = f.send();
    await settleUntil(() => checks >= 3);
    await vi.advanceTimersByTimeAsync(15_501);
    const response = await queued;
    expect(response.status).toBe(200);
    if (mode === 'late overload') source.enqueue(bytes.encode(replayFailed));
    source.close();
    expect(await response.text()).toBe(mode === 'late overload' ? replayMetadata + replayFailed : '');
    expect(f.transport).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

// Match data line lengths independently of TCP and SSE framing.
function sizedPrelude(size: number, code = 'server_is_overloaded') {
  const sized = (type:string, value:object, bytes:number) => {
    const data = JSON.stringify({ type, ...value });
    expect(data.length).toBeLessThanOrEqual(bytes);
    return `event: ${type}\ndata: ${data.padEnd(bytes)}\n\n`;
  };
  const error = { code, type:'service_unavailable_error', param:null, headers:{}, message:'synthetic detail' };
  const response = {
    access_programs:[], background:false, completed_at:null, created_at:1, error:null, frequency_penalty:0,
    id:'resp_' + 'a'.repeat(57), image:null, incomplete_details:null, input_transformations:[],
    instructions:'x'.repeat(size - 1200), max_output_tokens:null, max_tool_calls:null, metadata:{},
    model:'fixture', moderation:null, object:'response', output:[], parallel_tool_calls:true, presence_penalty:0,
    previous_response_id:null, prompt_cache_key:null, prompt_cache_retention:null, reasoning:{effort:'high',summary:null},
    safety_identifier:null, service_tier:'auto', status:'in_progress', store:false, temperature:1,
    text:{format:{type:'text'}}, tool_choice:'auto', tool_usage:{}, tools:[], top_logprobs:0, top_p:1,
    truncation:'disabled', usage:null, user:null,
  };
  const first = sized('response.created', { sequence_number:0, response }, size) +
    sized('response.in_progress', { sequence_number:1, response }, size + 4);
  const last = sized('response.metadata', { sequence_number:2, response_id:'resp_' + 'a'.repeat(57),
    metadata:{openai_chatgpt_moderation_metadata:{generation:{}, prompt:{}, tool_call:{}, tool_response:{}}} }, 241) +
    sized('error', { sequence_number:3, error }, 263) +
    sized('response.failed', { sequence_number:4, response:{...response, status:'failed', error} }, size + 204);
  return {first, last};
}

it.each([
  [2095, false, 'server_is_overloaded'],
  [2095, true, 'server_is_overloaded'],
  [51538, false, 'server_is_overloaded'],
  [575931, false, 'server_is_overloaded'],
  [155 * 1024, false, 'service_unavailable_error'],
] as const)('scoped prelude %i cache=%s code=%s', async (size, cache, code) => {
  const f = await scopedReplayFixture();
  const {first,last} = sizedPrelude(size, code);
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const bytes = new TextEncoder();
  f.transport.mockResolvedValueOnce(new Response(new ReadableStream({
    start(c) { source = c; c.enqueue(bytes.encode(first)); },
  }))).mockResolvedValueOnce(replayStream(replayComplete));
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    f.settings.pinnedFailover = true;
    await f.accounts.setProjects(f.personal.id,{onlySelected:true,rules:[{projectId:'project',role:'reserve'}]});
    const pending = f.send({tools:Array.from({length:3}, () => ({type:'function'})),
      input:'x'.repeat(48000), ...(cache ? {prompt_cache_key:'fixture'} : {})}, {'x-bb-thread-id':'thr_fixture'});
    await settleUntil(() => f.transport.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(4817);
    source.enqueue(bytes.encode(last)); source.close();
    await vi.advanceTimersByTimeAsync(3100);
    const response = await pending;
    await response.text();
    expect(f.transport).toHaveBeenCalledTimes(2);
    expect(f.transport.mock.calls.map(([,init])=>new Headers(init?.headers).get('authorization')))
      .toEqual(['Bearer fixture-permitted','Bearer fixture-permitted']);
    expect(f.fallback).not.toHaveBeenCalled();
    const row = f.journal.snapshot().rows.find(row=>row.codexSseOverload);
    expect(row).toMatchObject({codexSseOverload:code,retry_skip_reason:'retry_scheduled'});
    expect(JSON.stringify(row)).not.toContain('synthetic detail');
  } finally { vi.useRealTimers(); }
});

it.each(['assigned','direct','manual','non-project reserve','model','hold','wrong project','late pin','late model','late role','late policy','late quota','late transport','late revocation','late dispatch pin','state','guard','second overload'] as const)(
  'BB reserve replay respects %s', async mode => {
    const f = await internalReplayFixture();
    f.settings.pinnedFailover = false;
    await f.accounts.setProjects(f.allowed.id,{onlySelected:true,rules:[{projectId:'project',role:'primary'}]});
    await f.accounts.setProjects(f.personal.id,{onlySelected:true,rules:[
      {projectId:mode==='wrong project'?'another':'project',role:'reserve'},
    ]});
    if (mode === 'non-project reserve') {
      await f.accounts.setProjects(f.personal.id,{onlySelected:false,rules:[]});
      await f.accounts.setRole(f.personal.id,'reserve');
    }
    if (mode === 'manual') f.manual(f.allowed.id);
    if (mode === 'model') await f.accounts.setModelRules(f.personal.id,[{pattern:'gpt-5.3-codex',mode:'deny'}]);
    if (mode === 'hold') f.quotas.put({...f.quotas.get(f.personal.id),heldUntil:1900000100000});
    const reserve = vi.fn<typeof fetch>(async()=>replayStream(mode==='second overload'?replayFailed:replayComplete));
    if (mode === 'direct') {
      f.routes.set(f.personal.id,{assigned:false,profile:null,fetch:()=>undefined});
      f.fallback.mockImplementation(reserve);
    } else {
      f.routes.set(f.personal.id,{assigned:true,profile:{...httpProfile,id:'fixture-reserve'},
        fetch:(_,before)=>mode==='late transport'?undefined:(...args)=>{
          if (mode==='late dispatch pin') f.manual(f.allowed.id);
          return before!(()=>reserve(...args));
        }});
    }
    const {first,last} = sizedPrelude(51538);
    f.transport.mockResolvedValueOnce(new Response(new TextEncoder().encode(first+last))).mockResolvedValueOnce(replayStream(replayComplete));
    vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
    try {
      const persist = vi.spyOn(f.affinity,'putBinding');
      const pending = f.send({prompt_cache_key:'fixture',input:mode==='state'?[{type:'item_reference',id:'fixture'}]:'fixture'});
      await settleUntil(()=>f.journal.snapshot().rows.some(row=>row.codexSseOverload!==undefined));
      if (mode === 'late pin') f.manual(f.allowed.id);
      if (mode === 'late model') await f.accounts.setModelRules(f.personal.id,[{pattern:'gpt-5.3-codex',mode:'deny'}]);
      if (mode === 'late role') await f.accounts.setProjects(f.personal.id,{onlySelected:true,rules:[{projectId:'project',role:'primary'}]});
      if (mode === 'late policy') f.settings.codexScopedReplayWindowMs = 0;
      if (mode === 'late quota') f.quotas.put({...f.quotas.get(f.personal.id),fiveHourUtilization:100,fiveHourResetAt:1900000100000});
      if (mode === 'late revocation') await f.tokens.remove('fixture-host');
      if (mode === 'guard') f.onGuard(async()=>{throw new GuardRequiredError('codex');});
      await vi.advanceTimersByTimeAsync(3100);
      const response = await pending;
      const body = await response.text();
      const switched = ['assigned','direct','second overload'].includes(mode);
      expect(reserve).toHaveBeenCalledTimes(switched?1:0);
      if (switched) {
        expect(f.transport).toHaveBeenCalledTimes(1);
        expect(new Headers(reserve.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer fixture-personal');
        expect(f.acquire.mock.calls[1]).toEqual([f.personal.id,null]);
        expect(body).toBe(mode==='second overload'?replayFailed:replayComplete);
        expect(f.journal.snapshot().rows.filter(row=>row.event==='attempt').map(row=>row.accountId)).toEqual([f.allowed.id,f.personal.id]);
        expect(persist).not.toHaveBeenCalled();
        const next = await f.send({prompt_cache_key:'fixture',input:'next'});
        expect(await next.text()).toBe(replayComplete);
        expect(f.acquire.mock.calls[2]).toEqual(f.acquire.mock.calls[0]);
        expect(reserve).toHaveBeenCalledTimes(1);
        if (mode==='second overload') expect(f.journal.snapshot().rows.filter(row=>row.codexSseOverload).at(-1))
          .toMatchObject({retry_skip_reason:'attempt_limit'});
      } else if (mode==='guard' || mode.startsWith('late ')) expect(response.ok).toBe(false);
      else expect(f.transport).toHaveBeenCalledTimes(2);
      if (mode!=='direct') expect(f.fallback).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  },
);

it.each(['output','unknown_frame','missing_terminal','byte_limit','unsafe_request','disabled','project'] as const)(
  'journals the scoped overload decision without payloads (%s)', async reason => {
    const f = await scopedReplayFixture();
    if (reason==='disabled') f.settings.codexScopedReplayWindowMs = 0;
    if (reason==='project') f.settings.codexScopedReplayProjectId = 'other';
    const prefix = reason==='output' ? replayComplete :
      reason==='unknown_frame' ? replayFrame('response.metadata',{metadata:{unknown:true}}) :
      reason==='byte_limit' ? ':'+'a'.repeat(4*1024*1024)+'\n\n' : replayMetadata;
    const body = prefix + (reason==='missing_terminal'?replayFrame('error',{code:'server_is_overloaded'}):replayFailed);
    f.transport.mockResolvedValueOnce(replayStream(body));
    const response = await f.send(reason==='unsafe_request'?{previous_response_id:'fixture'}:{});
    expect(await response.text()===body).toBe(true);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(f.journal.snapshot().rows.find(row=>row.codexSseOverload)).toMatchObject({retry_skip_reason:reason});
  },
);

it('holds a short fragmented text/plain prelude past read 32 for the scoped project',async()=>{
  const f = await scopedReplayFixture();
  const {first,last} = sizedPrelude(2095);
  const bytes = new TextEncoder();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  f.transport.mockResolvedValueOnce(replayStream(new ReadableStream({
    start(c) {
      source = c;
      for (let i=0;i<first.length;i+=128) c.enqueue(bytes.encode(first.slice(i,i+128)));
    },
  }))).mockResolvedValueOnce(replayStream(replayComplete));
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    const pending = f.send({instructions:'fixture',input:'x'.repeat(48000),reasoning:{effort:'medium'},
      tools:[1,2,3].map(i=>({type:'function',name:'tool'+i}))},{accept:'text/event-stream','user-agent':'fixture'});
    const delivered = vi.fn();
    void pending.then(delivered);
    await settleUntil(()=>f.transport.mock.calls.length===1);
    await vi.advanceTimersByTimeAsync(4817);
    const committed = delivered.mock.calls.length;
    source.enqueue(bytes.encode(last)); source.close();
    await vi.advanceTimersByTimeAsync(3100);
    const response = await pending;
    await response.text();
    expect(committed).toBe(0);
    expect(f.acquire.mock.calls).toEqual([[f.allowed.id,null],[f.allowed.id,null]]);
  } finally { vi.useRealTimers(); }
});

it('limits reserve authentication to thread credentials in the host store',async()=>{
  const hosts = new HubTokenStore(await directory());
  const clients = new HubTokenStore(await directory());
  const combined = combinedTokens(hosts,clients);
  const args = ['fixture-host','project','thr_fixture'] as const;
  const token = await hosts.forThread(...args);
  expect(combined.validatesThread(token,...args)).toBe(true);
  expect(combined.validatesThread(await clients.forThread(...args),...args)).toBe(false);
  expect(combined.validatesThread(token,args[0],'other',args[2])).toBe(false);
  await hosts.remove(args[0]);
  expect(combined.validatesThread(token,...args)).toBe(false);
});

it.each([1, 32, 64, 201, 1000])('recognizes the same large prelude over %i reads without MIME', async count => {
  const {first,last} = sizedPrelude(240 * 1024);
  const bytes = new TextEncoder().encode(first + last + ': done\n\ndata: [DONE]\n\n');
  const response = new Response(new ReadableStream({
    start(c) {
      for (let i=0;i<count;i++) c.enqueue(bytes.subarray(i*bytes.length/count,(i+1)*bytes.length/count));
      c.close();
    },
  }));
  const {inspectCodexSse} = await import('./codex-sse-prefix.js');
  const result = await inspectCodexSse(response,{maxWaitMs:12000});
  expect(result.overload).toBe('server_is_overloaded');
  expect(await result.response.text() === new TextDecoder().decode(bytes)).toBe(true);
});

it.each(['application/octet-stream','text/plain; charset=UTF-8','text/event-stream','application/x-fixture'])(
  'keeps two SAME retries on the scoped route with state and a model pin (%s)', async mime => {
    const f = await scopedReplayFixture();
    await f.accounts.setModelRules(f.allowed.id,[{pattern:'gpt-5.3-codex',mode:'pin'}]);
    const success = vi.spyOn(f.quotas,'recordSuccessfulRequest');
    for(let i=0;i<2;i++) f.transport.mockResolvedValueOnce(new Response(replayFailed,{headers:{'content-type':mime}}));
    f.transport.mockResolvedValueOnce(replayStream(replayComplete));
    vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
    try {
      const pending=f.send({tools:[{type:'web_search'}]}, {'session-id':'fixture','x-codex-turn-state':'opaque'});
      for(let i=1;i<=2;i++){
        await settleUntil(()=>f.transport.mock.calls.length>=i);
        await vi.advanceTimersByTimeAsync(2100);
      }
      expect(await (await pending).text()).toBe(replayComplete);
      expect(success).toHaveBeenCalledExactlyOnceWith(f.allowed.id);
      expect(f.acquire.mock.calls.map(([id])=>id)).toEqual(Array(3).fill(f.allowed.id));
      expect(JSON.stringify(f.journal.snapshot())).not.toContain('x-fixture');
    } finally {vi.useRealTimers();}
  });

it('diverts a fresh portable turn before POST after two overloads, then probes home once',async()=>{
  const f=await internalReplayFixture();
  const success=vi.spyOn(f.quotas,'recordSuccessfulRequest');
  f.settings.pinnedFailover=false;
  await f.accounts.setProjects(f.personal.id,{onlySelected:true,rules:[{projectId:'project',role:'reserve'}]});
  const reserve=vi.fn<typeof fetch>(async()=>replayStream(replayComplete));
  f.routes.set(f.personal.id,{assigned:true,profile:{...httpProfile,id:'reserve'},fetch:(_,before)=>(...args)=>before!(()=>reserve(...args))});
  f.transport.mockImplementation(async()=>replayStream(replayFailed));
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    const pending=f.send({input:[{type:'item_reference',id:'fixture'}]});
    for(let i=1;i<=2;i++){
      await settleUntil(()=>f.transport.mock.calls.length>=i);
      await vi.advanceTimersByTimeAsync(3100);
    }
    await (await pending).text();
    expect(success).not.toHaveBeenCalled();
    const previous=f.transport.mock.calls.length;
    expect(await (await f.send({input:'portable'},f.threadToken,{'session-id':'fixture'})).text()).toBe(replayComplete);
    expect(f.transport).toHaveBeenCalledTimes(previous);
    expect(reserve).toHaveBeenCalledOnce();
    f.advance(40000);
    f.transport.mockImplementation(async()=>replayStream(replayComplete));
    const probe=await f.send({input:'probe'});
    expect(await (await f.send({input:'parallel'})).text()).toBe(replayComplete);
    expect(reserve).toHaveBeenCalledTimes(2);
    await probe.text();
    await (await f.send({input:'restored'})).text();
    expect(f.transport).toHaveBeenCalledTimes(previous+2);
  } finally {vi.useRealTimers();}
});

it('does not credit a late overload or a canceled stream as a success',async()=>{
  const f=await internalReplayFixture();
  const success=vi.spyOn(f.quotas,'recordSuccessfulRequest');
  f.transport.mockResolvedValueOnce(replayStream(replayFrame('response.output_text.delta',{delta:'x'})+replayFailed))
    .mockResolvedValueOnce(replayStream(replayComplete));
  await (await f.send()).text();
  await (await f.send()).body!.cancel();
  expect(success).not.toHaveBeenCalled();
});

it('includes a 15 second terminal at the configured 12000 setting',async()=>{
  const f=await scopedReplayFixture();
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    let source!:ReadableStreamDefaultController<Uint8Array>;
    f.transport.mockResolvedValueOnce(replayStream(new ReadableStream({start(c){source=c;}})))
      .mockResolvedValueOnce(replayStream(replayComplete));
    const pending=f.send();
    await settleUntil(()=>f.transport.mock.calls.length===1);
    await vi.advanceTimersByTimeAsync(15000);
    source.enqueue(new TextEncoder().encode(replayFailed));source.close();
    await vi.advanceTimersByTimeAsync(2100);
    expect(await (await pending).text()).toBe(replayComplete);
  } finally {vi.useRealTimers();}
});

it('credits a completed non-streaming Responses JSON once without waiting for SSE', async () => {
  const f = await scopedReplayFixture();
  const id = f.allowed.id;
  const json = JSON.stringify({id:'resp_fixture',object:'response',status:'completed',error:null,
    output:[{type:'message',content:[{type:'output_text',text:'fixture'}]}]});
  const bytes = new TextEncoder().encode(json);
  let source!: ReadableStreamDefaultController<Uint8Array>;
  f.transport.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
    start(c) { source = c; c.enqueue(bytes.slice(0, 3)); },
  }), {headers:{'content-type':'application/json'}}));
  vi.useFakeTimers({toFake:['performance','setTimeout','clearTimeout']});
  try {
    const pending = f.send({stream:false});
    const delivered = vi.fn();
    void pending.then(delivered);
    await settleUntil(()=>f.transport.mock.calls.length===1);
    await vi.advanceTimersByTimeAsync(1);
    const immediate = delivered.mock.calls.length;
    expect(f.quotas.successfulRequests(id)).toBe(0);
    source.enqueue(bytes.slice(3)); source.close();
    const response = await pending;
    expect(await response.text()).toBe(json);
    expect(f.quotas.successfulRequests(id)).toBe(1);
    expect(immediate).toBe(1);
  } finally { vi.useRealTimers(); }
});

it.each([undefined,'application/octet-stream','application/json','text/event-stream'])(
  'uses Responses body semantics for non-stream requests with MIME %s', async mime=>{
    const f=await scopedReplayFixture();
    const count=()=>f.quotas.successfulRequests(f.allowed.id);
    const send=(body:string)=>{
      f.transport.mockResolvedValueOnce(new Response(new TextEncoder().encode(body),
        {headers:mime ? {'content-type':mime} : {}}));
      return f.send({stream:false});
    };
    const delta=replayFrame('response.output_text.delta',{delta:'{"status":"completed"}'});
    for (const body of [delta,delta+replayFailed,'{"status":"failed"}','{"status":"completed","error":{}}',
      '{"status":"completed"} trailing','{"response":{"status":"completed"}}']) {
      expect(await (await send(body)).text()).toBe(body);
      expect(count()).toBe(0);
    }
    await (await send('{"status":"completed"}')).body!.cancel();
    expect(count()).toBe(0);
    await (await send(' \r\n{\n\n "status": "completed"\n}')).text();
    expect(count()).toBe(1);
    await (await send(replayComplete)).text();
    expect(count()).toBe(2);
  });

it('accepts a complete JSON document even on a streaming request, and never an aborted or truncated one',async()=>{
  const f=await scopedReplayFixture();
  const wire=new TextEncoder().encode('{"status":"completed"}');
  const count=()=>f.quotas.successfulRequests(f.allowed.id);
  for (const end of ['abort','truncated','complete']) {
    let source!:ReadableStreamDefaultController<Uint8Array>;
    f.transport.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(c) { source=c; c.enqueue(wire.slice(0,1)); },
    }),{headers:{'content-type':'application/octet-stream'}}));
    const abort=new AbortController();
    const response=await f.send({}, {}, abort.signal);
    const reader=response.body!.getReader();
    expect((await reader.read()).value).toEqual(wire.slice(0,1));
    source.enqueue(wire.slice(1,end==='truncated' ? -1 : undefined));
    await reader.read();
    expect(count()).toBe(0);
    if (end==='abort') {
      abort.abort();
      await reader.cancel();
    } else {
      source.close();
      expect((await reader.read()).done).toBe(true);
    }
    expect(count()).toBe(end==='complete'?1:0);
  }
  expect(f.transport).toHaveBeenCalledTimes(3);
});

it.each(['unsafe_request','unknown_frame'])('counts skipped early overloads once and journals the reserve before its first POST (%s)',async reason=>{
  const f=await internalReplayFixture();
  f.settings.pinnedFailover=false;
  await f.accounts.setProjects(f.personal.id,{onlySelected:true,rules:[{projectId:'project',role:'reserve'}]});
  const {first,last}=sizedPrelude(51538);
  const wire=(first+(reason==='unknown_frame'?replayFrame('response.metadata',{metadata:{unknown:true}}):'')+last).replaceAll('"headers":{}','"headers":{"x-fixture":"private-marker"}');
  f.transport.mockImplementation(async()=>new Response(new TextEncoder().encode(wire)));
  const rows=()=>f.journal.snapshot().rows;
  const reserve=vi.fn<typeof fetch>(async()=>{
    expect(rows()).toContainEqual(expect.objectContaining({event:'attempt',attempt:1,breaker:'reserve',accountId:f.personal.id}));
    return replayStream(replayComplete);
  });
  f.routes.set(f.personal.id,{assigned:true,profile:{...httpProfile,id:'reserve'},fetch:(_,before)=>(...args)=>before!(()=>reserve(...args))});
  for(let i=1;i<=2;i++){
    const response=await f.send({store:reason==='unsafe_request',input:'fixture'});
    expect(response.headers.has('x-fixture')).toBe(false);
    expect(await response.text()===wire).toBe(true);
    expect(rows().filter(r=>r.retry_skip_reason===reason)).toHaveLength(i);
    expect(rows().filter(r=>r.breaker==='open')).toHaveLength(i-1);
  }
  expect(rows()).toContainEqual(expect.objectContaining({event:'stream-end',breaker:'open',accountId:f.allowed.id}));
  const persist=vi.spyOn(f.affinity,'putBinding');
  expect(await (await f.send({input:'portable'})).text()).toBe(replayComplete);
  expect(persist).not.toHaveBeenCalled();
  expect(f.transport).toHaveBeenCalledTimes(2);
  expect(reserve).toHaveBeenCalledOnce();
  f.transport.mockResolvedValueOnce(replayStream(replayComplete));
  await (await f.send({input:'portable'},f.token)).text();
  expect(f.transport).toHaveBeenCalledTimes(3);
  expect(reserve).toHaveBeenCalledOnce();
  expect(JSON.stringify(rows())).not.toMatch(/private-marker|x-fixture|synthetic detail/);
});

it.each([false, true])('isolates an operator decision on a shared Codex account (proxy %s)', async proxy => {
  const f = await fixture('codex', undefined, proxy);
  const peer = await f.tokens.forIssuedClient('external_peer', 'project', undefined, f.authority);
  const host = 'external_fixture';
  const id = f.allowed.id;
  const reset = 1900000000000 + 49 * 3600000;
  f.settings.weeklyRules = { codex: { mode: 'scheduled', ceiling: 50, steps: [
    { hoursBeforeReset: 48, ceiling: 80 }, { hoursBeforeReset: 24, ceiling: 95 },
  ] } };
  await f.accounts.setCap(id, { early: .1, late: .2 });
  const put = (utilization: number) => f.quotas.put({ ...f.quotas.get(id), limitWindows: [
    { slot: 'primary', windowMinutes: 10080, utilization, resetAt: reset, status: 'allowed', observedAt: 1900000000000, source: 'usage' },
  ] });
  put(.6);
  for (const id of [host, 'external_peer']) await decide(f.tokens, false, id);
  const row = async () => (await f.hub.status()).accounts.find(a => a.id === id);
  expect(await row()).toMatchObject({ eligible: false, capLimit: null,
    weeklySpending: { inherited: true, ceiling: .5, nextChangeAt: reset - 48 * 3600000 } });
  expect((await f.request()).text).toContain(`50%. Общее правило / Provider weekly rule. Откроется / Opens: ${new Date(reset - 48 * 3600000).toISOString()}.`);
  const off = await f.tokens.clientQuotaPolicy(host);
  expect(off.enabled).toBe(false);
  const on = await f.tokens.clientQuotaPolicy(host, { expected: off, enabled: true });
  expect((await f.request()).status).toBe(200);
  expect((await f.request(peer)).status).toBe(403);
  expect(await row()).toMatchObject({ eligible: false });
  f.advance(3600000);
  expect(await row()).toMatchObject({ eligible: true, weeklySpending: { ceiling: .8 } });
  expect((await f.request(peer)).status).toBe(200);
  await f.accounts.updateWeeklyBudget(id, () => ({ rule: { mode: 'fixed', ceiling: 30 }, override: null }));
  expect(await row()).toMatchObject({ eligible: false, weeklySpending: { ceiling: .3 } });
  expect((await f.request()).status).toBe(200);
  put(1);
  expect((await f.request()).text).toContain('Provider quota exhausted');
  put(.7);
  await f.tokens.clientQuotaPolicy(host, { expected: on, enabled: false });
  expect((await f.request()).status).toBe(403);
  expect(f.seen).toEqual(Array(3).fill('Bearer fixture-permitted'));
  expect(f.fallback).not.toHaveBeenCalled();
});

it('binds an exception of a purpose-bound client to one issuance and exact scope, excluding grace credentials', async () => {
  const dir = await directory();
  const tokens = new HubTokenStore(dir);
  const id = 'external_example';
  const issue = () => tokens.forIssuedClient(id, 'project', 'autopilot', scope());
  const first = await issue();
  const off = await tokens.clientQuotaPolicy(id);
  expect(off).toMatchObject({ enabled: false, source: 'default' });
  await expect(tokens.clientQuotaPolicy(id, { expected: { ...off, accountScope: scope([]) }, enabled: true })).rejects.toThrow();
  const on = await tokens.clientQuotaPolicy(id, { expected: off, enabled: true });
  await expect(tokens.clientQuotaPolicy(id, { expected: off, enabled: true })).rejects.toThrow();
  const restored = new HubTokenStore(dir);
  await restored.initialize();
  expect(combinedTokens(tokens, restored).allowsQuotaException(first, scope())).toBe(true);
  await tokens.rotate(id);
  const second = await issue();
  expect(tokens.allowsQuotaException(second, scope())).toBe(false);
  await expect(tokens.clientQuotaPolicy(id, { expected: on, enabled: false })).rejects.toThrow();
  await tokens.clientQuotaPolicy(id, { expected: await tokens.clientQuotaPolicy(id), enabled: true });
  expect(tokens.allowsQuotaException(first, scope())).toBe(false);
  expect(tokens.allowsQuotaException(second, scope())).toBe(true);
  await tokens.remove(id);
  expect(tokens.allowsQuotaException(await issue(), scope())).toBe(false);
});

async function decide(tokens: HubTokenStore, enabled: boolean, id = 'external_fixture') {
  return tokens.clientQuotaPolicy(id, { expected: await tokens.clientQuotaPolicy(id), enabled });
}
const enableException = (tokens: HubTokenStore, id?: string) => decide(tokens, true, id);

function shortWindow(utilization: number) {
  return { slot: 'primary' as const, windowMinutes: 300, utilization, resetAt: 1900001000000,
    status: null, observedAt: 1900000000000, source: 'usage' as const };
}

it.each(['cap', 'short', 'keep', 'other'] as const)('lifts the internal %s limit for a team key unless an operator refused', async gate => {
  const f = await fixture('codex');
  const id = f.allowed.id;
  const minutes = { cap: 10080, short: 300, keep: 10080, other: 1440 }[gate];
  if (gate === 'cap') await f.accounts.setCap(id, { early: .1, late: .2 });
  if (gate === 'short') f.settings.fiveHourSwitchThreshold = .4;
  if (gate === 'other') f.settings.switchThreshold = .4;
  if (gate === 'keep') await f.accounts.setPolicy(id, {
    enabled: true, weeklyKeep: 60, fiveHourKeep: null, schedule: null, reserveDrainHours: null,
  });
  const window = { ...shortWindow(.6), windowMinutes: minutes };
  f.quotas.put({ ...f.quotas.get(id), limitWindows: [window] });
  expect((await f.request()).status).toBe(200);
  await decide(f.tokens, false);
  expect((await f.request()).status).toBe(403);
  await enableException(f.tokens);
  expect((await f.request()).status).toBe(200);
  f.quotas.put({ ...f.quotas.get(id), limitWindows: [{ ...window, status: 'rejected' }] });
  expect((await f.request()).text).toContain('Provider quota exhausted');
  expect(f.seen).toEqual(Array(2).fill('Bearer fixture-permitted'));
});

it.each(['guard', 'refresh', '429', 'schedule', 'project', 'purpose', 'disabled', 'egress', 'auth'] as const)(
  'preserves %s admission and rechecks exceptions before sending', async gate => {
    const f = await fixture('codex');
    const id = f.allowed.id;
    f.settings.fiveHourSwitchThreshold = .4;
    f.quotas.put({ ...f.quotas.get(id), limitWindows: [shortWindow(.6)] });
    const auto = gate === 'purpose';
    const key = auto ? await f.tokens.forIssuedClient('external_auto', 'project', 'autopilot', f.authority) : f.token;
    const expected = auto ? await enableException(f.tokens, 'external_auto') : await f.tokens.clientQuotaPolicy('external_fixture');
    const revoke = async () => { await f.tokens.clientQuotaPolicy('external_fixture', { expected, enabled: false }); };
    if (gate === 'guard') f.onGuard(revoke);
    if (gate === 'refresh') f.transport.mockImplementationOnce(async () => { await revoke(); return new Response(null, { status: 401 }); });
    if (gate === '429') f.status(429);
    if (gate === 'disabled') await f.accounts.setEnabled(id, false);
    if (gate === 'egress') f.route({ assigned: false, profile: null, fetch: () => undefined });
    if (gate === 'auth') f.quotas.put({ ...f.quotas.get(id), error: 'unavailable' });
    if (gate === 'project') await f.accounts.setProjects(id, { onlySelected: true, rules: [{ projectId: 'other', role: 'inherit' }] });
    if (gate === 'schedule') await f.accounts.setPolicy(id, {
      enabled: true, weeklyKeep: null, fiveHourKeep: null, schedule: { timeZone: 'UTC', intervals: [] }, reserveDrainHours: null,
    });
    const response = await f.request(key);
    expect(response.status).not.toBe(200);
    if (gate === '429') {
      expect(response.status).toBe(429);
      expect(f.quotas.get(id).heldUntil).toBeGreaterThan(1900000000000);
    }
    expect(f.transport).toHaveBeenCalledTimes(['refresh', '429'].includes(gate) ? 1 : 0);
    expect(f.fallback).not.toHaveBeenCalled();
  });

it('ignores client-supplied policy fields', async () => {
  const f = await scopedReplayFixture();
  await decide(f.tokens, false);
  f.settings.fiveHourSwitchThreshold = .4;
  f.quotas.put({ ...f.quotas.get(f.allowed.id), limitWindows: [shortWindow(.6)] });
  const denial = await f.send({ quotaException: true, purpose: 'autopilot' }, { 'x-bb-pool-quota-exempt': 'true' });
  expect(denial.headers.get('x-bb-pool-error')).toBe('POOL_QUOTA_THRESHOLD');
  expect(f.transport).not.toHaveBeenCalled();
});

it('lifts the same internal thresholds for a team key on Claude, and nothing else', async () => {
  const f = await fixture('claude');
  const id = f.allowed.id, now = 1900000000000, reset = now + 3600000;
  await f.accounts.setAutopilotAllowed(id, true, false);
  await f.accounts.setEnabled(f.personal.id, false);
  const thread = await f.tokens.forThread('host', 'project', 'session');
  const auto = await f.tokens.forIssuedClient('external_auto', 'project', 'autopilot', f.authority);
  // Granted for Codex before Claude was covered. It stays limited to Codex.
  await enableException(f.tokens, 'external_auto');
  f.settings.fiveHourSwitchThreshold = .4;
  f.settings.weeklySwitchThreshold = .5;
  const clear = f.quotas.get(id);
  const family = { utilization: .6, resetAt: reset, status: null, observedAt: now, source: 'usage' as const };
  for (const reached of [{ fiveHourUtilization: .6, fiveHourResetAt: reset }, { sevenDayUtilization: .6, sevenDayResetAt: reset },
    { familyWeekly: { ...clear.familyWeekly, other: family } }]) {
    f.quotas.put({ ...clear, ...reached });
    expect((await f.request()).status).toBe(200);
    for (const key of [thread, auto, f.legacy]) expect((await f.request(key)).text).toContain('Pool quota threshold reached');
  }
  for (const spent of [{ fiveHourUtilization: 1, fiveHourResetAt: reset }, { sevenDayUtilization: .6, sevenDayStatus: 'rejected', sevenDayResetAt: reset },
    { familyWeekly: { ...clear.familyWeekly, other: { ...family, utilization: 1 } } }]) {
    f.quotas.put({ ...clear, ...spent });
    expect((await f.request()).text).toContain('Provider quota exhausted');
  }
  f.quotas.put({ ...clear, fiveHourUtilization: .6, fiveHourResetAt: reset });
  await decide(f.tokens, false);
  expect((await f.request()).text).toContain('Pool quota threshold reached');
  expect(f.seen).toEqual(Array(3).fill('fixture-permitted'));
});

it.each([{ allowed: false }, { limit_reached: true }])('honors fresh Codex refusal %j until evidence expires', async refusal => {
  const f = await fixture('codex');
  const id = f.allowed.id;
  f.settings.fiveHourSwitchThreshold = .4;
  f.quotas.put(codexQuotaFromUsage(id, { rate_limit: {
    ...refusal, primary_window: { used_percent: 60, limit_window_seconds: 18000, reset_after_seconds: 3600 },
  } }, f.quotas.get(id), 1900000000000)!);
  expect((await f.request()).text).toContain('Provider quota exhausted');
  expect(f.seen).toEqual([]);
  f.advance(CODEX_BUDGET_MAX_AGE_MS + 1);
  expect((await f.request()).status).toBe(200);
});

it.each(['pass', 'withdraw', 'exhaust'] as const)('checks current quota policy on queue release (%s)', async mode => {
  const f = await scopedReplayFixture();
  const id = f.allowed.id;
  const expected = await f.tokens.clientQuotaPolicy('external_fixture');
  f.settings.fiveHourSwitchThreshold = .4;
  f.quotas.put({ ...f.quotas.get(id), limitWindows: [shortWindow(.5)] });
  let release!: () => void;
  f.transport.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve(Response.json({}));
  }));
  const first = f.request();
  await settleUntil(() => !!release);
  const second = f.request();
  try {
    await vi.waitFor(async () => {
      const row = (await f.hub.status()).accounts.find(a => a.id === id);
      expect(row?.queuedRequests).toBe(1);
    });
    if (mode === 'withdraw') await f.tokens.clientQuotaPolicy('external_fixture', { expected, enabled: false });
    if (mode === 'exhaust') f.quotas.put({ ...f.quotas.get(id), limitWindows: [shortWindow(1)] });
  } finally { release(); }
  expect((await first).status).toBe(200);
  const denied = await second;
  if (mode === 'pass') return expect(denied.status).toBe(200);
  expect(denied.status).toBe(403);
  expect(denied.text).toContain(mode === 'withdraw' ? 'Pool quota threshold reached' : 'Provider quota exhausted');
  expect(f.transport).toHaveBeenCalledTimes(1);
});

it('keeps ordinary thread traffic and purpose-bound clients on the shared account limited', async () => {
  const f = await fixture('codex');
  const id = f.allowed.id;
  await f.accounts.setEnabled(f.personal.id, false);
  await f.accounts.setAutopilotAllowed(id, true, false);
  f.settings.weeklyRules = { codex: { mode: 'fixed', ceiling: 50 } };
  f.quotas.put({ ...f.quotas.get(id), limitWindows: [{ ...shortWindow(.6), windowMinutes: 10080 }] });
  const thread = await f.tokens.forThread('host', 'project', 'session');
  const auto = await f.tokens.forIssuedClient('external_autopilot', 'project', 'autopilot', f.authority);
  expect((await f.request()).status).toBe(200);
  for (const key of [thread, auto, f.legacy]) expect((await f.request(key)).text).toContain('Pool quota threshold reached');
  await expect(enableException(f.tokens, 'external_fixture_legacy')).rejects.toThrow();
  expect(f.seen).toEqual(['Bearer fixture-permitted']);
});

it('preserves mixed nonweekly progressive caps when the provider supplies a weekly rule', async () => {
  const f = await fixture('codex');
  const id = f.allowed.id;
  await f.accounts.setCap(id, { early: .1, late: .2 });
  f.settings.weeklyRules = { codex: { mode: 'fixed', ceiling: 80 } };
  const week = { ...shortWindow(.7), windowMinutes: 10080 };
  const daily = { ...shortWindow(.3), slot: 'secondary' as const, windowMinutes: 1440 };
  await decide(f.tokens, false);
  f.quotas.put({ ...f.quotas.get(id), limitWindows: [week, daily] });
  expect((await f.request()).status).toBe(403);
  expect((await f.hub.status()).accounts.find(a => a.id === id)).toMatchObject({
    capReached: true, eligible: false, weeklySpending: { inherited: true, ceiling: .8 },
  });
  f.quotas.put({ ...f.quotas.get(id), limitWindows: [week, { ...daily, utilization: .05 }] });
  expect((await f.request()).status).toBe(200);
});

it('keeps model and network denials in force with an exception', async () => {
  const f = await scopedReplayFixture();
  await enableException(f.tokens);
  await f.accounts.setModelRules(f.allowed.id, [{ pattern: 'gpt-5.3-codex', mode: 'deny' }]);
  expect((await f.send()).status).not.toBe(200);
  await f.accounts.setModelRules(f.allowed.id, []);
  f.onGuard(async () => { throw new GuardRequiredError('codex'); });
  expect((await f.send()).status).toBe(503);
  expect(f.transport).not.toHaveBeenCalled();
  expect(f.fallback).not.toHaveBeenCalled();
});

async function catalogFixture(scoped = false) {
  const f = await fixture('codex');
  f.settings.maxConcurrentRequestsPerAccount = 1;
  await f.accounts.setEnabled(f.personal.id, false);
  const token = scoped ? f.token : f.legacy;
  const state = {current: true, missing: false, version: 1};
  const prepare = vi.fn(async () => {});
  f.acquire.mockImplementation(async () => ({
    assigned: true, profile: {...profile, version: state.version},
    assertCurrent() { if (!state.current) throw new EgressUnavailable(); },
    fetch: (_, admit) => state.missing ? undefined : async (...args) => {
      await prepare();
      return admit ? admit(() => f.transport(...args)) : f.transport(...args);
    },
  }));
  f.transport.mockImplementation(async () => catalog());
  const request = (url: string, key: string, signal?: AbortSignal, method = 'GET', version = 'one') =>
    f.hub.handle(new Request('https://pool.example' + url, {method, signal,
      headers: {authorization: 'Bearer ' + key, 'user-agent': version},
      ...(method === 'POST' ? {body: '{}'} : {})}), 'codex');
  const get = async (version = '1', signal?: AbortSignal, key = token, agent?: string) => {
    const response = await request('/v1/models?client_version=' + version, key, signal, 'GET', agent);
    return {status: response.status, text: await response.text(), headers: response.headers};
  };
  return {...f, get, request, token, send: f.transport, prepare, state, id: f.allowed.id};
}

const modelInfo = (slug: string, context = 64_000) => ({
  slug, display_name: slug, context_window: context, max_context_window: context * 2,
  visibility: 'list', supported_in_api: true, priority: 1, supported_reasoning_levels: [],
  model_messages: {instructions_template: 'fixture'}, shell_type: 'unified_exec',
  truncation_policy: {mode: 'tokens', limit: 10_000}, support_verbosity: true, experimental_supported_tools: [],
});
const catalog = (slug = 'sample') => Response.json({models: [modelInfo(slug)]}, {headers: {
  'set-cookie': 'example=private', 'x-request-id': 'private', 'x-codex-primary-used-percent': '10',
}});
function pendingCatalog() {
  let finish!: (response: Response) => void;
  const result = new Promise<Response>(resolve => { finish = resolve; });
  return {finish, result};
}

it('Codex catalog serves discovery while inference occupies the only slot and vice versa', async () => {
  const f = await catalogFixture();
  const inference = pendingCatalog(), models = pendingCatalog();
  f.send.mockImplementationOnce(() => inference.result).mockImplementationOnce(() => models.result);
  const generation = f.request('/v1/responses', f.token, undefined, 'POST');
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1));
  const read = f.get();
  try {
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2));
    inference.finish(Response.json({id: 'sample'}));
    await (await generation).text();
    const next = f.request('/v1/responses', f.token, undefined, 'POST');
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(3));
    await (await next).text();
  } finally {
    inference.finish(Response.json({}));
    models.finish(catalog());
    if (!(await generation).bodyUsed) await (await generation).text();
    await read;
  }
});

it('Codex catalog isolates query, client version, credential, account revision and egress with fixed expiry', async () => {
  const f = await catalogFixture();
  for (let i = 0; i < 2; i++) {
    const response = await f.get();
    expect(response.status).toBe(200);
    expect(response.text).toContain('sample');
    expect([...response.headers.keys()].sort()).toEqual(['cache-control', 'content-type']);
  }
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.prepare).toHaveBeenCalledTimes(2);
  await f.get('2');
  await f.get('1', undefined, f.token, 'two');
  expect(f.send).toHaveBeenCalledTimes(3);
  await f.tokens.rotate('external_fixture_legacy');
  await f.get(); // Still valid during rotation grace, but the revision changed.
  const current = await f.tokens.forIssuedClient('external_fixture_legacy', 'project');
  await f.get('1', undefined, current);
  expect(f.send).toHaveBeenCalledTimes(5);
  f.state.version++;
  await f.get();
  await f.accounts.writeSecret(f.id, {kind: 'oauth', accessToken: 'replacement', refreshToken: 'fixture', expiresAt: 2000000000000});
  await f.get();
  await f.accounts.setEnabled(f.id, false);
  expect((await f.get()).status).not.toBe(200);
  await f.accounts.setEnabled(f.id, true);
  await f.get();
  expect(f.send).toHaveBeenCalledTimes(8);
  f.advance(29_999);
  await f.get();
  expect(f.send).toHaveBeenCalledTimes(8);
  f.advance(1);
  await f.get();
  expect(f.send).toHaveBeenCalledTimes(9);
});

it('Codex catalog checks Guard, route, scope and rights before every hit without direct fallback', async () => {
  const f = await catalogFixture(true);
  await f.get();
  await f.get();
  expect(f.send).toHaveBeenCalledTimes(1);
  f.onGuard(async () => { throw new GuardRequiredError('codex'); });
  expect((await f.get()).status).toBe(503);
  f.onGuard(async () => {});
  f.state.current = false;
  expect((await f.get()).status).toBe(503);
  f.state.current = true;
  f.state.version++;
  expect((await f.get()).status).toBe(503);
  f.state.version--;
  f.prepare.mockImplementationOnce(async () => { await f.tokens.remove('external_fixture'); });
  expect((await f.get()).status).toBe(403);
  expect((await f.get()).status).toBe(401);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.fallback).not.toHaveBeenCalled();
});

it('Codex catalog fails closed on a missing assigned transport even without a client scope', async () => {
  const f = await catalogFixture();
  f.state.missing = true;
  expect((await f.get()).status).toBe(503);
  expect(f.fallback).not.toHaveBeenCalled();
});

it('Codex catalog keeps a follower alive when the first client disconnects', async () => {
  const f = await catalogFixture();
  const hold = pendingCatalog(), abort = new AbortController();
  f.send.mockImplementationOnce(() => hold.result);
  const first = f.get('1', abort.signal);
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1));
  const second = f.get();
  await vi.waitFor(() => expect(f.prepare).toHaveBeenCalledTimes(2));
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  try {
    expect((await first).status).toBe(499);
    expect(f.send.mock.calls[0]![1]?.signal?.aborted).toBe(false);
  } finally { hold.finish(catalog('shared')); }
  expect((await second).text).toContain('shared');
  expect((await f.get()).text).toContain('shared');
  expect(f.send).toHaveBeenCalledTimes(1);
});

it.each(['secret', 'permission', 'token', 'account', 'egress'] as const)(
  'Codex catalog rejects a late response after a %s change', async change => {
    const f = await catalogFixture(true);
    const hold = pendingCatalog();
    f.send.mockImplementationOnce(() => hold.result);
    const read = f.get();
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1));
    if (change === 'secret') await f.accounts.writeSecret(f.id, await f.accounts.readSecret(f.id));
    if (change === 'permission') await f.accounts.setProjects(f.id, {onlySelected: true, rules: []});
    if (change === 'token') await f.tokens.remove('external_fixture');
    if (change === 'account') await f.accounts.remove(f.id);
    if (change === 'egress') f.state.current = false;
    hold.finish(catalog('late'));
    const result = await read;
    expect(result.status).not.toBe(200);
    expect(result.text).not.toContain('late');
    expect(f.fallback).not.toHaveBeenCalled();
  });

it.each([401, 403])('Codex catalog invalidates every variant and pending fill on HTTP %i', async status => {
  const f = await catalogFixture();
  const hold = pendingCatalog();
  await f.get();
  f.send.mockImplementationOnce(() => hold.result);
  const old = f.get('pending');
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2));
  f.send.mockImplementationOnce(async () => Response.json({}, {status}));
  if (status === 401) {
    // A failed refresh must not hide a missing cache invalidation behind a new token.
    f.send.mockImplementationOnce(async () => new Response(null, {status: 503}));
  }
  expect((await f.get('denied')).status).not.toBe(200);
  hold.finish(catalog('late'));
  expect((await old).text).not.toContain('late');
  if (status === 403) {
    expect((await f.get()).status).toBe(200);
    expect((await f.get('pending')).status).toBe(200);
    expect(f.send).toHaveBeenCalledTimes(5);
  }
});

it('Codex catalog invalidates on inference denial before a delayed Guard recheck', async () => {
  const f = await catalogFixture();
  await f.get();
  const hold = pendingCatalog();
  let checking = false;
  f.send.mockImplementationOnce(async () => {
    f.onGuard(async () => {
      f.onGuard(async () => {});
      checking = true;
      await hold.result;
    });
    return new Response(null, {status: 403});
  });
  const denied = f.request('/v1/responses', f.token, undefined, 'POST');
  await vi.waitFor(() => expect(checking).toBe(true));
  try {
    expect((await f.get()).status).toBe(200);
    expect(f.send).toHaveBeenCalledTimes(3);
  } finally { hold.finish(catalog()); await (await denied).text(); }
});

it('Codex catalog forgets an abandoned flight without deleting its replacement', async () => {
  const f = await catalogFixture();
  const hold = pendingCatalog(), abort = new AbortController();
  f.send.mockImplementationOnce(() => hold.result);
  const first = f.get('1', abort.signal);
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1));
  abort.abort();
  expect((await first).status).toBe(499);
  expect(f.send.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  await f.get();
  hold.finish(catalog('late'));
  await new Promise(resolve => setImmediate(resolve));
  expect((await f.get()).text).toContain('sample');
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('Codex catalog never publishes a response refused by the postflight Guard', async () => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => {
    f.onGuard(async () => { throw new GuardRequiredError('codex'); });
    return catalog('blocked');
  });
  expect((await f.get()).status).toBe(503);
  f.onGuard(async () => {});
  expect((await f.get()).text).toContain('sample');
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('Codex catalog bounds readers and queue separately from inference', async () => {
  const f = await catalogFixture();
  const hold = pendingCatalog();
  f.send.mockImplementation(async () => { await hold.result; return catalog(); });
  const readers = Array.from({length: 25}, (_, i) => f.get(String(i)));
  try {
    const refused = await Promise.race(readers);
    expect(refused.status).toBe(503);
    expect(refused.headers.get('x-bb-pool-error')).toBe('POOL_QUEUE_FULL');
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(4));
  } finally { hold.finish(catalog()); }
  expect((await Promise.all(readers)).filter(r => r.status === 200)).toHaveLength(24);
});

it('Codex catalog does not cache errors, incomplete payloads, or a stale result on failure', async () => {
  const f = await catalogFixture();
  await f.get();
  f.advance(30_000);
  for (const response of [
    Response.json({}, {status: 503}), Response.json({}, {status: 429}),
    Response.json({models: []}), Response.json({models: [{}]}),
    Response.json({models: [{slug: 'error'}], error: {}}),
    new Response('{', {headers: {'content-type': 'application/json'}}),
    Response.json({models: [{slug: 'private'}]}, {headers: {'cache-control': 'no-store'}}),
    Response.json({models: [{slug: 'x'.repeat(512 * 1024)}]}),
  ]) {
    f.advance(5000);
    f.send.mockImplementationOnce(async () => response);
    const result = await f.get();
    expect(result.text).not.toContain('sample');
    expect(f.quotas.get(f.id).heldUntil).toBeNull();
  }
  f.advance(5000);
  expect((await f.get()).text).toContain('sample');
  expect(f.send).toHaveBeenCalledTimes(10);
});

it('Codex catalog honors fresh quota denial even on a hit', async () => {
  const f = await catalogFixture(true);
  await f.get();
  f.quotas.put({...f.quotas.get(f.id), fiveHourUtilization: 1, fiveHourResetAt: 2000000000000});
  expect((await f.get()).status).not.toBe(200);
  expect(f.send).toHaveBeenCalledTimes(1);
});

it('Codex catalog bounds entries and leaves other requests uncached', async () => {
  const f = await catalogFixture();
  for (let i = 0; i < 33; i++) await f.get(String(i));
  await f.get('0');
  await f.get('0');
  expect(f.send).toHaveBeenCalledTimes(34);
  for (const [path, method] of [['/v1/models', 'POST'], ['/v1/models/other', 'GET']] as const) {
    for (let i = 0; i < 2; i++) await (await f.request(path, f.token, undefined, method)).text();
  }
  expect(f.send).toHaveBeenCalledTimes(38);
});

it('Codex catalog does not queue behind inference pacing or alter its hold', async () => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => new Response(null, {status: 429, headers: {'retry-after': '30'}}));
  expect((await f.request('/v1/responses', f.token, undefined, 'POST')).status).toBe(429);
  const hold = f.quotas.get(f.id).heldUntil;
  expect(hold).not.toBeNull();
  expect((await f.get('1', AbortSignal.timeout(1500))).status).toBe(200);
  expect(f.quotas.get(f.id).heldUntil).toBe(hold);
});

it('Codex catalog uses the guarded default transport only for an unassigned account', async () => {
  const f = await catalogFixture();
  f.acquire.mockResolvedValue({assigned: false, profile: null, fetch: () => undefined});
  f.fallback.mockImplementation(async () => catalog());
  await f.get();
  expect((await f.get()).text).toContain('sample');
  expect(f.fallback).toHaveBeenCalledTimes(1);
  expect(f.send).not.toHaveBeenCalled();
  expect(f.fallback.mock.calls[0]![1]?.redirect).toBe('error');
});

it('Codex catalog refuses a changed upstream credential at the last dispatch check', async () => {
  const f = await catalogFixture();
  await f.get();
  f.prepare.mockImplementationOnce(async () => {
    await f.accounts.writeSecret(f.id, {kind: 'oauth', accessToken: 'changed', refreshToken: 'fixture', expiresAt: 2000000000000});
  });
  expect((await f.get()).status).toBe(403);
  expect(f.send).toHaveBeenCalledTimes(1);
});

it('Codex catalog requires an assigned route revision fence', async () => {
  const f = await catalogFixture();
  f.acquire.mockResolvedValue({assigned: true, profile, fetch: () => f.send});
  expect((await f.get()).status).toBe(503);
  expect(f.send).not.toHaveBeenCalled();
  expect(f.fallback).not.toHaveBeenCalled();
});

it('Codex catalog rechecks Guard after host preparation', async () => {
  const f = await catalogFixture();
  f.prepare.mockImplementationOnce(async () => {
    f.onGuard(async () => { throw new GuardRequiredError('codex'); });
  });
  expect((await f.get()).status).toBe(503);
  expect(f.send).not.toHaveBeenCalled();
});

it('Codex catalog separates upstream base URLs and refuses an expired queued hit', async () => {
  const f = await catalogFixture();
  await f.get();
  f.settings.codexUpstreamBaseUrl = 'https://chatgpt.com/other/catalog';
  await f.get();
  expect(f.send).toHaveBeenCalledTimes(2);
  f.prepare.mockImplementationOnce(async () => { f.advance(5000); });
  expect((await f.get()).status).toBe(503);
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('Codex catalog separates current and grace authorities through combined token lookup', async () => {
  const f = await catalogFixture();
  const combined = combinedTokens(new HubTokenStore(await directory()), f.tokens);
  const old = combined.catalogRevision(f.token);
  expect(old).toBeTruthy();
  await f.tokens.rotate('external_fixture_legacy');
  expect(combined.catalogRevision(f.token)).not.toBe(old);
  await f.tokens.remove('external_fixture_legacy');
  expect(combined.catalogRevision(f.token)).toBeUndefined();
});

it('Codex catalog accepts the persisted OAuth refresh with an ID token on the same assigned route', async () => {
  const f = await catalogFixture(true);
  f.send.mockImplementationOnce(async () => new Response(null, {status: 401}))
    .mockImplementationOnce(async () => Response.json({
      access_token: 'replacement', refresh_token: 'rotated', id_token: 'identity',
    }));
  expect((await f.get()).status).toBe(200);
  expect((await f.get()).status).toBe(200);
  expect(f.send).toHaveBeenCalledTimes(3);
  expect(new Headers(f.send.mock.calls[2]![1]?.headers).get('authorization')).toBe('Bearer replacement');
  expect(f.fallback).not.toHaveBeenCalled();
});

it('Codex catalog stays independent of a long unassigned inference retry delay', async () => {
  const f = await catalogFixture();
  f.acquire.mockResolvedValue({assigned: false, profile: null, fetch: () => undefined});
  f.fallback.mockImplementationOnce(async () => new Response(null, {status: 429, headers: {'retry-after': '30'}}))
    .mockImplementationOnce(async () => catalog());
  expect((await f.request('/v1/responses', f.token, undefined, 'POST')).status).toBe(429);
  expect((await f.get('1', AbortSignal.timeout(1500))).status).toBe(200);
  expect(f.fallback).toHaveBeenCalledTimes(2);
});

it.each([
  ['quota', 401], ['quota', 403], ['OAuth', 401], ['OAuth', 403],
] as const)('Codex catalog invalidates during %s HTTP %i before the next Guard read', async (stage, status) => {
  const f = await catalogFixture();
  vi.mocked(f.hub.refreshUsage).mockRestore();
  // Warm the cache one millisecond before a proactive OAuth refresh becomes due.
  if (stage === 'OAuth') f.advance(86_400_000 - 300_001);
  expect((await f.get()).status).toBe(200);
  const hold = pendingCatalog();
  f.send.mockImplementationOnce(() => hold.result);
  const pending = f.get('pending');
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2));
  if (stage === 'OAuth') f.advance(1);
  let checked = false;
  f.send.mockImplementationOnce(async () => {
    f.onGuard(async () => {
      f.onGuard(async () => {});
      checked = true;
      // The response must invalidate the cache even when Guard prevents the
      // adapter from seeing the status or replacing the upstream credential.
      throw new GuardRequiredError('codex');
    });
    return new Response(null, {status});
  });
  await f.hub.refreshUsage(f.id, true);
  hold.finish(catalog('obsolete'));
  const late = await pending;
  expect(checked).toBe(true);
  expect(String(f.send.mock.calls[2]![0])).toMatch(stage === 'OAuth' ? /oauth\/token$/ : /usage$/);
  expect(late.text).not.toContain('obsolete');
  if (stage === 'OAuth') f.send.mockImplementationOnce(async () => new Response(null, {status: 503}));
  expect((await f.get()).status).toBe(200);
  expect(f.send).toHaveBeenCalledTimes(stage === 'OAuth' ? 5 : 4);
  expect(f.fallback).not.toHaveBeenCalled();
});

it.each([302, 403, 429, 503])('Codex catalog discards error bodies for HTTP %i and preserves status', async status => {
  const f = await catalogFixture(true);
  f.send.mockImplementationOnce(async () => Response.json({detail: 'private-upstream-detail'}, {status}));
  const result = await f.get();
  expect(result.status).toBe(status);
  expect(result.text).not.toContain('private-upstream-detail');
  f.advance(5000);
  expect((await f.get()).status).toBe(200);
  expect(f.send).toHaveBeenCalledTimes(2);
});

it.each([401, 403, 429, 503])('Codex catalog rechecks revoked readers on HTTP %i', async status => {
  const f = await catalogFixture(true);
  const hold = pendingCatalog();
  f.send.mockImplementationOnce(() => hold.result);
  const read = f.get();
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1));
  await f.tokens.remove('external_fixture');
  hold.finish(Response.json({detail: 'private-upstream-detail'}, {status, headers: {'retry-after': '123'}}));
  const result = await read;
  expect(result.text).not.toContain('private-upstream-detail');
  expect(result.headers.has('retry-after')).toBe(false);
  expect(result.status).toBe(403);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.fallback).not.toHaveBeenCalled();
});

it('Codex catalog evicts the warm default-route entry after a quota refusal', async () => {
  const f = await catalogFixture();
  vi.mocked(f.hub.refreshUsage).mockRestore();
  f.acquire.mockResolvedValue({assigned: false, profile: null, fetch: () => undefined});
  f.fallback.mockImplementationOnce(async () => catalog('before'))
    .mockImplementationOnce(async () => new Response(null, {status: 403}))
    .mockImplementationOnce(async () => catalog('after'));
  expect((await f.get()).text).toContain('before');
  await f.hub.refreshUsage(f.id, true);
  expect((await f.get()).text).toContain('after');
  expect(f.fallback).toHaveBeenCalledTimes(3);
  expect(f.send).not.toHaveBeenCalled();
});

it('delivers full multi-model metadata to a burst of 24 readers and discovers changes after expiry', async () => {
  const f = await catalogFixture();
  const models = Array.from({length: 13}, (_, index) => ({
    ...modelInfo(`fixture-${index}`, 80_000 + index),
    model_messages: {instructions_template: 'extended instructions '.repeat(2500)},
  }));
  const hold = pendingCatalog();
  f.send.mockImplementationOnce(() => hold.result);
  const admitted = vi.spyOn(CodexModels.prototype, 'read');
  const reads = Array.from({length: 24}, () => f.get());
  try { await vi.waitFor(() => expect(admitted).toHaveBeenCalledTimes(24)); }
  finally { hold.finish(Response.json({models})); }
  const burst = await Promise.all(reads);
  expect(burst.map(r => r.status)).toEqual(Array(24).fill(200));
  const events = f.diagnostics.mock.calls.map(([event]) => event);
  expect(events).toHaveLength(24);
  expect(events.filter(e => e.cache === 'miss')).toHaveLength(1);
  expect(events.filter(e => e.cache === 'joined')).toHaveLength(23);
  const wire = JSON.stringify({models});
  expect(wire.length).toBeGreaterThan(512 * 1024);
  expect(burst.every(r => r.text === wire)).toBe(true);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect((await f.get()).text).toBe(wire);
  f.advance(300_001);
  models[1]!.max_context_window = 200_000;
  f.send.mockImplementationOnce(async () => Response.json({models}));
  expect(JSON.parse((await f.get()).text).models[1]).toEqual(models[1]);
  expect(f.send).toHaveBeenCalledTimes(2);
});

it.each(['invalid','empty','partial','names','oversize','network','429','503'])(
  'bounds a burst after %s and recovers without clearing state', async cause => {
    const f = await catalogFixture();
    f.send.mockImplementation(async () => {
      switch (cause) {
        case 'invalid': return new Response('{', {headers: {'content-type': 'application/json'}});
        case 'empty': return Response.json({models: []});
        case 'partial': return Response.json({models: [modelInfo('truncated')]}, {headers: {'content-range': 'bytes 0-5/100'}});
        case 'names': return Response.json({models: [{slug: 'incomplete'}]});
        case 'oversize': return Response.json({models: [modelInfo('x'.repeat(2 * 1024 * 1024))]});
        case 'network': throw new Error('fixture-private');
        default: return new Response('private', {status: Number(cause)});
      }
    });
    const results = await Promise.all(Array.from({length: 24}, () => f.get()));
    expect(results.every(r => r.status >= 400 && !r.text.includes('private'))).toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
    f.advance(5000);
    f.send.mockImplementation(async () => catalog('restored'));
    expect((await f.get()).text).toContain('restored');
    expect(f.send).toHaveBeenCalledTimes(2);
  },
);

it('never reuses a complete no-store catalog or a shorter-lived upstream response past its lifetime', async () => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => Response.json({models: [modelInfo('one')]}, {headers: {'cache-control':'no-store'}}))
    .mockImplementationOnce(async () => Response.json({models: [modelInfo('two')]}, {headers: {'cache-control':'max-age=1'}}));
  expect((await f.get()).text).toContain('one');
  expect((await f.get()).text).toContain('two');
  f.advance(1001);
  expect((await f.get()).text).toContain('sample');
});

it.each([1300, 1000, 600])('counts %i ms spent reading the catalog body against upstream freshness', async delay => {
  const f = await catalogFixture();
  const wire = JSON.stringify({models: [modelInfo('slow')]});
  f.send.mockImplementationOnce(async () => new Response(new ReadableStream({
    pull(controller) {
      f.advance(delay);
      controller.enqueue(new TextEncoder().encode(wire));
      controller.close();
    },
  }, {highWaterMark: 0}), {headers: {'content-type': 'application/json', 'cache-control': 'max-age=1'}}));
  expect((await f.get()).text).toBe(wire);
  if (delay < 1000) {
    expect((await f.get()).text).toBe(wire);
    expect(f.diagnostics).toHaveBeenLastCalledWith(expect.objectContaining({cache: 'hit', ageMs: delay}));
    f.advance(1000 - delay);
  } else {
    expect(f.diagnostics).toHaveBeenLastCalledWith(expect.objectContaining({cache: 'bypass'}));
  }
  expect((await f.get()).text).toContain('sample');
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('delivers an original catalog fill that expires during postflight but does not publish it', async () => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => {
    f.advance(600);
    f.onGuard(async () => { f.advance(800); f.onGuard(async () => {}); });
    return Response.json({models: [modelInfo('original')]}, {headers: {'cache-control': 'max-age=1'}});
  });
  const first = await f.get();
  expect(first.status).toBe(200);
  expect(first.text).toContain('original');
  expect(f.diagnostics).toHaveBeenLastCalledWith(expect.objectContaining({cache: 'bypass', failure: null}));
  expect((await f.get()).text).toContain('sample');
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('withholds a cached catalog hit that expires during postflight without reporting a policy denial', async () => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => Response.json({models: [modelInfo('old')]},
    {headers: {'cache-control': 'max-age=1'}}));
  expect((await f.get()).text).toContain('old');
  f.advance(600);
  const read = CodexModels.prototype.read;
  vi.spyOn(CodexModels.prototype, 'read').mockImplementationOnce(function (this: CodexModels, ...args) {
    const hit = read.apply(this, args);
    f.onGuard(async () => { f.advance(800); f.onGuard(async () => {}); });
    return hit;
  });
  const expired = await f.get();
  expect(expired.status).toBe(503);
  expect(expired.text).not.toContain('old');
  expect(f.diagnostics).toHaveBeenLastCalledWith(expect.objectContaining({cache: 'hit', failure: 'expired'}));
  expect((await f.get()).text).toContain('sample');
  expect(f.send).toHaveBeenCalledTimes(2);
});

it.each(['access', 'guard'] as const)('ends catalog %s at the HTTP deadline even when a read ignores abort', async stage => {
  const f = await catalogFixture();
  const started = pendingCatalog(), pending = pendingCatalog();
  const read = vi.fn(async () => {
    started.finish(catalog());
    await pending.result;
    return {schema: 'bb-vpn-guard/network-decision/1', allowed: true, reason: 'connected'};
  });
  if (stage === 'access') {
    const authenticate = f.tokens.authenticateContext.bind(f.tokens);
    vi.spyOn(f.tokens, 'authenticateContext').mockImplementationOnce(async token => {
      await read();
      return authenticate(token);
    });
  } else {
    const guard = createGuardNetworkCheck(read);
    f.onGuard(async () => { await guard('codex'); });
  }
  const completed = vi.fn();
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
  const request = f.get().then(completed);
  try {
    await started.result;
    // Preparation reads real files, which do not follow the fake clock.
    while (stage === 'guard' && !f.prepare.mock.calls.length) await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(4999);
    expect(completed).not.toHaveBeenCalled();
    if (stage === 'guard') expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({status: 503}));
    expect(f.diagnostics).toHaveBeenCalledWith(expect.objectContaining({stage, failure: 'timeout'}));
    expect(f.hub.maintenanceActivity()).toBe(0);
  } finally {
    pending.finish(catalog());
    vi.useRealTimers();
    await request;
  }
  expect(f.diagnostics).toHaveBeenCalledTimes(1);
  // A sessionless read prepares its route while Guard is pending. It never uses it.
  if (stage === 'access') expect(f.acquire).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

/** Answers each Guard check by hand, in the order they were asked. */
function manualGuard(f: Awaited<ReturnType<typeof catalogFixture>>) {
  const checks: Array<{allow: () => void; refuse: () => void}> = [];
  f.onGuard(() => new Promise<void>((resolve, reject) => {
    checks.push({allow: resolve, refuse: () => reject(new GuardRequiredError('codex'))});
  }));
  return checks;
}
const untouched = async (f: Awaited<ReturnType<typeof catalogFixture>>) => {
  expect(f.send).not.toHaveBeenCalled();
  expect((await f.accounts.list()).every(account => account.lastUsedAt === null)).toBe(true);
  expect(f.affinity.loadProjectActiveAccounts().size).toBe(0);
};

it('prepares a sessionless catalog while the entry check runs, but sends and records nothing before both checks', async () => {
  const f = await catalogFixture();
  const checks = manualGuard(f), read = f.get();
  // The route is ready and the dispatch check is asked before the entry check has answered.
  await vi.waitFor(() => expect(checks).toHaveLength(2));
  expect(f.prepare).toHaveBeenCalledTimes(1);
  checks[1]!.allow();
  await new Promise(resolve => setTimeout(resolve, 20));
  await untouched(f);
  checks[0]!.allow();
  await vi.waitFor(() => expect(checks).toHaveLength(3));
  expect(f.send).toHaveBeenCalledTimes(1);
  checks[2]!.allow();
  expect((await read).status).toBe(200);
  expect((await f.accounts.list()).find(account => account.id === f.id)!.lastUsedAt).not.toBeNull();
});

it.each([0, 1])('sends and records nothing when Guard check %i refuses, whatever the other one says', async refused => {
  const f = await catalogFixture();
  const checks = manualGuard(f), read = f.get();
  await vi.waitFor(() => expect(checks).toHaveLength(2));
  checks[1 - refused]!.allow();
  checks[refused]!.refuse();
  const response = await read;
  expect(response.status).toBe(503);
  expect(response.headers.get('x-bb-pool-error')).toBe('VPN_GUARD_BLOCKED');
  await untouched(f);
});

it('asks Guard again at the dispatch when the entry check finished during preparation', async () => {
  const f = await catalogFixture();
  let prepared!: () => void;
  f.prepare.mockImplementationOnce(() => new Promise<void>(resolve => { prepared = resolve; }));
  const checks = manualGuard(f), read = f.get();
  await vi.waitFor(() => expect(f.prepare).toHaveBeenCalledTimes(1));
  checks[0]!.allow();
  await new Promise(resolve => setTimeout(resolve, 5));
  prepared();
  await vi.waitFor(() => expect(checks).toHaveLength(2));
  expect(f.send).not.toHaveBeenCalled();
  checks[1]!.refuse();
  expect((await read).status).toBe(503);
  await untouched(f);
});

it('does not refresh a token or change the account before the entry check answers', async () => {
  const f = await catalogFixture();
  f.advance(86_400_000 - 1000);
  const checks = manualGuard(f), read = f.get();
  await vi.waitFor(() => expect(f.acquire).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(checks).toHaveLength(1);
  await untouched(f);
  checks[0]!.refuse();
  expect((await read).headers.get('x-bb-pool-error')).toBe('VPN_GUARD_BLOCKED');
  await untouched(f);
  f.onGuard(async () => {});
  await f.get();
  expect(String(f.send.mock.calls[0]![0])).toContain('/oauth/token');
});

it('waits for the entry check before a session may gain a route', async () => {
  const f = await catalogFixture();
  const checks = manualGuard(f);
  const key = await f.tokens.forThread('host', 'project', 'thread');
  const read = f.get('1', undefined, key);
  await vi.waitFor(() => expect(checks).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(f.acquire).not.toHaveBeenCalled();
  checks[0]!.refuse();
  expect((await read).headers.get('x-bb-pool-error')).toBe('VPN_GUARD_BLOCKED');
  expect(f.acquire).not.toHaveBeenCalled();
  await untouched(f);
});

it('reports the Guard refusal rather than a local one that was found first', async () => {
  const f = await catalogFixture();
  await f.accounts.setEnabled(f.id, false);
  const checks = manualGuard(f);
  const read = f.get();
  await vi.waitFor(() => expect(checks).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 20));
  checks[0]!.refuse();
  expect((await read).headers.get('x-bb-pool-error')).toBe('VPN_GUARD_BLOCKED');
  f.onGuard(async () => {});
  expect((await f.get()).headers.get('x-bb-pool-error')).not.toBe('VPN_GUARD_BLOCKED');
});

it('ties a canceled read to the Guard check it was waiting for and to a gateway label', async () => {
  const f = await catalogFixture();
  const events: string[] = [];
  let answer!: (value: unknown) => void, asked = () => {};
  const guard = createGuardNetworkCheck((_provider, _signal, trace) => {
    trace.stage('guard-rpc');
    return new Promise(resolve => { answer = resolve; });
  }, undefined, event => events.push(event.checkId));
  f.onGuard(async link => { const check = guard('codex', undefined, link); asked(); await check; });
  const other = guard('codex').catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 30));
  const id = 'ab'.repeat(16);
  const send = async (label: string) => {
    const gone = new AbortController();
    // The caller leaves as soon as its read has asked Guard.
    const read = f.hub.handle(new Request('https://pool.example/v1/models?client_version=1', {signal: gone.signal,
      headers: {authorization: 'Bearer ' + f.token, 'x-request-id': label}}), 'codex');
    asked = () => gone.abort();
    expect((await read).status).toBe(499);
    return f.diagnostics.mock.lastCall![0];
  };
  const event = await send(id);
  expect(event).toMatchObject({failure: 'canceled', arrivedAt: 1900000000000, gateway: 'd2f9fa9d99bb30b2', loopLagMs: expect.any(Number),
    guard: expect.arrayContaining([{phase: 'entry', checkId: expect.any(String), joined: true, ageMs: expect.any(Number), atMs: expect.any(Number),
      waitMs: expect.any(Number), outcome: 'pending', attempt: 1, stage: 'guard-rpc'}])});
  expect(event.guard[0].ageMs).toBeGreaterThanOrEqual(20);
  expect(JSON.stringify(event)).not.toContain(id);
  for (const label of ['private', id.toUpperCase(), id + '0', id.slice(1)]) expect((await send(label)).gateway).toBeUndefined();
  answer({schema: 'bb-vpn-guard/network-decision/1', allowed: true, reason: 'connected'});
  await other;
  // The shared check outlived its reader and is logged under the same identifier.
  expect(events).toContain(event.guard[0].checkId);
  expect(f.send).not.toHaveBeenCalled();
});

it('answers the next ready() of a 0.4.150 relay after one timed-out read, while the lost check still runs', {timeout: 15_000}, async () => {
  const f = await catalogFixture();
  let lost: string | undefined;
  const read = vi.fn(async (_provider: unknown, _signal: AbortSignal, trace: {checkId: string}) =>
    trace.checkId === (lost ??= trace.checkId) ? new Promise(() => {}) :
      {schema: 'bb-vpn-guard/network-decision/1', allowed: true, reason: 'connected'});
  const guard = createGuardNetworkCheck(read);
  f.onGuard(async link => { await guard('codex', undefined, link); });
  const relay = codexRelay({base: '', now: () => 0, maintenance: {nativeAdmission: 'open'} as never, permits: () => true,
    target: () => ({url: 'https://pool.example/v1', token: f.token}), catalogVersion: '1.0.0',
    send: (url, init) => f.hub.handle(new Request(String(url), {signal: init!.signal, headers: init!.headers}), 'codex')});
  expect(await relay.ready({hostId: 'host'})).toBe(false);
  expect(f.send).not.toHaveBeenCalled();
  const began = performance.now();
  expect(await relay.ready({hostId: 'host'})).toBe(true);
  expect(performance.now() - began).toBeLessThan(1000);
});

it('preserves a prompt Guard refusal but classifies a late refusal as catalog timeout', async () => {
  const f = await catalogFixture();
  f.onGuard(async () => { throw new GuardRequiredError('codex'); });
  expect((await f.get()).headers.get('x-bb-pool-error')).toBe('VPN_GUARD_BLOCKED');
  f.onGuard(async () => {
    f.advance(5000);
    throw new GuardRequiredError('codex', true, 'timeout');
  });
  expect((await f.get()).headers.get('x-bb-pool-error')).toBe('POOL_QUEUE_TIMEOUT');
  expect(f.diagnostics).toHaveBeenLastCalledWith(expect.objectContaining({failure: 'timeout'}));
  expect(f.send).not.toHaveBeenCalled();
});

it('accounts for preflight in the catalog budget and reports only bounded diagnostics', async () => {
  const f = await catalogFixture();
  f.onGuard(async () => { f.advance(100); f.onGuard(async () => {}); });
  const first = await f.get('private-query');
  expect(first.status).toBe(200);
  expect(f.diagnostics.mock.calls[0]![0]).toMatchObject({
    status: 200, failure: null, dispatchBudgetMs: 4900, bytes: first.text.length, cache: 'miss',
    stageMs: {access: expect.any(Number), routing: expect.any(Number), queue: expect.any(Number),
      guard: expect.any(Number), headers: expect.any(Number), body: expect.any(Number),
      validate: expect.any(Number), delivery: expect.any(Number)},
  });
  f.advance(1000);
  await f.get('private-query');
  expect(f.diagnostics.mock.calls[1]![0]).toMatchObject({cache: 'hit', ageMs: 1000});
  f.onGuard(async () => { f.advance(5001); });
  expect((await f.get('private-query')).status).toBe(503);
  expect(f.diagnostics.mock.calls[2]![0]).toMatchObject({cache: 'none', failure: 'timeout'});
  expect(f.send).toHaveBeenCalledTimes(1);
  for (const value of ['private', f.id, f.token, 'fixture', 'sample', 'Bearer'])
    expect(JSON.stringify(f.diagnostics.mock.calls)).not.toContain(value);
});

/** Milliseconds the last read spent in each part of `delivery`. */
const deliverySteps = (f: Awaited<ReturnType<typeof catalogFixture>>) => {
  const {points, end} = f.timings.mock.lastCall![0], steps: Record<string, number> = {};
  for (const [i, {name, at}] of points.entries())
    if (name.startsWith('delivery.')) steps[name.slice(9)] = (steps[name.slice(9)] ?? 0) + (points[i + 1]?.at ?? end) - at;
  return steps;
};

it.each(['guard', 'policy'] as const)('separates the final %s check from the preparation of a catalog', async slow => {
  const f = await catalogFixture();
  // Only the clock moves, so a busy machine cannot blur the steps.
  const now = performance.now.bind(performance);
  let skipped = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now() + skipped);
  const pause = async () => { skipped += 60_000; };
  f.send.mockImplementationOnce(async () => {
    // From here on only the checks after the response are left.
    if (slow === 'guard') f.onGuard(pause);
    else {
      const snapshot = f.accounts.withSnapshot.bind(f.accounts);
      vi.spyOn(f.accounts, 'withSnapshot').mockImplementationOnce(async action => { await pause(); return snapshot(action); });
    }
    return new Response(largeCatalog, {headers: {'content-type': 'application/json'}});
  });
  expect(await negotiated(f, {'accept-encoding': 'gzip'})).toMatchObject({status: 200, coding: 'gzip'});
  const steps = deliverySteps(f), event = f.diagnostics.mock.lastCall![0];
  expect(Object.keys(steps)).toEqual(['prepare', 'gzip', 'guard', 'policy', 'handover']);
  expect(Object.entries(steps).filter(([, ms]) => ms >= 60_000).map(([name]) => name)).toEqual([slow]);
  // Both lines describe the same read, and the catalog line still knows one delivery stage.
  const {arrivedAt, start, end, status} = f.timings.mock.lastCall![0];
  expect([event.arrivedAt, event.durationMs, event.status]).toEqual([arrivedAt, Math.round(end - start), status]);
  expect(Object.keys(event.stageMs)).toEqual(['access', 'routing', 'queue', 'guard', 'headers', 'body', 'validate', 'delivery']);
  expect(Math.abs(event.stageMs.delivery - Object.values(steps).reduce((a, b) => a + b))).toBeLessThanOrEqual(1);
});

it.each(['guard', 'policy'] as const)('shows that a canceled read was left in the final %s check', async step => {
  const f = await catalogFixture();
  const reader = new AbortController();
  const leave = () => new Promise<never>((_, reject) => { reader.abort(); setTimeout(() => reject(Error('synthetic')), 5); });
  f.send.mockImplementationOnce(async () => {
    if (step === 'guard') f.onGuard(leave);
    else vi.spyOn(f.accounts, 'withSnapshot').mockImplementationOnce(leave);
    return catalog();
  });
  expect((await f.get('private-query', reader.signal)).status).toBe(499);
  const read = f.timings.mock.lastCall![0];
  expect([read.status, read.points.at(-1)!.name]).toEqual([499, 'delivery.' + step]);
  expect(f.diagnostics.mock.lastCall![0]).toMatchObject({stage: 'delivery', failure: 'canceled'});
  for (const value of ['private', f.id, f.token, 'fixture', 'sample', 'Bearer', 'external', 'project'])
    expect(JSON.stringify(f.timings.mock.calls)).not.toContain(value);
});

it('answers a catalog read whatever its diagnostics do', async () => {
  const f = await catalogFixture();
  const fail = () => { throw Error('synthetic'); };
  f.diagnostics.mockImplementationOnce(fail);
  expect((await f.get('1')).status).toBe(200);
  // One failing listener does not silence the other.
  expect(f.timings).toHaveBeenCalledTimes(1);
  f.timings.mockImplementationOnce(fail);
  expect((await f.get('2')).status).toBe(200);
  expect([f.diagnostics.mock.calls.length, f.timings.mock.calls.length]).toEqual([2, 2]);
});

it('does not pool thread credentials or project catalogs, even on one machine', async () => {
  const f = await catalogFixture();
  const keys = await Promise.all(['project', 'other'].flatMap(project =>
    ['first', 'second'].map(thread => f.tokens.forThread('host', project, thread))));
  const results = await Promise.all(keys.map(key => f.get('1', undefined, key)));
  expect(results.map(r => r.status)).toEqual([200, 200, 200, 200]);
  expect(f.send).toHaveBeenCalledTimes(4);
});

it('does not cache an ID list as model metadata', async () => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => Response.json({data: [{id: 'listing'}]}));
  expect((await f.get()).text).toContain('listing');
  expect((await f.get()).text).toContain('sample');
  expect(f.send).toHaveBeenCalledTimes(2);
});

it.each([
  {data: []}, {data: [null]}, {data: [{id: 'ok'}, {id: ' '}]}, {data: [{id: 42}]},
  ...[
    {experimental_supported_tools: ['valid', null]}, {experimental_supported_tools: [{}]},
    {supported_reasoning_levels: [null]}, {supported_reasoning_levels: ['high']},
    {supported_reasoning_levels: [{effort: 'high'}]},
    {supported_reasoning_levels: [{effort: 1, description: 'example'}]},
    {supported_reasoning_levels: [{effort: 'high', description: null}]},
    {model_messages: null}, {model_messages: {}}, {model_messages: []},
    {base_instructions: 'fallback', model_messages: {instructions_template: 1}},
  ].map(fields => ({models: [modelInfo('first'), {...modelInfo('bad'), ...fields}]})),
])('rejects malformed catalog elements without caching them (case %#)', async payload => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => Response.json(payload));
  expect((await f.get()).status).toBe(502);
  f.advance(1000);
  expect((await f.get()).text).toContain('sample');
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('preserves Codex instruction alternatives and typed catalog elements byte for byte', async () => {
  const f = await catalogFixture();
  const models = [null, {}, {instructions_template: null}, undefined].map((model_messages, index) => ({
    ...modelInfo(`valid-${index}`), model_messages, base_instructions: 'default instructions',
    supported_reasoning_levels: [{effort: 'high', description: 'example'}],
    experimental_supported_tools: ['example'],
  }));
  f.send.mockImplementationOnce(async () => Response.json({models}));
  expect((await f.get()).text).toBe(JSON.stringify({models}));
  expect((await f.get()).text).toBe(JSON.stringify({models}));
  expect(f.send).toHaveBeenCalledTimes(1);
});

it.each(['shell_type', 'truncation_policy', 'experimental_supported_tools', 'support_verbosity'])(
  'rejects a catalog missing required %s even on a different row', async field => {
    const f = await catalogFixture();
    const models = [modelInfo('one'), {...modelInfo('two'), [field]: undefined}];
    f.send.mockImplementationOnce(async () => Response.json({models}));
    expect((await f.get()).status).toBe(502);
    expect(f.diagnostics.mock.calls[0]![0]).toMatchObject({failure: 'incomplete'});
  },
);

it('passes optional window metadata through without inventing or caching a window', async () => {
  const f = await catalogFixture();
  const models = [{...modelInfo('first'), context_window: undefined, max_context_window: undefined}];
  f.send.mockImplementationOnce(async () => Response.json({models}));
  expect((await f.get()).text).toBe(JSON.stringify({models}));
  expect((await f.get()).text).toContain('sample');
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('invalidates an uncached catalog still in the postflight check on a parallel denial', async () => {
  const f = await catalogFixture();
  const hold = pendingCatalog();
  let checking = false;
  f.send.mockImplementationOnce(async () => {
    f.onGuard(async () => {
      f.onGuard(async () => {});
      checking = true;
      await hold.result;
    });
    return Response.json({models: [modelInfo('held')]}, {headers: {'cache-control': 'no-store'}});
  }).mockImplementationOnce(async () => new Response(null, {status: 403}));
  const first = f.get();
  try {
    await vi.waitFor(() => expect(checking).toBe(true));
    expect((await f.get('other')).status).toBe(403);
  } finally { hold.finish(catalog()); }
  const result = await first;
  expect(result.status).toBe(403);
  expect(result.text).not.toContain('held');
});

it('keeps a private catalog within a credential and honors the shorter upstream lifetime', async () => {
  const f = await catalogFixture();
  const models = [modelInfo('primary'), {...modelInfo('optional'), context_window: null}];
  f.send.mockImplementation(async () => Response.json({models}, {headers: {
    'cache-control': 'private, max-age=20', age: '2', expires: '0',
  }}));
  const first = await f.get();
  expect(first.text).toBe(JSON.stringify({models}));
  f.advance(17_999);
  expect((await f.get()).text).toBe(first.text);
  expect(f.send).toHaveBeenCalledTimes(1);
  await f.get('1', undefined, await f.tokens.forThread('host', 'project', 'other'));
  expect(f.send).toHaveBeenCalledTimes(2);
  f.advance(1);
  await f.get();
  expect(f.send).toHaveBeenCalledTimes(3);
});

it.each([
  [{'cache-control':'private, no-store'}, 'no-store'],
  [{'cache-control':'no-cache="opaque"'}, 'no-cache'],
  [{pragma:'no-cache'}, 'no-cache'],
  [{vary:'*'}, 'vary'],
  [{expires:'0'}, 'expires'],
  [{'cache-control':'max-age=0'}, 'expired'],
  [{'cache-control':'max-age=unknown'}, 'invalid-age'],
] as const)('reports bounded bypass reasons and never reuses forbidden metadata (%#)', async (headers, reason) => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => Response.json({models: [modelInfo('opaque')]}, {headers}));
  expect((await f.get()).status).toBe(200);
  expect(f.diagnostics.mock.calls[0]![0]).toMatchObject({cache:'bypass', bypassReason:reason});
  expect(JSON.stringify(f.diagnostics.mock.calls)).not.toContain('opaque');
  expect((await f.get()).text).toContain('sample');
});

it('compresses only negotiated large catalogs, keeping the decoded bytes and respecting no-transform', async () => {
  const f = await catalogFixture();
  const wire = JSON.stringify({models:[{...modelInfo('large'),base_instructions:'instruction '.repeat(60_000)}]});
  f.send.mockImplementation(async () => new Response(wire,{headers:{'content-type':'application/json'}}));
  const get = (encoding:string, query='1') => f.hub.handle(new Request('https://pool.example/v1/models?client_version='+query,
    {headers:{authorization:'Bearer '+f.token,'accept-encoding':encoding,'user-agent':'one'}}),'codex');
  const zipped = await get('zstd, gzip');
  expect(zipped.headers.get('content-encoding')).toBe('gzip');
  expect(zipped.headers.get('vary')).toBe('Accept-Encoding');
  const bytes = Buffer.from(await zipped.arrayBuffer());
  expect(bytes.length).toBeLessThan(wire.length / 5);
  expect(gunzipSync(bytes).toString()).toBe(wire);
  expect(await (await get('gzip;q=0, *')).text()).toBe(wire);
  expect(await (await get('br')).text()).toBe(wire);
  expect(f.send).toHaveBeenCalledTimes(1);
  f.send.mockImplementationOnce(async () => new Response(wire,{headers:{
    'content-type':'application/json','cache-control':'no-transform',
  }}));
  expect(await (await get('gzip','2')).text()).toBe(wire);
});

const largeCatalog = JSON.stringify({models: [{...modelInfo('large'), base_instructions: 'instruction '.repeat(6000)}]});
it.each([
  // Plain JSON is acceptable: by default, by name, or as an exception to a refused wildcard.
  ['gzip', 'skip'], ['GZip', 'skip'], ['gzip, br;q=0.5', 'skip'], ['gzip, *', 'skip'], ['gzip, *;q=0.5', 'skip'],
  ['identity, gzip', 'skip'], ['gzip, Identity;Q=0.001', 'skip'], ['gzip,, identity;q=1.000,', 'skip'],
  ['gzip, *;q=0, identity;q=0.1', 'skip'], ['identity;q=1, gzip, *;q=0', 'skip'], ['gzip, identity, IDENTITY;q=0.5', 'skip'],
  // Plain JSON is refused by name or by the wildcard.
  ['gzip, identity;q=0', 'keep'], ['IDENTITY;Q=0.000 , gzip', 'keep'], ['gzip, identity\t;\tq=0.', 'keep'],
  ['gzip, *;q=0', 'keep'], ['*;q=0.0, gzip;q=1', 'keep'], ['gzip, *, identity;q=0', 'keep'],
  // Contradictory or malformed: nothing proves that plain JSON is acceptable.
  ['gzip, identity;q=0, identity', 'keep'], ['gzip, identity;q=1, identity;q=0', 'keep'], ['gzip, *;q=0, *', 'keep'],
  ['gzip, identity;q=2', 'keep'], ['gzip, identity;q=0.0001', 'keep'], ['gzip, identity;q=', 'keep'], ['gzip, identity;q=-0', 'keep'],
  ['gzip, identity;level=1', 'keep'], ['gzip, *;q=none', 'keep'], ['gzip, ident ity', 'keep'], ['gzip, "identity"', 'keep'],
] as const)('late in a read, %j lets the pool %s compression', async (offer, expected) => {
  const f = await catalogFixture();
  const read = async (version: string, spentMs: number) => {
    f.send.mockImplementationOnce(async () => {
      f.advance(spentMs);
      return new Response(largeCatalog, {headers: {'content-type': 'application/json', 'cache-control': 'no-store'}});
    });
    const response = await f.hub.handle(new Request('https://pool.example/v1/models?client_version=' + version,
      {headers: {authorization: 'Bearer ' + f.token, 'accept-encoding': offer}}), 'codex');
    expect(response.status).toBe(200);
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    const body = Buffer.from(await response.arrayBuffer()), coding = response.headers.get('content-encoding');
    expect((coding === 'gzip' ? gunzipSync(body) : body).toString()).toBe(largeCatalog);
    return coding;
  };
  expect(await read('early', 0)).toBe('gzip');
  expect(await read('late', 4900)).toBe(expected === 'skip' ? null : 'gzip');
});

/** One real read through the hub, with every check before and after the response. */
const negotiated = async (f: Awaited<ReturnType<typeof catalogFixture>>, headers: Record<string, string>, version = '1') => {
  const response = await f.hub.handle(new Request('https://pool.example/v1/models?client_version=' + version,
    {headers: {authorization: 'Bearer ' + f.token, ...headers}}), 'codex');
  const body = Buffer.from(await response.arrayBuffer()), coding = response.headers.get('content-encoding');
  return {status: response.status, coding, headers: response.headers, code: response.headers.get('x-bb-pool-error'),
    text: (coding === 'gzip' ? gunzipSync(body) : body).toString()};
};
const smallCatalog = JSON.stringify({models: [modelInfo('small')]});
const windowless = JSON.stringify({models: [{...modelInfo('windowless'), context_window: null}]});
const idList = JSON.stringify({object: 'list', data: [{id: 'listed'}]});

it.each([
  // Any positive weight is enough once plain JSON is refused, also through the wildcard or the older name.
  ['gzip, identity;q=0', largeCatalog], ['gzip;q=0.8, identity;q=0', largeCatalog], ['gzip;q=0.001, *;q=0', smallCatalog],
  ['GZIP;Q=0.5, IDENTITY;Q=0', smallCatalog], ['x-gzip, identity;q=0', smallCatalog], ['br, *;q=0.1, identity;q=0', smallCatalog],
  ['*, identity;q=0', smallCatalog], ['gzip;q=1, gzip;q=0.5, identity;q=0', smallCatalog], ['gzip, not valid, identity;q=0', smallCatalog],
  ['gzip, *;q=0', windowless],
] as const)('compresses any Codex catalog for a reader that refuses plain JSON (%j)', async (offer, body) => {
  const f = await catalogFixture();
  f.send.mockImplementation(async () => new Response(body, {headers: {'content-type': 'application/json', 'cache-control': 'no-store'}}));
  const strict = await negotiated(f, {'accept-encoding': offer});
  expect(strict).toMatchObject({status: 200, coding: 'gzip', text: body});
  expect(strict.headers.get('vary')).toBe('Accept-Encoding');
});

it.each([
  // Nothing the reader accepts.
  ['identity;q=0', {}, {}, largeCatalog], ['*;q=0', {}, {}, smallCatalog], ['br, identity;q=0', {}, {}, largeCatalog],
  ['gzip;q=0, identity;q=0', {}, {}, largeCatalog], ['gzip;q=0, *', {}, {}, null],
  ['gzip, gzip;q=0, identity;q=0', {}, {}, largeCatalog], ['gzip;q=2, identity;q=0', {}, {}, largeCatalog],
  // Compression is forbidden by the reader, by the provider or by a validator of the exact bytes.
  ['gzip, identity;q=0', {'cache-control': 'max-age=0, No-Transform'}, {}, largeCatalog],
  ['gzip, identity;q=0', {}, {'cache-control': 'private, no-transform'}, largeCatalog],
  ['gzip, *;q=0', {}, {etag: '"strong"'}, largeCatalog],
  // Not a Codex catalog: passed on as it is or not at all.
  ['gzip, identity;q=0', {}, {}, idList],
] as const)('refuses rather than sends plain JSON where nothing acceptable is possible (%j, %j, %j)', async (offer, asked, answered, body) => {
  const f = await catalogFixture();
  f.send.mockImplementation(async () => new Response(body ?? largeCatalog, {headers: {'content-type': 'application/json', ...answered}}));
  const strict = await negotiated(f, {'accept-encoding': offer, ...asked});
  // A refused gzip alone does not refuse plain JSON.
  if (body === null) return expect(strict).toMatchObject({status: 200, coding: null, text: largeCatalog});
  expect(strict).toMatchObject({status: 406, coding: null, code: 'POOL_CATALOG_ENCODING'});
  expect(JSON.parse(strict.text).error.code).toBe('POOL_CATALOG_ENCODING');
  expect(strict.headers.get('vary')).toBe('Accept-Encoding');
  expect(strict.headers.get('cache-control')).toBe('no-store');
  expect(strict.headers.has('etag')).toBe(false);
  for (const value of ['large', 'small', 'listed', 'instruction', 'strong']) expect(strict.text).not.toContain(value);
  expect(f.diagnostics.mock.lastCall![0]).toMatchObject({status: 406, failure: 'unavailable', stage: 'delivery', sentBytes: undefined});
  // The refusal says nothing about the catalog itself. Another reader still gets it, from the same download if that may be kept.
  const plain = await negotiated(f, {'accept-encoding': 'identity'});
  expect(plain).toMatchObject({status: 200, coding: null, text: body});
  expect(f.send).toHaveBeenCalledTimes(body === idList ? 2 : 1);
});

it.each(['guard', 'token', 'account'] as const)('checks access after the response before it refuses the coding (%s)', async change => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => {
    if (change === 'guard') f.onGuard(async () => { throw new GuardRequiredError('codex'); });
    if (change === 'token') await f.tokens.remove('external_fixture_legacy');
    if (change === 'account') await f.accounts.setEnabled(f.id, false);
    return new Response(largeCatalog, {headers: {'content-type': 'application/json', etag: '"strong"'}});
  });
  const strict = await negotiated(f, {'accept-encoding': 'gzip, identity;q=0'});
  expect(strict.status).toBe(change === 'guard' ? 503 : 403);
  expect(strict.code).not.toBe('POOL_CATALOG_ENCODING');
  expect(f.hub.inFlightCount()).toBe(0);
});

it.each(['POOL_QUEUE_FULL', 'POOL_QUEUE_TIMEOUT'] as const)('refuses a reader without a compression place (%s) and blames no account', async code => {
  const f = await catalogFixture();
  f.send.mockImplementation(async () => new Response(largeCatalog, {headers: {'content-type': 'application/json'}}));
  const {acquire} = AccountAdmission.prototype;
  const full = vi.spyOn(AccountAdmission.prototype, 'acquire').mockImplementation(function (this: AccountAdmission, ...args) {
    return args[0] === 'gzip' ? Promise.reject(new AdmissionUnavailable(code)) : acquire.apply(this, args);
  });
  const strict = await negotiated(f, {'accept-encoding': 'gzip, identity;q=0'});
  expect(strict).toMatchObject({status: 503, coding: null, code});
  expect(strict.text).not.toContain('instruction');
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.egressErrors).not.toHaveBeenCalled();
  expect(f.hub.inFlightCount()).toBe(0);
  full.mockRestore();
  expect(await negotiated(f, {'accept-encoding': 'gzip, identity;q=0'})).toMatchObject({status: 200, coding: 'gzip', text: largeCatalog});
});

it('answers a failed compression with 503 for the reader that needs it and keeps the catalog for the others', async () => {
  const f = await catalogFixture();
  f.send.mockImplementation(async () => new Response(largeCatalog, {headers: {'content-type': 'application/json'}}));
  vi.spyOn(CodexModels.prototype as unknown as {compress(value: unknown, body: unknown, release: () => void): Promise<null>}, 'compress')
    .mockImplementationOnce(async (_value, _body, release) => { release(); return null; });
  const strict = await negotiated(f, {'accept-encoding': 'gzip;q=0.8, *;q=0'});
  expect(strict).toMatchObject({status: 503, coding: null, code: 'POOL_CATALOG_ENCODING'});
  expect(strict.headers.get('retry-after')).toBe('1');
  expect(strict.text).not.toContain('instruction');
  expect(f.diagnostics.mock.lastCall![0]).toMatchObject({status: 503, failure: 'unavailable', stage: 'delivery', sentBytes: undefined});
  expect(f.timings.mock.lastCall![0].compression).toBe('failed');
  expect(f.egressErrors).not.toHaveBeenCalled();
  expect(await negotiated(f, {})).toMatchObject({status: 200, coding: null, text: largeCatalog});
  expect(await negotiated(f, {'accept-encoding': 'gzip;q=0.8, *;q=0'})).toMatchObject({status: 200, coding: 'gzip', text: largeCatalog});
  expect(f.send).toHaveBeenCalledTimes(1);
});

it.each(['gzip', 'gzip, identity;q=0'])('stops during compression at once: %j gets a 503 to repeat, a delivered catalog stays whole', async offer => {
  const f = await catalogFixture();
  f.send.mockImplementation(async () => new Response(largeCatalog, {headers: {'content-type': 'application/json', 'cache-control': 'no-store'}}));
  const delivered = await f.hub.handle(new Request('https://pool.example/v1/models?client_version=1',
    {headers: {authorization: 'Bearer ' + f.token, 'accept-encoding': offer}}), 'codex');
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const compress = vi.spyOn(CodexModels.prototype as unknown as {compress(value: unknown, body: Uint8Array, release: () => void): Promise<Uint8Array>}, 'compress')
    .mockImplementation(async (_value, body, release) => { await held; release(); return new Uint8Array(gzipSync(body)); });
  const joined = vi.spyOn(CodexModels.prototype, 'read');
  const waiting = [negotiated(f, {'accept-encoding': offer}, '2'), negotiated(f, {'accept-encoding': offer}, '2')];
  try {
    await vi.waitFor(() => expect([joined.mock.calls.length, compress.mock.calls.length > 0]).toEqual([2, true]));
    const began = performance.now();
    await f.hub.stop();
    expect(performance.now() - began).toBeLessThan(500);
  } finally { finish(); }
  for (const read of await Promise.all(waiting)) {
    expect(read).toMatchObject({status: 503, coding: null, code: 'POOL_SHUTTING_DOWN'});
    expect(read.headers.get('retry-after')).toBe('1');
    expect(read.text).not.toContain('instruction');
  }
  expect(delivered.headers.get('content-encoding')).toBe('gzip');
  expect(gunzipSync(Buffer.from(await delivered.arrayBuffer())).toString()).toBe(largeCatalog);
  expect(f.hub.inFlightCount()).toBe(0);
});

it('serves every reader of one no-store download in a form it accepts', async () => {
  const f = await catalogFixture();
  const hold = pendingCatalog();
  const {read} = CodexModels.prototype;
  let joined!: () => void;
  vi.spyOn(CodexModels.prototype, 'read').mockImplementation(function (this: CodexModels, ...args) {
    const result = read.apply(this, args);
    joined();
    return result;
  });
  f.send.mockImplementationOnce(() => hold.result);
  const offers = ['gzip', 'gzip, identity;q=0', 'br', 'identity;q=0', 'gzip;q=0.5, *;q=0', '', 'gzip, identity;q=0, identity'];
  const reads: ReturnType<typeof negotiated>[] = [];
  let results: Awaited<ReturnType<typeof negotiated>>[];
  // The time limits of a read are not the subject here, however slow the compression is.
  vi.useFakeTimers({toFake: ['performance', 'setTimeout', 'clearTimeout']});
  try {
    // One after another. Readers that refuse plain JSON may take every compression place if they
    // come first, and the others then rightly get plain JSON.
    for (const offer of offers) {
      const arrival = new Promise<void>(resolve => { joined = resolve; });
      reads.push(negotiated(f, offer ? {'accept-encoding': offer} : {}));
      await arrival;
    }
    hold.finish(new Response(largeCatalog, {headers: {'content-type': 'application/json', 'cache-control': 'no-store'}}));
    results = await Promise.all(reads);
  } finally { vi.useRealTimers(); }
  expect(results.map(r => [r.status, r.coding])).toEqual([
    [200, 'gzip'], [200, 'gzip'], [200, null], [406, null], [200, 'gzip'], [200, null], [200, 'gzip']]);
  expect(results.filter(r => r.status === 200).every(r => r.text === largeCatalog)).toBe(true);
  expect(f.send).toHaveBeenCalledTimes(1);
});

it('keeps plain JSON for a header that does not clearly refuse it when gzip is not possible', async () => {
  const f = await catalogFixture();
  f.send.mockImplementation(async () => new Response(largeCatalog, {headers: {'content-type': 'application/json', etag: '"strong"'}}));
  for (const offer of ['gzip, identity;q=0, identity', 'gzip, identity;q=2', 'gzip, *;q=0, *;q=1', 'gzip, not valid', 'gzip;q=0.5', 'br', '*'])
    expect(await negotiated(f, {'accept-encoding': offer})).toMatchObject({status: 200, coding: null, text: largeCatalog});
});

it('requires explicit machine discovery delegation and never delegates inference or caller-selected projects', async () => {
  const f = await catalogFixture();
  await f.accounts.setProjects(f.id,{onlySelected:true,rules:[{projectId:'project',role:'inherit'}]});
  const machine = await f.tokens.forHost('host');
  expect((await f.get('1',undefined,machine)).status).toBe(403);
  expect(f.diagnostics.mock.calls[0]![0]).toMatchObject({failure:'project-restricted',policyReason:'project',scope:'host',status:403});
  f.settings.codexHostCatalogs = [{hostId:'host',projectId:'project'}];
  expect((await f.get('1',undefined,await f.tokens.forHost('other'))).status).toBe(403);
  expect((await f.get('1',undefined,await f.tokens.forThread('host','other','thread'))).status).toBe(403);
  expect((await f.get('1&extra=1',undefined,machine)).status).toBe(403);
  expect((await f.request('/v1/responses',machine,undefined,'POST')).status).toBe(403);
  expect(f.send).not.toHaveBeenCalled();
  expect((await f.get('1',undefined,machine)).status).toBe(200);
  expect(f.affinity.loadProjectActiveAccounts().has('codex:project')).toBe(false);
  expect(f.send).toHaveBeenCalledTimes(1);
  f.settings.codexHostCatalogs = [];
  expect((await f.get('1',undefined,machine)).status).toBe(403);
});

it('withholds machine catalog bytes when delegation is withdrawn in flight', async () => {
  const f = await catalogFixture();
  await f.accounts.setProjects(f.id,{onlySelected:true,rules:[{projectId:'project',role:'inherit'}]});
  f.settings.codexHostCatalogs = [{hostId:'host',projectId:'project'}];
  f.send.mockImplementationOnce(async () => {
    f.settings.codexHostCatalogs = [];
    return catalog('never-deliver');
  });
  const result = await f.get('1',undefined,await f.tokens.forHost('host'));
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(result.status).toBe(403);
  expect(result.text).not.toContain('never-deliver');
});

it('checks machine discovery authorization again after route preparation', async () => {
  const f = await catalogFixture();
  f.settings.codexHostCatalogs = [{hostId:'host',projectId:'project'}];
  f.prepare.mockImplementationOnce(async () => { f.settings.codexHostCatalogs = []; });
  const result = await f.get('1',undefined,await f.tokens.forHost('host'));
  expect(result.status).toBe(403);
  expect(f.send).not.toHaveBeenCalled();
});

it('keeps upstream denials distinct from project policy and discards arbitrary header values', async () => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => new Response(null, {status:403,headers:{
    'x-bb-pool-error':'opaque',
  }}));
  expect((await f.get()).status).toBe(403);
  expect(f.diagnostics.mock.calls[0]![0]).toMatchObject({failure:'upstream'});
  expect(JSON.stringify(f.diagnostics.mock.calls)).not.toContain('opaque');
});

it('never lets an upstream header claim the local project restriction', async () => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => new Response(null, {status:403,headers:{
    'x-bb-pool-error':'POOL_PROJECT_RESTRICTED',
  }}));
  expect((await f.get()).status).toBe(403);
  expect(f.diagnostics.mock.calls[0]![0]).toMatchObject({failure:'upstream'});
});

it.each([
  ['POOL_PROJECT_RESTRICTED', 'project-restricted', 'project'],
  ['POOL_SCHEDULE_RESTRICTED', 'policy', 'schedule'],
  ['POOL_ACCOUNT_POLICY', 'policy', 'purpose'],
  [null, 'policy', undefined],
])('reports the catalog refusal %s as %s', (code, failure, policyReason) => {
  const trace = new CatalogTrace(0);
  trace.refused(code);
  expect(trace.finish(403)).toMatchObject({status: 403, failure, policyReason});
});

it('keeps an upstream refusal upstream even if it names the local project restriction', () => {
  const trace = new CatalogTrace(0);
  trace.failure = 'upstream';
  trace.refused('POOL_PROJECT_RESTRICTED');
  expect(trace.finish(403)).toMatchObject({failure: 'upstream'});
});

it('holds gzip capacity until compression settles even after readers disconnect', async () => {
  const finishes: Array<() => void> = [];
  let busyProbe = false;
  const encode = vi.fn(() => new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    if (busyProbe) return resolve(new Uint8Array(4));
    const fail = finishes.length === 0;
    finishes.push(() => fail ? reject(Error('compression failed')) : resolve(new Uint8Array(4)));
  }));
  const cache = new CodexModels(Date.now, encode);
  const wire = JSON.stringify({models:[{...modelInfo('large'),base_instructions:'x'.repeat(40_000)}]});
  const read = (key:string) => {
    const reader = new AbortController();
    const result = cache.read('account', key, reader.signal, new AbortController(), new CatalogTrace(Date.now()),
      async () => new Response(wire,{headers:{'content-type':'application/json'}}), {gzip: true, plain: true, background: false});
    return {reader, ...result!};
  };
  const abandoned = [read('first'), read('second')];
  try {
    await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(2));
    for (const {reader} of abandoned) reader.abort();
    busyProbe = true;
    const busy = read('third');
    try {
      expect(await (await busy.response).text()).toBe(wire);
      expect(encode).toHaveBeenCalledTimes(2);
    } finally { busy.close(); busyProbe = false; }
  } finally {
    for (const finish of finishes) finish();
    await Promise.all(abandoned.map(r => r.response));
    for (const r of abandoned) r.close();
  }
  const recovered = [read('fourth'), read('fifth')];
  try {
    await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(4));
  } finally {
    for (const finish of finishes.slice(2)) finish();
    await Promise.all(recovered.map(r => r.response));
    for (const r of recovered) r.close();
  }
});

it.each(['before', 'lookup failed', 'prepared', 'delivery', 'cache'])(
  'checks current host enrollment for delegated discovery (%s)', async stage => {
    const f = await catalogFixture();
    await f.accounts.setProjects(f.id,{onlySelected:true,rules:[{projectId:'project',role:'inherit'}]});
    f.settings.codexHostCatalogs = [{hostId:'host',projectId:'project'}];
    const machine = await f.tokens.forHost('host');
    const read = () => f.get('1',undefined,machine);
    const remove = () => { f.enrolled.mockResolvedValue(false); };
    if (stage === 'cache') expect((await read()).status).toBe(200);
    if (stage === 'before' || stage === 'cache') remove();
    if (stage === 'lookup failed') f.enrolled.mockRejectedValue(Error('synthetic'));
    if (stage === 'prepared') f.prepare.mockImplementationOnce(async () => remove());
    if (stage === 'delivery') f.send.mockImplementationOnce(async () => { remove(); return catalog(); });
    const result = await read();
    expect(result.status).toBe(403);
    expect(result.text).not.toContain('sample');
    expect(f.send).toHaveBeenCalledTimes(stage === 'delivery' || stage === 'cache' ? 1 : 0);
    expect(f.enrolled.mock.calls.every(([id]) => id === 'host')).toBe(true);
    expect(f.tokens.validatesCredential(machine)).toBe(true);
  },
);

it('preserves the exact catalog ETag across coalescing and hits without replaying other metadata', async () => {
  const f = await catalogFixture();
  const tag = 'W/"fixture-v1"';
  const hold = pendingCatalog();
  f.send.mockImplementationOnce(() => hold.result);
  const admitted = vi.spyOn(CodexModels.prototype, 'read');
  const readers = [f.get(), f.get()];
  try { await vi.waitFor(() => expect(admitted).toHaveBeenCalledTimes(2)); }
  finally {
    const response = catalog();
    response.headers.set('etag', tag);
    hold.finish(response);
  }
  const results = [...await Promise.all(readers), await f.get()];
  for (const {status, headers, text} of results) {
    expect(status).toBe(200);
    expect(text).toContain('sample');
    expect(Object.fromEntries(headers)).toEqual({
      'cache-control':'no-store', 'content-type':'application/json', etag:tag,
    });
  }
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.diagnostics.mock.calls)).not.toContain('fixture-v1');
});

it.each(['W/"weak"', '"strong"'])('keeps the catalog ETag exact when a reader offers gzip (%#)', async tag => {
  const f = await catalogFixture();
  const wire = JSON.stringify({models:[{...modelInfo('large'),base_instructions:'a'.repeat(45_000)}]});
  f.send.mockImplementation(async () => new Response(wire,{headers:{
    'content-type':'application/json','cache-control':'private, no-store',etag:tag,
  }}));
  for (const encoding of ['gzip','identity']) {
    const result = await f.hub.handle(new Request('https://pool.example/v1/models', {
      headers:{authorization:'Bearer '+f.token,'accept-encoding':encoding,'if-none-match':tag},
    }),'codex');
    expect(result.status).toBe(200);
    expect(result.headers.get('etag')).toBe(tag);
    expect(result.headers.get('cache-control')).toBe('no-store');
    const gzip = encoding === 'gzip' && tag.startsWith('W/');
    expect(result.headers.get('content-encoding')).toBe(gzip ? 'gzip' : null);
    if (gzip) expect(result.headers.get('vary')).toBe('Accept-Encoding');
    const bytes = Buffer.from(await result.arrayBuffer());
    expect((gzip ? gunzipSync(bytes) : bytes).toString()).toBe(wire);
  }
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(new Headers(f.send.mock.calls[0]![1]?.headers).has('if-none-match')).toBe(false);
});

it('bounds the catalog ETag grammar and rejects combined or injected fields', async () => {
  const f = await catalogFixture();
  const limit = 'W/"' + 'x'.repeat(256) + '"';
  for (const [i, tag] of ['""',limit,'"!,#~\x80\xff"',null,'*','bad','w/"x"','"x", "y"',
    'W/"x" junk','"a b"','"x\t"','"x\x7f"','"x"\r\nx-extra: test','"x"\n',' "x"', '"x" ',
    '"'+ 'x'.repeat(257)+'"'].entries()) {
    f.send.mockImplementationOnce(async () => {
      const response = catalog();
      // Fetch normally rejects or trims control bytes before snapshot validation.
      const get = response.headers.get.bind(response.headers);
      vi.spyOn(response.headers,'get').mockImplementation(name => name.toLowerCase() === 'etag' ? tag : get(name));
      return response;
    });
    const result = await f.get(String(i));
    expect(result.status).toBe(200);
    expect(result.headers.get('etag')).toBe(i < 3 ? tag : null);
    expect(result.headers.has('x-extra')).toBe(false);
  }
});

it('omits the catalog ETag on missing metadata, invalid payloads and partial representations', async () => {
  const f = await catalogFixture();
  const headers = {etag:'"opaque"', 'content-type':'application/json'};
  const valid = {models:[modelInfo('fixture')]};
  const responses = [
    Response.json({data:[{id:'sample'}]}, {headers}),
    Response.json({models:[{...modelInfo('fixture'),context_window:null}]}, {headers}),
    Response.json({models:[{}]}, {headers}), new Response('{',{headers}),
    Response.json(valid,{status:206,headers}),
    Response.json(valid,{headers:{...headers,'content-range':'bytes 0-7/90'}}),
    Response.json(valid,{headers:{...headers,'content-encoding':'gzip'}}),
    new Response(null,{status:304,headers}),
  ];
  for (const [index,response] of responses.entries()) {
    f.send.mockImplementationOnce(async () => response);
    const result = await f.get(String(index));
    expect(result.headers.has('etag')).toBe(false);
    expect(result.status).not.toBe(304);
  }
});

it.each([401,403,429,503])('strips the catalog ETag on HTTP %i', async status => {
  const f = await catalogFixture(true);
  f.send.mockImplementation(async () => new Response(null,{status,headers:{etag:'"opaque"'}}));
  const result = await f.get();
  expect(result.status).toBeGreaterThanOrEqual(400);
  expect(result.headers.has('etag')).toBe(false);
});

it('keeps the inference model version signal separate from the catalog ETag', async () => {
  const f = await catalogFixture();
  f.send.mockImplementationOnce(async () => Response.json({id:'sample'},{headers:{'x-models-etag':'W/"updated"'}}));
  const result = await f.request('/v1/responses',f.token,undefined,'POST');
  expect(result.headers.get('x-models-etag')).toBe('W/"updated"');
  await result.text();
});

const codexOpening = replayFrame('response.created', {
  sequence_number:0, response:{id:'resp_fixture',object:'response',status:'in_progress',output:[]},
});
it.each([
  ['codex', 'responses', 200, null, 'text/event-stream'],
  ['codex', 'responses', 200, 'text/plain', 'text/plain'],
  ['codex', 'responses', 200, 'application/octet-stream', 'application/octet-stream'],
  ['codex', 'responses', 200, '', ''],
  ['codex', 'responses', 200, 'text/event-stream; charset=utf-8', 'text/event-stream; charset=utf-8'],
  ['codex', 'responses', 201, null, null],
  ['codex', 'responses', 503, null, null],
  ['codex', 'responses/compact', 200, null, null],
  ['claude', 'messages', 200, null, null],
] as const)('limits missing MIME repair to Codex Responses: %s %s %i %s', async (provider,route,status,mime,expected)=>{
  const f=await fixture(provider);
  f.transport.mockResolvedValueOnce(new Response(Buffer.from(codexOpening),{
    status,headers:mime===null?{}:{'content-type':mime},
  }));
  const result=await f.hub.handle(new Request('https://pool.example/v1/'+route,{
    method:'POST',headers:{authorization:'Bearer '+f.token,'content-type':'application/json'},
    body:JSON.stringify({model:'fixture',stream:true,store:false}),
  }),provider);
  expect(result.status).toBe(status);
  expect(result.headers.get('content-type')).toBe(expected);
  expect(await result.text()).toBe(codexOpening);
  expect(f.transport).toHaveBeenCalledOnce();
  expect(f.fallback).not.toHaveBeenCalled();
  if(expected==='text/event-stream')expect(f.hub.observations()).toMatchObject({
    rows:expect.arrayContaining([expect.objectContaining({event:'stream-end',upstream_content_type:'missing'})]),
  });
});

it.each(['cancel','failure'] as const)('keeps upstream %s semantics after missing MIME repair', async mode=>{
  const f=await fixture('codex');
  const cancel=vi.fn();
  let source!:ReadableStreamDefaultController<Uint8Array>;
  f.transport.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
    start(c){source=c;c.enqueue(Buffer.from(codexOpening));},cancel,
  })));
  const result=await f.hub.handle(new Request('https://pool.example/v1/responses',{
    method:'POST',headers:{authorization:'Bearer '+f.token,'content-type':'application/json'},
    body:JSON.stringify({model:'fixture',stream:true,store:false}),
  }),'codex');
  expect(result.headers.get('content-type')).toBe('text/event-stream');
  const reader=result.body!.getReader();
  expect(Buffer.from((await reader.read()).value!).toString()).toBe(codexOpening);
  if(mode==='cancel'){
    await reader.cancel();
    expect(cancel).toHaveBeenCalledOnce();
  }else{
    source.error(Error('fixture disconnect'));
    await expect(reader.read()).rejects.toThrow('fixture disconnect');
  }
  expect(f.hub.inFlightCount()).toBe(0);
  expect(f.transport).toHaveBeenCalledOnce();
});

it('shares one no-store download between 24 concurrent readers and never keeps it', async () => {
  const f = await catalogFixture();
  const hold = pendingCatalog();
  const joined = vi.spyOn(CodexModels.prototype, 'read');
  const forbidden = () => Response.json({models: [modelInfo('forbidden')]}, {headers: {'cache-control': 'no-store'}});
  f.send.mockImplementationOnce(() => hold.result);
  const reads = Array.from({length: 24}, () => f.get());
  try { await vi.waitFor(() => expect(joined).toHaveBeenCalledTimes(24)); }
  finally { hold.finish(forbidden()); }
  expect((await Promise.all(reads)).every(r => r.status === 200 && r.text.includes('forbidden'))).toBe(true);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect((await f.get()).text).not.toContain('forbidden');
  expect(f.send).toHaveBeenCalledTimes(2);
});

it('reads Guard on entry, right before an assigned catalog dispatch and after the response', async () => {
  const f = await catalogFixture();
  const order: string[] = [];
  f.onGuard(async () => { order.push('guard'); });
  f.prepare.mockImplementation(async () => { order.push('host'); });
  f.send.mockImplementation(async () => { order.push('send'); return catalog(); });
  expect((await f.get()).status).toBe(200);
  expect(order).toEqual(['guard', 'host', 'guard', 'send', 'guard']);
  order.length = 0;
  expect((await f.get()).status).toBe(200);
  expect(order).toEqual(['guard', 'host', 'guard', 'guard']);
});

async function busyFills(f: Awaited<ReturnType<typeof catalogFixture>>, transport = f.send) {
  const holds = Array.from({length: 4}, pendingCatalog);
  for (const hold of holds) transport.mockImplementationOnce(() => hold.result);
  const reads = holds.map((_, i) => f.get('busy-' + i));
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(4));
  return {free: () => { for (const hold of holds) hold.finish(catalog()); }, reads};
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

it.each(['guard', 'token', 'account', 'egress', 'secret', 'default-route guard'] as const)(
  'admits a catalog again after it waited for a download slot (%s)', async change => {
    const f = await catalogFixture(change !== 'default-route guard');
    const transport = change === 'default-route guard' ? f.fallback : f.send;
    if (change === 'default-route guard') {
      f.acquire.mockResolvedValue({assigned: false, profile: null, fetch: () => undefined});
      f.fallback.mockImplementation(async () => catalog());
    }
    const lookup = vi.spyOn(CodexModels.prototype, 'read');
    const busy = await busyFills(f, transport);
    const waiting = f.get('late');
    // Its first lookup finds no slot. Only then does it wait.
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(5));
    await settle();
    expect(transport).toHaveBeenCalledTimes(4);
    if (change.endsWith('guard')) f.onGuard(async () => { throw new GuardRequiredError('codex'); });
    if (change === 'token') await f.tokens.remove('external_fixture');
    if (change === 'account') await f.accounts.setEnabled(f.id, false);
    if (change === 'egress') f.state.current = false;
    if (change === 'secret') await f.accounts.writeSecret(f.id, {kind: 'oauth', accessToken: 'changed', refreshToken: 'fixture', expiresAt: 2000000000000});
    busy.free();
    const result = await waiting;
    expect(result.status).not.toBe(200);
    expect(result.text).not.toContain('sample');
    await Promise.all(busy.reads);
    expect(transport).toHaveBeenCalledTimes(4);
    if (change === 'token' || change === 'secret') return;
    // The refused reader gave its slot back.
    f.onGuard(async () => {});
    if (change === 'account') await f.accounts.setEnabled(f.id, true);
    f.state.current = true;
    f.advance(30_000);
    transport.mockClear();
    const again = await busyFills(f, transport);
    again.free();
    await Promise.all(again.reads);
  });

it('gives the slot back when a waiting reader finds a download to share', async () => {
  const f = await catalogFixture();
  const lookup = vi.spyOn(CodexModels.prototype, 'read');
  const busy = await busyFills(f);
  const shared = pendingCatalog();
  f.send.mockImplementationOnce(() => shared.result);
  const readers = [f.get('late'), f.get('late'), f.get('late')];
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(7));
  await settle();
  lookup.mockClear();
  busy.free();
  await Promise.all(busy.reads);
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(3));
  expect(f.send).toHaveBeenCalledTimes(5);
  // One download still runs, so exactly three more can start.
  const holds = Array.from({length: 4}, pendingCatalog);
  for (const hold of holds) f.send.mockImplementationOnce(() => hold.result);
  const others = holds.map((_, i) => f.get('other-' + i));
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(7));
  expect(f.send).toHaveBeenCalledTimes(8);
  for (const hold of [shared, ...holds]) hold.finish(catalog());
  expect((await Promise.all([...readers, ...others])).every(r => r.status === 200)).toBe(true);
});

it('returns every download slot whenever a reader disconnects', async () => {
  const f = await catalogFixture();
  const abandoned = async (turns: number, name: string) => {
    const reader = new AbortController();
    const read = f.get(name, reader.signal);
    for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve));
    reader.abort();
    await read;
  };
  // With free slots: at any step up to a finished download.
  for (let turn = 0; turn < 12; turn++) await abandoned(turn, 'free-' + turn);
  await settle();
  f.send.mockClear();
  const busy = await busyFills(f);
  // Without free slots: before, during and just after the wait.
  await Promise.all(Array.from({length: 12}, (_, turn) => abandoned(turn, 'queued-' + turn)));
  const racing = Array.from({length: 8}, (_, turn) => abandoned(turn, 'racing-' + turn));
  busy.free();
  await Promise.all([...racing, ...busy.reads]);
  await settle();
  f.send.mockClear();
  // The first round is cached by now.
  f.advance(30_000);
  // Four downloads can still run at once, and a fifth still waits.
  const again = await busyFills(f);
  const lookup = vi.spyOn(CodexModels.prototype, 'read');
  const fifth = f.get('fifth');
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
  expect(f.send).toHaveBeenCalledTimes(4);
  again.free();
  expect((await fifth).status).toBe(200);
  expect(f.hub.inFlightCount()).toBe(0);
});

/** `count` reads of different catalogs, each held upstream until it is finished by hand. */
function heldReads(f: Awaited<ReturnType<typeof catalogFixture>>, count: number, name: string, key: string) {
  const holds = Array.from({length: count}, pendingCatalog);
  for (const hold of holds) f.send.mockImplementationOnce(() => hold.result);
  return {holds, reads: holds.map((_, i) => f.get(name + '-' + i, undefined, key))};
}

it('leaves an account two downloads and half of its reader places while BB refreshes machine lists', async () => {
  const f = await catalogFixture();
  const machine = await f.tokens.forHost('host'), session = await f.tokens.forThread('host', 'project', 'thread');
  const lookup = vi.spyOn(CodexModels.prototype, 'read');
  const background = heldReads(f, 2, 'machine', machine);
  const waiting = Array.from({length: 10}, (_, i) => f.get('machine-later-' + i, undefined, machine));
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(12));
  await settle();
  expect(f.send).toHaveBeenCalledTimes(2);
  // No more places for machine lists. Sessions still have all of theirs.
  const refused = await f.get('machine-too-many', undefined, machine);
  expect([refused.status, refused.headers.get('x-bb-pool-error')]).toEqual([503, 'POOL_QUEUE_FULL']);
  const sessions = heldReads(f, 2, 'session', session);
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(4));
  for (const hold of sessions.holds) hold.finish(catalog());
  expect((await Promise.all(sessions.reads)).map(r => r.status)).toEqual([200, 200]);
  await settle();
  // Two free downloads, and the waiting machine lists may not take them.
  expect(f.send).toHaveBeenCalledTimes(4);
  for (const hold of background.holds) hold.finish(catalog());
  expect((await Promise.all([...background.reads, ...waiting])).every(r => r.status === 200)).toBe(true);
  expect(f.send).toHaveBeenCalledTimes(14);
  expect(f.hub.inFlightCount()).toBe(0);
});

it('serves waiting sessions before machine lists and never runs more than two of those', async () => {
  const f = await catalogFixture();
  const machine = await f.tokens.forHost('host'), session = await f.tokens.forThread('host', 'project', 'thread');
  const lookup = vi.spyOn(CodexModels.prototype, 'read');
  const busy = heldReads(f, 4, 'busy', session);
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(4));
  // Asked in this order; answered sessions first.
  const order: string[] = [];
  const later = [['m1', machine], ['m2', machine], ['m3', machine], ['s1', session], ['s2', session]] as const;
  const holds = new Map(later.map(([name]) => [name as string, pendingCatalog()]));
  f.send.mockImplementation((url: Parameters<typeof fetch>[0]) => {
    const name = new URL(String(url)).searchParams.get('client_version')!;
    order.push(name);
    return holds.get(name)!.result;
  });
  const reads: Promise<unknown>[] = [];
  for (const [index, [name, key]] of later.entries()) {
    reads.push(f.get(name, undefined, key));
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(5 + index));
    await settle();
  }
  expect(order).toEqual([]);
  busy.holds[0]!.finish(catalog());
  await vi.waitFor(() => expect(order).toEqual(['s1']));
  busy.holds[1]!.finish(catalog());
  await vi.waitFor(() => expect(order).toEqual(['s1', 's2']));
  busy.holds[2]!.finish(catalog());
  await vi.waitFor(() => expect(order).toEqual(['s1', 's2', 'm1']));
  busy.holds[3]!.finish(catalog());
  await vi.waitFor(() => expect(order).toEqual(['s1', 's2', 'm1', 'm2']));
  holds.get('s1')!.finish(catalog());
  holds.get('s2')!.finish(catalog());
  await settle();
  expect(order).toHaveLength(4);
  holds.get('m1')!.finish(catalog());
  await vi.waitFor(() => expect(order).toEqual(['s1', 's2', 'm1', 'm2', 'm3']));
  for (const hold of holds.values()) hold.finish(catalog());
  await Promise.all([...busy.reads, ...reads]);
});

it('takes the background class from the credential binding, never from request headers', async () => {
  const f = await catalogFixture();
  const machine = await f.tokens.forHost('host');
  await f.accounts.setProjects(f.id, {onlySelected: false, rules: []});
  f.settings.codexHostCatalogs = [{hostId: 'delegated', projectId: 'project'}];
  const claims = {purpose: 'prefetch', 'sec-purpose': 'prefetch', priority: 'u=7, i', 'x-bb-host-id': 'host', 'x-bb-background': '1'};
  const read = (version: string, key: string, headers: Record<string, string>) => f.hub.handle(
    new Request('https://pool.example/v1/models?client_version=' + version, {headers: {...headers, authorization: 'Bearer ' + key}}), 'codex');
  const started = async (name: string, key: string, headers: Record<string, string> = {}) => {
    f.send.mockClear();
    const holds = Array.from({length: 4}, pendingCatalog);
    for (const hold of holds) f.send.mockImplementationOnce(() => hold.result);
    const lookup = vi.spyOn(CodexModels.prototype, 'read').mockClear();
    const reads = holds.map((_, i) => read(name + '-' + i, key, headers));
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(4));
    await settle();
    const count = f.send.mock.calls.length;
    for (const hold of holds) hold.finish(catalog());
    expect((await Promise.all(reads)).map(r => r.status)).toEqual([200, 200, 200, 200]);
    return count;
  };
  // A session, a project and an issued client claim to be background: all four of their downloads start.
  expect(await started('session', await f.tokens.forThread('host', 'project', 'thread'), claims)).toBe(4);
  expect(await started('project', await f.tokens.forProject('host', 'project'), claims)).toBe(4);
  expect(await started('client', f.token, claims)).toBe(4);
  // A machine list claims to be urgent, and a delegated one is still a machine list.
  expect(await started('machine', machine, {priority: 'u=0', purpose: 'interactive'})).toBe(2);
  expect(await started('delegated', await f.tokens.forHost('delegated'))).toBe(2);
  expect(f.diagnostics).toHaveBeenLastCalledWith(expect.objectContaining({scope: 'delegated'}));
});

it('returns background places when a machine reader disconnects at any step', async () => {
  const f = await catalogFixture();
  const machine = await f.tokens.forHost('host');
  const abandoned = async (turns: number, name: string) => {
    const reader = new AbortController();
    const read = f.get(name, reader.signal, machine);
    for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve));
    reader.abort();
    await read;
  };
  for (let turn = 0; turn < 12; turn++) await abandoned(turn, 'free-' + turn);
  const busy = heldReads(f, 2, 'busy', machine);
  await vi.waitFor(() => expect(f.send.mock.calls.filter(([url]) => String(url).includes('busy-'))).toHaveLength(2));
  await Promise.all(Array.from({length: 10}, (_, turn) => abandoned(turn, 'queued-' + turn)));
  const racing = Array.from({length: 8}, (_, turn) => abandoned(turn, 'racing-' + turn));
  for (const hold of busy.holds) hold.finish(catalog());
  await Promise.all([...racing, ...busy.reads]);
  await settle();
  f.send.mockClear();
  const lookup = vi.spyOn(CodexModels.prototype, 'read');
  // Twelve readers fit again, two of them download and the thirteenth is refused.
  const again = heldReads(f, 2, 'again', machine);
  const others = Array.from({length: 10}, (_, i) => f.get('others-' + i, undefined, machine));
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(12));
  await settle();
  expect(f.send).toHaveBeenCalledTimes(2);
  expect((await f.get('too-many', undefined, machine)).status).toBe(503);
  for (const hold of again.holds) hold.finish(catalog());
  expect((await Promise.all([...again.reads, ...others])).every(r => r.status === 200)).toBe(true);
  expect(f.hub.inFlightCount()).toBe(0);
});

it('repeats every access check of a machine list that waited for a background download', async () => {
  const f = await catalogFixture();
  const machine = await f.tokens.forHost('host');
  const lookup = vi.spyOn(CodexModels.prototype, 'read');
  const busy = heldReads(f, 2, 'busy', machine);
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2));
  const waiting = f.get('late', undefined, machine);
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(3));
  await settle();
  expect(f.send).toHaveBeenCalledTimes(2);
  f.onGuard(async () => { throw new GuardRequiredError('codex'); });
  busy.holds[0]!.finish(catalog());
  const refused = await waiting;
  expect([refused.status, refused.headers.get('x-bb-pool-error')]).toEqual([503, 'VPN_GUARD_BLOCKED']);
  expect(f.send).toHaveBeenCalledTimes(2);
  f.onGuard(async () => {});
  // The refused reader gave its place back.
  const next = heldReads(f, 1, 'next', machine);
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(3));
  for (const hold of [busy.holds[1]!, ...next.holds]) hold.finish(catalog());
  await Promise.all([...busy.reads, ...next.reads]);
});

it('does not label a plain catalog of the next account as gzip after the first one was refused', async () => {
  const f = await catalogFixture();
  await f.accounts.setEnabled(f.personal.id, true);
  const large = JSON.stringify({models: [{...modelInfo('large'), base_instructions: 'instruction '.repeat(6000)}]});
  const small = JSON.stringify({models: [modelInfo('small')]});
  const json = {headers: {'content-type': 'application/json'}};
  const used: string[] = [];
  f.send.mockImplementation(async (_url, init) => {
    used.push(new Headers(init?.headers).get('authorization')!);
    if (used.length > 1) return new Response(small, json);
    // The account leaves the project while its catalog is on the way.
    const first = (await f.accounts.list()).find(a => used[0] === 'Bearer ' + (a.id === f.id ? 'fixture-permitted' : 'fixture-personal'))!;
    await f.accounts.setEnabled(first.id, false);
    return new Response(large, json);
  });
  const response = await f.hub.handle(new Request('https://pool.example/v1/models?client_version=1',
    {headers: {authorization: 'Bearer ' + f.legacy, 'accept-encoding': 'gzip'}}), 'codex');
  expect(response.status).toBe(200);
  expect(new Set(used).size).toBe(2);
  expect(response.headers.get('content-encoding')).toBeNull();
  expect(await response.text()).toBe(small);
});

it.each(['gzip', 'br'] as const)('inflates a complete %s catalog in one pass and refuses a cut, damaged or oversized one', async coding => {
  const f = await catalogFixture();
  const pack = (value: string) => coding === 'br' ? brotliCompressSync(value) : gzipSync(value);
  const wire = JSON.stringify({models: [{...modelInfo('packed'), base_instructions: 'instruction '.repeat(20_000)}]});
  const answer = (body: Uint8Array<ArrayBuffer>) => f.send.mockImplementationOnce(async () => new Response(body,
    {headers: {'content-type': 'application/json', etag: '"strong"', [KEPT_ENCODING_HEADER]: coding}}));
  const whole = pack(wire);
  const damaged = new Uint8Array(whole);
  damaged.fill(0xff, damaged.length >> 1);
  const bad = [
    // Everything but the end of the stream: a lenient decoder returns complete JSON here.
    whole.subarray(0, coding === 'br' ? -1 : -8), whole.subarray(0, whole.length >> 1), damaged,
    pack(JSON.stringify({models: [modelInfo('x'.repeat(2 * 1024 * 1024))]})),
  ];
  for (const [index, body] of bad.entries()) {
    answer(new Uint8Array(body));
    const refused = await f.get();
    expect([index, refused.status]).toEqual([index, 502]);
    expect(refused.text).not.toContain('packed');
    expect(f.diagnostics.mock.calls.at(-1)![0]).toMatchObject({failure: index === 3 ? 'too-large' : 'invalid'});
    f.advance(5000);
  }
  answer(new Uint8Array(whole));
  const complete = await f.get();
  expect(complete.text).toBe(wire);
  // The strong tag names the compressed bytes, not these.
  expect(complete.headers.has('etag')).toBe(false);
  expect(complete.headers.has(KEPT_ENCODING_HEADER)).toBe(false);
  expect(f.diagnostics.mock.calls.at(-1)![0]).toMatchObject({bytes: wire.length, cache: 'miss'});
  expect((await f.get()).text).toBe(wire);
  expect(f.send).toHaveBeenCalledTimes(5);
});

it('starts no fifth download when a cached catalog expires between admission and lookup', async () => {
  const f = await catalogFixture();
  expect((await f.get('edge')).status).toBe(200);
  f.send.mockClear();
  const busy = await busyFills(f);
  f.advance(29_999);
  const read = CodexModels.prototype.read;
  // The lifetime ends after every admission check of this request.
  vi.spyOn(CodexModels.prototype, 'read').mockImplementationOnce(function (this: CodexModels, ...args) {
    f.advance(1);
    return read.apply(this, args);
  });
  const edge = f.get('edge');
  await vi.waitFor(() => expect(CodexModels.prototype.read).toHaveBeenCalledTimes(1));
  expect(f.send).toHaveBeenCalledTimes(4);
  busy.free();
  expect((await edge).status).toBe(200);
  await Promise.all(busy.reads);
  expect(f.send).toHaveBeenCalledTimes(5);
});

it('never runs a download without a slot while the clock crosses the lifetime on every reading', async () => {
  // Any second look at the clock would see the other side of the boundary.
  let now = 0, armed = false;
  const cache = new CodexModels(() => armed ? now++ : now);
  let running = 0, most = 0;
  const limit = 4;
  const holds: Array<() => void> = [];
  const send = () => new Promise<Response>(resolve => {
    most = Math.max(most, ++running);
    holds.push(() => { running--; resolve(catalog()); });
  });
  const read = (key: string) => cache.read('account', key, new AbortController().signal, new AbortController(),
    new CatalogTrace(0), send, undefined, () => running < limit ? () => {} : null);
  const first = read('edge')!;
  holds.shift()!();
  await first.response;
  expect(first.accept('edge')).toBe(true);
  first.close();
  const busy = Array.from({length: limit}, (_, i) => read('busy-' + i)!);
  for (let at = 29_990; at < 30_002; at++) {
    now = at;
    armed = true;
    const edge = read('edge');
    armed = false;
    edge?.close();
    expect(running).toBe(limit);
  }
  expect(read('edge')).toBeNull();
  for (const release of holds.splice(0)) release();
  await Promise.all(busy.map(b => b.response));
  for (const b of busy) b.close();
  expect(most).toBe(limit);
});

it.each(['throws', 'rejects'] as const)('returns the download slot when the transport %s', async mode => {
  const cache = new CodexModels(Date.now);
  let free = 4, returned = 0;
  const read = (key: string, send: () => Promise<Response>) => cache.read('account', key, new AbortController().signal,
    new AbortController(), new CatalogTrace(Date.now()), send, undefined, () => {
      if (!free) return null;
      free--;
      return () => { free++; returned++; };
    });
  for (let i = 0; i < 5; i++) {
    const fail = () => {
      if (mode === 'throws') throw Error('synthetic refusal');
      return Promise.reject<Response>(Error('synthetic refusal'));
    };
    if (mode === 'throws') expect(() => read('key-' + i, fail)).toThrow('synthetic refusal');
    else {
      const failed = read('key-' + i, fail)!;
      await expect(failed.response).rejects.toThrow('synthetic refusal');
      failed.close();
    }
    expect([free, returned]).toEqual([4, i + 1]);
  }
  const next = read('next', async () => catalog())!;
  expect((await next.response).status).toBe(200);
  next.close();
  expect([free, returned]).toEqual([4, 6]);
});

it('answers a caller who leaves while the credential is read as canceled, not as a failed credential',async()=>{
  const f=await fixture();
  const read=vi.spyOn(f.accounts,'readSecret').mockImplementationOnce(()=>new Promise(()=>{}));
  const caller=new AbortController(),asked=f.request(f.token,undefined,'POST',caller.signal);
  await vi.waitFor(()=>expect(read).toHaveBeenCalled());
  // BB aborts with a plain string when the connection is closed.
  caller.abort('Client connection prematurely closed.');
  const answer=await asked;
  expect(answer.status).toBe(499);
  expect(answer.text).toContain('request was canceled');
  expect(f.egressUnavailable).not.toHaveBeenCalled();
  expect(f.journal.snapshot().rows.filter(row=>row.event==='result').map(row=>row.status)).toEqual([499]);
  expect(f.seen).toEqual([]);
});
it('names a stop of the pool while the credential is read',async()=>{
  const f=await fixture();
  const read=vi.spyOn(f.accounts,'readSecret').mockImplementationOnce(()=>new Promise(()=>{}));
  const asked=f.request();
  await vi.waitFor(()=>expect(read).toHaveBeenCalled());
  f.stop();
  const answer=await asked;
  expect(answer.status).toBe(503);
  expect(answer.text).toContain('stopped accepting requests');
  expect(f.egressUnavailable).not.toHaveBeenCalled();
});
it('still reports a credential that cannot be read while the caller waits',async()=>{
  const f=await fixture();
  vi.spyOn(f.accounts,'readSecret').mockRejectedValueOnce(new Error('fixture storage failure'));
  expect((await f.request()).status).toBe(503);
  expect(f.egressUnavailable).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({provider:'claude',operation:'model',reason:'credential_failed',phase:'credential'}));
  expect(f.seen).toEqual([]);
  expect((await f.request()).status).toBe(200);
});
