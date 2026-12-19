import type Database from "better-sqlite3";
import type { AccountQuota, LimitWindow } from "./contracts.js";
import { CODEX_BUDGET_MAX_AGE_MS } from "./codex-budget.js";
import { CODEX_RESET_FRESH_MS, codexResetSource, type CodexResetObservation, type CodexResetStatus } from "./codex-reset-wire.js";

export const codexResetSignalsMigration = `
  CREATE TABLE pool_codex_reset_events (
    event_id TEXT PRIMARY KEY, detected_at INTEGER NOT NULL, boundary_at INTEGER,
    closed INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE pool_codex_reset_proof (
    event_id TEXT NOT NULL REFERENCES pool_codex_reset_events(event_id),
    account_id TEXT NOT NULL, provider_id TEXT NOT NULL, route TEXT NOT NULL, layout TEXT NOT NULL, proved_at INTEGER NOT NULL,
    PRIMARY KEY (event_id, account_id)
  );
`;

const RESET_MARGIN_MS = 60_000;
const MIN_DROP = 0.1;
const MAX_POST_SPEND = 0.1;
const MAX_SAMPLES = 12;

type Identity = { id: string; codexAccountId?: string };
type Snapshot = {
  providerId: string; route: string; at: number; allowed: boolean;
  windows: Array<Pick<LimitWindow, "slot"> & { minutes: number; used: number; resetAt: number }>;
};
type Event = { event_id: string; detected_at: number; boundary_at: number | null; closed: number };
type Witness = { account_id: string; provider_id: string; route: string; layout: string; proved_at: number };

function layout(snapshot: Snapshot): string {
  return JSON.stringify(snapshot.windows.map(window => [window.slot, window.minutes]));
}

function fromUsage(account: Identity, route: string, quota: AccountQuota | null): Snapshot | null {
  const usage = quota?.codexUsageEvidence;
  if (!account.codexAccountId || !quota || quota.accountId !== account.id || quota.error !== null || !usage || usage.source !== "usage" ||
      quota.observedAt !== usage.observedAt || usage.allowed === null || usage.limitReached === null) return null;
  const windows: Snapshot["windows"] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const matches = quota.limitWindows.filter(window => window.slot === slot);
    if (usage[slot] === "absent" && matches.length === 0) continue;
    const [window] = matches;
    if (usage[slot] !== "present" || matches.length !== 1 || !window || window.source !== "usage" || window.observedAt !== usage.observedAt ||
        (window.windowMinutes !== 300 && window.windowMinutes !== 10_080) || window.utilization === null ||
        !Number.isFinite(window.utilization) || window.utilization < 0 || window.utilization > 1 ||
        window.resetAt === null || !Number.isSafeInteger(window.resetAt) || window.resetAt <= usage.observedAt ||
        window.resetAt > usage.observedAt + window.windowMinutes * 60_000 + RESET_MARGIN_MS ||
        windows.some(item => item.minutes === window.windowMinutes)) return null;
    windows.push({ slot, minutes: window.windowMinutes, used: window.utilization, resetAt: window.resetAt });
  }
  if (windows.length === 0 || windows.length !== quota.limitWindows.length) return null;
  return { providerId: account.codexAccountId, route, at: usage.observedAt, allowed: usage.allowed && !usage.limitReached, windows };
}

function earlyReset(before: Snapshot, after: Snapshot): boolean {
  if (!after.allowed || before.providerId !== after.providerId || before.route !== after.route ||
      before.windows.length !== after.windows.length || !before.windows.every((window, index) =>
        window.slot === after.windows[index]?.slot && window.minutes === after.windows[index]?.minutes)) return false;
  return before.windows.some((window, index) => {
    const current = after.windows[index]!;
    return after.at + RESET_MARGIN_MS < window.resetAt && current.resetAt >= window.resetAt &&
      current.used <= MAX_POST_SPEND && window.used - current.used >= MIN_DROP;
  });
}

function transitionBoundary(previous: CodexResetObservation | null, current: CodexResetObservation): number | null {
  const reset = current.latestReset;
  if (!previous || !reset || reset.resetType !== "regular" || reset.id === previous.latestReset?.id) return null;
  const previousAt = Date.parse(previous.generatedAt);
  const checkedAt = Date.parse(current.checkedAt);
  if (checkedAt - previousAt >= CODEX_RESET_FRESH_MS) return null;
  const pending = previous.scheduledReset;
  if (pending?.id === reset.id && pending.resetType === "regular") return checkedAt;
  return Date.parse(reset.announcedAt) > previousAt ? checkedAt : null;
}

export class CodexResetSignals {
  private readonly history = new Map<string, Snapshot[]>();
  private previous: CodexResetObservation | null = null;
  private active: Event | null = null;
  private proving: string | null = null;

  constructor(private readonly db: Database.Database, private readonly now = Date.now) {}

  publicStatus(data: CodexResetObservation | null): void {
    try {
      this.active = null;
      if (data === null) { this.reset(); return; }
      const recent = this.db.prepare<[], Event>("SELECT * FROM pool_codex_reset_events ORDER BY rowid DESC LIMIT 1").get();
      const latest = data.latestReset;
      if (recent && recent.closed === 0 && (!latest || (latest.id === recent.event_id && latest.resetType !== "regular"))) {
        this.db.prepare("UPDATE pool_codex_reset_events SET closed = 1 WHERE event_id = ?").run(recent.event_id);
      }
      if (latest && recent && latest.id === recent.event_id && recent.closed === 0 && latest.resetType === "regular") this.active = recent;
      if (latest && latest.id !== recent?.event_id) {
        const boundary = transitionBoundary(this.previous, data);
        const detected = Date.parse(data.checkedAt);
        const inserted = this.db.prepare("INSERT OR IGNORE INTO pool_codex_reset_events (event_id, detected_at, boundary_at) VALUES (?, ?, ?)")
          .run(latest.id, detected, boundary);
        if (inserted.changes === 1 && boundary !== null) {
          this.active = { event_id: latest.id, detected_at: detected, boundary_at: boundary, closed: 0 };
          this.proving = latest.id;
        } else if (recent && recent.closed === 0) {
          this.db.prepare("UPDATE pool_codex_reset_events SET closed = 1 WHERE event_id = ?").run(recent.event_id);
        }
      }
      if (this.proving !== this.active?.event_id) this.proving = null;
      this.previous = data;
      this.prune();
      for (const [id, samples] of this.history) this.prove(id, samples);
    } catch { this.reset(); }
  }

  usage(account: Identity, route: string, quota: AccountQuota | null): void {
    try {
      this.prune();
      const sample = fromUsage(account, route, quota);
      if (!sample || sample.at > this.now()) { this.history.delete(account.id); return; }
      const history = this.history.get(account.id) ?? [];
      const last = history.at(-1);
      const previous = last && last.providerId === sample.providerId && last.route === sample.route ? history : [];
      if (last && last.at >= sample.at) return;
      const samples = [...previous.slice(1 - MAX_SAMPLES), sample];
      this.history.set(account.id, samples);
      this.prove(account.id, samples);
    } catch { this.reset(); }
  }

  read(status: CodexResetStatus) {
    const empty = { preparation: null, proof: null };
    if (status.state !== "fresh") return empty;
    const now = this.now();
    const publicExpiry = Math.min(Date.parse(status.data.generatedAt), Date.parse(status.data.checkedAt)) + CODEX_RESET_FRESH_MS;
    if (now >= publicExpiry) return empty;
    const preparation = status.data.scheduledReset;
    const event = this.active;
    if (!event || event.boundary_at === null || status.data.latestReset?.id !== event.event_id || status.data.latestReset.resetType !== "regular") {
      return { preparation, proof: null };
    }
    const validUntil = Math.min(publicExpiry, event.detected_at + CODEX_RESET_FRESH_MS);
    if (now >= validUntil) return { preparation, proof: null };
    try {
      const rows = this.db.prepare<[string], Witness>("SELECT * FROM pool_codex_reset_proof WHERE event_id = ? ORDER BY proved_at, account_id").all(event.event_id);
      const accounts = rows.flatMap(row => {
        const current = this.history.get(row.account_id)?.at(-1);
        if (!current?.allowed || current.providerId !== row.provider_id || current.route !== row.route || layout(current) !== row.layout ||
            current.at < row.proved_at || now < current.at || now - current.at >= CODEX_BUDGET_MAX_AGE_MS ||
            current.windows.some(window => now >= window.resetAt)) return [];
        return [{ id: row.account_id, codexAccountId: row.provider_id, route: row.route,
          provedAt: row.proved_at, validUntil: Math.min(validUntil, current.at + CODEX_BUDGET_MAX_AGE_MS, ...current.windows.map(window => window.resetAt)) }];
      });
      return { preparation, proof: accounts.length ? {
        eventId: event.event_id, key: `${codexResetSource}/v1/${event.event_id}`, provedAt: accounts[0]!.provedAt, accounts,
      } : null };
    } catch { return empty; }
  }

  private prune(): void {
    const cutoff = this.now() - 2 * CODEX_RESET_FRESH_MS;
    for (const [id, samples] of this.history) {
      const fresh = samples.filter(sample => sample.at >= cutoff);
      if (fresh.length) this.history.set(id, fresh);
      else this.history.delete(id);
    }
  }

  private reset(): void {
    this.previous = null;
    this.active = null;
    this.proving = null;
    this.history.clear();
  }

  private prove(id: string, samples: Snapshot[]): void {
    const event = this.active;
    const after = samples.at(-1);
    if (!event || this.proving !== event.event_id || event.boundary_at === null || !after || this.now() >= event.detected_at + CODEX_RESET_FRESH_MS) return;
    const boundary = event.boundary_at;
    if (after.at < boundary || this.now() - after.at >= CODEX_BUDGET_MAX_AGE_MS) return;
    const before = samples.slice().reverse().find(sample => sample.at < boundary);
    if (!before || after.at - before.at > CODEX_RESET_FRESH_MS || !earlyReset(before, after)) return;
    this.db.prepare("INSERT OR IGNORE INTO pool_codex_reset_proof (event_id, account_id, provider_id, route, layout, proved_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(event.event_id, id, after.providerId, after.route, layout(after), after.at);
  }
}
