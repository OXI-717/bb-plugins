import type { AccountSummary } from "./src/contracts.js";
import { copy, type Copy } from "./copy";
import { readUiLanguage } from "./ui-language";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
type ResetAccount = Pick<AccountSummary, "provider" | "enabled" | "resetCredits">;
export type ResetBadge = { tone: "neutral" | "soon" | "urgent"; label: string };
type ResetStatus = ResetBadge & { enabled: boolean; count: number; expiring: number };
const activeCopy = (t?: Copy) => t ?? copy[readUiLanguage()];

export function resetCreditStatus(account: ResetAccount, now: number, t?: Copy): ResetStatus | null {
  const { provider, enabled, resetCredits } = account;
  if ((provider !== "claude" && provider !== "codex") || !resetCredits?.availableCount) return null;
  const text = activeCopy(t).resetCredits;

  // A cached grant can expire between observations. Count only live units,
  // never more than the reported total, and keep undated units out of urgency.
  const { availableCount, credits } = resetCredits;
  let count = credits === null ? availableCount : 0;
  let expiring = 0;
  let nearest = Infinity;
  for (const { remaining: grantUnits, expiresAt } of credits ?? []) {
    const remaining = provider === "codex" ? 1 : grantUnits ?? 0;
    if (remaining <= 0 || (expiresAt !== null && expiresAt <= now)) continue;
    count += remaining;
    if (expiresAt === null) continue;
    const left = expiresAt - now;
    nearest = Math.min(nearest, left);
    if (left <= 14 * DAY) expiring += remaining;
  }
  count = Math.min(count, availableCount);
  if (!count) return null;
  if (!enabled || !expiring) {
    return { enabled, count, expiring: 0, tone: "neutral", label: text.available(count) };
  }
  const time = nearest >= DAY ? text.days(Math.ceil(nearest / DAY))
    : nearest < HOUR ? text.underHour : text.hours(Math.ceil(nearest / HOUR));
  const urgent = nearest <= 7 * DAY;
  return {
    enabled, count, expiring: Math.min(count, expiring),
    tone: urgent ? "urgent" : "soon",
    label: urgent ? text.urgent(time) : text.soon(time),
  };
}

export function resetCreditSummary(rows: Iterable<ResetStatus | null>, t?: Copy): ResetBadge | null {
  const text = activeCopy(t).resetCredits;
  let total = 0;
  let expiring = 0;
  let urgent = false;
  for (const row of rows) {
    if (!row?.enabled) continue;
    total += row.count;
    expiring += row.expiring;
    urgent ||= row.tone === "urgent";
  }
  if (!total) return null;
  if (!expiring) return { tone: "neutral", label: text.summaryAvailable(total) };
  return { tone: urgent ? "urgent" : "soon", label: text.summarySoon(urgent ? "🔥" : "⏳", expiring) };
}
