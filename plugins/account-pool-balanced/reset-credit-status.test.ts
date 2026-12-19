import { describe, expect, it } from "vitest";
import { resetCreditStatus, resetCreditSummary } from "./reset-credit-status";
import type { ResetCredits } from "./src/contracts.js";

const now = Date.UTC(2030, 0, 1);
const hour = 3_600_000;
const day = 24 * hour;
const grant = (remaining: number, expiresAt: number | null) => ({ remaining, expiresAt, title: null });
const account = (credits: ResetCredits["credits"], availableCount = 2, enabled = true) => ({
  provider: "claude" as const, enabled, resetCredits: { availableCount, credits, observedAt: now },
});
const status = (ms: number) => resetCreditStatus(account([grant(2, now + ms)]), now);

describe("saved Claude resets", () => {
  it.each([
    [14 * day + 1, "neutral", "↻ Сброс ×2"],
    [14 * day, "soon", "⏳ Сброс · 14 д"],
    [7 * day + 1, "soon", "⏳ Сброс · 8 д"],
    [7 * day, "urgent", "🔥 Сброс сгорит · 7 д"],
    [day, "urgent", "🔥 Сброс сгорит · 1 д"],
    [day - 1, "urgent", "🔥 Сброс сгорит · 24 ч"],
    [hour, "urgent", "🔥 Сброс сгорит · 1 ч"],
    [1, "urgent", "🔥 Сброс сгорит · < 1 ч"],
  ] as const)("classifies %i ms remaining", (ms, tone, label) => {
    expect(status(ms)).toMatchObject({ tone, label });
  });

  it("hides expired, exhausted and missing credits", () => {
    expect(status(0)).toBeNull();
    expect(status(-1)).toBeNull();
    expect(resetCreditStatus(account([grant(0, now + hour)]), now)).toBeNull();
    expect(resetCreditStatus(account([grant(1, now + hour)], 0), now)).toBeNull();
    expect(resetCreditStatus({ ...account(null), resetCredits: null }, now)).toBeNull();
    expect(resetCreditStatus({ ...account([grant(1, now + hour)]), provider: "grok" }, now)).toBeNull();
  });

  it("retains neutral counts without a deadline or grant list", () => {
    for (const credits of [null, [grant(2, null)]]) {
      expect(resetCreditStatus(account(credits), now)).toMatchObject({ tone: "neutral", label: "↻ Сброс ×2" });
    }
  });

  it("bounds totals by availability and keeps a grant that requires hitting a limit", () => {
    const row = account([{ ...grant(3, now + 5 * hour), usableNow: false, requiresLimit: true }], 1);
    expect(resetCreditStatus(row, now)).toMatchObject({ tone: "urgent", count: 1, expiring: 1 });
    expect(resetCreditStatus(account([{ title: null, expiresAt: now + hour }]), now)).toBeNull();
  });

  it("counts only live resets and advances to the next valid grant", () => {
    const row = account([grant(2, null), grant(3, now + 10 * day), grant(0, now + 1),
      grant(4, now - 1), grant(1, now + 2 * hour)], 10);
    expect(resetCreditStatus(row, now)).toMatchObject({ count: 6, expiring: 4, label: "🔥 Сброс сгорит · 2 ч" });
    const reversed = account([...row.resetCredits.credits!].reverse(), 10);
    expect(resetCreditStatus(reversed, now)).toEqual(resetCreditStatus(row, now));
    expect(resetCreditStatus(row, now + 2 * hour)).toMatchObject({ count: 5, label: "⏳ Сброс · 10 д" });
    expect(resetCreditStatus(row, now + 10 * day)).toMatchObject({ label: "↻ Сброс ×2" });
  });

  it("excludes disabled accounts and counts resets rather than rows in the header", () => {
    const off = resetCreditStatus(account([grant(2, now + hour)], 2, false), now);
    expect(off).toMatchObject({ tone: "neutral", label: "↻ Сброс ×2" });
    expect(resetCreditSummary([off, null])).toBeNull();
    expect(resetCreditSummary([status(20 * day), off])).toEqual({ tone: "neutral", label: "↻ Сбросы: 2" });
    expect(resetCreditSummary([status(10 * day), status(20 * day)])).toEqual({ tone: "soon", label: "⏳ Сброс скоро: 2" });
    expect(resetCreditSummary([status(hour), status(9 * day), off])).toEqual({ tone: "urgent", label: "🔥 Сброс скоро: 4" });
  });
});

describe("saved Codex resets", () => {
  const credit = (expiresAt: number | null) => ({ title: null, expiresAt });
  const codex = (credits: ResetCredits["credits"], count: number, enabled = true) =>
    ({ ...account(credits, count, enabled), provider: "codex" as const });

  it("counts each available detail once, regardless of remaining, and caps the total", () => {
    const credits = [credit(null), credit(now + 20 * day), { ...credit(null), remaining: 40 }];
    expect(resetCreditStatus(codex(credits, 10), now)).toMatchObject({ count: 3, label: "↻ Сброс ×3" });
    expect(resetCreditStatus(codex(credits, 2), now)).toMatchObject({ count: 2, label: "↻ Сброс ×2" });
    expect(resetCreditStatus(codex(credits, 0), now)).toBeNull();
  });

  it("ignores expired details and uses only a known future expiry for urgency", () => {
    const credits = [credit(now - 1), credit(now), credit(now + hour), credit(now + 10 * day), credit(null)];
    expect(resetCreditStatus(codex(credits, 1), now)).toMatchObject({ count: 1, expiring: 1, label: "🔥 Сброс сгорит · 1 ч" });
    expect(resetCreditStatus(codex(credits, 10), now)).toMatchObject({ count: 3, expiring: 2 });
    expect(resetCreditStatus(codex(credits, 10, false), now)).toMatchObject({ count: 3, expiring: 0, tone: "neutral" });
    expect(resetCreditStatus(codex(credits.slice(0, 2), 10), now)).toBeNull();
  });

  it("keeps an aggregate count when the API did not return details, not when it returned an empty list", () => {
    expect(resetCreditStatus(codex(null, 2), now)).toMatchObject({ count: 2, expiring: 0, label: "↻ Сброс ×2" });
    expect(resetCreditStatus(codex([], 2), now)).toBeNull();
  });
});
