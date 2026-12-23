import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakePluginHost, makeHostResponse } from '@get-bb/plugin-sdk/testing';
import ts from 'typescript';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAccountPoolPlugin } from './server.js';
import { createAccountPoolPlugin as createManagedTestPool } from './management-test-fixture.js';
import { AccountStore, QuotaStore } from './store.js';
import { codexResetSignalSchema, CODEX_RESET_POLL_MS } from './codex-reset-wire.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

async function resetTestDirectory() {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "codex-reset-monitor-"));
  cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }));
  return dataDir;
}

it.each([undefined, "true", "1"])("gates public Codex reset polling on the server opt-in %s", async (setting) => {
  vi.stubEnv("BB_POOL_CODEX_RESET_MONITOR", setting);
  const dataDir = await resetTestDirectory();
  const host = createFakePluginHost({ pluginId: "pool-test", dataDir, sdk: { hosts: { list: async () => [] } } });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const providerFetch = vi.fn<typeof fetch>().mockRejectedValue(Error("Unexpected provider request"));
  const now = Date.parse("2030-01-02T03:04:05.000Z");
  const publicFetch = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    meta: { api_version: "v1", generated_at: new Date(now).toISOString() },
    data: { scheduled_reset: null, latest_reset: null, active_watch: null, stats: {} },
  }));
  await createAccountPoolPlugin({ fetch: providerFetch, codexResetFetch: publicFetch, now: () => now })(host.bb);
  const { callRpc, runService } = host.harness.behavior;
  await expect(callRpc("codexResets.status", { projectId: "other" })).rejects.toThrow();
  await expect(callRpc("codexResets.status", null)).resolves.toEqual({ source: "codex-resets.com", state: setting === "1" ? "unknown" : "disabled" });
  expect(publicFetch).not.toHaveBeenCalled();
  if (setting === "1") {
    const service = runService("codex-reset-monitor");
    cleanups.push(async () => { service.controller.abort(); await service.done; });
    const data = { checkedAt: new Date(now).toISOString(), generatedAt: new Date(now).toISOString(), latestReset: null, scheduledReset: null };
    await vi.waitFor(async () => expect(await callRpc("codexResets.status", null)).toEqual({ source: "codex-resets.com", state: "fresh", data }));
    await callRpc("codexResets.status", null);
    expect(publicFetch).toHaveBeenCalledTimes(1);
  } else {
    expect(() => runService("codex-reset-monitor")).toThrow();
  }
  expect(providerFetch).not.toHaveBeenCalled();
});

it('exposes local reset readiness only to the admitted project, without triggering provider work', async () => {
  vi.stubEnv('BB_POOL_CODEX_RESET_MONITOR', '1');
  const dataDir = await resetTestDirectory();
  const host = createFakePluginHost({ pluginId: 'account-pool-balanced', dataDir, sdk: {
    hosts: { list: async () => [{ id: 'fixture-host', name: 'Fixture' }] },
    system: { providerStates: async () => ({ providers: [] }) },
  } });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const start = Date.parse('2030-01-02T03:04:05.000Z');
  const iso = (time: number) => new Date(time).toISOString();
  let clock = start;
  let spend = 65;
  let windowLength = 604_800;
  let publicAvailable = true;
  const event = { id: 'reset-fixture', reset_type: 'regular', announced_at: iso(start), text: 'Fixture announcement',
    source: { type: 'x_post', author: 'thsottiaux', url: 'https://example.invalid/fixture' } };
  const publicFetch = vi.fn<typeof fetch>(async () => publicAvailable ? Response.json({
    meta: { api_version: 'v1', generated_at: iso(clock) },
    data: { scheduled_reset: clock === start ? { ...event, scheduled_for: iso(start + 180_000), status: 'scheduled' } : null,
      latest_reset: clock > start ? event : null, active_watch: null, stats: {} },
  }) : new Response(null, { status: 503 }));
  const usageUrl = 'https://provider.example.invalid/usage';
  const upstream = vi.fn<typeof fetch>(async input => {
    if (String(input) !== usageUrl) throw Error('Unexpected provider request');
    return Response.json({ rate_limit: { allowed: true, limit_reached: false, secondary_window: null,
      primary_window: { used_percent: spend, limit_window_seconds: windowLength, reset_at: (start + 86_400_000) / 1000 } } });
  });
  await host.bb.storage.kv.set('config', { vpnOnlyProviders: [], vpnPolicyVersion: 2 });
  await createManagedTestPool({ codexResetFetch: publicFetch, fetch: upstream, fetchIpv4: upstream,
    codexUsageUrl: usageUrl, now: () => clock })(host.bb);
  const { callRpc, runService, runCli, fetchHttp } = host.harness.behavior;
  const hub = runService('hub');
  cleanups.push(async () => { hub.controller.abort(); await hub.done; });
  await new Promise(resolve => setImmediate(resolve));
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dataDir, 'plugins', host.bb.pluginId, 'secrets', 'accounts'));
  const account = await accounts.add({ provider: 'codex', kind: 'oauth', label: 'Fixture account', email: null, accountUuid: null,
    codexAccountId: 'provider-fixture', subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100,
    projects: { onlySelected: true, rules: [{ projectId: 'own-project', role: 'inherit' }] },
  }, { kind: 'oauth', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: start + 3_600_000 });
  const issue = async (label: string, project: string, purpose: boolean) => {
    const file = path.join(dataDir, label + '.token');
    const result = await runCli(['client', 'add', label, '--project', project, ...(purpose ? ['--purpose', 'autopilot'] : []), '--output', file]);
    expect(result.exitCode).toBe(0);
    return (await fs.readFile(file, 'utf8')).trim();
  };
  const owner = await issue('fixture-worker', 'own-project', true);
  const foreign = await issue('fixture-foreign', 'other-project', true);
  const general = await issue('fixture-general', 'own-project', false);
  const read = (token = owner, query = '') => fetchHttp('GET', '/codex/reset-signal' + query, {
    headers: { authorization: `Bearer ${token}`, 'x-project-id': 'own-project' },
  });
  const status = async (token = owner) => {
    const response = await read(token);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    return codexResetSignalSchema.parse(await response.json());
  };
  const refresh = () => callRpc('account.refreshUsage', { accountId: account.id });

  expect((await read('invalid')).status).toBe(401);
  expect((await read(general)).status).toBe(403);
  expect((await read(owner, '?projectId=other-project')).status).toBe(403);
  expect(await status()).toMatchObject({ preparation: null, ready: null });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const monitor = runService('codex-reset-monitor');
  cleanups.push(async () => { monitor.controller.abort(); await monitor.done; });
  await vi.waitFor(async () => expect(await status()).toMatchObject({ preparation: { id: 'reset-fixture' }, ready: null }));
  await refresh();
  clock = start + CODEX_RESET_POLL_MS;
  await vi.advanceTimersByTimeAsync(CODEX_RESET_POLL_MS);
  expect(await status()).toMatchObject({ preparation: null, ready: null });
  clock += 1_000;
  spend = 0;
  await refresh();
  expect(await status()).toMatchObject({ ready: null });
  await callRpc('account.setAutopilotAllowed', { accountId: account.id, allowed: true, expectedAllowed: false });
  const proven = await status();
  expect(proven).toEqual({ schema: 'bb-account-pool/codex-reset-signal/1', preparation: null, ready: {
    eventId: 'reset-fixture', key: 'codex-resets.com/v1/reset-fixture', provedAt: iso(clock), validUntil: iso(clock + 300_000),
  } });
  expect(await status(foreign)).toMatchObject({ ready: null });
  await callRpc('routing.set', { provider: 'codex', enabled: false });
  expect(await status()).toMatchObject({ ready: null });
  await callRpc('routing.set', { provider: 'codex', enabled: true });
  await callRpc('config.set', { vpnGuardEnabled: true });
  expect(await status()).toMatchObject({ ready: null });
  await callRpc('config.set', { vpnGuardEnabled: false });
  const quotas = new QuotaStore(host.bb.storage.database(), () => clock);
  quotas.put({ ...quotas.get(account.id), heldUntil: clock + 1_000 });
  expect(await status()).toMatchObject({ ready: null });
  clock += 1_000;
  quotas.put({ ...quotas.get(account.id), heldUntil: null });
  expect(await status()).toEqual(proven);
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(publicFetch).toHaveBeenCalledTimes(2);

  windowLength += 1;
  clock += 1_000;
  await refresh();
  expect(await status()).toMatchObject({ ready: null });
  publicAvailable = false;
  clock = start + 2 * CODEX_RESET_POLL_MS;
  await vi.advanceTimersByTimeAsync(CODEX_RESET_POLL_MS);
  expect(await status()).toMatchObject({ preparation: null, ready: null });
  expect(upstream).toHaveBeenCalledTimes(3);
  expect(publicFetch).toHaveBeenCalledTimes(3);
}, 20_000);

it('keeps owner RPCs available while CLI and delegated management remain guarded', async () => {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'management-server-'));
  cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }));
  const upstream = vi.fn(async () => { throw Error('Unexpected upstream request'); });
  const host = createFakePluginHost({ pluginId: 'pool-test', dataDir, sdk: {
    hosts:{list:async()=>[],get:async({hostId}:{hostId:string})=>makeHostResponse({id:hostId})},plugins:{list:async()=>({plugins:[]})},system:{config:async()=>({primaryHostId:'host-one'})},
  }});
  const registered:Record<string,(input:unknown,context?:unknown)=>unknown>={};
  const register=host.bb.rpc.register.bind(host.bb.rpc);
  vi.spyOn(host.bb.rpc,'register').mockImplementation(((contract:unknown,handlers:typeof registered)=>{
    Object.assign(registered,handlers);return register(contract as never,handlers as never);
  }) as typeof host.bb.rpc.register);
  cleanups.push(() => host.harness.lifecycle.dispose());
  await createAccountPoolPlugin({ fetch: upstream })(host.bb);
  const call = host.harness.behavior.callRpc;
  for (const method of ['account.list', 'status.get', 'config.get', 'egress.status', 'native.accounts']) await expect(call(method, null)).resolves.toBeDefined();
  expect((await host.harness.behavior.runCli(['egress', 'status', '--json'])).exitCode).toBe(1);
  expect(JSON.parse((await host.harness.behavior.runCli(['status', '--json'])).stdout)).toEqual({ management: 'locked' });
  for (const input of [null, undefined, {}]) {
    await expect(call('provider-usage.v1.listResources', input))
      .resolves.toEqual({ label: 'Account Pooler', resources: [] });
  }
  await expect(call('provider-usage.v1.listResources', [])).rejects.toThrow();
  const key = (await fs.readFile(path.join(dataDir, 'plugins', 'pool-test', 'secrets', 'accounts', 'management', 'operator.env'), 'utf8')).trim().split('=')[1]!;
  const grant = await call('management.unlock', { key, scope: 'manage', ttlSeconds: 60 }) as { token: string };
  const operationId = '11111111-1111-4111-8111-111111111111';
  for (const bad of [{mode:'force'}, {mode:'pause',path:'x'}, {}])
    await expect(call('update.start',bad)).rejects.toThrow();
  for (const bad of [null,{operationId:'bad'},{operationId,force:true}])
    await expect(call('update.cancel',bad)).rejects.toThrow();
  await expect(call('update.cancel',{operationId})).rejects.toThrow();
  await expect(call('update.start',{mode:'pause'})).rejects.toThrow();
  const reader = await call('management.unlock',{key,scope:'read',ttlSeconds:60}) as {token:string};
  const client={experimental_caller:{kind:'client'}};
  expect(await registered['update.cancel']!({operationId},client)).toEqual({requested:false});
  expect(await registered['update.start']!({mode:'pause'},client)).toEqual({error:'server-unavailable'});
  for(const input of [null,{mode:'drain'}])expect(await call('update.start',input)).toEqual({error:'server-unavailable'});
  const drainStatus=(token:string)=>host.harness.behavior.runCli(['management','execute','--request',
    JSON.stringify({token,argv:['native','drain-status','--json']})]);
  expect((await drainStatus(reader.token)).exitCode).toBe(1);
  expect(JSON.parse((await drainStatus(grant.token)).stdout)).toEqual({leases:[]});
  for (const [method,input] of [['update.start',{mode:'pause'}],['update.cancel',{operationId}]])
    for(const token of [reader.token,grant.token])
      expect(await call('management.call',{token,method,input})).toEqual({ok:false,code:'pool-management-locked'});
  const created = await call('management.call', { token: grant.token, method: 'account.add', input: {
    provider: 'claude', source: { kind: 'api-key', apiKey: 'synthetic-upstream-input' }, label: 'Private operator account', priority: 100,
  } }) as { ok: boolean; result: { id: string } };
  expect(created.ok).toBe(true);
  await expect(call('account.list', null)).resolves.toHaveLength(1);
  const list = await call('management.call', { token: grant.token, method: 'account.list', input: null }) as { ok: boolean; result: unknown[] };
  expect(list.ok).toBe(true); expect(list.result).toHaveLength(1);
  await call('management.lock', { token: grant.token });
  await expect(call('management.call', { token: grant.token, method: 'account.list', input: null })).resolves.toEqual({ ok: false, code: 'pool-management-locked' });
  expect((await host.harness.behavior.runCli(['status','--read-only','--json'])).exitCode).toBe(1);
  const read = await call('management.unlock',{key,scope:'read',ttlSeconds:60}) as {token:string};
  const snapshot = await host.harness.behavior.runCli(['management','execute','--request',JSON.stringify({
    token:read.token,argv:['status','--read-only','--monitor','--json'],
  })]);
  expect(snapshot.exitCode).toBe(0);
  expect(JSON.parse(snapshot.stdout)).toEqual({
    schemaVersion: 1, sampledAt: expect.any(Number), httpInFlight: 0,
    native: { managed: false, admission: 'open', accounts: [], quotaAlerts: [] },
    accounts: [{ accountId: created.result.id, provider: 'claude', enabled: true, role: 'primary', windows: [] }],
  });
  expect((await host.harness.behavior.runCli(['status', '--read-only', '--json', '--refresh'])).exitCode).toBe(1);
  expect((await host.harness.behavior.runCli(['native', 'status', '--read-only'])).exitCode).toBe(1);
  expect(JSON.parse((await host.harness.behavior.runCli(['status', '--json'])).stdout)).toEqual({ management: 'locked' });
  expect(upstream).not.toHaveBeenCalled();
});

it('links the real Guard to the registered narrow policy RPC while preserving config.get', async () => {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'pool-guard-link-'));
  cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }));
  const pool = createFakePluginHost({ pluginId: 'account-pool-balanced', dataDir, sdk: { hosts: { list: async () => [] } } });
  cleanups.push(() => pool.harness.lifecycle.dispose());
  const registrations: Record<string, (input: unknown, context?: unknown) => unknown> = {};
  const register = pool.bb.rpc.register.bind(pool.bb.rpc);
  vi.spyOn(pool.bb.rpc, 'register').mockImplementation(((contract: unknown, handlers: typeof registrations) => {
    Object.assign(registrations, handlers); return register(contract as never, handlers as never);
  }) as typeof pool.bb.rpc.register);
  await createAccountPoolPlugin({ fetch: async () => { throw Error('Unexpected network'); } })(pool.bb);
  await pool.harness.behavior.callRpc('config.set', { vpnGuardEnabled: true });
  const calls: string[] = [];
  const guard = createFakePluginHost({ pluginId: 'vpn-guard', sdk: {
    hosts: { list: async () => [] },
    plugins: { callRpc: async ({ method, input }) => {
      calls.push(method);
      if (!registrations[method]) throw Error('RPC not registered');
      return await registrations[method]!(input, { experimental_caller: { kind: 'plugin', pluginId: 'vpn-guard' } }) as never;
    } },
  } });
  cleanups.push(() => guard.harness.lifecycle.dispose());
  // Load the real Guard source using this test project's dependencies, as in the
  // existing cross-plugin native task fixture. No sibling installation is needed.
  const root = fileURLToPath(new URL('../', import.meta.url));
  await fs.mkdir(path.join(root, 'dist'), { recursive: true });
  const modules = await fs.mkdtemp(path.join(root, 'dist', 'guard-link-'));
  cleanups.push(() => fs.rm(modules, { recursive: true, force: true }));
  const sourceRoot = path.resolve(root, '../vpn-guard');
  const copied = new Set<string>();
  const compile = async (name: string): Promise<void> => {
    if (copied.has(name)) return;
    copied.add(name);
    const source = await fs.readFile(path.join(sourceRoot, name + '.ts'), 'utf8');
    for (const imported of ts.preProcessFile(source).importedFiles) {
      if (imported.fileName.startsWith('./')) await compile(imported.fileName.slice(2).replace(/\.js$/, ''));
    }
    const output = ts.transpileModule(source, { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    } }).outputText;
    await fs.writeFile(path.join(modules, name + '.js'), output);
  };
  await compile('server');
  const { default: guardPlugin } = await import(/* @vite-ignore */ pathToFileURL(path.join(modules, 'server.js')).href);
  await guardPlugin(guard.bb);
  const status = await guard.harness.behavior.callRpc('status', null) as { pool: unknown };
  expect(status.pool).toEqual({ linked: true, vpnPolicyVersion: 2, error: null });
  expect(calls).toContain('vpnPolicy.get');
  const policy = await pool.harness.behavior.callRpc('vpnPolicy.get', null);
  expect(Object.keys(policy as object).sort()).toEqual(['vpnGuardEnabled', 'vpnOnlyProviders', 'vpnPolicyVersion']);
  expect(await pool.harness.behavior.callRpc('config.get', null)).toMatchObject(policy as object);
  expect(() => registrations['vpnPolicy.get']!(null, { experimental_caller: { kind: 'plugin', pluginId: 'untrusted' } })).toThrow();
});

it('compares provider rules inside the write queue and preserves other settings', async () => {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'weekly-'));
  cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }));
  const host = createFakePluginHost({ pluginId: 'pool-test', dataDir, sdk: { hosts: { list: async () => [] } } });
  cleanups.push(() => host.harness.lifecycle.dispose());
  await createAccountPoolPlugin()(host.bb);
  const call = host.harness.behavior.callRpc;
  const rule = { mode: 'fixed', ceiling: 50 };
  const set = (provider: string, expected: unknown, next: unknown) =>
    call('config.set', { weeklyRuleChange: { provider, expected, rule: next } });
  const writes = await Promise.allSettled([set('codex', null, rule), set('codex', null, rule)]);
  expect(writes.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
  await set('claude', null, rule);
  await call('config.set', { switchThreshold: .75 });
  expect(await call('config.get', null)).toMatchObject({ weeklyRules: { codex: rule, claude: rule } });
  await expect(set('cursor', null, rule)).rejects.toThrow();
  await expect(set('codex', null, null)).rejects.toThrow();
  await set('codex', rule, null);
  const config = await call('config.get', null);
  expect(config).toMatchObject({ switchThreshold: .75, weeklyRules: { claude: rule } });
  expect(config).not.toHaveProperty('weeklyRules.codex');
  expect(await host.bb.storage.kv.get('config')).not.toHaveProperty('weeklyRules');
});
