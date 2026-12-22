type Stage = 'access' | 'routing' | 'queue' | 'guard' | 'headers' | 'body' | 'validate' | 'shared' | 'delivery';
type Failure = 'too-large' | 'partial' | 'invalid' | 'empty' | 'incomplete' | 'transport' | 'timeout' |
  'backoff' | 'canceled' | 'expired' | 'policy' | 'project-restricted' | 'upstream' | 'unavailable';

/** A single bounded record per catalog request. Never accept arbitrary attributes or error strings. */
export class CatalogTrace {
  private readonly start = performance.now();
  private since = this.start;
  private stage: Stage = 'access';
  private readonly ms: Partial<Record<Stage, number>> = {};
  cache: 'none' | 'miss' | 'joined' | 'hit' | 'bypass' | 'backoff' = 'none';
  bypassReason?: 'no-store' | 'no-cache' | 'vary' | 'expires' | 'invalid-age' | 'expired' | 'id-list' | 'missing-window';
  scope?: 'host' | 'project' | 'thread' | 'delegated';
  policyReason?: 'project' | 'schedule' | 'purpose' | 'unavailable';
  gzip = false;
  sentBytes?: number;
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

  refused(code: string | null) {
    switch (code) {
      case 'POOL_PROJECT_RESTRICTED': this.policyReason = 'project'; break;
      case 'POOL_SCHEDULE_RESTRICTED': this.policyReason = 'schedule'; break;
      case 'POOL_ACCOUNT_POLICY': this.policyReason = 'purpose'; break;
      case 'POOL_ACCOUNT_UNAVAILABLE': this.policyReason = 'unavailable'; break;
    }
  }

  finish(status: number) {
    this.mark(this.stage);
    const failure = status === 499 ? 'canceled' : this.failure === 'upstream' ? 'upstream' :
      status === 403 && this.policyReason === 'project' ? 'project-restricted' :
      status === 401 || status === 403 ? 'policy' :
      this.failure ?? (status >= 400 ? 'unavailable' : null);
    return {status, failure, stage: this.stage, durationMs: Math.round(this.since - this.start),
      stageMs: {...this.ms}, dispatchBudgetMs: this.remainingMs, cache: this.cache,
      scope: this.scope, policyReason: this.policyReason, bypassReason: this.bypassReason,
      ageMs: this.ageMs, bytes: this.bytes, sentBytes: status === 200 ? this.sentBytes : undefined};
  }
}

export type CatalogDiagnostic = ReturnType<CatalogTrace['finish']>;
