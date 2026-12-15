import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access, lstat, open, readFile, readlink} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {z} from 'zod';
import {nativeCatalogBootIdSchema, nativeLinuxTaskProcessSchema,
  type NativeExternalKeptReason, type NativeExternalTaskCheck, type NativeExternalTaskVerdict} from './native-probe-wire.js';

const run = promisify(execFile);
const RECEIPT_BYTES = 2048;
const systemSlice = 'system.slice';

/** Launch receipt written by the privileged launcher before it lets the worker run.
 * Unknown fields are ignored; every listed field is compared with the lease. */
const receiptSchema = z.object({
  version: z.literal(1),
  outcome: z.literal('bound'),
  unit: nativeLinuxTaskProcessSchema.shape.unit,
  // The kernel prints dashes, the journal does not. Both name the same boot.
  bootId: z.string().regex(/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/),
  controllerPid: nativeLinuxTaskProcessSchema.shape.controllerPid,
  pidNamespace: nativeLinuxTaskProcessSchema.shape.pidNamespace,
  leaseId: z.string().max(64),
  sessionId: z.string().max(64),
  poolScope: z.string().max(64),
  workerIdentity: z.object({invocationId: z.string().regex(/^[0-9a-f]{32}$/).refine(value => value !== '0'.repeat(32))}),
});

interface Host {
  /** Receipt directory as an anchor plus the components below it. Every
   * component, the anchor included, must be a directory only its owner can change. */
  anchor: string;
  segments: readonly string[];
  trustedUid: number;
  cgroupRoot: string;
  platform(): NodeJS.Platform;
  bootId(): Promise<string>;
  pidNamespace(): Promise<string>;
  processGone(pid: number): boolean;
  systemctl(unit: string): Promise<string>;
}

const kept = (reason: NativeExternalKeptReason): NativeExternalTaskVerdict => ({verdict: 'kept', reason});
const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const compactBoot = (value: string) => value.replaceAll('-', '');

async function readReceipt(host: Host, unit: string): Promise<{text: string} | NativeExternalKeptReason> {
  let directory = host.anchor;
  let group = -1;
  for (const [index, segment] of [null, ...host.segments].entries()) {
    if (segment !== null) directory = path.join(directory, segment);
    let entry;
    try {
      entry = await lstat(directory);
    } catch (error) {
      return ['ENOENT', 'EACCES', 'ENOTDIR'].includes(code(error) ?? '') ? 'receipt-unavailable' : 'host-check-failed';
    }
    // lstat never follows the last component, so a link is not a directory here.
    if (!entry.isDirectory() || entry.uid !== host.trustedUid || (entry.mode & 0o022) !== 0) return 'receipt-untrusted';
    if (index === host.segments.length) {
      if ((entry.mode & 0o7777) !== 0o750) return 'receipt-untrusted';
      group = entry.gid;
    }
  }
  // The group grants this process read access and nothing else.
  if (process.getegid?.() !== group && !process.getgroups?.().includes(group)) return 'receipt-untrusted';
  let handle;
  try {
    handle = await open(path.join(directory, `${unit}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (code(error) === 'ENOENT') return 'receipt-missing';
    if (code(error) === 'ELOOP') return 'receipt-untrusted';
    return code(error) === 'EACCES' ? 'receipt-unavailable' : 'host-check-failed';
  }
  try {
    const entry = await handle.stat();
    if (!entry.isFile() || entry.uid !== host.trustedUid || entry.gid !== group || (entry.mode & 0o7777) !== 0o640 ||
        entry.nlink !== 1 || entry.size < 1 || entry.size > RECEIPT_BYTES) return 'receipt-untrusted';
    const buffer = Buffer.alloc(RECEIPT_BYTES + 1);
    const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== entry.size) return 'receipt-untrusted';
    return {text: buffer.subarray(0, bytesRead).toString('utf8')};
  } finally {
    await handle.close();
  }
}

/** The launch is bound only when the receipt repeats the whole claim and names
 * this lease. Returns the systemd invocation the receipt attests. */
function boundInvocation(text: string, check: NativeExternalTaskCheck): {invocationId: string} | {reason: NativeExternalKeptReason} {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {reason: 'receipt-untrusted'};
  }
  const parsed = receiptSchema.safeParse(value);
  if (!parsed.success) return {reason: 'receipt-untrusted'};
  const receipt = parsed.data;
  if (receipt.unit !== check.unit || compactBoot(receipt.bootId) !== compactBoot(check.bootId) ||
      receipt.controllerPid !== check.controllerPid || receipt.pidNamespace !== check.pidNamespace ||
      receipt.leaseId !== check.leaseId || receipt.sessionId !== check.sessionId ||
      receipt.poolScope !== check.poolScope) return {reason: 'receipt-mismatch'};
  return {invocationId: receipt.workerIdentity.invocationId};
}

async function unitState(host: Host, unit: string, invocationId: string): Promise<'stopped' | NativeExternalKeptReason> {
  const properties = new Map((await host.systemctl(unit)).trim().split('\n').map(line => {
    const separator = line.indexOf('=');
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
  const loaded = properties.get('LoadState');
  const group = properties.get('ControlGroup');
  const invocation = properties.get('InvocationID');
  const expectedGroup = `/${systemSlice}/${unit}`;
  if ((loaded !== 'loaded' && loaded !== 'not-found') || group === undefined || invocation === undefined) return 'host-check-failed';
  // A unit that runs elsewhere, or that was started again, is not the attested launch.
  if (group !== '' && group !== expectedGroup) return 'unit-substituted';
  // A loaded unit must carry exactly the attested invocation: an empty one means
  // it was loaded again and never ran. A unit that is not loaded has none.
  if (invocation !== (loaded === 'loaded' ? invocationId : '')) return 'unit-substituted';
  if (!['inactive', 'failed'].includes(properties.get('ActiveState') ?? '') || properties.get('MainPID') !== '0') return 'unit-active';

  await access(path.join(host.cgroupRoot, 'cgroup.controllers'));
  await access(path.join(host.cgroupRoot, systemSlice));
  const unitGroup = path.join(host.cgroupRoot, systemSlice, unit);
  try {
    const events = await readFile(path.join(unitGroup, 'cgroup.events'), 'utf8');
    return events.split('\n').includes('populated 0') ? 'stopped' : 'cgroup-populated';
  } catch (error) {
    if (code(error) !== 'ENOENT') return 'host-check-failed';
    // An existing cgroup without a readable events file is not evidence.
    try {
      await access(unitGroup);
      return 'host-check-failed';
    } catch (missing) {
      return code(missing) === 'ENOENT' ? 'stopped' : 'host-check-failed';
    }
  }
}

/** Exported for tests, which point it at a temporary tree. Production code uses
 * `inspectExternalTask` below and never passes a path, an owner or a probe. */
export function createExternalTaskInspector(host: Host) {
  return async (check: NativeExternalTaskCheck): Promise<NativeExternalTaskVerdict> => {
    if (host.platform() !== 'linux') return kept('unsupported-host');
    try {
      // The header is a claim. Nothing below runs without the launcher's receipt
      // for exactly this lease, so a unit that never existed proves nothing.
      const receipt = await readReceipt(host, check.unit);
      if (typeof receipt === 'string') return kept(receipt);
      const bound = boundInvocation(receipt.text, check);
      if ('reason' in bound) return kept(bound.reason);
      const boot = nativeCatalogBootIdSchema.parse((await host.bootId()).trim());
      // The receipt attests the boot of the launch; another boot ended it.
      if (boot !== check.bootId) return {verdict: 'rebooted'};
      if (await host.pidNamespace() !== check.pidNamespace) return kept('namespace-mismatch');
      // A live controller can still start the admitted unit.
      if (!host.processGone(check.controllerPid)) return kept('controller-alive');
      const state = await unitState(host, check.unit, bound.invocationId);
      return state === 'stopped' ? {verdict: 'stopped'} : kept(state);
    } catch {
      return kept('host-check-failed');
    }
  };
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return code(error) === 'ESRCH';
  }
}

const inspectFixed = createExternalTaskInspector({
  anchor: '/',
  segments: ['var', 'lib', 'oxi-agy-native', 'task-receipts'],
  trustedUid: 0,
  cgroupRoot: '/sys/fs/cgroup',
  platform: () => process.platform,
  bootId: () => readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
  pidNamespace: () => readlink('/proc/self/ns/pid'),
  processGone,
  systemctl: async unit => (await run('/usr/bin/systemctl', [
    // --all prints empty properties too; a missing line is never read as empty.
    'show', '--all', '--property=LoadState,ActiveState,MainPID,ControlGroup,InvocationID', '--', unit,
  ], {encoding: 'utf8', timeout: 1500, maxBuffer: 2048, env: {PATH: '/usr/bin:/bin', LANG: 'C'}})).stdout,
});

/** Independent host check for one external task lease. Read-only. */
export function inspectExternalTask(check: NativeExternalTaskCheck): Promise<NativeExternalTaskVerdict> {
  return inspectFixed(check);
}
