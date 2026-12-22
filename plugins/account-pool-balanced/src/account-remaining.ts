import type { ClientLimitReason, ClientLimits } from "./client-limits.js";
import { PROVIDER_BUDGET_MAX_AGE_MS, type AccountQuota, type ModelFamily, type PoolProvider } from "./contracts.js";
import { claudeUsageWindows } from "./provider-budget.js";
import { epochMilliseconds, parseReset } from "./quota.js";

/**
 * What a provider said about one window of an account's quota. A reading is taken whole. The quota
 * row that routing uses fills missing parts from older answers, so it cannot prove what is left.
 */
export interface RemainingReading {
  window: "fiveHour" | "weekly";
  remainingPercent: number;
  /** Null for a window nobody has started, a spent one without a reset, or a provider that reports none. */
  resetAt: number | null;
  observedAt: number;
}

const byMinutes: Partial<Record<number, RemainingReading["window"]>> = { 300: "fiveHour", 10_080: "weekly" };
const byId: Partial<Record<string, RemainingReading["window"]>> = { fiveHour: "fiveHour", "rolling:300": "fiveHour", weekly: "weekly" };
const decimal = (value: string | null) => value !== null && /^\d+(?:\.\d+)?$/u.test(value) ? Number(value) : null;

/** Quota headers of an inference response, from the pool's own requests as much as from the client's. */
export function headerReadings(provider: PoolProvider, headers: Headers, now: number): RemainingReading[] {
  const readings: RemainingReading[] = [];
  const add = (window: RemainingReading["window"] | undefined, used: number | null, reset: number | null) => {
    const resetAt = reset !== null && reset > now ? reset : null;
    if (window === undefined || used === null || (used < 100 && resetAt === null)) return;
    readings.push({ window, remainingPercent: Math.max(0, 100 - used), resetAt, observedAt: now });
  };
  if (provider === "claude") for (const [window, name] of [["fiveHour", "5h"], ["weekly", "7d"]] as const) {
    const field = (key: string) => headers.get(`anthropic-ratelimit-unified-${name}-${key}`);
    const used = decimal(field("utilization"));
    add(window, field("status")?.toLowerCase() === "rejected" ? 100 : used === null ? null : used * 100, parseReset(field("reset")));
  }
  if (provider === "codex") for (const slot of ["primary", "secondary"]) {
    const field = (key: string) => headers.get(`x-codex-${slot}-${key}`);
    const at = decimal(field("reset-at")), after = decimal(field("reset-after-seconds"));
    add(byMinutes[decimal(field("window-minutes")) ?? 0], field("over-limit")?.toLowerCase() === "true" ? 100 : decimal(field("used-percent")),
      at ? epochMilliseconds(at) : after === null ? null : now + after * 1_000);
  }
  return readings;
}

/** A Claude usage answer, window by window: the saved evidence exists only when all of them have a reset. */
export function usageReadings(payload: unknown, now: number): RemainingReading[] {
  return claudeUsageWindows(payload, now).map(({ id, remainingPercent, resetAt }) => ({ window: byId[id]!, remainingPercent, resetAt, observedAt: now }));
}

/** Complete usage answers the pool saved. They cover the time between a restart and the next check. */
export function savedReadings(provider: PoolProvider, quota: AccountQuota): RemainingReading[] {
  const proof = quota.providerBudgetEvidence, zai = quota.zaiUsageEvidence;
  return [
    ...(proof?.provider === provider ? proof.windows : []).flatMap(({ id, remainingPercent, resetAt }) =>
      byId[id] ? [{ window: byId[id], remainingPercent, resetAt, observedAt: proof!.observedAt }] : []),
    ...(provider === "zai" && zai ? (["fiveHour", "weekly"] as const).map(window =>
      ({ window, remainingPercent: 100 - zai[window].usedPercent, resetAt: zai[window].resetAt, observedAt: zai.observedAt })) : []),
    ...(provider === "codex" ? quota.limitWindows : []).flatMap(({ windowMinutes, utilization, resetAt, observedAt, source }) => {
      const window = byMinutes[windowMinutes ?? 0];
      return window && source === "usage" && utilization !== null && resetAt !== null
        ? [{ window, remainingPercent: (1 - utilization) * 100, resetAt, observedAt }] : [];
    }),
  ];
}

/** The least that routing knows to be left. Merged values may only lower the answer, never prove it. */
function routedRemaining(quota: AccountQuota, window: RemainingReading["window"], family: ModelFamily, now: number): number {
  const rows = [
    ...(window === "fiveHour" ? [{ utilization: quota.fiveHourUtilization, resetAt: quota.fiveHourResetAt }]
      : [{ utilization: quota.sevenDayUtilization, resetAt: quota.sevenDayResetAt }, quota.familyWeekly[family]]),
    ...quota.limitWindows.filter(row => byMinutes[row.windowMinutes ?? 0] === window),
  ];
  return Math.min(100, ...rows.flatMap(row =>
    row === null || row.utilization === null || (row.resetAt !== null && row.resetAt <= now) ? [] : [(1 - row.utilization) * 100]));
}

/** Why an account must not serve a client that has to leave part of its quota, or null when it may. */
export function reserveRefusal(limits: ClientLimits, readings: readonly RemainingReading[], quota: AccountQuota, family: ModelFamily, now: number): ClientLimitReason | null {
  let below: ClientLimitReason | null = null;
  for (const [window, minimum, reason] of [
    ["fiveHour", limits.minAccountRemaining5hPercent, "account_reserve_5h"],
    ["weekly", limits.minAccountRemainingWeeklyPercent, "account_reserve_weekly"],
  ] as const) {
    if (minimum === null) continue;
    const [current] = readings.filter(reading => reading.window === window && reading.observedAt <= now &&
        now - reading.observedAt <= PROVIDER_BUDGET_MAX_AGE_MS && (reading.resetAt === null || reading.resetAt > now))
      .sort((left, right) => right.observedAt - left.observedAt || left.remainingPercent - right.remainingPercent);
    if (current === undefined) return "account_quota_unavailable";
    const remaining = Math.min(current.remainingPercent, routedRemaining(quota, window, family, now));
    // Shares computed from fractions carry a rounding error that must not turn an exact match into less.
    if (Math.round(remaining * 1e6) / 1e6 < minimum) below ??= reason;
  }
  return below;
}
