import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse, makeTurnFailedEvent } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { LOST_REASON } from './lost-turns.js';
import { registerNetworkRetry } from './network-retry.js';

const PLUGIN = 'account-pool-balanced', PAUSES = 'pool-pauses-v1', CLAIMS = 'network-retry-claims-v1';
const T0 = 10_000_000, SECOND = 1_000, MINUTE = 60_000;
const AGY = 'ACP agent "agy" exited unexpectedly (code 1): This BB thread was started without its Account Pooler context.';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

type Row = { type: string; seq: number; createdAt: number; data: Record<string, unknown> };
const request = (seq: number, createdAt: number, data: object = {}): Row => ({ type: 'client/turn/requested', seq, createdAt, data: { requestId: `request-${seq}`, ...data } });
const launch = (seq: number, createdAt: number, ...plugins: string[]): Row => ({ type: 'provider.env-resolved', seq, createdAt,
  data: { entries: [{ name: 'PATH', source: 'shell', value: 'x' }, ...plugins.map(plugin => ({ name: 'BASE_URL', source: { plugin }, value: { masked: true } }))] } });
const failed = (seq: number, createdAt: number, message = 'Not logged in', type = 'provider/error'): Row => ({ type, seq, createdAt, data: { message } });

/** Synthetic chats that survive a reload of the plugin, as they do in BB. */
function world(chats: Record<string, { rows: Row[]; providerId?: string; status?: string; updatedAt?: number; archivedAt?: number; originPluginId?: string; queue?: object[] }>) {
  const clock = { now: T0 }, kv = new Map<string, unknown>(), log: string[] = [], calls: string[] = [];
  const state = { enabled: true, eligible: true };
  const thread = (id: string) => makeThreadResponse({ id, providerId: chats[id]!.providerId ?? 'claude-code', status: (chats[id]!.status ?? 'error') as never,
    updatedAt: chats[id]!.updatedAt ?? chats[id]!.rows.at(-1)!.createdAt, archivedAt: chats[id]!.archivedAt ?? null, originPluginId: chats[id]!.originPluginId ?? null });
  const retry = vi.fn(async ({ threadId }: { threadId: string }) => { calls.push(`retry ${threadId}`); return { ok: true, delivery: 'started' } as never; });
  const stop = vi.fn(async ({ threadId }: { threadId: string }) => { calls.push(`stop ${threadId}`); return { ok: true } as never; });
  const remove = vi.fn(async ({ queuedMessageId }: { queuedMessageId: string }) => { calls.push(`delete ${queuedMessageId}`); return { ok: true } as never; });
  const eligible = vi.fn(async (_id: string, _provider: string, _lost?: boolean) => state.eligible);
  /** One copy of the plugin, from its start until `unload`. */
  async function load() {
    const fake = createFakePluginHost({ pluginId: PLUGIN, sdk: {
      plugins: { list: async () => ({ plugins: [{ id: PLUGIN, enabled: state.enabled }] }) as never },
      threads: { get: async ({ threadId }: { threadId: string }) => thread(threadId), list: async () => Object.keys(chats).map(thread) as never,
        events: { list: async ({ threadId, types, limit }: { threadId: string; types: string[]; limit: string }) =>
          chats[threadId]!.rows.filter(row => types.includes(row.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)).map(row => ({ threadId, ...row })) as never },
        queue: { list: async ({ threadId }: { threadId: string }) => (chats[threadId]!.queue ?? []) as never },
        queuedMessages: { delete: remove }, stop, retry } } as never });
    for (const [key, value] of kv) if (value !== undefined) await fake.bb.storage.kv.set(key, value as never);
    // Registered first, so it runs after the hooks of the plugin.
    fake.bb.onDispose(async () => { for (const key of [PAUSES, CLAIMS]) kv.set(key, await fake.bb.storage.kv.get(key)); });
    await registerNetworkRetry(fake.bb, eligible, () => clock.now, () => 0);
    let live = true;
    const unload = async () => {
      if (!live) return;
      live = false;
      await fake.harness.lifecycle.dispose();
      log.push(...fake.harness.inspection.logEntries.map(entry => JSON.stringify(entry)));
    };
    cleanups.push(unload);
    fake.harness.behavior.runService('lost-turn-recovery');
    await new Promise(resolve => setTimeout(resolve, 20));
    const fail = (threadId: string, requestId: string, overrides: object = {}) => fake.harness.behavior.emitThreadEvent('turn.failed',
      makeTurnFailedEvent({ threadId, requestId, attemptNumber: 1, errorInfo: { category: 'unauthorized', httpStatusCode: null, providerCode: null }, ...overrides }));
    return { fake, unload, fail };
  }
  /** Unloads at T0 and serves again three seconds later. */
  async function update() {
    clock.now = T0 - MINUTE * 5;
    kv.set(PAUSES, { pauses: [] });
    const before = await load();
    clock.now = T0;
    await before.unload();
    retry.mockClear(); stop.mockClear(); calls.length = 0;
    clock.now = T0 + 3 * SECOND;
    return load();
  }
  return { clock, kv, log, calls, state, chats, retry, stop, remove, eligible, load, update };
}
const inPause = T0 + SECOND, lostRows = () => [request(1, inPause), launch(2, inPause + 200), failed(3, inPause + 400)];

it('repeats a turn that started without the pool during an update, once, after it released the chat', async () => {
  const w = world({ lost: { rows: lostRows() } });
  const { unload } = await w.update();
  expect(w.calls).toEqual(['stop lost', 'retry lost']);
  expect(w.retry).toHaveBeenCalledExactlyOnceWith({ threadId: 'lost', turnRequestId: 'request-1', reason: LOST_REASON });
  await unload();
  expect(w.log.join()).toMatch(/Чат lost: ход начался без пула.*\/ Chat lost: its turn started without the pool/);
});

it.each([
  ['Claude Code', 'claude-code', lostRows()],
  ['Codex', 'codex', lostRows()],
  ['Antigravity, launch refused', 'acp-agy', [launch(1, T0 - MINUTE, PLUGIN), request(2, inPause), failed(3, inPause + 900, AGY, 'system/error')]],
  ['Grok, launch refused', 'acp-grok', [request(1, inPause), failed(2, inPause + 900, 'exited unexpectedly (code 1): Pool transport configuration refused.')]],
  ['Cursor, launch refused', 'acp-oxi-cursor', [request(1, inPause), failed(2, inPause + 900, '[CURSOR_USAGE_UNAVAILABLE] Cursor subscription check unavailable.')]],
  ['Cursor, launch refused after turns through the pool', 'acp-oxi-cursor', [launch(1, T0 - MINUTE, PLUGIN), request(2, inPause), failed(3, inPause + 900, '[CURSOR_USAGE_UNAVAILABLE] Cursor subscription check unavailable. This BB thread was started without its Account Pooler context.')]],
  ['a turn that waited for the agent until the pause', 'claude-code', [launch(1, T0 - 3 * MINUTE), request(2, T0 - MINUTE), { type: 'turn/started', seq: 3, createdAt: inPause, data: {} }, failed(4, inPause + 100)]],
  ['a second turn with the same missing settings', 'claude-code', [request(1, inPause), launch(2, inPause + 100), failed(3, inPause + 200), request(4, inPause + 500), failed(5, inPause + 600)]],
  ['a turn whose machine was being prepared when the pause began', 'claude-code', [request(1, T0 - MINUTE), launch(2, inPause), failed(3, inPause + 100)]],
])('recognises a lost turn: %s', async (_name, providerId, rows) => {
  const w = world({ chat: { rows, providerId } });
  await w.update();
  expect(w.calls).toEqual(['stop chat', 'retry chat']);
});

it.each([
  ['an old failure', { rows: [request(1, T0 - 2 * MINUTE), launch(2, T0 - 2 * MINUTE + 100), failed(3, T0 - 2 * MINUTE + 200)], updatedAt: T0 + SECOND }],
  ['a sign-in that failed through the pool', { rows: [request(1, inPause), launch(2, inPause + 100, PLUGIN), failed(3, inPause + 200)] }],
  ['a failure with the unchanged settings of the pool', { rows: [launch(1, T0 - MINUTE, PLUGIN), request(2, inPause), failed(3, inPause + 200)] }],
  ['a turn that started before the pause and failed in it', { rows: [request(1, T0 - MINUTE), launch(2, T0 - 50 * SECOND, PLUGIN), failed(3, inPause)] }],
  ['a turn without the pool that started before the pause', { rows: [request(1, T0 - MINUTE), launch(2, T0 - 50 * SECOND), failed(3, inPause)] }],
  ['a long turn of an agent that had no pool settings before', { rows: [launch(1, T0 - 4 * MINUTE), request(2, T0 - 3 * MINUTE), { type: 'turn/started', seq: 3, createdAt: T0 - 3 * MINUTE + 100, data: {} }, failed(4, inPause)] }],
  ['a Cursor check that failed through the pool', { rows: [launch(1, T0 - MINUTE, PLUGIN), request(2, inPause), failed(3, inPause + 900, '[CURSOR_USAGE_UNAVAILABLE] Cursor subscription check unavailable.')], providerId: 'acp-oxi-cursor' }],
  ['a chat that a person has stopped', { rows: lostRows(), status: 'idle' }],
  ['a stop on record', { rows: [...lostRows(), { type: 'system/thread/interrupted', seq: 4, createdAt: inPause + 500, data: {} }] }],
  ['a chat that has gone on', { rows: [...lostRows(), request(4, T0 + 2 * SECOND)], status: 'active' }],
  ['an archived chat', { rows: lostRows(), archivedAt: 1 }],
  ['a chat that someone repeats already', { rows: lostRows(), queue: [makeQueueEntry({ id: 'theirs', payload: { kind: 'retry', reason: 'Manual', retryOfTurnRequestId: 'request-1', attempt: 2 } } as never)] }],
  ['an automation that repeats its own work', { rows: lostRows(), originPluginId: 'automations' }],
])('leaves alone %s', async (_name, chat) => {
  const w = world({ chat });
  await w.update();
  expect(w.calls).toEqual([]);
});

it('repeats what a person wrote into the chat of an automation', async () => {
  const w = world({ chat: { rows: [request(1, inPause, { originPluginId: null }), launch(2, inPause + 1), failed(3, inPause + 2)], originPluginId: 'automations' } });
  await w.update();
  expect(w.retry).toHaveBeenCalledTimes(1);
});

it('does not repeat where the pool is off, bypassed or has no account', async () => {
  const w = world({ lost: { rows: lostRows() } });
  w.state.eligible = false;
  await w.update();
  expect(w.calls).toEqual([]);
  expect(w.eligible).toHaveBeenLastCalledWith('lost', 'claude-code', true);
});

it('does not repeat the same turn after a second update, even if its repeat was lost too', async () => {
  const w = world({ lost: { rows: lostRows() } });
  const second = await w.update();
  w.clock.now = T0 + 10 * SECOND;
  await second.unload();
  w.chats.lost!.rows.push(request(4, w.clock.now + 100, { retryOfRequestId: 'request-1', retryAttempt: 2 }), launch(5, w.clock.now + 200), failed(6, w.clock.now + 300));
  w.clock.now += 3 * SECOND;
  await w.load();
  expect(w.retry).toHaveBeenCalledTimes(1);
});

it('still finds the turn after an update that began before the search was over', async () => {
  const w = world({ lost: { rows: lostRows() } });
  w.eligible.mockRejectedValueOnce(new Error('busy'));
  const second = await w.update();
  expect(w.calls).toEqual([]);
  w.clock.now = T0 + MINUTE;
  await second.unload();
  w.clock.now += 3 * SECOND;
  await w.load();
  expect(w.calls).toEqual(['stop lost', 'retry lost']);
});

it('repeats a turn of the pause that fails only after the update, and no later turn', async () => {
  const w = world({ slow: { rows: [request(1, inPause), launch(2, T0 + 5 * SECOND)], status: 'active' } });
  const { fail } = await w.update();
  expect(w.calls).toEqual([]);
  w.clock.now = T0 + 20 * SECOND;
  w.chats.slow!.status = 'error';
  w.chats.slow!.rows.push(failed(3, w.clock.now));
  await fail('slow', 'request-1');
  await fail('slow', 'request-1');
  expect(w.calls).toEqual(['stop slow', 'retry slow']);
  w.chats.slow!.rows.push(request(4, T0 + 25 * SECOND), launch(5, T0 + 26 * SECOND), failed(6, T0 + 27 * SECOND));
  await fail('slow', 'request-4');
  expect(w.retry).toHaveBeenCalledTimes(1);
});

it('replaces the repeat that the provider-retry plugin has queued for the same turn', async () => {
  const queue = [makeQueueEntry({ id: 'foreign', payload: { kind: 'retry', reason: 'Provider unavailable', retryOfTurnRequestId: 'request-1', attempt: 2 } } as never)];
  const w = world({ lost: { rows: [request(1, inPause), failed(2, inPause + 900, AGY)], providerId: 'acp-agy', queue } });
  await w.update();
  expect(w.calls).toEqual(['delete foreign', 'stop lost', 'retry lost']);
});

it('makes no second attempt of its own when the repeat could not be confirmed', async () => {
  const w = world({ lost: { rows: lostRows() } });
  w.retry.mockRejectedValue(new Error('private'));
  const second = await w.update();
  w.clock.now = T0 + MINUTE;
  await second.unload();
  w.clock.now += SECOND;
  await w.load();
  expect(w.retry).toHaveBeenCalledTimes(1);
  expect(w.log.join()).toMatch(/повтор не подтверждён.*\/ .*the repeat is not confirmed/);
  expect(w.log.join()).not.toContain('private');
});

it('takes the time while the plugin was switched off for a choice, not for a pause', async () => {
  const w = world({ lost: { rows: [request(1, T0 + SECOND), launch(2, T0 + 1_200), failed(3, T0 + 1_400)] } });
  w.kv.set(PAUSES, { pauses: [] });
  const before = await w.load();
  w.retry.mockClear(); w.calls.length = 0;
  w.state.enabled = false;
  await before.unload();
  expect(w.kv.get(PAUSES)).toMatchObject({ off: true });
  w.state.enabled = true;
  w.clock.now = T0 + 30 * SECOND;
  await w.load();
  expect(w.calls).toEqual([]);
});

it('looks one minute back when the copy before left no mark, and not at an absence of many minutes', async () => {
  const w = world({ lost: { rows: lostRows() } });
  w.clock.now = T0 + 30 * SECOND;
  await (await w.load()).unload();
  expect(w.calls).toEqual(['stop lost', 'retry lost']);
  const long = world({ lost: { rows: lostRows() } });
  long.kv.set(PAUSES, { pauses: [{ from: T0 }] });
  long.clock.now = T0 + 11 * MINUTE;
  await long.load();
  expect(long.calls).toEqual([]);
});

it('lets its queued repeat through while the turn is still the last one', async () => {
  const w = world({ lost: { rows: lostRows() } });
  w.retry.mockResolvedValue({ ok: true, delivery: 'queued', queuedMessageId: 'mine' } as never);
  const { fake } = await w.update();
  const entry = makeQueueEntry({ id: 'mine', payload: { kind: 'retry', reason: LOST_REASON, retryOfTurnRequestId: 'request-1', attempt: 2 } } as never);
  w.chats.lost!.queue = [entry];
  const ask = () => fake.harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext({ thread: makeThreadResponse({ id: 'lost', status: 'error' }),
    requestedExecution: { providerId: 'claude-code' }, queuedMessages: [entry] } as never));
  expect(await ask()).toMatchObject({ action: 'proceed' });
  w.chats.lost!.rows.push(request(4, T0 + MINUTE));
  expect(await ask()).toMatchObject({ action: 'reject' });
  await fake.harness.behavior.emitThreadEvent('thread.active', { thread: makeThreadResponse({ id: 'lost', status: 'active' }) } as never);
  expect(w.calls).toContain('delete mine');
  expect(await fake.bb.storage.kv.get(CLAIMS)).toMatchObject([{ threadId: 'lost', lost: expect.any(Number) }]);
});

it('does not stop a chat that a person resumes while its turn is being checked', async () => {
  for (const change of ['status', 'request']) {
    const w = world({ lost: { rows: lostRows() } });
    w.eligible.mockImplementationOnce(async () => {
      if (change === 'status') w.chats.lost!.status = 'active';
      else w.chats.lost!.rows.push(request(4, T0 + 3 * SECOND));
      return true;
    });
    await w.update();
    expect(w.calls).toEqual([]);
  }
});

it('holds back a new turn while it releases the chat, but not its own repeat', async () => {
  const w = world({ lost: { rows: [request(1, inPause), launch(2, T0 + 5 * SECOND)], status: 'active' } });
  const { fake, fail } = await w.update();
  w.chats.lost!.status = 'error';
  w.chats.lost!.rows.push(failed(3, T0 + 6 * SECOND));
  const ask = async () => (await fake.harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext({ attempt: 'start-turn',
    thread: makeThreadResponse({ id: 'lost', status: 'error' }), requestedExecution: { providerId: 'claude-code' }, queuedMessages: [] } as never)) as { action: string }).action;
  const seen: string[] = [];
  w.stop.mockImplementationOnce(async () => { seen.push(await ask()); return { ok: true } as never; });
  w.retry.mockImplementationOnce(async () => { seen.push(await ask()); return { ok: true, delivery: 'started' } as never; });
  await fail('lost', 'request-1');
  expect(seen).toEqual(['wait', 'proceed']);
});
