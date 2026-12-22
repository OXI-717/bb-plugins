import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { headerReadings, reserveRefusal, savedReadings, usageReadings, type RemainingReading } from "./account-remaining.js";
import { NO_CLIENT_LIMITS, type ClientLimits } from "./client-limits.js";
import { accountA, accountB } from "./client-policy-test-fixture.js";
import type { AccountQuota, PoolProvider } from "./contracts.js";
import { codexQuotaFromUsage } from "./codex-adapter.js";
import { providerEvidenceFromUsage } from "./provider-budget.js";
import { QUOTA_MIGRATIONS, QuotaStore } from "./store.js";
import { zaiEvidenceFromUsages } from "./zai-budget.js";

const now = 1_900_000_000_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const store = () => {
  const db = new Database(":memory:");
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  return new QuotaStore(db, () => now);
};
const empty = store().get(accountA);
const reading = (window: RemainingReading["window"], remainingPercent: number, more: Partial<RemainingReading> = {}): RemainingReading =>
  ({ window, remainingPercent, resetAt: now + HOUR, observedAt: now, ...more });
const refusal = (limits: Partial<ClientLimits>, readings: RemainingReading[], quota: AccountQuota = empty, at = now) =>
  reserveRefusal({ ...NO_CLIENT_LIMITS, ...limits }, readings, quota, "opus", at);
const five = (minimum: number) => ({ minAccountRemaining5hPercent: minimum });
const week = (minimum: number) => ({ minAccountRemainingWeeklyPercent: minimum });

const codexHeaders = (values: Partial<Record<string, string>>) => new Headers(Object.entries(values).map(([key, value]) => [`x-codex-${key}`, value!]));
const primary = { "primary-used-percent": "40.5", "primary-window-minutes": "300", "primary-reset-after-seconds": "3600" };
const secondary = { "secondary-used-percent": "10", "secondary-window-minutes": "10080", "secondary-reset-at": String(now / 1_000 + 86_400) };

it("reads complete Codex headers and ignores a window that is only partly there", () => {
  expect(headerReadings("codex", codexHeaders({ ...primary, ...secondary }), now)).toEqual([
    reading("fiveHour", 59.5), reading("weekly", 90, { resetAt: now + 24 * HOUR }),
  ]);
  for (const broken of [
    { "primary-used-percent": "" }, { "primary-used-percent": "-5" }, { "primary-used-percent": "4e1" }, { "primary-used-percent": "NaN" },
    { "primary-window-minutes": "" }, { "primary-window-minutes": "0" }, { "primary-window-minutes": "301" },
    { "primary-reset-after-seconds": "" }, { "primary-reset-after-seconds": "0" }, { "primary-reset-at": String(now / 1_000 - 1) },
  ]) expect(headerReadings("codex", codexHeaders({ ...primary, ...secondary, ...broken }), now)).toEqual([expect.objectContaining({ window: "weekly" })]);
  expect(headerReadings("codex", codexHeaders({ "primary-used-percent": "0", "primary-window-minutes": "0", "primary-reset-at": "", "primary-reset-after-seconds": "0" }), now)).toEqual([]);
  // A window the provider calls spent leaves nothing, whatever else the answer says about it.
  for (const spent of [{ "primary-over-limit": "true" }, { "primary-used-percent": "104" }])
    expect(headerReadings("codex", codexHeaders({ ...primary, ...spent }), now)).toEqual([reading("fiveHour", 0)]);
  expect(headerReadings("codex", codexHeaders({ "primary-window-minutes": "300", "primary-over-limit": "true" }), now)).toEqual([reading("fiveHour", 0, { resetAt: null })]);
});

const claudeHeaders = (values: Record<string, string>) => new Headers(Object.entries(values).map(([key, value]) => [`anthropic-ratelimit-unified-${key}`, value]));
it("reads Claude fractions and never borrows a missing window", () => {
  const reset = String(now / 1_000 + 3_600);
  expect(headerReadings("claude", claudeHeaders({ "5h-utilization": "0.25", "5h-reset": reset, "7d-utilization": "0.5", "7d-reset": reset }), now))
    .toEqual([reading("fiveHour", 75), reading("weekly", 50)]);
  expect(headerReadings("claude", claudeHeaders({ "5h-utilization": "0.25", "5h-reset": reset, "7d-reset": reset }), now)).toEqual([reading("fiveHour", 75)]);
  expect(headerReadings("claude", claudeHeaders({ "5h-utilization": "0.25", "7d-status": "rejected", "7d-utilization": "0.9" }), now)).toEqual([reading("weekly", 0, { resetAt: null })]);
  expect(headerReadings("grok", claudeHeaders({ "5h-utilization": "0.25", "5h-reset": reset }), now)).toEqual([]);
});

it("reads a Claude usage answer, including windows nobody has started", () => {
  const resets_at = new Date(now + HOUR).toISOString();
  expect(usageReadings({ five_hour: { utilization: 20, resets_at }, seven_day: { utilization: 35.5, resets_at } }, now)).toEqual([reading("fiveHour", 80), reading("weekly", 64.5)]);
  const idle = { five_hour: { utilization: 0, resets_at: null }, seven_day: { used_percentage: "35.5", resets_at } };
  expect(usageReadings(idle, now)).toEqual([reading("fiveHour", 100, { resetAt: null }), reading("weekly", 64.5)]);
  // The budget evidence stays all or nothing, as it was.
  expect(providerEvidenceFromUsage("claude", idle, now)).toBeUndefined();
  for (const five_hour of [null, {}, { resets_at }, { utilization: 1, resets_at: null }, { utilization: "", resets_at: null }, { utilization: -1, resets_at }, { utilization: 101, resets_at }, { utilization: 0, status: "rejected" }])
    expect(usageReadings({ five_hour, seven_day: { utilization: 35.5, resets_at } }, now)).toEqual([reading("weekly", 64.5)]);
  for (const payload of [null, [], "text", { error: "denied" }]) expect(usageReadings(payload, now)).toEqual([]);
});

it("uses only complete usage answers from the saved quota", () => {
  const codex = codexQuotaFromUsage(accountA, { rate_limit: { allowed: true, limit_reached: false,
    primary_window: { used_percent: 30, limit_window_seconds: 18_000, reset_after_seconds: 3_600 },
    secondary_window: { used_percent: 5, limit_window_seconds: 604_800, reset_after_seconds: 3_600 } } }, empty, now)!;
  expect(savedReadings("codex", codex)).toEqual([reading("fiveHour", 70), reading("weekly", 95)]);
  // A row merged from response headers may hold older values under a new date.
  expect(savedReadings("codex", { ...codex, limitWindows: codex.limitWindows.map(row => ({ ...row, source: "header" })) })).toEqual([]);
  expect(savedReadings("claude", codex)).toEqual([]);

  const zai = { ...empty, zaiUsageEvidence: zaiEvidenceFromUsages({ data: { limits: [
    { type: "TOKENS_LIMIT", unit: 3, percentage: 25, nextResetTime: now + HOUR }, { type: "TOKENS_LIMIT", unit: 6, percentage: 60, nextResetTime: now + HOUR },
  ] } }, now) };
  expect(savedReadings("zai", zai)).toEqual([reading("fiveHour", 75), reading("weekly", 40)]);
  expect(savedReadings("kimi", zai)).toEqual([]);
  const evidence = (provider: PoolProvider, payload: object) => savedReadings(provider, { ...empty, providerBudgetEvidence: providerEvidenceFromUsage(provider, payload, now) });
  const resetTime = new Date(now + HOUR).toISOString();
  const claude = { five_hour: { utilization: 20, resets_at: resetTime }, seven_day: { utilization: 35, resets_at: resetTime } };
  expect(evidence("claude", claude)).toEqual([reading("fiveHour", 80), reading("weekly", 65)]);
  expect(savedReadings("kimi", { ...empty, providerBudgetEvidence: providerEvidenceFromUsage("claude", claude, now) })).toEqual([]);
  expect(evidence("kimi", { usage: { limit: 100, used: 40, resetTime }, limits: [{ window: { duration: 5, timeUnit: "HOUR" }, detail: { limit: 10, used: 1, resetTime } }] }))
    .toEqual([reading("weekly", 60), reading("fiveHour", 90)]);
  // NeuralDeep reports no reset times; its session is not a five-hour window.
  expect(evidence("neuraldeep", { key: { status: "ok" }, decision: { can_request: true }, chat: { cooldown_sec: 0, session: { limit: 10, remaining: 9 }, week: { limit: 100, remaining: 50 } } }))
    .toEqual([reading("weekly", 50, { resetAt: null })]);
  expect(evidence("cursor", { planUsage: { totalPercentUsed: 10 }, billingCycleEnd: String(now + HOUR) })).toEqual([]);
});

it("lets the key through at the minimum and stops it below", () => {
  for (const remaining of [30, 30.000001, 99]) expect(refusal(five(30), [reading("fiveHour", remaining)])).toBeNull();
  for (const remaining of [0, 1, 29.99]) expect(refusal(five(30), [reading("fiveHour", remaining)])).toBe("account_reserve_5h");
  expect(refusal(week(30), [reading("weekly", 29.99)])).toBe("account_reserve_weekly");
  // One minus a fraction is not exact: with 90 % used the saved row says 9.999999999999998 are left.
  expect(refusal(five(10), [reading("fiveHour", 10)], { ...empty, fiveHourUtilization: 0.9, fiveHourResetAt: now + HOUR })).toBeNull();
  expect(refusal({}, [])).toBeNull();
});

it("needs a current reading of every window that has a minimum", () => {
  const both = { ...five(30), ...week(20) };
  expect(refusal(both, [reading("fiveHour", 31), reading("weekly", 21)])).toBeNull();
  expect(refusal(both, [reading("fiveHour", 29), reading("weekly", 19)])).toBe("account_reserve_5h");
  expect(refusal(both, [reading("fiveHour", 31), reading("weekly", 19)])).toBe("account_reserve_weekly");
  expect(refusal(both, [reading("fiveHour", 29)])).toBe("account_quota_unavailable");
  expect(refusal(both, [reading("weekly", 90)])).toBe("account_quota_unavailable");
  const fresh = reading("fiveHour", 90, { resetAt: now + 5 * HOUR });
  expect(refusal(five(30), [fresh], empty, now + 10 * MINUTE)).toBeNull();
  // Stale, dated ahead, or describing a window that has ended since.
  expect(refusal(five(30), [fresh], empty, now + 10 * MINUTE + 1)).toBe("account_quota_unavailable");
  expect(refusal(five(30), [fresh], empty, now - 1)).toBe("account_quota_unavailable");
  expect(refusal(five(30), [{ ...fresh, resetAt: now + MINUTE }], empty, now + MINUTE)).toBe("account_quota_unavailable");
});

it("believes the newest reading, and the lower of two from one answer", () => {
  const older = { observedAt: now - MINUTE };
  expect(refusal(five(30), [reading("fiveHour", 80, older), reading("fiveHour", 20)])).toBe("account_reserve_5h");
  expect(refusal(five(30), [reading("fiveHour", 80), reading("fiveHour", 20, older)])).toBeNull();
  expect(refusal(five(30), [reading("fiveHour", 80), reading("fiveHour", 20)])).toBe("account_reserve_5h");
});

it("also respects a lower value that routing already knows", () => {
  const row = (utilization: number, resetAt: number | null = now + HOUR) => ({ utilization, resetAt, status: null, observedAt: now, source: "header" as const });
  const good = [reading("fiveHour", 90), reading("weekly", 90)];
  // The weekly minimum covers the model family's own weekly window as well.
  const opus = { ...empty, familyWeekly: { ...empty.familyWeekly, opus: row(0.8) } };
  expect(refusal(week(30), good, opus)).toBe("account_reserve_weekly");
  expect(reserveRefusal({ ...NO_CLIENT_LIMITS, ...week(30) }, good, opus, "sonnet", now)).toBeNull();
  expect(refusal(five(30), good, opus)).toBeNull();
  expect(refusal(five(30), good, { ...empty, fiveHourUtilization: 0.8, fiveHourResetAt: now + HOUR })).toBe("account_reserve_5h");
  expect(refusal(week(30), good, { ...empty, limitWindows: [{ slot: "secondary", windowMinutes: 10_080, ...row(0.8) }] })).toBe("account_reserve_weekly");
  // A window that has ended says nothing, and routing data alone never proves that enough is left.
  expect(refusal(five(30), good, { ...empty, fiveHourUtilization: 0.8, fiveHourResetAt: now })).toBeNull();
  expect(refusal(five(30), [], { ...empty, fiveHourUtilization: 0.1, fiveHourResetAt: now + HOUR })).toBe("account_quota_unavailable");
});

it("keeps the latest reading per account and window until the account is removed", () => {
  const quotas = store();
  quotas.observeRemaining(accountA, [reading("fiveHour", 50), reading("weekly", 60)], now);
  quotas.observeRemaining(accountA, [reading("fiveHour", 10, { observedAt: now - 1 })], now);
  quotas.observeRemaining(accountB, [reading("fiveHour", 5)], now);
  expect(quotas.remaining(accountA)).toEqual([reading("fiveHour", 50), reading("weekly", 60)]);
  const later = reading("fiveHour", 40, { observedAt: now + MINUTE });
  quotas.observeRemaining(accountA, [later], now + MINUTE);
  expect(quotas.remaining(accountA)).toEqual([later, reading("weekly", 60)]);
  // After the clock is moved back a reading dated ahead does not hide the new one.
  quotas.observeRemaining(accountA, [reading("fiveHour", 30)], now);
  expect(quotas.remaining(accountA)[0]).toEqual(reading("fiveHour", 30));
  quotas.remove(accountA);
  expect(quotas.remaining(accountA)).toEqual([]);
  expect(quotas.remaining(accountB)).toHaveLength(1);
});
