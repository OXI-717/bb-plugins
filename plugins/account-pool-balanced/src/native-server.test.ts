import {createFakePluginHost,makeHostResponse} from '@get-bb/plugin-sdk/testing';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {it,expect,vi} from 'vitest';
import {nativeAccountsSchema} from './native-accounts.js';
import {nativeQuotaTargetSchema} from './native-quota-wire.js';
import {createAccountPoolPlugin} from './server.js';
import {EXECUTOR,startNativeOwnerPool} from './native-owner-test-fixture.js';

function nativeTestHosts(...ids:string[]) {
  return {
    list:async()=>ids.map(id=>makeHostResponse({id})),
    get:async({hostId}:{hostId:string})=>{
      if(!ids.includes(hostId))throw Error('Host not enrolled');
      return makeHostResponse({id:hostId});
    },
  };
}

it('authenticates prepared runtime grants against the server profile registry before a native task',async()=>{
  const host=createFakePluginHost({pluginId:'account-pool',sdk:{hosts:nativeTestHosts('host-one')}});
  const upstream=vi.fn(async()=>new Response('{}'));
  try{
    await createAccountPoolPlugin({fetch:upstream})(host.bb);
    const execution={runtimeId:'runtime-one',gatewayId:'gateway-one',runtimeSha256:'a'.repeat(64),profile:{id:'fixture-exit',version:1}};
    const executor={id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:true,execution};
    const configure=()=>host.harness.behavior.runCli(['native','configure',JSON.stringify(executor)]);
    expect((await configure()).exitCode).toBe(1);
    const profile={id:'fixture-exit',version:1,label:'Fixture',node:'node-one',hostIds:['host-one'],transport:'ssh-connect',endpoint:'http://127.0.0.1:19081',dns:'remote',ipv4:true,ipv6:false,failure:'closed',expectedExit:['192.0.2.1'],assurance:'proxy-enforced'};
    expect((await host.harness.behavior.runCli(['egress','configure',JSON.stringify(profile)])).exitCode).toBe(0);
    expect((await configure()).exitCode).toBe(0);
    expect((await host.harness.behavior.runCli(['native','mode','managed'])).exitCode).toBe(0);
    const visible=await host.harness.behavior.callRpc('native.accounts',null);
    expect(visible).toEqual({managed:true,selectionRevision:expect.any(String),accounts:[{accountId:'subscription-one',projects:{onlySelected:true,rules:[{projectId:'project-one',role:'inherit'}]},projectsRevision:expect.any(String),mixedProjects:false,executors:[{id:'native-one',hostId:'host-one',enabled:true,autopilotAllowed:false}],active:0,queued:0,uncertain:0,
      quotaWindows:{fiveHour:null,weekly:null},cap:null,admission:{state:'quota-unknown',opensAt:null,closedBy:null},
      summary:expect.objectContaining({id:'subscription-one',provider:'agy',enabled:true,status:'ready'})}]});
    const env=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'project-one',threadId:'thread-one'});
    const token=env.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value;
    const sessionId=randomUUID();
    const denied=await host.harness.behavior.fetchHttp('POST','/native/agy',{
      headers:{authorization:`Bearer ${token}`,'x-bb-native-task-process':'1858e38e-2aa0-4f82-a565-1e154b3adcf9/23456'},
      body:JSON.stringify({action:'acquire',executorId:'native-one',sessionId}),
    });
    expect(await denied.json()).toEqual({error:'native-task-process-denied'});
    const response=await host.harness.behavior.fetchHttp('POST','/native/agy',{headers:{authorization:`Bearer ${token}`},body:JSON.stringify({action:'acquire',executorId:'native-one',sessionId})});
    expect(response.status).toBe(200);
    expect((await response.json()).binding).toMatchObject({...execution,schema:'bb-account-pool/native-execution/1',sessionId,accountId:'subscription-one',hostId:'host-one',kind:'task',caller:{hostId:'host-one',projectId:'project-one',threadId:'thread-one'}});
    expect(upstream).not.toHaveBeenCalled();
  }finally{await host.harness.lifecycle.dispose();}
});

it('real registration binds CLI, BB env, authenticated HTTP and forbids the old model/OAuth path',async()=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'native-pool-'));
  const upstream=vi.fn(async()=>new Response('{}'));
  const host=createFakePluginHost({pluginId:'account-pool',dataDir,sdk:{hosts:nativeTestHosts('host-one')}});
  try{
    await createAccountPoolPlugin({fetch:upstream})(host.bb);
    const executor={id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],catalogCallerIds:['catalog-client'],projectIds:['project-one'],enabled:true};
    expect((await host.harness.behavior.runCli(['native','configure',JSON.stringify(executor)])).exitCode).toBe(0);
    expect((await host.harness.behavior.runCli(['native','mode','managed'])).exitCode).toBe(0);
    const env=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'project-one',threadId:'thread-one'});
    expect(env.find(e=>e.name==='OXI_AGY_NATIVE_REQUIRED')?.value).toBe('1');
    expect(env.find(e=>e.name==='OXI_AGY_NATIVE_EXECUTOR')?.value).toBe('native-one');
    expect(env.find(e=>e.name==='OXI_AGY_NATIVE_ACCOUNT')?.value).toBe('subscription-one');
    expect(env.some(e=>e.name==='OXI_AGY_POOL_AUTH_TOKEN')).toBe(false);
    // Real discovery sends null scope; the fake host helper types only threads.
    const discoveryContext={hostId:'host-one',projectId:null,threadId:null};
    const discovery=await host.harness.behavior.resolveProviderEnv('acp-agy',discoveryContext as unknown as Parameters<typeof host.harness.behavior.resolveProviderEnv>[1]);
    expect(discovery.find(e=>e.name==='OXI_AGY_NATIVE_EXECUTOR')?.value).toBe('native-one');
    expect(discovery.find(e=>e.name==='OXI_AGY_NATIVE_ACCOUNT')?.value).toBe('subscription-one');
    expect(discovery.find(e=>e.name==='OXI_AGY_NATIVE_CATALOG_ONLY')?.value).toBe('1');
    expect(discovery.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')?.value).toBe('');
    for(const projectId of ['project-one','other-project']){
      const context={...discoveryContext,projectId} as unknown as Parameters<typeof host.harness.behavior.resolveProviderEnv>[1];
      const scoped=await host.harness.behavior.resolveProviderEnv('acp-agy',context);
      expect(scoped.find(e=>e.name==='OXI_AGY_NATIVE_CATALOG_ONLY')?.value).toBe('1');
      expect(scoped.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')?.value).toBe('');
      expect(scoped.find(e=>e.name==='OXI_AGY_NATIVE_EXECUTOR')?.value).toBe(projectId==='project-one'?'native-one':'');
      expect(scoped.find(e=>e.name==='OXI_AGY_NATIVE_ACCOUNT')?.value).toBe(projectId==='project-one'?'subscription-one':'');
    }
    expect(env.find(e=>e.name==='OXI_AGY_NATIVE_CATALOG_ONLY')?.value).toBe('0');
    const token=env.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value as string;
    const acquire = {action:'acquire',executorId:'native-one',sessionId:randomUUID()};
    const machineAuth = {authorization:'Bearer synthetic-bb-machine-credential'};
    const response=await host.harness.behavior.fetchHttp('POST','/native/agy',{
      headers:{...machineAuth,'x-bb-account-pool-token':token},body:JSON.stringify(acquire),
    });
    expect(response.status).toBe(200);const lease=await response.json();expect(lease.state).toBe('active');
    for (const headers of [
      machineAuth,
      {...machineAuth,'x-bb-account-pool-token':'synthetic-invalid-pool-token'},
      {authorization:`Bearer ${token}`,'x-bb-account-pool-token':''},
      {authorization:`Bearer ${token}`,'x-bb-account-pool-token':`${token}, ${token}`},
    ]) {
      const refused=await host.harness.behavior.fetchHttp('POST','/native/agy',{headers,body:JSON.stringify(acquire)});
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({error:'native-unauthorized'});
    }
    const poll=await host.harness.behavior.fetchHttp('POST','/native/agy',{
      headers:{...machineAuth,'x-bb-account-pool-token':token},body:JSON.stringify({action:'poll',leaseId:lease.leaseId}),
    });
    expect(poll.status).toBe(200);
    expect((await host.harness.behavior.runCli(['bypass','thread-one'])).exitCode).toBe(0);
    for(const input of [{action:'poll',leaseId:lease.leaseId},{action:'acquire',executorId:'native-one',sessionId:randomUUID()}]){
      const bypassed=await host.harness.behavior.fetchHttp('POST','/native/agy',{headers:{authorization:`Bearer ${token}`},body:JSON.stringify(input)});
      expect(bypassed.status).toBe(403);expect(await bypassed.json()).toEqual({error:'native-thread-bypassed'});
    }
    const foreign=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'foreign',threadId:'thread-foreign'});
    const foreignToken=foreign.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value as string;
    const denied=await host.harness.behavior.fetchHttp('POST','/native/agy',{
      headers:{...machineAuth,'x-bb-account-pool-token':foreignToken},body:JSON.stringify({action:'poll',leaseId:lease.leaseId}),
    });
    expect(denied.status).toBe(403);
    expect(foreign.find(e=>e.name==='OXI_AGY_NATIVE_EXECUTOR')?.value).toBe('');
    expect(foreign.find(e=>e.name==='OXI_AGY_NATIVE_ACCOUNT')?.value).toBe('');
    await expect(host.harness.behavior.fetchHttp('GET','/agy/v1beta/models',{headers:{authorization:`Bearer ${token}`}})).rejects.toThrow('no http route');
    const login=await host.harness.behavior.runCli(['account','add','--provider','agy','--login']);expect(login.exitCode).toBe(1);
    expect(upstream).not.toHaveBeenCalled();
    const release=await host.harness.behavior.fetchHttp('POST','/native/agy',{headers:{authorization:`Bearer ${token}`},body:JSON.stringify({action:'release',leaseId:lease.leaseId,stopped:true})});
    expect(release.status).toBe(200);
    const state=JSON.parse((await host.harness.behavior.runCli(['native','status','--json'])).stdout);
    expect(state.leases).toHaveLength(0);expect(state.events.map((e:{event:string})=>e.event)).toEqual(['queued','active','released']);
  }finally{await host.harness.lifecycle.dispose();await rm(dataDir,{recursive:true,force:true});}
});


it('saves native projects through RPC and contributes the executor for a future project',async()=>{
  const host=createFakePluginHost({pluginId:'account-pool',sdk:{hosts:nativeTestHosts('host-one')}});
  try{
    await createAccountPoolPlugin({fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    const executor={id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:true};
    expect((await host.harness.behavior.runCli(['native','configure',JSON.stringify(executor)])).exitCode).toBe(0);
    await host.harness.behavior.runCli(['native','mode','managed']);
    const context={hostId:'host-one',projectId:'future-project',threadId:'thread-new'};
    const before=await host.harness.behavior.resolveProviderEnv('acp-agy',context);
    expect(before.find(e=>e.name==='OXI_AGY_NATIVE_EXECUTOR')?.value).toBe('');
    expect(before.find(e=>e.name==='OXI_AGY_NATIVE_ACCOUNT')?.value).toBe('');
    const account=nativeAccountsSchema.parse(await host.harness.behavior.callRpc('native.accounts',null)).accounts[0];
    const input={accountId:account.accountId,projects:{onlySelected:false,rules:[]},expectedRevision:account.projectsRevision};
    await host.harness.behavior.callRpc('native.setProjects',input);
    const after=await host.harness.behavior.resolveProviderEnv('acp-agy',context);
    expect(after.find(e=>e.name==='OXI_AGY_NATIVE_EXECUTOR')?.value).toBe('native-one');
    expect(after.find(e=>e.name==='OXI_AGY_NATIVE_ACCOUNT')?.value).toBe('subscription-one');
    await expect(host.harness.behavior.callRpc('native.setProjects',input)).rejects.toThrow();
  }finally{await host.harness.lifecycle.dispose();}
});


it('maintenance denies native acquire and poll while allowing confirmed cleanup',async()=>{
  const host=createFakePluginHost({pluginId:'account-pool',sdk:{hosts:nativeTestHosts('host-one')}});
  try{
    await createAccountPoolPlugin({fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    const executor={id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:true};
    await host.harness.behavior.runCli(['native','configure',JSON.stringify(executor)]);
    await host.harness.behavior.runCli(['native','mode','managed']);
    const env=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'project-one',threadId:'thread-one'});
    const token=env.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value;
    const request=(input:object)=>host.harness.behavior.fetchHttp('POST','/native/agy',{headers:{authorization:`Bearer ${token}`},body:JSON.stringify(input)});
    const acquired=await request({action:'acquire',executorId:'native-one',sessionId:randomUUID()});
    const lease=await acquired.json();expect(acquired.status).toBe(200);
    const owner='11111111-1111-4111-8111-111111111111';
    expect((await host.harness.behavior.runCli(['maintenance','acquire','--owner',owner,'--json'])).exitCode).toBe(0);
    for(const input of [{action:'poll',leaseId:lease.leaseId},{action:'acquire',executorId:'native-one',sessionId:randomUUID()}]){
      const denied=await request(input);expect(denied.status).toBe(503);expect(await denied.json()).toEqual({error:'POOL_MAINTENANCE'});
    }
    expect(JSON.parse((await host.harness.behavior.runCli(['native','status','--json'])).stdout).leases).toHaveLength(1);
    expect((await request({action:'release',leaseId:lease.leaseId,stopped:true})).status).toBe(200);
    expect(JSON.parse((await host.harness.behavior.runCli(['native','status','--json'])).stdout).leases).toHaveLength(0);
  }finally{await host.harness.lifecycle.dispose();}
});

it('applies native account settings through the real RPC contract and routes each project without widening caller authority',async()=>{
  const host=createFakePluginHost({pluginId:'account-pool',sdk:{hosts:nativeTestHosts('host-one')}});
  try{
    await createAccountPoolPlugin({fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    for(const [id,accountId] of [['native-one','subscription-one'],['native-two','subscription-two']]){
      expect((await host.harness.behavior.runCli(['native','configure',JSON.stringify({id,accountId,hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:true})])).exitCode).toBe(0);
    }
    await host.harness.behavior.runCli(['native','mode','managed']);
    const update=async(input:Record<string,unknown>)=>{
      const state=nativeAccountsSchema.parse(await host.harness.behavior.callRpc('native.accounts',null));
      return host.harness.behavior.callRpc('native.updateAccount',{...input,expectedRevision:state.selectionRevision});
    };
    await update({accountId:'subscription-one',role:'primary',priority:1,projects:{onlySelected:false,rules:[]}});
    await update({accountId:'subscription-two',role:'reserve',priority:2,projects:{onlySelected:true,rules:[{projectId:'project-two',role:'primary'}]}});
    const context={hostId:'host-one',projectId:'project-two',threadId:'thread-one'};
    const chosen=await host.harness.behavior.resolveProviderEnv('acp-agy',context);
    expect(chosen.find(e=>e.name==='OXI_AGY_NATIVE_EXECUTOR')?.value).toBe('native-two');
    expect(chosen.find(e=>e.name==='OXI_AGY_NATIVE_ACCOUNT')?.value).toBe('subscription-two');
    const other=await host.harness.behavior.resolveProviderEnv('acp-agy',{...context,projectId:'other'});
    expect(other.find(e=>e.name==='OXI_AGY_NATIVE_EXECUTOR')?.value).toBe('native-one');
    expect(other.find(e=>e.name==='OXI_AGY_NATIVE_ACCOUNT')?.value).toBe('subscription-one');
    const foreign=await host.harness.behavior.resolveProviderEnv('acp-agy',{...context,hostId:'foreign'});
    expect(foreign.find(e=>e.name==='OXI_AGY_NATIVE_EXECUTOR')?.value).toBe('');
    expect(foreign.find(e=>e.name==='OXI_AGY_NATIVE_ACCOUNT')?.value).toBe('');
    await expect(update({accountId:'subscription-two',callerIds:['foreign']})).rejects.toThrow();
    await expect(update({accountId:'subscription-two',executor:{id:'native-one',enabled:false}})).rejects.toThrow();
  }finally{await host.harness.lifecycle.dispose();}
});

it('targeted probe reports unavailable without enabling, acquiring or calling upstream',async()=>{
  const host=createFakePluginHost({pluginId:'account-pool',sdk:{hosts:nativeTestHosts('host-one')}});
  const upstream=vi.fn(async()=>new Response('{}'));
  try{
    await createAccountPoolPlugin({fetch:upstream})(host.bb);
    const executor={id:'native-second',accountId:'subscription-two',hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:false};
    expect((await host.harness.behavior.runCli(['native','configure',JSON.stringify(executor)])).exitCode).toBe(0);
    expect((await host.harness.behavior.runCli(['native','mode','managed'])).exitCode).toBe(0);
    const before=await host.harness.behavior.runCli(['native','status','--json']);
    expect(await host.harness.behavior.callRpc('native.probe',{accountId:'subscription-two',executorId:'native-second',hostId:'host-one',projectId:'project-one'})).toEqual({accountId:'subscription-two',executorId:'native-second',hostId:'host-one',projectId:'project-one',status:'runtime-unavailable',verified:false,observedAt:expect.any(Number),catalog:[]});
    await expect(host.harness.behavior.callRpc('native.probe',{accountId:'other',executorId:'native-second',hostId:'host-one',projectId:'project-one'})).rejects.toThrow('native-diagnostic-denied');
    expect(await host.harness.behavior.runCli(['native','status','--json'])).toEqual(before);
    expect(upstream).not.toHaveBeenCalled();
  }finally{await host.harness.lifecycle.dispose();}
});

it('reports expired native leases through pool status until the operator confirms the stop',async()=>{
  const host=createFakePluginHost({pluginId:'account-pool',sdk:{hosts:nativeTestHosts('host-one')}});
  let now=1_800_000_000_000;
  try {
    await createAccountPoolPlugin({now:()=>now})(host.bb);
    const executor={id:'example-executor',accountId:'subscription-one',hostId:'host-one',
      callerIds:['host-one'],projectIds:['project-one'],enabled:true};
    const cli=async(...args:string[])=>(await host.harness.behavior.runCli(args));
    expect((await cli('native','configure',JSON.stringify(executor))).exitCode).toBe(0);
    expect((await cli('native','mode','managed')).exitCode).toBe(0);
    const env=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'project-one',threadId:'thread-one'});
    const token=env.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value;
    const response=await host.harness.behavior.fetchHttp('POST','/native/agy',{
      headers:{authorization:`Bearer ${token}`},body:JSON.stringify({action:'acquire',executorId:executor.id,sessionId:randomUUID()}),
    });
    expect(response.status).toBe(200);
    const {leaseId}=await response.json();
    const status=async()=>JSON.parse((await cli('status','--json')).stdout);
    expect((await status()).uncertainNativeLeases).toEqual([]);
    now+=125_000;
    const expected=[{leaseId,executorId:executor.id,kind:'task',ageMs:125_000,reason:'no-binding'}];
    expect((await status()).uncertainNativeLeases).toEqual(expected);
    expect(await host.harness.behavior.callRpc('status.get',null)).toMatchObject({uncertainNativeLeases:expected});
    expect((await cli('status')).stdout).toContain(`bb pool native attest-stopped ${leaseId} --confirmed`);
    expect((await status()).uncertainNativeLeases).toEqual(expected);
    expect((await cli('native','attest-stopped',leaseId,'--confirmed')).exitCode).toBe(0);
    expect((await status()).uncertainNativeLeases).toEqual([]);
  } finally {await host.harness.lifecycle.dispose();}
});

it('shares in-flight native Guard checks per host without caching completed decisions and distinguishes block vs unavailability',async()=>{
  let decision:{allowed:boolean;reason:string;temporary?:boolean}={allowed:true,reason:'connected'};
  let rpcMode:'resolve'|'deferred'|'fail'|'legacy'|'legacy-late'='resolve';
  let monotonicNow=0;
  let rpcCalls=0;
  let legacyCalls=0;
  let releaseDeferred:(()=>void)|undefined;
  const host=createFakePluginHost({
    pluginId:'account-pool',
    sdk:{
      hosts:nativeTestHosts('host-one'),
      plugins:{
        callRpc:async(request)=>{
          // This Guard predates V4; Pooler keeps its V3 and V2 paths for it.
          if(request.pluginId==='vpn-guard'&&(request.method==='networkDecisionV4'||request.method==='networkDecisionV4Poll'))throw olderGuard();
          if(request.pluginId==='vpn-guard'&&request.method==='networkDecisionV3'){
            const input=request.input as {hostId:string;provider:string;checkId:string};
            rpcCalls+=1;
            if(rpcMode==='legacy'||rpcMode==='legacy-late')throw Object.assign(Error('unknown method'),{status:404,code:'unknown_method'});
            if(rpcMode==='fail')throw Error('guard rpc failed');
            if(rpcMode==='deferred'){
              await new Promise<void>(resolve=>{releaseDeferred=resolve;});
            }
            return {schema:'bb-vpn-guard/network-decision/3',hostId:input.hostId,checkId:input.checkId,temporary:false,...decision};
          }
          if(request.pluginId==='vpn-guard'&&request.method==='networkDecisionV2'){
            legacyCalls+=1;
            const input=request.input as {hostId:string};
            if(rpcMode==='legacy-late'){
              monotonicNow+=8000;
              return {schema:'bb-vpn-guard/network-decision/2',hostId:input.hostId,allowed:true,reason:'connected'};
            }
            return {schema:'bb-vpn-guard/network-decision/2',hostId:input.hostId,allowed:false,reason:'vpn_unavailable'};
          }
          throw Error(`unexpected rpc ${request.pluginId}.${request.method}`);
        },
      },
    },
  });
  try {
    await createAccountPoolPlugin({fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    const cli=async(...args:string[])=>(await host.harness.behavior.runCli(args));
    expect((await cli('config','set','vpnGuardEnabled','true')).exitCode).toBe(0);
    const executor={id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:true};
    expect((await cli('native','configure',JSON.stringify(executor))).exitCode).toBe(0);
    expect((await cli('native','mode','managed')).exitCode).toBe(0);
    const accounts=nativeAccountsSchema.parse(await host.harness.behavior.callRpc('native.accounts',null));
    await host.harness.behavior.callRpc('native.updateAccount',{accountId:'subscription-one',maxConcurrentSessions:2,expectedRevision:accounts.selectionRevision});
    const envA=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'project-one',threadId:'thread-one'});
    const envB=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'project-one',threadId:'thread-two'});
    const tokA=envA.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value as string;
    const tokB=envB.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value as string;
    const post=(tok:string,body:object)=>host.harness.behavior.fetchHttp('POST','/native/agy',{headers:{authorization:`Bearer ${tok}`},body:JSON.stringify(body)});
    const leaseA=await (await post(tokA,{action:'acquire',executorId:'native-one',sessionId:randomUUID()})).json();
    const leaseB=await (await post(tokB,{action:'acquire',executorId:'native-one',sessionId:randomUUID()})).json();
    expect((await cli('maintenance','acquire-upgrade','--owner',upgradeOwner,'--json')).exitCode).toBe(0);
    const beforeConcurrent=rpcCalls;
    rpcMode='deferred';
    const pendingA=post(tokA,{action:'poll',leaseId:leaseA.leaseId});
    const pendingB=post(tokB,{action:'poll',leaseId:leaseB.leaseId});
    await vi.waitFor(()=>expect(releaseDeferred).toBeDefined());
    // Give second concurrent poll a tick to join the same in-flight Guard read.
    await new Promise(resolve=>setTimeout(resolve,15));
    (releaseDeferred as ()=>void)();
    const [resA,resB]=await Promise.all([pendingA,pendingB]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(rpcCalls-beforeConcurrent).toBe(1);
    // Completed decision is never cached: next poll triggers a fresh Guard read.
    rpcMode='resolve';
    expect((await post(tokA,{action:'poll',leaseId:leaseA.leaseId})).status).toBe(200);
    expect(rpcCalls-beforeConcurrent).toBe(2);
    // Explicit Guard block returns 403 native-guard-blocked.
    decision={allowed:false,reason:'manual_block'};
    const blocked=await post(tokA,{action:'poll',leaseId:leaseA.leaseId});
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({error:'native-guard-blocked'});
    const denial=host.harness.inspection.logEntries.map(entry=>JSON.stringify(entry));
    expect(denial.some(line=>line.includes('native-guard-blocked')&&line.includes('manual_block')&&line.includes('checkId'))).toBe(true);
    // Verified transient evidence and transport failure are both 503 for an active lease.
    decision={allowed:false,reason:'host_unavailable',temporary:true};
    const temporary=await post(tokA,{action:'poll',leaseId:leaseA.leaseId});
    expect(temporary.status).toBe(503);
    expect(await temporary.json()).toEqual({error:'native-guard-unavailable'});
    rpcMode='fail';
    const unavailable=await post(tokA,{action:'poll',leaseId:leaseA.leaseId});
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({error:'native-guard-unavailable'});
    expect(legacyCalls).toBe(0);
    rpcMode='legacy';
    const legacy=await post(tokA,{action:'poll',leaseId:leaseA.leaseId});
    expect(legacy.status).toBe(403);
    expect(await legacy.json()).toEqual({error:'native-guard-blocked'});
    expect(legacyCalls).toBe(1);
    const clock=vi.spyOn(performance,'now').mockImplementation(()=>monotonicNow);
    try {
      rpcMode='legacy-late';
      const late=await post(tokA,{action:'poll',leaseId:leaseA.leaseId});
      expect(late.status).toBe(503);
      expect(late.headers.get('x-bb-native-guard-failure')).toBe('timeout');
    } finally {clock.mockRestore();}

    rpcMode='deferred';
    decision={allowed:true,reason:'connected'};
    releaseDeferred=undefined;
    const pendingPolicy=post(tokA,{action:'poll',leaseId:leaseA.leaseId});
    const resumeGuard=await vi.waitFor(()=>{
      if(!releaseDeferred)throw Error('Guard has not started');
      return releaseDeferred;
    });
    expect((await cli('bypass','thread-one')).exitCode).toBe(0);
    resumeGuard();
    const policyDenied=await pendingPolicy;
    expect(policyDenied.status).toBe(403);
    expect(await policyDenied.json()).toEqual({error:'native-thread-bypassed'});
    // Release still succeeds without Guard check.
    expect((await post(tokA,{action:'release',leaseId:leaseA.leaseId,stopped:true})).status).toBe(200);
    expect((await post(tokB,{action:'release',leaseId:leaseB.leaseId,stopped:true})).status).toBe(200);
  } finally {await host.harness.lifecycle.dispose();}
});

const upgradeOwner = '11111111-1111-4111-8111-111111111111';
const olderGuard = () => Object.assign(Error('unknown method'),{status:404,code:'unknown_method'});

async function upgradeFixture(now = Date.now, checkHost = async()=>{}, guardBlocked = false) {
  const host = createFakePluginHost({pluginId:'account-pool',sdk:{
    hosts:{...nativeTestHosts('host-one'),get:async()=>{
      await checkHost();
      return makeHostResponse({id:'host-one'});
    }},
    ...(guardBlocked?{plugins:{callRpc:async request=>{
      if(request.pluginId==='vpn-guard'&&(request.method==='networkDecisionV4'||request.method==='networkDecisionV4Poll'))throw olderGuard();
      if(request.pluginId!=='vpn-guard'||request.method!=='networkDecisionV3')throw Error('Unexpected RPC');
      const {hostId,checkId}=request.input as {hostId:string;checkId:string};
      return {schema:'bb-vpn-guard/network-decision/3',hostId,checkId,allowed:false,temporary:false,reason:'manual_block'};
    }}}:{}),
  }});
  const plugin = createAccountPoolPlugin({now,fetch:vi.fn(async()=>new Response('{}'))});
  await plugin(host.bb);
  const cli = (...args:string[]) => host.harness.behavior.runCli(args);
  const executor = {id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:true};
  const configure = (changes = {}) => cli('native','configure',JSON.stringify({...executor,...changes}));
  expect((await configure()).exitCode).toBe(0);
  expect((await cli('native','mode','managed')).exitCode).toBe(0);
  const tokenFor = async (threadId:string) => (await host.harness.behavior.resolveProviderEnv(
    'acp-agy',{hostId:'host-one',projectId:'project-one',threadId},
  )).find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value;
  const token = await tokenFor('thread-one');
  const foreign = await tokenFor('thread-two');
  const post = (input:object, caller=token) => host.harness.behavior.fetchHttp('POST','/native/agy',{
    headers:{authorization:`Bearer ${caller}`},body:JSON.stringify(input),
  });
  const maintenance = (action:string) => cli('maintenance',action,...(action==='status'?[]:['--owner',upgradeOwner]),'--json');
  const acquire = () => ({action:'acquire',executorId:executor.id,sessionId:randomUUID()});
  return {host, plugin, cli, post, maintenance, acquire, foreign};
}

it('lets Guard use its V3 decision before enrollment without renewing an unverified active lease',async()=>{
  let now=1_800_000_000_000;
  let monotonicNow=0;
  let enrollmentMs=0;
  let guardMs=0;
  let decision={allowed:true,temporary:false,reason:'connected'};
  const f=await upgradeFixture(()=>now,async()=>{monotonicNow+=enrollmentMs;});
  const clock=vi.spyOn(performance,'now').mockImplementation(()=>monotonicNow);
  const guard=vi.fn(async(request:{method:string;input:unknown})=>{
    if((request.method==='networkDecisionV4'||request.method==='networkDecisionV4Poll'))throw olderGuard();
    expect(request.method).toBe('networkDecisionV3');
    const {hostId,checkId}=request.input as {hostId:string;checkId:string};
    monotonicNow+=guardMs;
    return {schema:'bb-vpn-guard/network-decision/3',hostId,checkId,...decision};
  });
  f.host.harness.sdk.stub('plugins.callRpc',guard);
  try {
    expect((await f.cli('config','set','vpnGuardEnabled','true')).exitCode).toBe(0);
    const acquired=await f.post(f.acquire());
    expect(acquired.status).toBe(200);
    const {leaseId,ttlMs}=await acquired.json();
    const poll=()=>f.post({action:'poll',leaseId});
    const expectLease=async(state:string,deadline:number)=>{
      const status=await f.cli('native','status','--json');
      expect(JSON.parse(status.stdout).leases).toMatchObject([{id:leaseId,state,deadline}]);
    };

    enrollmentMs=1200;
    guardMs=2499;
    now+=5000;
    const renewed=await poll();
    expect(renewed.status).toBe(200);
    const deadline=now+ttlMs;
    await expectLease('active',deadline);

    now+=5000;
    guardMs=0;
    decision={allowed:false,temporary:false,reason:'manual_block'};
    const blocked=await poll();
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({error:'native-guard-blocked'});
    await expectLease('active',deadline);

    guardMs=2500;
    decision={allowed:false,temporary:true,reason:'timeout'};
    const timedOut=await poll();
    expect(timedOut.status).toBe(503);
    expect(await timedOut.json()).toEqual({error:'native-guard-unavailable'});
    expect(timedOut.headers.get('x-bb-native-guard-failure')).toBe('timeout');
    await expectLease('active',deadline);

    guardMs=6900;
    decision={allowed:true,temporary:false,reason:'connected'};
    const stale=await poll();
    expect(stale.status).toBe(503);
    expect(stale.headers.get('x-bb-native-guard-failure')).toBe('timeout');
    await expectLease('active',deadline);

    now=deadline;
    guardMs=0;
    const expired=await poll();
    expect(expired.status).toBe(409);
    expect(await expired.json()).toEqual({error:'native-stop-unconfirmed'});
    await expectLease('uncertain',deadline);
  } finally {clock.mockRestore();await f.host.harness.lifecycle.dispose();}
});

it('requires Pooler enrollment even when the native Guard policy allows outside scope',async()=>{
  const f=await upgradeFixture();
  const guard=vi.fn(async(request:{method:string;input:unknown})=>{
    if((request.method==='networkDecisionV4'||request.method==='networkDecisionV4Poll'))throw olderGuard();
    const {hostId,checkId}=request.input as {hostId:string;checkId:string};
    return {schema:'bb-vpn-guard/network-decision/3',hostId,checkId,allowed:true,temporary:false,reason:'outside_scope'};
  });
  f.host.harness.sdk.stub('plugins.callRpc',guard);
  try {
    expect((await f.cli('config','set','vpnGuardEnabled','true')).exitCode).toBe(0);
    const admitted=await f.post(f.acquire());
    expect(admitted.status).toBe(200);
    const {leaseId}=await admitted.json();
    guard.mockClear();
    f.host.harness.sdk.stub('hosts.get',async()=>null);
    const refused=await f.post({action:'poll',leaseId});
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({error:'native-guard-unavailable'});
    expect(refused.headers.get('x-bb-native-guard-failure')).toBe('rpc_failed');
    expect(guard.mock.calls.map(([request])=>request.method)).toEqual(['networkDecisionV4Poll','networkDecisionV3']);
  } finally {await f.host.harness.lifecycle.dispose();}
});

it.each(['acquire','poll'])('uses Guard enabled during enrollment before native %s',async action=>{
  let waitForEnrollment:Promise<void>|undefined;
  let entered!:()=>void;
  let resume!:()=>void;
  const enrollmentStarted=new Promise<void>(resolve=>{entered=resolve;});
  const enrollment=new Promise<void>(resolve=>{resume=resolve;});
  const f=await upgradeFixture(Date.now,async()=>{
    if(!waitForEnrollment)return;
    const pending=waitForEnrollment;
    waitForEnrollment=undefined;
    entered();
    await pending;
  },true);
  try {
    expect((await f.cli('config','set','vpnGuardEnabled','false')).exitCode).toBe(0);
    const input=action==='acquire'?f.acquire():{action,leaseId:(await (await f.post(f.acquire())).json()).leaseId};
    waitForEnrollment=enrollment;
    const response=f.post(input);
    await enrollmentStarted;
    expect((await f.cli('config','set','vpnGuardEnabled','true')).exitCode).toBe(0);
    resume();
    const denied=await response;
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({error:'native-guard-blocked'});
  } finally {resume();await f.host.harness.lifecycle.dispose();}
});

it('drains only owned active native polls and seals once only queued leases remain', async()=>{
  const f = await upgradeFixture();
  try {
    const original = f.acquire();
    const active = await (await f.post(original)).json();
    const queued = await (await f.post(f.acquire())).json();
    expect(active.state).toBe('active');
    expect(queued.state).toBe('queued');
    expect((await f.maintenance('acquire-upgrade')).exitCode).toBe(0);
    const poll = {action:'poll',leaseId:active.leaseId};
    expect((await f.post(poll)).status).toBe(200);
    expect((await f.post(poll,f.foreign)).status).toBe(403);
    expect(JSON.parse((await f.maintenance('status')).stdout)).toMatchObject({transportInFlight:1,nativeDrain:true});
    expect(await f.host.harness.behavior.callRpc('maintenance.status',null)).toMatchObject({transportInFlight:1,nativeDrain:true});
    expect((await f.maintenance('seal-upgrade')).exitCode).toBe(1);
    for (const input of [original,f.acquire(),{action:'unlock-start',leaseId:active.leaseId}]) {
      expect(await (await f.post(input)).json()).toEqual({error:'POOL_MAINTENANCE'});
    }
    expect((await f.post({action:'unlock-cancel',leaseId:active.leaseId})).status).toBe(200);
    expect((await f.post({action:'release',leaseId:active.leaseId,completed:true})).status).toBe(200);
    const queuedPoll = {action:'poll',leaseId:queued.leaseId};
    expect(await (await f.post(queuedPoll)).json()).toEqual({error:'POOL_MAINTENANCE'});
    const sealed = await f.maintenance('seal-upgrade');
    expect(sealed.exitCode).toBe(0);
    expect(JSON.parse(sealed.stdout)).toMatchObject({transportInFlight:0,lease:{upgrade:'sealed'}});
    expect(await (await f.post(queuedPoll)).json()).toEqual({error:'POOL_MAINTENANCE'});
  } finally {await f.host.harness.lifecycle.dispose();}
});

it('draining rechecks thread policy and treats expired active leases as blockers',async()=>{
  let now = 1_800_000_000_000;
  const f = await upgradeFixture(()=>now);
  try {
    const {leaseId} = await (await f.post(f.acquire())).json();
    expect((await f.maintenance('acquire-upgrade')).exitCode).toBe(0);
    expect((await f.cli('bypass','thread-one')).exitCode).toBe(0);
    const poll = {action:'poll',leaseId};
    expect(await (await f.post(poll)).json()).toEqual({error:'native-thread-bypassed'});
    now += 125_000;
    expect((await f.post(poll)).status).toBe(503);
    expect(JSON.parse((await f.maintenance('status')).stdout).transportInFlight).toBe(1);
    expect((await f.maintenance('seal-upgrade')).exitCode).toBe(1);
    expect((await f.post({action:'release',leaseId,completed:true})).status).toBe(409);
    expect((await f.post({action:'release',leaseId,stopped:true})).status).toBe(200);
    expect((await f.maintenance('seal-upgrade')).exitCode).toBe(0);
  } finally {await f.host.harness.lifecycle.dispose();}
});

it.each(['activate','release','failed-release'])('orders seal after an in-flight native %s write',async operation=>{
  const f = await upgradeFixture();
  const release = operation!=='activate';
  const {leaseId} = release ? await (await f.post(f.acquire())).json() : {};
  const kv = f.host.bb.storage.kv;
  const set = kv.set.bind(kv);
  let openWrite!:()=>void;
  let entered!:()=>void;
  const blocked = new Promise<void>(resolve=>{entered=resolve;});
  const resume = new Promise<void>(resolve=>{openWrite=resolve;});
  const spy = vi.spyOn(kv,'set').mockImplementation(async(key,value)=>{
    if(key==='native-agy-sessions-v1'){
      entered();
      await resume;
      if(operation==='failed-release')throw Error('fixture write failure');
    }
    return set(key,value);
  });
  try {
    const pending = f.post(release ? {action:'release',leaseId,stopped:true} : f.acquire());
    await blocked;
    expect((await f.maintenance('acquire-upgrade')).exitCode).toBe(0);
    expect(JSON.parse((await f.maintenance('status')).stdout).transportInFlight).toBe(1);
    let finished = false;
    const sealing = f.maintenance('seal-upgrade').then(result=>{finished=true;return result;});
    await new Promise<void>(resolve=>setImmediate(resolve));
    expect(finished).toBe(false);
    openWrite();
    expect((await pending).status).toBe(operation==='failed-release'?503:200);
    expect((await sealing).exitCode).toBe(operation==='release'?0:1);
  } finally {
    openWrite();
    spy.mockRestore();
    await f.host.harness.lifecycle.dispose();
  }
});

it('rechecks admission after host verification for acquire, queued poll and unlock-start',async()=>{
  let checks=0;
  let resume!:()=>void;
  const gate=new Promise<void>(resolve=>{resume=resolve;});
  let hold=false;
  const f=await upgradeFixture(Date.now,async()=>{
    if(hold){checks++;await gate;}
  });
  try {
    const active=await (await f.post(f.acquire())).json();
    const queued=await (await f.post(f.acquire())).json();
    hold=true;
    const incoming=[
      f.post(f.acquire()),
      f.post({action:'poll',leaseId:queued.leaseId}),
      f.post({action:'unlock-start',leaseId:active.leaseId}),
    ];
    // The three concurrent enrollment checks share one in-flight host list.
    await vi.waitFor(()=>expect(checks).toBe(1));
    await new Promise(resolve=>setTimeout(resolve,20));
    expect(checks).toBe(1);
    expect((await f.maintenance('acquire-upgrade')).exitCode).toBe(0);
    expect((await f.post({action:'release',leaseId:active.leaseId,completed:true})).status).toBe(200);
    resume();
    for(const response of await Promise.all(incoming)) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({error:'POOL_MAINTENANCE'});
    }
    expect((await f.maintenance('seal-upgrade')).exitCode).toBe(0);
  } finally {resume();await f.host.harness.lifecycle.dispose();}
});

it('asks the launcher to repeat a heartbeat that the stop of the plugin cut off',async()=>{
  let fail=()=>{},hold=false;
  const f=await upgradeFixture(Date.now,async()=>{if(hold)await new Promise((_,reject)=>{fail=()=>reject(Error('gone'));});});
  const {leaseId}=await (await f.post(f.acquire())).json();
  // The first step of the stop is still running when the check fails.
  let finish!:()=>void;
  const listed=vi.fn(()=>new Promise<never>((_,reject)=>{finish=()=>reject(Error('stopped'));}));
  f.host.harness.sdk.stub('plugins.list',listed);
  hold=true;
  const poll=f.post({action:'poll',leaseId});
  const disposed=f.host.harness.lifecycle.dispose();
  await vi.waitFor(()=>expect(listed).toHaveBeenCalled());
  fail();
  const response=await poll;
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({error:'POOL_SHUTTING_DOWN'});
  finish();
  await disposed;
});

it('reload keeps an active lease for its owner and refuses to seal a persisted drain',async()=>{
  const f=await upgradeFixture();
  let host=f.host;
  try {
    const {leaseId}=await (await f.post(f.acquire())).json();
    expect((await f.maintenance('acquire-upgrade')).exitCode).toBe(0);
    host=await host.harness.lifecycle.reload(f.plugin);
    const cli=(...args:string[])=>host.harness.behavior.runCli(args);
    expect(JSON.parse((await cli('native','status','--json')).stdout).leases).toMatchObject([{id:leaseId,state:'uncertain'}]);
    expect(JSON.parse((await cli('maintenance','status','--json')).stdout)).toMatchObject({transportInFlight:1,lease:{upgrade:'draining'}});
    expect((await cli('maintenance','seal-upgrade','--owner',upgradeOwner,'--json')).exitCode).toBe(1);
    const env=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'project-one',threadId:'thread-one'});
    const token=env.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value;
    const poll=await host.harness.behavior.fetchHttp('POST','/native/agy',{
      headers:{authorization:`Bearer ${token}`},body:JSON.stringify({action:'poll',leaseId}),
    });
    // A drain admits the heartbeat of a running session, before the reload and after it.
    expect(poll.status).toBe(200);
    expect(await poll.json()).toMatchObject({leaseId,state:'active'});
    expect((await cli('native','attest-stopped',leaseId,'--confirmed')).exitCode).toBe(1);
    expect((await cli('maintenance','seal-upgrade','--owner',upgradeOwner,'--json')).exitCode).toBe(1);
    expect((await host.harness.behavior.fetchHttp('POST','/native/agy',{
      headers:{authorization:`Bearer ${token}`},body:JSON.stringify({action:'release',leaseId,completed:true}),
    })).status).toBe(200);
    expect((await cli('maintenance','seal-upgrade','--owner',upgradeOwner,'--json')).exitCode).toBe(0);
  } finally {await host.harness.lifecycle.dispose();}
});

it('reconciles an authenticated route lease through the assigned host on the native timer',async()=>{
  vi.useFakeTimers({toFake:['setInterval','clearInterval']});
  let now=1000;
  const bootId='1858e38e-2aa0-4f82-a565-1e154b3adcf9';
  const groupId=23456;
  const host=createFakePluginHost({
    pluginId:'account-pool',
    sdk:{hosts:nativeTestHosts('executor-host')},
    experimental_callHostRpc:async()=>({stopped:true}),
  });
  try{
    await createAccountPoolPlugin({now:()=>now,fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    const cli=(...args:string[])=>host.harness.behavior.runCli(args);
    expect((await cli('native','configure',JSON.stringify({
      id:'native-one',accountId:'subscription-one',hostId:'executor-host',
      callerIds:['executor-host'],projectIds:['project-one'],enabled:true,
    }))).exitCode).toBe(0);
    expect((await cli('native','mode','managed')).exitCode).toBe(0);
    const env=await host.harness.behavior.resolveProviderEnv('acp-agy',{
      hostId:'executor-host',projectId:'project-one',threadId:'thread-one',
    });
    const token=env.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value;
    const requestId=randomUUID();
    const post=(sessionId:string,callerToken=token)=>host.harness.behavior.fetchHttp('POST','/native/agy',{
      headers:{authorization:`Bearer ${callerToken}`,'x-request-id':requestId,'x-bb-native-task-process':`${bootId}/${groupId}`},
      body:JSON.stringify({action:'acquire',executorId:'native-one',sessionId}),
    });
    const unauthorized=await post(randomUUID(),'fixture-unauthorized');
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get('x-request-id')).toBe(requestId);
    const reject=host.harness.inspection.logEntries.find(e=>JSON.stringify(e).includes('native admission rejected'));
    expect(JSON.stringify(reject)).toContain(requestId);
    expect(JSON.stringify(reject)).not.toMatch(/fixture-unauthorized|23456|sessionId/);
    const first=await (await post(randomUUID())).json();
    expect(first.state).toBe('active');
    now+=15_000;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(host.harness.inspection.experimental_hostRpcCalls).toEqual([]);
    now+=15_001;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(host.harness.inspection.experimental_hostRpcCalls).toEqual([
      {method:'catalogProcessStatus',hostId:'executor-host',input:{bootId,groupId}},
    ]);
    expect((await (await post(randomUUID())).json()).state).toBe('active');
  }finally{
    await host.harness.lifecycle.dispose();
    vi.useRealTimers();
  }
});

it('asks the machine of a session that the restart has cut off as soon as the plugin runs',async()=>{
  const now=Date.now(),binding={bootId:'1858e38e-2aa0-4f82-a565-1e154b3adcf9',groupId:23456},machine=vi.fn(async(method:string)=>{
    if(method!=='catalogProcessStatus')throw Error('Unexpected call');
    return {stopped:true};
  });
  const executor={...EXECUTOR,accountId:'subscription-one'};
  const pool=await startNativeOwnerPool([],{machine,state:{managed:true,executors:[executor],preferredExecutors:{},accountRouting:{},events:[],
    leases:[{id:randomUUID(),sessionId:randomUUID(),executor,caller:{hostId:'host-one',projectId:'project-one',threadId:'thread-one'},kind:'task',state:'active',
      createdAt:now-60_000,deadline:now+30_000,taskProcess:binding}]}});
  try{
    await vi.waitFor(async()=>expect(await pool.client('native.accounts',null)).toMatchObject({accounts:[{active:0,uncertain:0}]}),1_500);
    expect(machine.mock.calls).toEqual([['catalogProcessStatus',binding,{hostId:'host-one',timeoutMs:5000}]]);
  }finally{await pool.dispose();}
});

it('serves bounded queue diagnostics and generated correlations on the ordinary admission route',async()=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'native-pool-'));
  let now=1000;
  const host=createFakePluginHost({pluginId:'account-pool',dataDir,sdk:{hosts:nativeTestHosts('host-one')}});
  try{
    await createAccountPoolPlugin({now:()=>now,fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    const executor={id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:true};
    expect((await host.harness.behavior.runCli(['native','configure',JSON.stringify(executor)])).exitCode).toBe(0);
    expect((await host.harness.behavior.runCli(['native','mode','managed'])).exitCode).toBe(0);
    const scoped=await Promise.all(['thread-one','thread-two'].map(threadId=>
      host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'project-one',threadId})));
    const tokens=scoped.map(env=>env.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value as string);
    const post=(token:string,sessionId:string)=>host.harness.behavior.fetchHttp('POST','/native/agy',{
      headers:{authorization:`Bearer ${token}`},
      body:JSON.stringify({action:'acquire',executorId:'native-one',sessionId}),
    });
    // No client correlation: the server generates and returns a canonical UUID.
    const active=await post(tokens[0]!,randomUUID());
    expect(active.status).toBe(200);
    expect(active.headers.get('x-request-id')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(await active.json()).not.toHaveProperty('wait');
    // A queued waiter gets the bounded reason and counts, nothing about other sessions.
    const queued=await post(tokens[1]!,randomUUID());
    expect(queued.status).toBe(200);
    const waiting=await queued.json();
    expect(waiting).toMatchObject({state:'queued',wait:{reason:'account-capacity',active:1,capacity:1,uncertain:0,diagnostic:0}});
    expect(JSON.stringify(waiting.wait)).not.toMatch(/thread-one|leaseId|sessionId|host/);
    // The ordinary read-only CLI lease view surfaces bounded lease phases and ages.
    const context={threadId:'thread-one',projectId:'project-one'};
    host.harness.sdk.stub('threads.get',async()=>({id:context.threadId,projectId:context.projectId}) as never);
    const status=await host.harness.behavior.runCli(['native','leases','--json'],context);
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({scope:'project',projectId:context.projectId,
      accounts:[{accountId:'subscription-one',active:1,queued:1,uncertain:0,leases:[
        {phase:'active',kind:'task',hostId:'host-one'},
        {phase:'queued',kind:'task',hostId:'host-one'},
      ]}],
    });
  }finally{await host.harness.lifecycle.dispose();}
});

it('collects quota on its background service, publishes read-only windows and coalesces alerts into one BB push',async()=>{
  const now=1_800_000_000_000;
  const target={accountId:'quota-account',executorId:'quota-executor',hostId:'fixture-host'};
  const rows=[
    {group:'fixture models',window:'fiveHour',remainingPercent:9,resetAt:now+60_000},
    {group:'fixture models',window:'weekly',remainingPercent:64,resetAt:now+86_400_000},
  ];
  const notify=vi.fn(async()=>({ok:true,channels:['mobile']}));
  const host=createFakePluginHost({
    pluginId:'account-pool',
    sdk:{hosts:nativeTestHosts(target.hostId),plugins:{callRpc:notify}},
    experimental_callHostRpc:async({method,input,hostId})=>{
      expect(method).toBe('nativeQuota');
      expect(input).toEqual({...target,reading:expect.stringMatching(/^[0-9a-f-]{36}$/)});
      expect(hostId).toBe(target.hostId);
      return {...target,schema:'oxi/native-account-quota/1',observedAt:now,rows};
    },
  });
  const {behavior,inspection,lifecycle}=host.harness;
  let service:ReturnType<typeof behavior.runService>|undefined;
  try {
    await createAccountPoolPlugin({now:()=>now,fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    const executor={id:target.executorId,accountId:target.accountId,hostId:target.hostId,callerIds:[target.hostId],
      catalogCallerIds:['catalog-client'],projectIds:['fixture-project'],enabled:true};
    const disabled={...executor,id:'disabled-executor',accountId:'disabled-account',enabled:false};
    for (const entry of [executor,disabled])
      expect((await behavior.runCli(['native','configure',JSON.stringify(entry)])).exitCode).toBe(0);
    expect((await behavior.runCli(['native','mode','managed'])).exitCode).toBe(0);
    expect((await behavior.runCli(['config','set','nativeQuotaRefreshSeconds','179'])).exitCode).toBe(1);
    expect((await behavior.runCli(['config','set','nativeQuotaRefreshSeconds','240'])).exitCode).toBe(0);
    expect(inspection.experimental_hostRpcCalls).toHaveLength(0);
    service=behavior.runService('native-quota');
    await vi.waitFor(()=>expect(notify).toHaveBeenCalledOnce());
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      pluginId:'push-notifications',method:'notifications.send',
      input:{title:'Antigravity quota threshold',body:expect.stringMatching(/90% used/)},
    }));
    expect(inspection.experimental_hostRpcCalls).toHaveLength(1);
    const status=await behavior.runCli(['status','--read-only','--all-projects','--json']);
    expect(status.exitCode).toBe(0);
    const native=JSON.parse(status.stdout).native;
    expect(native.accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({accountId:target.accountId,windows:[
        expect.objectContaining({remainingPercent:9,stale:false}),
        expect.objectContaining({remainingPercent:64,stale:false}),
      ]}),
    ]));
    // Outside settings an account without an enabled executor or lease is not shown.
    expect(native.accounts.map((account:{accountId:string})=>account.accountId)).not.toContain(disabled.accountId);
    expect(native.quotaAlerts.map((event:{threshold:number})=>event.threshold)).toEqual([70,85,90]);
    expect(JSON.stringify(native.quotaAlerts)).not.toContain('fixture models');
  } finally {
    service?.controller.abort();
    await service?.done;
    await lifecycle.dispose();
  }
});

it('lists an account without quota data in a native.accounts result that BB accepts as JSON',async()=>{
  const host=createFakePluginHost({
    pluginId:'account-pool',
    sdk:{hosts:nativeTestHosts('host-one')},
    experimental_callHostRpc:async()=>{throw Error('quota unavailable');},
  });
  const {behavior,lifecycle}=host.harness;
  const undefinedPaths=(value:unknown,at='$result'):string[]=>value===undefined?[at]:
    value!==null&&typeof value==='object'?Object.entries(value).flatMap(([key,child])=>undefinedPaths(child,at+'.'+key)):[];
  try{
    await createAccountPoolPlugin({fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    // Only an executor with a catalog caller is a quota target.
    const executor={id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],
      catalogCallerIds:['catalog-client'],projectIds:['project-one'],enabled:true};
    expect((await behavior.runCli(['native','configure',JSON.stringify(executor)])).exitCode).toBe(0);
    expect((await behavior.runCli(['native','mode','managed'])).exitCode).toBe(0);
    // Like BB, the SDK test host rejects the whole result when any value is undefined.
    const result=await behavior.callRpc('native.accounts',null) as {accounts:object[]};
    // Checked here as well, in case a later test host lets undefined through.
    expect(undefinedPaths(result)).toEqual([]);
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({accountId:'subscription-one',quotaStatus:{observedAt:null,stale:true}});
    expect(result.accounts[0]).not.toHaveProperty('quota');
  }finally{await lifecycle.dispose();}
});

it('retains quota reports for a valid inventory larger than a plugin KV value',async()=>{
  const now=1_800_000_000_000;
  const hostId='fixture-host';
  const rows=Array.from({length:128},(_,index)=>({
    group:'Group '+index+' '+ 'x'.repeat(240),
    window:index%2===0?'fiveHour':'weekly',
    remainingPercent:100,resetAt:now+60_000,
  }));
  const executors=Array.from({length:8},(_,index)=>({
    id:'executor-'+index,accountId:'quota-'+index,hostId,callerIds:[hostId],
    catalogCallerIds:['catalog-client'],projectIds:['fixture-project'],enabled:true,
  }));
  const host=createFakePluginHost({
    pluginId:'account-pool',
    sdk:{hosts:nativeTestHosts(hostId)},
    experimental_callHostRpc:async({input})=>({
      ...nativeQuotaTargetSchema.strip().parse(input),schema:'oxi/native-account-quota/1',observedAt:now,rows,
    }),
  });
  const {behavior,lifecycle}=host.harness;
  let service:ReturnType<typeof behavior.runService>|undefined;
  let reloaded:ReturnType<typeof createFakePluginHost>|undefined;
  const plugin=createAccountPoolPlugin({now:()=>now,fetch:vi.fn(async()=>new Response('{}'))});
  const windowCount=async(driver:typeof behavior)=>{
    const result=await driver.runCli(['status','--read-only','--all-projects','--json']);
    expect(result.exitCode).toBe(0);
    const telemetry=JSON.parse(result.stdout).native.accounts as {windows:unknown[]}[];
    return telemetry.reduce((total,account)=>total+account.windows.length,0);
  };
  try {
    await plugin(host.bb);
    for(const entry of executors)
      expect((await behavior.runCli(['native','configure',JSON.stringify(entry)])).exitCode).toBe(0);
    expect((await behavior.runCli(['native','mode','managed'])).exitCode).toBe(0);
    service=behavior.runService('native-quota');
    await vi.waitFor(async()=>{
      expect(await windowCount(behavior)).toBe(8*128);
    },{timeout:2500});
    service.controller.abort();
    await service.done;
    reloaded=await lifecycle.reload(plugin);
    expect(await windowCount(reloaded.harness.behavior)).toBe(8*128);
    expect(reloaded.harness.inspection.experimental_hostRpcCalls).toHaveLength(0);
  } finally {
    service?.controller.abort();
    await service?.done;
    await reloaded?.harness.lifecycle.dispose();
    await lifecycle.dispose();
  }
});

it('sets, shows and removes the spending cap of a managed account with the ordinary command',async()=>{
  const host=createFakePluginHost({pluginId:'account-pool',sdk:{hosts:nativeTestHosts('host-one')}});
  try{
    await createAccountPoolPlugin({fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    const run=(...args:string[])=>host.harness.behavior.runCli(args);
    const cap=async()=>nativeAccountsSchema.parse(await host.harness.behavior.callRpc('native.accounts',null)).accounts[0]!.cap;
    const executor={id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:true};
    expect((await run('native','configure',JSON.stringify(executor))).exitCode).toBe(0);
    expect(await cap()).toBeNull();
    const set=await run('account','cap','subscription-one','0.4','0.8');
    expect(set).toMatchObject({exitCode:0});
    expect(set.stdout).toContain('subscription-one');
    expect(await cap()).toEqual({early:.4,late:.8});
    for(const wrong of [['0.8','0.4'],['0.4','1.5'],['text','0.8']]){
      expect((await run('account','cap','subscription-one',...wrong)).exitCode).not.toBe(0);
      expect(await cap()).toEqual({early:.4,late:.8});
    }
    expect((await run('account','cap','subscription-two','0.4','0.8')).exitCode).not.toBe(0);
    expect((await run('account','cap','subscription-one','off')).exitCode).toBe(0);
    expect(await cap()).toBeNull();
  }finally{await host.harness.lifecycle.dispose();}
});

it('asks a session to stop for a waiting one only when BB shows its own turn as finished',async()=>{
  const settled=(threadId:string)=>({id:threadId,projectId:'project-one',providerId:'acp-agy',status:'idle',queuedMessageCount:0,updatedAt:1,environment:{hostId:'host-one'}});
  let shown:(threadId:string)=>object=threadId=>({...settled(threadId),status:'active'});
  const get=vi.fn(async({threadId}:{threadId:string})=>shown(threadId));
  const dataDir=await mkdtemp(path.join(tmpdir(),'native-pool-'));
  let rows:object[]=[];
  const host=createFakePluginHost({pluginId:'account-pool',dataDir,sdk:{hosts:nativeTestHosts('host-one'),threads:{get:get as never,queue:{list:(async()=>rows) as never}}}});
  vi.useFakeTimers({toFake:['Date']});
  try{
    await createAccountPoolPlugin({fetch:vi.fn(async()=>new Response('{}'))})(host.bb);
    const executor={id:'native-one',accountId:'subscription-one',hostId:'host-one',callerIds:['host-one'],projectIds:['project-one'],enabled:true};
    await host.harness.behavior.runCli(['native','configure',JSON.stringify(executor)]);
    await host.harness.behavior.runCli(['native','mode','managed']);
    const session=async(threadId:string)=>{
      const env=await host.harness.behavior.resolveProviderEnv('acp-agy',{hostId:'host-one',projectId:'project-one',threadId});
      const authorization=`Bearer ${env.find(e=>e.name==='OXI_AGY_NATIVE_TOKEN')!.value}`;
      const send=async(body:object)=>(await host.harness.behavior.fetchHttp('POST','/native/agy',
        {headers:{authorization,'x-bb-native-stop-if-idle':'1'},body:JSON.stringify(body)})).json();
      const {leaseId,state}=await send({action:'acquire',executorId:'native-one',sessionId:randomUUID()});
      return {state,poll:()=>send({action:'poll',leaseId})};
    };
    const idle=await session('thread-one');
    expect(idle.state).toBe('active');
    await idle.poll();
    const waiting=await session('thread-two');
    expect(waiting.state).toBe('queued');
    /** One search, then the poll of the session that holds the slot. */
    const asked=async()=>{
      vi.setSystemTime(Date.now()+6_000);
      get.mockClear();
      await waiting.poll();
      await vi.waitFor(()=>expect(get).toHaveBeenCalled());
      await new Promise(resolve=>setTimeout(resolve,20));
      return (await idle.poll()).stopIfIdle===true;
    };
    const refused=[{status:'active'},{status:'error'},{queuedMessageCount:1},{queuedMessageCount:undefined},{providerId:'acp-other'},
      {projectId:'project-two'},{environment:{hostId:'host-two'}},{environment:null}];
    for(const change of refused){
      shown=threadId=>({...settled(threadId),...change});
      expect(await asked(),JSON.stringify(change)).toBe(false);
    }
    shown=()=>{throw Error('not available');};
    expect(await asked()).toBe(false);
    // A reminder for later does not keep the chat from making room, a message that is due does.
    shown=threadId=>({...settled(threadId),queuedMessageCount:1});
    rows=[{sendAt:Date.now()+20*60_000,failureReason:null,waitingOn:{kind:'plugin'}}];
    expect(await asked()).toBe(false);
    rows=[{sendAt:Date.now()+20*60_000,failureReason:null,waitingOn:{kind:'time'}}];
    expect(await asked()).toBe(true);
  }finally{vi.useRealTimers();await host.harness.lifecycle.dispose();await rm(dataDir,{recursive:true,force:true});}
});
