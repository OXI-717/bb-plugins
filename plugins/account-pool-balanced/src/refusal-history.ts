import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { modelFamilySchema, providerSchema, type PoolProvider } from "./contracts.js";
import { publicModelSchema } from "./public-model.js";

/*
 * Why requests were refused, kept for a month. A row is one chat and one cause within one stop; a repeated refusal
 * only raises its count. Nothing here decides anything: requests, routing and wake-ups do not read it.
 */
const MINUTE_MS = 60_000, HOUR_MS = 60 * MINUTE_MS, DAY_MS = 24 * HOUR_MS;
export const REFUSALS_TTL_MS = 30 * DAY_MS;
export const REFUSALS_MAX_ROWS = 4096;
const MAX_BYTES = 8 * 1024 * 1024;
/** A report of more rows would not fit into one answer of the command line. */
export const REPORT_MAX_ROWS = 1000;
const MAX_WAITING_CHECKS = 32;
/** Rows that wait for one caller. The last of them takes all further causes, without a model. */
const MAX_CALLER_ROWS = 32;
/** A full history gives up this many of its oldest rows at once, so that not every refusal has to look for one. */
const EVICTED_AT_ONCE = 256;
const SCHEMA = "bb-account-pool/refusals/1";
/** The provider itself answered 429. All other codes are those of Pooler. */
export const PROVIDER_LIMIT = "PROVIDER_429";

const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const share = z.number().finite().nonnegative();
const factsShape = {
  /** The number in the body of a 429 of the provider, if it has one. */
  supplierCode: z.string().regex(/^\d{1,6}$/).nullable().default(null),
  window: z.enum(["5h", "week", "month", "other"]).nullable().default(null),
  used: share.nullable().default(null),
  limit: share.nullable().default(null),
  /** How many steps of the weekly rule have begun. Null: the limit has no steps. */
  step: z.number().int().min(0).max(100).nullable().default(null),
  /** When the share was measured. */
  readAt: time.nullable().default(null),
  /** When an account opens, as the refusal says. Null: not known. */
  opensAt: time.nullable().default(null),
};
const callerShape = {
  provider: providerSchema,
  who: z.enum(["chat", "autopilot", "key", "plugin"]),
  threadId: z.string().regex(/^thr_[a-z0-9]{6,32}$/).nullable(),
  projectId: z.string().regex(/^proj_[a-z0-9]{6,32}$/).nullable(),
  /** Tells callers without a chat apart. Null when a chat is named. */
  clientHash: z.string().regex(/^[a-f0-9]{24}$/).nullable(),
  model: publicModelSchema,
  family: modelFamilySchema,
};
const refusalSchema = z.object({ ...callerShape, code: z.string().regex(/^(?:POOL|PROVIDER)_[A-Z0-9_]{1,60}$/), ...factsShape });
const rowSchema = refusalSchema.extend({
  /** Rows with the same number belong to one stop. */
  stop: time,
  from: time, last: time, count: z.number().int().positive(),
  /** Other providers that were open to the project when the stop began. Null: not checked. */
  open: z.array(providerSchema).max(32).nullable(),
  /** When a request of this caller was answered again. */
  resumedAt: time.nullable(),
}).strict();
const fileSchema = z.object({ schema: z.literal(SCHEMA), startedAt: time, evictedRows: time, rows: z.array(rowSchema).max(REFUSALS_MAX_ROWS) });

type Refusal = z.infer<typeof refusalSchema>;
export type RefusalRow = z.infer<typeof rowSchema>;
export type RefusalFacts = Partial<Pick<Refusal, keyof typeof factsShape>>;
export type RefusalCaller = Pick<Refusal, keyof typeof callerShape>;

/** Which other providers were open to a project, and the rows that wait for that answer. */
type Others = { open: RefusalRow["open"]; rows: RefusalRow[] | null };
/** A stop that refusals with the same cause join. */
type Stop = { id: number; until: number; projects: Map<string | null, Others> };
/** A stop whose opening time has passed is over. So is one without a known time after a quiet hour. */
const OPENING_GRACE_MS = 5 * MINUTE_MS, QUIET_MS = HOUR_MS;
const lasts = ({ opensAt }: Pick<Refusal, "opensAt">, at: number) => opensAt === null ? at + QUIET_MS : opensAt + OPENING_GRACE_MS;
const callerKey = (caller: RefusalCaller) => JSON.stringify([caller.provider, caller.who, caller.projectId, caller.threadId ?? caller.clientHash]);
const causeKey = (row: Refusal) => JSON.stringify([row.provider, row.code, row.supplierCode, row.window]);
/** A rule for a model refuses that model only, and a weekly limit of a model family only that family. */
const concerns = (row: RefusalRow, caller: RefusalCaller) =>
  row.code.startsWith("POOL_MODEL_") ? row.model === caller.model : row.family === caller.family;

/** The number that a provider puts into the body of a 429, whatever the provider. */
export function supplierCode(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { code?: unknown; error?: { code?: unknown } | null } | null;
    for (const code of [parsed?.error?.code, parsed?.code]) if (/^\d{1,6}$/.test(String(code))) return String(code);
  } catch { /* Not JSON, or only its beginning. */ }
  return null;
}

/**
 * No disk I/O while a request is served: rows live in memory and are written together with the other histories.
 * A refusal looks at the rows of its caller only; the whole history is read for a report, a snapshot or a full history.
 */
export class RefusalHistory {
  private readonly rows = new Set<RefusalRow>();
  /** Rows whose caller has not been served again. */
  private readonly waiting = new Map<string, RefusalRow[]>();
  /** The running stop of every cause. */
  private readonly stops = new Map<string, Stop>();
  private nextStop = 1;
  private startedAt: number;
  private evictedRows = 0;
  private failures = 0;
  private dirty = false;
  private closed = false;
  private writing: Promise<void> | null = null;
  private checks: Promise<void> = Promise.resolve();
  private waitingChecks = 0;
  /** Which providers are open to a project now. Asked once for every stop and project, never while a request waits. */
  openProviders?: (projectId: string | null) => Promise<readonly PoolProvider[]>;

  constructor(private readonly file: string, private readonly now: () => number = Date.now) { this.startedAt = now(); }

  async initialize(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await fs.rm(`${this.file}.tmp`, { force: true });
      const stat = await fs.stat(this.file).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (stat) {
        if (stat.size > MAX_BYTES) throw Error("oversized refusals");
        const saved = fileSchema.parse(JSON.parse(await fs.readFile(this.file, "utf8")));
        if (saved.startedAt > this.now()) throw Error("future refusals");
        for (const row of saved.rows) this.rows.add(row);
        this.startedAt = saved.startedAt;
        this.evictedRows = saved.evictedRows;
      }
    } catch { this.failures++; }
    this.index();
    this.prune();
  }

  refused(caller: RefusalCaller, code: string, facts: RefusalFacts = {}, at = this.now()): void {
    try {
      if (this.closed) return;
      const refusal = refusalSchema.parse({ ...caller, clientHash: caller.threadId === null ? caller.clientHash : null, code, ...facts });
      const key = callerKey(refusal), cause = causeKey(refusal), stop = this.stop(cause, at), own = this.waiting.get(key) ?? [];
      const known = () => own.find(row => row.stop === stop.id && causeKey(row) === cause && concerns(row, refusal));
      let row = known();
      if (!row && own.length >= MAX_CALLER_ROWS - 1) {
        refusal.model = null;
        row = known();
      }
      stop.until = lasts(refusal, at);
      this.dirty = true;
      // The row keeps the numbers of the newest refusal, the one a person sees last.
      if (row) Object.assign(row, refusal, { last: Math.max(row.last, at), count: row.count + 1 });
      else this.add(key, stop, refusal, at);
    } catch { this.failures++; }
  }

  /** A request of this caller has been answered. */
  served(caller: RefusalCaller, at = this.now()): void {
    // Nearly every request ends here.
    if (this.waiting.size === 0) return;
    try {
      const key = callerKey(caller), rows = this.waiting.get(key);
      if (!rows) return;
      for (const row of rows) if (concerns(row, caller)) {
        row.resumedAt = Math.max(row.last, at);
        // Whoever is refused from now on has met a new stop.
        if (this.stops.get(causeKey(row))?.id === row.stop) this.stops.delete(causeKey(row));
        this.dirty = true;
      }
      const left = rows.filter(row => row.resumedAt === null);
      if (left.length) this.waiting.set(key, left); else this.waiting.delete(key);
    } catch { this.failures++; }
  }

  private stop(cause: string, at: number): Stop {
    let stop = this.stops.get(cause);
    if (!stop || at > stop.until) this.stops.set(cause, stop = { id: this.nextStop++, until: at, projects: new Map() });
    return stop;
  }

  private add(key: string, stop: Stop, refusal: Refusal, at: number): void {
    if (this.rows.size >= REFUSALS_MAX_ROWS) this.evict([...this.rows].sort((left, right) => left.last - right.last).slice(0, EVICTED_AT_ONCE));
    const own = this.waiting.get(key) ?? [];
    if (own.length >= MAX_CALLER_ROWS) this.evict([own.reduce((oldest, row) => row.last < oldest.last ? row : oldest)]);
    const beside = stop.projects.get(refusal.projectId);
    const row: RefusalRow = { ...refusal, stop: stop.id, from: at, last: at, count: 1, open: beside?.open ?? null, resumedAt: null };
    this.rows.add(row);
    this.wait(key, row);
    if (beside) beside.rows?.push(row); else this.check(stop, row);
  }

  private check(stop: Stop, row: RefusalRow): void {
    const ask = this.waitingChecks < MAX_WAITING_CHECKS ? this.openProviders : undefined, project: Others = { open: null, rows: ask ? [row] : null };
    stop.projects.set(row.projectId, project);
    if (!ask) return;
    this.waitingChecks++;
    this.checks = this.checks.then(async () => {
      // The answer to the client goes first.
      await new Promise<void>(resolve => { setImmediate(resolve); });
      if (this.closed) return;
      project.open = (await ask(row.projectId)).filter(other => other !== row.provider);
      for (const waiting of project.rows!) waiting.open = [...project.open];
      this.dirty = true;
    }).catch(() => { this.failures++; }).finally(() => { this.waitingChecks--; project.rows = null; });
  }

  private wait(key: string, row: RefusalRow): void {
    const rows = this.waiting.get(key);
    if (rows) rows.push(row); else this.waiting.set(key, [row]);
  }

  private drop(row: RefusalRow): void {
    this.rows.delete(row);
    this.dirty = true;
    if (row.resumedAt !== null) return;
    const key = callerKey(row), left = (this.waiting.get(key) ?? []).filter(other => other !== row);
    if (left.length) this.waiting.set(key, left); else this.waiting.delete(key);
  }

  private evict(rows: readonly RefusalRow[]): void {
    for (const row of rows) this.drop(row);
    this.evictedRows += rows.length;
  }

  /** Once, after the file has been read. */
  private index(): void {
    const over = new Set([...this.rows].filter(row => row.resumedAt !== null).map(row => row.stop));
    for (const row of [...this.rows].sort((left, right) => left.last - right.last)) {
      this.nextStop = Math.max(this.nextStop, row.stop + 1);
      if (row.resumedAt === null) this.wait(callerKey(row), row);
      const cause = causeKey(row), known = this.stops.get(cause);
      if (over.has(row.stop) || (known && known.id > row.stop)) continue;
      const stop: Stop = known?.id === row.stop ? known : { id: row.stop, until: 0, projects: new Map() };
      stop.until = lasts(row, row.last);
      stop.projects.set(row.projectId, { open: row.open, rows: null });
      this.stops.set(cause, stop);
    }
  }

  private prune(): void {
    const since = this.now() - REFUSALS_TTL_MS;
    for (const row of this.rows) if (row.last < since) this.drop(row);
  }

  /** The stops open in the period, also those that only ended in it. Each is counted whole: a row has one count, not one for every day. */
  report({ from = this.now() - REFUSALS_TTL_MS, provider }: { from?: number; provider?: PoolProvider } = {}) {
    this.prune();
    const found = [...this.rows].filter(row => (provider === undefined || row.provider === provider) && Math.max(row.last, row.resumedAt ?? 0) >= from);
    const providers = [...new Set(found.map(row => row.provider))].sort().map(name => {
      const rows = found.filter(row => row.provider === name);
      const refusals = (who?: RefusalRow["who"]) => rows.reduce((sum, row) => sum + (who === undefined || row.who === who ? row.count : 0), 0);
      return { provider: name, stops: new Set(rows.map(row => row.stop)).size, refusals: refusals(),
        chats: new Set(rows.flatMap(row => row.threadId ?? [])).size,
        refusalsBy: { chat: refusals("chat"), autopilot: refusals("autopilot"), key: refusals("key"), plugin: refusals("plugin") } };
    });
    const shown = found.sort((left, right) => right.last - left.last).slice(0, REPORT_MAX_ROWS), byStop = new Map<number, RefusalRow[]>();
    for (const row of shown) byStop.set(row.stop, [...byStop.get(row.stop) ?? [], row]);
    const stops = [...byStop].map(([stop, rows]) => {
      // The numbers of the newest refusal, as in the rows themselves.
      const { provider, code, supplierCode, window, used, limit, step, readAt, opensAt } = rows[0]!;
      return { stop, provider, code, supplierCode, window, used, limit, step, readAt, opensAt,
        from: Math.min(...rows.map(row => row.from)), to: Math.max(...rows.map(row => row.resumedAt ?? row.last)),
        refusals: rows.reduce((sum, row) => sum + row.count, 0),
        callers: [...rows].sort((left, right) => left.from - right.from).map(({ who, threadId, clientHash, projectId, model, from, last, count, open, resumedAt }) =>
          ({ who, threadId, clientHash, projectId, model, from, last, count, open, resumedAt })) };
    }).sort((left, right) => left.from - right.from || left.stop - right.stop);
    return { schema: "bb-account-pool/refusal-report/1" as const, counts: "whole-stop" as const, from, to: this.now(), recordedSince: this.startedAt,
      retentionMs: REFUSALS_TTL_MS, maxRows: REFUSALS_MAX_ROWS, evictedRows: this.evictedRows, failuresSinceStart: this.failures,
      omittedRows: found.length - shown.length, providers, stops };
  }

  async flush(): Promise<void> {
    if (this.writing) return this.writing;
    this.prune();
    if (!this.dirty) return;
    this.dirty = false;
    this.writing = (async () => {
      const temporary = `${this.file}.tmp`;
      try {
        const text = JSON.stringify({ schema: SCHEMA, startedAt: this.startedAt, evictedRows: this.evictedRows, rows: [...this.rows] });
        if (Buffer.byteLength(text) > MAX_BYTES) throw Error("oversized refusals");
        await fs.writeFile(temporary, text, { mode: 0o600 });
        await fs.chmod(temporary, 0o600);
        await fs.rename(temporary, this.file);
      } catch {
        this.failures++;
        this.dirty = true;
        await fs.rm(temporary, { force: true }).catch(() => undefined);
      }
    })();
    try { await this.writing; } finally { this.writing = null; }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.writing;
    await this.flush();
  }
}
export type RefusalReport = ReturnType<RefusalHistory["report"]>;
