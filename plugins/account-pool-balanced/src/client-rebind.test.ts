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

it("never carries a quota exception to the new accounts or back with the old ones", async () => {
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
  await f.passThresholds();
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
  expect(await f.clients.quotaPolicy("team")).toMatchObject({ enabled: false });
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
