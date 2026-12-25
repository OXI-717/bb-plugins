import {expect,it,vi} from 'vitest';
import {createBrowserRouter, browserHostContract, createMacBrowserHandlers} from './browser-host.js';
import {BrowserLaunchError} from './browser-profiles.js';
const account={id:'11111111-1111-4111-8111-111111111111',provider:'kimi' as const,email:'test@example.com',label:'Test'};
it('pins remote browser to Mac and sends only browser metadata',async()=>{
 const call=vi.fn(async()=>({opened:true as const}));const local=vi.fn();
 const router=createBrowserRouter({getHostId:()=> 'mac',listHosts:async()=>[{id:'mac',status:'connected'}],accounts:async()=>[{...account,apiKey:'must-not-travel'}],callHost:call,localOpen:local,localList:async()=>[]});
 await router.open(account.id,'https://example.com/login');
 expect(call).toHaveBeenCalledWith('open',{accounts:[account],accountId:account.id,url:'https://example.com/login'},'mac');
 expect(local).not.toHaveBeenCalled();
});
it('never falls back or retries on offline or uncertain remote launch',async()=>{
 const local=vi.fn();let online=false;const call=vi.fn(async()=>{throw Error('timeout');});
 const router=createBrowserRouter({getHostId:()=> 'mac',listHosts:async()=>online?[{id:'mac',status:'connected'}]:[],accounts:async()=>[account],callHost:call,localOpen:local,localList:async()=>[]});
 await expect(router.open(account.id)).rejects.toThrow();expect(call).not.toHaveBeenCalled();
 online=true;await expect(router.open(account.id)).rejects.toThrow();expect(call).toHaveBeenCalledTimes(1);expect(local).not.toHaveBeenCalled();
});
it('host refuses VPN-off and unsupported OS before browser work; VPN-on reaches only local registry',async()=>{
 let connected=false;const launch=vi.fn(async(_options:unknown)=>({}));
 const handlers=createMacBrowserHandlers({platform:()=> 'darwin',dataDir:()=>'/synthetic/bb',registryExists:async()=>true,readEvidence:async()=>({state:connected?'connected':'disconnected',assurance:connected?'verified_ipv4':'unverified'}),open:launch,list:async()=>[]});
 await expect(handlers.open({accounts:[account],accountId:account.id})).rejects.toThrow();expect(launch).not.toHaveBeenCalled();
 connected=true;expect(await handlers.open({accounts:[account],accountId:account.id})).toEqual({opened:true});
 expect(launch.mock.calls[0]?.[0]).toMatchObject({dataDir:'/synthetic/bb',query:account.id});
 const other=createMacBrowserHandlers({platform:()=> 'linux',dataDir:()=>'/synthetic/bb',registryExists:async()=>true,readEvidence:async()=>({state:'connected',assurance:'verified_ipv4'}),open:launch,list:async()=>[]});
 await expect(other.open({accounts:[account],accountId:account.id})).rejects.toThrow();expect(launch).toHaveBeenCalledTimes(1);
});
it('rejects arbitrary paths, credentials and invalid URLs in host contract',()=>{
 const schema=browserHostContract.open.input as any;
 for(const extra of [{apiKey:'secret'},{dataDir:'/tmp'},{url:'file:///tmp/a'},{url:'https://user@example.com'}])expect(schema.safeParse({accounts:[account],accountId:account.id,...extra}).success).toBe(false);
});
it('refuses missing retained registry rather than creating duplicate native profiles',async()=>{
 const open=vi.fn();const h=createMacBrowserHandlers({platform:()=> 'darwin',dataDir:()=>'/synthetic/bb',registryExists:async()=>false,readEvidence:async()=>({state:'connected',assurance:'verified_ipv4'}),open,list:async()=>[]});
 await expect(h.open({accounts:[account],accountId:account.id})).rejects.toThrow();expect(open).not.toHaveBeenCalled();
});
it('pins Google onboarding to configured Mac and a separate profile',async()=>{
 const call=vi.fn(async(_m:string,_i:unknown,_h:string)=>({opened:true as const}));const local=vi.fn();let host:string|null='mac';
 const router=createBrowserRouter({getHostId:()=>host,listHosts:async()=>[{id:'mac',status:'connected'}],accounts:async()=>[account],callHost:call,localOpen:local,localList:async()=>[]});
 await router.openAgyLogin('https://accounts.google.com/o/oauth2/v2/auth?state=synthetic');
 const input=call.mock.calls[0]![1] as {accountId:string;accounts:unknown[]};
 expect(input.accountId).not.toBe(account.id);expect(input.accounts.at(-1)).toMatchObject({provider:'agy',email:null});expect(local).not.toHaveBeenCalled();
 await expect(router.openAgyLogin('https://evil.example/login')).rejects.toThrow();
 host=null;await expect(router.openAgyLogin('https://accounts.google.com/o/oauth2/v2/auth')).rejects.toThrow('Select');expect(call).toHaveBeenCalledTimes(1);
});

it('keeps first-use close-and-retry guidance without exposing remote errors',async()=>{
 const router=createBrowserRouter({getHostId:()=> 'mac',listHosts:async()=>[{id:'mac',status:'connected'}],accounts:async()=>[account],callHost:async()=>{throw Error('private remote details');},localOpen:vi.fn(),localList:async()=>[]});
 const error=await router.openAgyLogin('https://accounts.google.com/o/oauth2/v2/auth').catch(e=>e as Error);
 if(!(error instanceof Error))throw Error('Expected browser failure');
 expect(error.message).toContain('close Helium once');expect(error.message).not.toContain('private remote details');
});

 it('binds proxy browser only from server account policy and refuses proxy lookup failure without local fallback',async()=>{
 const call=vi.fn(async(_m:string,_i:unknown,_h:string)=>({opened:true as const}));const local=vi.fn();
 const proxy=vi.fn(async()=>({proxyUrl:'http://fixture:synthetic@proxy.example:18444/'}));
 const router=createBrowserRouter({getHostId:()=> 'mac',listHosts:async()=>[{id:'mac',status:'connected'}],accounts:async()=>[account],exitForAccount:proxy,routedAccountIds:()=>[account.id],callHost:call,localOpen:local,localList:async()=>[]});
 await router.open(account.id);expect(proxy).toHaveBeenCalledWith(account.id);
 expect(call.mock.calls[0]).toEqual(['open',{accounts:[account],routedAccountIds:[account.id],accountId:account.id,proxyUrl:'http://fixture:synthetic@proxy.example:18444/'},'mac']);
 proxy.mockRejectedValueOnce(Error('unavailable'));await expect(router.open(account.id)).rejects.toThrow('unavailable');
 expect(call).toHaveBeenCalledTimes(1);expect(local).not.toHaveBeenCalled();
});

it('propagates honest allowlisted remote failure reasons without leaking raw remote details',async()=>{
 const expectFailure=async(promise:Promise<unknown>):Promise<Error>=>{
  const err=await promise.catch(e=>e as unknown);
  if(!(err instanceof Error))throw Error('Expected browser failure');
  return err;
 };
 const routedRouter=(remoteError:Error)=>createBrowserRouter({
  getHostId:()=> 'mac',
  listHosts:async()=>[{id:'mac',status:'connected'}],
  accounts:async()=>[account],
  exitForAccount:async()=>({proxyUrl:'http://fixture:secretpass@proxy.example:18444/'}),
  routedAccountIds:()=>[account.id],
  callHost:async()=>{throw remoteError;},
  localOpen:vi.fn(),
  localList:async()=>[],
 });
 const proxyTimeoutErr=await expectFailure(routedRouter(Error('Remote RPC: ConnectTimeoutError 198.51.100.10 secretpass [browser:proxy_connect_timeout]')).open(account.id));
 expect(proxyTimeoutErr.message).toContain('assigned account proxy timed out');
 expect(proxyTimeoutErr.message).not.toContain('did not confirm launch');
 expect(proxyTimeoutErr.message).not.toContain('198.51.100.10');
 expect(proxyTimeoutErr.message).not.toContain('secretpass');

 const proxyUnreachableErr=await expectFailure(routedRouter(new BrowserLaunchError('proxy_unreachable','ECONNREFUSED private-proxy:18444')).open(account.id));
 expect(proxyUnreachableErr.message).toContain('assigned account proxy is unreachable');
 expect(proxyUnreachableErr.message).not.toContain('private-proxy');

 const proxyAuthErr=await expectFailure(routedRouter(Error('RPC failed [browser:proxy_auth_failed]')).open(account.id));
 expect(proxyAuthErr.message).toContain('rejected authentication (407)');

 const geoErr=await expectFailure(routedRouter(Error('Remote RPC: private-host-trace secretpass [browser:exit_geo_unavailable]')).open(account.id));
 expect(geoErr.message).toContain('exit timezone lookup services did not return a valid timezone through the assigned proxy');
 expect(geoErr.message).not.toContain('did not confirm launch');
 expect(geoErr.message).not.toContain('private-host-trace');
 expect(geoErr.message).not.toContain('secretpass');

 const directRouter=(remoteError:Error)=>createBrowserRouter({
  getHostId:()=> 'mac',
  listHosts:async()=>[{id:'mac',status:'connected'}],
  accounts:async()=>[account],
  callHost:async()=>{throw remoteError;},
  localOpen:vi.fn(),
  localList:async()=>[],
 });
 const directGeoErr=await expectFailure(directRouter(new BrowserLaunchError('exit_geo_unavailable','raw message')).open(account.id));
 expect(directGeoErr.message).toContain('exit IP timezone');
 expect(directGeoErr.message).not.toContain('assigned proxy');
 expect(directGeoErr.message).not.toContain('raw message');

 const vpnErr=await expectFailure(directRouter(Error('RPC failed [browser:vpn_unverified]')).open(account.id));
 expect(vpnErr.message).toContain('verified_ipv4');

 const heliumErr=await expectFailure(directRouter(Error('RPC failed [browser:helium_running]')).openAgyLogin('https://accounts.google.com/o/oauth2/v2/auth'));
 expect(heliumErr.message).toContain('Close Helium once');

 const unknownErr=await expectFailure(directRouter(Error('private stack [browser:arbitrary_unlisted_code]')).open(account.id));
 expect(unknownErr.message).toBe('Remote account browser did not confirm launch. Check the Mac before retrying.');
 expect(unknownErr.message).not.toContain('private stack');
 expect(unknownErr.message).not.toContain('arbitrary_unlisted_code');
});

it('surfaces honest reasons end-to-end from Mac host handlers through router',async()=>{
 const handlers=createMacBrowserHandlers({
  platform:()=> 'darwin',
  dataDir:()=>'/synthetic/bb',
  registryExists:async()=>true,
  readEvidence:async()=>({state:'disconnected',assurance:'unverified'}),
  open:vi.fn(),
  list:async()=>[],
 });
 const router=createBrowserRouter({
  getHostId:()=> 'mac',
  listHosts:async()=>[{id:'mac',status:'connected'}],
  accounts:async()=>[account],
  callHost:async(_m,input)=>handlers.open(input as any),
  localOpen:vi.fn(),
  localList:async()=>[],
 });
 await expect(router.open(account.id)).rejects.toThrow(/verified_ipv4/);

 const proxyTimeoutHandlers=createMacBrowserHandlers({
  platform:()=> 'darwin',
  dataDir:()=>'/synthetic/bb',
  registryExists:async()=>true,
  readEvidence:async()=>({state:'connected',assurance:'verified_ipv4'}),
  open:async()=>{throw new BrowserLaunchError('proxy_connect_timeout','internal host details');},
  list:async()=>[],
 });
 const routedRouter=createBrowserRouter({
  getHostId:()=> 'mac',
  listHosts:async()=>[{id:'mac',status:'connected'}],
  accounts:async()=>[account],
  exitForAccount:async()=>({proxyUrl:'http://u:p@proxy.example:18444/'}),
  routedAccountIds:()=>[account.id],
  callHost:async(_m,input)=>proxyTimeoutHandlers.open(input as any),
  localOpen:vi.fn(),
  localList:async()=>[],
 });
 const err=await routedRouter.open(account.id).catch(e=>e as unknown);
 if(!(err instanceof Error))throw Error('Expected browser failure');
 expect(err.message).toContain('assigned account proxy timed out');
 expect(err.message).not.toContain('internal host details');
});
