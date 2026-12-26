import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse, makeTurnFailedEvent } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { accountPoolConfigSchema, type AccountQuota } from './contracts.js';
import { createHub } from './hub.js';
import { registerNetworkRetry } from './network-retry.js';
import { quotaReason, type QuotaNeed, type QuotaWake } from './quota-wake.js';
import { AccountStore, PoolAffinityStore, QUOTA_MIGRATIONS, QuotaStore } from './store.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-01-05T10:00:00Z');

/** A hub with synthetic Claude accounts. Nothing is ever sent. */
async function pool(config: Record<string, unknown> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-wake-'));
  const host = createFakePluginHost({ pluginId: 'fixture-pool', dataDir: dir });
  cleanups.push(async () => { await host.harness.lifecycle.dispose(); await fs.rm(dir, { recursive: true, force: true }); });
  const clock = { now: NOW };
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, 'secrets'));
  const db = host.bb.storage.database();
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const quotas = new QuotaStore(db, () => clock.now);
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [], fiveHourSwitchThreshold: 0.5, ...config });
  const fetch = vi.fn(async () => Response.json({}));
  const hub = createHub({ route: '/pool', accounts, quotas, affinity: new PoolAffinityStore(db), getSettings: () => settings,
    hubTokens: { authenticate: async () => 'host', list: async () => [] }, now: () => clock.now, fetch, fetchIpv4: fetch });
  cleanups.push(() => hub.stop());
  const add = async (label: string, quota: Partial<AccountQuota>) => {
    const account = await accounts.add({ provider: 'claude', kind: 'api-key', label, email: null, accountUuid: null,
      subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100 }, { kind: 'api-key', apiKey: label });
    quotas.put({ ...quotas.get(account.id), ...quota });
    return account;
  };
  const internal = hub as unknown as { forward: Function; options: { adapters: Map<string, unknown> } };
  const send = async (threadId: string | null = 'thread-one') => {
    const body = JSON.stringify({ model: 'claude-sonnet-fixture', messages: [] });
    const response: Response = await internal.forward(new Request('http://localhost/v1/messages', { method: 'POST', body }),
      new TextEncoder().encode(body), internal.options.adapters.get('claude'), 'host', 'project', threadId);
    return { status: response.status, text: await response.text() };
  };
  const wake = () => hub.quotaAvailableAt(hub.quotaRefusal('thread-one', 'claude')!, clock.now + 6 * HOUR);
  return { hub, add, send, wake, clock, quotas, accounts, fetch };
}

it('names the earliest reset among the accounts of a refused chat', async () => {
  const f = await pool();
  await f.add('later', { fiveHourUtilization: 0.6, fiveHourResetAt: NOW + 3 * HOUR });
  await f.add('sooner', { fiveHourUtilization: 0.5, fiveHourResetAt: NOW + 47 * MINUTE });
  const refused = await f.send();
  expect([refused.status, /POOL_QUOTA_THRESHOLD/.test(refused.text)]).toEqual([403, true]);
  expect(await f.wake()).toBe(NOW + 47 * MINUTE);
  expect(f.fetch).not.toHaveBeenCalled();
});

it('waits for the last of several windows of one account', async () => {
  const f = await pool();
  await f.add('both', { fiveHourUtilization: 0.6, fiveHourResetAt: NOW + HOUR, sevenDayUtilization: 1, sevenDayResetAt: NOW + 4 * HOUR });
  await f.send();
  expect(await f.wake()).toBe(NOW + 4 * HOUR);
});

it('uses the next step of a weekly schedule', async () => {
  const f = await pool({ weeklyRules: { claude: { mode: 'scheduled', ceiling: 50, steps: [{ hoursBeforeReset: 46, ceiling: 80 }] } } });
  await f.add('stepped', { sevenDayUtilization: 0.6, sevenDayResetAt: NOW + 48 * HOUR });
  await f.send();
  expect(await f.wake()).toBe(NOW + 2 * HOUR);
});

it('uses the end of a pause', async () => {
  const f = await pool();
  const account = await f.add('held', { heldUntil: NOW + 25 * MINUTE });
  const need: QuotaNeed = { provider: 'claude', projectId: 'project', family: 'other', exempt: false, accountIds: [account.id] };
  expect(await f.hub.quotaAvailableAt(need, NOW + 6 * HOUR)).toBe(NOW + 25 * MINUTE);
});

it.each([
  ['an unknown reset', { fiveHourUtilization: 0.9, fiveHourResetAt: null }],
  ['a reset beyond the limit', { fiveHourUtilization: 0.9, fiveHourResetAt: NOW + 7 * HOUR }],
  ['a second window without a reset', { fiveHourUtilization: 0.9, fiveHourResetAt: NOW + HOUR, sevenDayUtilization: 1, sevenDayResetAt: null }],
])('knows no moment for %s', async (_name, quota) => {
  const f = await pool();
  await f.add('only', quota);
  await f.send();
  expect(await f.wake()).toBeNull();
});

it('does not count on an account with an error', async () => {
  const f = await pool();
  const account = await f.add('broken', { fiveHourUtilization: 0.9, fiveHourResetAt: NOW + HOUR });
  await f.send();
  f.quotas.put({ ...f.quotas.get(account.id), error: 'synthetic' });
  expect(await f.wake()).toBeNull();
});

it('remembers a refusal per chat and provider for ten minutes only', async () => {
  const f = await pool();
  await f.add('only', { fiveHourUtilization: 0.9, fiveHourResetAt: NOW + HOUR });
  await f.send(null);
  expect(f.hub.quotaRefusal('thread-one', 'claude')).toBeNull();
  await f.send();
  expect(f.hub.quotaRefusal('thread-one', 'claude')).not.toBeNull();
  expect(f.hub.quotaRefusal('thread-one', 'codex')).toBeNull();
  expect(f.hub.quotaRefusal('thread-two', 'claude')).toBeNull();
  f.clock.now += 10 * MINUTE;
  expect(f.hub.quotaRefusal('thread-one', 'claude')).toBeNull();
});

const NEED: QuotaNeed = { provider: 'claude', projectId: 'project', family: 'other', exempt: false, accountIds: ['account'] };
const REFUSAL = '[POOL_QUOTA_THRESHOLD] Synthetic: Pool quota threshold reached. Reset: 2020-01-01T00:00:00.000Z.';
/** How the refusal reaches BB from each kind of client. */
const SHAPES = {
  claude: { category: 'unauthorized', providerCode: null, httpStatusCode: 403 },
  codex: { category: 'connection-failed', providerCode: 'httpConnectionFailed', httpStatusCode: 403 },
  acp: null,
} as const;
type Row = { id: string; sendAt?: number; payload: { kind: string; retryOfTurnRequestId?: string; reason?: string } };

/** BB's queue as far as retries need it: one row per retry chain, a second one is refused. */
async function chat(options: { need?: QuotaNeed | null; at?: number | null; random?: number; providerId?: string } = {}) {
  const state = {
    now: NOW, at: options.at === undefined ? NOW + HOUR : options.at, need: options.need === undefined ? NEED : options.need,
    status: 'error', request: 'request-one', error: REFUSAL, providerId: options.providerId ?? 'claude-code',
    rows: [] as Row[], origin: null as string | null,
  };
  const quota: QuotaWake = {
    refusal: () => state.need,
    availableAt: async (_need, until) => state.at !== null && state.at <= until ? Math.max(state.at, state.now) : null,
  };
  const retry = vi.fn(async (input: { turnRequestId: string; sendAt: number; reason: string }): Promise<unknown> => {
    if (state.rows.some(row => row.payload.retryOfTurnRequestId === input.turnRequestId)) throw Error('retry_already_queued');
    const id = `row-${input.turnRequestId}`;
    state.rows.push({ id, sendAt: input.sendAt, payload: { kind: 'retry', retryOfTurnRequestId: input.turnRequestId, reason: input.reason } });
    return { ok: true, delivery: 'queued', queuedMessageId: id };
  });
  const thread = () => makeThreadResponse({ id: 'thread-one', status: state.status, providerId: state.providerId,
    queuedMessageCount: state.rows.length, originPluginId: state.origin } as never);
  const sdk = { threads: {
    get: async () => thread(),
    queue: { list: async () => state.rows },
    queuedMessages: { delete: async (input: { queuedMessageId: string }) => {
      state.rows = state.rows.filter(row => row.id !== input.queuedMessageId);
      return {};
    } },
    events: { list: async (input: { types: string[] }) => [
      ...(input.types.includes('provider/error') ? [{ threadId: 'thread-one', type: 'provider/error', data: { message: 'Provider error', detail: state.error } }] : []),
      { threadId: 'thread-one', type: 'client/turn/requested', data: { requestId: state.request } }] },
    retry,
  } };
  const register = (bb: Parameters<typeof registerNetworkRetry>[0]) => registerNetworkRetry(bb, async () => true, () => state.now,
    () => options.random ?? 0, undefined, undefined, quota);
  const first = createFakePluginHost({ pluginId: 'account-pool-balanced', sdk: sdk as never });
  let harness = first.harness;
  await register(first.bb);
  cleanups.push(() => harness.lifecycle.dispose());
  return {
    state, retry,
    fail: (shape: keyof typeof SHAPES = 'claude', overrides: Record<string, unknown> = {}) => harness.behavior.emitThreadEvent('turn.failed',
      makeTurnFailedEvent({ threadId: 'thread-one', requestId: state.request, attemptNumber: 1, errorInfo: SHAPES[shape], ...overrides })),
    dispatch: (row = state.rows[0]!, providerId = state.providerId) => harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext({
      thread: { id: 'thread-one' }, requestedExecution: { providerId }, queuedMessages: [{ ...row, threadId: 'thread-one' }] } as never)),
    event: (name: 'thread.active' | 'thread.idle', status: string) => {
      state.status = status;
      return harness.behavior.emitThreadEvent(name, { thread: thread() });
    },
    restart: async () => {
      harness = (await harness.lifecycle.reload(bb => register(bb))).harness;
      const stub = harness.sdk.stub as (name: string, handler: unknown) => void;
      stub('threads.get', sdk.threads.get);
      stub('threads.queue.list', sdk.threads.queue.list);
      stub('threads.queuedMessages.delete', sdk.threads.queuedMessages.delete);
      stub('threads.events.list', sdk.threads.events.list);
      stub('threads.retry', retry);
    },
  };
}

it.each(['claude', 'codex', 'acp'] as const)('queues one retry at the time of the pool, not of the text (%s)', async shape => {
  const f = await chat();
  await Promise.all([f.fail(shape), f.fail(shape)]);
  expect(f.retry).toHaveBeenCalledExactlyOnceWith({ threadId: 'thread-one', turnRequestId: 'request-one',
    sendAt: NOW + HOUR + 15_000, reason: quotaReason(NOW + HOUR) });
});

it('names the reason and the time in both languages within the limit of BB', () => {
  expect(quotaReason(NOW)).toMatch(/Квота пула.*Pool quota.*2026-01-05 10:00 UTC/);
  expect(quotaReason(NOW).length).toBeLessThanOrEqual(200);
});

it('spreads chats that wait for the same reset', async () => {
  const f = await chat({ random: 1 });
  await f.fail();
  expect(f.state.rows[0]!.sendAt).toBe(NOW + HOUR + 135_000);
});

it.each([[4, 1], [5, 0]])('retries a turn four times at most (failed attempt %i)', async (attemptNumber, count) => {
  const f = await chat();
  await f.fail('claude', { attemptNumber });
  expect(f.retry).toHaveBeenCalledTimes(count);
});

it('queues nothing without a known time or a refusal of the pool', async () => {
  for (const f of [await chat({ at: null }), await chat({ at: NOW + 6 * HOUR + 1 }), await chat({ need: null })]) {
    await f.fail();
    expect(f.retry).not.toHaveBeenCalled();
  }
});

it('does not take another error for the refusal that came before it', async () => {
  const f = await chat();
  await f.fail('claude', { errorInfo: { category: 'internal', providerCode: null, httpStatusCode: 500 } });
  f.state.error = 'Synthetic refusal of the provider';
  await f.fail();
  expect(f.retry).not.toHaveBeenCalled();
});

it('checks the pool again before sending and moves the retry instead of failing', async () => {
  const f = await chat();
  await f.fail();
  f.state.now = NOW + HOUR + 15_000;
  f.state.at = NOW + 2 * HOUR;
  expect(await f.dispatch()).toEqual({ action: 'wait', reason: quotaReason(NOW + 2 * HOUR), sendAt: NOW + 2 * HOUR + 15_000 });
  f.state.at = null;
  expect(await f.dispatch()).toMatchObject({ action: 'wait', sendAt: f.state.now + 5 * MINUTE });
  f.state.at = NOW;
  expect(await f.dispatch()).toEqual({ action: 'proceed' });
});

it('does not wake a chat after six hours', async () => {
  const f = await chat();
  await f.fail();
  f.state.now = NOW + 6 * HOUR + 1;
  f.state.at = NOW;
  expect(await f.dispatch()).toMatchObject({ action: 'reject', message: expect.stringMatching(/6 часов.*6 hours/) });
});

const theirs = (reason = 'Provider unavailable'): Row => ({ id: 'theirs', sendAt: NOW + MINUTE,
  payload: { kind: 'retry', retryOfTurnRequestId: 'request-one', reason } });

it('leaves one row when provider-retry was first and holds it until the quota is back', async () => {
  const f = await chat({ providerId: 'codex' });
  f.state.rows.push(theirs());
  await f.fail('codex');
  expect(f.retry).not.toHaveBeenCalled();
  expect(await f.dispatch()).toEqual({ action: 'wait', reason: quotaReason(NOW + HOUR), sendAt: NOW + HOUR + 15_000 });
  f.state.now = NOW + HOUR;
  expect(await f.dispatch()).toEqual({ action: 'proceed' });
});

it('holds the row of provider-retry also when it wins the race for the queue', async () => {
  const f = await chat({ providerId: 'codex' });
  f.retry.mockImplementationOnce(async () => { f.state.rows.push(theirs()); throw Error('retry_already_queued'); });
  await f.fail('codex');
  expect(f.state.rows).toHaveLength(1);
  expect(await f.dispatch()).toMatchObject({ action: 'wait', sendAt: NOW + HOUR + 15_000 });
});

it('stops the futile retries of provider-retry when no time is known', async () => {
  const f = await chat({ providerId: 'codex', at: null });
  f.state.rows.push(theirs());
  await f.fail('codex');
  expect(await f.dispatch()).toMatchObject({ action: 'reject' });
});

it('leaves other retries alone: of provider-retry without a refusal and of a person', async () => {
  const network = await chat({ need: null });
  network.state.rows.push(theirs());
  await network.fail('codex');
  expect(await network.dispatch()).toEqual({ action: 'proceed' });
  const manual = await chat();
  await manual.fail();
  expect(await manual.dispatch({ ...theirs('Retry'), id: 'manual' })).toEqual({ action: 'proceed' });
});

it('does not touch a chat with queued messages of a person', async () => {
  const f = await chat();
  f.state.rows.push({ id: 'message', payload: { kind: 'inline' } });
  await f.fail();
  expect(f.retry).not.toHaveBeenCalled();
});

it.each([['thread.active', 'active'], ['thread.idle', 'idle']] as const)('is removed on %s: new work or a stop', async (name, status) => {
  const f = await chat();
  await f.fail();
  expect(f.state.rows).toHaveLength(1);
  await f.event(name, status);
  expect(f.state.rows).toHaveLength(0);
});

it('is not sent to another provider or after newer work', async () => {
  const f = await chat();
  await f.fail();
  f.state.now = NOW + HOUR;
  expect(await f.dispatch(f.state.rows[0], 'codex')).toMatchObject({ action: 'reject', message: expect.stringContaining('provider changed') });
  f.state.request = 'newer';
  expect(await f.dispatch()).toMatchObject({ action: 'reject', message: expect.stringContaining('newer work') });
});

it('keeps the retry and its check over a restart', async () => {
  const f = await chat();
  await f.fail();
  await f.restart();
  await f.fail();
  expect(f.retry).toHaveBeenCalledTimes(1);
  f.state.need = null;
  expect(await f.dispatch()).toMatchObject({ action: 'wait', reason: quotaReason(NOW + HOUR) });
  f.state.now = NOW + HOUR;
  expect(await f.dispatch()).toEqual({ action: 'proceed' });
});

it.each(['automations', 'workflows'])('leaves %s to its own repeat, but not a person who continues its chat', async originPluginId => {
  const f = await chat();
  await f.fail('claude', { originPluginId });
  const older = await chat();
  older.state.origin = originPluginId;
  await older.fail();
  for (const each of [f, older]) expect(each.retry).not.toHaveBeenCalled();
  older.state.request = 'request-two';
  await older.fail('claude', { originPluginId: null });
  expect(older.retry).toHaveBeenCalledTimes(1);
});

it('leaves autopilot to its own repeat', async () => {
  const f = await chat({ need: { ...NEED, purpose: 'autopilot' } });
  await f.fail();
  expect(f.retry).not.toHaveBeenCalled();
});
