import type Database from "better-sqlite3";
import type { ClientLimitReason, ClientLimits } from "./client-limits.js";

/** One row per client and second keeps the table small however high the limits are. */
export const clientUsageMigration = `CREATE TABLE client_request_usage (
    host_id TEXT NOT NULL,
    second INTEGER NOT NULL,
    requests INTEGER NOT NULL,
    PRIMARY KEY (host_id, second)
  ) WITHOUT ROWID;
  CREATE INDEX client_request_usage_second ON client_request_usage (second)`;

const FIVE_HOURS = 5 * 3_600;
const DAY = 24 * 3_600;

export interface ClientLimitRefusal { reason: ClientLimitReason; retryAfterSeconds?: number }
export interface ClientLease {
  /** Keep the slot for an attempt or a response body. The returned release may be called twice. */
  hold(): () => void;
  /** The request goes to a provider now. From here it counts, whatever the answer is. */
  sent(): void;
  release(): void;
}

/** Requests of issued clients: those running now, in memory, and those of the last day, in the database. */
export class ClientUsage {
  private readonly active = new Map<string, number>();
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

  /** Take a slot and a place in the request windows in one step, or name the limit that is reached. */
  admit(hostId: string, limits: ClientLimits): ClientLease | ClientLimitRefusal {
    if (limits.maxConcurrentRequests !== null && this.activeRequests(hostId) >= limits.maxConcurrentRequests)
      return { reason: "concurrency" };
    // The place taken on arrival. It is given back if the request is never sent.
    let second: number | null = null;
    try {
      const counted = this.db.transaction(() => this.count(hostId, limits)).immediate();
      if (typeof counted !== "number") return counted;
      second = counted;
    } catch {
      // Without a window limit the count is only a report. With one, an unknown count refuses.
      if (limits.maxRequestsPer5h !== null || limits.maxRequestsPer24h !== null) return { reason: "policy_unreadable" };
    }
    let holders = 0;
    const hold = () => {
      if (holders++ === 0) this.active.set(hostId, this.activeRequests(hostId) + 1);
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        if (--holders > 0) return;
        const left = this.activeRequests(hostId) - 1;
        if (left > 0) this.active.set(hostId, left);
        else this.active.delete(hostId);
        if (second !== null) this.settle(hostId, second, false);
        second = null;
      };
    };
    const sent = () => {
      if (second !== null) this.settle(hostId, second, true);
      second = null;
    };
    return { hold, sent, release: hold() };
  }

  snapshot(hostId: string) {
    const second = Math.floor(this.now() / 1_000);
    return {
      activeRequests: this.activeRequests(hostId),
      requestsLast5h: this.total(hostId, second - FIVE_HOURS),
      requestsLast24h: this.total(hostId, second - DAY),
    };
  }

  forget(hostId: string): void {
    this.db.prepare("DELETE FROM client_request_usage WHERE host_id = ?").run(hostId);
  }

  private activeRequests(hostId: string): number { return this.active.get(hostId) ?? 0; }

  private total(hostId: string, from: number): number {
    return (this.db.prepare("SELECT COALESCE(SUM(requests), 0) AS total FROM client_request_usage WHERE host_id = ? AND second >= ?")
      .get(hostId, from) as { total: number }).total;
  }

  private add(hostId: string, second: number, requests: number): void {
    this.db.prepare(`INSERT INTO client_request_usage (host_id, second, requests) VALUES (?, ?, ?)
      ON CONFLICT(host_id, second) DO UPDATE SET requests = requests + excluded.requests`).run(hostId, second, requests);
  }

  /** Counts this request and returns its second, or returns the full window that opens last. */
  private count(hostId: string, limits: ClientLimits): number | ClientLimitRefusal {
    const second = Math.floor(this.now() / 1_000);
    // If the clock was moved back, requests dated ahead count from now on and not until that date.
    const ahead = this.total(hostId, second + 1);
    if (ahead > 0) {
      this.db.prepare("DELETE FROM client_request_usage WHERE host_id = ? AND second > ?").run(hostId, second);
      this.add(hostId, second, ahead);
    }
    this.db.prepare("DELETE FROM client_request_usage WHERE second < ?").run(second - DAY);
    let full: ClientLimitRefusal & { retryAfterSeconds: number } | null = null;
    for (const [reason, length, limit] of [
      ["window_5h", FIVE_HOURS, limits.maxRequestsPer5h], ["window_24h", DAY, limits.maxRequestsPer24h],
    ] as const) {
      if (limit === null) continue;
      // A whole second stays counted until all of it is outside the window.
      const from = second - length;
      const used = this.total(hostId, from);
      if (used < limit) continue;
      const last = this.db.prepare(`SELECT second FROM (
          SELECT second, SUM(requests) OVER (ORDER BY second) AS leaving FROM client_request_usage WHERE host_id = ? AND second >= ?
        ) WHERE leaving >= ? ORDER BY second LIMIT 1`).get(hostId, from, used - limit + 1) as { second: number };
      const retryAfterSeconds = last.second - from + 1;
      if (full === null || retryAfterSeconds > full.retryAfterSeconds) full = { reason, retryAfterSeconds };
    }
    if (full !== null) return full;
    this.add(hostId, second, 1);
    return second;
  }

  /** Gives the place taken on arrival back, or moves it to now: a request may have waited before it was sent. */
  private settle(hostId: string, reserved: number, sent: boolean): void {
    const second = Math.floor(this.now() / 1_000);
    if (sent && second === reserved) return;
    try {
      this.db.transaction(() => {
        const { changes } = this.db.prepare("UPDATE client_request_usage SET requests = requests - 1 WHERE host_id = ? AND second = ?").run(hostId, reserved);
        this.db.prepare("DELETE FROM client_request_usage WHERE host_id = ? AND second = ? AND requests <= 0").run(hostId, reserved);
        // The place is gone if the key was revoked meanwhile or the clock was moved back.
        if (sent && changes > 0) this.add(hostId, second, 1);
      }).immediate();
    } catch { /* The request stays counted from its arrival. */ }
  }
}
