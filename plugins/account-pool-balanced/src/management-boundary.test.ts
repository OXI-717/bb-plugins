import type { BbPluginApi, PluginRpcHandlers } from '@get-bb/plugin-sdk';
import { expect, it, vi } from 'vitest';
import { PoolManagementLocked } from './management-denied.js';
import { accountPoolRpcContract } from './rpc.js';
import { clientOnlyRpcMethods, registerManagementRpc } from './management-boundary.js';
import { registerUsageSource } from './usage-source.js';
import { usageFetchMethod, usageListMethod } from './usage-contract.js';

function handlerFixture(overrides: Partial<PluginRpcHandlers<typeof accountPoolRpcContract>> = {}) {
  return { ...Object.fromEntries(Object.keys(accountPoolRpcContract).map(method => [method, vi.fn(async () => null)])),
    'account.list': vi.fn(async () => []), 'account.disable': vi.fn(async () => ({ account: null })), ...overrides,
  } as PluginRpcHandlers<typeof accountPoolRpcContract>;
}

it('permits owner UI RPCs while refusing untrusted plugin dispatch', async () => {
  const registrations: Array<{ contract: unknown; handlers: Record<string, (input: unknown, context?: unknown) => unknown> }> = [];
  const bb = { rpc: { register: (contract: unknown, handlers: Record<string, (input: unknown, context?: unknown) => unknown>) => registrations.push({ contract, handlers }) } } as unknown as Pick<BbPluginApi, 'rpc'>;
  const handlers = handlerFixture();
  registerManagementRpc(bb, handlers);
  expect(registrations).toHaveLength(2);
  const pool = registrations[0]!.handlers;
  for (const [method, handler] of Object.entries(pool)) {
    if(method==='update.cancel'||method==='update.start'){
      const input=method==='update.cancel'?{operationId:'11111111-1111-4111-8111-111111111111'}:{mode:'pause'};
      for(const caller of [undefined,null,{}, {kind:'plugin'}, {kind:'plugin',pluginId:'vpn-guard'},
        {kind:'client',pluginId:'pool'}, {kind:'client',pluginId:null}, {kind:'unknown'}])
        expect(()=>handler(input,{experimental_caller:caller})).toThrow(PoolManagementLocked);
      expect(()=>handler(input)).toThrow(PoolManagementLocked);
      await handler(input,{experimental_caller:{kind:'client'}});
      const spy=vi.mocked(handlers[method]);
      expect(spy).toHaveBeenCalledExactlyOnceWith(input);
      spy.mockClear();
      if(method==='update.cancel')continue;
    }
    const clientOnly = clientOnlyRpcMethods.has(method);
    const input = method==='update.start'?{mode:'drain'}:{ threadId: 'owner-thread', projectId: 'owner-project' };
    if (clientOnly) expect(() => handler(input)).toThrow(PoolManagementLocked);
    else await handler(input);
    await handler(input, { experimental_caller: { kind: 'client' } });
    expect(handlers[method as keyof typeof handlers]).toHaveBeenCalledTimes(clientOnly ? 1 : 2);
    vi.mocked(handlers[method as keyof typeof handlers]).mockClear();
    expect(() => handler(null,{experimental_caller:{kind:'plugin',pluginId:'untrusted'}})).toThrow(PoolManagementLocked);
    if (!['status.get', 'thread.account'].includes(method)) expect(() => handler(null, { experimental_caller: { kind: 'plugin', pluginId: 'model-connections' } })).toThrow(PoolManagementLocked);
    // Guard may read the protection settings for its linkage handshake and nothing else.
    if (!['config.get', 'vpnPolicy.get'].includes(method)) expect(() => handler(null, { experimental_caller: { kind: 'plugin', pluginId: 'vpn-guard' } })).toThrow(PoolManagementLocked);
    expect(() => handler(null, { experimental_caller: { kind: 'plugin' } })).toThrow(PoolManagementLocked);
  }
  for (const handler of Object.values(handlers)) expect(handler).not.toHaveBeenCalled();
  await pool['thread.account']!({ threadId: 'target' }, { experimental_caller: { kind: 'plugin', pluginId: 'model-connections' } });
  expect(handlers['thread.account']).toHaveBeenCalledOnce();
  await pool['config.get']!(null, { experimental_caller: { kind: 'plugin', pluginId: 'vpn-guard' } });
  expect(handlers['config.get']).toHaveBeenCalledOnce();
  expect(() => pool['config.set']!({ vpnGuardEnabled: false }, { experimental_caller: { kind: 'plugin', pluginId: 'vpn-guard' } })).toThrow(PoolManagementLocked);
});

it('does not leak resource names through the separate quota RPC registration', async () => {
  const handlers: Record<string, (input?: unknown) => Promise<unknown>> = {};
  const status = vi.fn(), refreshUsage = vi.fn();
  registerUsageSource({ rpc: { register: (_contract: unknown, value: typeof handlers) => Object.assign(handlers, value) } } as unknown as BbPluginApi,
    { status, refreshUsage } as never, true);
  await expect(handlers[usageListMethod]!()).resolves.toEqual({ label: 'Provider access', resources: [] });
  await expect(handlers[usageFetchMethod]!({ resourceId: 'known-account', refresh: true })).rejects.toThrow(PoolManagementLocked);
  expect(status).not.toHaveBeenCalled(); expect(refreshUsage).not.toHaveBeenCalled();
});
