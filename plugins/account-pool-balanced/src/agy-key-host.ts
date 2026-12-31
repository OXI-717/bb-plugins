import {execFile} from 'node:child_process';
import {platform} from 'node:os';

/** Output and exit code of a system program; it is never asked for more than its state. */
export type RunProgram = (program: string, args: string[]) => Promise<{code: number; stdout: string}>;
const run: RunProgram = (program, args) => new Promise((resolve, reject) => {
  execFile(program, args, {timeout: 3_000, maxBuffer: 1024 * 1024, encoding: 'utf8'}, (error, stdout) => {
    if (error && typeof error.code !== 'number') reject(error); else resolve({code: error ? Number(error.code) : 0, stdout});
  });
});
const set = (plist: string, key: string) => new RegExp(`<key>${key}</key>\\s*<true/>`).test(plist);

/**
 * Can the launcher of Antigravity open its SSH connection on this Mac now? macOS gives the passphrase of the key only while
 * the screen is unlocked, unless the key is in the SSH agent already. This only reads: no connection, no key, no Antigravity.
 */
export async function agyKeyReady(system: string = platform(), program: RunProgram = run): Promise<boolean> {
  if (system !== 'darwin') return true;
  const {code, stdout} = await program('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a']);
  if (code === 0 && set(stdout, 'kCGSSessionOnConsoleKey') && !set(stdout, 'CGSSessionScreenIsLocked')) return true;
  // It ends with 0 only when the agent holds a key.
  return (await program('/usr/bin/ssh-add', ['-l'])).code === 0;
}
