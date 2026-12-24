import fs from 'node:fs/promises';
import path from 'node:path';
import type { BbPluginApi, PluginRpcHandlers } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { telemetryCli, telemetryCommand, type Telemetry } from './telemetry-cli.js';
import { accountPoolRpcContract } from './rpc.js';
import { PoolManagementLocked } from './management-denied.js';

type Handlers = PluginRpcHandlers<typeof accountPoolRpcContract>;
type RpcContext = { experimental_caller?: { kind?: string; pluginId?: string } };
// Read-only methods another installed plugin may call. Everything else
// from a plugin caller stays locked.
const pluginReads = new Map<string, ReadonlySet<string>>([
  ['model-connections', new Set(['status.get', 'thread.account'])],
  // Guard's linkage handshake reads the protection settings (no credentials are in them).
  // Without it Guard reports the linkage as unavailable and refuses a VPN-required pool host.
  ['vpn-guard', new Set(['vpnPolicy.get', 'config.get'])],
]);
// Owner actions offered as plain buttons in the BB client. They need the host's
// own statement that a BB client is calling. Missing context and other
// plugins are refused. A client is any program that talks to the
// BB server without a plugin identity; this does not tell a settings page from the rest.
export const clientOnlyRpcMethods: ReadonlySet<string> = new Set([
  'remoteCodex.set',
  'remoteSubscription.set', 'remoteSubscription.refresh', 'remoteSubscription.clear',
  'native.leaseDetail', 'native.releaseUncertain', 'native.executorCallers', 'native.updateCallers',
  'native.priorityReserve', 'native.priorityThreads', 'native.updatePriorityReserve',
  'egress.scopeAccept', 'egress.scopeRevoke', 'egress.registerProxy',
]);
// The owner chose the BB client trust boundary for web and mobile updates.
// Caller class proves neither the user's identity nor a confirmation click.
const clientOnlyUpdate = (method:string,input:unknown) =>
  method==='update.cancel' || (method==='update.start' && (input as {mode?:unknown}|null)?.mode==='pause');

export function registerManagementRpc(bb: Pick<BbPluginApi, 'rpc'>, handlers: Handlers): void {
  const guarded = Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method,
    (input: unknown, context?: RpcContext) => {
      const caller = context?.experimental_caller;
      // The SDK validates direct inputs against the same contract before dispatch.
      if (clientOnlyRpcMethods.has(method) || clientOnlyUpdate(method,input)) {
        requireClient(context);
        return (handler as (input: unknown) => unknown)(input);
      }
      if (!caller || (caller.kind === 'client' && caller.pluginId === undefined)) return (handler as (input: unknown) => unknown)(input);
      if (caller?.kind !== 'plugin' || typeof caller.pluginId !== 'string' || pluginReads.get(caller.pluginId)?.has(method) !== true) throw new PoolManagementLocked();
      return (handler as (input: unknown) => unknown)(input);
    },
  ])) as Handlers;
  bb.rpc.register(accountPoolRpcContract, guarded);

  // The old installer uses these two fast reads between CLI commands.
  bb.rpc.register(installerRpc, {
    'management.unlock': (input, context?: RpcContext) => {
      requireClient(context);
      return compatibilityReply(input);
    },
    'management.lock': (_input, context?: RpcContext) => {
      requireClient(context);
      return null;
    },
    'management.call': async ({ method }, context?: RpcContext) => {
      requireClient(context);
      if (method === 'status.get') return { ok: true as const, result: await handlers['status.get'](null) };
      if (method === 'maintenance.status') return { ok: true as const, result: await handlers['maintenance.status'](null) };
      throw new PoolManagementLocked();
    },
  });
}

function requireClient(context?: RpcContext) {
  const caller = context?.experimental_caller;
  if (caller?.kind !== 'client' || caller.pluginId !== undefined) throw new PoolManagementLocked();
}

const legacyUnlockSchema = z.object({
  key: z.string().optional(),
  scope: z.enum(['read', 'manage']).default('manage'),
  ttlSeconds: z.number().int().min(1).max(900).default(900),
}).strict();
const fileRequest = legacyUnlockSchema.extend({ output: z.string().min(1).max(4096) });
const legacyLockSchema = z.object({ token: z.string().optional() }).strict();
const installerRpc = {
  'management.unlock': {
    input: legacyUnlockSchema,
    output: z.object({ token: z.string(), scope: z.enum(['read', 'manage']), expiresAt: z.number() }).strict(),
  },
  'management.lock': { input: legacyLockSchema, output: z.null() },
  'management.call': {
    input: legacyLockSchema.extend({ method: z.enum(['status.get', 'maintenance.status']), input: z.null() }),
    output: z.object({ ok: z.literal(true), result: z.union([
      accountPoolRpcContract['status.get'].output, accountPoolRpcContract['maintenance.status'].output,
    ]) }).strict(),
  },
};

// Older readers need a nonempty token and a timestamp. This constant carries no authority.
function compatibilityReply({ scope, ttlSeconds }: z.infer<typeof legacyUnlockSchema>) {
  return { token: '0'.repeat(43), scope, expiresAt: Date.now() + ttlSeconds * 1000 };
}

const legacyExecuteSchema = legacyLockSchema.extend({ argv: z.array(z.string()).min(1).max(128) });
const legacyUsage = 'bb pool management <unlock|execute|lock> --request-stdin (deprecated)';

export function managementCli(bb: Pick<BbPluginApi, 'cli' | 'server' | 'pluginId'>, telemetry: Telemetry): Pick<BbPluginApi, 'cli' | 'server' | 'pluginId'> {
  return {
    server: bb.server, pluginId: bb.pluginId,
    cli: { register(registration) {
      bb.cli.register({
        ...registration,
        commands: [...(registration.commands ?? []), {
          name: 'management', summary: 'Deprecated compatibility commands. Use bb pool directly.',
          usage: legacyUsage,
        }],
        async run(argv, context) {
          const dispatch = async (args: string[]) => {
            if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
              const help = await registration.run(['--help'], context);
              return { ...help, stdout: `${help.stdout ?? ''}  ${legacyUsage}\n` };
            }
            if (telemetryCommand(args) || (args[0] === 'native' && args[1] === 'leases' &&
                args.length === 3 && args[2] === '--json')) {
              try {
                const value = await telemetryCli(args, context, telemetry);
                return { exitCode: 0, stdout: JSON.stringify(value, null, 2) + '\n' };
              } catch {
                return { exitCode: 1, stderr: 'Invalid or unavailable read-only pool telemetry.' };
              }
            }
            return registration.run(args, context);
          };

          if (argv[0] !== 'management') return dispatch(argv);
          if (argv.length <= 3 && argv.slice(1).some(arg => arg === '--help' || arg === '-h')) {
            return { exitCode: 0, stdout: `${legacyUsage}\nUse bb pool directly.\n` };
          }
          if (argv.length !== 4 || argv[2] !== '--request') {
            return { exitCode: 1, stderr: `Use ${legacyUsage}.\n` };
          }
          try {
            const value: unknown = JSON.parse(argv[3]!);
            if (argv[1] === 'unlock') {
              const input = fileRequest.parse(value);
              const { output } = input;
              if (path.basename(output).toLowerCase() === 'operator.env') throw new Error();
              const reply = compatibilityReply(input);
              const { scope, expiresAt } = reply;
              const file = await fs.open(output, 'wx', 0o600);
              try { await file.writeFile(JSON.stringify(reply) + '\n'); }
              finally { await file.close(); }
              return { exitCode: 0, stdout: JSON.stringify({ issued: true, scope, expiresAt }) + '\n' };
            }
            if (argv[1] === 'lock') {
              legacyLockSchema.parse(value);
              return { exitCode: 0, stdout: 'Management grant revoked.\n' };
            }
            if (argv[1] === 'execute') {
              const { argv: args } = legacyExecuteSchema.parse(value);
              if (args[0] !== 'management') return await dispatch(args);
            }
          } catch {
            // The request may contain old credentials and must never be echoed.
          }
          return { exitCode: 1, stderr: 'Invalid or unavailable private management request.' };
        },
      });
    } },
  };
}
