type Stage = 'access' | 'routing' | 'queue' | 'guard' | 'headers' | 'body' | 'validate' | 'shared' | 'delivery';
type Failure = 'too-large' | 'partial' | 'invalid' | 'empty' | 'incomplete' | 'transport' | 'timeout' |
  'backoff' | 'canceled' | 'expired' | 'policy' | 'upstream' | 'unavailable';

/** A single bounded record per catalog request. Never accept arbitrary attributes or error strings. */
export class CatalogTrace {
  private readonly start = performance.now();
  private since = this.start;
  private stage: Stage = 'access';
  private readonly ms: Partial<Record<Stage, number>> = {};
  cache: 'none' | 'miss' | 'joined' | 'hit' | 'bypass' | 'backoff' = 'none';
  ageMs?: number;
  bytes?: number;
  remainingMs?: number;
  failure?: Failure;

  constructor(readonly arrival: number) {}

  mark(next: Stage) {
    const now = performance.now();
    this.ms[this.stage] = (this.ms[this.stage] ?? 0) + Math.round(now - this.since);
    this.since = now;
    this.stage = next;
  }

  finish(status: number) {
    this.mark(this.stage);
    const failure = status === 499 ? 'canceled' : status === 401 || status === 403 ? 'policy' :
      this.failure ?? (status >= 400 ? 'unavailable' : null);
    return {status, failure, stage: this.stage, durationMs: Math.round(this.since - this.start),
      stageMs: {...this.ms}, dispatchBudgetMs: this.remainingMs, cache: this.cache,
      ageMs: this.ageMs, bytes: this.bytes};
  }
}

export type CatalogDiagnostic = ReturnType<CatalogTrace['finish']>;
