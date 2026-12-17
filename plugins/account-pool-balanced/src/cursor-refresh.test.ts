import { afterEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createCursorAdapter } from "./cursor-adapter.js";
import { accountSchema, PROVIDER_BUDGET_MAX_AGE_MS as ttl } from "./contracts.js";
import { providerBudgetQuota, providerEvidenceFromUsage } from "./provider-budget.js";
import { QUOTA_MIGRATIONS, QuotaStore, type AccountStore } from "./store.js";

const start = 1_900_000_000_000;
const close: Array<() => void> = [];
afterEach(() => { for (const dispose of close.splice(0)) dispose(); });

function setup(reset = start + 2 * ttl) {
  const account = accountSchema.parse({
    id: "11111111-1111-4111-8111-111111111111", provider: "cursor", kind: "api-key",
    label: "Synthetic", email: null, accountUuid: null, subscriptionType: null, rateLimitTier: null,
    enabled: true, priority: 1, createdAt: start, lastUsedAt: null, lastUsedHostId: null,
  });
  const { id } = account;
  const db = new Database(":memory:");
  close.push(() => db.close());
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const quotas = new QuotaStore(db);
  const usage = (totalPercentUsed: number) => ({ billingCycleEnd: reset, planUsage: { totalPercentUsed } });
  quotas.put({ ...quotas.get(id), observedAt: start, sevenDayUtilization: .2,
    providerBudgetEvidence: providerEvidenceFromUsage("cursor", usage(20), start) });
  const adapter = createCursorAdapter({ exchangeUrl: "https://exchange.example", usageUrl: "https://usage.example/GetCurrentPeriodUsage" });
  const state = { time: start + 1, key: "first", account: account as typeof account | null };
  const getSecret = () => ({ kind: "api-key" as const, apiKey: state.key });
  const accounts = { get: async () => state.account, readSecret: async () => getSecret() } as unknown as AccountStore;
  const exchange = vi.fn(async () => Response.json({ accessToken: "synthetic-" + state.key }));
  const common = { account, accounts, quotas, now: () => state.time };
  const freshSecret = async () => (await adapter.refreshSecret({
    ...common, secret: getSecret(), fetch: exchange, forceRefresh: false,
  })).secret;
  const refresh = (fetch: typeof globalThis.fetch) => adapter.refreshUsage({ ...common, freshSecret, fetch });
  const read = () => quotas.get(id);
  const ready = () => providerBudgetQuota("cursor", read(), state.time).budgetReady;
  async function pause() {
    let release!: (response: Response) => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const response = new Promise<Response>(resolve => { release = resolve; });
    const running = refresh(() => { entered(); return response; });
    await started;
    return { release, running };
  }
  return { state, quotas, id, usage, pause, read, ready, refresh, exchange, freshSecret };
}

it.each(["ttl", "reset"] as const)("keeps the original Cursor %s boundary during refresh", async boundary => {
  const f = setup(boundary === "reset" ? start + 50 : undefined);
  const pending = await f.pause();
  f.state.time = boundary === "reset" ? start + 49 : start + ttl;
  expect(f.ready()).toBe(true);
  f.state.time++;
  expect(f.ready()).toBe(false);
  pending.release(new Response(null, { status: 503 }));
  await pending.running;
  expect(f.read().providerBudgetEvidence).toBeUndefined();
});

it.each(["exchange", "network", "http", "json", "missing", "invalid", "refused"])("revokes Cursor proof on %s failure", async failure => {
  const f = setup();
  if (failure === "exchange") f.exchange.mockRejectedValueOnce(Error("offline"));
  const result = f.refresh(async () => {
    if (failure === "network") throw Error("offline");
    if (failure === "http") return new Response(null, { status: 401 });
    if (failure === "refused") return Response.json({ ...f.usage(45), success: false });
    if (failure === "json") return new Response("{");
    return Response.json(failure === "missing" ? {} : f.usage(-1));
  });
  if (failure === "exchange" || failure === "network") await expect(result).rejects.toThrow("offline");
  else expect(await result).toBe(failure === "missing" ? "no-data" : "error");
  expect(f.read().providerBudgetEvidence).toBeUndefined();
  expect(f.read().sevenDayUtilization).toBe(.2);
});

it.each(["removed", "identity", "rotation", "revoked", "error"])("rejects late Cursor success after %s", async change => {
  const f = setup(), pending = await f.pause();
  if (change === "removed") { f.state.account = null; f.quotas.remove(f.id); }
  if (change === "identity") f.state.account = { ...f.state.account!, createdAt: start + 1 };
  if (change === "rotation") f.state.key = "second";
  if (change === "revoked") f.quotas.put({ ...f.read(), providerBudgetEvidence: undefined });
  if (change === "error") f.quotas.put({ ...f.read(), error: "blocked" });
  pending.release(Response.json(f.usage(45)));
  await pending.running;
  expect(f.ready()).toBe(false);
  expect(f.read().sevenDayUtilization).toBe(change === "removed" ? null : .2);
  if (change === "rotation") {
    await f.refresh(async (_, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-second");
      return Response.json(f.usage(35));
    });
    expect(f.ready()).toBe(true);
  }
});

it.each(["success", "failure", "newer failure"])("ignores superseded Cursor refresh (%s)", async late => {
  const f = setup(), pending = await f.pause();
  await f.refresh(async () => late === "newer failure" ? Response.json({}) : Response.json(f.usage(40)));
  pending.release(late === "failure" ? Response.json({}) : Response.json(f.usage(80)));
  await pending.running;
  expect(f.read().sevenDayUtilization).toBe(late === "newer failure" ? .2 : .4);
  expect(f.ready()).toBe(late !== "newer failure");
});

it("revokes on key change before sending usage and accepts the new binding in one refresh", async () => {
  const f = setup();
  await f.refresh(async () => Response.json(f.usage(30)));
  f.state.key = "replacement";
  const pending = await f.pause();
  expect(f.ready()).toBe(false);
  pending.release(Response.json(f.usage(50)));
  expect(await pending.running).toBe("observed");
  expect(f.read().sevenDayUtilization).toBe(.5);
  expect(f.ready()).toBe(true);
});

it("rejects a response delayed longer than the proof lifetime", async () => {
  const f = setup(), pending = await f.pause();
  f.state.time += ttl + 1;
  pending.release(Response.json(f.usage(25)));
  expect(await pending.running).toBe("error");
  expect(f.ready()).toBe(false);
});

it("protects a newer observation against late Cursor failure", async () => {
  const f = setup(), pending = await f.pause();
  f.quotas.put({ ...f.read(), providerBudgetEvidence: providerEvidenceFromUsage("cursor", f.usage(55), start + 1) });
  pending.release(Response.json({}));
  await pending.running;
  expect(f.read().providerBudgetEvidence?.windows[0].remainingPercent).toBe(45);
});

it("prevents a superseded success from restoring proof after a newer failure on an empty row", async () => {
  const f = setup();
  f.quotas.remove(f.id);
  const old = await f.pause();
  await f.refresh(async () => Response.json({}));
  old.release(Response.json(f.usage(20)));
  await old.running;
  expect(f.ready()).toBe(false);
});

it("rechecks the cycle boundary after optional plan metadata", async () => {
  const f = setup(start + 50);
  await f.refresh(async input => {
    if (String(input).endsWith("GetPlanInfo")) {
      f.state.time = start + 50;
      return Response.json({});
    }
    return Response.json(f.usage(35));
  });
  expect(f.read().providerBudgetEvidence).toBeUndefined();
  expect(f.read().sevenDayUtilization).toBe(.2);
});

it("rejects a late response if the minted token was replaced under the same key", async () => {
  const f = setup();
  const claims = Buffer.from(JSON.stringify({ exp: (start + 30_000) / 1000 })).toString("base64url");
  f.exchange.mockResolvedValueOnce(Response.json({ accessToken: "synthetic." + claims + ".fixture" }));
  const old = await f.pause();
  await f.freshSecret();
  expect(f.exchange).toHaveBeenCalledTimes(2);
  old.release(Response.json(f.usage(45)));
  expect(await old.running).toBe("error");
  expect(f.ready()).toBe(false);
});

it("keeps Cursor proof during mint and revokes it on exchange rejection", async () => {
  const f = setup();
  let reject!: (reason: Error) => void;
  f.exchange.mockImplementationOnce(() => new Promise<Response>((_, fail) => { reject = fail; }));
  const running = f.refresh(async () => { throw Error("unexpected usage"); });
  expect(f.ready()).toBe(true);
  reject(Error("unavailable"));
  await expect(running).rejects.toThrow("unavailable");
  expect(f.ready()).toBe(false);
});
