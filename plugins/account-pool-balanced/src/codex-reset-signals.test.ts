import Database from "better-sqlite3";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexResetSignals } from "./codex-reset-signals.js";
import type { CodexResetObservation, CodexResetStatus } from "./codex-reset-wire.js";
import { codexQuotaFromUsage } from "./codex-adapter.js";
import { QUOTA_MIGRATIONS, QuotaStore } from "./store.js";

const minute = 60_000;
const initial = Date.parse("2030-01-03T03:04:05.000Z");
const account = { id: "11111111-1111-4111-8111-111111111111", codexAccountId: "provider-test-account" };
const source = "codex-resets.com" as const;
const iso = (time: number) => new Date(time).toISOString();
const fixtures: Array<() => void> = [];
afterEach(() => { for (const close of fixtures.splice(0)) close(); });

function fixture(persist = false) {
  const directory = persist ? mkdtempSync(path.join(tmpdir(), "reset-proof-")) : undefined;
  const database = directory ? path.join(directory, "quota.sqlite") : ":memory:";
  let db = new Database(database);
  fixtures.push(() => { db.close(); if (directory) { unlinkSync(database); rmdirSync(directory); } });
  for (const migration of QUOTA_MIGRATIONS) db.exec(migration);
  let quotas = new QuotaStore(db);
  let now = initial;
  const wall = () => now;
  let signals = new CodexResetSignals(db, wall);
  const restart = () => {
    if (persist) { db.close(); db = new Database(database); quotas = new QuotaStore(db); }
    signals = new CodexResetSignals(db, wall);
  };
  const setTime = (offset: number) => { now = initial + offset; };
  let status: CodexResetStatus = { state: "unknown", source };
  function external(id: string | null, kind: "regular" | "banked" = "regular", announcement = now, scheduled = false) {
    const data: CodexResetObservation = {
      checkedAt: iso(now), generatedAt: iso(now),
      latestReset: id === null ? null : { id, resetType: kind, announcedAt: iso(announcement), source: "observed" },
      scheduledReset: scheduled ? { id: "scheduled-test", resetType: kind, announcedAt: iso(initial - minute), scheduledFor: iso(initial + 4 * minute), source: "x_post" } : null,
    };
    status = { source, state: "fresh", data };
    signals.publicStatus(data);
  }
  function quota(usedPercent: number, options: {
    identity?: typeof account; resetAt?: number; slot?: "primary" | "secondary"; minutes?: number;
    allowed?: boolean; reached?: boolean; omitOther?: boolean; partial?: boolean; route?: string;
  } = {}) {
    const identity = options.identity ?? account;
    const primary = options.slot !== "secondary";
    const reported = { used_percent: usedPercent, reset_at: (options.resetAt ?? (initial + 24 * 60 * minute)) / 1000, limit_window_seconds: (options.minutes ?? 10_080) * 60 };
    const payload = { rate_limit: {
      allowed: options.allowed ?? true, limit_reached: options.reached ?? false,
      ...(primary ? { primary_window: reported, ...(!options.omitOther && { secondary_window: null }) }
        : { secondary_window: reported, ...(!options.omitOther && { primary_window: null }) }),
    } };
    const snapshot = codexQuotaFromUsage(identity.id, payload, quotas.get(identity.id), now)!;
    if (options.partial) snapshot.limitWindows[0]!.source = "header";
    signals.usage(identity, options.route ?? "", snapshot);
  }
  function baseline(resetAt?: number) {
    quota(65, { resetAt, allowed: false, reached: true });
    external("history-test", "regular", initial - 24 * 60 * minute, true);
  }
  function confirm(kind: "regular" | "banked" = "regular") {
    setTime(5 * minute);
    external("next-test", kind);
  }
  const canRead = () => signals.read(status);
  function failPublic() { signals.publicStatus(null); status = { source, state: "unknown" }; }
  function failUsage() { signals.usage(account, "", null); }
  return { setTime, external, quota, baseline, confirm, restart, canRead, failPublic, failUsage };
}

describe("public Codex reset signal evidence", () => {
  it("returns only preparation for an announcement, even past its planned time", () => {
    const test = fixture();
    test.baseline();
    test.setTime(5 * minute);
    test.external("history-test", "regular", initial - 24 * 60 * minute, true);
    test.quota(0);
    expect(test.canRead()).toMatchObject({ preparation: { id: "scheduled-test", resetType: "regular" }, proof: null });
  });

  it("returns a stable key only after confirmed regular reset and a comparable early drop on an allowed account", () => {
    const test = fixture(true);
    test.baseline();
    test.confirm();
    expect(test.canRead().proof).toBeNull();
    test.setTime(6 * minute);
    test.quota(0);
    const ready = test.canRead().proof;
    expect(ready).toMatchObject({ key: "codex-resets.com/v1/next-test", accounts: [{ ...account, route: "" }] });
    test.restart();
    test.setTime(7 * minute);
    test.external("next-test", "regular", initial + 5 * minute);
    expect(test.canRead().proof).toBeNull();
    test.quota(1, { slot: "secondary" });
    expect(test.canRead().proof).toBeNull();
    test.setTime(7 * minute + 1_000);
    test.quota(1);
    expect(test.canRead().proof).toMatchObject({ key: ready?.key, provedAt: ready?.provedAt });
  });

  it("takes a confirmed scheduled identifier as new, not its earlier announcement time as a reset", () => {
    const test = fixture();
    test.baseline();
    test.setTime(5 * minute);
    test.external("scheduled-test", "regular", initial - minute);
    test.setTime(6 * minute);
    test.quota(0);
    expect(test.canRead().proof?.key).toBe("codex-resets.com/v1/scheduled-test");
  });

  it.each([
    ["another local account", { identity: { ...account, id: "22222222-2222-4222-8222-222222222222" } }],
    ["changed provider identity", { identity: { ...account, codexAccountId: "another-provider-account" } }],
    ["different egress", { route: "changed-route" }],
    ["different slot", { slot: "secondary" as const }],
    ["different duration", { minutes: 300, resetAt: initial + 120 * minute }],
    ["missing second slot", { omitOther: true }],
    ["header-only snapshot", { partial: true }],
    ["still denied below full utilization", { allowed: false }],
    ["provider limit still reached", { reached: true }],
  ] as const)("does not prove a reset with %s", (_reason, options) => {
    const test = fixture();
    test.baseline();
    test.confirm();
    test.setTime(6 * minute);
    test.quota(0, options);
    expect(test.canRead().proof).toBeNull();
  });

  it.each([
    ["ordinary rollover", 5 * minute], ["at the reset boundary", 6 * minute],
    ["within the reset skew margin", 6 * minute + 1_000],
  ])("rejects %s rather than interpreting it as an early reset", (_reason, resetOffset) => {
    const test = fixture();
    test.baseline(initial + resetOffset);
    test.confirm();
    test.setTime(6 * minute);
    test.quota(0);
    expect(test.canRead().proof).toBeNull();
  });

  it("rejects first historical, replayed and banked events and doesn't infer anything from a fetch failure", () => {
    const test = fixture();
    test.quota(70);
    test.setTime(5 * minute);
    test.external("history-test", "regular", initial - minute);
    test.setTime(6 * minute);
    test.quota(0);
    expect(test.canRead().proof).toBeNull();
    test.failPublic();
    expect(test.canRead()).toEqual({ preparation: null, proof: null });
    test.setTime(7 * minute);
    test.quota(70);
    test.external("not-fresh-transition");
    test.quota(0);
    expect(test.canRead().proof).toBeNull();
    test.setTime(8 * minute);
    test.quota(70);
    test.external("banked-test", "banked");
    test.setTime(9 * minute);
    test.quota(0);
    expect(test.canRead().proof).toBeNull();
    test.external("history-test", "regular", initial - minute);
    expect(test.canRead().proof).toBeNull();
  });

  it("does not qualify a drop before the external event boundary", () => {
    const test = fixture();
    test.baseline();
    test.setTime(3 * minute);
    test.quota(0);
    test.setTime(5 * minute);
    test.external("next-test", "regular", initial + minute);
    expect(test.canRead().proof).toBeNull();
    test.setTime(6 * minute);
    test.quota(0);
    expect(test.canRead().proof).toBeNull();
  });

  it("does not prove an unfinished event across a public failure or process restart", () => {
    const test = fixture();
    test.baseline();
    test.confirm();
    test.failPublic();
    test.setTime(5 * minute + 1_000);
    test.external("next-test");
    test.quota(0);
    expect(test.canRead().proof).toBeNull();
    test.restart();
    test.setTime(6 * minute);
    test.external("next-test");
    test.quota(0);
    expect(test.canRead().proof).toBeNull();
  });

  it("does not qualify small changes, stale usage, or a failed usage check", () => {
    const test = fixture();
    test.baseline();
    test.confirm();
    test.setTime(6 * minute);
    test.quota(62);
    expect(test.canRead().proof).toBeNull();
    test.setTime(7 * minute);
    test.quota(1);
    expect(test.canRead().proof).not.toBeNull();
    test.setTime(12 * minute + 1);
    expect(test.canRead().proof).toBeNull();
    test.quota(0);
    expect(test.canRead().proof).not.toBeNull();
    test.failUsage();
    expect(test.canRead().proof).toBeNull();
    test.setTime(15 * minute);
    test.quota(0);
    expect(test.canRead().proof).toBeNull();
  });
});
