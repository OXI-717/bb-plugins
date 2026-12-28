import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAccountPoolPlugin } from './server.js';
import { HubTokenStore } from './store.js';
import { registerThreadKeyRetention } from './thread-key-retention.js';
import { vpnProof } from './vpn-test-fixture.js';

const HOST = 'host-one', PROJECT = 'project-one';
/** A chat as BB knows it; null stands for one that BB answers 404 for. */
type Chat = { status?: 'idle' | 'active' | 'error'; archivedAt?: number | null; activeBackgroundAgentCount?: number } | null;
const refusal = (status: number, code: string) => Object.assign(new Error('fixture'), { status, code });

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});
async function folder() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-key-retention-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function bbChats() {
  const chats = new Map<string, Chat>();
  const thread = (id: string) => makeThreadResponse({ id, projectId: PROJECT, providerId: 'claude-code', status: 'idle', archivedAt: null, ...chats.get(id) });
  return { chats, thread, get: async ({ threadId }: { threadId: string }): Promise<unknown> => {
    if (chats.get(threadId) === null) throw refusal(404, 'thread_not_found');
    return { ...thread(threadId), environment: { hostId: HOST } };
  } };
}

describe('in the whole plugin', () => {
  async function pool() {
    const dataDir = await folder();
    const bb = bbChats();
    const upstream = { answer: async (): Promise<Response> => Response.json({ id: 'fixture-response' }) };
    const answer = () => upstream.answer();
    const host = createFakePluginHost({ pluginId: 'account-pool', dataDir, sdk: {
      hosts: { list: async () => [makeHostResponse({ id: HOST })], get: async ({ hostId }) => makeHostResponse({ id: hostId }) },
      system: { providerStates: async () => ({ providers: [] }), config: async () => ({ primaryHostId: HOST }) as never },
      plugins: { list: async () => ({ plugins: [{ id: 'account-pool', enabled: true }] }) as never },
      threads: { get: bb.get as never },
    } });
    await host.bb.storage.kv.set('config', { anthropicUpstreamBaseUrl: 'https://model.example', vpnOnlyProviders: [] });
    await createAccountPoolPlugin({ fetch: answer, fetchIpv4: answer, vpnPayload: async at => vpnProof(at, 'connected'), usageUrl: 'data:application/json,{}' })(host.bb);
    const { behavior, lifecycle } = host.harness;
    const service = behavior.runService('hub');
    cleanups.push(async () => { service.controller.abort(); await service.done; await lifecycle.dispose(); });
    vi.spyOn(globalThis, 'fetch').mockImplementation(answer);
    await behavior.callRpc('account.add', { provider: 'claude', source: { kind: 'api-key', apiKey: 'fixture-key' }, label: null, priority: 100 });
    return { ...bb, upstream,
      key: async (threadId: string) => (await behavior.resolveProviderEnv('claude-code', { threadId, projectId: PROJECT, hostId: HOST }))
        .find(entry => entry.name === 'ANTHROPIC_AUTH_TOKEN')!.value as string,
      ask: (key: string) => behavior.fetchHttp('POST', '/v1/messages', {
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-fixture', messages: [] }),
      }),
      /** What BB does to a chat, and the event it sends after that. */
      async change(id: string, chat: Chat, event: 'archived' | 'unarchived' | 'deleted' | 'idle') {
        const before = bb.thread(id);
        bb.chats.set(id, chat);
        await behavior.emitThreadEvent(`thread.${event}`, { thread: chat ? bb.thread(id) : before, ...(event === 'idle' ? { lastAssistantText: null } : {}) } as never);
      } };
  }
  const status = async (response: Promise<Response>) => { const answer = await response; await answer.text(); return answer.status; };

  it('ends the key of an archived chat at once and gives it a new one after its return', async () => {
    const f = await pool();
    const [key, other] = [await f.key('chat'), await f.key('other')];
    for (const token of [key, other]) expect(await status(f.ask(token))).toBe(200);
    await f.change('chat', { archivedAt: 1 }, 'archived');
    expect(await status(f.ask(key))).toBe(401);
    expect(await status(f.ask(other))).toBe(200);
    await f.change('chat', { archivedAt: null }, 'unarchived');
    const next = await f.key('chat');
    expect(next).not.toBe(key);
    expect(await status(f.ask(next))).toBe(200);
    expect(await status(f.ask(key))).toBe(401);
  });

  it('ends the key of a deleted chat', async () => {
    const f = await pool();
    const key = await f.key('chat');
    expect(await status(f.ask(key))).toBe(200);
    await f.change('chat', null, 'deleted');
    expect(await status(f.ask(key))).toBe(401);
  });

  it('lets a turn finish that still runs when its chat is archived', async () => {
    const f = await pool();
    const key = await f.key('chat');
    expect(await status(f.ask(key))).toBe(200);
    await f.change('chat', { archivedAt: 1, status: 'active' }, 'archived');
    expect(await status(f.ask(key))).toBe(200);
    await f.change('chat', { archivedAt: 1, status: 'idle' }, 'idle');
    expect(await status(f.ask(key))).toBe(401);
  });

  it('keeps the key while an answer is open, also after BB has settled the chat', async () => {
    const f = await pool();
    const key = await f.key('chat');
    let end = () => {};
    f.upstream.answer = async () => new Response(new ReadableStream({ start(stream) {
      stream.enqueue(new TextEncoder().encode('{"id":'));
      end = () => { stream.enqueue(new TextEncoder().encode('"fixture"}')); stream.close(); };
    } }), { headers: { 'content-type': 'application/json' } });
    const open = await f.ask(key);
    f.upstream.answer = async () => Response.json({ id: 'fixture-response' });
    await f.change('chat', { archivedAt: 1 }, 'archived');
    expect(await status(f.ask(key))).toBe(200);
    end();
    expect(await open.text()).toBe('{"id":"fixture"}');
    await f.change('chat', { archivedAt: 1 }, 'idle');
    expect(await status(f.ask(key))).toBe(401);
  });
});

describe('on its own', () => {
  async function keys(count: number, dir?: string) {
    const home = dir ?? await folder();
    const bb = bbChats(), clock = { now: 1_000_000 };
    const store = new HubTokenStore(home, () => clock.now);
    await store.initialize();
    const ids = Array.from({ length: count }, (_, i) => `chat-${i}`);
    const tokens = new Map<string, string>();
    for (const id of ids) tokens.set(id, await store.forThread(HOST, PROJECT, id));
    // Nobody waits for the first use of these any more.
    clock.now += 3_600_000;
    const busy = new Set<string>(), returned = vi.fn();
    const get = vi.fn(bb.get), list = vi.fn(async (): Promise<unknown> => [bb.thread('some-chat')]);
    const host = createFakePluginHost({ pluginId: 'account-pool', sdk: { threads: { get: get as never, list: list as never } } });
    registerThreadKeyRetention(host.bb, { tokens: store, busy: id => busy.has(id), returned });
    let disposed = false;
    const dispose = async () => { if (!disposed) { disposed = true; await host.harness.lifecycle.dispose(); } };
    cleanups.push(dispose);
    return { ...bb, dir: home, store, clock, tokens, ids, busy, returned, get, list, dispose,
      event: (name: 'archived' | 'unarchived' | 'deleted' | 'idle', id: string) =>
        host.harness.behavior.emitThreadEvent(`thread.${name}`, { thread: bb.thread(id), ...(name === 'idle' ? { lastAssistantText: null } : {}) } as never),
      /** Which chats still have a key that works, also after a restart. */
      async working() {
        const read = async (reader: HubTokenStore) => (await Promise.all([...tokens].map(async ([id, token]) => await reader.inspectContext(token) ? [id] : []))).flat();
        const restarted = new HubTokenStore(home, () => clock.now);
        await restarted.initialize();
        const now = await read(store);
        expect(await read(restarted)).toEqual(now);
        return now;
      },
      service() {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        const run = host.harness.behavior.runService('thread-key-retention');
        return { stop: async () => { run.controller.abort(); await run.done; } };
      } };
  }
  type Fixture = Awaited<ReturnType<typeof keys>>;
  const sleep = setTimeout;
  /** Lets time pass in small steps, so that the disk can answer in between. */
  async function pass(ms: number, until: () => boolean = () => false) {
    for (let at = 0; at < ms && !until(); at += 250) {
      await vi.advanceTimersByTimeAsync(250);
      await new Promise(resolve => sleep(resolve, 1));
    }
  }

  it('removes the keys of chats that ended long ago in groups after the start, and nothing else', async () => {
    const f = await keys(450);
    const live = f.ids.filter((_, i) => i % 9 === 0);
    f.ids.forEach((id, i) => { if (i % 9) f.chats.set(id, i % 2 ? { archivedAt: 1 } : null); });
    const removals = vi.spyOn(f.store, 'removeThreads');
    let open = 0, most = 0;
    const answer = f.get.getMockImplementation()!;
    f.get.mockImplementation(async input => {
      most = Math.max(most, ++open);
      try { await new Promise(resolve => setImmediate(resolve)); return await answer(input); } finally { open--; }
    });
    const service = f.service();
    await pass(45_000);
    // BB can still go back to the version before.
    expect(f.get).not.toHaveBeenCalled();
    await pass(60_000, () => f.store.threadIds().length === live.length);
    expect(f.get).toHaveBeenCalledTimes(450);
    expect(most).toBe(20);
    expect(removals).toHaveBeenCalledTimes(2);
    expect(await f.working()).toEqual(live);
    await service.stop();
  });

  it('continues after a stop in the middle', async () => {
    const f = await keys(100);
    for (const id of f.ids) f.chats.set(id, { archivedAt: 1 });
    const service = f.service();
    await pass(120_000, () => f.get.mock.calls.length >= 40);
    await service.stop();
    await f.dispose();
    vi.useRealTimers();
    const asked = f.get.mock.calls.length;
    expect(asked).toBeLessThan(100);
    // A key goes only after the answer of BB, and the rest goes with the next start.
    expect((await f.working()).length).toBeGreaterThanOrEqual(100 - asked);
    const next = await keys(0, f.dir);
    for (const id of f.ids) next.chats.set(id, { archivedAt: 1 });
    const again = next.service();
    await pass(120_000, () => !next.store.threadIds().length);
    const restarted = new HubTokenStore(f.dir, () => f.clock.now);
    await restarted.initialize();
    expect(restarted.threadIds()).toEqual([]);
    await again.stop();
  });

  it.each<[string, (f: Fixture) => void]>([
    ['BB does not give the list', f => { f.list.mockRejectedValue(refusal(503, 'unavailable')); }],
    ['the list is empty', f => { f.list.mockResolvedValue([]); }],
    ['the list cannot be read', f => { f.list.mockResolvedValue({ threads: [] }); }],
    ['BB does not answer for the chats', f => { f.get.mockRejectedValue(refusal(503, 'unavailable')); }],
    ['another part of BB is missing', f => { f.get.mockRejectedValue(refusal(404, 'not_found')); }],
    ['the answer does not tell whether the chat is archived', f => { f.get.mockResolvedValue({ status: 'idle' }); }],
  ])('removes nothing when %s, and looks again later', async (_, broken) => {
    const f = await keys(5);
    for (const id of f.ids) f.chats.set(id, null);
    broken(f);
    const service = f.service();
    await pass(90_000);
    expect(f.list).toHaveBeenCalledTimes(1);
    expect(await f.working()).toEqual(f.ids);
    f.list.mockImplementation(async () => [f.thread('some-chat')]);
    f.get.mockImplementation(async () => { throw refusal(404, 'thread_not_found'); });
    await pass(11 * 60_000, () => !f.store.threadIds().length);
    expect(await f.working()).toEqual([]);
    await service.stop();
  });

  it('does not take a chat for ended because it is missing in the list', async () => {
    const f = await keys(3);
    f.chats.set('chat-1', { archivedAt: 1 });
    const service = f.service();
    await pass(90_000);
    expect(await f.working()).toEqual(['chat-0', 'chat-2']);
    await service.stop();
  });

  it('waits for a busy chat and then removes its key without another event', async () => {
    const f = await keys(2);
    f.busy.add('chat-0');
    f.chats.set('chat-0', { archivedAt: 1 });
    await f.event('archived', 'chat-0');
    const service = f.service();
    await pass(30_000);
    expect(await f.working()).toEqual(f.ids);
    f.busy.clear();
    await pass(16_000);
    expect(await f.working()).toEqual(['chat-1']);
    await service.stop();
  });

  it('keeps the key while agents of the chat work in the background, for a day at most', async () => {
    const f = await keys(2);
    f.chats.set('chat-0', { archivedAt: Date.now(), activeBackgroundAgentCount: 1 });
    f.chats.set('chat-1', { archivedAt: Date.now() - 25 * 3_600_000, activeBackgroundAgentCount: 1 });
    await f.event('archived', 'chat-0');
    await f.event('archived', 'chat-1');
    expect(await f.working()).toEqual(['chat-0']);
    f.chats.set('chat-0', { archivedAt: Date.now(), activeBackgroundAgentCount: 0 });
    await f.event('idle', 'chat-0');
    expect(await f.working()).toEqual([]);
  });

  it('keeps the key when the archiving is undone before the turn has ended', async () => {
    const f = await keys(1);
    f.chats.set('chat-0', { archivedAt: 1, status: 'active' });
    await f.event('archived', 'chat-0');
    f.chats.set('chat-0', { archivedAt: null, status: 'active' });
    await f.event('unarchived', 'chat-0');
    f.chats.set('chat-0', { archivedAt: null });
    await f.event('idle', 'chat-0');
    expect(await f.working()).toEqual(['chat-0']);
    expect(f.returned).not.toHaveBeenCalled();
  });

  it('keeps a key that BB has asked for and that no process has used yet', async () => {
    const f = await keys(1);
    f.chats.set('chat-0', { archivedAt: 1 });
    await f.store.forThread(HOST, PROJECT, 'chat-0');
    await f.event('archived', 'chat-0');
    expect(await f.working()).toEqual(['chat-0']);
    await f.store.authenticate(f.tokens.get('chat-0')!);
    await f.event('idle', 'chat-0');
    expect(await f.working()).toEqual([]);
  });

  it.each(['asks for the key again', 'has only returned'])('keeps the key of a chat that %s while BB is being asked', async how => {
    const f = await keys(1);
    let answer = (_: unknown) => {};
    f.get.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const archived = f.event('archived', 'chat-0');
    await vi.waitFor(() => expect(f.get).toHaveBeenCalled());
    if (how === 'has only returned') await f.event('unarchived', 'chat-0');
    else {
      await f.store.forThread(HOST, PROJECT, 'chat-0');
      await f.store.authenticate(f.tokens.get('chat-0')!);
    }
    answer({ ...f.thread('chat-0'), archivedAt: 1 });
    await archived;
    expect(await f.working()).toEqual(['chat-0']);
  });

  it('asks again about an ended chat whose key was given out during the question', async () => {
    const f = await keys(2);
    for (const id of f.ids) f.chats.set(id, { archivedAt: 1 });
    const get = f.get.getMockImplementation()!;
    let go = () => {};
    const held = new Promise<void>(resolve => { go = resolve; });
    f.get.mockImplementation(async input => { await held; return get(input); });
    const archived = f.event('archived', 'chat-0');
    await vi.waitFor(() => expect(f.get).toHaveBeenCalled());
    await f.store.authenticate(await f.store.forThread(HOST, PROJECT, 'chat-0'));
    go();
    await archived;
    expect(await f.working()).toEqual(['chat-0', 'chat-1']);
    await f.event('idle', 'chat-0');
    expect(await f.working()).toEqual(['chat-1']);
  });

  it('keeps the key of a returned chat when an older answer comes after a newer one', async () => {
    const f = await keys(1);
    let answer = (_: unknown) => {};
    f.get.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const archived = f.event('archived', 'chat-0');
    await vi.waitFor(() => expect(f.get).toHaveBeenCalledTimes(1));
    await f.event('unarchived', 'chat-0');
    // The look over all chats asks about the same one meanwhile and learns that it is live.
    const service = f.service();
    await pass(90_000, () => f.get.mock.calls.length > 1);
    await service.stop();
    vi.useRealTimers();
    expect(f.get.mock.calls.length).toBeGreaterThan(1);
    answer({ ...f.thread('chat-0'), archivedAt: 1 });
    await archived;
    expect(await f.working()).toEqual(['chat-0']);
  });

  it('goes on waiting for a chat that was archived while an older question was open', async () => {
    const f = await keys(1);
    let answer = (_: unknown) => {};
    f.get.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const first = f.event('archived', 'chat-0');
    await vi.waitFor(() => expect(f.get).toHaveBeenCalledTimes(1));
    await f.event('unarchived', 'chat-0');
    f.chats.set('chat-0', { archivedAt: 1, status: 'active' });
    await f.event('archived', 'chat-0');
    answer({ ...f.thread('chat-0'), archivedAt: null });
    await first;
    f.chats.set('chat-0', { archivedAt: 1 });
    await f.event('idle', 'chat-0');
    expect(await f.working()).toEqual([]);
  });

  it('reports a chat that returned after its key was removed, also in the middle of the removal', async () => {
    const f = await keys(3);
    for (const id of ['chat-0', 'chat-1']) f.chats.set(id, { archivedAt: 1 });
    await f.event('archived', 'chat-0');
    await f.event('unarchived', 'chat-0');
    const remove = f.store.removeThreads.bind(f.store);
    let go = () => {};
    const held = new Promise<void>(resolve => { go = resolve; });
    const removal = vi.spyOn(f.store, 'removeThreads').mockImplementation(async (...args) => { await held; await remove(...args); });
    const archived = f.event('archived', 'chat-1');
    await vi.waitFor(() => expect(removal).toHaveBeenCalled());
    const back = f.event('unarchived', 'chat-1');
    go();
    await Promise.all([archived, back, f.event('unarchived', 'chat-2')]);
    expect(f.returned.mock.calls.map(([{ id }]) => id)).toEqual(['chat-0', 'chat-1']);
  });

  it('keeps nothing of the removals that are over', async () => {
    setFlagsFromString('--expose-gc');
    const collectGarbage = runInNewContext('gc') as () => void;
    const f = await keys(3), results: WeakRef<object>[] = [];
    f.store.removeThreads = async () => { const result = {}; results.push(new WeakRef(result)); return result as never; };
    for (const id of f.ids) { f.chats.set(id, { archivedAt: 1 }); await f.event('archived', id); }
    await new Promise(resolve => setTimeout(resolve, 20));
    collectGarbage();
    expect(results.map(result => result.deref())).toEqual([undefined, undefined, undefined]);
  });

  it('removes the keys of a chat on all machines, together with files of an older version', async () => {
    const dir = await folder();
    const old = new HubTokenStore(dir, () => 1000);
    const tokens = [await old.forThread(HOST, PROJECT, 'chat'), await old.forThread('host-two', PROJECT, 'chat'), await old.forThread(HOST, PROJECT, 'other')];
    for (const name of (await fs.readdir(dir)).filter(item => item.startsWith('thread-tokens-'))) {
      for (const token of JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as Array<{ hostId: string }>)
        await fs.writeFile(path.join(dir, `hub-thread-token-${token.hostId}.json`), JSON.stringify(token), { mode: 0o600 });
      await fs.unlink(path.join(dir, name));
    }
    const store = new HubTokenStore(dir, () => 2000);
    await store.initialize();
    await store.removeThreads(['chat'], store.threadKeyMark());
    for (const reader of [store, new HubTokenStore(dir, () => 3000)])
      expect(await Promise.all(tokens.map(token => reader.authenticate(token)))).toEqual([null, null, HOST]);
  });
});
