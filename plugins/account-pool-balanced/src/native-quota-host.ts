import {execFile} from 'node:child_process';
import {homedir, platform} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {
  nativeQuotaReasonSchema, nativeQuotaReportSchema, type NativeQuotaAnswer, type NativeQuotaReason, type NativeQuotaRequest,
} from './native-quota-wire.js';

const run = promisify(execFile);
const ADMISSION = ['queue-timeout', 'admission-timeout', 'poll-failed', 'other'];
/** What the launcher says when this machine has no usable profile for the executor. */
const NO_PROFILE = ['Managed usage requires an exact enrolled Linux executor',
  'Pooler executor has no unique configured account profile', 'Foreign or nested native account profile'];

/** Only a fixed word is taken from the output: the rest may include text of the official client. */
function failureReason(error: unknown): NativeQuotaReason | undefined {
  const {code, killed, stderr} = error as {code?: unknown; killed?: boolean; stderr?: unknown};
  if (code === 'ENOENT') return 'launcher-missing';
  const text = typeof stderr === 'string' ? stderr : '';
  const named = /^AGY session-refused reason=([a-z-]{1,40})(?: |$)/m.exec(text)?.[1];
  if (named !== undefined) {
    if (ADMISSION.includes(named)) return 'admission-failed';
    const known = nativeQuotaReasonSchema.safeParse(named);
    if (known.success) return known.data;
  }
  if (killed) return 'client-timeout';
  if (NO_PROFILE.some(answer => text.includes(answer))) return 'profile-missing';
  return undefined;
}

export async function collectNativeQuota(target: NativeQuotaRequest, signal: AbortSignal): Promise<NativeQuotaAnswer> {
  if (platform() !== 'linux') return {failure: 'unsupported-machine'};
  signal.throwIfAborted();
  // Child errors may include official-client output. Never forward it.
  const unconfirmed = () => Error('The managed host did not confirm Antigravity quota for this account.');
  let stdout: string;
  try {
    ({stdout} = await run(path.join(homedir(), '.local/bin/agy-managed'), ['quota', target.executorId], {
      signal, timeout: 75_000, maxBuffer: 128 * 1024, encoding: 'utf8',
      // The launcher chooses the profile and the exit by the account. An older one ignores the account and the permit.
      env: {PATH:'/usr/bin:/bin', LANG:'C.UTF-8', HOME:homedir(), OXI_AGY_NATIVE_ACCOUNT:target.accountId,
        OXI_AGY_NATIVE_QUOTA_READING:target.reading},
    }));
  } catch (error) {
    signal.throwIfAborted();
    const failure = failureReason(error);
    if (failure) return {failure};
    throw unconfirmed();
  }
  try {
    const report = nativeQuotaReportSchema.parse(JSON.parse(stdout));
    if(report.hostId !== target.hostId || report.executorId !== target.executorId || report.accountId !== target.accountId)
      throw Error();
    return report;
  } catch {
    throw unconfirmed();
  }
}
