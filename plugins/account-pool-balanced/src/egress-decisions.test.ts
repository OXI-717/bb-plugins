import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { AccountEgress, EgressUnavailable, ROUTE_RETENTION_MS } from './account-egress.js';
import { EgressDecisions, conversationScope } from './egress-decisions.js';
import { ProxySecrets } from './proxy-secrets.js';
import { PoolAffinityStore, QUOTA_MIGRATIONS } from './store.js';

const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222';
const HOUR = 3_600_000, DAY = 24 * HOUR;
const RECORD = 'account-egress-v1', RETIRED = 'account-egress-retired-v1';
const profile = (version: number, id = 'exit') => ({ id, version, label: 'Fixture', node: 'node-one', hostIds: ['host-one'],
  transport: 'ssh-connect' as const, endpoint: `http://127.0.0.1:${19080 + version}`, dns: 'remote' as const, ipv4: true as const,
  ipv6: false as const, failure: 'closed' as const, expectedExit: ['192.0.2.1'], assurance: 'proxy-enforced' as const });
const v1 = { id: 'exit', version: 1 }, v2 = { id: 'exit', version: 2 };
const thread = (name: string | number) => JSON.stringify(['host-one', 'project-one', `thread-${name}`, 'codex']);
const pack = (map: object) => 'z1:' + deflateSync(JSON.stringify(map), { level: 1 }).toString('base64');
const range = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A registry over a real database file and a KV map, both of which can refuse writes and be reopened. */
async function fixture(options: { capacity?: number } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'egress-decisions-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'data.db'), values = new Map<string, unknown>(), failures: unknown[] = [];
  const accounts = new Set([a, b]), gone = new Map<string, boolean | null>(), asked: string[] = [];
  const state = { now: 100 * DAY, capacity: options.capacity ?? 65_536, refuseWrites: false, homes: (_key: string, id: string) => accounts.has(id) };
  const kv = {
    get: async (key: string) => structuredClone(values.get(key)),
    set: async (key: string, value: unknown) => {
      if (state.refuseWrites) throw Error('fixture write refused');
      values.set(key, structuredClone(value));
    },
    delete: async (key: string) => { values.delete(key); }, list: async () => [...values.keys()],
  };
  let db = new Database(file);
  cleanups.push(() => { db.close(); });
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const secrets = path.join(dir, 'proxies');
  const open = async () => {
    const egress = new AccountEgress(kv, async () => 'host-one', async id => accounts.has(id), new ProxySecrets(secrets), () => state.now, undefined, {
      decisions: new EgressDecisions(db, state.capacity),
      homes: async () => (key, id) => state.homes(key, id),
      threadGone: async key => { asked.push(key); return gone.get(key) ?? null; },
      onFailure: error => { failures.push(error); },
    });
    cleanups.push(() => egress.close());
    await egress.initialize();
    return egress;
  };
  return {
    state, accounts, gone, asked, failures, values, file, open,
    db: () => db, store: () => new EgressDecisions(db, state.capacity),
    record: () => values.get(RECORD) as { pins: object; unassigned: object; assignmentBlocked: boolean; bindings: Record<string, unknown>; profiles: unknown[] },
    secrets: () => fs.readdir(secrets).catch(() => []),
    /** Read everything again from disk, like a restarted server. */
    async reopen() { db.close(); db = new Database(file); return open(); },
    observe: (key: string, id: string, at = state.now) => {
      const parts = JSON.parse(key);
      new PoolAffinityStore(db).recordObservation(parts.length === 4 ? JSON.stringify(['thread', parts[3], parts[0], parts[1], parts[2]]) : key, id, at);
    },
    /** A record that an older version filled and blocked. */
    fill(pins: number, unassigned: number) {
      values.set(RECORD, { schema: 1, profiles: [profile(1), profile(2)], bindings: { [a]: v1 }, assignmentBlocked: true,
        pins: pack(Object.fromEntries(range(pins, i => [thread(`pin-${i}`), { accountId: a, ref: v1 }]))),
        unassigned: pack(Object.fromEntries(range(unassigned, i => [thread(`plain-${i}`), [b]]))) });
    },
  };
}
const exitOf = async (egress: AccountEgress, key: string, account = a) => (await egress.acquire(account, key)).profile?.version ?? null;

it.each([4_096, 16_384])('keeps all of %i decisions on disk when a full record is opened and reopened', async total => {
  const f = await fixture(), earlier = (total - 4_096) / 2;
  f.fill(1_024, 3_072);
  // Decisions that earlier rotations had already moved.
  f.store().save([...range(earlier, i => ({ key: thread(`old-pin-${i}`), decision: { pin: { accountId: a, ref: v1 } }, lastUsedAt: 1 })),
    ...range(earlier, i => ({ key: thread(`old-plain-${i}`), decision: { unassigned: [b] }, lastUsedAt: 1 }))]);
  for (const open of [f.open, f.reopen]) {
    const egress = await open();
    expect(f.failures).toEqual([]);
    expect(egress.capacity()).toMatchObject({ maxDecisions: 4_096, maxArchived: 65_536 });
    const { decisions, archived } = egress.capacity();
    expect(decisions).toBeLessThanOrEqual(2_048);
    expect(decisions + archived!).toBe(total);
    for (let i = 0; i < 1_024; i++) expect(egress.pinnedAccount(thread(`pin-${i}`))).toBe(a);
    for (let i = 0; i < 3_072; i++) expect(egress.quotaRouteMatches(thread(`plain-${i}`), b, b)).toBe(true);
    for (let i = 0; i < earlier; i++) {
      expect(egress.pinnedAccount(thread(`old-pin-${i}`))).toBe(a);
      expect(egress.quotaRouteMatches(thread(`old-plain-${i}`), b, b)).toBe(true);
    }
  }
  expect(f.record().assignmentBlocked).toBe(false);
  expect((await fs.stat(f.file)).size).toBeGreaterThan(4_096);
  // The hot path stays an index lookup at any size.
  const plan = f.db().prepare('EXPLAIN QUERY PLAN SELECT account_id FROM pool_egress_decision WHERE session_key = ?').all('x');
  expect(JSON.stringify(plan)).toContain('SEARCH pool_egress_decision USING PRIMARY KEY');
});

it('uses the room that is left in durable storage', async () => {
  const f = await fixture({ capacity: 100 });
  f.fill(4_096, 0);
  const egress = await f.open();
  expect(f.failures).toEqual([]);
  expect(egress.capacity()).toMatchObject({ decisions: 3_996, archived: 100 });
  await egress.bind(a, v2);
  for (const i of [0, 99, 100, 4_095]) expect(await exitOf(egress, thread(`pin-${i}`))).toBe(1);
});

it('moves conversations without an exit first and the least recently used ones before others', async () => {
  const f = await fixture();
  f.fill(1_024, 3_072);
  f.observe(thread('plain-7'), b);
  const egress = await f.open(), { pins, unassigned } = egress.snapshot();
  expect(Object.keys(pins)).toHaveLength(1_024);
  expect(Object.keys(unassigned)).toContain(thread('plain-7'));
  // New conversations keep fitting: the record makes room again by itself.
  for (let i = 0; i < 40; i++) await egress.acquire(b, thread(`new-${i}`));
  expect(egress.snapshot().unassigned[thread('new-39')]).toEqual([b]);
});

it('keeps old exits after repeated assignments and reads an archived exit on every path', async () => {
  const f = await fixture();
  f.fill(4_096, 0);
  const egress = await f.open(), key = thread('pin-0');
  expect(egress.snapshot().pins[key]).toBeUndefined();
  await egress.bind(a, v2);
  await egress.bind(b, v1);
  const route = await egress.acquire(a, key);
  expect(route.profile?.version).toBe(1);
  expect(() => route.assertCurrent!()).not.toThrow();
  expect(egress.compatible(a, key)).toBe(true);
  expect(egress.compatible(b, key)).toBe(false);
  expect(egress.quotaRouteMatches(key, a, b, route)).toBe(true);
  await egress.bind(b, v2);
  expect(egress.quotaRouteMatches(key, a, b, route)).toBe(false);
  expect(await exitOf(egress, thread('fresh'))).toBe(2);
  // Another account serving the conversation adds nothing to its saved home.
  await egress.acquire(b, key);
  expect(await exitOf(await f.reopen(), key)).toBe(1);
});

it('adds accounts to an archived conversation without an exit and never gives it a home', async () => {
  const f = await fixture();
  f.fill(0, 4_096);
  const egress = await f.open(), key = thread('plain-0');
  await egress.bind(a, null);
  await egress.acquire(a, key);
  expect(f.store().get(key)).toEqual({ unassigned: [a, b] });
  await egress.bind(a, v2);
  // It follows its account's binding, before and after a restart.
  for (const current of [async () => egress, f.reopen]) {
    expect(await exitOf(await current(), key)).toBe(2);
    expect(f.store().get(key)).toEqual({ unassigned: [a, b] });
  }
});

it('keeps a deleted thread a candidate for removal when a late request adds an account', async () => {
  const f = await fixture();
  f.fill(0, 2);
  const egress = await f.open(), key = thread('plain-0');
  await egress.endThread('thread-plain-0', f.state.now);
  await egress.bind(a, null);
  await egress.acquire(a, key);
  expect(f.store().get(key)).toEqual({ unassigned: [a, b] });
  expect(f.store().ended(f.state.now, '', 9)).toEqual([key]);
});

it('records what was served while the registry was full before a binding may change', async () => {
  const f = await fixture();
  f.fill(4_000, 96);
  f.observe(thread('unrecorded'), a);
  f.observe(thread('unrecorded-plain'), b);
  f.observe(thread('temporary'), a);
  // An external client has a session and no thread.
  const session = JSON.stringify(['codex', JSON.stringify(['host-one', 'project-one']), 'session:one']);
  f.observe(session, a);
  f.state.homes = (key, id) => f.accounts.has(id) && key !== thread('temporary');
  const egress = await f.open();
  await egress.bind(a, v2);
  await egress.bind(b, v2);
  expect(await exitOf(egress, thread('unrecorded'))).toBe(1);
  expect(await exitOf(egress, session)).toBe(1);
  // Neither a conversation without an exit nor a temporarily admitted one gains a home.
  expect(egress.pinnedAccount(thread('unrecorded-plain'))).toBeNull();
  expect(await exitOf(egress, thread('unrecorded-plain'), b)).toBe(2);
  expect(egress.pinnedAccount(thread('temporary'))).toBeNull();
});

it('refuses a new binding and an unbind while a conversation cannot be recorded, then recovers', async () => {
  const f = await fixture({ capacity: 0 });
  f.fill(4_095, 0);
  const egress = await f.open(), saved = structuredClone(f.record());
  expect(saved.assignmentBlocked).toBe(false);
  await egress.acquire(a, thread('last-free'));
  // Ordinary service goes on with the current exit although nothing can be saved.
  expect(await exitOf(egress, thread('unsaved'))).toBe(1);
  expect(egress.pinnedAccount(thread('unsaved'))).toBeNull();
  await expect(egress.bind(a, v2)).rejects.toThrow('tracking capacity');
  await expect(egress.bind(a, null)).rejects.toThrow('tracking capacity');
  expect(f.failures.length).toBeGreaterThan(0);
  expect(f.record().bindings).toEqual({ [a]: v1 });
  // An account without unrecorded conversations can still be unbound.
  await expect(egress.bind(b, null)).resolves.toBeUndefined();
  f.state.capacity = 65_536;
  (egress as unknown as { history: { decisions: EgressDecisions } }).history.decisions = f.store();
  await egress.bind(a, v2);
  expect(await exitOf(egress, thread('unsaved'))).toBe(1);
  expect(await exitOf(egress, thread('last-free'))).toBe(1);
  expect(await exitOf(egress, thread('later'))).toBe(2);
});

it('leaves no profile or credential behind when a proxy is refused, and none twice for one address', async () => {
  const f = await fixture({ capacity: 0 });
  f.fill(4_096, 0);
  const egress = await f.open(), url = 'http://fixture-user:fixture-password@proxy.example:8080';
  for (let i = 0; i < 3; i++) await expect(egress.configureProxy({ accountId: a, url })).rejects.toThrow('tracking capacity');
  expect(f.record().profiles).toHaveLength(2);
  expect(await f.secrets()).toEqual([]);
  f.state.capacity = 65_536;
  const recovered = await f.reopen();
  await recovered.configureProxy({ accountId: a, url });
  await recovered.configureProxy({ accountId: a, url });
  expect(f.record().profiles).toHaveLength(3);
  expect(await f.secrets()).toHaveLength(1);
  // Another password is another version of the route.
  await recovered.configureProxy({ accountId: a, url: url.replace('password@', 'changed@') });
  expect(f.record().profiles).toHaveLength(4);
  f.state.refuseWrites = true;
  const before = structuredClone(f.record());
  await expect(recovered.configureProxy({ accountId: a, url })).rejects.toThrow('refused');
  expect(f.record()).toEqual(before);
  expect(recovered.snapshot().bindings).toEqual(before.bindings);
});

it('loses nothing when the record cannot be written after decisions were archived', async () => {
  const f = await fixture();
  f.fill(1_024, 3_072);
  f.state.refuseWrites = true;
  const egress = await f.open();
  expect(f.failures).toHaveLength(1);
  expect(egress.snapshot().assignmentBlocked).toBe(true);
  expect(f.store().count()).toBeGreaterThan(0);
  await expect(egress.bind(a, v2)).rejects.toThrow('refused');
  expect(await exitOf(egress, thread('pin-5'))).toBe(1);
  f.state.refuseWrites = false;
  // The copies made by the interrupted attempts are replaced, not counted twice.
  const again = await f.reopen(), { decisions, archived } = again.capacity();
  expect(decisions + archived!).toBe(4_096);
  await again.bind(a, v2);
  expect(await exitOf(again, thread('pin-5'))).toBe(1);
});

it('prefers the record over an archived copy, as after a rollback and a new upgrade', async () => {
  const f = await fixture();
  f.store().save([{ key: thread('pin-0'), decision: { pin: { accountId: b, ref: v2 } }, lastUsedAt: 1 }]);
  f.fill(1, 0);
  const egress = await f.open();
  expect(egress.pinnedAccount(thread('pin-0'))).toBe(a);
  expect(await exitOf(egress, thread('pin-0'))).toBe(1);
});

it('gives every conversation one decision when requests, bindings and deletions overlap', async () => {
  const f = await fixture();
  f.fill(3_500, 0);
  const egress = await f.open();
  const used = new Map<string, number | null>();
  const ask = async (key: string) => { const exit = await exitOf(egress, key); if (!used.has(key)) used.set(key, exit); expect(exit).toBe(used.get(key)); };
  await Promise.all([
    ...range(60, i => ask(thread(`parallel-${i % 20}`))), egress.bind(a, v2), egress.endThread('thread-pin-3', f.state.now),
    ...range(60, i => ask(thread(`parallel-${i % 30}`))), egress.bind(a, v1), egress.cleanup(), egress.expire(),
    ...range(60, i => ask(thread(`pin-${i}`))),
  ]);
  const { decisions, archived } = egress.capacity();
  expect(decisions + archived!).toBe(3_500 + 30);
  const reopened = await f.reopen();
  for (const [key, exit] of used) expect(await exitOf(reopened, key)).toBe(exit);
});

it('refuses a conversation whose archived decision cannot be read instead of guessing its exit', async () => {
  const f = await fixture();
  f.fill(4_096, 0);
  const egress = await f.open(), kept = Object.keys(egress.snapshot().pins)[0]!, warm = await egress.acquire(a, thread('pin-0'));
  f.db().exec("UPDATE pool_egress_decision SET profile_version = NULL");
  await egress.bind(b, v2);
  for (const read of [() => egress.pinnedAccount(thread('pin-0')), () => egress.compatible(a, thread('pin-0')),
    () => egress.quotaRouteMatches(thread('pin-0'), a, b), () => warm.assertCurrent!()]) expect(read).toThrow(EgressUnavailable);
  const refusal = await egress.acquire(a, thread('pin-0')).catch(error => error);
  expect(refusal).toBeInstanceOf(EgressUnavailable);
  expect(refusal.diagnostic).toMatchObject({ reason: 'registry_unavailable', phase: 'acquire' });
  expect(await exitOf(egress, kept)).toBe(1);
});

it('stores a key that the record cannot hold without blocking new bindings', async () => {
  const f = await fixture();
  f.fill(1, 0);
  const egress = await f.open(), key = JSON.stringify(['codex', 'x'.repeat(2_100), 'session:one']);
  expect(await exitOf(egress, key)).toBe(1);
  expect(egress.snapshot().assignmentBlocked).toBe(false);
  await egress.bind(a, v2);
  expect(await exitOf(await f.reopen(), key)).toBe(1);
});

it('drops archived decisions of removed accounts', async () => {
  const f = await fixture();
  f.fill(0, 4_096);
  const egress = await f.open();
  f.accounts.delete(b);
  f.state.now += HOUR + 1;
  await egress.cleanup();
  expect(egress.capacity()).toMatchObject({ decisions: 0 });
  expect(f.store().count()).toBe(0);
});

it('forgets a conversation only long after its thread was deleted, once BB confirms that it is gone', async () => {
  const f = await fixture();
  f.fill(6, 0);
  const egress = await f.open(), key = (i: number) => thread(`pin-${i}`), deletedAt = f.state.now;
  for (let i = 1; i < 6; i++) await egress.endThread(`thread-pin-${i}`, deletedAt);
  // The decisions have left the record, and an unfinished request still finds its exit.
  expect(Object.keys(egress.snapshot().pins)).toEqual([key(0)]);
  await egress.bind(a, v2);
  for (let i = 0; i < 6; i++) expect(await exitOf(egress, key(i))).toBe(1);
  f.gone.set(key(1), true).set(key(2), true).set(key(3), false).set(key(4), null).set(key(5), true);
  f.observe(key(1), a, deletedAt);
  await egress.expire();
  f.state.now = deletedAt + ROUTE_RETENTION_MS - 1;
  await egress.acquire(a, key(2));
  await egress.expire();
  expect(f.asked).toEqual([]);
  f.state.now = deletedAt + ROUTE_RETENTION_MS;
  await egress.expire();
  // The second was used recently, BB still has the third and could not answer for the fourth.
  expect(f.asked).toEqual([key(1), key(3), key(4), key(5)]);
  expect([0, 1, 2, 3, 4, 5].map(i => egress.pinnedAccount(key(i)))).toEqual([a, null, a, a, a, null]);
  // The returned thread is no longer a candidate, even when it stays idle for years.
  f.state.now += 1_000 * DAY;
  f.gone.set(key(3), true);
  f.asked.length = 0;
  await egress.expire();
  expect(f.asked).toEqual([key(2), key(4)]);
  // A forgotten conversation is not mistaken for one that was never recorded.
  await egress.bind(a, v1);
  expect(egress.pinnedAccount(key(1))).toBeNull();
  expect(egress.pinnedAccount(key(3))).toBe(a);
});

it('asks BB in bounded turns and keeps a conversation that was used while BB was answering', async () => {
  const f = await fixture();
  f.fill(5, 0);
  const egress = await f.open(), key = (i: number) => thread(`pin-${i}`);
  for (let i = 0; i < 5; i++) await egress.endThread(`thread-pin-${i}`, f.state.now);
  f.state.now += ROUTE_RETENTION_MS + DAY;
  for (let turn = 0; turn < 3; turn++) await egress.expire(undefined, 2);
  expect(f.asked).toEqual([0, 1, 2, 3, 4].map(key));
  (egress as unknown as { history: { threadGone: (key: string) => Promise<boolean> } }).history.threadGone =
    async asked => { await egress.acquire(a, asked); return true; };
  await egress.expire();
  for (let i = 0; i < 5; i++) expect(egress.pinnedAccount(key(i))).toBe(a);
  const stopped = new AbortController(); stopped.abort();
  f.state.now += ROUTE_RETENTION_MS + DAY;
  await egress.expire(stopped.signal);
  expect(f.store().count()).toBe(5);
});

it('hides a retired profile from new assignments without touching what uses it', async () => {
  const f = await fixture();
  f.fill(1, 0);
  const egress = await f.open(), before = egress.snapshot();
  // Nothing was ever retired, so nothing is hidden.
  expect(egress.displaySnapshot()).not.toHaveProperty('retired');
  await expect(egress.setRetired({ id: 'unknown', version: 1 }, true)).rejects.toThrow('not found');
  await egress.setRetired(v1, true);
  await egress.setRetired(v2, true);
  expect(egress.snapshot()).toEqual(before);
  const reopened = await f.reopen();
  expect(reopened.displaySnapshot()).toMatchObject({ retired: ['exit:1', 'exit:2'] });
  await expect(reopened.bind(b, v1)).rejects.toThrow('retired');
  await expect(reopened.bind(a, v2)).rejects.toThrow('retired');
  // The current binding and started conversations go on, and repeating the binding is harmless.
  await reopened.bind(a, v1);
  expect(await exitOf(reopened, thread('pin-0'))).toBe(1);
  expect(await exitOf(reopened, thread('fresh'))).toBe(1);
  await reopened.setRetired(v2, false);
  await reopened.bind(a, v2);
  expect(await exitOf(reopened, thread('pin-0'))).toBe(1);
  await expect(reopened.bind(a, v1)).rejects.toThrow('retired');
  // A list that the next start could not read is never written.
  const full = range(128, i => `gone:${i + 1}`);
  f.values.set(RETIRED, full);
  await expect((await f.reopen()).setRetired(v1, true)).rejects.toThrow();
  expect(f.values.get(RETIRED)).toEqual(full);
});

it.each<[string, (list: unknown[]) => unknown]>([
  ['one damaged entry', list => [...list, 42]],
  ['an unknown format', list => ({ versions: list })],
  ['no value', () => null],
])('hides every version while the retired list has %s, and loses no entry when it is saved again', async (_name, damage) => {
  const f = await fixture();
  f.fill(1, 0);
  await (await f.open()).setRetired(v1, true);
  const damaged = damage(f.values.get(RETIRED) as unknown[]);
  f.values.set(RETIRED, damaged);
  const egress = await f.reopen();
  // Any version may have been in the list, so none is offered or assigned.
  expect(egress.displaySnapshot()).toMatchObject({ retired: ['exit:1', 'exit:2'], retiredDamaged: true });
  await expect(egress.bind(b, v1)).rejects.toThrow('damaged');
  await expect(egress.bind(a, v2)).rejects.toThrow('damaged');
  // Current assignments go on, and nothing but the operator's own command replaces the stored value.
  await egress.bind(a, v1);
  expect(await exitOf(egress, thread('pin-0'))).toBe(1);
  expect(await exitOf(egress, thread('fresh'))).toBe(1);
  await egress.bind(b, null);
  expect(f.values.get(RETIRED)).toEqual(damaged);
  await egress.setRetired(v2, false);
  for (const open of [async () => egress, f.reopen]) {
    const current = await open();
    expect(current.displaySnapshot()).toMatchObject({ retired: ['exit:1'] });
    expect(current.displaySnapshot()).not.toHaveProperty('retiredDamaged');
    await expect(current.bind(b, v1)).rejects.toThrow('retired');
    await current.bind(b, v2);
  }
});

it('shows archived decisions per profile and reads who owns a conversation from its key', async () => {
  const f = await fixture();
  f.fill(1, 0);
  expect((await f.open()).displaySnapshot()).not.toHaveProperty('archived');
  f.store().save([{ key: thread('x'), decision: { pin: { accountId: a, ref: v1 }, unassigned: [a, b] }, lastUsedAt: 1 },
    { key: thread('y'), decision: { pin: { accountId: b, ref: v2 } }, lastUsedAt: 1 }]);
  expect((await f.reopen()).displaySnapshot()).toMatchObject({ archived: { decisions: 3, pins: { 'exit:1': 1, 'exit:2': 1 } } });
  const scope = JSON.stringify(['host', 'project']);
  expect(conversationScope(thread('x'))).toEqual({ projectId: 'project-one', threadId: 'thread-x' });
  for (const host of [scope, JSON.stringify([scope, 'purpose', 'autopilot']), JSON.stringify([JSON.stringify([scope, 'purpose', 'autopilot']), 'account-scope', {}])])
    expect(conversationScope(JSON.stringify(['codex', host, 'session:one']))).toEqual({ projectId: 'project', threadId: null });
  expect(conversationScope(JSON.stringify(['codex', 'host', 'session:one']))).toEqual({ projectId: null, threadId: null });
  expect(conversationScope('not a key')).toBeNull();
});
