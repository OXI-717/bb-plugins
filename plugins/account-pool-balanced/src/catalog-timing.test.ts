import { constants } from 'node:perf_hooks';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CatalogTrace, type CatalogTimeline } from './catalog-diagnostics.js';
import { startCatalogTiming } from './catalog-timing.js';
import { observeGc, type GcPause } from './loop-delay.js';

const PREFIX = 'Account Pooler catalog timing ';
const {NODE_PERFORMANCE_GC_MINOR: MINOR, NODE_PERFORMANCE_GC_MAJOR: MAJOR,
  NODE_PERFORMANCE_GC_INCREMENTAL: INCREMENTAL, NODE_PERFORMANCE_GC_WEAKCB: WEAK} = constants;
const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture() {
  const lines: string[] = [], settling: Array<() => void> = [], canceled = vi.fn(), disconnect = vi.fn();
  let now = 0, report = (_pause: GcPause) => {};
  const timing = startCatalogTiming(line => lines.push(line), {
    now: () => now,
    observeGc: callback => { report = callback; return disconnect; },
    settle: callback => {
      settling.push(callback);
      return () => { settling.splice(settling.indexOf(callback), 1); canceled(); };
    },
  });
  return {
    ...timing, lines, settling, canceled, disconnect,
    gc: (kind: number, from: number, to: number) => report({kind, start: from, ms: to - from}),
    settle: () => { for (const callback of settling.splice(0)) callback(); },
    advance: (ms: number) => { now += ms; },
    last: () => JSON.parse(lines.at(-1)!.slice(PREFIX.length)),
  };
}
const read = (extra: Partial<CatalogTimeline> = {}): CatalogTimeline => ({
  arrivedAt: 1900000000000, status: 200, start: 1000, end: 4400,
  points: [
    {at: 1000, name: 'access'}, {at: 1010, name: 'routing'}, {at: 1100, name: 'headers'}, {at: 2000, name: 'body'},
    {at: 2100, name: 'validate'}, {at: 2200, name: 'delivery.prepare'}, {at: 2210, name: 'delivery.gzip'},
    {at: 4200, name: 'delivery.prepare'}, {at: 4205, name: 'delivery.guard'}, {at: 4300, name: 'delivery.policy'},
    {at: 4310, name: 'delivery.handover'},
  ], ...extra,
});

describe('catalog timing line', () => {
  it('splits delivery and counts every pause once, inside its real stage and inside the read', () => {
    const f = fixture();
    f.gc(MAJOR, 400, 900);          // Before the read.
    f.gc(MINOR, 990, 1006);         // Reaches 6 ms into it.
    f.gc(MAJOR, 1980, 2050);        // 20 ms of headers, 50 ms of body.
    f.gc(INCREMENTAL, 2040, 2055);  // Overlaps the one above: 5 ms more.
    f.gc(WEAK, 2045, 2050);         // Fully inside.
    f.gc(MAJOR, 2300, 4100);        // While the shared gzip was awaited.
    f.gc(MINOR, 2400, 2500);        // Reported inside the one above. Adds nothing.
    f.gc(MINOR, 4390, 4500);        // 10 ms of it before the end.
    f.gc(MAJOR, 4400, 4600);        // Starts at the very end.
    f.record(read({stall: {from: 2250, to: 4150}, compression: 'late'}));
    f.settle();
    expect(f.lines[0]!.startsWith(PREFIX)).toBe(true);
    expect(f.last()).toEqual({
      arrivedAt: 1900000000000, totalMs: 3400, status: 200, endedIn: 'delivery.handover',
      delivery: {prepare: 15, gzip: 1990, guard: 95, policy: 10, handover: 90}, gzip: 'late',
      loop: {atMs: 1250, ms: 1900, gcMs: 1800},
      gc: {
        count: 7, ms: 6 + 75 + 1800 + 10, during: {access: 6, headers: 20, body: 55, 'delivery.gzip': 1800, 'delivery.handover': 10},
        longest: [
          {n: 6, kind: 'major', atMs: 1300, ms: 1800}, {n: 7, kind: 'minor', atMs: 1400, ms: 100},
          {n: 3, kind: 'major', atMs: 980, ms: 70}, {n: 4, kind: 'incremental', atMs: 1040, ms: 15},
        ],
      },
    });
    const {delivery, gc, totalMs} = f.last();
    expect(Object.values<number>(gc.during).reduce((a, b) => a + b)).toBe(gc.ms);
    expect(Object.values<number>(delivery).reduce((a, b) => a + b)).toBe(totalMs - 1200);
  });

  it('includes a pause reported after the read ended, in any order, and writes each read once', () => {
    const f = fixture();
    f.record(read());
    expect(f.lines).toEqual([]);
    f.gc(MAJOR, 3000, 3500);
    f.gc(MINOR, 2020, 2030);
    f.settle();
    expect(f.last().gc).toMatchObject({count: 2, ms: 510, during: {body: 10, 'delivery.gzip': 500}});
    f.gc(MAJOR, 3600, 3700);
    f.settle();
    expect(f.lines).toHaveLength(1);
    // The same pause keeps its number in the line of another read.
    f.record(read({start: 2900, points: [{at: 2900, name: 'shared'}]}));
    f.settle();
    expect(f.last().gc.longest).toEqual([{n: 1, kind: 'major', atMs: 100, ms: 500}, {n: 3, kind: 'major', atMs: 700, ms: 100}]);
    expect(f.last()).not.toHaveProperty('delivery');
  });

  it('ignores damaged entries and names unknown kinds without their number', () => {
    const f = fixture();
    for (const [start, ms] of [[NaN, 5], [2000, NaN], [2000, -5], [2000, 0], [Infinity, 5]]) f.gc(MAJOR, start!, start! + ms!);
    f.gc(77, 2000, 2004);
    f.record(read());
    f.settle();
    expect(f.last().gc).toEqual({count: 1, ms: 4, during: {body: 4}, longest: [{n: 1, kind: 'other', atMs: 1000, ms: 4}]});
  });

  it('says that nothing is known about collection when it cannot be observed', () => {
    const lines: string[] = [];
    const timing = startCatalogTiming(line => lines.push(line), {
      now: () => 0, observeGc: () => { throw Error('synthetic'); }, settle: callback => { queueMicrotask(callback); return () => {}; },
    });
    timing.record(read({stall: {from: 2250, to: 4150}}));
    return Promise.resolve().then(() => {
      const line = JSON.parse(lines[0]!.slice(PREFIX.length));
      expect(line).not.toHaveProperty('gc');
      expect(line.loop).toEqual({atMs: 1250, ms: 1900});
      timing.stop();
    });
  });

  it('writes slow reads only, at most four in any minute, and counts the rest', () => {
    const f = fixture();
    f.record(read({end: 1999}));
    f.settle();
    expect(f.lines).toEqual([]);
    for (let i = 0; i < 500; i++) f.record(read({end: 2000}));
    // The limit holds before anything waits, so only four timers can exist.
    expect(f.settling).toHaveLength(4);
    f.settle();
    expect(f.lines).toHaveLength(4);
    expect(JSON.parse(f.lines[0]!.slice(PREFIX.length)).suppressed).toBe(496);
    f.advance(59_999);
    f.record(read());
    expect(f.settling).toHaveLength(0);
    f.advance(1);
    f.record(read());
    f.record(read());
    f.settle();
    expect(f.lines).toHaveLength(6);
    expect(JSON.parse(f.lines[4]!.slice(PREFIX.length)).suppressed).toBe(1);
    expect(f.last()).not.toHaveProperty('suppressed');
  });

  it('keeps a fixed number of pauses and says when some of a read are gone', () => {
    const f = fixture();
    for (let i = 0; i < 1100; i++) f.gc(MINOR, 1500 + i, 1500.5 + i);
    f.record(read());
    f.settle();
    expect(f.last()).toMatchObject({partial: true, gc: {count: 1024, ms: 512}});
    // The dropped ones ended before this read began.
    f.record(read({start: 1600, points: [{at: 1600, name: 'shared'}]}));
    f.settle();
    expect(f.last()).not.toHaveProperty('partial');
  });

  it('stays short and free of keys that other log readers use, whatever the read went through', () => {
    const f = fixture();
    const names = ['access', 'routing', 'queue', 'guard', 'headers', 'body', 'validate', 'shared', 'delivery.prepare',
      'delivery.gzip', 'delivery.guard', 'delivery.policy', 'delivery.handover', 'later'] as const;
    const long = 9_000_000_000;
    for (let i = 0; i < 1024; i++) f.gc(INCREMENTAL, 1000 + i * long, 1000 + (i + 0.9) * long);
    f.record(read({start: 1000, end: 1000 + 1024 * long, compression: 'skipped', stall: {from: 1000, to: 1000 + 1024 * long},
      points: names.map((name, i) => ({at: 1000 + i * 70 * long, name}))}));
    f.settle();
    expect(f.lines[0]!.length).toBeLessThan(1200);
    const keys = JSON.stringify(f.last()).match(/"[^"]+":/g)!.map(key => key.slice(1, -2));
    for (const key of ['durationMs', 'elapsedMs', 'stage', 'stageMs', 'message', 'msg', 'provider', 'providerId', 'method', 'path', 'url',
      'event', 'type', 'warning', 'err', 'errorMessage', 'requestId', 'gateway', 'failure']) expect(keys).not.toContain(key);
    expect(f.lines[0]!.startsWith('Account Pooler model catalog')).toBe(false);
  });

  it('stops for good: nothing pending, scheduled, observed or written afterwards', () => {
    const f = fixture();
    for (let i = 0; i < 3; i++) f.record(read());
    const late = [...f.settling];
    f.stop();
    f.stop();
    expect([f.canceled.mock.calls.length, f.settling.length]).toEqual([3, 0]);
    expect(f.disconnect).toHaveBeenCalled();
    for (const callback of late) callback();
    f.gc(MAJOR, 2000, 2100);
    f.record(read());
    expect([f.lines.length, f.settling.length]).toEqual([0, 0]);
  });

  it.each(['timer', 'first turn', 'second turn'] as const)('clears its real timers when stopped at the %s', async step => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate']});
    const lines: string[] = [];
    const timing = startCatalogTiming(line => lines.push(line));
    for (let i = 0; i < 50; i++) timing.record(read());
    expect(vi.getTimerCount()).toBe(4);
    if (step !== 'timer') vi.advanceTimersByTime(100);
    if (step === 'second turn') vi.advanceTimersToNextTimer();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    timing.stop();
    expect(vi.getTimerCount()).toBe(0);
    timing.record(read());
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(lines).toEqual([]);
  });

  it('never disturbs a read when logging, scheduling or closing fails', () => {
    const settling: Array<() => void> = [];
    const broken = startCatalogTiming(() => { throw Error('synthetic log'); }, {
      now: () => 0, observeGc: () => () => { throw Error('synthetic close'); }, settle: callback => { settling.push(callback); return () => {}; },
    });
    broken.record(read());
    expect(() => settling[0]!()).not.toThrow();
    expect(() => broken.stop()).not.toThrow();
    const unscheduled = startCatalogTiming(() => {}, {now: () => 0, observeGc: () => () => {}, settle: () => { throw Error('synthetic timer'); }});
    expect(() => unscheduled.record(read())).not.toThrow();
  });
});

describe('real garbage collection', () => {
  setFlagsFromString('--expose_gc');
  const collect = runInNewContext('gc') as () => void;
  setFlagsFromString('--no-expose_gc');

  it('reports a forced collection with its real bounds after the current turn', async () => {
    const pauses: GcPause[] = [];
    cleanups.push(observeGc(pause => pauses.push(pause)));
    const from = performance.now();
    collect();
    const to = performance.now();
    expect(pauses).toEqual([]);
    await vi.waitFor(() => expect(pauses.some(p => p.kind === MAJOR && p.start >= from && p.start + p.ms <= to)).toBe(true));
  });

  it('assigns a pause to the stage it happened in although the loop stalls again before it is delivered', async () => {
    const lines: string[] = [];
    const timing = startCatalogTiming(line => lines.push(line));
    cleanups.push(() => timing.stop());
    const trace = new CatalogTrace(1900000000000);
    trace.mark('body');
    collect();
    trace.mark('validate');
    trace.finish(200);
    const line = trace.timeline(200);
    // Make it a slow read without waiting: only its start moves back.
    timing.record({...line, start: line.start - 1000, points: [{...line.points[0]!, at: line.start - 1000}, ...line.points.slice(1)]});
    // The settle timer is overdue by now and runs before any pause has been delivered.
    const until = performance.now() + 150;
    while (performance.now() < until);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    const {gc} = JSON.parse(lines[0]!.slice(PREFIX.length));
    expect(gc.longest.some((pause: {kind: string}) => pause.kind === 'major')).toBe(true);
    expect(gc.during.body).toBeGreaterThan(0);
    expect(gc.during).not.toHaveProperty('validate');
  });
});

describe('catalog trace', () => {
  it('keeps the 0.4.154 catalog line: the same fields and stages, however the read was split', () => {
    let now = 5000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const run = (status: number, slow: boolean) => {
      const trace = new CatalogTrace(1900000000000, 'abababababababab');
      const stop = trace.watchLoop();
      for (const stage of ['routing', 'queue', 'guard', 'headers', 'body', 'validate', 'shared', 'delivery'] as const) { now += 10; trace.mark(stage); }
      for (const step of ['gzip', 'prepare', 'guard', 'policy', 'handover'] as const) { now += slow ? 300 : 3; trace.step(step); }
      trace.compression = 'late';
      trace.sentBytes = 7;
      now += 1;
      stop();
      return JSON.parse(JSON.stringify(trace.finish(status)));
    };
    const base = {stage: 'delivery', arrivedAt: 1900000000000, gateway: 'abababababababab', cache: 'none',
      stageMs: {access: 10, routing: 10, queue: 10, guard: 10, headers: 10, body: 10, validate: 10, shared: 10, delivery: 16}};
    expect(run(200, false)).toEqual({...base, status: 200, failure: null, durationMs: 96, sentBytes: 7});
    expect(run(200, true)).toEqual({...base, status: 200, failure: null, durationMs: 1581, sentBytes: 7,
      stageMs: {...base.stageMs, delivery: 1501}, loopLagMs: 1331, guard: []});
    expect(run(406, false)).toEqual({...base, status: 406, failure: 'unavailable', durationMs: 96, loopLagMs: 0, guard: []});
  });

  it('bounds the timeline, merges repeated points and stays closed after the read', () => {
    const trace = new CatalogTrace(0);
    trace.step('gzip');
    trace.mark('access');
    for (let i = 0; i < 100; i++) { trace.mark('queue'); trace.mark('queue'); trace.mark('guard'); }
    trace.finish(200);
    const {points} = trace.timeline(200);
    expect(points).toHaveLength(40);
    expect(points.slice(0, 4).map(p => p.name)).toEqual(['access', 'queue', 'guard', 'queue']);
    expect(points.at(-1)!.name).toBe('later');
    // A shared download goes on after the read that started it has left.
    const leader = new CatalogTrace(0);
    leader.mark('headers');
    leader.finish(499);
    const before = JSON.stringify(leader.timeline(499));
    leader.mark('body');
    leader.mark('delivery');
    leader.step('gzip');
    expect(leader.timeline(499).points.map(p => p.name)).toEqual(['access', 'headers']);
    expect(JSON.stringify(leader.timeline(499))).toBe(before);
    // So do the last checks of an answer that nobody waits for.
    const abandoned = new CatalogTrace(0);
    abandoned.mark('delivery');
    abandoned.step('gzip');
    abandoned.finish(499);
    abandoned.step('guard');
    expect(abandoned.timeline(499).points.map(p => p.name)).toEqual(['access', 'delivery.prepare', 'delivery.gzip']);
  });

  it('places the longest loop stall where the overdue timer waited', () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
    const trace = new CatalogTrace(0);
    const stop = trace.watchLoop();
    const tick = (at: number) => { now = at; vi.advanceTimersByTime(250); };
    tick(250);
    tick(700);     // Due at 500: 200 ms late.
    tick(3950);    // Due at 950: 3000 ms late.
    tick(4300);    // Due at 4200: 100 ms late.
    now = 4400;
    stop();
    expect(trace.finish(200)).toMatchObject({loopLagMs: 3000});
    expect(trace.timeline(200).stall).toEqual({from: 950, to: 3950});
    expect(vi.getTimerCount()).toBe(0);
  });
});
