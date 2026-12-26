import { MAX_DIAGNOSTIC_PAIRS, summarizeDiagnostics } from './diagnostics.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { providerSchema } from './contracts.js';
import { publicModelSchema } from './public-model.js';
import type { Observation } from './request-journal.js';

export const HOUR_MS = 3600000;
export const HISTORY_TTL_MS = 14 * 24 * HOUR_MS;
export const HISTORY_MAX_ROWS = 65536;
export const HISTORY_MAX_BYTES = 64 * 1024 * 1024;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const MAX_MODELS_PER_BUCKET = 8;
export const MAX_OVERLOAD_DETAILS = 4096;
const overloadDetail = z.object({
  model: publicModelSchema.unwrap(), server_is_overloaded: count, service_unavailable_error: count,
});
const counters = z.object({
  requests: count, firstDispatches: count, attempts: count, upstreamResponses: count, upstream429: count,
  upstreamAuthErrors: count, upstream5xx: count, localHeld429: count,
  upstream503: count.default(0), codexSseOverloads: count.default(0), accountSwitches: count.default(0), accountSwitchSuccesses: count.default(0),
  authRefreshes: count.default(0), authRefreshSucceeded: count.default(0), authRefreshTransient: count.default(0),
  catalogRequests: count.default(0), catalogAttempts: count.default(0), catalogErrors: count.default(0),
  authRefreshRejected: count.default(0), authRefreshFailed: count.default(0), lastUpstream503At: count.default(0), lastAuthRefreshFailureAt: count.default(0),
  queueWaits: count, queueFailures: count, queueWaitMs: count,
  streamEnds: count, streamErrors: count, streamCanceled: count, streamMs: count,
  peakAccountInFlight: count, lastUpstream429At: count, lastAuthErrorAt: count, lastQueueFailureAt: count,
});
type Counters = z.infer<typeof counters>;
const rowSchema = counters.extend({
  hour: count.refine(v => v % HOUR_MS === 0), provider: providerSchema,
  accountId: z.string().uuid().nullable(),
  codexOverloads: z.array(overloadDetail).min(1).max(MAX_MODELS_PER_BUCKET).catch([]).optional(),
  clientHash: z.string().regex(/^[a-f0-9]{24}$/).nullable(),
  projectId: z.string().regex(/^proj_[a-z0-9]{6,32}$/).nullable(),
});
type Row = z.infer<typeof rowSchema>;
const snapshotSchema = z.object({
  schema: z.literal('bb-account-pool/traffic-history/1'),
  overloadDetailStartedAt: count.optional(), catalogSplitStartedAt: count.optional(),
  startedAt: count, extendedCountersStartedAt: count.optional(), capacityDroppedEvents: count, capacityEvictedBuckets: count, rows: z.array(rowSchema).max(HISTORY_MAX_ROWS),
});
const empty = (): Counters => Object.fromEntries(Object.keys(counters.shape).map(k => [k, 0])) as Counters;
const add = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);
const key = (r: Pick<Row, 'hour' | 'provider' | 'accountId'>) => JSON.stringify([r.hour, r.provider, r.accountId]);

/** Called only with validated journal events. No request/attempt IDs or free text survive. */
export class TrafficHistory {
  private rows = new Map<string, Row>();
  private startedAt: number;
  private extendedCountersStartedAt: number;
  private overloadDetailStartedAt: number;
  /** Before this, reads of the model list were counted among the requests to a model. */
  private catalogSplitStartedAt: number;
  private detailCount = 0;
  private capacityDroppedEvents = 0;
  private capacityEvictedBuckets = 0;
  private storageFailures = 0;
  private dirty = false;
  private writing: Promise<void> | null = null;
  private lastPruneHour = -1;
  constructor(private readonly file: string, private readonly now = Date.now) { this.startedAt = this.extendedCountersStartedAt = this.overloadDetailStartedAt = this.catalogSplitStartedAt = now(); }

  async initialize(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await fs.chmod(path.dirname(this.file), 0o700);
      await fs.rm(this.file + '.tmp', { force: true });
      const stat = await fs.stat(this.file).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      if (stat) {
        if (stat.size > HISTORY_MAX_BYTES) throw Error('oversized history');
        const data = snapshotSchema.parse(JSON.parse(await fs.readFile(this.file, 'utf8')));
        if (data.startedAt > this.now()) throw Error('future history');
        this.startedAt = data.startedAt;
        this.extendedCountersStartedAt = data.extendedCountersStartedAt ?? this.now();
        if (this.extendedCountersStartedAt > this.now()) throw Error("future extended coverage");
        this.overloadDetailStartedAt = data.overloadDetailStartedAt ?? this.now();
        if (this.overloadDetailStartedAt > this.now()) throw Error('future detail coverage');
        this.catalogSplitStartedAt = Math.min(data.catalogSplitStartedAt ?? this.now(), this.now());
        this.capacityDroppedEvents = data.capacityDroppedEvents;
        this.capacityEvictedBuckets = data.capacityEvictedBuckets;
        const originalKeys=new Set<string>();
        for (const row of data.rows) {
          const originalKey=JSON.stringify([row.hour,row.provider,row.accountId,row.clientHash,row.projectId]);
          if(originalKeys.has(originalKey))throw Error("duplicate aggregate");
          originalKeys.add(originalKey);
          const details = row.codexOverloads;
          if (details) {
            // Legacy client/project buckets have no detail. Never attribute a
            // merged total or duplicate model to an individual account twice.
            if (!details.length || row.provider !== 'codex' || !row.accountId || row.clientHash || row.projectId ||
                new Set(details.map(d => d.model)).size !== details.length ||
                details.reduce((n,d) => add(add(n,d.server_is_overloaded),d.service_unavailable_error),0) > row.codexSseOverloads ||
                this.detailCount + details.length > MAX_OVERLOAD_DETAILS) {
              delete row.codexOverloads;
              this.storageFailures++;
              this.dirty = true;
            } else this.detailCount += details.length;
          }
          const id = key(row);
          const prior=this.rows.get(id);
          if(prior){
            if (row.codexOverloads) prior.codexOverloads = row.codexOverloads;
            for(const k of Object.keys(counters.shape) as Array<keyof Counters>)prior[k]=k==='peakAccountInFlight'||k.startsWith('last')?Math.max(prior[k],row[k]):add(prior[k],row[k]);
          }else this.rows.set(id,{...row,clientHash:null,projectId:null});
          if(row.clientHash!==null||row.projectId!==null)this.dirty=true;
        }
      }
    } catch { this.rows.clear(); this.detailCount = 0; this.catalogSplitStartedAt = this.overloadDetailStartedAt = this.startedAt = this.now(); this.extendedCountersStartedAt = this.now(); this.storageFailures++; }
    this.prune();
  }

  record(r: Observation): void {
    // Dispatch timestamps, not request bodies, determine buckets. Future/expired events are not backfilled.
    const hour = Math.floor(r.at / HOUR_MS) * HOUR_MS;
    if (r.at > this.now() || hour < this.cutoff()) return;
    this.prune();
    const identity = { hour, provider: r.provider, accountId: r.accountId, clientHash: null, projectId: null };
    const id = key(identity);
    let row = this.rows.get(id);
    if (!row) {
      if (this.rows.size >= HISTORY_MAX_ROWS) {
        const oldest = Math.min(...[...this.rows.values()].map(r => r.hour));
        // Free the oldest hour together so new traffic does not starve behind fourteen days of old rows.
        if (oldest < hour) {
          for (const [k, r] of this.rows) if (r.hour === oldest) {
            this.detailCount -= r.codexOverloads?.length ?? 0;
            this.rows.delete(k); this.capacityEvictedBuckets = add(this.capacityEvictedBuckets, 1);
          }
        }
        // Within one full hour preserve admitted buckets instead of continuously resetting their counters.
        else { this.capacityDroppedEvents = add(this.capacityDroppedEvents, 1); this.dirty = true; return; }
      }
      row = { ...identity, ...empty() }; this.rows.set(id, row);
    }
    const inc = (k: keyof Counters, n = 1) => { row![k] = add(row![k], n); };
    // A read of the model list is not a request to a model. Its refusals still tell about the account.
    const catalog = r.requestKind === 'models';
    if (r.event === 'request') inc(catalog ? 'catalogRequests' : 'requests');
    if (r.event === 'attempt' && catalog) inc('catalogAttempts');
    else if (r.event === 'attempt') { inc('attempts'); if (r.attempt === 1) inc('firstDispatches'); }
    if (r.event === 'upstream') {
      if (!catalog) inc('upstreamResponses');
      if (r.status === 503) { inc('upstream503'); row.lastUpstream503At = Math.max(row.lastUpstream503At,r.at); }
      if (r.status === 429) { inc('upstream429'); row.lastUpstream429At = Math.max(row.lastUpstream429At,r.at); }
      if (r.status === 401 || r.status === 403) { inc('upstreamAuthErrors'); row.lastAuthErrorAt = Math.max(row.lastAuthErrorAt,r.at); }
      if (r.status !== null && r.status >= 500) inc('upstream5xx');
    }
    if (r.event === 'account-switch') {
      if (r.switchOutcome === 'dispatched') inc('accountSwitches');
      if (r.switchOutcome === 'accepted') inc('accountSwitchSuccesses');
    }
    if (r.event === 'auth-refresh' && r.authOutcome) {
      inc('authRefreshes');
      const key = {succeeded:'authRefreshSucceeded','transient-failed':'authRefreshTransient','reauth-required':'authRefreshRejected',failed:'authRefreshFailed'} as const;
      inc(key[r.authOutcome]);
      if (r.authOutcome !== 'succeeded') row.lastAuthRefreshFailureAt = Math.max(row.lastAuthRefreshFailureAt,r.at);
    }
    if (r.event === 'local-held' && r.status === 429) inc('localHeld429');
    if (r.event === 'queue-wait') {
      inc('queueWaits'); if (r.status === 503) { inc('queueFailures'); row.lastQueueFailureAt = Math.max(row.lastQueueFailureAt,r.at); }
      inc('queueWaitMs', Math.floor(r.durationMs ?? 0));
    }
    if (r.event === 'stream-end' && catalog) { if (r.outcome === 'error') inc('catalogErrors'); }
    else if (r.event === 'stream-end') {
      if (r.provider === 'codex' && r.codexSseOverload !== undefined) {
        inc('codexSseOverloads');
        if (r.accountId && r.model && publicModelSchema.safeParse(r.model).success) {
          const details = row.codexOverloads ?? [];
          let detail = details.find(d => d.model === r.model);
          if (!detail && details.length < MAX_MODELS_PER_BUCKET && this.detailCount < MAX_OVERLOAD_DETAILS) {
            detail = {model:r.model,server_is_overloaded:0,service_unavailable_error:0};
            details.push(detail);
            row.codexOverloads = details;
            this.detailCount++;
          }
          if (detail) detail[r.codexSseOverload] = add(detail[r.codexSseOverload], 1);
        }
      }
      inc('streamEnds'); inc('streamMs', Math.floor(r.durationMs ?? 0));
      if (r.outcome === 'error') inc('streamErrors');
      if (r.outcome === 'canceled') inc('streamCanceled');
    }
    // The hub increments the account count before dispatch observation, and decrements at stream end.
    if (!catalog && (r.event === 'attempt' || r.event === 'upstream'))
      row.peakAccountInFlight = Math.max(row.peakAccountInFlight, r.accountInFlight);
    this.dirty = true;
  }

  private metadata() {
    this.prune();
    return {
      schema: 'bb-account-pool/traffic-history/1' as const, startedAt: this.startedAt,
      overloadDetailStartedAt:this.overloadDetailStartedAt, overloadDetails:this.detailCount, catalogSplitStartedAt:this.catalogSplitStartedAt,
      observedAt: this.now(), extendedCountersStartedAt:this.extendedCountersStartedAt, retentionMs: HISTORY_TTL_MS, bucketMs: HOUR_MS,
      maxRows: HISTORY_MAX_ROWS, maxBytes: HISTORY_MAX_BYTES,
      coverage: 'forward-events-since-start' as const,
      capacityDroppedEvents: this.capacityDroppedEvents, capacityEvictedBuckets: this.capacityEvictedBuckets,
      truncated: this.capacityDroppedEvents > 0 || this.capacityEvictedBuckets > 0,
      storageFailuresSinceStart: this.storageFailures,
      totalRows: this.rows.size,
    };
  }
  /** Fixed provider cardinality, evaluated across every retained bucket, independent of detail pages. */
  summary() {
    const metadata = this.metadata();
    const providers = new Map<Observation['provider'], Counters>();
    for (const row of this.rows.values()) {
      const total = providers.get(row.provider) ?? empty();
      for (const k of Object.keys(counters.shape) as Array<keyof Counters>) {
        total[k] = k === 'peakAccountInFlight' || k.startsWith('last') ? Math.max(total[k],row[k]) : add(total[k],row[k]);
      }
      providers.set(row.provider,total);
    }
    return {...metadata,providers:[...providers].map(([provider,total])=>({provider,...total})),
      recentPressure:[...providers].map(([provider,total])=>({provider,lastUpstream429At:total.lastUpstream429At,
        lastAuthErrorAt:total.lastAuthErrorAt,lastQueueFailureAt:total.lastQueueFailureAt,
        lastUpstream503At:total.lastUpstream503At,lastAuthRefreshFailureAt:total.lastAuthRefreshFailureAt}))};
  }
  periodSummary(from:number,to:number) {
    const metadata=this.metadata();
    const {history,codexOverloads,overloadTotal,overloadOmitted} = summarizeDiagnostics({from,to},this.rows.values(),[]);
    return {...metadata,history,codexOverloads,codexOverloadCoverage:{
      startedAt:this.overloadDetailStartedAt,total:overloadTotal,omitted:overloadOmitted,
      maxDetails:MAX_OVERLOAD_DETAILS,maxModelsPerBucket:MAX_MODELS_PER_BUCKET,maxPairs:MAX_DIAGNOSTIC_PAIRS,
    }};
  }
  snapshot(offset = 0, limit = 100) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > HISTORY_MAX_ROWS || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw Error(`History requires offset 0..${HISTORY_MAX_ROWS} and limit 1..200`);
    const metadata = this.metadata();
    const rows = [...this.rows.values()].sort((a,b)=>a.hour-b.hour || key(a).localeCompare(key(b))).slice(offset,offset+limit).map(r=>structuredClone(r));
    return {...metadata,offset,limit,rowsTruncated:rows.length<metadata.totalRows,
      nextOffset:offset+rows.length<metadata.totalRows?offset+rows.length:null,rows};
  }
  private cutoff() { return Math.floor(this.now() / HOUR_MS) * HOUR_MS - HISTORY_TTL_MS + HOUR_MS; }
  private prune() {
    const hour = Math.floor(this.now() / HOUR_MS);
    if (hour === this.lastPruneHour) return;
    this.lastPruneHour = hour;
    for (const [id, row] of this.rows) if (row.hour < this.cutoff() || row.hour > hour * HOUR_MS) {
      this.detailCount -= row.codexOverloads?.length ?? 0;
      this.rows.delete(id); this.dirty = true;
    }
  }
  async flush(): Promise<void> {
    if (this.writing) return this.writing;
    this.prune(); if (!this.dirty) return;
    this.dirty = false;
    const data = { schema: 'bb-account-pool/traffic-history/1', startedAt: this.startedAt, extendedCountersStartedAt:this.extendedCountersStartedAt,
      overloadDetailStartedAt:this.overloadDetailStartedAt, catalogSplitStartedAt:this.catalogSplitStartedAt,
      capacityDroppedEvents: this.capacityDroppedEvents, capacityEvictedBuckets: this.capacityEvictedBuckets, rows: [...this.rows.values()] };
    this.writing = (async () => {
      try {
        let text = JSON.stringify(data);
        // Keep the existing snapshot budget even when legacy counters are
        // close to the byte limit. The totals expose any missing detail.
        if (this.detailCount && Buffer.byteLength(text) > HISTORY_MAX_BYTES) {
          for (const row of data.rows) delete row.codexOverloads;
          this.detailCount = 0;
          text = JSON.stringify(data);
        }
        if (Buffer.byteLength(text) > HISTORY_MAX_BYTES) throw Error('oversized history');
        await fs.writeFile(this.file + '.tmp', text, { mode: 0o600 });
        await fs.chmod(this.file + '.tmp', 0o600);
        await fs.rename(this.file + '.tmp', this.file);
      } catch {
        this.storageFailures++; this.dirty = true;
        await fs.rm(this.file + '.tmp', { force: true }).catch(() => { this.storageFailures++; });
      }
    })();
    try { await this.writing; } finally { this.writing = null; }
  }
  /** The journal has stopped admission/recording before this finite final drain. */
  async close(): Promise<void> {
    if (this.writing) await this.writing;
    await this.flush();
  }
}
