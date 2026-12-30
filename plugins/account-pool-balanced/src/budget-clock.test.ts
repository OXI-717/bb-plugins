import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { codexQuotaFromUsage } from './codex-adapter.js';
import type { AccountQuota, PoolProvider } from './contracts.js';
import { AccountPoolHub } from './hub.js';
import { zaiQuotaFromUsages } from './openai-compatible-usage.js';
import { NUMERIC_BUDGET_PROVIDERS, providerEvidenceFromUsage } from './provider-budget.js';
import { createAccountPoolPlugin } from './server.js';
import { AccountStore, QuotaStore } from './store.js';

const start = 1_900_000_000_000, reset = start + 3_600_000;
const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

const usages: Partial<Record<PoolProvider, unknown>> = {
  claude: { five_hour: { utilization: 20, resets_at: reset }, seven_day: { utilization: 30, resets_at: reset } },
  kimi: { usage: { limit: 100, used: 30, remaining: 70, resetTime: reset }, limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: 100, used: 20, remaining: 80, resetTime: reset } }] },
  'opencode-go': { usage: { rolling: { percent: 20, resetsAt: reset }, weekly: { percent: 30, resetsAt: reset }, monthly: { percent: 40, resetsAt: reset } } },
  cursor: { billingCycleEnd: reset, planUsage: { totalPercentUsed: 40 } },
  neuraldeep: { key: { status: 'ok' }, decision: { can_request: true }, chat: { cooldown_sec: 0, session: { limit: 100, remaining: 75 }, week: { limit: 1000, remaining: 600 } } },
  codex: { rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at: reset / 1000 }, secondary_window: null } },
  zai: { code: 200, success: true, data: { limits: [{ type: 'TOKENS_LIMIT', unit: 6, percentage: 14, nextResetTime: reset }, { type: 'TOKENS_LIMIT', unit: 3, percentage: 1, nextResetTime: reset }] } },
};
function observed(provider: PoolProvider, before: AccountQuota, at: number): AccountQuota {
  if (provider === 'codex') return codexQuotaFromUsage(before.accountId, usages.codex, before, at)!;
  if (provider === 'zai') return zaiQuotaFromUsages(before.accountId, usages.zai, before, at)!;
  return { ...before, observedAt: at, providerBudgetEvidence: providerEvidenceFromUsage(provider, usages[provider], at)! };
}

async function pool(provider: PoolProvider) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'budget-clock-'));
  cleanup.push(() => fs.rm(dataDir, { recursive: true, force: true }));
  const clock = { now: start };
  const upstream = vi.fn<typeof fetch>(async () => { throw new Error('Unexpected upstream call'); });
  const host = createFakePluginHost({ pluginId: 'fixture-pool', dataDir, sdk: { hosts: { list: async () => [{ id: 'fixture-host', name: 'Fixture' }] }, system: { providerStates: async () => ({ providers: [] }) } } });
  cleanup.push(() => host.harness.lifecycle.dispose());
  await host.bb.storage.kv.set('config', { vpnOnlyProviders: [], vpnPolicyVersion: 2 });
  await createAccountPoolPlugin({ fetch: upstream, fetchIpv4: upstream, now: () => clock.now })(host.bb);
  const service = host.harness.behavior.runService('hub');
  cleanup.push(async () => { service.controller.abort(); await service.done; });
  await new Promise(resolve => setImmediate(resolve));
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dataDir, 'plugins', host.bb.pluginId, 'secrets', 'accounts'));
  const account = await accounts.add({ provider, kind: 'api-key', label: 'Synthetic', email: null, accountUuid: null, subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100 }, { kind: 'api-key', apiKey: 'synthetic' });
  const quotas = new QuotaStore(host.bb.storage.database());
  const write = (at: number) => quotas.put(observed(provider, quotas.get(account.id), at));
  write(start);
  const file = path.join(dataDir, 'client.token');
  expect((await host.harness.behavior.runCli(['client', 'add', 'fixture', '--project', 'project-one', '--output', file])).exitCode).toBe(0);
  const token = (await fs.readFile(file, 'utf8')).trim();
  const read = async () => (await host.harness.behavior.fetchHttp('GET', `/budget/${provider}`, { headers: { authorization: `Bearer ${token}` } })).json();
  /** Runs `act` once while a question waits for the permission of the network or for the list of accounts. */
  const during = (wait: 'network' | 'accounts', act: () => void) => {
    if (wait === 'network') vi.spyOn(AccountPoolHub.prototype, 'assertNetworkAllowed').mockImplementationOnce(async () => { await Promise.resolve(); act(); });
    else {
      const list = AccountStore.prototype.list;
      vi.spyOn(AccountStore.prototype, 'list').mockImplementationOnce(async function (this: AccountStore) { const rows = await list.call(this); act(); return rows; });
    }
  };
  return { clock, account, quotas, write, read, during, host, upstream };
}

const providers = ['codex', 'zai', ...NUMERIC_BUDGET_PROVIDERS] as PoolProvider[];
it.each(providers.flatMap(provider => (['network', 'accounts'] as const).map(wait => [provider, wait] as const)))(
  '%s stays ready when a new observation arrives during the wait for the %s', async (provider, wait) => {
    const f = await pool(provider);
    expect(await f.read()).toMatchObject({ observedAt: start, accounts: [{ budgetReady: true }] });
    f.during(wait, () => { f.clock.now += 1_500; f.write(f.clock.now - 500); });
    const answer = await f.read();
    expect(answer).toMatchObject({ accounts: [{ accountId: f.account.id, budgetReady: true, usage: { observedAt: start + 1_000 } }] });
    // The time of the answer is the one that the observations were judged by.
    expect(answer.observedAt).toBe(start + 1_500);
    expect(f.upstream).not.toHaveBeenCalled();
  });

it.each(providers)('%s still refuses an observation from the future', async provider => {
  const f = await pool(provider);
  f.during('network', () => { f.clock.now += 1_500; f.write(f.clock.now + 1); });
  expect(await f.read()).toMatchObject({ observedAt: start + 1_500, accounts: [{ budgetReady: false }] });
  f.clock.now += 1;
  expect(await f.read()).toMatchObject({ accounts: [{ budgetReady: true }] });
});

it('judges a hold by the time after the wait in readiness', async () => {
  const f = await pool('claude');
  f.quotas.put({ ...f.quotas.get(f.account.id), heldUntil: start + 1_000 });
  let hub: AccountPoolHub | undefined;
  vi.spyOn(AccountPoolHub.prototype, 'assertNetworkAllowed').mockImplementationOnce(async function (this: AccountPoolHub) { hub = this; });
  await f.read();
  f.during('accounts', () => { f.clock.now = start + 1_500; });
  expect(await hub!.providerReadiness('claude', null)).toMatchObject({ ready: true, reason: 'ready', checkedAt: start + 1_500 });
});

it('judges a hold by the time after the wait in the status', async () => {
  const f = await pool('claude');
  f.quotas.put({ ...f.quotas.get(f.account.id), heldUntil: start + 1_000 });
  f.during('network', () => { f.clock.now = start + 1_500; });
  const { accounts } = await f.host.harness.behavior.callRpc('status.get', null) as { accounts: Array<{ id: string; status: string }> };
  expect(accounts.find(({ id }) => id === f.account.id)?.status).toBe('ready');
});
