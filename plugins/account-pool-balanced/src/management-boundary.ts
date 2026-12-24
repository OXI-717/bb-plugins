import fs from 'node:fs/promises';
import type { BbPluginApi, PluginRpcHandlers } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import {telemetryCli,telemetryCommand,type Telemetry} from './telemetry-cli.js';
import { nativeCheckStoppedInputSchema } from './contracts.js';
import { accountPoolRpcContract } from './rpc.js';
import { ManagementAccess, PoolManagementLocked } from './management-access.js';
import { managementRpcContract, managementUnlockSchema, type ManagementScope } from './management-wire.js';

type Handlers = PluginRpcHandlers<typeof accountPoolRpcContract>;
const readMethods = new Set([
  'maintenance.status', 'update.status', 'native.accounts', 'egress.status', 'readiness.get', 'status.readOnly',
  'thread.accountChoices', 'thread.account', 'account.list', 'projects.list', 'vpnPolicy.get', 'config.get', 'status.get', 'status.routedThreads', 'codexResets.status',
]);
const rpcScope = (method: string): ManagementScope => readMethods.has(method) ? 'read' : 'manage';
// Read-only methods another installed plugin may call without a grant. Everything else
// from a plugin caller stays locked.
const pluginReads = new Map<string, ReadonlySet<string>>([
  ['model-connections', new Set(['status.get', 'thread.account'])],
  // Guard's linkage handshake reads the protection settings (no credentials are in them).
  // Without it Guard reports the linkage as unavailable and refuses a VPN-required pool host.
  ['vpn-guard', new Set(['vpnPolicy.get', 'config.get'])],
]);
// Owner actions offered as plain buttons in the BB client. They need the host's
// own statement that a BB client is calling: a missing context, another plugin
// and the grant path are all refused. A client is any program that talks to the
// BB server without a plugin identity; this does not tell a settings page from the rest.
export const clientOnlyRpcMethods: ReadonlySet<string> = new Set([
  'remoteCodex.set',
  'remoteSubscription.set', 'remoteSubscription.refresh', 'remoteSubscription.clear',
  'native.leaseDetail', 'native.releaseUncertain', 'native.executorCallers', 'native.updateCallers',
  'native.priorityReserve', 'native.priorityThreads', 'native.updatePriorityReserve',
]);
const readCli = (argv: string[]) =>
  (['status', 'readiness', 'diagnostics', 'observations', 'history'].includes(argv[0] ?? '')) ||
  (argv[0] === 'account' && argv[1] === 'list') ||
  (argv[0] === 'config' && (argv.slice(1).every(arg => arg === '--json') || argv[1] === 'get')) ||
  (argv[0] === 'browser' && argv[1] === 'list') ||
  // Without a third argument the command only shows the reserve; with one it changes it.
  (argv[0] === 'native' && argv[1] === 'reserve' && argv.length === 3) ||
  (['egress', 'native', 'maintenance'].includes(argv[0] ?? '') && ['status', 'leases'].includes(argv[1] ?? ''));

// The owner chose the BB client trust boundary for web and mobile updates.
// Caller class proves neither the user's identity nor a confirmation click.
const clientOnlyUpdate = (method:string,input:unknown) =>
  method==='update.cancel' || (method==='update.start' && (input as {mode?:unknown}|null)?.mode==='pause');

export function managementInvoke(access: ManagementAccess, handlers: Handlers) {
  return async (token: string, method: string, input: unknown): Promise<unknown> => {
    access.assert(token, rpcScope(method));
    if (!Object.hasOwn(accountPoolRpcContract, method) || !Object.hasOwn(handlers, method) || clientOnlyRpcMethods.has(method)) throw new PoolManagementLocked();
    const name = method as keyof Handlers;
    const parsed = accountPoolRpcContract[name].input.safeParse(input);
    if (!parsed.success) throw new Error('Invalid management request.');
    access.assert(token, rpcScope(method));
    if (clientOnlyUpdate(method,parsed.data)) throw new PoolManagementLocked();
    const handler = handlers[name] as (input: unknown) => unknown;
    const result = await handler(parsed.data);
    if (rpcScope(method) === 'read') access.assert(token, 'read');
    const output = accountPoolRpcContract[name].output.safeParse(result);
    if (!output.success) throw new Error('Invalid management response.');
    return output.data;
  };
}

export function registerManagementRpc(bb: Pick<BbPluginApi, 'rpc'>, access: ManagementAccess, handlers: Handlers): void {
  const invoke = managementInvoke(access, handlers);
  const guarded = Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method,
    (input: unknown, context?: unknown) => {
      // These declarations may only enter through management.call with a manage grant.
      if(method==='egress.scopeAccept'||method==='egress.scopeRevoke'||method==='egress.registerProxy')throw new PoolManagementLocked();
      const caller = (context as { experimental_caller?: { kind?: string; pluginId?: string } } | undefined)?.experimental_caller;
      // Unlike CLI, this SDK's client RPC carries no verified thread scope.
      // Client-supplied project IDs cannot authorize telemetry.
      if(method==='readiness.get'||method==='status.readOnly')throw new PoolManagementLocked();
      // The SDK validates direct inputs against the same contract before dispatch.
      if (clientOnlyRpcMethods.has(method) || clientOnlyUpdate(method,input)) {
        if (caller?.kind !== 'client' || caller.pluginId !== undefined) throw new PoolManagementLocked();
        return (handler as (input: unknown) => unknown)(input);
      }
      if (!caller || caller.kind === 'client') return (handler as (input: unknown) => unknown)(input);
      if (caller?.kind !== 'plugin' || typeof caller.pluginId !== 'string' || pluginReads.get(caller.pluginId)?.has(method) !== true) throw new PoolManagementLocked();
      return (handler as (input: unknown) => unknown)(input);
    },
  ])) as Handlers;
  bb.rpc.register(accountPoolRpcContract, guarded);
  bb.rpc.register(managementRpcContract, {
    'management.unlock': ({ key, scope, ttlSeconds }) => access.unlock(key, scope, ttlSeconds),
    'management.call': async ({ token, method, input }) => {
      try { return { ok: true as const, result: await invoke(token, method, input) }; }
      catch (error) { if (error instanceof PoolManagementLocked) return { ok: false as const, code: 'pool-management-locked' as const }; throw error; }
    },
    'management.lock': ({ token }) => { access.revoke(token); return null; },
    'public.status': () => ({ management: 'locked' as const }),
  });
}

const cliUnlockSchema = managementUnlockSchema.extend({ output: z.string().min(1).max(4096) }).strict();
const cliExecuteSchema = z.object({ token: z.string().max(256), argv: z.array(z.string()).min(1).max(128) }).strict();

export function managementCli(bb: Pick<BbPluginApi, 'cli' | 'server' | 'pluginId'>, access: ManagementAccess, telemetry?:Telemetry): Pick<BbPluginApi, 'cli' | 'server' | 'pluginId'> {
  return {
    server: bb.server, pluginId: bb.pluginId,
    cli: { register(registration) {
      bb.cli.register({
        ...registration,
        commands: [...(registration.commands ?? []), {
          name: 'management', summary: 'Use a private, short-lived operator access grant',
          usage: 'bb pool management <unlock|execute|lock> --request-stdin',
        }],
        async run(argv, context) {
          const inspect=async(args:string[],operator:boolean)=>{
            if(!telemetry)throw new PoolManagementLocked();
            const value=await telemetryCli(args,context,telemetry,operator);
            return {exitCode:0,stdout:JSON.stringify(value,null,2)+'\n'};
          };
          try {
            if (argv[0] !== 'management') {
              if (argv[0] === 'native' && argv[1] === 'check-stopped' && argv.length === 3 &&
                  nativeCheckStoppedInputSchema.safeParse({ leaseId: argv[2] }).success) {
                return await registration.run(argv, context);
              }
              // Never expose the global executor inventory through a second CLI path.
              if (argv[0] === 'native' && argv[1] === 'leases' && argv.length === 3 && argv[2] === '--json') {
                return await inspect(argv,false);
              }
              if(telemetryCommand(argv))return await inspect(argv,false);
              if ((argv[0] === 'status' || argv[0] === 'readiness') && argv.slice(1).every(arg => arg === '--json')) return { exitCode: 0, stdout: JSON.stringify({ management: 'locked' }) + '\n' };
              if (argv.length === 0 || argv.includes('--help')) return { exitCode: 0, stdout: 'Pool management requires an operator-issued grant.\nUse: bb pool management <unlock|execute|lock> --request-stdin\nPublic status: bb pool status --json\nRead-only telemetry: bb pool status --read-only --json\nRead-only native leases: bb pool native leases --json\nVerify a native process: bb pool native check-stopped <lease-id>\n' };
              throw new PoolManagementLocked();
            }
            if (argv.length !== 4 || argv[2] !== '--request') throw new Error('Use management <unlock|execute|lock> --request-stdin.');
            let value: unknown;
            try { value = JSON.parse(argv[3]!); } catch { throw new Error('Invalid private management request.'); }
            if (argv[1] === 'unlock') {
              const parsed = cliUnlockSchema.safeParse(value);
              if (!parsed.success) throw new Error('Invalid private management request.');
              const { key, scope, ttlSeconds, output } = parsed.data;
              const grant = access.unlock(key, scope, ttlSeconds);
              try {
                const file = await fs.open(output, 'wx', 0o600);
                try { await file.writeFile(JSON.stringify(grant) + '\n'); }
                finally { await file.close(); }
              } catch { access.revoke(grant.token); throw new Error('Cannot create the private grant file; use a new file on the pool server.'); }
              return { exitCode: 0, stdout: JSON.stringify({ issued: true, scope, expiresAt: grant.expiresAt }) + '\n' };
            }
            if (argv[1] === 'lock') {
              const parsed = managementRpcContract['management.lock'].input.safeParse(value);
              if (!parsed.success) throw new Error('Invalid private management request.');
              access.revoke(parsed.data.token);
              return { exitCode: 0, stdout: 'Management grant revoked.\n' };
            }
            if (argv[1] !== 'execute') throw new PoolManagementLocked();
            const parsed = cliExecuteSchema.safeParse(value);
            if (!parsed.success) throw new Error('Invalid private management request.');
            access.assert(parsed.data.token, readCli(parsed.data.argv) ? 'read' : 'manage');
            if (parsed.data.argv[0] === 'management') throw new PoolManagementLocked();
            const result = telemetryCommand(parsed.data.argv)
              ? await inspect(parsed.data.argv,true) : await registration.run(parsed.data.argv, context);
            if (readCli(parsed.data.argv)) access.assert(parsed.data.token, 'read');
            return result;
          } catch (error) {
            return { exitCode: 1, stderr: error instanceof PoolManagementLocked ? error.message : 'Invalid or unavailable private management request.' };
          }
        },
      });
    } },
  };
}
