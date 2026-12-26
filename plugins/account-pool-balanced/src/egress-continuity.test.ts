import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import {ThreadAccountSelection} from './thread-account-selection.js';
import { AccountEgress } from './account-egress.js';
import { createHub } from './hub.js';
import { accountPoolConfigSchema, type PoolProvider } from './contracts.js';
import { ACCOUNT_QUEUE_MAX_WAIT_MS } from './account-admission.js';
import { AccountStore, PoolAffinityStore, QuotaStore, QUOTA_MIGRATIONS } from './store.js';

// The provider is a stubbed fetch here. Show it the body and the route that the real one hides in its dispatcher.
vi.mock('./upstream-transport.js', async original => ({ ...await original<typeof import('./upstream-transport.js')>(),
  fetchWithoutCopy: (input: RequestInfo | URL, init: RequestInit | undefined, dispatcher: unknown) => fetch(input, { ...init, dispatcher } as RequestInit) }));

const TTL = 30 * 60 * 1000;
const profile = { id: 'fixture-exit', version: 1, label: 'Fixture exit', node: 'fixture-node',
  hostIds: ['host-one'], transport: 'ssh-connect' as const, endpoint: 'http://127.0.0.1:19081',
  dns: 'remote' as const, ipv4: true as const, ipv6: false as const, failure: 'closed' as const,
  expectedExit: ['192.0.2.1'], assurance: 'proxy-enforced' as const };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function fixture(provider: PoolProvider = 'claude', threadBound = true) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'egress-continuity-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const host = createFakePluginHost({ pluginId: 'fixture-pool', dataDir: dir });
  cleanups.push(() => host.harness.lifecycle.dispose());
  let now = 1900000000000;
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, 'secrets'));
  await accounts.initialize();
  const common = { provider, kind: provider === 'codex' ? 'oauth' as const : 'api-key' as const, label: 'Fixture', email: null,
    accountUuid: null, subscriptionType: null, rateLimitTier: null, enabled: true, autopilotAllowed: true };
  const add = (key: string, priority: number) => accounts.add({ ...common, priority,
    ...(provider === 'codex' ? { codexAccountId: key } : {}) }, provider === 'codex'
      ? { kind: 'oauth', accessToken: key, refreshToken: 'fixture-refresh', expiresAt: now + 365 * 86400000 }
      : { kind: 'api-key', apiKey: key });
  const a = await add('fixture-a', 100), b = await add('fixture-b', 200);
  const db = host.bb.storage.database(); for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const quotas = new QuotaStore(db), affinity = new PoolAffinityStore(db);
  const affinityKey = JSON.stringify([provider, JSON.stringify(['host-one', 'project-one']), 'session:original']);
  const sessionKey = threadBound ? JSON.stringify(['host-one', 'project-one', 'original', provider]) : affinityKey;
  const egressInstances: AccountEgress[] = [];
  const newEgress = async () => {
    const e = new AccountEgress(host.bb.storage.kv, async () => 'host-one', async () => provider === 'claude' || provider === 'codex');
    egressInstances.push(e); await e.initialize(); return e;
  };
  let egress = await newEgress();
  const manual=new ThreadAccountSelection(host.bb.storage.kv,async id=>(await accounts.list()).some(a=>a.id===id));
  cleanups.push(async () => { for (const e of egressInstances) await e.close(); });
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [], vpnGuardEnabled: true, vpnPolicyVersion: 2, pinnedFailover:true });
  let guardAllowed = true;
  let guardAction = async () => {};
  const sends: Array<{ key: string | null; assigned: boolean; model: string }> = [];
  const versions: Array<number | null> = [];
  let responseHeaders: Record<string, string> = {};
  let stream: string | null = null;
  let status: number | ((key: string | null) => number) = 200;
  const transport = (assigned: boolean): typeof fetch => async (_input, init) => {
    const headers = new Headers(init?.headers);
    const key = headers.get('x-api-key') ?? headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
    sends.push({ key, assigned,
      model: JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString()).model });
    if (stream) return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    return Response.json({ id: 'fixture-response' }, { headers: responseHeaders, status: typeof status === 'number' ? status : status(key) });
  };
  vi.stubGlobal('fetch', transport(true));
  const hubs: Array<{ controller: AbortController; done: Promise<void> }> = [];
  cleanups.push(async () => { for (const h of hubs) h.controller.abort(); await Promise.all(hubs.map(h => h.done)); });
  const newHub = () => {
    const hub = createHub({ route: '/pool', accounts, quotas, affinity, getSettings: () => settings,
      hubTokens: { authenticate: async () => 'host-one', list: async () => [],
        authenticateContext: async token => ({ hostId: 'host-one', projectId: 'project-one',
          ...(threadBound ? { threadId: token!.replace(/^auto:/, '') } : {}),
          ...(token!.startsWith('auto:') ? { purpose: 'autopilot' as const } : {}) }) },
      accountRoute: async (id, key) => { const route = await egress.acquire(id, key); if (key) versions.push(route.profile?.version ?? null); return route; },
      manualRouteAccount:key=>manual.get(key),
      allowsReserve:key=>manual.allowsReserve(key),
      quotaRouteMatches:(key,home,target,route)=>egress.quotaRouteMatches(key,home,target,route),
      pinnedRouteAccount: key => egress.pinnedAccount(key),
      guardCheck: async () => { await guardAction(); if (!guardAllowed) throw Error('fixture guard refusal'); return 'direct'; },
      fetch: transport(false), fetchIpv4: transport(false), now: () => now });
    // No usage, login or refresh operations: only the actual model forwarding path.
    vi.spyOn(hub, 'refreshUsage').mockResolvedValue();
    const controller = new AbortController(), done = hub.start(controller.signal); hubs.push({ controller, done });
    return hub;
  };
  let hub = newHub();
  return { accounts, quotas, affinity, a, b, sends, versions, sessionKey, affinityKey,
    egress: () => egress, settings, manual,
    advance: (ms = TTL + 1) => { now += ms; },
    guard: (allowed: boolean) => { guardAllowed = allowed; },
    onGuard: (action: () => Promise<void>) => { guardAction = action; },
    status: (value: typeof status) => { status = value; },
    headers: (value: Record<string, string>) => { responseHeaders = value; },
    stream: (value: string) => { stream = value; },
    async seedAssigned() {
      await egress.configure(profile); await egress.bind(a.id, { id: profile.id, version: 1 });
      await egress.acquire(a.id, sessionKey);
      affinity.putBinding(affinityKey, { accountId: a.id, lastUsedAt: now });
      affinity.putProjectActiveAccount(provider, 'project-one', b.id);
      await egress.configure({ ...profile, version: 2, endpoint: 'http://127.0.0.1:19082' });
      await egress.bind(a.id, { id: profile.id, version: 2 });
      hubs.at(-1)!.controller.abort(); await hubs.at(-1)!.done; hub = newHub();
    },
    async restart() {
      hubs.at(-1)!.controller.abort(); await hubs.at(-1)!.done;
      egress = await newEgress(); hub = newHub();
    },
    async request(thread = 'original', model = provider === 'codex' ? 'codex-fixture-model' : 'claude-sonnet-fixture', autopilot = false) {
      now += 1001; // Preserve the configured 1000ms Claude pacing, without sleeps.
      const response = await hub.handle(new Request(`http://localhost/pool/${provider === 'codex' ? 'codex/v1/responses' : 'v1/messages'}`, {
        method: 'POST', headers: { authorization: `Bearer ${autopilot ? 'auto:' : ''}${thread}`, 'content-type': 'application/json', 'session_id': thread },
        body: JSON.stringify({ model, messages: [], metadata: { user_id: JSON.stringify({ session_id: thread }) } }),
      }), provider);
      await response.clone().text(); return response;
    },
  };
}

it('restores Codex pins using provider session affinity without a BB thread binding or a model substitution', async () => {
  const f = await fixture('codex', false); await f.seedAssigned(); f.advance(); await f.restart();
  expect((await f.request('ordinary')).status).toBe(200);
  expect(f.sends.at(-1)?.key).toBe('fixture-b');
  for (const model of ['codex-fixture-model', 'another-supported-fixture-model']) {
    expect((await f.request('original', model)).status).toBe(200);
    expect(f.sends.at(-1)).toEqual({ key: 'fixture-a', assigned: true, model });
    expect(f.versions.at(-1)).toBe(1);
  }
});

for (const reason of ['disabled', 'removed', 'project', 'purpose', 'quota', 'shared-quota', 'family', 'schedule', 'cap'] as const) {
  it(`fails over from an ineligible saved account (${reason}) before any upstream with another eligible account present`, async () => {
    const f = await fixture(); await f.seedAssigned(); f.advance(); await f.restart();
    if (reason === 'disabled') await f.accounts.setEnabled(f.a.id, false);
    if (reason === 'removed') await f.accounts.remove(f.a.id);
    if (reason === 'project') await f.accounts.setProjects(f.a.id, { onlySelected: true, rules: [{ projectId: 'other-project', role: 'inherit' }] });
    if (reason === 'purpose') await f.accounts.setAutopilotAllowed(f.a.id, false, true);
    if (reason === 'quota') f.quotas.put({ ...f.quotas.get(f.a.id), error: 'Fixture unavailable' });
    if (reason === 'shared-quota') f.quotas.put({ ...f.quotas.get(f.a.id), fiveHourUtilization: 1, fiveHourResetAt: 2000000000000 });
    if (reason === 'family') f.quotas.put({ ...f.quotas.get(f.a.id), familyWeekly: { ...f.quotas.get(f.a.id).familyWeekly,
      sonnet: { utilization: 1, resetAt: 2000000000000, status: null, observedAt: 1900000000000, source: 'header' } } });
    if (reason === 'schedule') await f.accounts.setPolicy(f.a.id, { enabled: true, fiveHourKeep: null, weeklyKeep: null,
      reserveDrainHours: null, schedule: { timeZone: 'UTC', intervals: [] } });
    if (reason === 'cap') await f.accounts.setCap(f.a.id, { early: 0, late: 0 });
    const response = await f.request('original', 'claude-sonnet-fixture', reason === 'purpose');
    expect(response.status).toBe(200);
    expect(f.sends.at(-1)?.key).toBe('fixture-b');
    expect(f.egress().snapshot().pins[f.sessionKey]).toEqual({ accountId: f.a.id, ref: { id: profile.id, version: 1 } });
  });
}

it('keeps Guard refusal ahead of all assigned and direct upstream traffic', async () => {
  const f = await fixture(); await f.seedAssigned(); f.advance(); await f.restart(); f.guard(false);
  await expect(f.request()).rejects.toThrow('fixture guard refusal'); expect(f.sends).toEqual([]);
});

it('rechecks the pinned account policy after the awaited Guard before dispatch', async () => {
  const f = await fixture(); await f.seedAssigned(); f.advance(); await f.restart();
  let checks = 0;
  f.onGuard(async () => { if (++checks === 2) await f.accounts.setEnabled(f.a.id, false); });
  const response = await f.request();
  expect(response.status).toBe(200);
  expect(f.sends.at(-1)?.key).toBe('fixture-b');
});

it('still enforces the shared admission deadline for the pinned account with another account available', async () => {
  const f = await fixture(); await f.seedAssigned(); f.advance(); await f.restart();
  const snapshot = f.accounts.withSnapshot.bind(f.accounts);
  f.accounts.withSnapshot = action => snapshot(rows => { f.advance(ACCOUNT_QUEUE_MAX_WAIT_MS + 1); return action(rows); });
  const response = await f.request();
  expect(response.status).toBe(503); expect(response.headers.get('x-bb-pool-error')).toBe('POOL_QUEUE_TIMEOUT');
  expect(f.sends).toEqual([]);
});

it('retains the assigned route after unbind and returns one provider refusal without replay or account failover', async () => {
  const f = await fixture(); await f.seedAssigned(); await f.egress().bind(f.a.id, null); f.advance(); await f.restart(); f.status(429);
  expect((await f.request()).status).toBe(429);
  expect(f.sends).toEqual([{ key: 'fixture-a', assigned: true, model: 'claude-sonnet-fixture' }]); expect(f.versions).toEqual([1]);
});

it('routes a warm conversation through a newly assigned profile without provider replay', async () => {
  const f = await fixture(); await f.request();
  await f.egress().configure(profile); await f.egress().bind(f.a.id,{id:profile.id,version:1});
  f.status(500); f.sends.length=0;
  expect((await f.request()).status).toBe(500);
  expect(f.sends).toEqual([{key:'fixture-a',assigned:true,model:'claude-sonnet-fixture'}]);
});

it.each([true,false])('returns home after quota recovery; fallback assigned=%s',async assigned=>{
 const f=await fixture();await f.seedAssigned();
 if(assigned)await f.egress().bind(f.b.id,{id:profile.id,version:1});
 f.quotas.put({...f.quotas.get(f.a.id),fiveHourUtilization:1,fiveHourResetAt:2000000000000});
 expect((await f.request()).status).toBe(200);
 expect(f.sends.at(-1)).toMatchObject({key:'fixture-b',assigned});
 expect(f.egress().pinnedAccount(f.sessionKey)).toBe(f.a.id);
 f.quotas.put({...f.quotas.get(f.a.id),fiveHourUtilization:0});
 expect((await f.request()).status).toBe(200);
 expect(f.sends.at(-1)).toMatchObject({key:'fixture-a',assigned:true});
});
async function lentFixture(projectId: string, pinnedFailover: boolean) {
  const f = await fixture(); f.settings.pinnedFailover = pinnedFailover;
  await f.egress().configure(profile); await f.egress().bind(f.a.id, { id: profile.id, version: 1 });
  await f.accounts.setProjects(f.a.id, { onlySelected: true, rules: [{ projectId, role: 'inherit' }] });
  await f.accounts.setDrainOnce(f.a.id, true, true);
  expect((await f.request()).status).toBe(200);
  expect(f.sends.at(-1)).toMatchObject({ key: 'fixture-a', assigned: true });
  return f;
}

it.each([false, true])('keeps no saved home from a temporary all-projects admission (pinnedFailover=%s)', async pinnedFailover => {
  const f = await lentFixture('other-project', pinnedFailover);
  expect(f.egress().snapshot().pins).toEqual({});
  await f.accounts.setDrainOnce(f.a.id, false);
  expect((await f.request()).status).toBe(200);
  expect(f.sends.at(-1)?.key).toBe('fixture-b');
});

it.each([false, true])('keeps an earlier saved exit when only the temporary admission now lets the project in (restart=%s)', async restart => {
  const f = await fixture();
  await f.seedAssigned(); // Saved home on account a with exit version 1; the account is bound to version 2 now.
  if (restart) await f.restart();
  await f.accounts.setProjects(f.a.id, { onlySelected: true, rules: [{ projectId: 'other-project', role: 'inherit' }] });
  await f.accounts.setDrainOnce(f.a.id, true, true);
  expect((await f.request()).status).toBe(200);
  expect(f.sends.at(-1)).toMatchObject({ key: 'fixture-a', assigned: true });
  expect(f.versions).toEqual([1]);
});

it('still saves the home of a project the account serves without the temporary admission', async () => {
  const f = await lentFixture('project-one', false);
  expect(f.egress().pinnedAccount(f.sessionKey)).toBe(f.a.id);
});

it.each([false, true])('refuses a manual choice that outlived the temporary admission until it changes (pinnedFailover=%s)', async pinnedFailover => {
  const f = await lentFixture('other-project', pinnedFailover);
  await f.manual.set(f.sessionKey, f.a.id);
  expect((await f.request()).status).toBe(200);
  await f.accounts.setDrainOnce(f.a.id, false);
  const sent = f.sends.length;
  expect((await f.request()).status).not.toBe(200);
  expect(f.sends).toHaveLength(sent);
  await f.manual.set(f.sessionKey, null);
  expect((await f.request()).status).toBe(200);
  expect(f.sends.at(-1)?.key).toBe('fixture-b');
});

it('uses ordinary no-eligible response when all accounts are disabled',async()=>{
 const f=await fixture();await f.seedAssigned();
 await f.accounts.setEnabled(f.a.id,false);await f.accounts.setEnabled(f.b.id,false);
 const r=await f.request();expect(r.status).not.toBe(200);
 expect(r.headers.get('x-bb-pool-error')).not.toBe('POOL_EGRESS_UNAVAILABLE');expect(f.sends).toEqual([]);
});

it('leaves an unsupported provider on ordinary selection without registering a route decision', async () => {
  const f = await fixture('kimi');
  expect((await f.request('ordinary', 'kimi-fixture')).status).toBe(200);
  expect(f.sends.at(-1)?.assigned).toBe(false); expect(f.egress().snapshot().unassigned).toEqual({});
});

for (const mode of ['ttl', 'restart'] as const) {
  it(`uses the eligible saved account before ordinary selection after ${mode}`, async () => {
    const f = await fixture(); await f.seedAssigned(); f.advance();
    if (mode === 'restart') await f.restart();
    // Both remain eligible; the actual ordinary selector prefers B.
    expect((await f.request('ordinary')).status).toBe(200);
    expect(f.sends).toEqual([{ key: 'fixture-b', assigned: false, model: 'claude-sonnet-fixture' }]);
    expect((await f.request()).status).toBe(200);
    expect(f.sends.at(-1)).toEqual({ key: 'fixture-a', assigned: true, model: 'claude-sonnet-fixture' });
    expect(f.versions.at(-1)).toBe(1);
    expect(f.egress().snapshot().pins[f.sessionKey]).toEqual({ accountId: f.a.id, ref: { id: profile.id, version: 1 } });
  });
}

it('keeps exhausted home by default and returns its reset reason',async()=>{
 const f=await fixture();await f.seedAssigned();f.settings.pinnedFailover=false;
 f.quotas.put({...f.quotas.get(f.a.id),fiveHourUtilization:1,fiveHourResetAt:2000000000000});
 const r=await f.request();expect(r.status).toBe(403);
 expect(r.headers.get('x-bb-pool-error')).toBe('POOL_QUOTA_EXHAUSTED');
 const text = await r.text();
 expect(text).toContain(new Date(2000000000000).toISOString());
 expect(text).toContain('Закреплённый за этим разговором аккаунт');
 expect(text).toContain('The account pinned to this conversation');
 expect(text).toContain('pinnedFailover=false');
 expect(text).toContain('Other permitted accounts are available');
 expect(text).toContain('«Пул»');
 expect(text).not.toContain('Provider quota exhausted');
 expect(f.sends).toEqual([]);
});

it.each(['quota', 'project', 'purpose', 'model', 'manual'] as const)('avoids misleading exit advice for %s', async reason => {
  const f = await fixture();
  await f.seedAssigned();
  f.settings.pinnedFailover = false;
  weekly(f, 1);
  if (reason === 'quota') f.quotas.put({ ...f.quotas.get(f.b.id), sevenDayUtilization: 1, sevenDayResetAt: 2000000000000 });
  if (reason === 'project') await f.accounts.setProjects(f.b.id, { onlySelected: true, rules: [{ projectId: 'other', role: 'inherit' }] });
  if (reason === 'purpose') await f.accounts.setAutopilotAllowed(f.b.id, false, true);
  if (reason === 'model') await f.accounts.setModelRules(f.b.id, [{ pattern: 'claude-sonnet-fixture', mode: 'deny' }]);
  if (reason === 'manual') await f.manual.set(f.sessionKey, f.a.id);
  const response = await f.request('original', 'claude-sonnet-fixture', reason === 'purpose');
  expect(response.status).toBe(403);
  const text = await response.text();
  expect(text).not.toMatch(/pinnedFailover|Other permitted accounts/);
  if (reason !== 'manual') expect(text).toContain('Provider quota exhausted');
});

it('explains a missing saved home before selection without changing the error code', async () => {
  const f = await fixture();
  await f.seedAssigned();
  f.settings.pinnedFailover = false;
  await f.accounts.remove(f.a.id);
  const response = await f.request();
  expect(response.headers.get('x-bb-pool-error')).toBe('POOL_NO_ACCOUNTS');
  expect(await response.text()).toContain('pinnedFailover=false');
});

it('keeps threshold details for a pinned conversation without a BB thread', async () => {
  const f = await fixture('codex', false);
  await f.seedAssigned();
  f.settings.pinnedFailover = false;
  f.settings.switchThreshold = 0.9;
  weekly(f);
  const response = await f.request();
  expect(response.headers.get('x-bb-pool-error')).toBe('POOL_QUOTA_THRESHOLD');
  const text = await response.text();
  expect(text).toContain('threshold 90%');
  expect(text).toContain('pinnedFailover=false');
  expect(text).not.toMatch(/«Пул»|thread header/);
});
it.each([true,false])('applies manual account immediately with own route assigned=%s and returns home',async assigned=>{
 const f=await fixture();await f.seedAssigned();f.settings.pinnedFailover=false;
 if(assigned)await f.egress().bind(f.b.id,{id:profile.id,version:1});
 await f.request();await f.manual.set(f.sessionKey,f.b.id);
 expect((await f.request()).status).toBe(200);expect(f.sends.at(-1)).toMatchObject({key:'fixture-b',assigned});
 await f.restart();expect((await f.request()).status).toBe(200);expect(f.sends.at(-1)?.key).toBe('fixture-b');
 await f.manual.set(f.sessionKey,null);expect((await f.request()).status).toBe(200);
 expect(f.sends.at(-1)).toMatchObject({key:'fixture-a',assigned:true});
});

// The saved route is version 1 even though the home account now uses version 2.
async function quotaPair(provider: PoolProvider = 'claude') {
  const f = await fixture(provider);
  await f.seedAssigned();
  f.settings.pinnedFailover = false;
  await f.egress().bind(f.b.id, { id: profile.id, version: 1 });
  return f;
}
function weekly(f: Awaited<ReturnType<typeof fixture>>, used = 0.9) {
  f.quotas.put({ ...f.quotas.get(f.a.id), sevenDayUtilization: used, sevenDayResetAt: 2000000000000 });
}

it('moves only an automatic quota pin to the same exit and returns home after recovery', async () => {
  const f = await quotaPair();
  f.settings.switchThreshold = 0.9;
  weekly(f, 0.89);
  expect((await f.request()).status).toBe(200);
  weekly(f);
  await f.restart();
  expect((await f.request()).status).toBe(200);
  expect(f.egress().pinnedAccount(f.sessionKey)).toBe(f.a.id);
  weekly(f, 0);
  expect((await f.request()).status).toBe(200);
  expect(f.sends.map(s => s.key)).toEqual(['fixture-a', 'fixture-b', 'fixture-a']);
  expect(f.versions).toEqual([1, 1, 1]);
});

it('admits a new conversation and a continuing one without assigned routes', async () => {
  const f = await fixture();
  f.settings.pinnedFailover = false;
  await f.request();
  weekly(f, 1);
  expect((await f.request()).status).toBe(200);
  expect((await f.request('new')).status).toBe(200);
  expect(f.sends.map(s => s.key)).toEqual(['fixture-a', 'fixture-b', 'fixture-b']);
  expect(f.sends.every(s => !s.assigned)).toBe(true);
});

it('does not turn a direct quota fallback into an assigned request', async () => {
  const f = await fixture();
  f.settings.pinnedFailover = false;
  await f.request();
  await f.egress().configure(profile);
  await f.egress().bind(f.b.id, { id: profile.id, version: 1 });
  weekly(f, 1);
  expect((await f.request()).status).toBe(403);
  expect(f.sends).toHaveLength(1);
});

it.each(['manual', 'direct', 'id', 'version', 'error', 'project', 'model', 'held', 'disabled-home', 'foreign-home'] as const)(
  'rejects an unsafe quota fallback before forwarding (%s)', async reason => {
    const f = await quotaPair();
    const acquire = vi.spyOn(f.egress(), 'acquire');
    weekly(f, 1);
    if (reason === 'manual') await f.manual.set(f.sessionKey, f.a.id);
    if (reason === 'disabled-home') await f.accounts.setEnabled(f.a.id, false);
    if (reason === 'foreign-home') await f.accounts.setProjects(f.a.id, { onlySelected: true, rules: [{ projectId: 'other', role: 'inherit' }] });
    if (reason === 'direct') await f.egress().bind(f.b.id, null);
    if (reason === 'id') {
      await f.egress().configure({ ...profile, id: 'alternate' });
      await f.egress().bind(f.b.id, { id: 'alternate', version: 1 });
    }
    if (reason === 'version') await f.egress().bind(f.b.id, { id: profile.id, version: 2 });
    if (reason === 'error') f.quotas.put({ ...f.quotas.get(f.a.id), sevenDayUtilization: null, error: 'unknown' });
    if (reason === 'project') await f.accounts.setProjects(f.b.id, { onlySelected: true, rules: [{ projectId: 'other', role: 'inherit' }] });
    if (reason === 'model') await f.accounts.setModelRules(f.b.id, [{ pattern: 'claude-sonnet-fixture', mode: 'deny' }]);
    if (reason === 'held') f.quotas.put({ ...f.quotas.get(f.b.id), heldUntil: 2000000000000 });
    expect((await f.request()).status).not.toBe(200);
    expect(acquire).not.toHaveBeenCalled();
    expect(f.sends).toHaveLength(0);
  });

it.each(['route', 'manual', 'quota', 'project', 'model'] as const)(
  'revalidates quota fallback at dispatch after Guard (%s)', async reason => {
    const f = await quotaPair();
    weekly(f, 1);
    let checks = 0;
    f.onGuard(async () => {
      if (++checks !== 2) return;
      if (reason === 'route') await f.egress().bind(f.b.id, null);
      if (reason === 'manual') await f.manual.set(f.sessionKey, f.a.id);
      if (reason === 'quota') f.quotas.put({ ...f.quotas.get(f.b.id), fiveHourUtilization: 1 });
      if (reason === 'project') await f.accounts.setProjects(f.b.id, { onlySelected: true, rules: [{ projectId: 'other', role: 'inherit' }] });
      if (reason === 'model') await f.accounts.setModelRules(f.b.id, [{ pattern: 'claude-sonnet-fixture', mode: 'deny' }]);
    });
    expect((await f.request()).status).not.toBe(200);
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(f.sends).toHaveLength(0);
  });

it.each(['claude', 'codex', 'retry-after', 'no-headers'] as const)(
  'returns assigned 429 once and reselects on the next request (%s)', async kind => {
    const f = await quotaPair(kind === 'codex' ? 'codex' : 'claude');
    f.status(429);
    f.headers(kind === 'claude' ? { 'anthropic-ratelimit-unified-7d-status': 'rejected' } :
      kind === 'codex' ? { 'x-codex-primary-used-percent': '100', 'x-codex-primary-reset-after-seconds': '60' } :
        kind === 'retry-after' ? { 'retry-after': '60' } : {});
    expect((await f.request()).status).toBe(429);
    expect(f.sends.map(s => s.key)).toEqual(['fixture-a']);
    f.status(200);
    f.headers({});
    expect((await f.request()).status).toBe(200);
    expect(f.sends.map(s => s.key)).toEqual(['fixture-a', 'fixture-b']);
    if (kind === 'retry-after' || kind === 'no-headers') {
      f.advance(60_000);
      expect((await f.request()).status).toBe(200);
      expect(f.sends.at(-1)?.key).toBe('fixture-a');
    }
  });

it('never replays a partially emitted response after switching accounts', async () => {
  const f = await quotaPair();
  weekly(f, 1);
  const event = 'event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n' +
    'event: error\ndata: {"error":{"type":"rate_limit_error"}}\n\n';
  f.stream(event);
  const response = await f.request();
  expect(await response.text()).toBe(event);
  expect(f.sends.map(s => s.key)).toEqual(['fixture-b']);
});

it('keeps Guard mandatory when a quota alternative exists', async () => {
  const f = await quotaPair();
  weekly(f, 1);
  f.guard(false);
  await expect(f.request()).rejects.toThrow('fixture guard refusal');
  expect(f.sends).toHaveLength(0);
});

it('preserves a non-quota refusal even with an otherwise usable alternative', async () => {
  const f = await quotaPair();
  f.status(503);
  expect((await f.request()).status).toBe(503);
  f.status(200);
  expect((await f.request()).status).toBe(200);
  expect(f.sends.map(s => s.key)).toEqual(['fixture-a', 'fixture-a']);
});

it('keeps an explicit choice strict even with broad automatic failover enabled', async () => {
  const f = await quotaPair();
  f.settings.pinnedFailover = true;
  await f.manual.set(f.sessionKey, f.a.id);
  weekly(f, 1);
  expect((await f.request()).status).toBe(403);
  expect(f.sends).toHaveLength(0);
});

it('does not send if the alternate loses its assigned transport', async () => {
  const f = await quotaPair();
  const read = vi.spyOn(f.accounts, 'readSecret');
  weekly(f, 1);
  const acquire = f.egress().acquire.bind(f.egress());
  vi.spyOn(f.egress(), 'acquire').mockImplementation(async (id, key) => {
    const route = await acquire(id, key);
    return id === f.b.id ? { ...route, fetch: () => undefined } : route;
  });
  expect((await f.request()).status).not.toBe(200);
  expect(read).not.toHaveBeenCalled();
  expect(f.sends).toHaveLength(0);
});

it('treats a new provider rejection below 100 percent as evidence, never a stale denial', async () => {
  const f = await quotaPair('codex');
  const { codexQuotaFromUsage } = await import('./codex-adapter.js');
  const q = codexQuotaFromUsage(f.a.id, { rate_limit: {
    allowed: false, limit_reached: true,
    primary_window: { used_percent: 36, limit_window_seconds: 604800, reset_at: 2000000000 },
    secondary_window: null,
  } }, f.quotas.get(f.a.id), 1900000000000)!;
  f.quotas.put(q);
  expect((await f.request()).status).toBe(200);
  f.advance(86400000);
  expect((await f.request()).status).toBe(200);
  expect(f.sends.map(s => s.key)).toEqual(['fixture-b', 'fixture-a']);
});

it.each([true, false])('keeps broad automatic failover across exits on 429 with threshold evidence=%s', async threshold => {
  const f = await quotaPair();
  f.settings.switchThreshold = 0.9;
  f.settings.pinnedFailover = true;
  await f.egress().bind(f.b.id, { id: profile.id, version: 2 });
  f.status(429);
  f.headers({ 'retry-after': '60', ...(threshold ? { 'anthropic-ratelimit-unified-7d-utilization': '0.9' } : {}) });
  expect((await f.request()).status).toBe(429);
  f.status(200);
  f.headers({});
  expect((await f.request()).status).toBe(200);
  expect(f.sends.map(s => s.key)).toEqual(['fixture-a', 'fixture-b']);
  expect(f.versions).toEqual([1, 2]);
  expect(f.egress().pinnedAccount(f.sessionKey)).toBe(f.a.id);
});
