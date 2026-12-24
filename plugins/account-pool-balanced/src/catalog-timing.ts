import { constants, performance } from 'node:perf_hooks';
import type { CatalogTimeline } from './catalog-diagnostics.js';
import { observeGc, type GcPause } from './loop-delay.js';

// Never let this start like the catalog line. Its readers know every field of that one.
const PREFIX = 'Account Pooler catalog timing ';
const SLOW_MS = 1000;
/** BB appends plugin log lines synchronously, so a slow minute must not add many. */
const MAX_LINES = 4, LINE_WINDOW_MS = 60_000;
const MAX_PAUSES = 1024, MAX_LISTED = 4;
/** Node reports a pause in a later event-loop turn, possibly after the read has ended. */
const SETTLE_MS = 100;

const KINDS: Record<number, string> = {
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
};

interface Span { from: number; to: number }
/** `n` tells the same pause apart from a similar one when several reads list it. */
interface Pause extends Span { n: number; kind: string }

export interface CatalogTimingSources {
  now(): number;
  observeGc(callback: (pause: GcPause) => void): () => void;
  /** Calls back once every pause before this moment has been reported. */
  settle(callback: () => void): () => void;
}
const defaults: CatalogTimingSources = {
  now: () => performance.now(),
  observeGc,
  settle(callback) {
    let turn: NodeJS.Immediate | undefined;
    // A timer can run first after a long stall. Pauses arrive in the two turns after it.
    const timer = setTimeout(() => { turn = setImmediate(() => { turn = setImmediate(callback); }); }, SETTLE_MS);
    timer.unref();
    return () => {
      clearTimeout(timer);
      clearImmediate(turn);
    };
  },
};

/** Overlapping pauses become one, so no millisecond counts twice. */
function merge(pauses: readonly Span[]): Span[] {
  const merged: Span[] = [];
  for (const {from, to} of [...pauses].sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else merged.push({from, to});
  }
  return merged;
}
/** How much of the spans, which do not overlap each other, lies between two moments. */
const overlap = (spans: readonly Span[], from: number, to: number) =>
  spans.reduce((sum, span) => sum + Math.max(0, Math.min(span.to, to) - Math.max(span.from, from)), 0);

/**
 * Splits a read into its delivery steps and shows which stages garbage collection overlapped.
 * An overlap says that both happened at once, not that one caused the other.
 */
function describe(read: CatalogTimeline, pauses: readonly Pause[], observed: boolean) {
  const {start, end, points, stall} = read;
  const inside = pauses.filter(pause => overlap([pause], start, end) > 0), gc = merge(inside);
  const delivery = new Map<string, number>(), during = new Map<string, number>();
  for (const [index, {at, name}] of points.entries()) {
    const until = points[index + 1]?.at ?? end;
    during.set(name, (during.get(name) ?? 0) + overlap(gc, at, until));
    const step = /^delivery\.(.+)$/.exec(name)?.[1];
    if (step) delivery.set(step, (delivery.get(step) ?? 0) + until - at);
  }
  const rounded = (values: Map<string, number>, least = 0) => Object.fromEntries(
    [...values].map(([name, ms]) => [name, Math.round(ms)] as const).filter(([, ms]) => ms >= least));
  return {
    arrivedAt: read.arrivedAt, totalMs: Math.round(end - start), status: read.status, endedIn: points.at(-1)!.name,
    ...(delivery.size ? {delivery: rounded(delivery)} : {}), gzip: read.compression,
    ...(stall ? {loop: {atMs: Math.round(stall.from - start), ms: Math.round(stall.to - stall.from),
      ...(observed ? {gcMs: Math.round(overlap(gc, stall.from, stall.to))} : {})}} : {}),
    // Without an observer nothing is known. Do not report that as no pauses.
    ...(observed ? {gc: {
      count: inside.length, ms: Math.round(overlap(gc, start, end)), during: rounded(during, 1),
      longest: inside.map(({n, kind, from, to}) => ({n, kind, from: Math.max(from, start), to: Math.min(to, end)}))
        .sort((a, b) => b.to - b.from - (a.to - a.from)).slice(0, MAX_LISTED)
        .map(({n, kind, from, to}) => ({n, kind, atMs: Math.round(from - start), ms: Math.round(to - from)})),
    }} : {}),
  };
}

/**
 * One bounded line for each of the first slow catalog reads in a minute. Diagnostics must never
 * interrupt a read, plugin start or disposal.
 */
export function startCatalogTiming(log: (line: string) => void, sources = defaults) {
  const pauses: Pause[] = [];
  const written: number[] = [];
  const pending = new Set<() => void>();
  let count = 0, droppedTo = -Infinity, suppressed = 0, stopped = false;
  let disconnect: (() => void) | undefined;
  const contained = (action: () => void) => { try { action(); } catch { /* Diagnostic only. */ } };
  contained(() => {
    disconnect = sources.observeGc(({kind, start, ms}) => {
      if (stopped || !Number.isFinite(start) || !(ms > 0)) return;
      pauses.push({n: ++count, kind: KINDS[kind] ?? 'other', from: start, to: start + ms});
      if (pauses.length > MAX_PAUSES) droppedTo = Math.max(droppedTo, pauses.shift()!.to);
    });
  });
  return {
    record(read: CatalogTimeline) {
      if (stopped || read.end - read.start < SLOW_MS) return;
      contained(() => {
        const now = sources.now();
        while (written.length && now - written[0]! >= LINE_WINDOW_MS) written.shift();
        if (written.length >= MAX_LINES) {
          suppressed++;
          return;
        }
        written.push(now);
        const cancel = sources.settle(() => contained(() => {
          pending.delete(cancel);
          if (stopped) return;
          const skipped = suppressed;
          suppressed = 0;
          log(PREFIX + JSON.stringify({...describe(read, pauses, disconnect !== undefined),
            ...(droppedTo > read.start ? {partial: true} : {}), ...(skipped ? {suppressed: skipped} : {})}));
        }));
        pending.add(cancel);
      });
    },
    stop() {
      stopped = true;
      contained(() => disconnect?.());
      for (const cancel of pending) contained(cancel);
      pending.clear();
      pauses.length = 0;
    },
  };
}
