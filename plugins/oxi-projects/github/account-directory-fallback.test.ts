import {mkdtemp, writeFile, rm, symlink, realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {copy, GITHUB_CLI_FALLBACK_LABEL} from '../copy';
import {serverText} from '../server-text';
import {accountDirectoryRunner} from './account-directory';
import {accountClient, type Runner} from './api';

let root: string;
beforeEach(async () => {root = await mkdtemp(join(await realpath(tmpdir()), 'example-accounts-'));});
afterEach(async () => {await rm(root, {recursive: true});});
const cliLogins = (base: {mock: {calls: Parameters<Runner>[]}}) => base.mock.calls.filter(([args]) => args[0] === 'auth').length;

const allowed = async () => true;

it('keeps the directory authoritative until the administrator allows GitHub CLI', async () => {
  const base = vi.fn<Runner>(async args => args[0] === 'auth' ? 'cli-second' : 'first');
  for (const runner of [accountDirectoryRunner(base, async () => root), accountDirectoryRunner(base, async () => root, async () => false)]) {
    const error = await accountClient('second', runner).then(() => null, e => e as Error);
    expect(error?.message).toBe(copy.ru.server.noCredentialFile('second'));
    expect(error?.message).toContain(GITHUB_CLI_FALLBACK_LABEL);
    expect(serverText(copy.en, `example/project: ${error!.message}`)).toBe(`example/project: ${copy.en.server.noCredentialFile('second')}`);
  }
  expect(base).not.toHaveBeenCalled();
});

it('applies a withdrawn permission to the next request', async () => {
  let permission = true;
  const base = vi.fn<Runner>(async () => 'cli-second');
  const runner = accountDirectoryRunner(base, async () => root, async () => permission);
  await accountClient('second', runner);
  permission = false;
  await expect(accountClient('second', runner)).rejects.toThrow(copy.ru.server.noCredentialFile('second'));
  expect(cliLogins(base)).toBe(1);
});

it('needs no permission when no directory is set', async () => {
  const base = vi.fn<Runner>(async args => args[0] === 'auth' ? 'cli-first' : '[]');
  await (await accountClient('first', accountDirectoryRunner(base, async () => '')))(['api', 'repos/example/project/issues']);
  expect(base.mock.lastCall?.[1].GH_TOKEN).toBe('cli-first');
});

it('with permission uses GitHub CLI only for an account that has no file in the directory', async () => {
  const base = vi.fn<Runner>(async args => args[0] === 'auth' ? 'cli-' + args[5] : args[1] === 'user' ? 'first' : '[]');
  const runner = accountDirectoryRunner(base, async () => root, allowed);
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
  await expect(accountClient('first', accountDirectoryRunner(base, async () => root, allowed))).rejects.toThrow('no saved login');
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
  await expect(accountClient('first', accountDirectoryRunner(base, async () => root, allowed))).rejects.toThrow();
  expect(cliLogins(base)).toBe(0);
});

it('reports a missing directory instead of using GitHub CLI', async () => {
  const base = vi.fn<Runner>(async () => 'cli-first');
  await expect(accountClient('first', accountDirectoryRunner(base, async () => join(root, 'absent'), allowed))).rejects.toThrow('unavailable');
  expect(base).not.toHaveBeenCalled();
});
