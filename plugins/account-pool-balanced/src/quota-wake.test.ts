import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse, makeTurnFailedEvent } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { accountPoolConfigSchema, type AccountQuota } from './contracts.js';
import { scheduleOpenings } from './account-policy.js';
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
    return { status: response.status, code: response.headers.get('x-bb-pool-error'), text: await response.text() };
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

it('finds an allowed interval that is shorter than the step of the search', async () => {
  const f = await pool();
  const account = await f.add('short', {});
  await f.accounts.setPolicy(account.id, { enabled: true, fiveHourKeep: null, weeklyKeep: null, reserveDrainHours: null,
    schedule: { timeZone: 'UTC', intervals: [{ days: [1], start: '10:01', end: '10:10' }] } });
  const need: QuotaNeed = { provider: 'claude', projectId: 'project', family: 'other', exempt: false, accountIds: [account.id] };
  expect(await f.hub.quotaAvailableAt(need, NOW + 6 * HOUR)).toBe(NOW + MINUTE);
  expect(await f.hub.quotaAvailableAt(need, NOW + 5 * MINUTE, NOW + 5 * MINUTE)).toBe(NOW + 5 * MINUTE);
  expect(await f.hub.quotaAvailableAt(need, NOW + 6 * HOUR, NOW + 10 * MINUTE)).toBeNull();
});

it.each([
  ['Europe/Berlin', '2026-03-29T00:30:30Z', '03:05', '2026-03-29T01:05:00Z'],
  ['Europe/Berlin', '2026-10-25T00:30:00Z', '03:05', '2026-10-25T02:05:00Z'],
  ['Asia/Kolkata', '2026-01-05T10:00:00Z', '16:00', '2026-01-05T10:30:00Z'],
  ['UTC', '2026-01-05T23:50:00Z', '00:10', '2026-01-06T00:10:00Z'],
])('knows when an interval opens in %s, also when the clock changes (%s)', (timeZone, now, start, opens) => {
  expect(scheduleOpenings({ enabled: true, schedule: { timeZone, intervals: [{ days: [0, 1, 2, 3, 4, 5, 6], start, end: '23:59' }] } } as never,
    Date.parse(now))).toEqual([Date.parse(opens)]);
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

/** What the refusal says after its reason. It may hold one date only. */
const said = ({ text }: { text: string }) => JSON.parse(text).error.message.replace(/^.*?Pool quota threshold reached\./, '').trim();
const opens = (at: number) => `Откроется / Opens: ${new Date(at).toISOString()}.`;
const share = (used: number, threshold: number) => `Использовано / used ${used}%, порог / threshold ${threshold}%.`;
const WEEKLY = 'Общее правило / Provider weekly rule.';
const steps = (...hours: number[]) => ({ weeklyRules: { claude: { mode: 'scheduled', ceiling: 50, steps: hours.map((hoursBeforeReset, index) => ({ hoursBeforeReset, ceiling: 80 + index * 15 })) } } });

it.each([false, true])('takes the share, the threshold and the time of a refusal from the account that opens first (listed first: %s)', async first => {
  const f = await pool({ fiveHourSwitchThreshold: 0.9, ...steps(48) });
  // The week opens with the step in two days, the five hours at noon.
  const week = () => f.add('week', { sevenDayUtilization: 0.5, sevenDayResetAt: NOW + 96 * HOUR });
  const session = () => f.add('session', { fiveHourUtilization: 0.93, fiveHourResetAt: NOW + 2 * HOUR, sevenDayUtilization: 0.1, sevenDayResetAt: NOW + 72 * HOUR });
  for (const add of first ? [session, week] : [week, session]) await add();
  const refused = await f.send();
  expect([refused.status, refused.code, said(refused)]).toEqual([403, 'POOL_QUOTA_THRESHOLD', `${share(93, 90)} ${opens(NOW + 2 * HOUR)}`]);
  expect(await f.wake()).toBe(NOW + 2 * HOUR);
});

it('names the next step of a weekly rule when it comes before every reset', async () => {
  const f = await pool({ fiveHourSwitchThreshold: 0.9, ...steps(46) });
  await f.add('session', { fiveHourUtilization: 0.93, fiveHourResetAt: NOW + 4 * HOUR });
  await f.add('week', { sevenDayUtilization: 0.6, sevenDayResetAt: NOW + 48 * HOUR });
  expect(said(await f.send())).toBe(`${share(60, 50)} ${WEEKLY} ${opens(NOW + 2 * HOUR)}`);
});

it('passes over a step that is still too low', async () => {
  const f = await pool(steps(46, 24));
  await f.add('week', { sevenDayUtilization: 0.85, sevenDayResetAt: NOW + 48 * HOUR });
  expect(said(await f.send())).toBe(`${share(85, 50)} ${WEEKLY} ${opens(NOW + 24 * HOUR)}`);
});

it('names the window that keeps one account closed the longest', async () => {
  const f = await pool(steps(46));
  await f.add('both', { fiveHourUtilization: 0.9, fiveHourResetAt: NOW + HOUR, sevenDayUtilization: 0.6, sevenDayResetAt: NOW + 48 * HOUR });
  expect(said(await f.send())).toBe(`${share(60, 50)} ${WEEKLY} ${opens(NOW + 2 * HOUR)}`);
});

it('counts a pause that lasts longer than the window', async () => {
  const f = await pool();
  await f.add('held', { fiveHourUtilization: 0.9, fiveHourResetAt: NOW + HOUR, heldUntil: NOW + 2 * HOUR });
  await f.add('later', { fiveHourUtilization: 0.7, fiveHourResetAt: NOW + 3 * HOUR });
  expect(said(await f.send())).toBe(`${share(90, 50)} ${opens(NOW + 2 * HOUR)}`);
});

it('names the end of the schedule pause when a window resets at night', async () => {
  const f = await pool();
  const account = await f.add('day', { sevenDayUtilization: 1, sevenDayResetAt: NOW + 41 * HOUR });
  await f.accounts.setPolicy(account.id, { enabled: true, fiveHourKeep: null, weeklyKeep: null, reserveDrainHours: null,
    schedule: { timeZone: 'UTC', intervals: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '18:00' }] } });
  const refused = await f.send();
  expect([refused.code, refused.text.includes(opens(NOW + 47 * HOUR))]).toEqual(['POOL_QUOTA_EXHAUSTED', true]);
});

it.each([
  ['after the end of the allowed day', 12 * HOUR, 167 * HOUR],
  ['at the hour of the start on another day', 191 * HOUR, 335 * HOUR],
  ['within the minute of the start on another day', 191 * HOUR + 30_000, 335 * HOUR],
])('names the next allowed day of a schedule when the reset is %s', async (_name, reset, open) => {
  const f = await pool();
  // NOW is a Monday, the only allowed day.
  const account = await f.add('mondays', { fiveHourUtilization: 0.9, fiveHourResetAt: NOW + reset });
  await f.accounts.setPolicy(account.id, { enabled: true, fiveHourKeep: null, weeklyKeep: null, reserveDrainHours: null,
    schedule: { timeZone: 'UTC', intervals: [{ days: [1], start: '09:00', end: '18:00' }] } });
  expect(said(await f.send())).toBe(`${share(90, 50)} ${opens(NOW + open)}`);
});

it('names the moment at which the cap of a reserve has grown enough', async () => {
  const f = await pool();
  const account = await f.add('reserve', { fiveHourUtilization: 0.9, fiveHourResetAt: NOW + HOUR, sevenDayUtilization: 0.7, sevenDayResetAt: NOW + 84 * HOUR });
  await f.accounts.setRole(account.id, 'reserve');
  const at = Date.parse(/Opens: (\S+Z)\./.exec((await f.send()).text)![1]!);
  const need: QuotaNeed = { provider: 'claude', projectId: 'project', family: 'other', exempt: false, accountIds: [account.id] };
  expect(at).toBeGreaterThan(NOW + HOUR);
  expect(at).toBeLessThan(NOW + 84 * HOUR);
  expect(await f.hub.quotaAvailableAt(need, at, at)).toBe(at);
  expect(await f.hub.quotaAvailableAt(need, at - MINUTE, at - MINUTE)).toBeNull();
});

it('takes no time from a denial that names none', async () => {
  const f = await pool();
  await f.add('denied', { fiveHourUtilization: 0.6, fiveHourResetAt: NOW + HOUR, codexUsageEvidence: {
    source: 'usage', observedAt: NOW, allowed: false, limitReached: true, primary: 'present', secondary: 'present' } });
  const { text } = await f.send();
  expect(text).toContain('Opening time unknown.');
  expect(text).not.toContain('Opens:');
});

it('answers at once when the reset is years away', async () => {
  const f = await pool();
  const far = Date.parse('2099-01-01T00:00:00Z');
  await f.add('far', { sevenDayUtilization: 1, sevenDayResetAt: far });
  const read = vi.spyOn(f.quotas, 'get');
  expect((await f.send()).text).toContain(opens(far));
  expect(read.mock.calls.length).toBeLessThan(40);
});

it.each([
  ['an unknown reset', { fiveHourUtilization: 0.9, fiveHourResetAt: null }, 90],
  ['an unknown reset next to a known one', { fiveHourUtilization: 0.9, fiveHourResetAt: NOW + HOUR, sevenDayUtilization: 0.95, sevenDayResetAt: null }, 95],
])('says that the time is unknown for %s', async (_name, quota, used) => {
  const f = await pool({ weeklySwitchThreshold: 0.5 });
  await f.add('only', quota);
  const refused = await f.send();
  expect([refused.status, refused.code, said(refused)]).toEqual([403, 'POOL_QUOTA_THRESHOLD',
    `${share(used, 50)} Когда откроется, неизвестно / Opening time unknown.`]);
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
type Row = { id: string; sendAt?: number; createdAt?: number; waitingOn?: { kind: string; pluginId?: string; reason?: string }; payload: { kind: string; retryOfTurnRequestId?: string; reason?: string } };

/** BB's queue as far as retries need it: one row per retry chain, a second one is refused. */
async function chat(options: { need?: QuotaNeed | null; at?: number | null; random?: number; providerId?: string } = {}) {
  const state = {
    now: NOW, at: options.at === undefined ? NOW + HOUR : options.at, need: options.need === undefined ? NEED : options.need,
    status: 'error', request: 'request-one', error: REFUSAL, providerId: options.providerId ?? 'claude-code',
    rows: [] as Row[], origin: null as string | null, routed: true, closes: Infinity,
  };
  const quota: QuotaWake = {
    refusal: () => state.need,
    availableAt: async (_need, until, from = state.now) => {
      const at = state.at === null ? Infinity : Math.max(state.at, from);
      return at <= until && at < state.closes ? at : null;
    },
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
  const register = (bb: Parameters<typeof registerNetworkRetry>[0]) => registerNetworkRetry(bb, async () => state.routed, () => state.now,
    () => options.random ?? 0, undefined, undefined, quota);
  const first = createFakePluginHost({ pluginId: 'account-pool-balanced', sdk: sdk as never });
  let harness = first.harness;
  await register(first.bb);
  cleanups.push(() => harness.lifecycle.dispose());
  return {
    state, retry,
    fail: (shape: keyof typeof SHAPES = 'claude', overrides: Record<string, unknown> = {}) => harness.behavior.emitThreadEvent('turn.failed',
      makeTurnFailedEvent({ threadId: 'thread-one', requestId: state.request, attemptNumber: 1, errorInfo: SHAPES[shape], ...overrides })),
    /** What the hook answers to a new message (no row yet) or to one that BB looks at again. */
    message: (from: { initiator?: string; originPluginId?: string | null; createdAt?: number }) => harness.registrations.hooks['message.dispatch']!(
      makeMessageDispatchHookContext({ thread: { id: 'thread-one', status: state.status }, requestedExecution: { providerId: state.providerId },
        originPluginId: from.originPluginId ?? null, initiator: from.initiator,
        queuedMessages: from.createdAt === undefined ? [] : [{ id: 'held', threadId: 'thread-one', createdAt: from.createdAt, payload: { kind: 'inline' } }] } as never)),
    rechecks: () => harness.inspection.recheckCount,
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

it.each([[60_000, 15_000], [10_000, 0]])('starts within an allowed interval of %i ms', async (length, after) => {
  const f = await chat({ random: 0.5 });
  f.state.closes = NOW + HOUR + length;
  await f.fail();
  expect(f.state.rows[0]!.sendAt).toBe(NOW + HOUR + after);
  expect(await f.dispatch()).toMatchObject({ action: 'wait', sendAt: NOW + HOUR + after });
  // Nobody retries this turn, so the messages must not miss the interval either.
  const automation = await chat();
  automation.state.closes = NOW + HOUR + length;
  await automation.fail('claude', { originPluginId: 'automations' });
  const { sendAt } = await automation.message({ initiator: 'agent' }) as { sendAt: number };
  automation.state.now = sendAt;
  expect(await automation.message({ initiator: 'agent', createdAt: NOW })).toEqual({ action: 'proceed' });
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

const waiting = (id: string): Row => ({ id, waitingOn: { kind: 'thread-busy' }, payload: { kind: 'inline' } });

it('continues the failed turn first and leaves the waiting queue in its order', async () => {
  const f = await chat();
  f.state.rows.push(waiting('first'), waiting('second'));
  await f.fail();
  expect(f.retry).toHaveBeenCalledTimes(1);
  expect(f.state.rows.map(row => row.id)).toEqual(['first', 'second', 'row-request-one']);
  f.state.now = NOW + HOUR;
  expect(await f.dispatch(f.state.rows[2])).toEqual({ action: 'proceed' });
  // BB takes the retry out of the queue and starts it.
  f.state.rows.pop();
  await f.event('thread.active', 'active');
  expect(f.state.rows.map(row => row.id)).toEqual(['first', 'second']);
});

it('keeps out of a queue where a person already retries, but not where BB only shows an overtaken retry', async () => {
  const manual = await chat();
  manual.state.rows.push(waiting('first'), { ...theirs('Retry'), id: 'manual' });
  await manual.fail();
  expect(manual.retry).not.toHaveBeenCalled();
  const overtaken = await chat();
  overtaken.state.rows.push({ ...theirs(), payload: { ...theirs().payload, retryOfTurnRequestId: 'older' }, waitingOn: { kind: 'superseded' } });
  await overtaken.fail();
  expect(overtaken.retry).toHaveBeenCalledTimes(1);
});

const MACHINES = [{ initiator: 'agent' }, { initiator: 'system' }, { initiator: 'user', originPluginId: 'automations' }];
it.each(MACHINES)('holds what a machine sends behind the retry, so that it is not refused in its turn (%o)', async from => {
  const f = await chat({ random: 1 });
  await f.fail();
  const held = await f.message(from) as { sendAt: number };
  expect(held).toMatchObject({ action: 'wait', reason: quotaReason(NOW + HOUR) });
  expect(held.sendAt).toBeGreaterThan(f.state.rows[0]!.sendAt!);
  // The quota is back, but the failed turn has not started yet.
  f.state.now = held.sendAt;
  expect(await f.message({ ...from, createdAt: NOW })).toMatchObject({ action: 'wait' });
  f.state.rows = [];
  await f.event('thread.active', 'active');
  expect(await f.message({ ...from, createdAt: NOW })).toEqual({ action: 'proceed' });
});

it.each([{ initiator: 'user' }, { initiator: 'user', originPluginId: 'scheduled-send' }, {}])('never holds a message of a person (%o)', async from => {
  const f = await chat();
  await f.fail();
  expect(await f.message(from)).toEqual({ action: 'proceed' });
});

it('does not hold a chat that no longer goes through the pool', async () => {
  const f = await chat();
  await f.fail();
  f.state.routed = false;
  expect(await f.message({ initiator: 'agent' })).toEqual({ action: 'proceed' });
});

it('keeps the order of held messages, also when the quota comes later than expected', async () => {
  const f = await chat();
  await f.fail();
  const times = async () => {
    const list: number[] = [];
    for (const createdAt of [NOW, NOW + 1_000, NOW + HOUR / 2]) list.push((await f.message({ initiator: 'agent', createdAt }) as { sendAt: number }).sendAt);
    return list;
  };
  const before = await times();
  expect([...before].sort((left, right) => left - right)).toEqual(before);
  expect(new Set(before).size).toBe(3);
  f.state.at = NOW + 2 * HOUR;
  const after = await times();
  expect([...after].sort((left, right) => left - right)).toEqual(after);
  expect(after[0]).toBeGreaterThan(NOW + 2 * HOUR);
});

it.each([20_000, 190_000, 400_000, 600_000])('keeps the order of held messages in an allowed interval of %i ms', async length => {
  const f = await chat();
  f.state.closes = NOW + HOUR + length;
  await f.fail('claude', { originPluginId: 'automations' });
  const times: number[] = [];
  for (const createdAt of [NOW, NOW + 33 * MINUTE + 20_000, NOW + 59 * MINUTE])
    times.push((await f.message({ initiator: 'agent', createdAt }) as { sendAt: number }).sendAt);
  expect([...times].sort((left, right) => left - right)).toEqual(times);
  expect(times.at(-1)).toBeLessThan(f.state.closes);
});

it('lets the messages go when the quota is back and nobody retries the failed turn', async () => {
  const f = await chat();
  await f.fail('claude', { originPluginId: 'automations' });
  expect(f.retry).not.toHaveBeenCalled();
  expect(await f.message({ initiator: 'agent' })).toMatchObject({ action: 'wait' });
  f.state.now = NOW + HOUR;
  expect(await f.message({ initiator: 'agent', createdAt: NOW })).toEqual({ action: 'proceed' });
});

it('holds nothing without a known time, after six hours or without a refusal for quota', async () => {
  const unknown = await chat({ at: null });
  await unknown.fail();
  expect(await unknown.message({ initiator: 'agent' })).toEqual({ action: 'proceed' });
  const other = await chat({ need: null });
  await other.fail();
  expect(await other.message({ initiator: 'agent' })).toEqual({ action: 'proceed' });
  const late = await chat();
  await late.fail();
  late.state.now = NOW + 6 * HOUR + 1;
  expect(await late.message({ initiator: 'agent', createdAt: NOW })).toEqual({ action: 'proceed' });
});

it('moves the retry to a refused message of a person and keeps holding the rest', async () => {
  const f = await chat();
  await f.fail();
  f.state.rows.unshift({ id: 'held', waitingOn: { kind: 'plugin', pluginId: 'account-pool-balanced', reason: quotaReason(NOW + HOUR) }, payload: { kind: 'inline' } });
  expect(await f.message({ initiator: 'user' })).toEqual({ action: 'proceed' });
  f.state.request = 'request-two';
  await f.event('thread.active', 'active');
  f.state.status = 'error';
  await f.fail();
  expect(f.retry).toHaveBeenLastCalledWith(expect.objectContaining({ turnRequestId: 'request-two' }));
  expect(f.state.rows.map(row => row.id)).toEqual(['held', 'row-request-two']);
  expect(await f.message({ initiator: 'agent', createdAt: NOW })).toMatchObject({ action: 'wait' });
});

it('waits for the decision about a turn that failed a moment ago', async () => {
  const f = await chat();
  const failed = f.fail();
  expect(await f.message({ initiator: 'system' })).toMatchObject({ action: 'wait', sendAt: NOW + 5_000 });
  await failed;
});

it('wakes held messages as soon as the chat works again, and only then', async () => {
  const f = await chat();
  await f.fail();
  f.state.rows = [waiting('first')];
  await f.event('thread.idle', 'idle');
  expect(f.rechecks()).toBe(0);
  f.state.rows.push({ id: 'held', waitingOn: { kind: 'plugin', pluginId: 'account-pool-balanced', reason: quotaReason(NOW + HOUR) }, payload: { kind: 'inline' } });
  await f.event('thread.idle', 'idle');
  expect(f.rechecks()).toBe(1);
});

it('keeps a retry that BB shows as overtaken: its message was never delivered', async () => {
  const f = await chat();
  await f.fail();
  f.state.rows[0]!.waitingOn = { kind: 'superseded' };
  await f.event('thread.active', 'active');
  expect(f.state.rows).toHaveLength(1);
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
  expect(await f.message({ initiator: 'agent', createdAt: NOW })).toMatchObject({ action: 'wait', reason: quotaReason(NOW + HOUR) });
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
