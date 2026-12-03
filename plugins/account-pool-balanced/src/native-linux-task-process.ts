import {execFile} from 'node:child_process';
import {access, readFile, readlink} from 'node:fs/promises';
import {promisify} from 'node:util';
import {nativeCatalogBootIdSchema, type NativeLinuxTaskProcess} from './native-probe-wire.js';

const run = promisify(execFile);
const cgroups = '/sys/fs/cgroup';
const systemSlice = '/system.slice';

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function unitIsStopped(unit: string): Promise<boolean> {
  const {stdout} = await run('/usr/bin/systemctl', [
    'show', '--property=LoadState,ActiveState,MainPID,ControlGroup', '--', unit,
  ], {encoding:'utf8',timeout:1500,maxBuffer:2048,env:{PATH:'/usr/bin:/bin',LANG:'C'}});
  const properties = new Map(stdout.trim().split('\n').map(line => {
    const separator = line.indexOf('=');
    return [line.slice(0,separator),line.slice(separator+1)];
  }));
  const loaded = properties.get('LoadState');
  const state = properties.get('ActiveState');
  const group = properties.get('ControlGroup');
  const expectedGroup = `${systemSlice}/${unit}`;
  if (
    !['loaded','not-found'].includes(loaded ?? '') || !['inactive','failed'].includes(state ?? '') || properties.get('MainPID') !== '0'
    || (group !== '' && group !== expectedGroup)
  ) return false;

  await access(`${cgroups}/cgroup.controllers`);
  await access(`${cgroups}${systemSlice}`);
  try {
    const events = await readFile(`${cgroups}${expectedGroup}/cgroup.events`,'utf8');
    return events.split('\n').includes('populated 0');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    // An unreadable or incomplete events file on an existing cgroup is not evidence.
    try {
      await access(`${cgroups}${expectedGroup}`);
      return false;
    } catch (missing) {
      return (missing as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }
}

export async function isLinuxTaskProcessStopped(binding: NativeLinuxTaskProcess): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  try {
    const boot = nativeCatalogBootIdSchema.parse((await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim());
    if (boot !== binding.bootId) return true;
    if (await readlink('/proc/self/ns/pid') !== binding.pidNamespace) return false;
    // A live controller can still start a previously admitted transient unit.
    if (!processIsGone(binding.controllerPid)) return false;
    return await unitIsStopped(binding.unit);
  } catch {
    return false;
  }
}
