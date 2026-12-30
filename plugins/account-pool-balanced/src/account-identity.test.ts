import {createFakePluginHost,makeHostResponse,makeThreadResponse,makeTurnFailedEvent,makeMessageDispatchHookContext} from '@get-bb/plugin-sdk/testing';
import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createAccountPoolPlugin} from './server.js';
import {AccountStore} from './store.js';
import {vpnProof} from './vpn-test-fixture.js';
import type {PoolProvider,Account} from './contracts.js';
const cleanup:Array<()=>Promise<void>>=[];afterEach(async()=>{while(cleanup.length)await cleanup.pop()!();});
async function setup(provider:PoolProvider,providerId:string){
 const dir=await mkdtemp(path.join(tmpdir(),'pool-identity-'));
 const host=createFakePluginHost({pluginId:'account-pool-balanced',dataDir:dir,sdk:{hosts:{list:async()=>[makeHostResponse({id:'host-one'})]},system:{providerStates:async()=>({providers:[]})},threads:{events:{list:async()=>[]},get:async({threadId})=>({...makeThreadResponse({id:threadId,providerId,projectId:'project-one'}),environment:{hostId:'host-one'}}) as never}}});
 const fetcher:typeof fetch=async input=>String(input).includes('exchange_user_api_key')?Response.json({accessToken:'synthetic-access'}):Response.json({id:'synthetic-response'});
 await createAccountPoolPlugin({fetch:fetcher,fetchIpv4:fetcher,vpnPayload:async now=>vpnProof(now,'connected')})(host.bb);
 const service=host.harness.behavior.runService('hub');
 cleanup.push(async()=>{service.controller.abort();await service.done;await host.harness.lifecycle.dispose();await rm(dir,{recursive:true,force:true});});
 const account=await host.harness.behavior.callRpc('account.add',{provider,source:{kind:'api-key',apiKey:'synthetic-key'},label:'Synthetic subscription',priority:0}) as Account;
 await host.harness.behavior.callRpc('account.setEmail',{accountId:account.id,email:'account@example.com',expectedEmail:null});
 if(provider==='devin')await host.harness.behavior.callRpc('account.add',{provider:'claude',source:{kind:'api-key',apiKey:'synthetic-secondary'},label:'Secondary fixture',priority:0});
 const env=await host.harness.behavior.resolveProviderEnv(provider==='devin'?'claude-code':providerId,{threadId:'thread-one',projectId:'project-one',hostId:'host-one'});
 const key=env.find(entry=>['ANTHROPIC_AUTH_TOKEN','CURSOR_API_KEY','OXI_DEVIN_POOL_TOKEN','KIMI_API_KEY','ZAI_API_KEY','OPENCODE_API_KEY'].includes(entry.name));
 expect(typeof key?.value).toBe('string');return {host,account,token:key!.value as string,dir};
}
it.each([
 ['claude','claude-code','/v1/messages'],['kimi','acp-opencode-kimi','/kimi/v1/messages'],['zai','acp-opencode-zai','/zai/v1/chat/completions'],['opencode-go','acp-opencode-go','/opencode-go/v1/chat/completions'],['cursor','acp-oxi-cursor','/cursor/rpc'],['devin','acp-oxi-devin-pool','/devin/exa.seat_management_pb.SeatManagementService/GetUserStatus'],
] as const)('shows only the observed %s account in its own thread',async(provider,providerId,route)=>{
 const {host,account,token}=await setup(provider,providerId);
 expect(await host.harness.behavior.callRpc('thread.account',{threadId:'thread-one'})).toMatchObject({state:'unobserved',account:null});
 const body=provider==='devin'?Uint8Array.of(10,3,26,1,120):'{}';
 const response=await host.harness.behavior.fetchHttp('POST',route,{headers:{authorization:`${provider==='devin'?'Basic':'Bearer'} ${token}`,'x-api-key':token,'content-type':provider==='devin'?'application/proto':'application/json','x-bb-cursor-rpc-path':'agent.v1.AgentService/Run'},body});
 expect(response.status).toBe(200);await response.arrayBuffer();
 expect(await host.harness.behavior.callRpc('thread.account',{threadId:'thread-one'})).toMatchObject({state:'observed',account:{id:account.id,email:'account@example.com'}});
 expect(await host.harness.behavior.callRpc('thread.account',{threadId:'thread-two'})).toMatchObject({state:'unobserved',account:null});
 await host.harness.behavior.callRpc('bypass.set',{threadId:'thread-one',bypassed:true});
 expect(await host.harness.behavior.callRpc('thread.account',{threadId:'thread-one'})).toMatchObject({state:'bypassed',account:null});
});
it('rejects invalid emails and conflicting edits without changing the prior address',async()=>{
 const {host,account}=await setup('kimi','acp-opencode-kimi');
 await expect(host.harness.behavior.callRpc('account.setEmail',{accountId:account.id,email:'invalid'})).rejects.toThrow();
 await expect(host.harness.behavior.callRpc('account.setEmail',{accountId:account.id,email:'new@example.com',expectedEmail:null})).rejects.toThrow();
 const listed=await host.harness.behavior.callRpc('account.list',null) as Account[];expect(listed[0]?.email).toBe('account@example.com');
 await host.harness.behavior.callRpc('account.setEmail',{accountId:account.id,email:null,expectedEmail:'account@example.com'});
 expect((await host.harness.behavior.callRpc('account.list',null) as Account[])[0]?.email).toBeNull();
});
it('does not let a manually supplied address replace provider OAuth identity',async()=>{
 const {host,dir}=await setup('claude','claude-code');
 const account=await new AccountStore(host.bb.storage.kv,path.join(dir,'plugins',host.bb.pluginId,'secrets','accounts')).add({provider:'claude',kind:'oauth',label:'Synthetic sign-in',email:'verified@example.com',
  accountUuid:null,subscriptionType:null,rateLimitTier:null,enabled:true,priority:0},{kind:'oauth',accessToken:'synthetic-access',refreshToken:'synthetic-refresh',expiresAt:null});
 await expect(host.harness.behavior.callRpc('account.setEmail',{accountId:account.id,email:'manual@example.com'})).rejects.toThrow('OAuth email');
 expect((await host.bb.storage.kv.get<Account[]>('accounts:v1'))!.find(value=>value.id===account.id)!.email).toBe('verified@example.com');
});
it.each(['bypass','routing-off','account-disabled'] as const)('cancels queued recovery after actual %s routing or availability changes',async change=>{
 const {host,account}=await setup('kimi','acp-opencode-kimi');
 host.harness.sdk.stub('threads.get',async()=>makeThreadResponse({id:'thread-one',providerId:'acp-opencode-kimi',status:'error'}));
 host.harness.sdk.stub('threads.events.list',async()=>[{threadId:'thread-one',type:'client/turn/requested',data:{requestId:'request-one'}}] as never);
 host.harness.sdk.stub('threads.queue.list',async()=>[]);
 const retry=vi.fn(async()=>({ok:true,delivery:'queued',queuedMessageId:'retry-one'}) as never);host.harness.sdk.stub('threads.retry',retry);
 await host.harness.behavior.emitThreadEvent('turn.failed',makeTurnFailedEvent({threadId:'thread-one',requestId:'request-one',errorInfo:{category:'connection-failed',httpStatusCode:503,providerCode:null}}));
 expect(retry).toHaveBeenCalledTimes(1);
 if(change==='bypass')await host.harness.behavior.callRpc('bypass.set',{threadId:'thread-one',bypassed:true});
 else if(change==='routing-off')await host.harness.behavior.callRpc('routing.set',{provider:'kimi',enabled:false});
 else await host.harness.behavior.callRpc('account.disable',{id:account.id});
 const env=await host.harness.behavior.resolveProviderEnv('acp-opencode-kimi',{threadId:'thread-one',projectId:'project-one',hostId:'host-one'});
 if(change==='account-disabled')expect(env).toEqual(expect.arrayContaining([expect.objectContaining({name:'OXI_KIMI_BASE_URL'}),expect.objectContaining({name:'KIMI_API_KEY'})]));
 else expect(env).toEqual([]);
 const hook=host.harness.registrations.hooks['message.dispatch']!;
 expect(await hook(makeMessageDispatchHookContext({thread:{id:'thread-one',status:'error'},requestedExecution:{providerId:'acp-opencode-kimi'},queuedMessages:[{id:'retry-one',payload:{kind:'retry',retryOfTurnRequestId:'request-one',attempt:2,reason:'Temporary connection failure. Retry 1/3.'}}]} as unknown as NonNullable<Parameters<typeof makeMessageDispatchHookContext>[0]>))).toMatchObject({action:'reject'});
});

it('validates manual choices, persists selection and rejects bypass and foreign accounts',async()=>{
 const {host,account,token}=await setup('claude','claude-code');
 const call=(method:string,input:unknown)=>host.harness.behavior.callRpc(method,input);
 const other=await call('account.add',{provider:'claude',source:{kind:'api-key',apiKey:'synthetic-other'},label:'Other',priority:1}) as Account;
 const foreign=await call('account.add',{provider:'kimi',source:{kind:'api-key',apiKey:'synthetic-foreign'},label:'Foreign',priority:1}) as Account;
 expect(await call('thread.accountChoices',{threadId:'thread-one'})).toMatchObject({available:true,mode:'auto'});
 expect(await call('thread.switchAccount',{threadId:'thread-one',accountId:other.id})).toMatchObject({mode:'manual',currentAccountId:other.id});
 await expect(call('thread.switchAccount',{threadId:'thread-one',accountId:foreign.id})).rejects.toThrow();
 const response=await host.harness.behavior.fetchHttp('POST','/v1/messages',{headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:'{}'});
 expect(response.status).toBe(200);await response.text();
 expect(await call('thread.account',{threadId:'thread-one'})).toMatchObject({account:{id:other.id}});
 await call('account.disable',{id:other.id});
 await expect(call('thread.switchAccount',{threadId:'thread-one',accountId:other.id})).rejects.toThrow();
 await call('account.setProjects',{accountId:account.id,projects:{onlySelected:true,rules:[{projectId:'other-project',role:'primary'}]}});
 await expect(call('thread.switchAccount',{threadId:'thread-one',accountId:account.id})).rejects.toThrow();
 await call('bypass.set',{threadId:'thread-one',bypassed:true});
 await expect(call('thread.switchAccount',{threadId:'thread-one',accountId:null})).rejects.toThrow();
});

it('keeps failover opt-in configurable through CLI without a UI setting',async()=>{
 const {host}=await setup('claude','claude-code');
 expect(await host.harness.behavior.callRpc('config.get',null)).toMatchObject({pinnedFailover:false});
 const result=await host.harness.behavior.runCli(['config','set','pinnedFailover','true']);
 expect(result.exitCode).toBe(0);
 expect(await host.harness.behavior.callRpc('config.get',null)).toMatchObject({pinnedFailover:true});
 expect((await host.harness.behavior.runCli(['config'])).stdout).toContain('pinnedFailover: true');
});

it('does not offer disabled accounts in the thread account picker',async()=>{
 const {host,account}=await setup('claude','claude-code');
 const call=(method:string,input:unknown)=>host.harness.behavior.callRpc(method,input);
 const off=await call('account.add',{provider:'claude',source:{kind:'api-key',apiKey:'synthetic-disabled'},label:'Disabled',priority:2}) as Account;
 await call('account.disable',{id:off.id});
 const choices=await call('thread.accountChoices',{threadId:'thread-one'}) as {accounts:Array<{id:string}>};
 expect(choices.accounts.map(item=>item.id)).toEqual([account.id]);
});

it('reports account availability by the thread project role, not the global one',async()=>{
 const {host,account}=await setup('claude','claude-code');
 const call=(method:string,input:unknown)=>host.harness.behavior.callRpc(method,input);
 // A global reserve is suppressed while a global primary is usable, but this project
 // promotes it to primary: the thread can use it now.
 const promoted=await call('account.add',{provider:'claude',source:{kind:'api-key',apiKey:'synthetic-promoted'},label:'Promoted',priority:1}) as Account;
 await call('account.setRole',{accountId:promoted.id,role:'reserve'});
 await call('account.setProjects',{accountId:promoted.id,projects:{onlySelected:false,rules:[{projectId:'project-one',role:'primary'}]},expectedProjects:null});
 const choices=await call('thread.accountChoices',{threadId:'thread-one'}) as {accounts:Array<{id:string;state:string}>};
 expect(choices.accounts.find(item=>item.id===promoted.id)?.state).toBe('ready');
 expect(choices.accounts.find(item=>item.id===account.id)?.state).toBe('ready');
});

const noPicker={available:false,currentAccountId:null,mode:'auto',pinned:false,accounts:[]};
it.each(['acp-agy','acp-grok','unsupported','constructor','bypass','routing-off'])(
 'reports picker unavailable and denies both writes for %s',async route=>{
  const {host,account}=await setup('claude','claude-code');
  const {callRpc:call}=host.harness.behavior;
  const input={threadId:'thread-one'};
  if(route==='bypass')await call('bypass.set',{...input,bypassed:true});
  else if(route==='routing-off')await call('routing.set',{provider:'claude',enabled:false});
  else host.harness.sdk.stub('threads.get',async()=>({...makeThreadResponse({id:input.threadId,providerId:route,projectId:'project-one'}),environment:{hostId:'host-one'}}) as never);
  if(route==='unsupported'||route==='constructor')expect(await call('thread.account',input)).toMatchObject({state:'unsupported'});
  const before=await host.bb.storage.kv.get('thread-account-selection-v1');
  expect(await call('thread.accountChoices',input)).toEqual(noPicker);
  for(const accountId of [null,account.id])await expect(call('thread.switchAccount',{...input,accountId})).rejects.toThrow();
  expect(await host.bb.storage.kv.get('thread-account-selection-v1')).toEqual(before);
 });

it('keeps picker lookup and environment failures visible',async()=>{
 const {host}=await setup('claude','claude-code');
 const read=()=>host.harness.behavior.callRpc('thread.accountChoices',{threadId:'thread-one'});
 host.harness.sdk.stub('threads.get',async()=>{throw Error('lookup failed');});
 await expect(read()).rejects.toThrow('lookup failed');
 host.harness.sdk.stub('threads.get',async()=>({...makeThreadResponse({id:'thread-one',providerId:'claude-code'}),environment:null}) as never);
 await expect(read()).rejects.toThrow('Окружение треда недоступно');
});

it.each(['read','manual','auto'])('guards against a picker context change during %s',async mode=>{
 const {host,account}=await setup('claude','claude-code');
 let reads=0;
 host.harness.sdk.stub('threads.get',async()=>({...makeThreadResponse({id:'thread-one',providerId:'claude-code',
  projectId:++reads===1?'project-one':'project-two'}),environment:{hostId:'host-one'}}) as never);
 const before=await host.bb.storage.kv.get('thread-account-selection-v1');
 if(mode==='read')expect(await host.harness.behavior.callRpc('thread.accountChoices',{threadId:'thread-one'})).toEqual(noPicker);
 else await expect(host.harness.behavior.callRpc('thread.switchAccount',{threadId:'thread-one',accountId:mode==='manual'?account.id:null})).rejects.toThrow();
 expect(await host.bb.storage.kv.get('thread-account-selection-v1')).toEqual(before);
});
