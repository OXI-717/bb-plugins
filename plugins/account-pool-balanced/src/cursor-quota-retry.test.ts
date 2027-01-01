import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { accountPoolConfigSchema, accountSchema, PROVIDER_BUDGET_MAX_AGE_MS as ttl } from "./contracts.js";
import { EgressUnavailable, type AccountRoute } from "./account-egress.js";
import { GuardRequiredError, VpnRequiredError } from "./network-errors.js";
import { createHub } from "./hub.js";
import { providerBudgetQuota, providerEvidenceFromUsage } from "./provider-budget.js";
import { cursorQuotaDiagnostic, type CursorQuotaDiagnostic } from "./cursor-quota-retry.js";
import { QUOTA_MIGRATIONS, QuotaStore, type AccountStore, type PoolAffinityStore } from "./store.js";

const start = 1_900_000_000_000;
const close: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dispose of close.splice(0)) dispose();
});

function fixture() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const account = accountSchema.parse({
    id: "11111111-1111-4111-8111-111111111111", provider: "cursor", kind: "api-key",
    label: "Synthetic", email: null, accountUuid: null, subscriptionType: null, rateLimitTier: null,
    enabled: true, priority: 1, createdAt: start, lastUsedAt: null, lastUsedHostId: null,
  });
  const { id } = account;
  const state = { key: "first", account: { ...account }, now: start + 1 };
  const db = new Database(":memory:");
  close.push(() => db.close());
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const quotas = new QuotaStore(db);
  const read = () => quotas.get(id);
  const usage = (totalPercentUsed: number) => ({ billingCycleEnd: start + 2 * ttl, planUsage: { totalPercentUsed } });
  quotas.put({ ...read(), sevenDayUtilization: .2, observedAt: start,
    providerBudgetEvidence: providerEvidenceFromUsage("cursor", usage(20), start) });
  const guard = vi.fn(async () => {});
  const route = vi.fn(async (): Promise<AccountRoute> => ({ assigned: false, profile: null, fetch: () => undefined }));
  const exchange = vi.fn(async () => Response.json({ accessToken: "fixture" }));
  const collect = vi.fn(async () => Response.json(usage(35)));
  const now = () => state.now;
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [], vpnGuardEnabled: true });
  const events: CursorQuotaDiagnostic[] = [];
  const hub = createHub({
    accounts: { list: async () => [account], get: async () => state.account,
      readSecret: async () => ({ kind: "api-key", apiKey: state.key }) } as unknown as AccountStore,
    quotas, now, onCursorQuota: event => events.push(event), affinity: {} as PoolAffinityStore, route: "/",
    hubTokens: { authenticate: async () => null, list: async () => [] },
    getSettings: () => settings,
    guardCheck: guard, accountRoute: route, cursorExchangeUrl: "https://fixture.invalid/token",
    cursorUsageUrl: "https://fixture.invalid/usage",
    fetch: async () => { throw Error("Unexpected route"); },
    fetchIpv4: async input => String(input).endsWith("/token") ? exchange() : collect(),
  });
  const diagnostics = () => events;
  const finish = async (running = hub.refreshUsage()) => {
    await vi.advanceTimersByTimeAsync(1000);
    await running;
  };
  return { hub, id, quotas, state, settings, read, guard, route, collect, exchange, diagnostics, finish };
}

const network = () => new TypeError("synthetic message", { cause: Object.assign(Error(), { code: "ECONNRESET" }) });
const delay = () => new GuardRequiredError("cursor", true, "timeout");

it("shares the delayed retry and keeps only the original proof lifetime until success", async () => {
  const f = fixture();
  f.collect.mockRejectedValueOnce(network());
  const running = Promise.all([f.hub.refreshUsage(), f.hub.refreshUsage()]);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.collect).toHaveBeenCalledTimes(1);
  expect(f.read().providerBudgetEvidence?.observedAt).toBe(start);
  expect(providerBudgetQuota("cursor", f.read(), start + ttl + 1).budgetReady).toBe(false);
  await f.finish(running.then(() => {}));
  expect(f.route).toHaveBeenCalledTimes(2);
  expect(f.collect).toHaveBeenCalledTimes(2);
  expect(f.read().providerBudgetEvidence?.windows[0].remainingPercent).toBe(65);
  expect(f.diagnostics()).toEqual([{ stage: "usage", reason: "network", retry: true }]);
});

it.each(["timeout", "rpc_failed"] as const)("rechecks Guard from scratch on %s and shares the retry budget", async reason => {
  const f = fixture();
  f.guard.mockRejectedValueOnce(new GuardRequiredError("cursor", true, reason));
  f.exchange.mockRejectedValueOnce(network());
  await f.finish();
  expect(f.guard).toHaveBeenCalledTimes(3);
  expect(f.exchange).toHaveBeenCalledTimes(1);
  expect(f.collect).not.toHaveBeenCalled();
  expect(f.diagnostics()).toMatchObject([
    { stage: "guard", reason, retry: true }, { stage: "exchange", reason: "network", retry: false },
  ]);
  expect(f.read().providerBudgetEvidence).toBeUndefined();
  expect(f.read().sevenDayUtilization).toBe(.2);
});

it("retries exchange once and never uses an old Guard answer", async () => {
  const f = fixture();
  f.exchange.mockRejectedValueOnce(network());
  await f.finish();
  expect(f.exchange).toHaveBeenCalledTimes(2);
  expect(f.collect).toHaveBeenCalledTimes(1);
  expect(f.guard).toHaveBeenCalledTimes(7);
});

it.each([
  ["blocked", new GuardRequiredError("cursor")],
  ["invalid_decision", new GuardRequiredError("cursor", true, "invalid_decision")],
  ["unavailable", new GuardRequiredError("cursor", true)],
  ["policy", new VpnRequiredError("cursor")],
] as const)("never retries a Guard or policy refusal (%s)", async (reason, error) => {
  const f = fixture();
  f.guard.mockRejectedValueOnce(error);
  await f.finish();
  expect(f.guard).toHaveBeenCalledTimes(1);
  expect(f.exchange).not.toHaveBeenCalled();
  expect(f.diagnostics()).toEqual([{ stage: "guard", reason, retry: false }]);
});

it.each(["blocked", "timeout", "egress", "policy", "stop", "disabled", "key", "identity", "newer"] as const)(
  "cancels the pending retry after %s", async change => {
    const f = fixture();
    f.collect.mockRejectedValueOnce(network());
    const running = f.hub.refreshUsage();
    await vi.advanceTimersByTimeAsync(100);
    expect(f.collect).toHaveBeenCalledTimes(1);
    if (change === "blocked") f.guard.mockRejectedValueOnce(new GuardRequiredError("cursor"));
    if (change === "timeout") f.guard.mockRejectedValueOnce(delay());
    if (change === "egress") f.route.mockRejectedValueOnce(new EgressUnavailable());
    if (change === "policy") f.settings.vpnGuardEnabled = false;
    if (change === "stop") await f.hub.stop();
    if (change === "disabled") f.state.account.enabled = false;
    if (change === "key") f.state.key = "replacement";
    if (change === "identity") f.state.account.createdAt++;
    if (change === "newer") f.quotas.put({ ...f.read(), observedAt: start + 2, sevenDayUtilization: .5,
      providerBudgetEvidence: { ...f.read().providerBudgetEvidence!, observedAt: start + 2 } });
    await f.finish(running);
    expect(f.collect).toHaveBeenCalledTimes(1);
    expect(f.exchange).toHaveBeenCalledTimes(1);
    expect(f.read().providerBudgetEvidence?.observedAt).toBe(change === "newer" ? start + 2 : undefined);
    expect(f.diagnostics()).toHaveLength(2);
    if (change === "stop") {
      expect(f.guard).toHaveBeenCalledTimes(4);
      expect(f.route).toHaveBeenCalledTimes(1);
      expect(f.diagnostics().at(-1)?.reason).toBe("stopped");
    }
    if (change === "policy") expect(f.diagnostics().at(-1)?.reason).toBe("policy");
    if (change === "newer") expect(f.hub["quotaCollection"].has(f.id)).toBe(false);
  });

it.each(["before the check", "during the exchange", "before the retry"])("reads the quota of an account that works (%s)", async begins => {
  const f = fixture();
  const work = () => f.hub["inFlightByAccount"].set(f.id, 1);
  if (begins === "before the check") work();
  if (begins === "during the exchange") f.exchange.mockImplementationOnce(async () => { work(); return Response.json({ accessToken: "fixture" }); });
  if (begins === "before the retry") f.collect.mockImplementationOnce(async () => { work(); throw network(); });
  await f.finish();
  expect(f.read().providerBudgetEvidence?.windows[0].remainingPercent).toBe(65);
  expect(f.hub.quotaCheck(f.id)).toBeUndefined();
});

it("asks Cursor no more often while the account works", async () => {
  const f = fixture();
  f.hub["inFlightByAccount"].set(f.id, 1);
  await f.finish();
  f.state.now += 60_000;
  await f.finish();
  expect(f.collect).toHaveBeenCalledTimes(1);
  expect(f.exchange).toHaveBeenCalledTimes(1);
});

it("reads the quota of a working account by hand too", async () => {
  const f = fixture();
  f.hub["inFlightByAccount"].set(f.id, 1);
  await f.finish(f.hub.refreshUsage(f.id, true, true));
  expect(f.read().providerBudgetEvidence?.windows[0].remainingPercent).toBe(65);
});

it.each(["http", "refused", "invalid", "missing", "unknown", "network"])("fails closed with a fixed reason on %s", async reason => {
  const f = fixture();
  if (reason === "http") f.collect.mockResolvedValueOnce(new Response(null, { status: 429 }));
  if (reason === "refused") f.collect.mockResolvedValueOnce(Response.json({ error: "synthetic" }));
  if (reason === "invalid") f.collect.mockResolvedValueOnce(new Response("{"));
  if (reason === "missing") f.collect.mockResolvedValueOnce(Response.json({}));
  if (reason === "unknown") f.collect.mockRejectedValueOnce(Object.assign(Error(f.id), { code: "synthetic" }));
  if (reason === "network") f.collect.mockRejectedValue(network());
  await f.finish();
  expect(f.collect).toHaveBeenCalledTimes(reason === "network" ? 2 : 1);
  expect(f.read().providerBudgetEvidence).toBeUndefined();
  expect(f.read().observedAt).toBe(start);
  expect(f.diagnostics().at(-1)).toEqual({ stage: "usage", reason, retry: false });
});

it("does not retry a manual refresh", async () => {
  const f = fixture();
  f.collect.mockRejectedValueOnce(network());
  await f.finish(f.hub.refreshUsage(f.id, true));
  expect(f.collect).toHaveBeenCalledTimes(1);
  expect(f.diagnostics()).toEqual([]);
});

it("does not turn a rejected exchange into a network retry when cleanup fails", async () => {
  const f = fixture();
  f.exchange.mockResolvedValueOnce(new Response(new ReadableStream({ cancel() { throw network(); } }), { status: 403 }));
  await f.finish();
  expect(f.exchange).toHaveBeenCalledTimes(1);
  expect(f.collect).not.toHaveBeenCalled();
  expect(f.diagnostics()).toEqual([{ stage: "exchange", reason: "http", retry: false }]);
});

it("checks credentials after the final Guard read before dispatch", async () => {
  const f = fixture();
  f.collect.mockRejectedValueOnce(network());
  const running = f.hub.refreshUsage();
  await vi.advanceTimersByTimeAsync(100);
  f.guard.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => { f.state.key = "replacement"; });
  await f.finish(running);
  expect(f.collect).toHaveBeenCalledTimes(1);
  expect(f.diagnostics().at(-1)).toMatchObject({ reason: "changed", retry: false });
});

it("refuses a switch from assigned egress to direct on retry", async () => {
  const f = fixture();
  const proxy = vi.fn<typeof fetch>(async input => {
    if (String(input).endsWith("/token")) return Response.json({ accessToken: "fixture" });
    throw network();
  });
  f.route.mockResolvedValueOnce({ assigned: true, profile: null, fetch: () => proxy });
  await f.finish();
  expect(proxy).toHaveBeenCalledTimes(2);
  expect(f.route).toHaveBeenCalledTimes(2);
  expect(f.collect).not.toHaveBeenCalled();
  expect(f.diagnostics().at(-1)).toMatchObject({ stage: "route", reason: "egress", retry: false });
});

it("rejects extra fields and arbitrary text in quota diagnostics", () => {
  const event = { stage: "usage", reason: "network", retry: false };
  expect(cursorQuotaDiagnostic.safeParse(event).success).toBe(true);
  for (const extra of [{ accountId: "synthetic" }, { message: "synthetic" }, { stage: "synthetic" },
    { reason: "synthetic" }, { retry: "true" }]) {
    expect(cursorQuotaDiagnostic.safeParse({ ...event, ...extra }).success).toBe(false);
  }
});

it("starts a new scheduled cycle with a key rotated between cycles", async () => {
  const f = fixture();
  await f.finish();
  f.state.key = "replacement";
  f.state.now += 300_001;
  await f.finish();
  expect(f.exchange).toHaveBeenCalledTimes(2);
  expect(f.read().providerBudgetEvidence?.observedAt).toBe(f.state.now);
});

it("requires fresh permission even when a previous exchange passed Guard", async () => {
  const f = fixture();
  f.guard.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(delay()).mockRejectedValueOnce(new GuardRequiredError("cursor"));
  await f.finish();
  expect(f.exchange).toHaveBeenCalledTimes(1);
  expect(f.collect).not.toHaveBeenCalled();
  expect(f.diagnostics()).toMatchObject([
    { stage: "usage", reason: "timeout", retry: true }, { stage: "guard", reason: "blocked", retry: false },
  ]);
});

it("recovers from a transient body read failure with a fresh request", async () => {
  const f = fixture();
  f.collect.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { controller.error(network()); } })));
  await f.finish();
  expect(f.collect).toHaveBeenCalledTimes(2);
  expect(f.read().providerBudgetEvidence?.observedAt).toBe(f.state.now);
});

it("does not retry or publish an unconfirmed billing cycle", async () => {
  const f = fixture();
  f.collect.mockResolvedValueOnce(Response.json({ planUsage: { totalPercentUsed: 25 } }));
  await f.finish();
  expect(f.collect).toHaveBeenCalledTimes(1);
  expect(f.read().providerBudgetEvidence).toBeUndefined();
  expect(f.diagnostics()).toEqual([{ stage: "commit", reason: "invalid", retry: false }]);
});

it.each([false, true])("retries exchange for a rotated Cursor key unless it changes again (changed=%s)", async changed => {
  const f = fixture();
  await f.finish();
  f.state.key = "second";
  f.state.now += 300_001;
  f.exchange.mockRejectedValueOnce(network());
  const running = f.hub.refreshUsage();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.exchange).toHaveBeenCalledTimes(2);
  expect(f.read().providerBudgetEvidence).toBeUndefined();
  if (changed) f.state.key = "third";
  await f.finish(running);
  expect(f.exchange).toHaveBeenCalledTimes(changed ? 2 : 3);
  expect(f.collect).toHaveBeenCalledTimes(changed ? 1 : 2);
  expect(f.read().providerBudgetEvidence?.observedAt).toBe(changed ? undefined : f.state.now);
  expect(f.diagnostics()[0]).toEqual({stage: "exchange", reason: "network", retry: true});
  if (changed) expect(f.diagnostics().at(-1)?.reason).toBe("changed");
});
