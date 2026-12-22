import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { BbPluginApi, PluginRpcHandlers } from '@get-bb/plugin-sdk';
import { ManagementAccess, PoolManagementLocked } from './management-access.js';
import { clientOnlyRpcMethods, managementCli, managementInvoke, registerManagementRpc } from './management-boundary.js';
import { accountPoolRpcContract } from './rpc.js';
import { registerUsageSource } from './usage-source.js';
import { usageListMethod, usageFetchMethod } from './usage-contract.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
async function setup() {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'pool-management-'));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  let now = 1_800_000_000_000;
  const access = new ManagementAccess(directory, () => now);
  await access.initialize();
  const keyFile = path.join(directory, 'operator.env');
  const key = (await fs.readFile(keyFile, 'utf8')).trim().split('=')[1]!;
  return { directory, access, key, keyFile, advance: (ms: number) => { now += ms; } };
}

it('creates a private operator key without an HTTP bootstrap and preserves it on restart', async () => {
  const { directory, access, key, keyFile } = await setup();
  expect((await fs.stat(keyFile)).mode & 0o777).toBe(0o600);
  expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
  const grant = access.unlock(key);
  access.assert(grant.token, 'manage');
  expect(() => access.assert(key, 'read')).toThrow(PoolManagementLocked);
  const restarted = new ManagementAccess(directory);
  await restarted.initialize();
  expect(() => restarted.assert(grant.token, 'read')).toThrow(PoolManagementLocked);
  restarted.assert(restarted.unlock(key).token, 'manage');
  const text = await fs.readFile(keyFile, 'utf8');
  expect(text.includes(grant.token)).toBe(false);
});

it('refuses an existing public, malformed or symlinked key instead of replacing it', async () => {
  const { directory, keyFile } = await setup();
  await fs.chmod(keyFile, 0o644);
  await expect(new ManagementAccess(directory).initialize()).rejects.toThrow(PoolManagementLocked);
  await fs.chmod(keyFile, 0o600);
  await fs.writeFile(keyFile, 'malformed');
  await expect(new ManagementAccess(directory).initialize()).rejects.toThrow(PoolManagementLocked);
  await fs.rename(keyFile, keyFile + '.saved');
  await fs.symlink(keyFile + '.saved', keyFile);
  await expect(new ManagementAccess(directory).initialize()).rejects.toThrow();
});

it('denies forged credentials, read-to-manage escalation, expiration, revoke and disposal', async () => {
  const { access, key, advance } = await setup();
  const read = access.unlock(key, 'read', 1);
  access.assert(read.token, 'read');
  for (const token of [undefined, '', 'invented', key]) expect(() => access.assert(token, 'read')).toThrow(PoolManagementLocked);
  expect(() => access.assert(read.token, 'manage')).toThrow(PoolManagementLocked);
  advance(1000);
  expect(() => access.assert(read.token, 'read')).toThrow(PoolManagementLocked);
  const manage = access.unlock(key);
  access.revoke(manage.token);
  expect(() => access.assert(manage.token, 'read')).toThrow(PoolManagementLocked);
  const active = access.unlock(key);
  access.close();
  expect(() => access.assert(active.token, 'manage')).toThrow(PoolManagementLocked);
  expect(() => access.unlock(key)).toThrow(PoolManagementLocked);
});

it('bounds failed unlock attempts and refuses excessive grant lifetime', async () => {
  const { access, key, advance } = await setup();
  for (let i = 0; i < 5; i++) expect(() => access.unlock('invalid')).toThrow(PoolManagementLocked);
  expect(() => access.unlock(key)).toThrow(PoolManagementLocked);
  advance(300_000);
  expect(() => access.unlock(key, 'manage', 901)).toThrow(PoolManagementLocked);
  access.assert(access.unlock(key, 'manage', 1).token, 'manage');
});

function handlerFixture(overrides: Partial<PluginRpcHandlers<typeof accountPoolRpcContract>> = {}) {
  return { ...Object.fromEntries(Object.keys(accountPoolRpcContract).map(method => [method, vi.fn(async () => null)])),
    'account.list': vi.fn(async () => []), 'account.disable': vi.fn(async () => ({ account: null })), ...overrides,
  } as PluginRpcHandlers<typeof accountPoolRpcContract>;
}

it('permits owner UI RPCs while refusing untrusted plugin dispatch', async () => {
  const { access } = await setup();
  const registrations: Array<{ contract: unknown; handlers: Record<string, (input: unknown, context?: unknown) => unknown> }> = [];
  const bb = { rpc: { register: (contract: unknown, handlers: Record<string, (input: unknown, context?: unknown) => unknown>) => registrations.push({ contract, handlers }) } } as unknown as Pick<BbPluginApi, 'rpc'>;
  const handlers = handlerFixture();
  registerManagementRpc(bb, access, handlers);
  const legacy = registrations[0]!.handlers;
  for (const [method, handler] of Object.entries(legacy)) {
    if(method==='update.cancel'||method==='update.start'){
      const input=method==='update.cancel'?{operationId:'11111111-1111-4111-8111-111111111111'}:{mode:'pause'};
      for(const caller of [undefined,null,{}, {kind:'plugin'}, {kind:'plugin',pluginId:'vpn-guard'},
        {kind:'client',pluginId:'pool'}, {kind:'client',pluginId:null}, {kind:'unknown'}])
        expect(()=>handler(input,{experimental_caller:caller})).toThrow(PoolManagementLocked);
      expect(()=>handler(input)).toThrow(PoolManagementLocked);
      await handler(input,{experimental_caller:{kind:'client'}});
      const spy=vi.mocked(handlers[method]);
      expect(spy).toHaveBeenCalledExactlyOnceWith(input);
      spy.mockClear();
      if(method==='update.cancel')continue;
    }
    if(['readiness.get','status.readOnly','egress.scopeAccept','egress.scopeRevoke','egress.registerProxy'].includes(method)){
      expect(()=>handler(null)).toThrow(PoolManagementLocked);
      continue;
    }
    const clientOnly = clientOnlyRpcMethods.has(method);
    const input = method==='update.start'?{mode:'drain'}:{ threadId: 'owner-thread', projectId: 'owner-project' };
    if (clientOnly) expect(() => handler(input)).toThrow(PoolManagementLocked);
    else await handler(input);
    await handler(input, { experimental_caller: { kind: 'client' } });
    expect(handlers[method as keyof typeof handlers]).toHaveBeenCalledTimes(clientOnly ? 1 : 2);
    vi.mocked(handlers[method as keyof typeof handlers]).mockClear();
    expect(() => handler(null,{experimental_caller:{kind:'plugin',pluginId:'untrusted'}})).toThrow(PoolManagementLocked);
    if (!['status.get', 'thread.account'].includes(method)) expect(() => handler(null, { experimental_caller: { kind: 'plugin', pluginId: 'model-connections' } })).toThrow(PoolManagementLocked);
    // Guard may read the protection settings for its linkage handshake and nothing else.
    if (!['config.get', 'vpnPolicy.get'].includes(method)) expect(() => handler(null, { experimental_caller: { kind: 'plugin', pluginId: 'vpn-guard' } })).toThrow(PoolManagementLocked);
    expect(() => handler(null, { experimental_caller: { kind: 'plugin' } })).toThrow(PoolManagementLocked);
  }
  for (const handler of Object.values(handlers)) expect(handler).not.toHaveBeenCalled();
  await legacy['thread.account']!({ threadId: 'target' }, { experimental_caller: { kind: 'plugin', pluginId: 'model-connections' } });
  expect(handlers['thread.account']).toHaveBeenCalledOnce();
  await legacy['config.get']!(null, { experimental_caller: { kind: 'plugin', pluginId: 'vpn-guard' } });
  expect(handlers['config.get']).toHaveBeenCalledOnce();
  expect(() => legacy['config.set']!({ vpnGuardEnabled: false }, { experimental_caller: { kind: 'plugin', pluginId: 'vpn-guard' } })).toThrow(PoolManagementLocked);
});

it('uses one capability policy for RPC input validation, reads and writes with no prototype dispatch', async () => {
  const { access, key } = await setup();
  const resetStatus = { source: 'codex-resets.com', state: 'disabled' } as const;
  const handlers = handlerFixture({ 'codexResets.status': () => resetStatus }), invoke = managementInvoke(access, handlers);
  const read = access.unlock(key, 'read'), manage = access.unlock(key);
  await expect(invoke(read.token, 'account.list', null)).resolves.toEqual([]);
  await expect(invoke(read.token, 'codexResets.status', null)).resolves.toEqual(resetStatus);
  const input = { id: '11111111-1111-4111-8111-111111111111' };
  await expect(invoke(read.token, 'account.disable', input)).rejects.toThrow(PoolManagementLocked);
  expect(handlers['account.disable']).not.toHaveBeenCalled();
  await expect(invoke(manage.token, 'account.disable', { id: 'invalid' })).rejects.toThrow('Invalid management request');
  expect(handlers['account.disable']).not.toHaveBeenCalled();
  await expect(invoke(manage.token, 'account.disable', input)).resolves.toEqual({ account: null });
  expect(handlers['account.disable']).toHaveBeenCalledExactlyOnceWith(input);
  for (const method of ['constructor', '__proto__', 'management.unlock']) await expect(invoke(manage.token, method, null)).rejects.toThrow(PoolManagementLocked);
});

it('withholds an outstanding read after its grant is revoked', async () => {
  const { access, key } = await setup();
  const grant = access.unlock(key, 'read');
  let finish!: (value: []) => void;
  const handlers = handlerFixture({ 'account.list': () => new Promise(resolve => { finish = resolve; }) });
  const result = managementInvoke(access, handlers)(grant.token, 'account.list', null);
  access.revoke(grant.token); finish([]);
  await expect(result).rejects.toThrow(PoolManagementLocked);
});

it('closes CLI inventory and mutation paths including forged identities and help flag bypass', async () => {
  const { access, key } = await setup();
  let run!: (argv: string[], context: { threadId?: string; projectId?: string }) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
  const actual = vi.fn(async () => ({ exitCode: 0, stdout: 'operator-result' }));
  const bb = { pluginId: 'test', server: {}, cli: { register: (registration: { run: typeof run }) => { run = registration.run; } } } as unknown as Pick<BbPluginApi, 'cli' | 'server' | 'pluginId'>;
  managementCli(bb, access).cli.register({ name: 'pool', summary: 'test', commands: [], run: actual });
  for (const argv of [['egress', 'status', '--json'], ['account', 'list'], ['config', 'set', 'vpnGuardEnabled', 'false'], ['maintenance', 'release'], ['client', 'add', 'attacker']]) {
    expect((await run(argv, { threadId: 'owner', projectId: 'owner-project' })).exitCode).toBe(1);
  }
  expect((await run(['account', 'remove', 'target', '--help'], {})).exitCode).toBe(0);
  expect(actual).not.toHaveBeenCalled();
  const leaseId = '11111111-1111-4111-8111-111111111111';
  expect((await run(['native', 'check-stopped', leaseId], {})).exitCode).toBe(0);
  expect(actual).toHaveBeenCalledExactlyOnceWith(['native', 'check-stopped', leaseId], {});
  actual.mockClear();
  expect((await run(['native', 'leases', '--json'], {})).exitCode).toBe(1);
  expect(actual).not.toHaveBeenCalled();
  actual.mockClear();
  for (const argv of [
    ['native', 'status', '--json'],
    ['native', 'leases'],
    ['native', 'leases', '--json', 'extra'],
    ['native', 'check-stopped', 'invalid'],
    ['native', 'check-stopped', leaseId, '--confirmed'],
    ['native', 'attest-stopped', leaseId, '--confirmed'],
  ]) expect((await run(argv, {})).exitCode).toBe(1);
  expect(actual).not.toHaveBeenCalled();
  const status = await run(['status', '--json'], {});
  expect(JSON.parse(status.stdout!)).toEqual({ management: 'locked' });
  const read = access.unlock(key, 'read'), manage = access.unlock(key);
  const execute = (token: string, argv: string[]) => run(['management', 'execute', '--request', JSON.stringify({ token, argv })], {});
  for (const policy of ['codex-quota', 'scope', 'limits']) {
    const command = ['client', policy, 'example'];
    for (const argv of [command, [...command, '--change-json', '{}']]) {
      expect((await run(argv, {})).exitCode).toBe(1);
      expect((await execute(read.token, argv)).exitCode).toBe(1);
    }
  }
  expect((await execute(read.token, ['account', 'disable', 'target'])).exitCode).toBe(1);
  expect((await execute(manage.token, ['account', 'disable', 'target'])).exitCode).toBe(0);
  expect(actual).toHaveBeenCalledOnce();
  expect((await execute(manage.token, ['management', 'unlock'])).exitCode).toBe(1);
  expect((await execute(read.token, ['config'])).exitCode).toBe(0);
  expect((await execute(read.token, ['config', 'get'])).exitCode).toBe(0);
  for(const command of ['diagnostics','history','observations']) expect((await execute(read.token,[command,'--json'])).exitCode).toBe(0);
  actual.mockClear();
  expect((await execute(read.token, ['config', 'set', 'vpnGuardEnabled', 'false'])).exitCode).toBe(1);
  expect(actual).not.toHaveBeenCalled();
});

it('discards a monitor snapshot if its grant expires during the read',async()=>{
  const {access,key,advance}=await setup();
  const grant=access.unlock(key,'read',60);
  let run!:(argv:string[],context:object)=>Promise<{exitCode:number;stdout?:string}>;
  const bb={cli:{register:(registration:{run:typeof run})=>{run=registration.run;}}};
  const snapshot=vi.fn(async()=>{advance(61000);return {} as never;});
  managementCli(bb as never,access,{threadProject:vi.fn(),snapshot,readiness:vi.fn()}).cli.register({
    name:'pool',summary:'test',run:vi.fn(),
  });
  const result=await run(['management','execute','--request',JSON.stringify({token:grant.token,argv:['status','--read-only','--monitor','--json']})],{});
  expect(snapshot).toHaveBeenCalledOnce();
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBeUndefined();
});

it('does not leak resource names through the separate quota RPC registration', async () => {
  const handlers: Record<string, (input?: unknown) => Promise<unknown>> = {};
  const status = vi.fn(), refreshUsage = vi.fn();
  registerUsageSource({ rpc: { register: (_contract: unknown, value: typeof handlers) => Object.assign(handlers, value) } } as unknown as BbPluginApi,
    { status, refreshUsage } as never, true);
  await expect(handlers[usageListMethod]!()).resolves.toEqual({ label: 'Provider access', resources: [] });
  await expect(handlers[usageFetchMethod]!({ resourceId: 'known-account', refresh: true })).rejects.toThrow(PoolManagementLocked);
  expect(status).not.toHaveBeenCalled(); expect(refreshUsage).not.toHaveBeenCalled();
});

it('issues CLI grants only into new private server files and never into command output', async () => {
  const { access, directory, key } = await setup();
  let run!: (argv: string[], context: object) => Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
  const bb = { pluginId: 'test', server: {}, cli: { register: (registration: { run: typeof run }) => { run = registration.run; } } } as unknown as Pick<BbPluginApi, 'cli' | 'server' | 'pluginId'>;
  managementCli(bb, access).cli.register({ name: 'pool', summary: 'test', commands: [], run: async () => ({ exitCode: 0 }) });
  const output = path.join(directory, 'read-grant.json');
  const argv = ['management', 'unlock', '--request', JSON.stringify({ key, scope: 'read', ttlSeconds: 60, output })];
  const result = await run(argv, {});
  expect(result.exitCode).toBe(0);
  const text = await fs.readFile(output, 'utf8');
  const grant = JSON.parse(text) as { token: string };
  access.assert(grant.token, 'read');
  expect(() => access.assert(grant.token, 'manage')).toThrow(PoolManagementLocked);
  expect((await fs.stat(output)).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(result).includes(key)).toBe(false);
  expect(JSON.stringify(result).includes(grant.token)).toBe(false);
  expect((await run(argv, {})).exitCode).toBe(1);
  expect(await fs.readFile(output, 'utf8')).toBe(text);
});

it('rotates a private read grant before expiry without interrupting monitor reads', async () => {
  const { access, directory, key, advance } = await setup();
  let run!: (argv: string[], context: object) => Promise<{ exitCode: number; stdout?: string }>;
  const bb = { cli: { register: (registration: { run: typeof run }) => { run = registration.run; } } };
  const sample = {schemaVersion:1,sampledAt:1,httpInFlight:0,accounts:[],native:{managed:false,admission:'open' as const,accounts:[],quotaAlerts:[]}};
  managementCli(bb as never,access,{threadProject:vi.fn(),snapshot:async()=>sample,readiness:vi.fn()})
    .cli.register({name:'pool',summary:'test',run:vi.fn()});
  const file=path.join(directory,'monitor.json');
  const command=(action:string,data:object)=>run(['management',action,'--request',JSON.stringify(data)],{});
  const rotate=async()=>{
    const output=path.join(directory,'pending.json');
    const issued=await command('unlock',{key,scope:'read',ttlSeconds:900,output});
    expect(issued.exitCode).toBe(0);
    const stat=await fs.stat(output);
    expect(stat.mode&0o777).toBe(0o600);
    expect(stat.size).toBeLessThanOrEqual(4096);
    await fs.rename(output,file);
    const grant=JSON.parse(await fs.readFile(file,'utf8'));
    expect(Object.keys(grant).sort()).toEqual(['expiresAt','scope','token']);
    expect(grant.scope).toBe('read');
    expect(Number.isSafeInteger(grant.expiresAt)).toBe(true);
    expect(/^[A-Za-z0-9_-]{1,256}$/.test(grant.token)).toBe(true);
    expect(()=>access.assert(grant.token,'manage')).toThrow(PoolManagementLocked);
    return grant.token as string;
  };
  const read=(token:string)=>command('execute',{token,argv:['status','--read-only','--monitor','--json']});
  const first=await rotate();
  expect(JSON.parse((await read(first)).stdout!)).toEqual(sample);
  advance(600_000);
  const second=await rotate();
  expect((await read(first)).exitCode).toBe(0);
  expect((await read(second)).exitCode).toBe(0);
  advance(300_000);
  expect((await read(first)).exitCode).toBe(1);
  expect(JSON.parse((await read(second)).stdout!)).toEqual(sample);
  expect((await command('lock',{token:second})).exitCode).toBe(0);
  expect((await read(second)).exitCode).toBe(1);
});

it('denies both client-only updates through management without consuming a valid grant',async()=>{
  const {access,key}=await setup();
  const grant=access.unlock(key,'manage',60);
  const handlers=handlerFixture({'update.start':async()=>({error:'server-unavailable' as const})});
  const invoke=managementInvoke(access,handlers);
  await expect(invoke(grant.token,'update.start',{mode:'pause'})).rejects.toThrow(PoolManagementLocked);
  await expect(invoke(grant.token,'update.cancel',{operationId:'11111111-1111-4111-8111-111111111111'})).rejects.toThrow(PoolManagementLocked);
  for(const input of [null,{mode:'drain'}])
    expect(await invoke(grant.token,'update.start',input)).toEqual({error:'server-unavailable'});
  expect(handlers['update.cancel']).not.toHaveBeenCalled();
  access.assert(grant.token,'manage');
});
