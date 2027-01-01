import { policyThresholds, reserveHours, scheduleAllows, type PoolThresholdConfig } from "./account-policy.js";
import { budgetAccount, currentWeeklyBudget, observedWeek } from "./weekly-budget.js";
import type { Account, AccountPolicy, AccountSummary } from "./contracts.js";
import type { AccountQuota } from "./contracts.js";
import {
  CALENDAR_WEEK,
  allowedUtilization,
  clampFraction,
  remainingShare,
  remainingWorkMs,
  windowOpensAt,
  workingMs,
  type ProgressiveCap,
  type QuotaWindow,
  type WorkWeek,
} from "./progressive-cap.js";

export { CALENDAR_WEEK, type WorkWeek } from "./progressive-cap.js";

const MINUTE_MS = 60 * 1_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WEEK_MS = 7 * DAY_MS;
const MIN_REMAINING_MS = 15 * MINUTE_MS;
const SESSION_SOFT_CEILING = 0.8;
const IN_FLIGHT_WEIGHT = 0.25;
export const DEFAULT_RESERVE_CAP = { early: 0.15, late: 0.98 };

interface PoolMembership extends Pick<Account, "weeklyBudget"> {
  policy?: AccountPolicy;
  role: "primary" | "reserve";
  cap: ProgressiveCap | null;
  drainOnce?: boolean;
}

function quotaWindows(quota: AccountQuota, now: number): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  const include = (
    utilization: number | null,
    resetAt: number | null,
    lengthMs: number,
  ) => {
    if (utilization === null) return;
    if (resetAt !== null && resetAt <= now) return;
    windows.push({ utilization: clampFraction(utilization), resetAt, lengthMs });
  };
  include(quota.fiveHourUtilization, quota.fiveHourResetAt, 5 * 60 * MINUTE_MS);
  include(quota.sevenDayUtilization, quota.sevenDayResetAt, WEEK_MS);
  for (const window of quota.limitWindows) {
    if (window.windowMinutes === null) continue;
    include(
      window.utilization,
      window.resetAt,
      window.windowMinutes * MINUTE_MS,
    );
  }
  return windows;
}

function busiest(windows: QuotaWindow[]): QuotaWindow | null {
  let result: QuotaWindow | null = null;
  for (const window of windows) {
    if (result === null || window.utilization > result.utilization)
      result = window;
  }
  return result;
}

function weeklyWindow(windows: QuotaWindow[]): QuotaWindow | null {
  return busiest(windows.filter((window) => window.lengthMs >= DAY_MS));
}

function weeklyUrgency(
  windows: QuotaWindow[],
  now: number,
  week: WorkWeek,
): number {
  const weekly = weeklyWindow(windows);
  if (weekly === null) return 1;
  const share = remainingShare(weekly, now, week) ?? 1;
  return (
    (1 - weekly.utilization) /
    Math.max(share, MIN_REMAINING_MS / weekly.lengthMs)
  );
}

function sessionFactor(windows: QuotaWindow[]): number {
  const session = busiest(
    windows.filter((window) => window.lengthMs < DAY_MS),
  );
  if (session === null || session.utilization < SESSION_SOFT_CEILING) return 1;
  return (1 - session.utilization) / (1 - SESSION_SOFT_CEILING);
}

export function balanceScore(
  quota: AccountQuota,
  inFlight: number,
  now: number,
  week: WorkWeek = CALENDAR_WEEK,
): number {
  const windows = quotaWindows(quota, now);
  return (
    (weeklyUrgency(windows, now, week) * sessionFactor(windows)) /
    (1 + IN_FLIGHT_WEIGHT * inFlight)
  );
}

export function rankByBalance<
  T extends { account: { id: string }; quota: AccountQuota },
>(
  candidates: readonly T[],
  inFlight: (accountId: string) => number,
  now: number,
  week: WorkWeek = CALENDAR_WEEK,
): T[] {
  return candidates
    .map((candidate, index) => ({
      candidate,
      index,
      score: balanceScore(
        candidate.quota,
        inFlight(candidate.account.id),
        now,
        week,
      ),
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ candidate }) => candidate);
}

function effectiveCap(account: PoolMembership): ProgressiveCap | null {
  if (account.drainOnce) return null;
  return (
    account.cap ?? (account.role === "reserve" ? DEFAULT_RESERVE_CAP : null)
  );
}

export function drainOpensAt(
  quota: AccountQuota,
  now: number,
  drainMs: number,
  week: WorkWeek = CALENDAR_WEEK,
): number | null {
  const weekly = weeklyWindow(quotaWindows(quota, now));
  if (weekly === null || weekly.resetAt === null) return null;
  const start = weekly.resetAt - weekly.lengthMs;
  if (workingMs(start, weekly.resetAt, week) <= drainMs) return start;
  let closed = start;
  let open = weekly.resetAt;
  for (let step = 0; step < 48; step += 1) {
    const middle = Math.round((closed + open) / 2);
    if (workingMs(middle, weekly.resetAt, week) > drainMs) closed = middle;
    else open = middle;
  }
  return open;
}

export function weeklyUtilization(
  quota: AccountQuota,
  now: number,
  account?: PoolMembership,
): number | null {
  const windows = quotaWindows(quota, now);
  return (account ? progressiveWindow(account, windows) : weeklyWindow(windows))?.utilization ?? null;
}

function progressiveWindow(account: PoolMembership, windows: QuotaWindow[]): QuotaWindow | null {
  return weeklyWindow(account.weeklyBudget ? windows.filter(window => window.lengthMs !== WEEK_MS) : windows);
}

export function capLimit(
  account: PoolMembership,
  quota: AccountQuota,
  now: number,
  week: WorkWeek = CALENDAR_WEEK,
): number | null {
  const cap = effectiveCap(account);
  const window = progressiveWindow(account, quotaWindows(quota, now));
  if (cap === null || (account.weeklyBudget && window === null)) return null;
  return allowedUtilization(cap, window, now, week);
}

/** When a progressive cap that is reached at `now` lets the account in again. Null: it is not reached, or the reset is unknown. */
export function capOpensAt(account: PoolMembership, quota: AccountQuota, now: number, week: WorkWeek = CALENDAR_WEEK): number | null {
  const cap = effectiveCap(account), window = progressiveWindow(account, quotaWindows(quota, now));
  if (cap === null || window === null || window.resetAt === null || window.utilization < allowedUtilization(cap, window, now, week)) return null;
  return windowOpensAt(cap, { ...window, resetAt: window.resetAt }, now, week);
}

/** Where an account stands against its weekly limits, for the account list. The same for every provider. */
export function capStanding(
  account: Pick<Account, "provider" | "policy" | "drainOnce" | "weeklyBudget" | "role" | "cap">,
  quota: AccountQuota,
  config: PoolThresholdConfig,
  drainMs: number,
  now: number,
  week: WorkWeek = CALENDAR_WEEK,
  shown: Parameters<typeof observedWeek>[0] = quota,
): Pick<AccountSummary, "capLimit" | "capReached" | "drainOpensAt"> & { weeklySpending: NonNullable<AccountSummary["weeklySpending"]> } {
  const member = budgetAccount(account, config);
  const budget = currentWeeklyBudget(member, quota, now);
  const limits = policyThresholds(account, config, quota, now);
  const limit = capLimit(member, quota, now, week);
  const weekly = observedWeek(shown, now);
  return {
    capLimit: limit,
    capReached: limit !== null && (weeklyUtilization(quota, now, member) ?? 0) >= limit,
    drainOpensAt: drainOpensAt(quota, now, drainMs, week),
    weeklySpending: {
      ...(budget && !account.weeklyBudget ? { inherited: true as const } : {}),
      mode: account.drainOnce ? "drain" : budget?.mode ?? (account.policy?.enabled && account.policy.weeklyKeep != null && (limit === null || limits.weekly <= limit) ? "fixed" : "pool"),
      ceiling: budget?.ceiling ?? Math.min(limits.weekly, limit ?? 1),
      utilization: weekly?.utilization ?? null,
      resetAt: weekly?.resetAt ?? null,
      nextChangeAt: budget?.nextChangeAt ?? null,
    },
  };
}

export function gateMembership<
  T extends { account: PoolMembership; quota: AccountQuota },
>(
  entries: readonly T[],
  now: number,
  drainMs: number,
  week: WorkWeek = CALENDAR_WEEK,
): T[] {
  const assessed = entries.filter(entry => (entry.account.drainOnce || scheduleAllows(entry.account.policy, now))).map((entry) => {
    const windows = quotaWindows(entry.quota, now);
    const weekly = weeklyWindow(windows);
    const left = weekly === null ? null : remainingWorkMs(weekly, now, week);
    return { entry, weekly, windows, draining: left !== null && left <= reserveHours(entry.account, drainMs / 3600000) * 3600000 };
  });
  const withinCap = assessed.filter(({ entry, weekly, windows }) => {
    const cap = effectiveCap(entry.account);
    const window = entry.account.weeklyBudget ? progressiveWindow(entry.account, windows) : weekly;
    return cap === null || (entry.account.weeklyBudget && window === null) ||
      (window?.utilization ?? 0) < allowedUtilization(cap, window, now, week);
  });
  const preferred = withinCap.filter(
    ({ entry, draining }) => entry.account.role === "primary" || draining,
  );
  return withinCap.filter((item) => item.entry.account.drainOnce || preferred.length === 0 || preferred.includes(item)).map(
    ({ entry }) => entry,
  );
}
