// The time arithmetic of quota windows and the cap that grows with it. Shared by the
// balancer and the admission of Antigravity accounts; it has no imports of its own.
const MINUTE_MS = 60 * 1_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export interface WorkWeek {
  restDays: readonly number[];
  offsetMinutes: number;
}

export const CALENDAR_WEEK: WorkWeek = { restDays: [], offsetMinutes: 0 };

export interface QuotaWindow {
  utilization: number;
  resetAt: number | null;
  lengthMs: number;
}

export interface ProgressiveCap {
  early: number;
  late: number;
}

export function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function workingMs(from: number, to: number, week: WorkWeek): number {
  if (to <= from) return 0;
  if (week.restDays.length === 0) return to - from;
  const offset = week.offsetMinutes * MINUTE_MS;
  let total = 0;
  let cursor = from;
  while (cursor < to) {
    const local = cursor + offset;
    const end = Math.min(
      Math.floor(local / DAY_MS) * DAY_MS + DAY_MS - offset,
      to,
    );
    if (!week.restDays.includes(new Date(local).getUTCDay()))
      total += end - cursor;
    cursor = end;
  }
  return total;
}

export function remainingWorkMs(
  window: QuotaWindow,
  now: number,
  week: WorkWeek,
): number | null {
  if (window.resetAt === null) return null;
  return workingMs(
    Math.max(now, window.resetAt - window.lengthMs),
    window.resetAt,
    week,
  );
}

export function remainingShare(
  window: QuotaWindow,
  now: number,
  week: WorkWeek,
): number | null {
  if (window.resetAt === null) return null;
  const total = workingMs(
    window.resetAt - window.lengthMs,
    window.resetAt,
    week,
  );
  if (total === 0)
    return clampFraction((window.resetAt - now) / window.lengthMs);
  return clampFraction((remainingWorkMs(window, now, week) ?? 0) / total);
}

/** The share a progressive cap allows at this moment. It only grows until the reset. */
export function allowedUtilization(
  cap: ProgressiveCap,
  weekly: QuotaWindow | null,
  now: number,
  week: WorkWeek = CALENDAR_WEEK,
): number {
  const share = weekly === null ? null : remainingShare(weekly, now, week);
  if (share === null) return cap.early;
  return cap.late - (cap.late - cap.early) * share;
}

/** When a window that has reached its cap falls below it again: as the cap grows, at the latest at the reset. */
export function windowOpensAt(cap: ProgressiveCap, window: QuotaWindow & { resetAt: number }, now: number, week: WorkWeek = CALENDAR_WEEK): number {
  const below = (at: number) => window.utilization < allowedUtilization(cap, window, at, week);
  let closed = now;
  let open = window.resetAt;
  if (!below(open - 1)) return open;
  while (open - closed > 1_000) {
    const middle = Math.round((closed + open) / 2);
    if (below(middle)) open = middle;
    else closed = middle;
  }
  return open;
}
