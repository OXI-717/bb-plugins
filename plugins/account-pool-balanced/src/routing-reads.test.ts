import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import type { PoolProvider } from './contracts.js';
import { catalogModel } from './client-policy-test-fixture.js';
import { createAccountPoolPlugin } from './server.js';
import { AccountStore } from './store.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

/** The whole plugin with one account, on a storage whose reads are slow while they are counted. */
async function pool(provider: PoolProvider) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'routing-reads-'));
  cleanup.push(() => fs.rm(dataDir, { recursive: true, force: true }));
  const upstream = vi.fn<typeof fetch>(async input => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith('/auth/exchange_user_api_key')) return Response.json({ accessToken: 'synthetic-access' });
    return Response.json({ models: [catalogModel('fixture-model')], data: [] });
  });
  const host = createFakePluginHost({ pluginId: 'fixture-pool', dataDir, sdk: { hosts: { list: async () => [{ id: 'host-one', name: 'Fixture' }] }, system: { providerStates: async () => ({ providers: [] }) } } });
  cleanup.push(() => host.harness.lifecycle.dispose());
  const { kv } = host.bb.storage;
  await kv.set('config', { vpnOnlyProviders: [], vpnPolicyVersion: 2 });
  const accounts = new AccountStore(kv, path.join(dataDir, 'plugins', host.bb.pluginId, 'secrets', 'accounts'));
  const oauth = provider === 'codex' || provider === 'grok';
  await accounts.add({ provider, kind: oauth ? 'oauth' : 'api-key', label: 'Synthetic', email: 'person@example.com', accountUuid: null, subscriptionType: null, rateLimitTier: null,
    enabled: true, priority: 100, ...(provider === 'codex' ? { codexAccountId: 'fixture-chatgpt' } : {}) },
  oauth ? { kind: 'oauth', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: Date.now() + 86_400_000 } : { kind: 'api-key', apiKey: 'synthetic' });
  await createAccountPoolPlugin({ fetch: upstream, fetchIpv4: upstream })(host.bb);
  const service = host.harness.behavior.runService('hub');
  cleanup.push(async () => { service.controller.abort(); await service.done; });
  await new Promise(resolve => setTimeout(resolve, 50));
  const env = await host.harness.behavior.resolveProviderEnv('claude-code', { threadId: 'thread-one', projectId: 'project-one', hostId: 'host-one' });
  const token = env.find(({ name }) => name === 'ANTHROPIC_AUTH_TOKEN')!.value as string;
  const ask = async (method: 'GET' | 'POST', route: string, body?: BodyInit, headers: Record<string, string> = {}) => {
    const response = await host.harness.behavior.fetchHttp(method, route, { headers: { 'x-bb-account-pool-token': token, 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body }) });
    await response.arrayBuffer();
    return response;
  };
  const real = kv.get.bind(kv);
  /** Reads that overlap wait together, so `rounds` is how often the act waits for the storage. */
  const count = async (act: () => Promise<unknown>) => {
    const keys: string[] = [];
    let rounds = 0, open: Promise<void> | null = null;
    const spy = vi.spyOn(kv, 'get').mockImplementation(async key => {
      keys.push(key);
      open ??= (rounds++, new Promise<void>(resolve => setTimeout(() => { open = null; resolve(); }, 20)));
      await open;
      return real(key);
    });
    try { await act(); } finally { spy.mockRestore(); }
    return { rounds, keys };
  };
  return { host, ask, count, upstream };
}

const messages = [{ role: 'user', content: 'hi' }];
const chat = JSON.stringify({ model: 'fixture-model', stream: false, max_tokens: 1, messages });
const responses = JSON.stringify({ model: 'fixture-model', stream: false, input: 'hi' });
const proto = { 'content-type': 'application/proto' };
const requests: Array<[PoolProvider, 'GET' | 'POST', string, BodyInit?, Record<string, string>?]> = [
  ['codex', 'GET', '/v1/models?client_version=1.0.0'],
  ['codex', 'POST', '/v1/responses', responses],
  ['claude', 'GET', '/claude/v1/models'],
  ['claude', 'POST', '/v1/messages', chat],
  ['kimi', 'POST', '/kimi/v1/messages', chat],
  ['zai', 'GET', '/zai/v1/models'],
  ['zai', 'POST', '/zai/v1/chat/completions', chat],
  ['opencode-go', 'POST', '/opencode-go/v1/chat/completions', chat],
  ['neuraldeep', 'POST', '/neuraldeep/v1/chat/completions', chat],
  ['grok', 'POST', '/grok/v1/responses', responses],
  ['cursor', 'POST', '/cursor/aiserver.v1.AiService/AvailableModels', new Uint8Array(), proto],
  ['devin', 'POST', '/devin/exa.api_server_pb.ApiServerService/GetCliModelConfigs', new Uint8Array(), proto],
];

it.each(requests)('does not wait for the storage in a request: %s %s %s', async (provider, method, route, body, headers) => {
  const f = await pool(provider);
  // The first request loads what is read once for the life of the plugin.
  expect((await f.ask(method, route, body, headers)).status).toBe(200);
  const sent = f.upstream.mock.calls.length;
  const { rounds, keys } = await f.count(async () => {
    // One alone, then several at once: they must not wait for each other's reads either.
    expect((await f.ask(method, route, body, headers)).status).toBe(200);
    for (const answer of await Promise.all([1, 2, 3].map(() => f.ask(method, route, body, headers)))) expect(answer.status).toBe(200);
  });
  expect({ rounds, keys }).toEqual({ rounds: 0, keys: [] });
  // A model list may come from the pool's memory; a model request always goes out.
  if (body === chat || body === responses) expect(f.upstream.mock.calls.length).toBe(sent + 4);
});

it.each<[string, number, string, (id: string) => object]>([
  ['disabled', 503, 'account.disable', id => ({ id })],
  ['removed', 503, 'account.remove', id => ({ id })],
  ['closed to the project', 403, 'account.setProjects', accountId => ({ accountId, projects: { onlySelected: true, rules: [{ projectId: 'project-other', role: 'primary' }] } })],
])('stops choosing an account as soon as it is %s', async (_, status, method, input) => {
  const f = await pool('codex');
  const send = () => f.ask('POST', '/v1/responses', responses);
  expect((await send()).status).toBe(200);
  const [account] = await f.host.harness.behavior.callRpc('account.list') as Array<{ id: string }>;
  const sent = f.upstream.mock.calls.length;
  await f.host.harness.behavior.callRpc(method, input(account!.id));
  expect((await send()).status).toBe(status);
  expect(f.upstream.mock.calls.slice(sent).filter(([input]) => String(input).endsWith('/responses'))).toEqual([]);
});
