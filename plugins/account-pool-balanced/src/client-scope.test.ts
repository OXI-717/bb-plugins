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
import { createHub } from './hub.js';
import { RequestJournal } from './request-journal.js';
import { createAccountPoolPlugin } from './management-test-fixture.js';
import { accountPoolConfigSchema, type PoolProvider } from './contracts.js';
import { AccountStore, HubTokenStore, PoolAffinityStore, QuotaStore, QUOTA_MIGRATIONS } from './store.js';
import { combinedTokens } from './external-clients.js';
import { AccountEgress, EgressUnavailable, type AccountRoute } from './account-egress.js';
import { ProxySecrets } from './proxy-secrets.js';
import { GuardRequiredError } from './network-errors.js';
import { CURSOR_EXCHANGE_PATH, CURSOR_MOUNT_PREFIX } from './cursor-adapter.js';

const cleanups: Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();vi.restoreAllMocks();});
const syntheticId='11111111-1111-4111-8111-111111111111';
const scope=(ids=[syntheticId]):ClientAccountScope=>({schema:'bb-account-pool/client-account-scope/1',accountIds:ids,egress:{id:'fixture-vpn',version:1}});
const profile={id:'fixture-vpn',version:1,label:'Fixture',node:'fixture-node',hostIds:['fixture-host'],transport:'ssh-connect' as const,
  endpoint:'http://127.0.0.1:19081',dns:'remote' as const,ipv4:true as const,ipv6:false as const,failure:'closed' as const,
  expectedExit:['192.0.2.1'],assurance:'proxy-enforced' as const};
async function directory(){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'client-scope-'));cleanups.push(()=>fs.rm(dir,{recursive:true,force:true}));return dir;}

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
    return Response.json({id:'fixture-response'},{status});
  });
  let route:AccountRoute={assigned:true,profile:proxyScope?httpProfile:profile,fetch:(_ipv4,beforeSend)=>(...args)=>beforeSend?beforeSend(()=>direct(...args)):direct(...args)};
  const fallback=vi.fn<typeof fetch>(async()=>{throw Error('Unexpected personal transport');});
  let guardAction=async()=>{};
  let pinnedAccount: string | null = null;
  const settings=accountPoolConfigSchema.parse({vpnOnlyProviders:[],vpnPolicyVersion:2,vpnGuardEnabled:true});
  let now=1900000000000;
  const journal=new RequestJournal(path.join(dir,'recent.json'),()=>now);
  await journal.initialize();
  cleanups.push(()=>journal.close());
  const hub=createHub({route:'/pool',journal,accounts,quotas,affinity,hubTokens:tokens,getSettings:()=>settings,
    accountRoute:async()=>route,pinnedRouteAccount:()=>pinnedAccount,onUpstreamError:egressErrors,guardCheck:async()=>{await guardAction();return 'direct';},fetch:fallback,fetchIpv4:fallback,now:()=>now});
  vi.spyOn(hub,'refreshUsage').mockResolvedValue();
  const controller=new AbortController();const done=hub.start(controller.signal);cleanups.push(async()=>{controller.abort();await done;});await new Promise(r=>setImmediate(r));
  const request=async(key=token,parent?:string,method='POST',signal?:AbortSignal)=>{
    const r=await hub.handle(new Request('http://localhost/pool/v1/'+(method==='GET'?'models':'messages'),{method,signal,headers:{authorization:`Bearer ${key}`,'content-type':'application/json','x-account-id':personal.id,'x-bb-project-id':'other',...(provider==='cursor'?{'x-cursor-rpc-path':'aiserver.v1.AiService/AvailableModels'}:{})},...(method==='GET'?{}:{body:JSON.stringify({accountId:personal.id,accountScope:scope([personal.id]),metadata:{user_id:JSON.stringify({session_id:parent?'child':'same',...(parent?{parent_session_id:parent}:{})})}})})}),provider);
    const text=await r.text();return {status:r.status,text};};
  return {hub,journal,egressErrors,request,settings,advance:(ms:number)=>{now+=ms;hub.admissionLimitsChanged();},allowed,personal,accounts,affinity,tokens,token,legacy,seen,refreshes,quotas,fallback,authority,transport:direct,
    status:(s:number)=>status=s,route:(r:AccountRoute)=>route=r,pin:(accountId: string)=>pinnedAccount=accountId,onGuard:(fn:()=>Promise<void>)=>guardAction=fn};
}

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

it.each(['late-overload', 'reset-after-retry', 'reset-on-first-post'] as const)(
  'scoped Codex uses a fresh tunnel and never duplicates the upstream POST (%s)',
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
    const proxy = http.createServer();
    let connects = 0;
    proxy.on('connect', (request, socket, head) => {
      expect(request.url).toBe(`127.0.0.1:${originAddress.port}`);
      if (++connects === 1 && scenario !== 'reset-on-first-post') return socket.end('HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n');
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
    f.route(await egress.acquire(f.allowed.id));
    const response = await f.hub.handle(new Request('https://pool.example/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.3-codex', store: false, stream: true }),
    }), 'codex');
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

it.each(['pass', 'overload again', 'guard denial', 'deadline', 'caller cancel', 'revoked', 'disabled'] as const)(
  'scoped replay re-enters admission once, then handles %s', async mode => {
    const f = await scopedReplayFixture();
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
      else f.transport.mockResolvedValueOnce(replayStream(mode === 'overload again' ? replayMetadata + replayFailed : replayComplete));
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
      if (mode === 'revoked') await f.tokens.remove('external_fixture');
      if (mode === 'disabled') f.settings.codexScopedReplayWindowMs = 0;
      await vi.advanceTimersByTimeAsync(2_499);
      expect(f.transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2);
      if (mode === 'pass' || mode === 'overload again' || mode === 'deadline') {
        await settleUntil(() => f.transport.mock.calls.length === 2);
        expect(f.transport.mock.calls.map(([, options]) => new Headers(options?.headers).get('authorization')))
          .toEqual(['Bearer fixture-permitted', 'Bearer fixture-permitted']);
      }
      if (mode === 'deadline') await vi.advanceTimersByTimeAsync(9_499);
      const response = await result;
      expect(response.status).toBe(mode === 'deadline' ? 504 : mode === 'guard denial' ? 503 : mode === 'caller cancel' ? 499 : mode === 'revoked' || mode === 'disabled' ? 403 : 200);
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
        expect(f.journal.snapshot().rows.filter(row => row.codexSseOverload !== undefined)).toHaveLength(2);
      }
      if (mode === 'guard denial' || mode === 'caller cancel' || mode === 'revoked' || mode === 'disabled') expect(f.transport).toHaveBeenCalledTimes(1);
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
  { payload:{tools:[{type:'web_search'}]} },
  { headers:{'session-id':'fixture'} },
  { headers:{'x-codex-turn-state':'fixture'} },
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
      await vi.advanceTimersByTimeAsync(2_499);
      expect(f.transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2);
      if (mode === 'pass' || mode === 'deadline') {
        await settleUntil(() => f.transport.mock.calls.length === 2);
        expect(f.transport.mock.calls.map(([, options]) => new Headers(options?.headers).get('authorization')))
          .toEqual(['Bearer fixture-permitted', 'Bearer fixture-permitted']);
        expect(f.transport.mock.calls[0]?.[1]?.body).toEqual(f.transport.mock.calls[1]?.[1]?.body);
      }
      if (mode === 'deadline') await vi.advanceTimersByTimeAsync(9_499);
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
  { headers: {'x-codex-turn-state':'fixture'} },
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
    await vi.advanceTimersByTimeAsync(12_001);
    const response = await queued;
    expect(response.status).toBe(200);
    if (mode === 'late overload') source.enqueue(bytes.encode(replayFailed));
    source.close();
    expect(await response.text()).toBe(mode === 'late overload' ? replayMetadata + replayFailed : '');
    expect(f.transport).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
