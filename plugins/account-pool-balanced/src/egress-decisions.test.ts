import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { AccountEgress, EgressUnavailable, ROUTE_RETENTION_MS } from './account-egress.js';
import { EgressDecisions, conversationScope, type RouteDecision } from './egress-decisions.js';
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
const session = (name: string, host = JSON.stringify(['host-one', 'project-one'])) => JSON.stringify(['codex', host, `session:${name}`]);
/** A conversation of a client with its own key. The operator may bind the key to a purpose and to accounts. */
const issued = (client: string, name: string, wrap = (host: string) => host) => session(name, wrap(JSON.stringify([`external_${client}`, 'project-one'])));
const purpose = (host: string) => JSON.stringify([host, 'purpose', 'autopilot']), scoped = (host: string) => JSON.stringify([host, 'account-scope', { accountIds: [a] }]);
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
    /** Another capacity for a pool that keeps running. */
    resize(egress: AccountEgress, capacity: number) {
      state.capacity = capacity;
      (egress as unknown as { history: { decisions: EgressDecisions } }).history.decisions = new EgressDecisions(db, capacity);
    },
    record: () => values.get(RECORD) as { pins: object; unassigned: object; assignmentBlocked: boolean; bindings: Record<string, unknown>; profiles: unknown[] },
    secrets: () => fs.readdir(secrets).catch(() => []),
    /** Read everything again from disk, like a restarted server. */
    async reopen() { db.close(); db = new Database(file); return open(); },
    observe: (key: string, id: string, at = state.now) => {
      const parts = JSON.parse(key);
      new PoolAffinityStore(db).recordObservation(parts.length === 4 ? JSON.stringify(['thread', parts[3], parts[0], parts[1], parts[2]]) : key, id, at);
    },
    /** Later requests of other conversations: only the last 4,096 observations stay. */
    rotate() {
      const add = db.prepare('INSERT INTO pool_observation VALUES (?, ?, ?)');
      db.transaction(() => { for (let i = 1; i < 4_096; i++) add.run(`later-${i}`, 'removed', state.now + 1); })();
      new PoolAffinityStore(db).recordObservation('later-0', 'removed', state.now + 1);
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
  f.observe(session('one'), a);
  f.state.homes = (key, id) => f.accounts.has(id) && key !== thread('temporary');
  const egress = await f.open();
  await egress.bind(a, v2);
  await egress.bind(b, v2);
  expect(await exitOf(egress, thread('unrecorded'))).toBe(1);
  expect(await exitOf(egress, session('one'))).toBe(1);
  // Neither a conversation without an exit nor a temporarily admitted one gains a home.
  expect(egress.pinnedAccount(thread('unrecorded-plain'))).toBeNull();
  expect(await exitOf(egress, thread('unrecorded-plain'), b)).toBe(2);
  expect(egress.pinnedAccount(thread('temporary'))).toBeNull();
});

it('refuses a new binding and an unbind while a conversation cannot be recorded, then recovers', async () => {
  const f = await fixture();
  f.fill(4_096, 0);
  f.observe(thread('unrecorded'), a);
  f.db().exec("CREATE TRIGGER refuse BEFORE INSERT ON pool_egress_decision BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  const egress = await f.open();
  await expect(egress.bind(a, v2)).rejects.toThrow('tracking capacity');
  await expect(egress.bind(a, null)).rejects.toThrow('tracking capacity');
  expect(f.failures.length).toBeGreaterThan(0);
  expect(f.record()).toMatchObject({ bindings: { [a]: v1 }, assignmentBlocked: true });
  // An account without unrecorded conversations can still be unbound.
  await expect(egress.bind(b, null)).resolves.toBeUndefined();
  f.db().exec('DROP TRIGGER refuse');
  await egress.bind(a, v2);
  expect(await exitOf(egress, thread('unrecorded'))).toBe(1);
  expect(await exitOf(egress, thread('later'))).toBe(2);
});

it.each([['in the same process', 4_200], ['after a restart', 8]])('saves the exit of every conversation it answers while storage is full and keeps it %s', async (when, started) => {
  const f = await fixture({ capacity: 3 });
  f.fill(4_096, 0);
  let egress = await f.open();
  const keys = range(started, i => thread(`new-${i}`)), answered: string[] = [], refused: EgressUnavailable[] = [];
  for (const key of keys) await egress.acquire(a, key).then(() => answered.push(key), error => refused.push(error));
  // Later requests push all of them out of the observations. Then room appears.
  f.rotate();
  f.resize(egress, 65_536);
  if (when === 'after a restart') egress = await f.reopen();
  await egress.bind(a, v2);
  for (const key of answered) expect(await exitOf(egress, key)).toBe(1);
  expect(answered).toEqual(keys.slice(0, 3));
  expect(refused.map(error => error.diagnostic?.reason)).toEqual(keys.slice(3).map(() => 'registry_unavailable'));
  // A refused conversation has used no exit yet, so it starts with the current one.
  expect(await exitOf(egress, keys.at(-1)!)).toBe(2);
}, 20_000);

it('refuses only a new conversation with an exit while storage is full, and serves it as soon as there is room', async () => {
  const f = await fixture({ capacity: 1 });
  f.store().save([{ key: thread('old'), decision: { unassigned: [b] }, lastUsedAt: 1 }]);
  f.fill(4_096, 0);
  const egress = await f.open(), key = thread('new');
  const refusal = await egress.acquire(a, key).catch(error => error);
  expect(refusal).toBeInstanceOf(EgressUnavailable);
  expect(refusal.diagnostic).toMatchObject({ reason: 'registry_unavailable', phase: 'acquire' });
  expect(f.failures).toEqual([expect.objectContaining({ code: 'STORAGE_FULL' })]);
  // Started conversations, requests outside a conversation and accounts without an exit go on.
  expect(await exitOf(egress, thread('pin-0'))).toBe(1);
  expect((await egress.acquire(a)).profile?.version).toBe(1);
  for (let i = 0; i < 3; i++) expect(await exitOf(egress, thread('plain'), b)).toBeNull();
  expect(f.failures).toHaveLength(1);
  expect(egress.pinnedAccount(key)).toBeNull();
  f.db().exec('DELETE FROM pool_egress_decision');
  expect(await exitOf(egress, key)).toBe(1);
  expect(await exitOf(await f.reopen(), key)).toBe(1);
  expect(f.store().get(key)).toEqual({ pin: { accountId: a, ref: v1 } });
});

it('refuses new conversations only to the client that has used up its share of the table', async () => {
  const f = await fixture({ capacity: 16 });
  f.fill(1, 0);
  const earlier = (count: number) => f.store().save(range(count, i => ({ key: issued('one', `old-${i}`, i % 2 ? purpose : scoped),
    decision: { pin: { accountId: a, ref: v1 } }, lastUsedAt: 1 })));
  earlier(3);
  const egress = await f.open(), last = issued('one', 'last'), late = issued('one', 'late'), plain = issued('one', 'plain');
  expect(await exitOf(egress, last)).toBe(1);
  earlier(4);
  const refusal = await egress.acquire(a, late).catch(error => error);
  expect(refusal).toBeInstanceOf(EgressUnavailable);
  expect(refusal.diagnostic).toMatchObject({ reason: 'registry_unavailable', phase: 'acquire' });
  expect(f.failures).toEqual([expect.objectContaining({ code: 'CLIENT_STORAGE_FULL', clientId: 'external_one' })]);
  // Without an exit there is none to lose, so the request goes on and blocks no binding.
  expect(await exitOf(egress, plain, b)).toBeNull();
  expect(egress.quotaRouteMatches(plain, b, b)).toBe(false);
  expect(egress.snapshot().assignmentBlocked).toBe(false);
  expect(f.failures).toHaveLength(1);
  const others = [issued('one-more', 'late'), session('late'), thread('late')];
  for (const key of others) expect(await exitOf(egress, key)).toBe(1);
  for (const id of [a, b]) await egress.bind(id, v2);
  for (const key of [last, issued('one', 'old-0', scoped), ...others]) expect(await exitOf(egress, key)).toBe(1);
  await expect(exitOf(egress, plain, b)).rejects.toThrow(EgressUnavailable);
});

it('forgets the conversations of a revoked client wherever they are saved, and those of nobody else', async () => {
  const f = await fixture();
  const own = [issued('one', 'kept'), issued('one', 'scoped', scoped), issued('one', 'both', host => scoped(purpose(host))), session('no project', 'external_one')];
  const others = [issued('one-more', 'kept'), issued('two', 'kept', scoped), session('external_one'), thread('external_one')];
  const archived = [issued('one', 'archived'), issued('two', 'archived')], plain = issued('one', 'plain');
  f.fill(1, 0);
  f.store().save(archived.map(key => ({ key, decision: { pin: { accountId: a, ref: v1 } }, lastUsedAt: 1 })));
  const egress = await f.open();
  for (const key of [...own, ...others]) expect(await exitOf(egress, key)).toBe(1);
  await egress.acquire(b, plain);
  await egress.bind(a, v2);
  // A revocation that could not finish is repeated.
  f.state.refuseWrites = true;
  await expect(egress.forgetClient('external_one')).rejects.toThrow('fixture write refused');
  // Nothing is written for a client that has no decisions.
  await egress.forgetClient('external_none');
  f.state.refuseWrites = false;
  await egress.forgetClient('external_one');
  for (const key of [...own, archived[0]!]) expect(egress.pinnedAccount(key)).toBeNull();
  const current = await f.reopen();
  for (const key of [...own, archived[0]!]) expect(current.pinnedAccount(key)).toBeNull();
  expect(current.quotaRouteMatches(plain, b, b)).toBe(false);
  // A new key under the same name begins with the current exit.
  expect(await exitOf(current, own[0]!)).toBe(2);
  for (const key of [...others, archived[1]!, thread('pin-0')]) expect(await exitOf(current, key)).toBe(1);
});

it('saves nothing again for a revoked client when a block ends later', async () => {
  const f = await fixture({ capacity: 0 }), keys = [issued('one', 'served'), issued('two', 'served')];
  f.fill(4_096, 0);
  for (const key of keys) f.observe(key, b);
  const egress = await f.open();
  expect(egress.snapshot().assignmentBlocked).toBe(true);
  await egress.forgetClient('external_one');
  f.resize(egress, 65_536);
  await egress.bind(a, v2);
  expect(egress.snapshot().assignmentBlocked).toBe(false);
  expect(keys.map(key => egress.quotaRouteMatches(key, b, b))).toEqual([false, true]);
});

it('gives a client that was revoked and issued again under the same name no route from before', async () => {
  const f = await fixture(), key = issued('one', 'kept');
  f.fill(0, 0);
  const egress = await f.open();
  expect(await exitOf(egress, key)).toBe(1);
  await egress.bind(a, v2);
  await egress.forgetClient('external_one');
  expect(await exitOf(egress, key)).toBe(2);
  expect(egress.pinnedAccount(key)).toBe(a);
});

it('saves the exits that an older version left unsaved even in a full table, before later requests push them out', async () => {
  const f = await fixture({ capacity: 1 });
  f.store().save([{ key: thread('old'), decision: { unassigned: [b] }, lastUsedAt: 1 }]);
  f.fill(4_096, 0);
  for (const key of [thread('unrecorded'), session('one')]) f.observe(key, a);
  await expect((await f.open()).bind(a, v2)).rejects.toThrow('tracking capacity');
  f.rotate();
  f.state.capacity = 65_536;
  const egress = await f.reopen();
  await egress.bind(a, v2);
  for (const key of [thread('unrecorded'), session('one')]) expect(await exitOf(egress, key)).toBe(1);
});

it('saves at once the exits that an older version left unsaved at the byte limit, where it set no block', async () => {
  const f = await fixture(), started = [thread('unrecorded'), session('one')];
  const long = (i: number) => thread(i + 'x'.repeat(240)), pins = Object.fromEntries(range(2_700, i => [long(i), { accountId: a, ref: v1 }]));
  f.fill(0, 0);
  f.values.set(RECORD, { ...f.record(), assignmentBlocked: false, pins: pack(pins) });
  // Just under 1 MiB of plain JSON: the packed size would depend on the build of zlib.
  const mib = Buffer.byteLength(JSON.stringify({ ...f.record(), pins })) / 1_048_576;
  expect(mib).toBeGreaterThan(0.95);
  expect(mib).toBeLessThan(1);
  for (const key of started) f.observe(key, a);
  // It did set a block for a conversation without an exit, so this session is part of a thread.
  f.observe(session('inside'), b);
  expect((await f.open()).quotaRouteMatches(session('inside'), b, b)).toBe(false);
  // The binding changes only after later requests have pushed them out of the observations.
  f.rotate();
  const egress = await f.reopen();
  await egress.bind(a, v2);
  for (const key of [...started, long(0), long(2_699)]) expect(await exitOf(egress, key)).toBe(1);
});

it('goes past the capacity of the table by 4,096 decisions at most and then keeps the block', async () => {
  const f = await fixture({ capacity: 0 });
  f.store().save(range(4_095, i => ({ key: thread(`old-${i}`), decision: { unassigned: [b] }, lastUsedAt: 1 })), 4_096);
  f.fill(4_096, 0);
  for (const name of ['first', 'second']) f.observe(thread(name), a);
  const egress = await f.open();
  // Both or none: one saved exit would not make the block safe to lift.
  expect(f.store().count()).toBe(4_095);
  expect(egress.snapshot().assignmentBlocked).toBe(true);
  await expect(egress.bind(a, v2)).rejects.toThrow('tracking capacity');
  await expect(egress.bind(a, null)).rejects.toThrow('tracking capacity');
  f.db().prepare('DELETE FROM pool_egress_decision WHERE session_key = ?').run(thread('old-0'));
  await egress.bind(a, null);
  expect(f.store().count()).toBe(4_096);
  for (const name of ['first', 'second']) expect(await exitOf(egress, thread(name))).toBe(1);
});

it.each(['loaded with a block', 'blocked later'])('saves no exit for a session inside a started thread when it was %s', async when => {
  const f = await fixture({ capacity: 0 });
  f.fill(4_095, 0);
  f.values.set(RECORD, { ...f.record(), assignmentBlocked: when === 'loaded with a block' });
  const egress = await f.open();
  await egress.acquire(a, thread('last-free'));
  expect(egress.snapshot().assignmentBlocked).toBe(true);
  // This version refuses what it cannot save, so an observed session without a decision is not a conversation of its own.
  f.observe(session('inside'), a);
  f.state.now += HOUR + 1;
  await egress.cleanup();
  expect(f.store().count()).toBe(0);
});

it('takes no session for a conversation of its own after loading a record with room', async () => {
  const f = await fixture(), inside = session('inside');
  f.fill(10, 0);
  f.values.set(RECORD, { ...f.record(), assignmentBlocked: false });
  f.observe(inside, a);
  const egress = await f.open();
  await egress.bind(a, v2);
  expect(egress.pinnedAccount(inside)).toBeNull();
  expect(f.store().count()).toBe(0);
});

it.each(['in the same process', 'after a restart'])('frees the record from the copies that an interrupted write left in a full table %s', async when => {
  const f = await fixture({ capacity: 100 });
  f.fill(4_096, 0);
  f.state.refuseWrites = true;
  let egress = await f.open();
  expect(egress.capacity()).toMatchObject({ decisions: 4_096, archived: 100 });
  // Served meanwhile without an exit, and saved nowhere.
  expect(await exitOf(egress, thread('plain'), b)).toBeNull();
  for (const key of [thread('plain'), session('plain')]) f.observe(key, b);
  // This one takes the table past its capacity.
  f.observe(thread('unrecorded'), a);
  f.state.refuseWrites = false;
  if (when === 'after a restart') egress = await f.reopen();
  await egress.bind(a, v2);
  expect(egress.capacity()).toMatchObject({ decisions: 3_998, archived: 101 });
  expect(egress.snapshot()).toMatchObject({ assignmentBlocked: false, unassigned: { [thread('plain')]: [b], [session('plain')]: [b] } });
  for (const name of ['pin-0', 'pin-99', 'pin-100', 'pin-4095', 'unrecorded']) expect(await exitOf(egress, thread(name))).toBe(1);
  expect(await exitOf(egress, thread('fresh'))).toBe(2);
});

it('keeps the room it gained although the block stays until every conversation is saved', async () => {
  const f = await fixture({ capacity: 100 });
  f.fill(4_096, 0);
  f.state.refuseWrites = true;
  await f.open();
  for (let i = 0; i < 101; i++) f.observe(thread(`plain-${i}`), b);
  f.state.refuseWrites = false;
  const egress = await f.reopen();
  expect(egress.capacity()).toMatchObject({ decisions: 3_996, archived: 100 });
  await expect(egress.bind(b, v1)).rejects.toThrow('tracking capacity');
  expect(await exitOf(egress, thread('fresh'))).toBe(1);
  f.resize(egress, 65_536);
  await egress.bind(b, v1);
  // All of them are saved now: they follow their account and get no home of their own.
  for (const i of [0, 100]) {
    expect(await exitOf(egress, thread(`plain-${i}`), b)).toBe(1);
    expect(egress.pinnedAccount(thread(`plain-${i}`))).toBeNull();
  }
});

it('refuses a binding while the conversations of its account do not fit, without a block for others', async () => {
  const f = await fixture({ capacity: 0 });
  f.fill(4_095, 0);
  const egress = await f.open();
  for (const name of ['one', 'two']) f.observe(thread(name), b);
  await expect(egress.bind(b, v1)).rejects.toThrow('tracking capacity');
  expect(f.record()).toMatchObject({ bindings: { [a]: v1 }, assignmentBlocked: false });
  await egress.bind(a, v2);
  f.resize(egress, 65_536);
  await egress.bind(b, v1);
  for (const name of ['one', 'two']) {
    expect(await exitOf(egress, thread(name), b)).toBe(1);
    expect(egress.pinnedAccount(thread(name))).toBeNull();
  }
});

it('goes on with the record alone while the database refuses writes', async () => {
  const f = await fixture();
  f.fill(3_600, 0);
  f.db().exec("CREATE TRIGGER refuse BEFORE INSERT ON pool_egress_decision BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  const egress = await f.open();
  expect(await exitOf(egress, thread('new'))).toBe(1);
  expect(egress.capacity()).toMatchObject({ decisions: 3_601 });
  expect(await exitOf(await f.reopen(), thread('new'))).toBe(1);
});

it('keeps the accounts of one conversation in one place while the record cannot take another', async () => {
  const f = await fixture({ capacity: 0 });
  f.fill(4_095, 1);
  const egress = await f.open(), key = thread('plain-0');
  await egress.bind(a, null);
  f.resize(egress, 65_536);
  await egress.acquire(a, key);
  // The record holds the list and wins, so a longer copy in the table would only be hidden.
  expect(f.store().get(key)).toBeNull();
  f.state.now += HOUR + 1;
  await egress.cleanup();
  await egress.acquire(a, key);
  expect(f.store().get(key)).toEqual({ unassigned: [a, b] });
});

it('never replaces another saved exit to free the record, and moves a grown copy only when it fits', async () => {
  const f = await fixture({ capacity: 6 }), home = { pin: { accountId: a, ref: v1 } };
  // An older version ran in between and decided anew about the first four.
  const others: Record<string, RouteDecision> = { 'pin-0': { pin: { accountId: b, ref: v1 } }, 'pin-1': { pin: { accountId: a, ref: v2 } },
    'pin-2': { pin: { accountId: a, ref: { id: 'other', version: 1 } } }, plain: home };
  const saved = () => Object.fromEntries(Object.keys(others).map(name => [name, f.store().get(thread(name))]));
  f.store().save(Object.entries({ ...others, 'pin-3': home, grown: { unassigned: [b] } }).map(([name, decision]) => ({ key: thread(name), decision, lastUsedAt: 1 })));
  f.fill(4_093, 0);
  f.values.set(RECORD, { ...f.record(), unassigned: pack({ [thread('plain')]: [b], [thread('grown')]: [b, a] }) });
  const egress = await f.open(), { pins, unassigned } = egress.snapshot();
  expect(f.failures).toEqual([]);
  expect(saved()).toEqual(others);
  expect(unassigned).toEqual({ [thread('plain')]: [b], [thread('grown')]: [b, a] });
  expect(egress.pinnedAccount(thread('plain'))).toBeNull();
  // Only the identical copy could leave.
  expect(range(5, i => thread(`pin-${i}`) in pins)).toEqual([true, true, true, false, true]);
  for (const current of [async () => egress, f.reopen]) for (let i = 0; i < 4; i++) expect(await exitOf(await current(), thread(`pin-${i}`))).toBe(1);
  f.state.capacity = 7;
  await f.reopen();
  expect(f.store().get(thread('grown'))).toEqual({ unassigned: [a, b] });
  expect(saved()).toEqual(others);
});

it('lets other bindings change although one saved decision is damaged', async () => {
  const f = await fixture();
  f.store().save([{ key: thread('damaged'), decision: { pin: { accountId: a, ref: v1 } }, lastUsedAt: 1 }]);
  f.db().exec('UPDATE pool_egress_decision SET profile_version = NULL');
  f.fill(4_096, 0);
  f.observe(thread('damaged'), a);
  const egress = await f.open();
  await egress.bind(a, v2);
  // Its exit is unknown, so it is neither guessed nor replaced.
  await expect(egress.acquire(a, thread('damaged'))).rejects.toBeInstanceOf(EgressUnavailable);
  expect(await exitOf(egress, thread('pin-0'))).toBe(1);
});

it('makes room at once when a thread is deleted while storage is full', async () => {
  const f = await fixture({ capacity: 0 });
  // The most that an older version may have left past the capacity.
  f.store().save(range(4_096, i => ({ key: thread(`old-${i}`), decision: { pin: { accountId: a, ref: v1 } }, lastUsedAt: 1 })), 4_096);
  f.fill(4_096, 0);
  const egress = await f.open(), key = thread('new');
  await expect(egress.acquire(a, key)).rejects.toBeInstanceOf(EgressUnavailable);
  await egress.endThread('thread-pin-0', f.state.now);
  expect(await exitOf(egress, key)).toBe(1);
  expect(Object.keys(egress.snapshot().pins)).toContain(key);
  // The deleted one keeps its exit until the retention ends.
  expect(await exitOf(egress, thread('pin-0'))).toBe(1);
  expect(f.store().ended(f.state.now, '', 9)).toEqual([thread('pin-0')]);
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
  const f = await fixture(), key = session('one', 'x'.repeat(2_100)), plain = session('two', 'x'.repeat(2_100));
  f.fill(1, 0);
  f.observe(plain, b);
  const egress = await f.open();
  expect(await exitOf(egress, key)).toBe(1);
  expect(egress.snapshot().assignmentBlocked).toBe(false);
  await egress.bind(a, v2);
  expect(await exitOf(await f.reopen(), key)).toBe(1);
  expect(f.store().get(plain)).toEqual({ unassigned: [b] });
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
  expect(conversationScope(thread('x'))).toEqual({ clientId: null, projectId: 'project-one', threadId: 'thread-x' });
  for (const [host, clientId] of [['host', null], ['external_one', 'external_one']] as const) {
    const scope = JSON.stringify([host, 'project']);
    for (const wrapped of [scope, purpose(scope), scoped(scope), scoped(purpose(scope))])
      expect(conversationScope(session('one', wrapped))).toEqual({ clientId, projectId: 'project', threadId: null });
    for (const bare of [host, purpose(host)]) expect(conversationScope(session('one', bare))).toEqual({ clientId, projectId: null, threadId: null });
  }
  // The server names the client. What the client itself chooses, the name of the session, never does.
  expect(conversationScope(session(JSON.stringify(['external_one', 'project'])))).toMatchObject({ clientId: null });
  expect(conversationScope('not a key')).toBeNull();
});
