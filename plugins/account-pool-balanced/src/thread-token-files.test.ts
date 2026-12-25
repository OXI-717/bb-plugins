import {mkdtemp, readFile, readdir, rm, stat, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, expect, it} from 'vitest';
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
