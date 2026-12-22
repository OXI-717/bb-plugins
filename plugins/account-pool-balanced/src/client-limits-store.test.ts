import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { NO_CLIENT_LIMITS } from "./client-limits.js";
import { accountA, accountB, cleanup, directory, proxyScope } from "./client-policy-test-fixture.js";
import { HubTokenStore } from "./store.js";

afterEach(cleanup);
const client = "external_fixture";
const sidecars = async (dir: string) => (await fs.readdir(dir)).filter(name => name.startsWith("limits-"));
async function issued() {
  const dir = await directory();
  const store = new HubTokenStore(dir);
  const token = await store.forIssuedClient(client, "project", undefined, proxyScope(accountA));
  return { dir, store, token };
}
const set = async (store: HubTokenStore, limits: object, id = client) =>
  store.clientLimitsPolicy(id, { expected: await store.clientLimitsPolicy(id), limits });

it("reads, changes and removes limits without exposing the credential", async () => {
  const { dir, store, token } = await issued();
  const initial = await store.clientLimitsPolicy(client);
  expect(initial).toEqual({ hostId: client, projectId: "project", purpose: null, limits: NO_CLIENT_LIMITS, revision: initial.revision });
  // Reading writes nothing, and a client nobody limited stays unlimited.
  expect(await sidecars(dir)).toEqual([]);
  expect(store.clientPolicy(token)).toEqual({ hostId: client, limits: NO_CLIENT_LIMITS });

  const first = await store.clientLimitsPolicy(client, { expected: initial, limits: { maxConcurrentRequests: 2, minAccountRemaining5hPercent: 30.5 } });
  expect(first.limits).toEqual({ ...NO_CLIENT_LIMITS, maxConcurrentRequests: 2, minAccountRemaining5hPercent: 30.5 });
  expect(first.revision).not.toBe(initial.revision);
  // A field that is not named keeps its limit; only null removes one.
  const second = await store.clientLimitsPolicy(client, {
    expected: { ...first, usage: { activeRequests: 1 } }, limits: { maxRequestsPer5h: 10, maxConcurrentRequests: null },
  });
  expect(second.limits).toEqual({ ...NO_CLIENT_LIMITS, maxRequestsPer5h: 10, minAccountRemaining5hPercent: 30.5 });

  const [name] = await sidecars(dir);
  expect((await fs.stat(path.join(dir, name!))).mode & 0o777).toBe(0o600);
  expect(await sidecars(dir)).toHaveLength(1);
  const saved = await fs.readFile(path.join(dir, name!), "utf8");
  for (const text of [saved, JSON.stringify([initial, first, second])]) expect(text).not.toContain(token);
  expect(JSON.stringify(second)).not.toContain(JSON.parse(saved).binding);

  const restored = new HubTokenStore(dir);
  await restored.initialize();
  expect(await restored.clientLimitsPolicy(client)).toEqual(second);
  expect(restored.clientPolicy(token)).toEqual({ hostId: client, limits: second.limits });
});

it("refuses a stale snapshot, another client's snapshot and values outside the allowed ranges", async () => {
  const { dir, store } = await issued();
  await store.forIssuedClient("external_other", "project");
  const stale = await store.clientLimitsPolicy(client);
  await store.clientLimitsPolicy(client, { expected: stale, limits: { maxRequestsPer5h: 5 } });
  const saved = async () => fs.readFile(path.join(dir, (await sidecars(dir))[0]!), "utf8");
  const before = await saved();
  for (const expected of [stale, await store.clientLimitsPolicy("external_other")])
    await expect(store.clientLimitsPolicy(client, { expected, limits: { maxRequestsPer5h: 6 } })).rejects.toThrow("Read them again");
  const expected = await store.clientLimitsPolicy(client);
  for (const limits of [
    {}, null, { maxConcurrentRequests: 0 }, { maxConcurrentRequests: 17 }, { maxConcurrentRequests: 1.5 }, { maxConcurrentRequests: "2" },
    { maxRequestsPer5h: 0 }, { maxRequestsPer5h: 100_001 }, { maxRequestsPer24h: 1_000_001 },
    { minAccountRemaining5hPercent: 0.9 }, { minAccountRemaining5hPercent: 99.1 }, { minAccountRemainingWeeklyPercent: 100 }, { unknown: 1 },
  ]) await expect(store.clientLimitsPolicy(client, { expected, limits })).rejects.toThrow();
  expect(await saved()).toBe(before);
  for (const id of ["external_missing", "host"]) await expect(store.clientLimitsPolicy(id)).rejects.toThrow("external client");
});

it.each<[string, (saved: { limits: object }) => string]>([
  ["broken JSON", () => "{"],
  ["nothing in it", () => ""],
  ["an unknown field", saved => JSON.stringify({ ...saved, extra: true })],
  ["a limit this release does not know", saved => JSON.stringify({ ...saved, limits: { ...saved.limits, maxTokens: 1 } })],
  ["a missing limit", saved => JSON.stringify({ ...saved, limits: { maxRequestsPer5h: 1 } })],
  ["the binding of another credential", saved => JSON.stringify({ ...saved, binding: "0".repeat(64) })],
])("treats a limits file with %s as unreadable, never as no limits", async (_name, damage) => {
  const { dir, store, token } = await issued();
  const neighbour = await store.forIssuedClient("external_neighbour", "project");
  await set(store, { maxRequestsPer24h: 7 });
  const file = path.join(dir, (await sidecars(dir))[0]!);
  await fs.writeFile(file, damage(JSON.parse(await fs.readFile(file, "utf8"))));

  const restored = new HubTokenStore(dir);
  await restored.initialize();
  // Only this client is affected; the others, and the pool itself, start as usual.
  expect(restored.clientPolicy(token)).toEqual({ hostId: client, limits: null });
  expect(restored.clientPolicy(neighbour)).toEqual({ hostId: "external_neighbour", limits: NO_CLIENT_LIMITS });
  const broken = await restored.clientLimitsPolicy(client);
  expect(broken.limits).toBeNull();
  // Repair needs a decision about every limit, so none can disappear unnoticed.
  await expect(restored.clientLimitsPolicy(client, { expected: broken, limits: { maxRequestsPer24h: 7 } })).rejects.toThrow("every limit");
  const repaired = await restored.clientLimitsPolicy(client, { expected: broken, limits: { ...NO_CLIENT_LIMITS, maxRequestsPer24h: 7 } });
  expect(restored.clientPolicy(token)!.limits).toEqual({ ...NO_CLIENT_LIMITS, maxRequestsPer24h: 7 });
  const again = new HubTokenStore(dir);
  await again.initialize();
  expect(await again.clientLimitsPolicy(client)).toEqual(repaired);
});

it("keeps limits through a rebind, a rotation and the grace period, and drops them with the client", async () => {
  const { dir, store, token } = await issued();
  const limited = await set(store, { maxConcurrentRequests: 1, maxRequestsPer24h: 50 });
  await store.clientScopePolicy(client, { expected: await store.clientScopePolicy(client), accountScope: proxyScope(accountB) }, async () => {});
  expect(await store.clientLimitsPolicy(client)).toEqual(limited);
  await store.rotate(client);
  const renewed = await store.forIssuedClient(client, "project", undefined, proxyScope(accountB));
  for (const live of [store, new HubTokenStore(dir)]) {
    await live.initialize();
    for (const secret of [token, renewed]) expect(live.clientPolicy(secret)).toEqual({ hostId: client, limits: limited.limits });
  }
  await store.clientQuotaPolicy(client, { expected: await store.clientQuotaPolicy(client), enabled: true });
  await store.remove(client);
  expect(await fs.readdir(dir)).toEqual([]);
  expect(store.clientPolicy(renewed)).toBeUndefined();
  // A client issued later under the same name starts without them, even if an old file was left behind.
  await fs.writeFile(path.join(dir, `limits-${createHash("sha256").update(client).digest("hex")}.json`), "{");
  const next = await store.forIssuedClient(client, "project");
  expect(store.clientPolicy(next)).toEqual({ hostId: client, limits: NO_CLIENT_LIMITS });
  expect(await sidecars(dir)).toEqual([]);
});

it("covers unscoped and older project clients, and never an ordinary host or thread credential", async () => {
  const dir = await directory();
  const store = new HubTokenStore(dir);
  const plain = await store.forIssuedClient("external_plain", null);
  const old = await store.forProject("external_old", "project");
  const host = await store.forHost("host");
  const thread = await store.forThread("host", "project", "thread");
  expect(await set(store, { maxRequestsPer5h: 3 }, "external_plain")).toMatchObject({ projectId: null });
  expect(await set(store, { maxRequestsPer5h: 4 }, "external_old")).toMatchObject({ projectId: "project" });
  await expect(store.clientLimitsPolicy("host")).rejects.toThrow("external client");
  for (const live of [store, new HubTokenStore(dir)]) {
    await live.initialize();
    expect(live.clientPolicy(plain)).toMatchObject({ hostId: "external_plain", limits: { maxRequestsPer5h: 3 } });
    expect(live.clientPolicy(old)).toMatchObject({ hostId: "external_old", limits: { maxRequestsPer5h: 4 } });
    for (const token of [host, thread, "x".repeat(43), null]) expect(live.clientPolicy(token)).toBeUndefined();
  }
  // Every project key of one older client shares its limits, so no single project is named.
  const second = await store.forProject("external_old", "second");
  expect(store.clientPolicy(second)).toEqual(store.clientPolicy(old));
  expect(await store.clientLimitsPolicy("external_old")).toMatchObject({ projectId: null, limits: { maxRequestsPer5h: 4 } });
});

it("leaves the previous limits in force when a change cannot be written", async () => {
  const { dir, store, token } = await issued();
  const limited = await set(store, { maxRequestsPer5h: 5 });
  vi.spyOn(fs, "rename").mockRejectedValueOnce(Error("disk full"));
  await expect(store.clientLimitsPolicy(client, { expected: limited, limits: { maxRequestsPer5h: null } })).rejects.toThrow("disk full");
  expect(await store.clientLimitsPolicy(client)).toEqual(limited);
  expect(store.clientPolicy(token)!.limits!.maxRequestsPer5h).toBe(5);
  // No temporary file is left behind.
  expect((await fs.readdir(dir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
});
