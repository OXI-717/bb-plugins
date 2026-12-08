import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {z} from 'zod';

export const updateStateSchema = z.object({
  operationId: z.uuid(), startedAt: z.number().int().nonnegative(),
  hostId: z.string().min(1), terminalId: z.string().nullable(),
  state: z.enum(['starting', 'running', 'succeeded', 'failed', 'unknown']),
  alreadyCurrent: z.literal(true).optional(),
}).strict();
export const updateStatusSchema = updateStateSchema.nullable();
export const updateStartSchema = z.union([
  updateStateSchema,
  z.object({error: z.enum(['server-unavailable', 'maintenance-unavailable', 'updater-unavailable'])}).strict(),
]);
type UpdateStart = z.infer<typeof updateStartSchema>;
type UpdateState = z.infer<typeof updateStateSchema>;
const KEY = 'update-operation-v1';
const updaterFiles = ['upgrade-pool.sh', 'upgrade_pool.py', 'pool_session_pause.py', 'upgrade_pool_sandbox.py'];
const active = (value: UpdateState | null) => value && !['succeeded', 'failed'].includes(value.state);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** The BB machine terminal, rather than this reloadable factory, owns the updater. */
export class PoolUpdate {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private bb: BbPluginApi, private now = Date.now) {}
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn); this.tail = result.catch(() => {}); return result;
  }
  private async read(): Promise<UpdateState | null> {
    const raw = await this.bb.storage.kv.get(KEY);
    return raw == null ? null : updateStateSchema.parse(raw);
  }
  private async refresh(): Promise<UpdateState | null> {
    const value = await this.read();
    if (!active(value)) return value;
    try {
      if (value!.terminalId === null) {
        const matches=(await this.bb.sdk.terminals.list({scope:{kind:'host_path',hostId:value!.hostId}})).sessions
          .filter(terminal=>terminal.hostId===value!.hostId&&terminal.title===`Pool update ${value!.operationId}`);
        if(matches.length!==1)return {...value!,state:'unknown'};
        value!.terminalId=matches[0]!.id;
      }
      const terminal = await this.bb.sdk.terminals.get({terminalId: value!.terminalId});
      const state = terminal.status === 'exited'
        ? terminal.exitCode === 0 ? 'succeeded' : 'failed'
        : terminal.status === 'disconnected' ? 'unknown' : 'running';
      const next = {...value!, state} as UpdateState;
      if (state === 'succeeded') {
        const output = await this.bb.sdk.terminals.output({
          terminalId: value!.terminalId, tailBytes: 4096, signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        // The updater prints this exact line after verifying the installed release and commit.
        if (output) {
          const text = Buffer.concat(output.chunks.map(chunk => Buffer.from(chunk.dataBase64, 'base64'))).toString('utf8');
          if (text.split(/\r?\n/u).includes('Already up to date.')) next.alreadyCurrent = true;
        }
      }
      await this.bb.storage.kv.set(KEY, next);
      return next;
    } catch { return {...value!, state: 'unknown'}; }
  }
  status() { return this.serial(() => this.refresh()); }
  start(): Promise<UpdateStart> { return this.serial(async () => {
    const existing = await this.refresh();
    if (existing && active(existing)) return existing;
    const bb = this.bb;
    const {plugins} = await bb.sdk.plugins.list();
    const plugin = plugins.find(value => value.id === bb.pluginId);
    const hostId = (await bb.sdk.system.config()).primaryHostId;
    if (!plugin?.enabled || !hostId) return {error: 'server-unavailable'};
    const loopback = new URL(bb.server.loopbackBaseUrl);
    if (loopback.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(loopback.hostname))
      return {error: 'server-unavailable'};
    // Check the independent session queue barrier before starting the updater.
    if (!plugins.some(value => value.id === 'pool-maintenance' && value.enabled))
      return {error: 'maintenance-unavailable'};
    const value: UpdateState = {operationId: randomUUID(), startedAt: this.now(), hostId, terminalId: null, state: 'starting'};
    // The installed checkout can be sparse, and BB removes it during update.
    // Copy only the packaged updater and its imports to a private working directory.
    const source = path.join(plugin.rootDir, 'scripts');
    const operationRoot = path.join(bb.server.experimental_dataDir, 'plugins', bb.pluginId, 'updates', value.operationId);
    try {
      for (const name of updaterFiles) {
        if (!(await fs.lstat(path.join(source, name))).isFile()) return {error: 'updater-unavailable'};
      }
      await fs.mkdir(operationRoot, {recursive: true, mode: 0o700});
      for (const name of updaterFiles) {
        const target = path.join(operationRoot, name);
        await fs.copyFile(path.join(source, name), target, constants.COPYFILE_EXCL);
        await fs.chmod(target, 0o600);
      }
    } catch {
      return {error: 'updater-unavailable'};
    }
    const operatorKeyFile=path.join(bb.server.experimental_dataDir,'plugins',bb.pluginId,'secrets','accounts','management','operator.env');
    const frozenScript=path.join(operationRoot,'upgrade-pool.sh');
    await bb.storage.kv.set(KEY, value);
    try {
      const terminal = await bb.sdk.terminals.create({cols:100,rows:28,
        title:`Pool update ${value.operationId}`,
        scope:{kind:'host_path',hostId,cwd:operationRoot},
        start:{mode:'command',command:`env BB_SERVER_URL=${quote(loopback.origin)} bash ${quote(frozenScript)} --drain-sessions --drain-timeout 2400 --operator-key-file ${quote(operatorKeyFile)}`}});
      const next: UpdateState = {...value,terminalId:terminal.id,state:'running'};
      await bb.storage.kv.set(KEY,next);
      return next;
    } catch {
      // Creation can have succeeded despite a lost response. Never launch twice.
      const unknown: UpdateState = {...value, state: 'unknown'};
      await bb.storage.kv.set(KEY, unknown);
      return unknown;
    }
  }); }
}
