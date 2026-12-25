import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { accountA, accountB, cleanup, directory, exit, poolFixture, proxyScope } from "./client-policy-test-fixture.js";
import { HubTokenStore } from "./store.js";

afterEach(cleanup);
const client = "external_fixture";
const accepts = async () => {};
const files = async (dir: string, prefix: string) => (await fs.readdir(dir)).filter(name => name.startsWith(prefix));
const contents = async (dir: string) =>
  Promise.all((await fs.readdir(dir)).sort().map(async name => [name, await fs.readFile(path.join(dir, name), "utf8")]));
async function issued() {
  const dir = await directory();
  const store = new HubTokenStore(dir);
  const token = await store.forIssuedClient(client, "project", "autopilot", proxyScope(accountA));
  return { dir, store, token };
}

it("points an issued key at another account and leaves the secret as it was", async () => {
  const { dir, store, token } = await issued();
  await store.rotate(client);
  const renewed = await store.forIssuedClient(client, "project", "autopilot", proxyScope(accountA));
  const [name] = await files(dir, "hub-token-");
  const saved = async () => JSON.parse(await fs.readFile(path.join(dir, name!), "utf8"));
  const before = await saved();
  const expected = await store.clientScopePolicy(client);
  expect(Object.keys(expected)).toEqual(["hostId", "projectId", "purpose", "accountScope", "revision"]);
  expect(expected).toMatchObject({ hostId: client, projectId: "project", purpose: "autopilot", accountScope: proxyScope(accountA) });

  const changed = await store.clientScopePolicy(client, { expected, accountScope: proxyScope(accountB, accountB) }, accepts);
  expect(changed).toMatchObject({ hostId: client, projectId: "project", purpose: "autopilot", accountScope: proxyScope(accountB) });
  expect(changed.revision).not.toBe(expected.revision);
  for (const answer of [expected, changed]) for (const secret of [token, renewed]) expect(JSON.stringify(answer)).not.toContain(secret);

  // Only the scope differs on disk: the value, issue time, grace values, project and purpose stay the same.
  expect(before.previous).toHaveLength(1);
  expect(await saved()).toEqual({ ...before, accountScope: proxyScope(accountB) });
  expect((await fs.stat(path.join(dir, name!))).mode & 0o777).toBe(0o600);
  expect(await fs.readdir(dir)).toEqual([name]);
  // The current secret and the one still in its grace period both follow the client.
  for (const live of [store, new HubTokenStore(dir)]) for (const secret of [token, renewed]) {
    expect((await live.authenticateContext(secret))!.accountScope).toEqual(proxyScope(accountB));
    expect(live.validatesAccountScope(secret, proxyScope(accountB))).toBe(true);
    expect(live.validatesAccountScope(secret, proxyScope(accountA))).toBe(false);
  }
});

it("refuses every rebind it cannot prove and changes nothing", async () => {
  const { dir, store, token } = await issued();
  await store.clientQuotaPolicy(client, { expected: await store.clientQuotaPolicy(client), enabled: true });
  const before = await contents(dir);
  const expected = await store.clientScopePolicy(client);
  const accountScope = proxyScope(accountB);
  for (const change of [
    { expected: { ...expected, revision: accountA }, accountScope },
    { expected: { ...expected, hostId: "external_other" }, accountScope },
    { expected: { ...expected, projectId: "other" }, accountScope },
    { expected: { ...expected, purpose: null }, accountScope },
    { expected: { ...expected, accountScope }, accountScope },
    { expected, accountScope: proxyScope() },
    { expected, accountScope: { ...accountScope, schema: "bb-account-pool/client-account-scope/1" } },
    { expected, accountScope: { ...accountScope, accountIds: ["not-an-account"] } },
    { expected, accountScope: { ...accountScope, egress: { ...exit, version: 0 } } },
    { expected, accountScope: { ...accountScope, extra: true } },
    { expected, accountScope, value: token },
    { accountScope },
    null,
  ]) await expect(store.clientScopePolicy(client, change, accepts)).rejects.toThrow();
  // Without a validator, or when it does not know the account or the exit, the change is not written either.
  await expect(store.clientScopePolicy(client, { expected, accountScope })).rejects.toThrow("cannot be verified");
  await expect(store.clientScopePolicy(client, { expected, accountScope }, async () => { throw Error("Unknown account."); })).rejects.toThrow("Unknown account.");
  expect(await store.clientScopePolicy(client)).toEqual(expected);
  expect(await contents(dir)).toEqual(before);
  expect(store.allowsQuotaException(token, proxyScope(accountA))).toBe(true);
});

it("rebinds only an issued client that already has an account scope", async () => {
  const dir = await directory();
  const store = new HubTokenStore(dir);
  await store.forIssuedClient("external_plain", "project");
  await store.forProject("external_old", "project");
  await store.forThread("host", "project", "thread");
  for (const id of ["external_plain", "external_old", "host", "external_missing"])
    await expect(store.clientScopePolicy(id)).rejects.toThrow("scoped external client");
  // An empty scope denies every request. An operator may still point such a key at an account.
  const token = await store.forIssuedClient("external_empty", "project", undefined, proxyScope());
  const expected = await store.clientScopePolicy("external_empty");
  await store.clientScopePolicy("external_empty", { expected, accountScope: proxyScope(accountA) }, accepts);
  expect((await store.authenticateContext(token))!.accountScope).toEqual(proxyScope(accountA));
});

it("never carries an exception granted to an autopilot key to the new accounts or back with the old ones", async () => {
  const { dir, store, token } = await issued();
  const stale = await store.clientQuotaPolicy(client);
  await store.clientQuotaPolicy(client, { expected: stale, enabled: true });
  expect(store.allowsQuotaException(token, proxyScope(accountA))).toBe(true);
  for (const accountScope of [proxyScope(accountB), proxyScope(accountA)]) {
    await store.clientScopePolicy(client, { expected: await store.clientScopePolicy(client), accountScope }, accepts);
    expect(store.allowsQuotaException(token, accountScope)).toBe(false);
    expect(await files(dir, "quota-")).toEqual([]);
    const restored = new HubTokenStore(dir);
    await restored.initialize();
    expect(restored.allowsQuotaException(token, accountScope)).toBe(false);
    expect(await restored.clientQuotaPolicy(client)).toMatchObject({ accountScope, enabled: false });
  }
  await expect(store.clientQuotaPolicy(client, { expected: stale, enabled: true })).rejects.toThrow("changed");
});

it("lets one of two simultaneous rebinds win and tells the other to read again", async () => {
  const { store, token } = await issued();
  const expected = await store.clientScopePolicy(client);
  const results = await Promise.allSettled([proxyScope(accountB), proxyScope(accountA, accountB)]
    .map(accountScope => store.clientScopePolicy(client, { expected, accountScope }, accepts)));
  expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
  expect((results[1] as PromiseRejectedResult).reason.message).toContain("Read it again");
  expect((await store.authenticateContext(token))!.accountScope).toEqual(proxyScope(accountB));
});

it("moves the catalog revision with a rebind and not with a read", async () => {
  const { store, token } = await issued();
  const first = store.catalogRevision(token);
  const expected = await store.clientScopePolicy(client);
  expect(store.catalogRevision(token)).toBe(first);
  // Choosing the same scope again is not a change.
  expect(await store.clientScopePolicy(client, { expected, accountScope: proxyScope(accountA) }, accepts)).toEqual(expected);
  expect(store.catalogRevision(token)).toBe(first);
  const seen = new Set([first]);
  for (const accountScope of [proxyScope(accountB), proxyScope(accountA)]) {
    await store.clientScopePolicy(client, { expected: await store.clientScopePolicy(client), accountScope }, accepts);
    seen.add(store.catalogRevision(token));
  }
  expect(seen.size).toBe(3);
});

it("keeps the old scope when the new one cannot be written", async () => {
  const { dir, store, token } = await issued();
  const expected = await store.clientScopePolicy(client);
  vi.spyOn(fs, "rename").mockRejectedValueOnce(Error("disk full"));
  await expect(store.clientScopePolicy(client, { expected, accountScope: proxyScope(accountB) }, accepts)).rejects.toThrow("disk full");
  for (const live of [store, new HubTokenStore(dir)])
    expect((await live.authenticateContext(token))!.accountScope).toEqual(proxyScope(accountA));
});

it("serves the same key from the new account at once and closes the old one", async () => {
  const f = await poolFixture();
  const token = await f.client("team", f.first);
  await f.limit({ maxRequestsPer5h: 3 });
  await f.decide(true);
  const use = async () => {
    expect((await f.send(token)).status).toBe(200);
    const listed = JSON.parse((await f.models(token)).text).models.map((model: { slug: string }) => model.slug);
    return [listed, JSON.parse((await f.subscription(token)).text).providers[0].models];
  };
  expect(await use()).toEqual([["first-model"], ["first-model"]]);
  await f.rebind(f.second);
  // The same conversation, the model list and the account screen all follow the new account.
  expect(await use()).toEqual([["second-model"], ["second-model"]]);
  await f.accounts.setEnabled(f.second.id, false);
  expect((await f.send(token)).status).toBe(503);
  expect(f.served).toEqual(["first", "second"]);
  expect([...new Set(f.listed)]).toEqual(["first", "second"]);
  expect(await f.limits()).toMatchObject({ limits: { maxRequestsPer5h: 3 }, usage: { requestsLast5h: 2 } });
  expect(await f.clients.quotaPolicy("team")).toMatchObject({ enabled: true, source: "default" });
});

async function teamKey() {
  const dir = await directory();
  const store = new HubTokenStore(dir);
  const issue = (...accounts: string[]) => store.forIssuedClient(client, "project", undefined, proxyScope(...accounts));
  const token = await issue(accountA);
  const decide = async (enabled: boolean) =>
    store.clientQuotaPolicy(client, { expected: await store.clientQuotaPolicy(client), enabled });
  const rebind = async (...accounts: string[]) =>
    store.clientScopePolicy(client, { expected: await store.clientScopePolicy(client), accountScope: proxyScope(...accounts) }, accepts);
  /** What holds now and after a restart. Asking for the policy first must not decide anything. */
  const passes = async (secret: string, ...accounts: string[]) => {
    const restored = new HubTokenStore(dir);
    await restored.initialize();
    const answers = [store, restored].map(live => live.allowsQuotaException(secret, proxyScope(...accounts)));
    for (const live of [store, restored]) {
      await live.clientQuotaPolicy(client);
      answers.push(live.allowsQuotaException(secret, proxyScope(...accounts)));
    }
    expect(new Set(answers).size).toBe(1);
    return answers[0];
  };
  return { dir, store, token, issue, decide, rebind, passes };
}

it("lifts the pool thresholds for a team key by default, also after a rebind, a rotation and a new issuance", async () => {
  const { dir, store, token, issue, rebind, passes } = await teamKey();
  expect(await passes(token, accountA)).toBe(true);
  expect(await store.clientQuotaPolicy(client)).toMatchObject({ enabled: true, source: "default" });
  expect(await files(dir, "quota-")).toEqual([]);
  // The accounts of the request have to be the accounts of the key.
  expect(store.allowsQuotaException(token, proxyScope(accountB))).toBe(false);
  await rebind(accountB);
  expect(await passes(token, accountB)).toBe(true);
  await store.rotate(client);
  const renewed = await issue(accountB);
  // The replaced secret works on during its grace period, under the same rule.
  for (const secret of [token, renewed]) expect(await passes(secret, accountB)).toBe(true);
  await store.remove(client);
  expect(store.allowsQuotaException(renewed, proxyScope(accountB))).toBe(false);
  const next = await issue(accountA);
  expect(await passes(next, accountA)).toBe(true);
  expect(await store.clientQuotaPolicy(client)).toMatchObject({ enabled: true, source: "default" });
});

it("keeps an operator's refusal through a rebind, a rotation and a new issuance until it is lifted", async () => {
  const { dir, store, token, issue, decide, rebind, passes } = await teamKey();
  const refused = await decide(false);
  expect(refused).toMatchObject({ enabled: false, source: "operator" });
  expect(await passes(token, accountA)).toBe(false);
  await rebind(accountB);
  expect(await passes(token, accountB)).toBe(false);
  await rebind(accountA);
  expect(await passes(token, accountA)).toBe(false);
  // The snapshot from before the two changes no longer decides anything.
  await expect(store.clientQuotaPolicy(client, { expected: refused, enabled: true })).rejects.toThrow("changed");
  await store.rotate(client);
  const renewed = await issue(accountA);
  for (const secret of [token, renewed]) expect(await passes(secret, accountA)).toBe(false);
  await store.remove(client);
  const [left] = await fs.readdir(dir);
  expect(await fs.readdir(dir)).toEqual([expect.stringMatching(/^quota-/)]);
  for (const secret of [token, renewed, client]) expect(await fs.readFile(path.join(dir, left!), "utf8")).not.toContain(secret);
  // The name is issued again by another process.
  const later = new HubTokenStore(dir);
  const next = await later.forIssuedClient(client, "project", undefined, proxyScope(accountB));
  expect(later.allowsQuotaException(next, proxyScope(accountB))).toBe(false);
  expect(await later.clientQuotaPolicy(client)).toMatchObject({ enabled: false, source: "operator" });
  await later.clientQuotaPolicy(client, { expected: await later.clientQuotaPolicy(client), enabled: true });
  expect(later.allowsQuotaException(next, proxyScope(accountB))).toBe(true);
});

it("does not lift the pool thresholds for keys that are not team keys", async () => {
  const { store } = await teamKey();
  const auto = await store.forIssuedClient("external_auto", "project", "autopilot", proxyScope(accountA));
  const empty = await store.forIssuedClient("external_empty", "project", undefined, proxyScope());
  expect(store.allowsQuotaException(auto, proxyScope(accountA))).toBe(false);
  expect(await store.clientQuotaPolicy("external_auto")).toMatchObject({ enabled: false, source: "default" });
  expect(store.allowsQuotaException(auto, proxyScope(accountA))).toBe(false);
  expect(store.allowsQuotaException(empty, proxyScope())).toBe(false);
  // Asking about an autopilot key is not a refusal for a team key issued later under its name.
  await store.remove("external_auto");
  const team = await store.forIssuedClient("external_auto", "project", undefined, proxyScope(accountA));
  expect(store.allowsQuotaException(team, proxyScope(accountA))).toBe(true);
});

it("serves a team key past a reached pool threshold through a rebind and a new issuance, and reports it for the account", async () => {
  const f = await poolFixture();
  const token = await f.client("team", f.first);
  for (const account of [f.first, f.second]) f.quota(account, 98);
  const threshold = { status: 403, code: "POOL_QUOTA_THRESHOLD" };
  expect(await f.send(f.owner)).toMatchObject(threshold);
  expect((await f.send(token)).status).toBe(200);
  expect((await f.status(f.first)).teamKeys).toEqual({ unaffected: 1, withReserve: 0, limited: 0 });
  expect(await f.status(f.second)).not.toHaveProperty("teamKeys");
  await f.rebind(f.second);
  expect((await f.send(token)).status).toBe(200);
  await f.limit({ minAccountRemainingWeeklyPercent: 1 });
  expect((await f.status(f.second)).teamKeys).toEqual({ unaffected: 1, withReserve: 1, limited: 0 });
  // The account is spent for everybody, and stays spent for the key.
  f.quota(f.second, 100);
  expect(await f.send(token)).toMatchObject({ status: 403, code: "POOL_QUOTA_EXHAUSTED" });
  f.quota(f.second, 98);
  await f.decide(false);
  expect((await f.status(f.second)).teamKeys).toEqual({ unaffected: 0, withReserve: 0, limited: 1 });
  expect(await f.send(token)).toMatchObject(threshold);
  await f.clients.revoke("team");
  const renewed = await f.client("team", f.first);
  expect(await f.send(renewed)).toMatchObject(threshold);
  await f.decide(true);
  expect((await f.send(renewed)).status).toBe(200);
  expect(f.served).toEqual(["first", "second", "first"]);
});

it("refuses a request admitted under the old accounts before it leaves", async () => {
  const f = await poolFixture();
  const token = await f.client("team", f.first);
  let reads = 0;
  f.onGuard(async () => { if (++reads === 2) await f.rebind(f.second); });
  expect(await f.send(token)).toMatchObject({ status: 403, code: "POOL_ACCOUNT_POLICY" });
  expect(f.served).toEqual([]);
  expect((await f.limits()).usage).toMatchObject({ activeRequests: 0, requestsLast5h: 0 });
  expect((await f.send(token)).status).toBe(200);
  expect(f.served).toEqual(["second"]);
});
