import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {afterEach, expect, it, vi} from 'vitest';
import {createAccountPoolPlugin} from './server.js';
import {HubTokenStore} from './store.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await fs.rm(dir, {recursive: true, force: true});
});
const MINUTE = 60_000;
const files = async (dir: string) => (await fs.readdir(dir)).filter(name => name.startsWith('thread-tokens-'));
const contents = async (dir: string) => new Map(await Promise.all((await files(dir))
  .map(async name => [name, await fs.readFile(path.join(dir, name), 'utf8')] as const)));

/** Two threads whose keys share a file and a machine key with a file of its own, all used a minute ago. */
async function fixture() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'pool-last-use-'));
  dirs.push(dir);
  const clock = {now: 1_000};
  const store = new HubTokenStore(dir, () => clock.now);
  const byFile = new Map<string, string[]>();
  let pair: string[] | undefined;
  for (let i = 0; !pair; i++) {
    const before = await contents(dir);
    const token = await store.forThread('host-one', 'project-a', `thread-${i}`);
    for (const [name, text] of await contents(dir)) {
      if (text === before.get(name)) continue;
      const same = [...byFile.get(name) ?? [], token];
      byFile.set(name, same);
      if (same.length === 2) pair = same;
    }
  }
  const machine = await store.forHost('host-two');
  for (const token of [...pair, machine]) await store.authenticate(token);
  await store.settled();
  clock.now += MINUTE;
  return {dir, clock, store, pair, machine};
}

/** A disk that keeps every write until it is let go. */
function slowDisk() {
  const real = fs.writeFile;
  let go!: () => void;
  const gate = new Promise<void>(resolve => { go = resolve; });
  const writes = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => { await gate; return real(...args); });
  return {writes, go};
}
const answered = <T>(work: Promise<T>) => Promise.race([work, new Promise<'waits'>(resolve => setTimeout(() => resolve('waits'), 200))]);

it('answers while the last use still waits for the disk, for every key of the file and again for the same key', async () => {
  const {store, pair, machine} = await fixture();
  const disk = slowDisk();
  for (const token of [pair[0]!, pair[1]!, pair[0]!]) expect(await answered(store.authenticate(token))).toBe('host-one');
  expect(await answered(store.authenticate(machine))).toBe('host-two');
  // One write per file, not one per key or request.
  expect(disk.writes).toHaveBeenCalledTimes(2);
  disk.go();
  await store.settled();
});

it('stores the last use of all keys of a file together, about once a minute', async () => {
  const {dir, clock, store, pair} = await fixture();
  const writes = vi.spyOn(fs, 'writeFile');
  for (let second = 0; second < 60; second += 5) {
    for (const token of pair) await store.authenticate(token);
    await store.settled();
    clock.now += 5_000;
  }
  expect(writes.mock.calls.length).toBeLessThanOrEqual(2);
  const stored = [...(await contents(dir)).values()].flatMap(text => JSON.parse(text) as Array<{value: string; lastUsedAt: number}>);
  for (const token of pair) expect(stored.find(item => item.value === token)!.lastUsedAt).toBeGreaterThanOrEqual(1_000 + MINUTE);
});

it.each(['thread', 'machine'] as const)('does not bring a removed %s key back with a write that was under way', async kind => {
  const {dir, store, pair, machine} = await fixture();
  const [token, host] = kind === 'thread' ? [pair[0]!, 'host-one'] : [machine, 'host-two'];
  const disk = slowDisk();
  expect(await answered(store.authenticate(token))).toBe(host);
  const removed = store.remove(host);
  disk.go();
  await removed;
  expect(await store.authenticate(token)).toBeNull();
  await store.settled();
  expect(await new HubTokenStore(dir, () => 200_000).authenticate(token)).toBeNull();
});

it.each([
  ['thread', 'under way'], ['thread', 'asked for during the change'], ['machine', 'under way'], ['machine', 'asked for during the change'],
] as const)('keeps a replaced %s key when a last use was %s', async (kind, state) => {
  const {dir, clock, store, pair, machine} = await fixture();
  const [token, host] = kind === 'thread' ? [pair[0]!, 'host-one'] : [machine, 'host-two'];
  const disk = slowDisk();
  if (state === 'under way') await store.authenticate(token);
  const rotated = store.rotate(host);
  const used = store.authenticate(token);
  disk.go();
  await rotated;
  expect(await used).toBe(host);
  await store.settled();
  const values = async () => [...(await Promise.all((await fs.readdir(dir)).filter(name => name.endsWith('.json'))
    .map(async name => fs.readFile(path.join(dir, name), 'utf8')))).flatMap(text => {
      const parsed = JSON.parse(text) as {value: string; previous: {value: string}[]} | {value: string; previous: {value: string}[]}[];
      return Array.isArray(parsed) ? parsed : [parsed];
    })];
  // On disk the presented key is only the previous one, never again the current one.
  const stored = await values();
  expect(stored.some(item => item.value === token)).toBe(false);
  expect(stored.filter(item => item.previous.some(previous => previous.value === token))).toHaveLength(1);
  // After a restart and the end of the grace period it opens nothing, and its replacement does.
  const replacement = stored.find(item => item.previous.some(previous => previous.value === token))!.value;
  const later = new HubTokenStore(dir, () => clock.now + 365 * 24 * 60 * MINUTE);
  expect(await later.authenticate(token)).toBeNull();
  expect(await later.authenticate(replacement)).toBe(host);
});

it('settles only when a last use that was under way is on disk', async () => {
  const {dir, store, pair, machine} = await fixture();
  const disk = slowDisk();
  await store.authenticate(pair[0]!);
  await store.authenticate(machine);
  expect(await answered(store.settled())).toBe('waits');
  disk.go();
  await store.settled();
  const text = (await Promise.all((await fs.readdir(dir)).map(name => fs.readFile(path.join(dir, name), 'utf8')))).join('');
  expect(text.split(`"lastUsedAt":${1_000 + MINUTE}`)).toHaveLength(3);
});

it('admits a key although its last use cannot be stored, and stores it with the next use', async () => {
  const {dir, store, pair} = await fixture();
  const failing = vi.spyOn(fs, 'writeFile').mockRejectedValue(Object.assign(Error('no space'), {code: 'ENOSPC'}));
  expect(await store.authenticate(pair[0]!)).toBe('host-one');
  await store.settled();
  expect(failing).toHaveBeenCalledTimes(1);
  failing.mockRestore();
  expect(await store.authenticate(pair[0]!)).toBe('host-one');
  await store.settled();
  expect([...(await contents(dir)).values()].join('')).toContain(`"lastUsedAt":${1_000 + MINUTE}`);
});

it('stops the plugin only after a last use that was under way is stored', async () => {
  const host = createFakePluginHost({pluginId: 'account-pool', sdk: {
    hosts: {list: async () => [], get: async () => ({id: 'host-one', status: 'connected'})}} as never});
  await createAccountPoolPlugin({fetch: vi.fn(async () => new Response('{}'))})(host.bb);
  const env = await host.harness.behavior.resolveProviderEnv('codex', {hostId: 'host-one', projectId: 'project-a', threadId: 'thread-one'});
  const used = vi.spyOn(HubTokenStore.prototype, 'settled');
  const token = env.flatMap(({value}) => typeof value === 'string' ? value : []).find(value => /^[A-Za-z0-9_-]{43}$/u.test(value))!;
  expect(token).toBeDefined();
  const disk = slowDisk();
  await host.harness.behavior.fetchHttp('POST', '/native/agy', {headers: {authorization: `Bearer ${token}`}, body: '{}'});
  expect(disk.writes).toHaveBeenCalledTimes(1);
  const stopped = host.harness.lifecycle.dispose();
  expect(await answered(stopped)).toBe('waits');
  expect(used).toHaveBeenCalled();
  disk.go();
  await stopped;
  // What was handed to the disk names this key and its use.
  expect(String(disk.writes.mock.calls[0]![1])).toMatch(new RegExp(`"value":"${token}"[^}]*"lastUsedAt":\\d`));
});
