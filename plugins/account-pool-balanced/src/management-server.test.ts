import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakePluginHost, makeHostResponse } from '@get-bb/plugin-sdk/testing';
import ts from 'typescript';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAccountPoolPlugin } from './server.js';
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
  await createAccountPoolPlugin({ codexResetFetch: publicFetch, fetch: upstream, fetchIpv4: upstream,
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

it('runs pool reads and writes while keeping the update caller checks', async () => {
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
  const run = host.harness.behavior.runCli;
  expect((await run(['egress', 'status', '--json'])).exitCode).toBe(0);
  expect(JSON.parse((await run(['status', '--json'])).stdout)).toMatchObject({ accounts: [] });
  expect(JSON.parse((await run(['native', 'drain-status', '--json'])).stdout)).toEqual({ leases: [] });
  expect((await run(['config', 'set', 'vpnGuardEnabled', 'true'])).exitCode).toBe(0);
  await expect(call('config.get', null)).resolves.toMatchObject({ vpnGuardEnabled: true });
  for (const input of [null, undefined, {}]) {
    await expect(call('provider-usage.v1.listResources', input))
      .resolves.toEqual({ label: 'Account Pooler', resources: [] });
  }
  await expect(call('provider-usage.v1.listResources', [])).rejects.toThrow();
  const operationId = '11111111-1111-4111-8111-111111111111';
  for (const bad of [{mode:'force'}, {mode:'pause',path:'x'}, {}])
    await expect(call('update.start',bad)).rejects.toThrow();
  for (const bad of [null,{operationId:'bad'},{operationId,force:true}])
    await expect(call('update.cancel',bad)).rejects.toThrow();
  await expect(call('update.cancel',{operationId})).rejects.toThrow();
  await expect(call('update.start',{mode:'pause'})).rejects.toThrow();
  const client={experimental_caller:{kind:'client'}};
  const plugin={experimental_caller:{kind:'plugin',pluginId:'vpn-guard'}};
  const unlock={key:'fixture',scope:'manage',ttlSeconds:60};
  expect(await registered['management.unlock']!(unlock,client)).toMatchObject({scope:'manage',token:expect.any(String)});
  expect(()=>registered['management.unlock']!(unlock,plugin)).toThrow();
  for(const method of ['status.get','maintenance.status']){
    const input={token:'obsolete',method,input:null};
    expect(await registered['management.call']!(input,client)).toMatchObject({ok:true,result:expect.any(Object)});
    await expect(registered['management.call']!(input,plugin)).rejects.toThrow();
  }
  await expect(call('management.call',{token:'obsolete',method:'config.set',input:{}})).rejects.toThrow();
  expect(registered['management.lock']!({token:'obsolete'},client)).toBeNull();
  expect(await registered['update.cancel']!({operationId},client)).toEqual({requested:false});
  expect(await registered['update.start']!({mode:'pause'},client)).toEqual({error:'server-unavailable'});
  for(const input of [null,{mode:'drain'}])expect(await call('update.start',input)).toEqual({error:'server-unavailable'});
  expect(upstream).not.toHaveBeenCalled();
});

it('starts with no key file and leaves a previous installation’s key file intact', async () => {
  const dataDir = await resetTestDirectory();
  const keyFile = path.join(dataDir, 'plugins', 'pool-test', 'secrets', 'accounts', 'management', 'operator.env');
  const start = async () => {
    const host = createFakePluginHost({ pluginId: 'pool-test', dataDir, sdk: { hosts: { list: async () => [] } } });
    try {
      await createAccountPoolPlugin()(host.bb);
      const { runCli } = host.harness.behavior;
      expect((await runCli(['account', 'list', '--json'])).exitCode).toBe(0);
    } finally { await host.harness.lifecycle.dispose(); }
  };
  await start();
  await expect(fs.lstat(keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
  await fs.mkdir(path.dirname(keyFile), { recursive: true });
  await fs.symlink('synthetic-missing-target', keyFile);
  await start();
  expect(await fs.readlink(keyFile)).toBe('synthetic-missing-target');
});

it('preserves legacy CLI replies and executes argv without validating the token', async () => {
  const dataDir = await resetTestDirectory();
  const host = createFakePluginHost({ pluginId: 'pool-test', dataDir, sdk: { hosts: { list: async () => [] } } });
  cleanups.push(() => host.harness.lifecycle.dispose());
  await createAccountPoolPlugin()(host.bb);
  const { runCli, callRpc } = host.harness.behavior;
  // BB reads --request-stdin and passes the value in its request body.
  const request = (action: string, input: unknown) =>
    runCli(['management', action, '--request', JSON.stringify(input)]);
  expect(await runCli(['management', '--help'])).toMatchObject({
    exitCode: 0, stdout: expect.stringContaining('deprecated'),
  });

  const output = path.join(dataDir, 'compat.json');
  const unlock = { key: 'synthetic-old-key', scope: 'read', ttlSeconds: 30, output };
  const result = await request('unlock', unlock);
  const compatibilityFile = JSON.parse(await fs.readFile(output, 'utf8'));
  expect(compatibilityFile).toEqual({ token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), scope: 'read', expiresAt: expect.any(Number) });
  expect((await fs.stat(output)).mode & 0o777).toBe(0o600);
  expect(result).toMatchObject({
    exitCode: 0, stdout: JSON.stringify({ issued: true, scope: 'read', expiresAt: compatibilityFile.expiresAt }) + '\n',
  });
  expect(await request('unlock', unlock)).toMatchObject({ exitCode: 1 });
  expect(await request('unlock', { ...unlock, output: path.join(dataDir, 'operator.env') })).toMatchObject({ exitCode: 1 });

  const token = 'arbitrary-obsolete-token';
  expect(await request('lock', { token })).toMatchObject({ exitCode: 0, stdout: 'Management grant revoked.\n' });
  const argv = ['config', 'set', 'vpnGuardEnabled', 'true'];
  expect(await request('execute', { token, argv })).toMatchObject({ exitCode: 0 });
  await expect(callRpc('config.get', null)).resolves.toMatchObject({ vpnGuardEnabled: true });

  const secret = 'synthetic-stdin-api-key';
  const add = await request('execute', { token, argv: ['account', 'add', '--provider', 'claude', '--api-key', secret] });
  expect(add).toMatchObject({ exitCode: 0 });
  const list = await runCli(['account', 'list', '--json']);
  expect(JSON.parse(list.stdout).accounts).toHaveLength(1);
  expect(JSON.stringify({ add, list, logs: host.harness.inspection.logEntries })).not.toContain(secret);

  expect(await request('execute', { token, argv: ['management', 'unlock'] })).toMatchObject({ exitCode: 1 });
  expect(await runCli(['management', 'unlock', '--request', '{"key":"synthetic-old-key"'])).toMatchObject({
    exitCode: 1, stderr: 'Invalid or unavailable private management request.',
  });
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
