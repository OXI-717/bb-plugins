import { createHook } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CatalogTrace } from './catalog-diagnostics.js';
import { CodexModels, type CatalogReader } from './codex-models.js';

const catalog = (instructions: string) => JSON.stringify({models: [{
  slug: 'sample', display_name: 'Sample', context_window: 64_000, max_context_window: 128_000,
  visibility: 'list', supported_in_api: true, priority: 1, supported_reasoning_levels: [],
  base_instructions: instructions, shell_type: 'unified_exec',
  truncation_policy: {mode: 'tokens', limit: 10_000}, support_verbosity: true, experimental_supported_tools: [],
}]});
const wire = catalog('instruction '.repeat(6000)), small = catalog('short');
const either: CatalogReader = {gzip: true, plain: true, background: false};
/** It refused plain JSON. */
const gzipOnly: CatalogReader = {...either, plain: false};
/** Its header says nothing clear about plain JSON. */
const unclear: CatalogReader = {...either, plain: undefined};

let now = 0;
beforeEach(() => {
  now = 0;
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
});
afterEach(() => { vi.useRealTimers(); });
const turn = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const pass = async (ms: number) => {
  now += ms;
  await vi.advanceTimersByTimeAsync(ms);
  await turn();
};

/** Each compression ends only when the test says so. */
function fixture(headers: Record<string, string> = {'cache-control': 'no-store'}, body = wire) {
  const jobs: Array<{finish: (result?: Uint8Array<ArrayBuffer>) => void; fail: () => void}> = [];
  const encode = vi.fn((body: Uint8Array) => new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    jobs.push({finish: result => resolve(result ?? new Uint8Array(gzipSync(body))), fail: () => reject(Error('synthetic'))});
  }));
  const models = new CodexModels(() => now, encode);
  const send = vi.fn(async () => new Response(body, {headers: {'content-type': 'application/json', ...headers}}));
  /** `spentMs` have passed since this reader arrived. */
  const read = (key: string, reader = either, spentMs = 0) => {
    const trace = new CatalogTrace(now - spentMs), gone = new AbortController();
    const {response, accept, close} = models.read('account', key, gone.signal, new AbortController(), trace, send, reader)!;
    let settled: 'waiting' | 'gzip' | 'plain' | 'refused' | 'failed' = 'waiting';
    const body = response.then(async value => {
      settled = trace.gzip ? 'gzip' : value.ok ? 'plain' : 'refused';
      const bytes = Buffer.from(await value.arrayBuffer());
      return (trace.gzip ? gunzipSync(bytes) : bytes).toString();
    });
    body.catch(() => { settled = 'failed'; });
    return {trace, response, body, close, state: () => settled, leave: () => gone.abort(), publish: () => accept(key)};
  };
  return {models, send, read, encode, jobs};
}

it('stops waiting for gzip when the reserve begins, while the same compression serves the others', async () => {
  const f = fixture();
  const flexible = f.read('one'), strict = f.read('one', gzipOnly), later = f.read('one', either, -1000), open = f.read('one', unclear);
  await turn();
  await pass(2499);
  expect([flexible, strict, later].map(r => r.state())).toEqual(['waiting', 'waiting', 'waiting']);
  await pass(1);
  expect([flexible, strict, later].map(r => r.state())).toEqual(['plain', 'waiting', 'waiting']);
  expect(flexible.trace.compression).toBe('late');
  // A reader that came a second later has a second more.
  await pass(999);
  expect([later, open].map(r => r.state())).toEqual(['waiting', 'waiting']);
  f.jobs[0]!.finish();
  await turn();
  expect([strict, later, open].map(r => [r.state(), r.trace.compression])).toEqual(Array(3).fill(['gzip', 'used']));
  expect(await Promise.all([flexible, strict, later, open].map(r => r.body))).toEqual(Array(4).fill(wire));
  expect([f.send.mock.calls.length, f.encode.mock.calls.length]).toEqual([1, 1]);
  for (const r of [flexible, strict, later, open]) r.close();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([[2499, 'waiting', 1], [2500, 'plain', 0], [4999, 'plain', 0], [9000, 'plain', 0]] as const)(
  'after %i ms of a read a flexible reader is %s and compressions started: %i', async (spentMs, state, started) => {
    const f = fixture();
    const reader = f.read('one', either, spentMs);
    await turn();
    expect([reader.state(), f.encode.mock.calls.length]).toEqual([state, started]);
    expect(reader.trace.compression).toBe(started ? undefined : 'skipped');
    for (const job of f.jobs) job.finish();
    expect(await reader.body).toBe(wire);
  });

it.each([['refuses plain JSON', gzipOnly], ['does not clearly accept it', unclear]] as const)(
  'compresses even in the last millisecond for a reader that %s', async (_name, kind) => {
    const f = fixture(), reader = f.read('one', kind, 4999);
    await turn();
    expect([reader.state(), f.encode.mock.calls.length]).toEqual(['waiting', 1]);
    f.jobs[0]!.finish();
    expect(await reader.body).toBe(wire);
    expect(reader.state()).toBe('gzip');
  });

it('gives a late reader a compression that is already finished, but no new one', async () => {
  const f = fixture({'cache-control': 'max-age=30'});
  const first = f.read('one');
  await turn();
  f.jobs[0]!.finish();
  expect(await first.body).toBe(wire);
  expect(first.publish()).toBe(true);
  first.close();
  const late = f.read('one', either, 4900);
  expect(await late.body).toBe(wire);
  expect([late.state(), late.trace.compression, late.trace.cache]).toEqual(['gzip', 'used', 'hit']);
  expect([f.send.mock.calls.length, f.encode.mock.calls.length]).toEqual([1, 1]);
});

it('lets only readers that refuse plain JSON wait for a compression place', async () => {
  const f = fixture();
  const busy = [f.read('one'), f.read('two')];
  await turn();
  const flexible = f.read('three'), strict = f.read('four', gzipOnly), twin = f.read('four', gzipOnly), leaving = f.read('five', gzipOnly);
  const open = f.read('three', unclear);
  await turn();
  expect([flexible, open].map(r => [r.state(), r.trace.compression])).toEqual([['plain', 'busy'], ['plain', 'busy']]);
  expect([strict, twin, leaving].map(r => r.state())).toEqual(['waiting', 'waiting', 'waiting']);
  leaving.leave();
  await turn();
  expect(leaving.state()).toBe('failed');
  expect(f.encode).toHaveBeenCalledTimes(2);
  f.jobs[0]!.finish();
  await turn();
  expect(f.encode).toHaveBeenCalledTimes(3);
  // The reader behind it finds the same compression running and passes its place on.
  f.jobs[1]!.finish();
  await turn();
  const next = f.read('six');
  await turn();
  expect(f.encode).toHaveBeenCalledTimes(4);
  expect([strict, twin].map(r => r.state())).toEqual(['waiting', 'waiting']);
  f.jobs[2]!.finish();
  f.jobs[3]!.finish();
  expect(await Promise.all([...busy, flexible, strict, twin, next].map(r => r.body))).toEqual(Array(6).fill(wire));
  expect([strict, twin, next].map(r => r.state())).toEqual(['gzip', 'gzip', 'gzip']);
  // Both places are free again.
  const again = [f.read('seven'), f.read('eight'), f.read('nine')];
  await turn();
  expect(f.encode).toHaveBeenCalledTimes(6);
  expect(again.map(r => r.state())).toEqual(['waiting', 'waiting', 'plain']);
  for (const job of f.jobs) job.finish();
  await Promise.all(again.map(r => r.body));
});

it('ends the wait of a reader that refuses plain JSON at its deadline and returns the place', async () => {
  const f = fixture();
  const busy = [f.read('one'), f.read('two')];
  await turn();
  const strict = f.read('three', gzipOnly);
  await turn();
  await pass(5000);
  expect(strict.state()).toBe('failed');
  await expect(strict.body).rejects.toMatchObject({code: 'POOL_QUEUE_TIMEOUT'});
  expect(busy.map(r => r.state())).toEqual(['plain', 'plain']);
  for (const job of f.jobs) job.finish();
  await turn();
  expect(f.encode).toHaveBeenCalledTimes(2);
  const next = [f.read('four'), f.read('five')];
  await turn();
  expect(f.encode).toHaveBeenCalledTimes(4);
  for (const job of f.jobs) job.finish();
  await Promise.all(next.map(r => r.body));
});

it('leaves one compression place to readers somebody waits for', async () => {
  const f = fixture();
  const background = {...either, background: true};
  const lists = [f.read('one', background), f.read('two', background)];
  await turn();
  expect(lists.map(r => [r.state(), r.trace.compression])).toEqual([['waiting', undefined], ['plain', 'busy']]);
  const session = f.read('three');
  await turn();
  expect([session.state(), f.encode.mock.calls.length]).toEqual(['waiting', 2]);
  for (const job of f.jobs) job.finish();
  expect(await Promise.all([...lists, session].map(r => r.body))).toEqual([wire, wire, wire]);
  expect(session.state()).toBe('gzip');
});

it('ends the gzip wait of a disconnected reader at once and lets the job finish', async () => {
  const f = fixture();
  const gone = f.read('one');
  await turn();
  expect(vi.getTimerCount()).toBe(1);
  gone.leave();
  await turn();
  expect(vi.getTimerCount()).toBe(0);
  f.jobs[0]!.finish();
  await turn();
  const next = [f.read('two'), f.read('three')];
  await turn();
  expect(f.encode).toHaveBeenCalledTimes(3);
  for (const job of f.jobs) job.finish();
  expect(await Promise.all(next.map(r => r.body))).toEqual([wire, wire]);
});

it('sends plain JSON after a failed compression only to readers that did not refuse it, and lets the next one try again', async () => {
  const f = fixture({'cache-control': 'max-age=30'});
  const readers = [f.read('one'), f.read('one', unclear), f.read('one', gzipOnly), f.read('one', gzipOnly)];
  await turn();
  f.jobs[0]!.fail();
  expect(await Promise.all(readers.map(r => r.body))).toEqual([wire, wire, '', '']);
  expect(await Promise.all(readers.map(async r => (await r.response).status))).toEqual([200, 200, 503, 503]);
  expect(readers.map(r => r.trace.compression)).toEqual(['failed', 'failed', 'failed', 'failed']);
  const refusal = await readers[2]!.response;
  expect(Object.fromEntries(refusal.headers)).toEqual({'cache-control': 'no-store', 'retry-after': '1',
    vary: 'Accept-Encoding', 'x-bb-pool-error': 'POOL_CATALOG_ENCODING'});
  // The checked catalog is kept, and one failure does not stay with it.
  expect(readers.map(r => r.publish())).toEqual([true, true, true, true]);
  for (const r of readers) r.close();
  const next = f.read('one', gzipOnly);
  await turn();
  expect(f.encode).toHaveBeenCalledTimes(2);
  f.jobs[1]!.finish();
  expect(await next.body).toBe(wire);
  expect([next.state(), next.trace.cache, f.send.mock.calls.length]).toEqual(['gzip', 'hit', 1]);
});

it('recovers when the encoder throws before it starts', async () => {
  const f = fixture();
  f.encode.mockImplementationOnce(() => { throw Error('synthetic'); });
  expect((await f.read('one', gzipOnly).response).status).toBe(503);
  f.encode.mockImplementationOnce(() => { throw Error('synthetic'); });
  expect(await f.read('one').body).toBe(wire);
  // Neither failure keeps its place.
  const next = [f.read('two'), f.read('three')];
  await turn();
  expect(f.encode).toHaveBeenCalledTimes(4);
  for (const job of f.jobs) job.finish();
  expect(await Promise.all(next.map(r => r.body))).toEqual([wire, wire]);
});

const exactBytes: Record<string, string>[] = [{etag: '"strong"'}, {'cache-control': 'private, No-Transform'}];
it.each(exactBytes)('never compresses a catalog whose bytes must stay as they are (%#)', async headers => {
  const f = fixture(headers);
  const readers = [f.read('one', gzipOnly), f.read('one'), f.read('one', {...gzipOnly, gzip: false})];
  expect(await Promise.all(readers.map(async r => (await r.response).status))).toEqual([406, 200, 406]);
  expect(await Promise.all(readers.map(r => r.body))).toEqual(['', wire, '']);
  expect((await readers[0]!.response).headers.has('etag')).toBe(false);
  expect(readers.map(r => r.trace.compression)).toEqual([undefined, undefined, undefined]);
  expect(f.encode).not.toHaveBeenCalled();
});

it('compresses a small catalog only for a reader that refuses plain JSON, even if gzip is larger', async () => {
  const f = fixture({}, small);
  const strict = f.read('one', gzipOnly), flexible = f.read('one'), open = f.read('one', unclear);
  await turn();
  expect([strict, flexible, open].map(r => r.state())).toEqual(['waiting', 'plain', 'plain']);
  f.jobs[0]!.finish(new Uint8Array(gzipSync(small, {level: 0})));
  expect(await Promise.all([strict, flexible, open].map(r => r.body))).toEqual([small, small, small]);
  expect(strict.state()).toBe('gzip');
  expect(strict.trace.sentBytes).toBeGreaterThan(small.length);
});

it('reports the gzip wait as its own delivery step', async () => {
  const f = fixture();
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const reader = f.read('one');
    await turn();
    await pass(1200);
    f.jobs[0]!.finish();
    await reader.body;
    reader.trace.step('guard');
    now += 30;
    reader.trace.finish(200);
    expect(reader.trace.timeline(200).points).toEqual([
      {at: 0, name: 'access'}, {at: 0, name: 'headers'}, {at: 0, name: 'body'}, {at: 0, name: 'validate'},
      {at: 0, name: 'delivery.prepare'}, {at: 0, name: 'delivery.gzip'},
      {at: 1200, name: 'delivery.prepare'}, {at: 1200, name: 'delivery.guard'},
    ]);
  } finally { clock.mockRestore(); }
});

it('compresses any catalog in two steps on the thread pool', async () => {
  vi.useRealTimers();
  const streams = new Set<number>(), steps: number[] = [];
  const hook = createHook({
    init(id, type) { if (type === 'ZLIB') streams.add(id); },
    before(id) { if (streams.has(id)) steps[steps.length - 1]!++; },
  });
  const models = new CodexModels(Date.now);
  // Text that gzip cannot make much smaller than half: many default output buffers of 16 KiB.
  const dense = catalog(Array.from({length: 14_000}, (_, i) => createHash('sha256').update(String(i)).digest('hex')).join(' '));
  hook.enable();
  try {
    for (const body of [small, dense]) {
      steps.push(0);
      const trace = new CatalogTrace(Date.now());
      const {response} = models.read('account', String(steps.length), new AbortController().signal, new AbortController(), trace,
        async () => new Response(body, {headers: {'content-type': 'application/json'}}), gzipOnly)!;
      const sent = Buffer.from(await (await response).arrayBuffer());
      expect([trace.compression, gunzipSync(sent).toString() === body]).toEqual(['used', true]);
      if (body === dense) expect(sent.length).toBeGreaterThan(400_000);
    }
  } finally { hook.disable(); }
  // The data and the ending, whatever the size.
  expect(Math.min(...steps)).toBeGreaterThan(0);
  expect(Math.max(...steps)).toBeLessThanOrEqual(2);
});
