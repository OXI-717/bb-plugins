import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import type {Runner} from './api.js';
import {login} from './contract.js';

async function readCredential(directory: string, account: string) {
  try {
    if (!isAbsolute(directory) || await realpath(directory) !== resolve(directory)) throw Error();
    const folder = await lstat(directory);
    const uid = process.getuid?.();
    if (uid === undefined || folder.uid !== uid || !folder.isDirectory() || (folder.mode & 0o077)) throw Error();
    const file = await open(join(directory, account), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) || stat.size > 16384) throw Error();
      const buffer = Buffer.alloc(16385);
      const {bytesRead} = await file.read(buffer);
      const value = buffer.toString('utf8', 0, bytesRead).trim();
      if (bytesRead !== stat.size || !value || /\s/.test(value)) throw Error();
      return value;
    } finally {
      await file.close();
    }
  } catch {
    throw Error('Selected GitHub account credential is unavailable.');
  }
}

export function accountDirectoryRunner(base: Runner, directory: () => Promise<string>): Runner {
  return async (args, env, timeout, options) => {
    if (args.length !== 6 || args.slice(0, 5).join(' ') !== 'auth token --hostname github.com --user') {
      return base(args, env, timeout, options);
    }
    const root = await directory();
    if (!root) return base(args, env, timeout, options);
    const account = login.parse(args[5]);
    const value = await readCredential(root, account);
    const identity = await base(['api', 'user', '--jq', '.login'], {...env, GH_TOKEN: value}, 15000, {retryRead: false});
    if (identity.trim().toLowerCase() !== account.toLowerCase()) throw Error('GitHub account identity mismatch.');
    return value;
  };
}
