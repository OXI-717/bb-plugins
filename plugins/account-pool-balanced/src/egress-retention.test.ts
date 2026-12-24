import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountEgress } from './account-egress.js';
import type { AccountSummary } from './contracts.js';
import { EgressDecisions } from './egress-decisions.js';
import { createAccountPoolPlugin } from './management-test-fixture.js';
import { vpnProof } from './vpn-test-fixture.js';

const DAY = 86_400_000;
const PROXY_URL = 'http://fixture-user:fixture-password@proxy.example:8080';
const exitProfile = { id: 'exit-one', version: 1, label: 'Fixture exit', node: 'node-one', hostIds: ['host-one'],
  transport: 'ssh-connect', endpoint: 'http://127.0.0.1:19081', dns: 'remote', ipv4: true, ipv6: false,
  failure: 'closed', expectedExit: ['192.0.2.1'], assurance: 'proxy-enforced' };
const exit = { id: exitProfile.id, version: 1 };
// The compact form in which the record holds thousands of decisions.
const pack = (map: object) => 'z1:' + deflateSync(JSON.stringify(map), { level: 1 }).toString('base64');
type Stored = { profiles: Array<{ id: string }>; bindings: Record<string, unknown>; pins: Record<string, unknown>;
  unassigned: Record<string, string[]>; assignmentBlocked: boolean; archived?: { decisions: number; pins: Record<string, number> }; retired?: string[] };

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** The whole plugin over one persisted store, restartable like a BB reload. */
async function pool() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'egress-retention-'));
  cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }));
  const clock = { now: 1_900_000_000_000 };
  const answer = async () => Response.json({ id: 'fixture-response' });
  const factory = createAccountPoolPlugin({ now: () => clock.now, fetch: answer, fetchIpv4: answer,
    vpnPayload: async at => vpnProof(at, 'connected'), usageUrl: 'data:application/json,{}' });
  // BB answers 404 for a deleted thread and never returns its deletedAt.
  const threads = new Map<string, 'missing' | 'unavailable'>();
  let host = createFakePluginHost({ pluginId: 'account-pool', dataDir, sdk: {
    hosts: { list: async () => [makeHostResponse({ id: 'host-one' })], get: async ({ hostId }) => makeHostResponse({ id: hostId }) },
    system: { providerStates: async () => ({ providers: [] }), config: async () => ({ primaryHostId: 'host-one' }) as never },
    plugins: { list: async () => ({ plugins: [{ id: 'account-pool', enabled: true }] }) as never },
    threads: { get: (async ({ threadId }: { threadId: string }) => {
      const state = threads.get(threadId);
      if (state) throw Object.assign(new Error('fixture'), state === 'missing' ? { status: 404, code: 'thread_not_found' } : { status: 503 });
      return { ...makeThreadResponse({ id: threadId, projectId: 'project-one', providerId: 'claude-code' }), environment: { hostId: 'host-one' } };
    }) as never },
  } });
  await host.bb.storage.kv.set('config', { anthropicUpstreamBaseUrl: 'https://model.example', vpnOnlyProviders: [] });
  await factory(host.bb);
  let service = host.harness.behavior.runService('hub');
  const stop = async () => { service.controller.abort(); await service.done; };
  cleanups.push(async () => { await stop(); await host.harness.lifecycle.dispose(); });
  vi.spyOn(globalThis, 'fetch').mockImplementation(answer);
  // The exit each conversation was actually given.
  const exits = new Map<string, string | null>();
  const acquire = AccountEgress.prototype.acquire;
  vi.spyOn(AccountEgress.prototype, 'acquire').mockImplementation(async function (this: AccountEgress, id, key) {
    const route = await acquire.call(this, id, key);
    if (key) exits.set(key, route.profile && `${route.profile.id}:${route.profile.version}`);
    return route;
  });
  vi.spyOn(AccountEgress.prototype, 'expire');
  const rpc = <T = unknown>(method: string, input: unknown = null) => host.harness.behavior.callRpc(method, input) as Promise<T>;
  await rpc('account.add', { provider: 'claude', source: { kind: 'api-key', apiKey: 'fixture-key' }, label: null, priority: 100 });
  const account = (await rpc<AccountSummary[]>('account.list'))[0]!;
  const threadKey = (thread: string) => JSON.stringify(['host-one', 'project-one', thread, 'claude']);
  const clientKey = (name: string, session: string) => JSON.stringify(['claude', JSON.stringify([`external_${name}`, 'project-one']), `session:${session}`]);
  const send = async (token: string, session: string, key: string) => {
    const response = await host.harness.behavior.fetchHttp('POST', '/v1/messages', {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-fixture', messages: [], metadata: { user_id: JSON.stringify({ session_id: session }) } }),
    });
    await response.text();
    const error = response.headers.get('x-bb-pool-error');
    return { status: response.status, exit: exits.get(key), ...(error ? { error } : {}) };
  };
  return { clock, rpc, account, threads, threadKey, clientKey, host: () => host,
    stored: () => host.bb.storage.kv.get<Stored>('account-egress-v1') as Promise<Stored>,
    /** A record at its hard limit, as an older version saves it. */
    async fill(pins: number, unassigned: number) {
      const state = await this.stored();
      await host.bb.storage.kv.set('account-egress-v1', { ...state, assignmentBlocked: true,
        pins: pack(Object.fromEntries(Array.from({ length: pins }, (_, i) => [threadKey(`pinned-${i}`), { accountId: account.id, ref: exit }]))),
        unassigned: pack(Object.fromEntries(Array.from({ length: unassigned }, (_, i) => [threadKey(`plain-${i}`), [account.id]]))) });
    },
    /** What the pool remembers of a conversation that it served without a saved decision. */
    observe(thread: string, at = clock.now) {
      host.bb.storage.database().prepare('INSERT INTO pool_observation VALUES (?, ?, ?)')
        .run(JSON.stringify(['thread', 'claude', 'host-one', 'project-one', thread]), account.id, at);
    },
    /** The event BB sends once when it deletes a thread. */
    deleted: (thread: string) => host.harness.behavior.emitThreadEvent('thread.deleted',
      { thread: makeThreadResponse({ id: thread, projectId: 'project-one', deletedAt: clock.now }) }),
    async retention() {
      const run = host.harness.behavior.runService('egress-retention');
      // The first pass runs at once; the next one is an hour away.
      await vi.waitFor(() => expect(AccountEgress.prototype.expire).toHaveBeenCalled());
      await vi.mocked(AccountEgress.prototype.expire).mock.results.at(-1)!.value;
      run.controller.abort();
      await run.done;
    },
    async reload() { await stop(); host = await host.harness.lifecycle.reload(factory); service = host.harness.behavior.runService('hub'); },
    async ask(thread: string) {
      const env = await host.harness.behavior.resolveProviderEnv('claude-code', { threadId: thread, projectId: 'project-one', hostId: 'host-one' });
      return send(env.find(entry => entry.name === 'ANTHROPIC_AUTH_TOKEN')!.value as string, thread, threadKey(thread));
    },
    /** A client outside BB with its own key, which names its own conversations. */
    async client(name: string) {
      const file = path.join(dataDir, `${name}.token`);
      expect((await host.harness.behavior.runCli(['client', 'add', name, '--output', file, '--project', 'project-one'])).exitCode).toBe(0);
      const token = (await fs.readFile(file, 'utf8')).trim();
      return (session: string) => send(token, session, clientKey(name, session));
    } };
}

it('assigns a new proxy from a registry that an older version left full', async () => {
  const f = await pool();
  await f.rpc('egress.configure', exitProfile);
  await f.rpc('egress.bind', { accountId: f.account.id, ref: exit });
  await f.fill(1024, 3072);
  // Served while the registry was full, so no decision was saved for it.
  f.observe('unrecorded');
  await f.reload();
  await f.rpc('egress.proxy', { accountId: f.account.id, url: PROXY_URL });
  const status = await f.rpc<Stored>('egress.status');
  expect(status.assignmentBlocked).toBe(false);
  const proxy = `${(status.bindings[f.account.id] as { id: string }).id}:1`;
  expect(proxy).toMatch(/^proxy-/);
  // A new conversation uses the new proxy; started ones keep the exit they had.
  expect(await f.ask('fresh')).toEqual({ status: 200, exit: proxy });
  for (const thread of ['pinned-0', 'pinned-1023', 'unrecorded']) expect(await f.ask(thread)).toEqual({ status: 200, exit: 'exit-one:1' });
  // A conversation recorded without a profile still follows the account.
  expect(await f.ask('plain-0')).toEqual({ status: 200, exit: proxy });
  await f.reload();
  for (const thread of ['pinned-0', 'pinned-1023', 'unrecorded']) expect(await f.ask(thread)).toEqual({ status: 200, exit: 'exit-one:1' });
});

it('refuses a new conversation before anything is sent while no storage can hold its exit, until a thread is deleted', async () => {
  const f = await pool();
  await f.rpc('egress.configure', exitProfile);
  await f.rpc('egress.bind', { accountId: f.account.id, ref: exit });
  await f.fill(4096, 0);
  f.host().bb.storage.database().prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 65536)
    INSERT INTO pool_egress_decision (session_key, account_id, profile_id, profile_version, last_used_at) SELECT 'older-' || i, ?, ?, 1, 1 FROM n`).run(f.account.id, exit.id);
  await f.reload();
  const summary = async () => (await f.rpc<AccountSummary[]>('account.list'))[0]!, before = await summary();
  vi.mocked(globalThis.fetch).mockClear();
  expect(await f.ask('fresh')).toEqual({ status: 503, error: 'POOL_EGRESS_UNAVAILABLE', exit: undefined });
  expect(globalThis.fetch).not.toHaveBeenCalled();
  // The refusal says nothing about the account: no error, no pause, no place kept in its queue.
  expect(await summary()).toEqual(before);
  expect(await f.ask('pinned-0')).toEqual({ status: 200, exit: 'exit-one:1' });
  expect((await f.deleted('pinned-1')).errors).toEqual([]);
  expect(await f.ask('fresh')).toEqual({ status: 200, exit: 'exit-one:1' });
});

it('refuses new conversations only to the client that has used up its share of storage, and frees it with the key', async () => {
  const f = await pool();
  await f.rpc('egress.configure', exitProfile);
  await f.rpc('egress.bind', { accountId: f.account.id, ref: exit });
  const team = await f.client('team'), other = await f.client('team-two'), served = { status: 200, exit: 'exit-one:1' };
  expect(await team('first')).toEqual(served);
  // The last one belongs to a key that an older version revoked without this cleanup.
  new EgressDecisions(f.host().bb.storage.database()).save([...Array.from({ length: 16_384 }, (_, i) => f.clientKey('team', `older-${i}`)), f.clientKey('gone', 'older')]
    .map(key => ({ key, decision: { pin: { accountId: f.account.id, ref: exit } }, lastUsedAt: 1 })));
  vi.mocked(globalThis.fetch).mockClear();
  expect(await team('second')).toEqual({ status: 503, error: 'POOL_EGRESS_UNAVAILABLE', exit: undefined });
  expect(globalThis.fetch).not.toHaveBeenCalled();
  const logged = () => f.host().harness.inspection.logEntries.map(entry => JSON.stringify(entry)).filter(line => line.includes('saved route decisions'));
  expect(logged()).toEqual([expect.stringContaining('(CLIENT_STORAGE_FULL, external_team)')]);
  for (const session of ['first', 'older-0']) expect(await team(session)).toEqual(served);
  expect(await other('second')).toEqual(served);
  expect(await f.ask('fresh')).toEqual(served);
  expect(logged()).toHaveLength(1);
  for (const name of ['team', 'gone']) expect(await f.host().harness.behavior.runCli(['client', 'revoke', name])).toMatchObject({ exitCode: 0 });
  expect((await f.rpc<Stored>('egress.status')).archived).toBeUndefined();
  expect(Object.keys((await f.stored()).pins)).toEqual([f.clientKey('team-two', 'second'), f.threadKey('fresh')]);
});

it('forgets the saved exit of a deleted thread only after the retention, when BB answers that it is gone', async () => {
  const f = await pool();
  await f.rpc('egress.configure', exitProfile);
  await f.rpc('egress.bind', { accountId: f.account.id, ref: exit });
  for (const thread of ['missing', 'unavailable', 'returned', 'chosen', 'archived']) expect((await f.ask(thread)).exit).toBe('exit-one:1');
  await f.rpc('thread.switchAccount', { threadId: 'chosen', accountId: f.account.id });
  for (const thread of ['missing', 'unavailable', 'returned', 'chosen']) expect((await f.deleted(thread)).errors).toEqual([]);
  expect(Object.keys((await f.stored()).pins)).toEqual([f.threadKey('archived')]);
  f.threads.set('missing', 'missing').set('unavailable', 'unavailable').set('chosen', 'missing').set('archived', 'missing');
  await f.retention();
  expect((await f.rpc<Stored>('egress.status')).archived).toEqual({ decisions: 4, pins: { 'exit-one:1': 4 } });
  f.clock.now += 31 * DAY;
  await f.retention();
  expect((await f.rpc<Stored>('egress.status')).archived).toEqual({ decisions: 3, pins: { 'exit-one:1': 3 } });
  // A new exit for the account reaches none of the conversations that kept theirs.
  await f.rpc('egress.proxy', { accountId: f.account.id, url: PROXY_URL });
  // The client session inside a thread is observed as well, but needs no decision of its own.
  expect((await f.rpc<Stored>('egress.status')).archived).toEqual({ decisions: 3, pins: { 'exit-one:1': 3 } });
  f.threads.clear();
  for (const thread of ['unavailable', 'returned', 'chosen', 'archived']) expect((await f.ask(thread)).exit).toBe('exit-one:1');
  expect((await f.ask('missing')).exit).toMatch(/^proxy-/);
});

it('saves no exit for a conversation that its project admitted only temporarily', async () => {
  const f = await pool();
  await f.rpc('egress.configure', exitProfile);
  await f.rpc('egress.bind', { accountId: f.account.id, ref: exit });
  await f.fill(4096, 0);
  f.observe('temporary');
  await f.rpc('account.setProjects', { accountId: f.account.id, projects: { onlySelected: true, rules: [{ projectId: 'project-other', role: 'inherit' }] } });
  await f.reload();
  expect((await f.stored()).assignmentBlocked).toBe(false);
  await f.rpc('egress.proxy', { accountId: f.account.id, url: PROXY_URL });
  await f.rpc('account.setProjects', { accountId: f.account.id, projects: { onlySelected: false, rules: [] } });
  expect((await f.ask('temporary')).exit).toMatch(/^proxy-/);
  expect((await f.ask('pinned-0')).exit).toBe('exit-one:1');
});

it('reports archived decisions and lets the operator retire a profile for new assignments', async () => {
  const f = await pool(), cli = (...argv: string[]) => f.host().harness.behavior.runCli(argv);
  await f.rpc('egress.configure', exitProfile);
  await f.rpc('egress.bind', { accountId: f.account.id, ref: exit });
  expect(await f.rpc('egress.status')).not.toHaveProperty('archived');
  expect(await f.rpc('egress.status')).not.toHaveProperty('retired');
  await f.fill(4096, 0);
  await f.reload();
  const { decisions, archived, maxArchived } = (await f.rpc<{ routeTracking: Record<string, number> }>('status.get')).routeTracking;
  expect(decisions! + archived!).toBe(4096);
  expect((await cli('status')).stdout).toContain(`${decisions}/4096 decisions;`);
  expect((await cli('status')).stdout).toContain(`; ${archived}/${maxArchived} archived`);
  // The thread picker still names the home of an archived conversation.
  expect((await f.stored()).pins).not.toHaveProperty([f.threadKey('pinned-0')]);
  expect(await f.rpc('thread.accountChoices', { threadId: 'pinned-0' })).toMatchObject({ currentAccountId: f.account.id, pinned: true });
  expect((await cli('egress', 'retire', 'exit-one', '1')).exitCode).toBe(0);
  expect((await f.rpc<Stored>('egress.status')).retired).toEqual(['exit-one:1']);
  await f.rpc('egress.bind', { accountId: f.account.id, ref: null });
  await expect(f.rpc('egress.bind', { accountId: f.account.id, ref: exit })).rejects.toThrow('retired');
  expect((await f.ask('pinned-0')).exit).toBe('exit-one:1');
  expect((await cli('egress', 'restore', 'exit-one', '1')).exitCode).toBe(0);
  await f.rpc('egress.bind', { accountId: f.account.id, ref: exit });
  expect((await cli('egress', 'retire', 'exit-two', '1')).exitCode).not.toBe(0);
});

it('tells the operator that the retired list is damaged and offers no version until one is restored', async () => {
  const f = await pool(), cli = (...argv: string[]) => f.host().harness.behavior.runCli(argv);
  const damagedInLog = () => f.host().harness.inspection.logEntries.filter(entry => entry.message.includes('retired egress profiles is damaged')).length;
  for (const id of ['exit-one', 'exit-two']) await f.rpc('egress.configure', { ...exitProfile, id });
  await f.rpc('egress.bind', { accountId: f.account.id, ref: exit });
  expect((await cli('egress', 'retire', 'exit-two', '1')).exitCode).toBe(0);
  await f.reload();
  expect(damagedInLog()).toBe(0);
  const { kv } = f.host().bb.storage;
  await kv.set('account-egress-retired-v1', [...await kv.get<string[]>('account-egress-retired-v1') ?? [], null]);
  await f.reload();
  expect(damagedInLog()).toBe(1);
  expect(JSON.parse((await cli('egress', 'status', '--json')).stdout!)).toMatchObject({ retired: ['exit-one:1', 'exit-two:1'], retiredDamaged: true });
  await expect(f.rpc('egress.bind', { accountId: f.account.id, ref: { id: 'exit-two', version: 1 } })).rejects.toThrow('damaged');
  expect(await f.ask('started')).toEqual({ status: 200, exit: 'exit-one:1' });
  // A proxy saved now is new, so the damaged list cannot have named it.
  await f.rpc('egress.proxy', { accountId: f.account.id, url: PROXY_URL });
  expect((await f.ask('fresh')).exit).toMatch(/^proxy-/);
  expect(await cli('egress', 'restore', 'exit-one', '1')).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('damaged list was replaced') });
  expect((await cli('egress', 'retire', 'exit-two', '1')).stdout).not.toContain('damaged');
  const status = await f.rpc<Stored>('egress.status');
  expect(status).not.toHaveProperty('retiredDamaged');
  expect(status.retired).toContain('exit-two:1');
  await f.rpc('egress.bind', { accountId: f.account.id, ref: exit });
  await expect(f.rpc('egress.bind', { accountId: f.account.id, ref: { id: 'exit-two', version: 1 } })).rejects.toThrow('retired');
});
