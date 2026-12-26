import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { codexLabelsSchema, requestKindSchema } from "./codex-usage.js";
import type { AccountSummary } from "./contracts.js";
import { clientHash, isExternalClient } from "./client-scope.js";
import type { Observation } from "./request-journal.js";

const HOUR_MS = 3_600_000;
const TTL_MS = 14 * 24 * HOUR_MS;
const DAY_HOURS = 24;
export const USAGE_MAX_ROWS = 16_384;
const MAX_BYTES = 16 * 1024 * 1024;
/** One caller chooses the model, mode and version, so its different combinations in one hour are limited. */
export const MAX_VARIANTS = 16;
const SCHEMA = "bb-account-pool/codex-usage/1";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const countersSchema = z.object({
  responses: count, withUsage: count, withoutUsage: count,
  inputTokens: count, cachedTokens: count, outputTokens: count, reasoningTokens: count,
});
type Counters = z.infer<typeof countersSchema>;
const COUNTERS = Object.keys(countersSchema.shape) as (keyof Counters)[];
const rowSchema = countersSchema.extend(codexLabelsSchema.shape).extend({
  hour: count.refine(value => value % HOUR_MS === 0),
  accountId: z.string().uuid(),
  clientHash: z.string().regex(/^[a-f0-9]{24}$/),
  kind: requestKindSchema,
  version: z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/).nullable(),
  /** Everything past the limit of combinations, without its names. */
  overflow: z.boolean(),
});
type Row = z.infer<typeof rowSchema>;
type RowName = Omit<Row, keyof Counters>;
const fileSchema = z.object({ schema: z.literal(SCHEMA), startedAt: count, droppedEvents: count, evictedRows: count,
  rows: z.array(rowSchema).max(USAGE_MAX_ROWS) });

const empty = (): Counters => ({ responses: 0, withUsage: 0, withoutUsage: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0 });
const addTo = (total: Counters, more: Counters) => {
  for (const name of COUNTERS) total[name] = Math.min(Number.MAX_SAFE_INTEGER, total[name] + more[name]);
};
const groupOf = (row: RowName) => JSON.stringify([row.hour, row.accountId, row.clientHash]);
const keyOf = (row: RowName) =>
  JSON.stringify([row.hour, row.accountId, row.clientHash, row.kind, row.model, row.effort, row.tier, row.version, row.overflow]);

export interface UsageTotal extends Counters {
  /** How often the model list was read. Not part of `responses`. */
  catalogReads: number;
  /** Null while no answer reported its tokens: not measured, which is not zero. */
  cachedShare: number | null;
  averageInputTokens: number | null;
}
const finish = (total: Counters & { catalogReads: number }): UsageTotal => ({ ...total,
  cachedShare: total.inputTokens > 0 ? total.cachedTokens / total.inputTokens : null,
  averageInputTokens: total.withUsage > 0 ? Math.round(total.inputTokens / total.withUsage) : null });

type Day = ReturnType<CodexUsageHistory["day"]>;
/** More keys than this are not listed one by one in an account card. */
export const DAY_KEYS = 20;
const DAY_ROWS = 200;
export const dayFigures = ({ responses, withUsage, cachedShare, averageInputTokens }: UsageTotal) =>
  ({ responses, withUsage, cachedShare, averageInputTokens });

/** The day of one account for its card: everything, BB on its own machines, and each team key. */
export function accountDay(day: Day, accountId: string, clientIds: readonly string[]): NonNullable<AccountSummary["codexDay"]> {
  const none = finish({ ...empty(), catalogReads: 0 });
  const used = new Map(day.accountClients.filter(row => row.accountId === accountId && row.responses > 0).map(row => [row.clientHash, row]));
  const own = { ...empty(), catalogReads: 0 };
  const keys: ({ name: string } & UsageTotal)[] = [];
  for (const id of clientIds) {
    const row = used.get(clientHash(id));
    if (!row) continue;
    if (isExternalClient(id)) keys.push({ ...row, name: id.replace(/^external_/, "") });
    else addTo(own, row);
  }
  keys.sort((a, b) => b.inputTokens - a.inputTokens || b.responses - a.responses || a.name.localeCompare(b.name));
  return { total: dayFigures(day.accounts.find(row => row.accountId === accountId) ?? none),
    bb: own.responses > 0 ? dayFigures(finish(own)) : null,
    keys: keys.slice(0, DAY_KEYS).map(row => ({ name: row.name, ...dayFigures(row) })), moreKeys: Math.max(0, keys.length - DAY_KEYS) };
}

/** Hourly Codex token counts per key and account. A file of its own: an earlier version ignores it and keeps the traffic history. */
export class CodexUsageHistory {
  private rows = new Map<string, Row>();
  private variants = new Map<string, number>();
  private startedAt: number;
  private droppedEvents = 0;
  private evictedRows = 0;
  private storageFailures = 0;
  private dirty = false;
  private writing: Promise<void> | null = null;
  constructor(private readonly file: string, private readonly now = Date.now) { this.startedAt = now(); }

  async initialize(): Promise<void> {
    try {
      await fs.rm(this.file + ".tmp", { force: true });
      const stat = await fs.stat(this.file).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (stat === null) return;
      if (stat.size > MAX_BYTES) throw Error("oversized usage history");
      const data = fileSchema.parse(JSON.parse(await fs.readFile(this.file, "utf8")));
      if (data.startedAt > this.now()) throw Error("future usage history");
      for (const row of data.rows) this.insert(row);
      this.startedAt = data.startedAt;
      this.droppedEvents = data.droppedEvents;
      this.evictedRows = data.evictedRows;
    } catch {
      this.rows.clear();
      this.variants.clear();
      this.startedAt = this.now();
      this.storageFailures++;
    }
    this.prune();
  }

  /** Called with validated journal events only. Request, session and thread names are not kept. */
  record(event: Observation): void {
    const { requestKind: kind, accountId, clientHash, status, codexUsage: usage } = event;
    if (event.provider !== "codex" || event.event !== "stream-end" || !kind || !accountId || !clientHash ||
        status === null || status < 200 || status > 299 || event.at > this.now()) return;
    this.prune();
    const hour = Math.floor(event.at / HOUR_MS) * HOUR_MS;
    if (hour < this.cutoff()) return;
    const catalog = kind === "models", asked = catalog ? undefined : usage;
    const row = this.place({ hour, accountId, clientHash, kind, model: asked?.model ?? null, effort: asked?.effort ?? null,
      tier: asked?.tier ?? null, version: event.clientVersion ?? null, overflow: false });
    this.dirty = true;
    if (row === null) { this.droppedEvents++; return; }
    const tokens = asked?.tokens ?? null;
    addTo(row, { responses: 1, withUsage: tokens ? 1 : 0, withoutUsage: catalog || tokens ? 0 : 1, inputTokens: tokens?.input ?? 0,
      cachedTokens: tokens?.cached ?? 0, outputTokens: tokens?.output ?? 0, reasoningTokens: tokens?.reasoning ?? 0 });
  }

  /** The last 24 hours, the current one included: per account, per key, and per key on each account. */
  day() {
    this.prune();
    const from = Math.floor(this.now() / HOUR_MS) * HOUR_MS - (DAY_HOURS - 1) * HOUR_MS;
    const recent = [...this.rows.values()].filter(row => row.hour >= from);
    const total = <T extends object>(name: (row: Row) => T) => {
      const groups = new Map<string, { id: T; sum: Counters & { catalogReads: number } }>();
      for (const row of recent) {
        const id = name(row), key = JSON.stringify(id);
        const group = groups.get(key) ?? { id, sum: { ...empty(), catalogReads: 0 } };
        groups.set(key, group);
        if (row.kind === "models") group.sum.catalogReads += row.responses;
        else addTo(group.sum, row);
      }
      return [...groups.values()].map(({ id, sum }) => ({ ...id, ...finish(sum) }));
    };
    return { from, accounts: total(row => ({ accountId: row.accountId })), clients: total(row => ({ clientHash: row.clientHash })),
      accountClients: total(row => ({ accountId: row.accountId, clientHash: row.clientHash })) };
  }

  snapshot(offset: number, limit: number) {
    this.prune();
    const rows = [...this.rows].sort(([a, x], [b, y]) => x.hour - y.hour || a.localeCompare(b))
      .slice(offset, offset + limit).map(([, row]) => ({ ...row }));
    return { schema: SCHEMA, startedAt: this.startedAt, observedAt: this.now(), retentionMs: TTL_MS, bucketMs: HOUR_MS,
      maxRows: USAGE_MAX_ROWS, maxVariantsPerBucket: MAX_VARIANTS, droppedEvents: this.droppedEvents, evictedRows: this.evictedRows,
      storageFailuresSinceStart: this.storageFailures, totalRows: this.rows.size,
      nextOffset: offset + rows.length < this.rows.size ? offset + rows.length : null, day: this.largest(), rows };
  }

  /** One answer of the command stays small however many keys there are: the largest consumers come first. */
  private largest() {
    const day = this.day();
    const top = <T extends UsageTotal>(rows: T[]) => rows.sort((a, b) => b.inputTokens - a.inputTokens).slice(0, DAY_ROWS);
    const truncated = Math.max(day.accounts.length, day.clients.length, day.accountClients.length) > DAY_ROWS;
    return { from: day.from, truncated, accounts: top(day.accounts), clients: top(day.clients), accountClients: top(day.accountClients) };
  }

  async flush(): Promise<void> {
    if (this.writing) return this.writing;
    this.prune();
    if (!this.dirty) return;
    this.dirty = false;
    this.writing = (async () => {
      try {
        const text = JSON.stringify({ schema: SCHEMA, startedAt: this.startedAt, droppedEvents: this.droppedEvents,
          evictedRows: this.evictedRows, rows: [...this.rows.values()] });
        if (Buffer.byteLength(text) > MAX_BYTES) throw Error("oversized usage history");
        await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        await fs.writeFile(this.file + ".tmp", text, { mode: 0o600 });
        await fs.rename(this.file + ".tmp", this.file);
      } catch {
        this.storageFailures++;
        this.dirty = true;
        await fs.rm(this.file + ".tmp", { force: true }).catch(() => { this.storageFailures++; });
      }
    })();
    try { await this.writing; } finally { this.writing = null; }
  }

  async close(): Promise<void> {
    if (this.writing) await this.writing;
    await this.flush();
  }

  private insert(row: Row): Row {
    this.rows.set(keyOf(row), row);
    if (!row.overflow) this.variants.set(groupOf(row), (this.variants.get(groupOf(row)) ?? 0) + 1);
    return row;
  }

  private place(name: RowName): Row | null {
    const known = this.rows.get(keyOf(name));
    if (known) return known;
    if (!name.overflow && (this.variants.get(groupOf(name)) ?? 0) >= MAX_VARIANTS)
      return this.place({ ...name, model: null, effort: null, tier: null, version: null, overflow: true });
    if (this.rows.size >= USAGE_MAX_ROWS) {
      const oldest = Math.min(...[...this.rows.values()].map(row => row.hour));
      // A full hour keeps what it has. An older one goes as a whole to make room.
      if (oldest >= name.hour) return null;
      this.evictedRows += this.remove(row => row.hour === oldest);
    }
    return this.insert({ ...name, ...empty() });
  }

  private remove(match: (row: Row) => boolean): number {
    let removed = 0;
    for (const [key, row] of this.rows) if (match(row)) {
      this.rows.delete(key);
      this.variants.delete(groupOf(row));
      removed++;
    }
    return removed;
  }
  private cutoff() { return Math.floor(this.now() / HOUR_MS) * HOUR_MS - TTL_MS + HOUR_MS; }
  private prune(): void {
    const oldest = this.cutoff(), current = this.now();
    if (this.remove(row => row.hour < oldest || row.hour > current) > 0) this.dirty = true;
  }
}
