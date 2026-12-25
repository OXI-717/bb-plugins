import {mkdtemp, writeFile, rm, symlink, realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {accountDirectoryRunner} from './account-directory';
import {accountClient, type Runner} from './api';

let root: string;
beforeEach(async () => {root = await mkdtemp(join(await realpath(tmpdir()), 'example-accounts-'));});
afterEach(async () => {await rm(root, {recursive: true});});
const cliLogins = (base: {mock: {calls: Parameters<Runner>[]}}) => base.mock.calls.filter(([args]) => args[0] === 'auth').length;

it('uses GitHub CLI only for an account that has no file in the directory', async () => {
  const base = vi.fn<Runner>(async args => args[0] === 'auth' ? 'cli-' + args[5] : args[1] === 'user' ? 'first' : '[]');
  const runner = accountDirectoryRunner(base, async () => root);
  await writeFile(join(root, 'first'), 'sample-first', {mode: 0o600});
  await (await accountClient('first', runner))(['api', 'repos/example/project/issues']);
  expect(base.mock.lastCall?.[1].GH_TOKEN).toBe('sample-first');
  expect(cliLogins(base)).toBe(0);
  await (await accountClient('second', runner))(['api', 'repos/example/project/issues']);
  expect(base.mock.lastCall?.[1].GH_TOKEN).toBe('cli-second');
  expect(cliLogins(base)).toBe(1);
});

it('keeps the GitHub CLI error when neither place has the account', async () => {
  const base = vi.fn<Runner>(async () => {throw Error('no saved login');});
  await expect(accountClient('first', accountDirectoryRunner(base, async () => root))).rejects.toThrow('no saved login');
});

it.each(['wrong account', 'rejected', 'empty', 'open permissions', 'symlink', 'dangling symlink'])('reports a file with %s instead of replacing it with GitHub CLI', async kind => {
  const file = join(root, 'first');
  const base = vi.fn<Runner>(async args => {
    if (args[0] === 'auth') return 'cli-first';
    if (kind === 'rejected') throw Error('HTTP 401');
    return kind === 'wrong account' ? 'second' : 'first';
  });
  if (kind === 'symlink') await writeFile(join(root, 'target'), 'sample-first', {mode: 0o600});
  if (kind.endsWith('symlink')) await symlink(join(root, 'target'), file);
  else await writeFile(file, kind === 'empty' ? '' : 'sample-first', {mode: kind === 'open permissions' ? 0o644 : 0o600});
  await expect(accountClient('first', accountDirectoryRunner(base, async () => root))).rejects.toThrow();
  expect(cliLogins(base)).toBe(0);
});

it('reports a missing directory instead of using GitHub CLI', async () => {
  const base = vi.fn<Runner>(async () => 'cli-first');
  await expect(accountClient('first', accountDirectoryRunner(base, async () => join(root, 'absent')))).rejects.toThrow('unavailable');
  expect(base).not.toHaveBeenCalled();
});
