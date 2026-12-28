import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {withSignals} from './linked-signal.js';
import {
  nativeQuotaAnswerSchema, nativeQuotaErrorSchema, nativeQuotaMaxAgeMs, nativeQuotaReportSchema, nativeQuotaTargetSchema,
  type NativeQuotaError, type NativeQuotaReason, type NativeQuotaTarget, type NativeQuotaView,
} from './native-quota-wire.js';

export type NativeQuotaCandidate = NativeQuotaTarget & {
  label?:string;
  /** Takes no chats now; its quota is read all the same. */
  paused?:boolean;
  /** Its machine cannot read a quota: never asked, and no error while another executor of the account can. */
  unsupported?:boolean;
};
const retryDelay = 60_000;
const thresholds = [70,85,90] as const;
const thresholdSchema = z.union([z.literal(70), z.literal(85), z.literal(90)]);
const alertSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  accountId: nativeQuotaTargetSchema.shape.accountId,
  groupId: z.string().regex(/^[a-f0-9]{16}$/),
  window: z.enum(['fiveHour','weekly']),
  threshold: thresholdSchema,
  observedAt: z.number().int().positive(),
  resetAt: z.number().int().positive().max(8_640_000_000_000_000),
}).strict();
export type NativeQuotaAlert = z.infer<typeof alertSchema>;

const stateSchema = z.object({
  version: z.literal(1),
  reports: z.array(nativeQuotaReportSchema).max(32),
  failures: z.array(nativeQuotaTargetSchema.extend({
    at:z.number().int().positive(),
    error:nativeQuotaErrorSchema,
  }).strict()).max(32),
  alerts: z.array(alertSchema),
}).strict();

type State = z.infer<typeof stateSchema>;
type Options = {
  storage?: {load:()=>Promise<unknown>;save:(state:State)=>Promise<void>};
  canCollect?: () => boolean;
  onThresholds?: (events:NativeQuotaAlert[], signal:AbortSignal) => void;
  /** Once for every new reason of an executor. */
  onFailure?: (event:{executorId:string; reason:NativeQuotaReason}) => void;
};

const key = ({hostId, executorId, accountId}:NativeQuotaTarget) => JSON.stringify([hostId, executorId, accountId]);
export const quotaGroupId = (group:string) => createHash('sha256').update(group).digest('hex').slice(0,16);

export class NativeQuota {
  private state: State = {version:1,reports:[],failures:[],alerts:[]};
  private readonly retryAfter = new Map<string, number>();
  /** In memory only, so the saved state stays readable for older versions. */
  private readonly reasons = new Map<string, NativeQuotaReason>();
  private readonly inFlight = new Map<string, Promise<boolean>>();
  private readonly hostTail = new Map<string, Promise<void>>();
  private readonly lifetime = new AbortController();
  private writeTail = Promise.resolve();
  private loadFailed = false;
  private saveFailed = false;
  private storageFailedAt: number | undefined;

  constructor(
    private readonly targets: () => Promise<NativeQuotaCandidate[]>,
    private readonly collect: (target: NativeQuotaTarget, signal?:AbortSignal) => Promise<unknown>,
    private readonly now: () => number = Date.now,
    private readonly onChange: () => void = () => {},
    private readonly options: Options = {},
  ) {}

  async initialize() {
    try {
      const raw = await this.options.storage?.load();
      const stored = stateSchema.safeParse(raw);
      this.loadFailed = raw != null && !stored.success;
      if (stored.success) this.state = stored.data;
    } catch {
      this.loadFailed = true;
    }
    if (this.loadFailed) this.storageFailedAt ??= this.now();
    else if (!this.saveFailed) this.storageFailedAt = undefined;
  }

  async inventory() {
    const targets = await this.targets();
    const current = new Set(targets.map(key));
    for (const id of this.retryAfter.keys()) if (!current.has(id)) this.retryAfter.delete(id);
    for (const id of this.reasons.keys()) if (!current.has(id)) this.reasons.delete(id);
    return targets;
  }

  statusAccount(candidates: NativeQuotaCandidate[]) {
    // A reading taken before its machine was known as unsupported still counts, its failures do not.
    const current = new Set(candidates.map(key));
    const readable = new Set(candidates.filter(candidate => !candidate.unsupported).map(key));
    const now = this.now();
    const report = this.state.reports.filter(entry => current.has(key(entry)) && entry.observedAt <= now)
      .reduce<(typeof this.state.reports)[number] | undefined>(
        (latest, entry) => !latest || entry.observedAt > latest.observedAt ? entry : latest, undefined,
      );
    // A failure counts only after the last measurement: another worker may have measured the account since.
    const failures = this.state.failures.filter(entry => readable.has(key(entry)) && entry.at <= now
      && (!report || entry.at > report.observedAt || (entry.at === report.observedAt && key(entry) === key(report))));
    const failure = failures.reduce<(typeof failures)[number] | undefined>(
      (latest, entry) => !latest || entry.at >= latest.at ? entry : latest, undefined,
    );
    const storageFailed = current.size > 0 && (this.loadFailed || this.saveFailed);
    const quota = report ? {observedAt:report.observedAt, rows:report.rows} : null;
    const unsupported = current.size > 0 && readable.size === 0;
    const error = storageFailed ? 'storage-unavailable' as const :
      unsupported ? 'collection-failed' as const : failure?.error ?? null;
    const reason = error !== 'collection-failed' ? undefined :
      unsupported ? 'unsupported-machine' as const : failure && this.reasons.get(key(failure));
    return {
      quota,
      status: {
        observedAt:quota?.observedAt ?? null,
        stale:!quota || quota.observedAt + nativeQuotaMaxAgeMs <= now || quota.rows.some(row=>row.resetAt <= now),
        error,
        ...(reason ? {reason} : {}),
      },
      failedSince:storageFailed ? this.storageFailedAt
        : failures.length ? Math.min(...failures.map(entry => entry.at)) : undefined,
    };
  }

  readAccount(candidates: NativeQuotaCandidate[]) {
    const {quota} = this.statusAccount(candidates);
    const now = this.now();
    if (!quota || quota.observedAt + nativeQuotaMaxAgeMs <= now) return null;
    const rows = quota.rows.filter(row => row.resetAt > now);
    return rows.length ? {...quota,rows} : null;
  }

  /** The latest measurement of an account from any of its executors, however old it is. */
  latest(accountId: string): NativeQuotaView | undefined {
    const now = this.now();
    return this.state.reports.filter(report => report.accountId === accountId && report.observedAt <= now)
      .reduce<State['reports'][number] | undefined>((latest, report) => !latest || report.observedAt > latest.observedAt ? report : latest, undefined);
  }

  recentAlerts(candidates: NativeQuotaTarget[]) {
    const accounts = new Set(candidates.map(target => target.accountId));
    const now = this.now();
    return this.state.alerts.filter(event=>accounts.has(event.accountId) && event.observedAt <= now && event.resetAt > now)
      .sort((a,b)=>a.observedAt-b.observedAt).slice(-100);
  }

  close() {
    this.lifetime.abort();
  }

  async run(intervalMs: () => number, signal: AbortSignal, onError: () => void) {
    const stop = () => this.close();
    if (signal.aborted) return stop();
    signal.addEventListener('abort',stop,{once:true});
    const lifetime = this.lifetime.signal;
    try {
      while (!lifetime.aborted) {
        const started = performance.now();
        try {
          await this.untilClosed(()=>this.tick());
        } catch {
          if (!lifetime.aborted) onError();
        }
        try {
          await delay(Math.max(1000, intervalMs() - (performance.now() - started)), undefined, {signal:lifetime});
        } catch (error) {
          if (!lifetime.aborted) throw error;
        }
      }
    } finally {
      signal.removeEventListener('abort',stop);
    }
  }

  private async tick() {
    if (this.loadFailed) await this.initialize();
    if (this.loadFailed) throw Error('Native quota storage unavailable.');
    await this.refreshAll();
  }

  private async untilClosed(work: () => Promise<void>) {
    const signal = this.lifetime.signal;
    if (signal.aborted) return;
    let stop = () => {};
    const cancelled = new Promise<void>(resolve=>{stop=resolve;});
    signal.addEventListener('abort',stop,{once:true});
    try {
      await Promise.race([work(),cancelled]);
    } finally {
      signal.removeEventListener('abort',stop);
    }
  }

  async refreshAll() {
    if (!this.canCollect()) return;
    const grouped = new Map<string, NativeQuotaCandidate[]>();
    for (const target of await this.inventory()) {
      const candidates = grouped.get(target.accountId) ?? [];
      candidates.push(target);
      grouped.set(target.accountId,candidates);
    }
    const results = await Promise.allSettled([...grouped.values()].map(candidates=>this.refreshAccount(candidates,true)));
    if (results.some(result=>result.status==='rejected')) throw Error('Native quota refresh could not be saved.');
  }

  async refreshAccount(all: NativeQuotaCandidate[], force = false) {
    if (!this.canCollect()) return;
    // The executors that take chats come first; the others are asked only if those give nothing.
    const candidates = all.filter(candidate => !candidate.unsupported).sort((a,b) => Number(a.paused ?? false) - Number(b.paused ?? false));
    if (!force && !this.statusAccount(candidates).status.stale) return;
    const source = this.statusAccount(candidates).quota?.observedAt;
    const preferred = this.state.reports.find(report => report.observedAt === source &&
      candidates.some(candidate=>key(report)===key(candidate)));
    const ordered = preferred
      ? [preferred,...candidates.filter(candidate=>key(candidate)!==key(preferred))]
      : candidates;
    for (const candidate of ordered) {
      if (!this.canCollect()) return;
      if (await this.refresh(candidate)) return;
    }
  }

  private canCollect() {
    return !this.loadFailed && !this.lifetime.signal.aborted && (this.options.canCollect?.() ?? true);
  }

  private refresh(target: NativeQuotaTarget): Promise<boolean> {
    const signal = this.lifetime.signal;
    const id = key(target);
    const existing = this.inFlight.get(id);
    if (existing) return existing;
    const previous = this.hostTail.get(target.hostId) ?? Promise.resolve();
    const work = previous.then(async () => {
      if ((this.retryAfter.get(id) ?? 0) > this.now()) {
        const {status} = this.statusAccount([target]);
        return !status.stale && !status.error;
      }
      if (!(await this.inventory()).some(candidate => key(candidate) === id) || !this.canCollect()) return false;
      this.retryAfter.set(id, this.now() + retryDelay);
      const {hostId,executorId,accountId} = target;
      const binding = {hostId,executorId,accountId};
      let value: unknown;
      try {
        value = await withSignals([signal], own => this.collect(binding, own));
      } catch {
        if (!signal.aborted) await this.failed(binding);
        return false;
      }
      if (signal.aborted) return false;
      const answer = nativeQuotaAnswerSchema.safeParse(value);
      if (answer.success && 'failure' in answer.data) {
        await this.failed(binding,answer.data.failure);
        return false;
      }
      this.reasons.delete(id);
      const result = nativeQuotaReportSchema.safeParse(value);
      const at = this.now();
      if (!result.success || key(result.data) !== id || result.data.observedAt > at
          || at - result.data.observedAt >= nativeQuotaMaxAgeMs || result.data.rows.every(row=>row.resetAt<=at)) {
        await this.record(binding,'invalid-report');
        return false;
      }
      return this.record(binding,result.data);
    }).finally(() => {
      this.inFlight.delete(id);
    });
    const tail = work.then(()=>{},()=>{}).finally(()=>{
      if (this.hostTail.get(target.hostId) === tail) this.hostTail.delete(target.hostId);
    });
    this.inFlight.set(id,work);
    this.hostTail.set(target.hostId,tail);
    return work;
  }

  private async failed(target: NativeQuotaTarget, reason?: NativeQuotaReason) {
    const id = key(target);
    const changed = this.reasons.get(id) !== reason;
    if (reason) this.reasons.set(id,reason); else this.reasons.delete(id);
    if (reason && changed) this.options.onFailure?.({executorId:target.executorId,reason});
    // A repeated failure is not saved again, but its reason can be a new one.
    if (!await this.record(target,'collection-failed') && changed && !this.lifetime.signal.aborted) this.onChange();
  }

  /** Drops the saved data of accounts that are no longer registered. */
  retain(registered: () => Promise<ReadonlySet<string>>): Promise<void> {
    const write = this.writeTail.then(async () => {
      if (this.loadFailed) throw Error('Native quota storage unavailable.');
      const accounts = await registered();
      const known = (entry: {accountId:string}) => accounts.has(entry.accountId);
      const {reports,failures,alerts} = this.state;
      const next: State = {version:1,reports:reports.filter(known),failures:failures.filter(known),alerts:alerts.filter(known)};
      if (next.reports.length === reports.length && next.failures.length === failures.length && next.alerts.length === alerts.length) return;
      await this.options.storage?.save(next);
      this.state = next;
    });
    this.writeTail = write.then(()=>{},()=>{});
    return write;
  }

  private record(target: NativeQuotaTarget, result: State['reports'][number] | NativeQuotaError) {
    const write = this.writeTail.then(async () => {
      const signal = this.lifetime.signal;
      if (signal.aborted) return false;
      const current = new Set((await this.inventory()).map(key));
      const id = key(target);
      if (signal.aborted || !current.has(id)) return false;
      const now = this.now();
      const next: State = {
        version:1,
        reports:this.state.reports.filter(report=>current.has(key(report))),
        failures:this.state.failures.filter(failure=>current.has(key(failure)) && key(failure)!==id),
        alerts:this.state.alerts.filter(alert=>alert.resetAt>now),
      };
      const added: NativeQuotaAlert[] = [];
      if (typeof result === 'string') {
        const before = this.state.failures.find(failure=>key(failure)===id);
        if (before?.error === result) return false;
        // Another reason does not start a new failure, unless the account was measured in between.
        const continues = before && next.reports.every(report=>report.accountId!==target.accountId || report.observedAt<before.at);
        next.failures.push({...target,at:continues ? before.at : now,error:result});
      } else {
        const previous = next.reports.find(report=>key(report)===id);
        if (previous && previous.observedAt > result.observedAt) return true;
        if (previous?.observedAt === result.observedAt) return !this.state.failures.some(failure=>key(failure)===id);
        next.reports = next.reports.filter(report=>key(report)!==id);
        next.reports.push(result);
        const isCurrent = next.reports.every(report=>report.accountId!==target.accountId || report===result
          || report.observedAt<result.observedAt || report.observedAt>now);
        const known = new Set(next.alerts.map(alert=>alert.id));
        for (const row of isCurrent ? result.rows : []) {
          if (row.resetAt <= now) continue;
          for (const threshold of thresholds) {
            if (100 - row.remainingPercent < threshold) continue;
            const alertId = createHash('sha256')
              .update(JSON.stringify([target.accountId,row.group,row.window,row.resetAt,threshold])).digest('hex');
            if (known.has(alertId)) continue;
            added.push({id:alertId,accountId:target.accountId,groupId:quotaGroupId(row.group),window:row.window,
              threshold,observedAt:result.observedAt,resetAt:row.resetAt});
          }
        }
        next.alerts.push(...added);
      }
      try {
        await this.options.storage?.save(next);
      } catch {
        if (!this.saveFailed) {
          this.saveFailed = true;
          this.storageFailedAt ??= now;
          if (!signal.aborted) this.onChange();
        }
        throw Error('Native quota storage unavailable.');
      }
      this.saveFailed = false;
      this.storageFailedAt = undefined;
      // The store is authoritative for what was observed and deduplicated.
      // An in-flight write may finish after shutdown or executor removal. Keep
      // its committed history, but publish only while the same target is enrolled.
      this.state = next;
      if (signal.aborted) return false;
      const enrolled = (await this.inventory()).some(candidate=>key(candidate)===id);
      if (signal.aborted || !enrolled) return false;
      this.onChange();
      if (added.length) this.options.onThresholds?.(added,signal);
      return true;
    });
    this.writeTail = write.then(()=>{},()=>{});
    return write;
  }
}
