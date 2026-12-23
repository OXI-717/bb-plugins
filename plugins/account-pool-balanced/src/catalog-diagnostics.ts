import { createHash } from 'node:crypto';
import type { GuardLink } from './guard-network.js';
import type { GuardObservation } from './vpn-policy.js';

type Stage = 'access' | 'routing' | 'queue' | 'guard' | 'headers' | 'body' | 'validate' | 'shared' | 'delivery';
type Failure = 'too-large' | 'partial' | 'invalid' | 'empty' | 'incomplete' | 'transport' | 'timeout' |
  'backoff' | 'canceled' | 'expired' | 'policy' | 'project-restricted' | 'upstream' | 'unavailable';

/** Why this read asked Guard. */
type GuardPhase = 'entry' | 'dispatch' | 'response';
const MAX_GUARD_CHECKS = 6;
const SLOW_MS = 1000, LAG_TICK_MS = 250;

/**
 * Lets an operator match a gateway log line to this read. Only a gateway-generated value of
 * exactly 32 lowercase hex characters counts, and only the start of its SHA-256 is kept.
 * It is an unverified label: nothing is decided by it and it is never sent upstream.
 */
export function gatewayLabel(headers: Headers): string | undefined {
  const id = headers.get('x-request-id');
  return id && /^[0-9a-f]{32}$/.test(id) ? createHash('sha256').update(id).digest('hex').slice(0, 16) : undefined;
}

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

  private readonly guards: {phase: GuardPhase; at: number; link?: GuardLink; result?: GuardObservation}[] = [];
  private tick = this.start;
  private lag = 0;
  private lagTimer?: ReturnType<typeof setInterval>;

  constructor(readonly arrival: number, private readonly gateway?: string) {}

  /** Measures event-loop delay until the returned function is called. */
  watchLoop(): () => void {
    this.tick = performance.now();
    this.lagTimer = setInterval(() => this.measureLag(), LAG_TICK_MS);
    this.lagTimer.unref?.();
    return () => { clearInterval(this.lagTimer); this.measureLag(); };
  }

  private measureLag() {
    const now = performance.now();
    this.lag = Math.max(this.lag, now - this.tick - LAG_TICK_MS);
    this.tick = now;
  }

  /** Records which shared Guard check one wait depended on. */
  guard(phase: GuardPhase) {
    const row: (typeof this.guards)[number] = {phase, at: performance.now()};
    if (this.guards.length < MAX_GUARD_CHECKS) this.guards.push(row);
    return {link: (value: GuardLink) => { row.link = value; }, observe: (value: GuardObservation) => { row.result = value; }};
  }

  /** A wait that is still pending names the attempt and stage it was left in. */
  private guardWaits() {
    return this.guards.flatMap(({phase, at, link, result}) => !link ? [] : [{phase, checkId: link.checkId, joined: link.joined,
      ageMs: Math.round(link.ageMs), atMs: Math.round(at - this.start),
      waitMs: Math.round(result?.durationMs ?? this.since - at), outcome: result?.outcome ?? 'pending',
      ...(result ? {} : link.progress())}]);
  }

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
    const durationMs = Math.round(this.since - this.start);
    return {status, failure, stage: this.stage, durationMs, arrivedAt: this.arrival, gateway: this.gateway,
      ...(failure || durationMs >= SLOW_MS ? {loopLagMs: Math.round(this.lag), guard: this.guardWaits()} : {}),
      stageMs: {...this.ms}, dispatchBudgetMs: this.remainingMs, cache: this.cache,
      scope: this.scope, policyReason: this.policyReason, bypassReason: this.bypassReason,
      ageMs: this.ageMs, bytes: this.bytes, sentBytes: status === 200 ? this.sentBytes : undefined};
  }
}

export type CatalogDiagnostic = ReturnType<CatalogTrace['finish']>;
