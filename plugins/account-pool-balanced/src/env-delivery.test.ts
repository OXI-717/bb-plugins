import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFakePluginHost, makeThreadResponse, makeTurnFailedEvent } from '@get-bb/plugin-sdk/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BB_WAITS_MS, envContributor } from './env-delivery.js';
import { LATE_REASON, LOST_REASON, MissedSettings } from './lost-turns.js';
import { registerNetworkRetry } from './network-retry.js';
import { HubTokenStore, RoutingStore } from './store.js';

const PLUGIN = 'account-pool-balanced', MISSED = 'pool-missed-settings-v1', T0 = 1_800_000_000_000, SECRET = 'synthetic-key';
const cleanups: (() => Promise<unknown>)[] = [];
beforeEach(() => { vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); vi.useRealTimers(); });

type Row = { type: string; seq: number; createdAt: number; data: Record<string, unknown> };
type Chat = { rows: Row[]; status: string; providerId?: string };
/** Between the end of the wait and the record of the turn. Seen on a busy server: 2.7 and 3.8 seconds. */
const RECORDED_AFTER_MS = 3_000;
const NO_CONTEXT = 'ACP agent "agy-managed" exited (code 70, signal null): This BB thread was started without its Account Pooler context, most likely while Account Pooler was being updated. Nothing was started. Stop the thread, then retry.';

/** A BB that asks for settings, gives up after five seconds and starts the agent all the same. */
async function world(options: { serve?: boolean } = {}) {
  const chats: Record<string, Chat> = {}, calls: string[] = [], state: { eligible: boolean; read?: (id: string) => void } = { eligible: true };
  const thread = (id: string) => makeThreadResponse({ id, providerId: chats[id]!.providerId ?? 'claude-code', status: chats[id]!.status as never, updatedAt: Date.now(), archivedAt: null });
  const fake = createFakePluginHost({ pluginId: PLUGIN, sdk: {
    plugins: { list: async () => ({ plugins: [{ id: PLUGIN, enabled: true }] }) as never },
    threads: { get: async ({ threadId }: { threadId: string }) => { const read = thread(threadId); state.read?.(threadId); return read; }, list: async () => Object.keys(chats).map(thread) as never,
      events: { list: async ({ threadId, types, limit }: { threadId: string; types: string[]; limit: string }) =>
        chats[threadId]!.rows.filter(row => types.includes(row.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)).map(row => ({ threadId, ...row })) as never },
      queue: { list: async () => [] as never },
      stop: async ({ threadId }: { threadId: string }) => { calls.push(`stop ${threadId}`); return { ok: true } as never; },
      retry: async ({ threadId, reason }: { threadId: string; reason: string }) => { calls.push(`retry ${threadId}: ${reason}`); return { ok: true, delivery: 'started' } as never; } } } as never });
  cleanups.push(() => fake.harness.lifecycle.dispose());
  const { kv } = fake.bb.storage, now = () => Date.now();
  await kv.set('pool-pauses-v1', { off: true, pauses: [] });
  const missed = new MissedSettings(kv, now), contribute = envContributor(fake.bb, missed, now);
  const answers = new Map<string | null, () => Promise<never[]>>();
  for (const providerId of ['claude-code', 'acp-agy']) contribute(providerId, async ({ threadId }, timed) => {
    await timed('routing', new Promise(resolve => setTimeout(resolve, 10)));
    await timed('key', (answers.get(threadId) ?? (async () => []))());
    return [{ name: 'TOKEN', value: SECRET, reason: 'synthetic' }];
  });
  await registerNetworkRetry(fake.bb, async () => state.eligible, now, () => 0, undefined, undefined, null, null, missed);
  if (options.serve !== false) { fake.harness.behavior.runService('lost-turn-recovery'); await vi.advanceTimersByTimeAsync(0); }
  const pause = (ms: number) => new Promise<never[]>(resolve => setTimeout(() => resolve([]), ms));
  const ask = (threadId: string | null) => fake.harness.behavior.resolveProviderEnv(threadId !== null && chats[threadId]?.providerId || 'claude-code', { threadId, projectId: 'project', hostId: 'host' } as never);
  const push = (id: string, type: string, data: Record<string, unknown> = {}) => { const { rows } = chats[id]!; rows.push({ type, seq: rows.length + 1, createdAt: Date.now(), data }); };
  /** The turn as BB runs it: first the settings, then the record of the turn. Answers whether the agent had the settings. */
  async function turn(id: string, requestId: string, data: object = {}): Promise<boolean> {
    chats[id] ??= { rows: [], status: 'active' };
    chats[id]!.status = 'active';
    let timer: ReturnType<typeof setTimeout>;
    const given = await Promise.race([ask(id).then(entries => entries.length > 0), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), BB_WAITS_MS); })]);
    clearTimeout(timer!);
    if (!given) await pause(RECORDED_AFTER_MS);
    push(id, 'client/turn/requested', { requestId, ...data });
    // Without the settings the launcher of Antigravity refuses, and BB keeps no record of them.
    if (given || chats[id]!.providerId !== 'acp-agy') push(id, 'provider.env-resolved', { entries: [{ name: 'PATH', source: 'shell' }, ...(given ? [{ name: 'TOKEN', source: { plugin: PLUGIN } }] : [])] });
    return given;
  }
  /** The agent has no sign-in. */
  async function fail(id: string, requestId: string) {
    if (chats[id]!.providerId === 'acp-agy') push(id, 'system/error', { message: 'Command turn.submit failed', detail: NO_CONTEXT });
    else push(id, 'provider/error', { message: 'Provider error', detail: 'Not logged in · Please run /login' });
    chats[id]!.status = 'error';
    await fake.harness.behavior.emitThreadEvent('turn.failed', makeTurnFailedEvent({ threadId: id, requestId, attemptNumber: 1, errorInfo: { category: 'unauthorized', httpStatusCode: null, providerCode: null } }));
  }
  const log = () => fake.harness.inspection.logEntries.map(entry => JSON.stringify(entry)).filter(line => line.includes('Account Pooler settings for'));
  return { fake, kv, chats, calls, state, missed, answers, pause, ask, push, turn, fail, log };
}
type World = Awaited<ReturnType<typeof world>>;
const GIVEN_UP_MS = BB_WAITS_MS + RECORDED_AFTER_MS;
const REPEATED = (id: string) => [`stop ${id}`, `retry ${id}: ${LATE_REASON}`];

describe('a turn whose settings did not reach BB', () => {
  it.each<[string, (w: World) => () => Promise<never[]>]>([
    ['came too late', w => () => w.pause(6_000)],
    ['failed', () => async () => { throw new Error('synthetic failure'); }],
  ])('is repeated once after the chat was released when they %s', async (_name, answer) => {
    const w = await world();
    w.answers.set('chat', answer(w));
    const turn = w.turn('chat', 'request-1');
    await vi.advanceTimersByTimeAsync(GIVEN_UP_MS);
    expect(await turn).toBe(false);
    await vi.advanceTimersByTimeAsync(700);
    await w.fail('chat', 'request-1');
    expect(w.calls).toEqual(REPEATED('chat'));
    // The repeat is late as well.
    const again = w.turn('chat', 'request-2', { retryOfRequestId: 'request-1' });
    await vi.advanceTimersByTimeAsync(GIVEN_UP_MS);
    expect(await again).toBe(false);
    await w.fail('chat', 'request-2');
    expect(w.calls).toHaveLength(2);
  });

  it('is repeated for Antigravity too, whose launcher refuses such a start', async () => {
    const w = await world();
    w.chats.chat = { rows: [], status: 'idle', providerId: 'acp-agy' };
    const before = w.turn('chat', 'request-1');
    await vi.advanceTimersByTimeAsync(20);
    expect(await before).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    w.answers.set('chat', () => w.pause(6_000));
    const turn = w.turn('chat', 'request-2');
    await vi.advanceTimersByTimeAsync(GIVEN_UP_MS);
    expect(await turn).toBe(false);
    await w.fail('chat', 'request-2');
    expect(w.calls).toEqual(REPEATED('chat'));
  });

  it.each([
    ['before Pooler looks at the chat', 0],
    ['while Pooler looks at it', 1],
    ['right before Pooler would stop the chat', 2],
  ])('does not run twice when somebody else repeats it %s', async (_name, reads) => {
    const w = await world();
    w.answers.set('chat', () => w.pause(6_000));
    const turn = w.turn('chat', 'request-1');
    await vi.advanceTimersByTimeAsync(GIVEN_UP_MS);
    await turn;
    let read = 0;
    const theirs = () => { w.chats.chat!.status = 'active'; w.push('chat', 'client/turn/requested', { requestId: 'request-2', retryOfRequestId: 'request-1' }); };
    w.state.read = () => { if (++read === reads) theirs(); };
    if (reads === 0) {
      // The event of the failure arrives after their repeat.
      const { emitThreadEvent } = w.fake.harness.behavior;
      vi.spyOn(w.fake.harness.behavior, 'emitThreadEvent').mockImplementationOnce(((...args: Parameters<typeof emitThreadEvent>) => { theirs(); return emitThreadEvent(...args); }) as never);
    }
    await w.fail('chat', 'request-1');
    expect(w.chats.chat!.status).toBe('active');
    expect(w.calls).toEqual([]);
  });

  it('is told apart for two chats at the same time', async () => {
    const w = await world();
    for (const id of ['first', 'second']) w.answers.set(id, () => w.pause(9_000));
    const ids = ['first', 'second', 'quick'], turns = ids.map(id => w.turn(id, `request-${id}`));
    await vi.advanceTimersByTimeAsync(GIVEN_UP_MS);
    expect(await Promise.all(turns)).toEqual([false, false, true]);
    await Promise.all(ids.map(id => w.fail(id, `request-${id}`)));
    for (const id of ['first', 'second']) expect(w.calls.filter(call => call.includes(id))).toEqual(REPEATED(id));
    expect(w.calls).toHaveLength(4);
  });

  it('stays alone outside the pool, after a stop by a person and when the chat has gone on', async () => {
    const w = await world();
    const ids = ['off', 'stopped', 'next'];
    for (const id of ids) w.answers.set(id, () => w.pause(6_000));
    const turns = ids.map(id => w.turn(id, 'request-1'));
    await vi.advanceTimersByTimeAsync(GIVEN_UP_MS);
    await Promise.all(turns);
    w.state.eligible = false;
    await w.fail('off', 'request-1');
    w.state.eligible = true;
    w.push('stopped', 'system/thread/interrupted');
    await w.fail('stopped', 'request-1');
    // The next turn has its settings, so its failure has another cause.
    w.answers.delete('next');
    const next = w.turn('next', 'request-2');
    await vi.advanceTimersByTimeAsync(20);
    expect(await next).toBe(true);
    await w.fail('next', 'request-2');
    expect(w.calls).toEqual([]);
  });

  it('is found by the next copy of the plugin', async () => {
    const w = await world({ serve: false });
    w.answers.set('chat', () => w.pause(6_000));
    const turn = w.turn('chat', 'request-1');
    await vi.advanceTimersByTimeAsync(GIVEN_UP_MS);
    await turn;
    expect(await w.kv.get(MISSED)).toEqual([{ threadId: 'chat', from: T0, to: T0 + BB_WAITS_MS + 60_000 }]);
    const next = new MissedSettings(w.kv, () => Date.now());
    expect(next.any()).toBe(false);
    await next.open();
    expect(next.of('chat')).toHaveLength(1);
    expect(next.of('other')).toEqual([]);
    w.push('chat', 'provider/error', { message: 'Not logged in' });
    w.chats.chat!.status = 'error';
    w.fake.harness.behavior.runService('lost-turn-recovery');
    await vi.advanceTimersByTimeAsync(0);
    expect(w.calls).toEqual(REPEATED('chat'));
    vi.setSystemTime(T0 + 2 * 60 * 60_000);
    expect(next.of('chat')).toEqual([]);
  });

  it('is repeated also when the note of it cannot be saved', async () => {
    const w = await world();
    w.answers.set('chat', () => w.pause(6_000));
    const set = w.kv.set.bind(w.kv);
    vi.spyOn(w.kv, 'set').mockImplementation(async (key, value) => { if (key === MISSED) throw new Error('disk'); return set(key, value); });
    const turn = w.turn('chat', 'request-1');
    await vi.advanceTimersByTimeAsync(GIVEN_UP_MS);
    await turn;
    await w.fail('chat', 'request-1');
    expect(w.calls).toEqual(REPEATED('chat'));
  });

  it('has a reason of its own', () => expect(LATE_REASON).not.toBe(LOST_REASON));
});

describe('the log of slow settings', () => {
  it('has one line with the steps and no value, from two seconds on', async () => {
    const w = await world();
    w.answers.set('slow', () => w.pause(2_100));
    const asked = [w.ask('quick'), w.ask('slow')];
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all(asked);
    expect(w.log()).toHaveLength(1);
    expect(w.log()[0]).toContain('claude-code: chat slow, given after 2110 ms (routing 10 ms, key 2100 ms).');
    expect(w.log().join()).not.toContain(SECRET);
    expect(w.missed.any()).toBe(false);
  });

  it('names the step that does not end, once, and notes no chat for a model list', async () => {
    const w = await world();
    w.answers.set(null, () => w.pause(40_000));
    const asked = w.ask(null);
    await vi.advanceTimersByTimeAsync(45_000);
    await asked;
    expect(w.log()).toHaveLength(1);
    expect(w.log()[0]).toContain('claude-code: still not given after 30000 ms (routing 10 ms, key not finished).');
    expect(w.missed.any()).toBe(false);
  });
});

describe('the key of a new chat', () => {
  const store = async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'pool-late-key-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const tokens = new HubTokenStore(dir);
    await tokens.forThread('host', 'project', 'known');
    return { dir, tokens };
  };
  /** Every write of a thread file first does this. */
  const beforeKeyFile = (action: () => Promise<void>) => {
    const write = fs.writeFile.bind(fs);
    return vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      if (String(args[0]).includes('thread-tokens-')) await action();
      return write(...args);
    });
  };
  const slowDisk = () => {
    let release = () => {};
    const disk = new Promise<void>(resolve => { release = resolve; });
    return { spy: beforeKeyFile(() => disk), release };
  };

  it('waits one second for a slow disk, holds no other chat up and reaches the file', async () => {
    const { dir, tokens } = await store(), { spy, release } = slowDisk(), given: string[] = [];
    const chats = ['one', 'two', 'three'];
    const asked = chats.map(async chat => { const key = await tokens.forThread('host', 'project', chat); given.push(chat); return key; });
    expect(await tokens.forThread('host', 'project', 'known')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(999);
    expect(given).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const keys = await Promise.all(asked);
    expect(await tokens.authenticateContext(keys[1]!)).toMatchObject({ threadId: 'two' });
    release();
    await tokens.settled();
    spy.mockRestore();
    const restarted = new HubTokenStore(dir);
    for (const [index, chat] of chats.entries()) expect(await restarted.authenticateContext(keys[index]!)).toMatchObject({ threadId: chat });
  });

  it('is given and works when the file cannot be written, and is written at its next use', async () => {
    const { dir, tokens } = await store(), spy = beforeKeyFile(async () => { throw new Error('disk'); });
    const key = await tokens.forThread('host', 'project', 'new');
    await tokens.settled();
    expect(await new HubTokenStore(dir).authenticate(key)).toBeNull();
    spy.mockRestore();
    expect(await tokens.authenticate(key)).toBe('host');
    await tokens.settled();
    expect(await new HubTokenStore(dir).authenticate(key)).toBe('host');
  });

  it('does not come back when it was removed before its file was written', async () => {
    const { dir, tokens } = await store(), { spy, release } = slowDisk();
    const asked = tokens.forThread('host', 'project', 'new');
    await vi.advanceTimersByTimeAsync(1_000);
    const key = await asked, removed = tokens.removeThreads(['new'], tokens.threadKeyMark());
    release();
    await removed;
    await tokens.settled();
    spy.mockRestore();
    expect(await tokens.authenticate(key)).toBeNull();
    expect(await new HubTokenStore(dir).authenticate(key)).toBeNull();
  });
});

describe('the record of a routed chat', () => {
  it('counts at once and is written later when the storage fails', async () => {
    const saved = new Map<string, unknown>([['routed:one', { hostId: 'old-host', routedAt: T0 - 1_000 }]]);
    let broken = true;
    const kv = { get: async (key: string) => saved.get(key), set: async (key: string, value: unknown) => { if (broken) throw new Error('busy'); saved.set(key, value); },
      delete: async (key: string) => { saved.delete(key); }, list: async (prefix = '') => [...saved.keys()].filter(key => key.startsWith(prefix)) };
    const routing = new RoutingStore(kv as never, () => T0), expected = [{ threadId: 'one', hostId: 'host', routedAt: T0 }];
    routing.noteRouted('one', 'host');
    await vi.advanceTimersByTimeAsync(0);
    expect(await routing.listRoutedSince(0)).toEqual(expected);
    broken = false;
    await routing.saveRoutes();
    expect(saved.get('routed:one')).toEqual({ hostId: 'host', routedAt: T0 });
    expect(await routing.listRoutedSince(0)).toEqual(expected);
  });
});
