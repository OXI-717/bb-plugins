import {createHash} from 'node:crypto';
import {mkdtemp, readFile, readdir, rm, stat, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {ZodError} from 'zod';
import {HubTokenStore} from './store.js';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, {recursive: true, force: true}); });
async function folder() {
  const dir = await mkdtemp(path.join(tmpdir(), 'pool-thread-files-'));
  dirs.push(dir);
  return dir;
}
const legacyFiles = async (dir: string) => (await readdir(dir)).filter(name => name.startsWith('hub-thread-token-'));
/** Puts the shared files back into the one-per-thread form of versions before 0.4.158. */
async function toLegacy(dir: string) {
  for (const name of (await readdir(dir)).filter(item => item.startsWith('thread-tokens-'))) {
    for (const token of JSON.parse(await readFile(path.join(dir, name), 'utf8')) as Array<{hostId: string}>)
      await writeFile(path.join(dir, `hub-thread-token-${token.hostId}.json`), JSON.stringify(token), {mode: 0o600});
    await unlink(path.join(dir, name));
  }
}

it('keeps at most 16 files for any number of threads and loses no key written at the same time', async () => {
  const dir = await folder();
  const store = new HubTokenStore(dir, () => 1000);
  const tokens = await Promise.all(Array.from({length: 300}, (_, i) => store.forThread(i % 2 ? 'host-one' : 'host-two', 'project-a', `thread-${i}`)));
  await Promise.all(tokens.map(token => store.authenticate(token)));
  await store.settled();
  const names = await readdir(dir);
  expect(names).toHaveLength(18);
  for (const name of names) expect((await stat(path.join(dir, name))).mode & 0o777).toBe(0o600);
  const restart = new HubTokenStore(dir, () => 1000);
  for (const [i, token] of tokens.entries()) expect(await restart.authenticateContext(token)).toMatchObject({threadId: `thread-${i}`});
  await restart.remove('host-one');
  const after = new HubTokenStore(dir, () => 1000);
  expect(await after.authenticate(tokens[1]!)).toBeNull();
  expect(await after.authenticate(tokens[0]!)).toBe('host-two');
});

it('takes over one file per thread, keeps those files for a rollback and removes them when told', async () => {
  const dir = await folder();
  const old = new HubTokenStore(dir, () => 1000);
  const tokens = await Promise.all(Array.from({length: 150}, (_, i) => old.forThread('host-one', 'project-a', `thread-${i}`)));
  await toLegacy(dir);
  const store = new HubTokenStore(dir, () => 2000);
  await store.initialize();
  expect(await legacyFiles(dir)).toHaveLength(150);
  for (const token of tokens) expect(await store.authenticate(token)).toBe('host-one');
  await store.removeLegacyThreadFiles(AbortSignal.abort());
  expect(await legacyFiles(dir)).toHaveLength(150);
  await store.removeLegacyThreadFiles(new AbortController().signal);
  expect(await legacyFiles(dir)).toEqual([]);
  const restart = new HubTokenStore(dir, () => 2000);
  for (const token of tokens) expect(await restart.authenticate(token)).toBe('host-one');
});

it('prefers the newer key when an older version ran in between and does not bring a removed key back', async () => {
  const dir = await folder(), other = await folder();
  const first = await new HubTokenStore(dir, () => 1000).forThread('host-one', 'project-a', 'thread-one');
  const newer = await new HubTokenStore(other, () => 5000).forThread('host-one', 'project-a', 'thread-one');
  await toLegacy(other);
  for (const name of await legacyFiles(other)) await writeFile(path.join(dir, name), await readFile(path.join(other, name)));
  const store = new HubTokenStore(dir, () => 6000);
  expect(await store.authenticate(newer)).toBe('host-one');
  expect(await store.authenticate(first)).toBeNull();
  await store.rotate('host-one');
  const rotated = await store.forThread('host-one', 'project-a', 'thread-one');
  expect(rotated).not.toBe(newer);
  expect(await new HubTokenStore(dir, () => 7000).authenticate(rotated)).toBe('host-one');
  await store.remove('host-one');
  expect(await legacyFiles(dir)).toEqual([]);
  expect(await new HubTokenStore(dir, () => 7000).authenticate(rotated)).toBeNull();
});

const hashOf = (hostId: string, threadId: string) => createHash('sha256').update(JSON.stringify([hostId, 'project-a', threadId])).digest('hex');

it('neither loses a new key nor returns a removed one when both change the same file at the same time', async () => {
  const dir = await folder();
  const store = new HubTokenStore(dir, () => 1000);
  const issue = (host: string, thread: string) => store.forThread(host, 'project-a', thread);
  // Every thread below belongs to one file.
  const names = (host: string) => Array.from({length: 400}, (_, i) => `thread-${i}`).filter(thread => hashOf(host, thread)[0] === '0');
  const [gone, stays, fresh] = [names('host-gone'), names('host-stays'), names('host-new')];
  for (const list of [gone, stays, fresh]) expect(list.length).toBeGreaterThan(5);
  const removed = await Promise.all(gone.map(thread => issue('host-gone', thread)));
  const kept = await Promise.all(stays.map(thread => issue('host-stays', thread)));
  const half = Math.floor(fresh.length / 2);
  const before = fresh.slice(0, half).map(thread => issue('host-new', thread));
  const removal = store.remove('host-gone');
  const after = fresh.slice(half).map(thread => issue('host-new', thread));
  const added = await Promise.all([...before, ...after]);
  await removal;
  expect((await readdir(dir)).filter(name => name.startsWith('thread-tokens-'))).toEqual(['thread-tokens-0.json']);
  for (const reader of [store, new HubTokenStore(dir, () => 1000)]) {
    for (const token of removed) expect(await reader.authenticate(token)).toBeNull();
    for (const token of kept) expect(await reader.authenticate(token)).toBe('host-stays');
    for (const token of added) expect(await reader.authenticate(token)).toBe('host-new');
  }
});

it.each(['', 'short', 'A'.repeat(64), `${'0'.repeat(63)}g`, `${'0'.repeat(64)}\n`, '0'.repeat(65)])('refuses to store a thread key with the damaged hash %j', async hash => {
  const dir = await folder();
  const store = new HubTokenStore(dir, () => 1000);
  await store.initialize();
  const save = (store as unknown as {saveThreads(changes: Map<string, null>): Promise<void>}).saveThreads.bind(store);
  await expect(save(new Map([[`thread_scope_${hash}`, null]]))).rejects.toThrow(ZodError);
  expect(await readdir(dir)).toEqual([]);
  // The same call takes a key in the right form.
  await save(new Map([[`thread_scope_${'a'.repeat(64)}`, null]]));
  expect(await readdir(dir)).toEqual(['thread-tokens-a.json']);
});
