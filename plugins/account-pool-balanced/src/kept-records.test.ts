import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AccountStore, RoutingStore } from './store.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const projects = { onlySelected: true, rules: [{ projectId: 'project-one', role: 'primary' as const }] };
const budget = { rule: { mode: 'fixed' as const, ceiling: 50 }, override: null };

/** A storage that keeps JSON, as BB does. `hold.get` runs after a read took its value, `hold.set` before a write takes effect
 * and `hold.saved` after it did. */
async function fixture() {
  const secrets = await fs.mkdtemp(path.join(os.tmpdir(), 'kept-records-'));
  cleanup.push(() => fs.rm(secrets, { recursive: true, force: true }));
  const data = new Map<string, string>();
  const hold = { get: async () => {}, set: async () => {}, saved: async () => {} };
  const kv = {
    get: vi.fn(async (key: string) => { const raw = data.get(key); await hold.get(); return raw === undefined ? undefined : JSON.parse(raw); }),
    set: vi.fn(async (key: string, value: unknown) => { const raw = JSON.stringify(value); await hold.set(); data.set(key, raw); await hold.saved(); }),
    delete: async (key: string) => { data.delete(key); },
    list: async (prefix?: string) => [...data.keys()].filter(key => key.startsWith(prefix ?? '')),
  };
  /** A new plugin process on the same storage: nothing in memory yet. */
  const open = (own = { ...kv }) => ({ accounts: new AccountStore(own as never, secrets), routing: new RoutingStore(own as never) });
  const { accounts, routing } = open(kv);
  await accounts.initialize();
  const { id } = await accounts.add({ provider: 'codex', kind: 'oauth', label: 'Synthetic', email: 'person@example.com', accountUuid: null,
    subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100, projects },
  { kind: 'oauth', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: null });
  await accounts.updateWeeklyBudget(id, () => budget);
  await accounts.setDrainOnce(id, true, true);
  await routing.setProviderEnabled('codex', true);
  return { kv, data, hold, accounts, routing, id, open };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const writes: Array<[string, (f: Fixture) => Promise<unknown>]> = [
  ['disabling', f => f.accounts.setEnabled(f.id, false)],
  ['project rules', f => f.accounts.setProjects(f.id, { onlySelected: true, rules: [] })],
  ['the weekly limit', f => f.accounts.updateWeeklyBudget(f.id, () => undefined)],
  ['ending the drain', f => f.accounts.setDrainOnce(f.id, false)],
  ['last use', f => f.accounts.recordUsed(f.id, Date.now(), 'host-one')],
  ['removal', f => f.accounts.remove(f.id)],
  ['the provider switch', f => f.routing.setProviderEnabled('codex', false)],
];
const seen = async ({ accounts, routing }: Pick<Fixture, 'accounts' | 'routing'>) =>
  structuredClone({ accounts: await accounts.list(), enabled: await routing.isProviderEnabled('codex'), setting: await routing.providerSetting('codex') });

it('starts with every kind of setting in place', async () => {
  const f = await fixture();
  expect(await seen(f)).toMatchObject({ accounts: [{ enabled: true, projects, weeklyBudget: budget, drainAllProjects: true }], enabled: true, setting: true });
});

it.each(writes)('shows %s at once and without another read', async (_, write) => {
  const f = await fixture();
  const before = await seen(f);
  await write(f);
  f.kv.get.mockClear();
  const after = await seen(f);
  expect(f.kv.get).not.toHaveBeenCalled();
  expect(after).not.toEqual(before);
  // Exactly what a restarted plugin finds in the storage.
  expect(after).toEqual(await seen(f.open()));
});

it.each(writes)('does not keep %s that the storage refused', async (_, write) => {
  const f = await fixture();
  const before = await seen(f);
  let refuse!: () => void;
  const started = new Promise<void>(resolve => {
    f.hold.set = () => new Promise((_, reject) => { refuse = () => reject(new Error('synthetic storage failure')); resolve(); });
  });
  const written = write(f);
  const outcome = expect(written).rejects.toThrow('synthetic storage failure');
  await started;
  expect(await seen(f)).toEqual(before);
  refuse();
  await outcome;
  expect(await seen(f)).toEqual(before);
});

it.each(writes)('does not keep what a read found before %s overtook it', async (_, write) => {
  const f = await fixture();
  const late = { ...f, ...f.open() };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.hold.get = () => held;
  const early = seen(late);
  const separate = late.routing.isProviderEnabled('codex');
  f.hold.get = async () => {};
  await write(late);
  release();
  await Promise.all([early, separate]);
  expect(await seen(late)).toEqual(await seen(f.open()));
});

it('admits nobody through a damaged record and does not keep it', async () => {
  const f = await fixture();
  const saved = new Map(f.data);
  const good = await seen(f);
  const damage = (prefix: string, raw: string) => { const key = [...f.data.keys()].find(item => item.startsWith(prefix))!; f.data.set(key, raw); };
  damage('accounts:', '[{"id":"damaged"}]');
  const fresh = f.open();
  await expect(fresh.accounts.list()).rejects.toThrow();
  await expect(fresh.accounts.list()).rejects.toThrow();
  f.data.clear();
  for (const [key, raw] of saved) f.data.set(key, raw);
  expect(await seen(fresh)).toEqual(good);
  // The limits are part of the decision, so without them there is no list either.
  damage('weekly-budgets:', '{"damaged":true}');
  await expect(f.open().accounts.list()).rejects.toThrow();
  f.data.set('weekly-budgets:v1', saved.get('weekly-budgets:v1')!);
  // The all-projects admission is lost, the account keeps its restriction.
  damage('drain-all-projects:', '"damaged"');
  expect((await f.open().accounts.list())[0]).toMatchObject({ projects });
  expect((await f.open().accounts.list())[0]!.drainAllProjects).not.toBe(true);
});

it('gives every caller a copy of its own', async () => {
  const f = await fixture();
  const good = await seen(f);
  const spoil = async (accounts: AccountStore) => {
    const list = await accounts.list();
    const account = list[0]!;
    account.enabled = false;
    account.projects!.rules.length = 0;
    (account.weeklyBudget as { rule: unknown }).rule = null;
    list.length = 0;
  };
  await spoil(f.accounts);
  expect(await seen(f)).toEqual(good);
  const fresh = f.open();
  await spoil(fresh.accounts); // The read that fills the memory.
  await spoil(fresh.accounts); // A read from the memory.
  expect(await seen(fresh)).toEqual(good);
  // What a caller passes in, or gets back from a write, stays its own as well.
  const mine = structuredClone(projects);
  await f.accounts.setProjects(f.id, mine);
  mine.rules.length = 0;
  const limit = structuredClone(budget);
  const returned = (await f.accounts.updateWeeklyBudget(f.id, () => limit))!;
  limit.rule.ceiling = 90;
  returned.weeklyBudget!.override = { ceiling: 90, until: 1, resetAt: 1 };
  expect((await f.accounts.list())[0]).toMatchObject({ projects, weeklyBudget: budget });
});

it('keeps one memory for all stores of a storage', async () => {
  const f = await fixture();
  const other = f.open(f.kv);
  expect(await seen(other)).toEqual(await seen(f));
  await other.accounts.setEnabled(f.id, false);
  await other.routing.setProviderEnabled('codex', false);
  expect(await seen(f)).toMatchObject({ accounts: [{ enabled: false }], enabled: false });
});

/** Lets a test decide when each write takes effect and, separately, when its caller hears of it. */
function steps(f: Fixture) {
  const apply: Array<() => void> = [], end: Array<() => void> = [];
  f.hold.set = () => new Promise(resolve => { apply.push(resolve); });
  f.hold.saved = () => new Promise(resolve => { end.push(resolve); });
  return { apply, end };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

it.each([[0, 1], [1, 0]].flatMap(applied => [[0, 1], [1, 0]].map(ended => [applied, ended] as const)))(
  'follows the storage when two writes overlap: applied %j, ended %j', async (applied, ended) => {
    const f = await fixture();
    const { apply, end } = steps(f);
    const writes = [f.routing.setProviderEnabled('codex', false), f.routing.setProviderEnabled('codex', true)];
    const agrees = async () => { expect(await f.routing.isProviderEnabled('codex')).toBe(await f.open().routing.isProviderEnabled('codex')); };
    for (const index of applied) { apply[index]!(); await settle(); await agrees(); }
    // `end` is in the order in which the writes took effect.
    for (const index of ended) { end[applied.indexOf(index)]!(); await writes[index]; await agrees(); }
    expect(await f.routing.isProviderEnabled('codex')).toBe(applied[1] === 1);
  });

it('follows the storage when one of two overlapping writes ends before the other takes effect', async () => {
  const f = await fixture();
  const { apply, end } = steps(f);
  const writes = [f.routing.setProviderEnabled('codex', false), f.routing.setProviderEnabled('codex', true)];
  apply[1]!(); await settle(); end[0]!(); await writes[1];
  expect(await f.routing.isProviderEnabled('codex')).toBe(true);
  apply[0]!(); await settle();
  // The storage has the earlier write now, although its caller has not heard of it.
  end[1]!(); await writes[0];
  expect(await f.routing.isProviderEnabled('codex')).toBe(false);
});

it('does not keep what a read found during a write that ended first', async () => {
  const f = await fixture();
  const { apply, end } = steps(f);
  const written = f.routing.setProviderEnabled('codex', false);
  let release!: () => void;
  f.hold.get = () => new Promise(resolve => { release = resolve; });
  const early = f.routing.isProviderEnabled('codex');
  f.hold.get = async () => {};
  apply[0]!(); await settle(); end[0]!(); await written;
  release();
  expect(await early).toBe(true);
  expect(await f.routing.isProviderEnabled('codex')).toBe(false);
});
