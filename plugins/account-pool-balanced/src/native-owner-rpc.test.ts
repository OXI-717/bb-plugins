import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {BbPluginApi,PluginRpcHandlers} from '@get-bb/plugin-sdk';
import {ManagementAccess,PoolManagementLocked} from './management-access.js';
import {clientOnlyRpcMethods,registerManagementRpc} from './management-boundary.js';
import {accountPoolRpcContract} from './rpc.js';
import {NATIVE_LEASE_MS,NATIVE_OWNER_QUIET_MS} from './native-sessions.js';
import {NATIVE_RELEASE_ACKNOWLEDGEMENT,type NativeExecutorCallers,type NativeLeaseDetail} from './native-management-wire.js';
import {CLIENT,EXECUTOR,startNativeOwnerPool,type NativeOwnerPool} from './native-owner-test-fixture.js';

const cleanups:Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup();});
const OWNER_METHODS=['native.leaseDetail','native.releaseUncertain','native.executorCallers','native.updateCallers','remoteCodex.set',
  'remoteSubscription.set','remoteSubscription.refresh','remoteSubscription.clear'];

describe('who may call the owner actions',()=>{
  async function boundary(){
    const directory=await fs.mkdtemp(path.join(tmpdir(),'pool-owner-boundary-'));
    cleanups.push(()=>fs.rm(directory,{recursive:true,force:true}));
    const access=new ManagementAccess(directory);
    await access.initialize();
    const key=(await fs.readFile(path.join(directory,'operator.env'),'utf8')).trim().split('=')[1]!;
    const handlers=Object.fromEntries(Object.keys(accountPoolRpcContract).map(method=>[method,vi.fn(async()=>null)])) as unknown as PluginRpcHandlers<typeof accountPoolRpcContract>;
    const registered:Record<string,(input:unknown,context?:unknown)=>unknown>={};
    registerManagementRpc({rpc:{register:(_contract:unknown,value:typeof registered)=>{Object.assign(registered,value);}}} as unknown as Pick<BbPluginApi,'rpc'>,access,handlers);
    return {access,key,handlers,registered};
  }

  it('names exactly the client-only owner actions',()=>{
    expect([...clientOnlyRpcMethods].sort()).toEqual([...OWNER_METHODS].sort());
    for(const method of OWNER_METHODS)expect(Object.hasOwn(accountPoolRpcContract,method)).toBe(true);
  });

  // Gate table: only the host's own statement "a BB client is calling" opens the door.
  const refused:Array<[string,unknown]>=[
    ['no context at all',undefined],
    ['an empty context',{}],
    ['a context without a caller',{experimental_caller:undefined}],
    ['a null caller',{experimental_caller:null}],
    ['a caller without a kind',{experimental_caller:{}}],
    ['an unknown plugin',{experimental_caller:{kind:'plugin',pluginId:'untrusted'}}],
    ['a plugin with read access to the pool',{experimental_caller:{kind:'plugin',pluginId:'model-connections'}}],
    ['the Guard plugin',{experimental_caller:{kind:'plugin',pluginId:'vpn-guard'}}],
    ['the unlock plugin',{experimental_caller:{kind:'plugin',pluginId:'oxi-op'}}],
    ['the pool plugin itself',{experimental_caller:{kind:'plugin',pluginId:'account-pool'}}],
    ['a plugin without an identifier',{experimental_caller:{kind:'plugin'}}],
    ['a client with a plugin identity',{experimental_caller:{kind:'client',pluginId:'model-connections'}}],
    ['a kind in another case',{experimental_caller:{kind:'Client'}}],
    ['a kind with a trailing space',{experimental_caller:{kind:'client '}}],
    ['another kind',{experimental_caller:{kind:'user'}}],
    ['a kind that is not text',{experimental_caller:{kind:['client']}}],
    ['a caller claimed in the input position',{caller:{kind:'client'}}],
  ];
  it.each(refused)('refuses %s',async(_name,context)=>{
    const {registered,handlers}=await boundary();
    for(const method of OWNER_METHODS){
      expect(()=>registered[method]!({experimental_caller:{kind:'client'}},context)).toThrow(PoolManagementLocked);
      expect(handlers[method as keyof typeof handlers]).not.toHaveBeenCalled();
    }
  });

  it('admits a BB client and passes its input unchanged',async()=>{
    const {registered,handlers}=await boundary();
    for(const method of OWNER_METHODS){
      const input={leaseId:randomUUID()};
      await registered[method]!(input,CLIENT);
      expect(handlers[method as keyof typeof handlers]).toHaveBeenCalledExactlyOnceWith(input);
    }
  });

  it('refuses the grant path for these actions, with a read and with a manage grant',async()=>{
    const {registered,handlers,access,key}=await boundary();
    for(const scope of ['read','manage'] as const){
      const grant=access.unlock(key,scope);
      for(const method of OWNER_METHODS)
        expect(await registered['management.call']!({token:grant.token,method,input:{leaseId:randomUUID()}})).toEqual({ok:false,code:'pool-management-locked'});
    }
    for(const method of OWNER_METHODS)expect(handlers[method as keyof typeof handlers]).not.toHaveBeenCalled();
  });

  it('leaves the protected egress and native entry points as they were',async()=>{
    const {registered,handlers}=await boundary();
    for(const method of ['egress.scopeAccept','egress.scopeRevoke','egress.registerProxy']){
      for(const context of [undefined,CLIENT,{experimental_caller:{kind:'plugin',pluginId:'vpn-guard'}}])
        expect(()=>registered[method]!(null,context)).toThrow(PoolManagementLocked);
      expect(handlers[method as keyof typeof handlers]).not.toHaveBeenCalled();
    }
    // Every other pool method keeps refusing plugins it never admitted.
    for(const method of Object.keys(accountPoolRpcContract))
      expect(()=>registered[method]!(null,{experimental_caller:{kind:'plugin',pluginId:'untrusted'}})).toThrow(PoolManagementLocked);
  });
});

describe('owner actions on the real plugin',()=>{
  async function pool(){
    const started=await startNativeOwnerPool();
    cleanups.push(()=>started.dispose());
    return started;
  }
  async function abandoned(target:NativeOwnerPool){
    const lease=await target.admit();
    expect(lease.state).toBe('active');
    target.advance(NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
    const detail=await target.client('native.leaseDetail',{leaseId:lease.leaseId}) as NativeLeaseDetail;
    return {...lease,detail};
  }
  const release=(detail:NativeLeaseDetail,patch:object={})=>({leaseId:detail.leaseId,accountId:detail.accountId,executorId:detail.executorId,
    expectedRevision:detail.revision,acknowledgement:NATIVE_RELEASE_ACKNOWLEDGEMENT,...patch});

  it('releases one lease from a client call, changes the stored state and leaves a trail without credentials',async()=>{
    const target=await pool();
    const {leaseId,token,detail}=await abandoned(target);
    expect(detail).toMatchObject({leaseId,accountId:'subscription-one',accountLabel:'Example Google',executorId:'executor-one',executorHostId:'host-one',
      kind:'task',phase:'uncertain',reason:'no-binding',caller:{hostId:'host-one',projectId:'project-one',threadId:'thread-one'}});
    expect((await target.client('status.get',null) as {uncertainNativeLeases:unknown[]}).uncertainNativeLeases).toHaveLength(1);
    expect(await target.client('native.releaseUncertain',release(detail))).toEqual({state:'released',mode:'emergency'});
    expect((await target.client('status.get',null) as {uncertainNativeLeases:unknown[]}).uncertainNativeLeases).toEqual([]);
    expect((await target.client('native.accounts',null) as {accounts:Array<{uncertain:number}>}).accounts.map(account=>account.uncertain)).toEqual([0,0]);
    // A replay finds nothing to release and says so.
    expect(await target.client('native.releaseUncertain',release(detail))).toEqual({state:'refused',code:'lease-gone'});
    const snapshot=JSON.parse((await target.operator(['native','status','--json'])).stdout) as {managementAudit:object[];leases:unknown[]};
    expect(snapshot.leases).toEqual([]);
    expect(snapshot.managementAudit).toEqual([{at:expect.any(Number),action:'lease-emergency-release',origin:'bb-client',leaseId,
      accountId:'subscription-one',executorId:'executor-one',hostId:'host-one',callerId:'host-one',projectId:'project-one',kind:'task',
      ageMs:NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS,reason:'no-binding'}]);
    const lines=target.logs().map(entry=>JSON.stringify(entry));
    expect(lines.filter(line=>line.includes('native owner action ')&&line.includes('lease-emergency-release'))).toHaveLength(2);
    expect(lines.some(line=>line.includes('native owner action refused')&&line.includes('lease-gone'))).toBe(true);
    for(const line of lines)expect(line).not.toContain(token);
  });

  it('refuses a running session: its owner still polls',async()=>{
    const target=await pool();
    const lease=await target.admit();
    target.advance(NATIVE_LEASE_MS);
    expect((await lease.poll()).status).toBe(409);
    target.advance(NATIVE_OWNER_QUIET_MS-1);
    const detail=await target.client('native.leaseDetail',{leaseId:lease.leaseId}) as NativeLeaseDetail;
    expect(detail.live).toBe('owner-contact');
    expect(await target.client('native.releaseUncertain',release(detail))).toEqual({state:'refused',code:'process-alive',live:'owner-contact'});
    expect((await target.client('native.accounts',null) as {accounts:Array<{uncertain:number}>}).accounts[0]!.uncertain).toBe(1);
    expect(target.logs().some(entry=>JSON.stringify(entry).includes('native owner action refused')&&JSON.stringify(entry).includes('process-alive'))).toBe(true);
  });

  it('refuses an active lease, a substituted identity and anything but a client',async()=>{
    const target=await pool();
    const active=await target.admit();
    const live=await target.client('native.leaseDetail',{leaseId:active.leaseId}) as NativeLeaseDetail;
    expect(await target.client('native.releaseUncertain',release(live))).toEqual({state:'refused',code:'not-uncertain',live:'lease-active'});
    target.advance(NATIVE_LEASE_MS+NATIVE_OWNER_QUIET_MS);
    const detail=await target.client('native.leaseDetail',{leaseId:active.leaseId}) as NativeLeaseDetail;
    expect(await target.client('native.releaseUncertain',release(live))).toEqual({state:'refused',code:'lease-changed'});
    expect(await target.client('native.releaseUncertain',release(detail,{accountId:'subscription-two'}))).toEqual({state:'refused',code:'lease-mismatch'});
    for(const context of [undefined,{},{experimental_caller:{kind:'plugin',pluginId:'model-connections'}},{experimental_caller:{kind:'plugin',pluginId:'account-pool'}}])
      await expect(target.call('native.releaseUncertain',release(detail),context)).rejects.toThrow(PoolManagementLocked);
    // The SDK's own dispatch attaches no caller: the same request is refused there too.
    await expect(target.host.harness.behavior.callRpc('native.releaseUncertain',release(detail))).rejects.toThrow();
    await expect(target.host.harness.behavior.callRpc('native.leaseDetail',{leaseId:detail.leaseId})).rejects.toThrow();
    // Malformed and bulk requests never reach the registry.
    for(const input of [release(detail,{leaseId:[detail.leaseId]}),release(detail,{acknowledgement:'ok'}),{...release(detail),all:true},null])
      await expect(target.host.harness.behavior.callRpc('native.releaseUncertain',input)).rejects.toThrow();
    expect((await target.client('native.leaseDetail',{leaseId:detail.leaseId}) as NativeLeaseDetail).phase).toBe('uncertain');
  });

  it('keeps the pool CLI behind the operator grant',async()=>{
    const target=await pool();
    const {leaseId}=await abandoned(target);
    const run=target.host.harness.behavior.runCli;
    for(const argv of [['native','attest-stopped',leaseId,'--confirmed'],['native','configure',JSON.stringify(EXECUTOR)],
      ['native','status','--json'],['native','mode','off'],['native','prefer','executor-one'],['account','list']]){
      const result=await run(argv);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('operator-issued access grant');
    }
    expect(JSON.parse((await run(['status','--json'])).stdout)).toEqual({management:'locked'});
    const argv=['native','leases','--json'];
    expect((await run(argv)).exitCode).toBe(1);
    const context={threadId:'thread-one',projectId:'project-one'};
    target.host.harness.sdk.stub('threads.get',async()=>({id:context.threadId,projectId:context.projectId}) as never);
    const leases=await run(argv,context);
    expect(leases.exitCode).toBe(0);
    expect(leases.stdout).not.toContain('callerIds');
    expect(JSON.parse(leases.stdout)).toMatchObject({scope:'project',projectId:context.projectId});
    expect(JSON.parse(leases.stdout).accounts[0].uncertain).toBe(1);
    expect(JSON.parse((await target.operator(argv)).stdout).accounts[0].uncertain).toBe(1);
    // The operator's own attestation still works under a grant.
    expect(JSON.parse((await target.operator(['native','attest-stopped',leaseId,'--confirmed'])).stdout)).toEqual({released:true});
  });

  it('edits the callers of one executor from a client call and keeps everything else',async()=>{
    const target=await pool();
    const before=JSON.parse((await target.operator(['native','status','--json'])).stdout) as {executors:Array<Record<string,unknown>>};
    const current=await target.client('native.executorCallers',{accountId:'subscription-one',executorId:'executor-one'}) as NativeExecutorCallers;
    expect(current).toEqual({accountId:'subscription-one',executorId:'executor-one',hostId:'host-one',callerIds:['host-one'],
      catalogCallerIds:['host-one'],leases:{active:0,queued:0,uncertain:0},revision:expect.any(String)});
    const input={accountId:'subscription-one',executorId:'executor-one',expectedRevision:current.revision,
      callerIds:['host-one','host-three'],catalogCallerIds:[]};
    const saved=await target.client('native.updateCallers',input) as {state:string};
    expect(saved).toMatchObject({state:'saved',added:{callerIds:['host-three'],catalogCallerIds:[]},removed:{callerIds:[],catalogCallerIds:['host-one']}});
    const after=JSON.parse((await target.operator(['native','status','--json'])).stdout) as typeof before&{managementAudit:object[]};
    expect(after.executors[0]).toEqual({...before.executors[0],callerIds:['host-one','host-three'],catalogCallerIds:[]});
    expect(after.executors[1]).toEqual(before.executors[1]);
    expect({...after,executors:null,events:null,managementAudit:null}).toEqual({...before,executors:null,events:null,managementAudit:null});
    expect(after.managementAudit).toEqual([{at:expect.any(Number),action:'executor-callers-update',origin:'bb-client',accountId:'subscription-one',
      executorId:'executor-one',added:{callerIds:['host-three'],catalogCallerIds:[]},removed:{callerIds:[],catalogCallerIds:['host-one']}}]);
    // The same request again is stale, and the refusal is logged.
    expect(await target.client('native.updateCallers',input)).toEqual({state:'refused',code:'executor-changed'});
    expect(target.logs().some(entry=>JSON.stringify(entry).includes('native owner action refused')&&JSON.stringify(entry).includes('executor-changed'))).toBe(true);
    for(const context of [undefined,{experimental_caller:{kind:'plugin',pluginId:'vpn-guard'}}]){
      await expect(target.call('native.updateCallers',input,context)).rejects.toThrow(PoolManagementLocked);
      await expect(target.call('native.executorCallers',{accountId:'subscription-one',executorId:'executor-one'},context)).rejects.toThrow(PoolManagementLocked);
    }
    // Invalid lists are refused by the contract before any handler runs.
    for(const patch of [{callerIds:[]},{callerIds:['host one']},{callerIds:['host-one','host-one']},{secret:'x'}])
      await expect(target.host.harness.behavior.callRpc('native.updateCallers',{...input,...patch})).rejects.toThrow();
    // The account summary the page already reads did not gain the lists.
    expect(JSON.stringify(await target.client('native.accounts',null))).not.toContain('host-three');
  });

  it('refuses a caller edit while the executor holds a session',async()=>{
    const target=await pool();
    await target.admit();
    const current=await target.client('native.executorCallers',{accountId:'subscription-one',executorId:'executor-one'}) as NativeExecutorCallers;
    expect(current.leases).toEqual({active:1,queued:0,uncertain:0});
    expect(await target.client('native.updateCallers',{accountId:'subscription-one',executorId:'executor-one',expectedRevision:current.revision,
      callerIds:['host-one','host-three'],catalogCallerIds:['host-one']})).toEqual({state:'refused',code:'executor-busy',leases:{active:1,queued:0,uncertain:0}});
  });
});
