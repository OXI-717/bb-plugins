import { brotliDecompress, gunzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { CatalogTrace } from './catalog-diagnostics.js';
import { createHash } from 'node:crypto';
import { AccountAdmission, AdmissionUnavailable } from './account-admission.js';
import { KEPT_ENCODING_HEADER } from './upstream-transport.js';

/** Upstream catalog downloads per account. Readers of the same catalog share one. */
export const CATALOG_FILLS = 4;
/** Catalog requests one account may carry at a time, whether they download or share. */
export const CATALOG_READERS = 24;
export const CATALOG_TIMEOUT_MS = 5_000;
const MAX_ENTRIES = 32;
// Full catalogs carry per-model instructions. Bound decoded bytes, not compressed wire size.
const MAX_BYTES = 2 * 1024 * 1024;
const BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 5_000;
const TTL_MS = 30_000;
const compress = promisify(gzip);
const inflate = {gzip: promisify(gunzip), br: promisify(brotliDecompress)};
// One output buffer means two steps on the thread pool at any size: the data and the ending.
// Keep the strict default ending: a stream cut inside its trailer can already decode to complete JSON.
const inflateOptions = {chunkSize: MAX_BYTES, maxOutputLength: MAX_BYTES};
// The same for gzip, with room for the worst case. The default asks for a thread and for the
// event loop again for every 16 KiB of output, each time behind whatever else is waiting.
const gzipCatalog = async (body: Uint8Array) =>
  new Uint8Array(await compress(body, {level: 1, chunkSize: body.length + 1024}));
const MAX_COMPRESSIONS = 2;
/** Smaller catalogs are compressed only for readers that refuse plain JSON. */
const MIN_GZIP_BYTES = 32 * 1024;
/**
 * The part of a read's five seconds kept for its last access checks and for sending the body.
 * Older relays give up after four seconds, counted from before the request arrived here.
 */
const COMPRESSION_RESERVE_MS = 2_500;

/**
 * Whether Accept-Encoding accepts a coding (RFC 9110, 12.5.3). Its own entry decides, then `*`,
 * then the default. Undefined: the header contradicts itself or does not parse where it matters.
 */
function acceptsCoding(headers: Headers, coding: string, byDefault: boolean): boolean | undefined {
  const said = new Map<string, boolean | undefined>();
  for (const part of (headers.get('accept-encoding') ?? '').toLowerCase().split(',')) {
    const [name = '', ...parameters] = part.split(';').map(text => text.trim());
    if (!name && !parameters.length) continue;
    const weight = parameters.length ? /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(parameters.join(';'))?.[1] : '1';
    const accepted = weight === undefined ? undefined : Number(weight) > 0;
    const key = name === 'x-gzip' ? 'gzip' : /^[\w!#$%&'*+.^`|~-]+$/.test(name) ? name : 'unreadable entry';
    said.set(key, said.has(key) && said.get(key) !== accepted ? undefined : accepted);
  }
  if (said.has(coding)) return said.get(coding);
  if (said.has('unreadable entry')) return undefined;
  return said.has('*') ? said.get('*') : byDefault;
}

/** False only if the reader clearly refuses plain JSON. Undefined: its header leaves that open. */
export const acceptsPlainCatalog = (headers: Headers) => acceptsCoding(headers, 'identity', true);

export function acceptsCatalogGzip(headers: Headers): boolean {
  if (/\bno-transform\b/i.test(headers.get('cache-control') ?? '')) return false;
  // Without plain JSON any clear offer counts, also a weak one or the wildcard.
  if (acceptsPlainCatalog(headers) === false) return acceptsCoding(headers, 'gzip', false) === true;
  const offers = (headers.get('accept-encoding') ?? '').split(',').map(s => s.trim())
    .filter(s => /^gzip\b/i.test(s));
  // An ambiguous or disabled encoding never opts a reader into compression.
  return offers.length === 1 && /^gzip(?:\s*;\s*q=1(?:\.0{0,3})?)?$/i.test(offers[0]!);
}

// Only the digest survives admission. Never put this value in diagnostics.
export function catalogKey(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export interface Snapshot {
  status: number;
  etag?: string | null;
  body: Uint8Array<ArrayBuffer> | null;
  json: boolean;
  retryAfter: string | null;
  ttl: number;
  bypass?: CatalogTrace['bypassReason'];
  /** A complete catalog that does not depend on unknown request properties. */
  memorable?: boolean;
  /** Gzip may replace these bytes. */
  compressible?: boolean;
  /** The shared compression one reader started (null: it failed), and its finished result. */
  compressing?: Promise<Uint8Array<ArrayBuffer> | null>;
  compressed?: Uint8Array<ArrayBuffer>;
  failure?: CatalogTrace['failure'];
}

// A single RFC 9110 entity-tag. Never split on commas: one opaque tag may contain them.
function catalogEtag(headers: Headers): string | null {
  const tag = headers.get('etag');
  if (!tag || !/^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]{0,256}"$/.test(tag)) return null;
  // Fetch decodes content codings. A strong validator belongs to the original bytes.
  if (!tag.startsWith('W/') && (headers.has('content-encoding') || headers.has(KEPT_ENCODING_HEADER))) return null;
  return tag;
}

// Each entry is private to one exact issued credential AND upstream identity.
// Never let a proxy cache the reconstructed response or reuse a forbidden body.
function freshness(headers: Headers): Pick<Snapshot, 'ttl' | 'bypass'> {
  const control = headers.get('cache-control') ?? '';
  if (/\bno-store\b/i.test(control)) return {ttl: 0, bypass: 'no-store'};
  if (/\bno-cache\b/i.test(control) || /no-cache/i.test(headers.get('pragma') ?? ''))
    return {ttl: 0, bypass: 'no-cache'};
  if (headers.get('vary')?.includes('*')) return {ttl: 0, bypass: 'vary'};
  const limits = control.split(',').filter(part => /^(?:s-maxage|max-age)\b/i.test(part.trim()));
  // Explicit max-age overrides Expires. Do not infer freshness from wall clocks.
  if (headers.has('expires') && !limits.some(part => /^max-age\b/i.test(part.trim())))
    return {ttl: 0, bypass: 'expires'};
  const age = headers.get('age') ?? '0';
  if (!/^\d+$/.test(age)) return {ttl: 0, bypass: 'invalid-age'};
  let ttl = TTL_MS;
  for (const limit of limits) {
    const value = /^(?:s-maxage|max-age)\s*=\s*(?:"(\d+)"|(\d+))$/i.exec(limit.trim());
    if (!value) return {ttl: 0, bypass: 'invalid-age'};
    ttl = Math.min(ttl, Number(value[1] ?? value[2]) * 1000);
  }
  return {ttl: Math.max(0, ttl - Number(age) * 1000)};
}

function invalid(failure: Snapshot['failure']): Snapshot {
  return {status: 502, body: null, json: false, ttl: 0, retryAfter: null, failure};
}

// ModelInfo can carry the instructions directly or as a template. A null
// model_messages or an omitted template does not invalidate base_instructions.
function hasInstructions(row: {base_instructions?: unknown; model_messages?: unknown}): boolean {
  const {base_instructions: base, model_messages: messages} = row;
  if (base != null && typeof base !== 'string') return false;
  if (messages == null) return typeof base === 'string';
  if (typeof messages !== 'object' || Array.isArray(messages)) return false;
  const template = 'instructions_template' in messages ? messages.instructions_template : null;
  return template == null ? typeof base === 'string' : typeof template === 'string';
}

function validCapabilities(tools: unknown, levels: unknown): boolean {
  return Array.isArray(tools) && tools.every(tool => typeof tool === 'string') &&
    Array.isArray(levels) && levels.every(level => typeof level?.effort === 'string' &&
      level.effort.length > 0 && typeof level.description === 'string');
}

async function snapshot(response: Response, signal: AbortSignal, trace: CatalogTrace): Promise<Snapshot> {
  trace.mark('body');
  if (response.status !== 200 || response.headers.has('content-range')) {
    void response.body?.cancel().catch(() => undefined);
    // Codex needs a complete catalog even on refresh. We never request a 304.
    if (response.ok || response.status === 304) return invalid('partial');
    const retry = response.status === 429 ? response.headers.get('retry-after') : null;
    return {status: response.status, body: null, json: false, ttl: 0, failure: 'upstream',
      retryAfter: retry && /^\d{1,8}$/.test(retry) ? retry : null};
  }
  const reader = response.body?.getReader();
  if (!reader) return invalid('empty');
  let buffer = new Uint8Array(64 * 1024);
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, {once: true});
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      const end = size + chunk.value.byteLength;
      trace.bytes = end;
      if (end > MAX_BYTES) { cancel(); return invalid('too-large'); }
      if (end > buffer.length) {
        const larger = new Uint8Array(Math.min(MAX_BYTES, Math.max(buffer.length * 2, end)));
        larger.set(buffer);
        buffer = larger;
      }
      buffer.set(chunk.value, size);
      size = end;
    }
  } catch (error) {
    cancel();
    throw error;
  } finally { signal.removeEventListener('abort', cancel); }
  signal.throwIfAborted();
  trace.mark('validate');
  if (!size) return invalid('empty');
  if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    return invalid('invalid');
  const coding = response.headers.get(KEPT_ENCODING_HEADER);
  const transformable = !/\bno-transform\b/i.test(response.headers.get('cache-control') ?? '');
  let body = buffer.slice(0, size);
  if (coding === 'gzip' || coding === 'br') {
    try {
      body = new Uint8Array(await inflate[coding](body, inflateOptions));
    } catch (error) {
      return invalid((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? 'too-large' : 'invalid');
    }
    signal.throwIfAborted();
    size = trace.bytes = body.byteLength;
    if (!size) return invalid('empty');
  }
  try {
    const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(body));
    if ('error' in value || 'errors' in value) return invalid('invalid');
    // The OpenAI-compatible list is not a Codex metadata catalog. Never reuse it.
    const data = value.data;
    if (!('models' in value) && Array.isArray(data)) {
      if (!data.length) return invalid('empty');
      if (!data.every(row => typeof row?.id === 'string' && row.id.trim())) return invalid('invalid');
      return {status: 200, body, json: true, ttl: 0, bypass: 'id-list', retryAfter: null};
    }
    const rows = value.models;
    if (!Array.isArray(rows) || !rows.length) return invalid('empty');
    // Check the structural fields consumed by model/list, but preserve all upstream bytes.
    // Some models omit the optional window. The client can interpret those rows itself;
    // never turn that default into a cached capability.
    const positive = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
    if (!rows.every(row => typeof row?.slug === 'string' && row.slug.trim() &&
      typeof row.display_name === 'string' && row.display_name.trim() &&
      (row.context_window == null || positive(row.context_window)) &&
      (row.max_context_window == null || positive(row.max_context_window)) &&
      typeof row.shell_type === 'string' && typeof row.support_verbosity === 'boolean' &&
      typeof row.truncation_policy?.mode === 'string' && Number.isSafeInteger(row.truncation_policy.limit) &&
      validCapabilities(row.experimental_supported_tools, row.supported_reasoning_levels) &&
      typeof row.supported_in_api === 'boolean' && typeof row.visibility === 'string' &&
      Number.isSafeInteger(row.priority) && hasInstructions(row)))
      return invalid('incomplete');
    if (rows.every(row => row.context_window == null))
      return {status: 200, body, json: true, ttl: 0, bypass: 'missing-window', retryAfter: null, compressible: transformable};
  } catch { return invalid('invalid'); }
  const etag = catalogEtag(response.headers);
  // Codex compares the full tag to X-Models-Etag. Keep identity bytes for strong
  // tags instead of weakening the validator or reusing it for different bytes.
  return {status: 200, body, json: true, etag, ...freshness(response.headers), retryAfter: null,
    memorable: !response.headers.get('vary')?.includes('*'),
    compressible: transformable && (etag === null || etag.startsWith('W/'))};
}

function authDenied(status: number): boolean {
  return status === 401 || status === 403;
}

interface Entry {
  accountId: string;
  transport: AbortController;
  consumers: number;
  result: Promise<Snapshot>;
  readonly sentAt: number;
  expires: number | null;
  invalid: boolean;
  published: boolean;
  settled: boolean;
}

/** The result when it is ready in time, otherwise undefined. The work itself goes on. */
export async function inTime<T>(work: Promise<T>, ms: number, signal: AbortSignal): Promise<T | undefined> {
  let stop!: () => void;
  const late = new Promise<undefined>(resolve => { stop = () => resolve(undefined); });
  const timer = setTimeout(stop, ms);
  signal.addEventListener('abort', stop, {once: true});
  try { return await Promise.race([work, late]); }
  finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

export class CatalogExpired extends Error {}

/** What the pool knows about one reader of a shared catalog. */
export interface CatalogReader {
  gzip: boolean;
  /** Only true lets the pool send plain JSON to save time. False never gets plain JSON at all. */
  plain: boolean | undefined;
  /** Nobody waits for this read. */
  background: boolean;
}
const PLAIN_READER: CatalogReader = {gzip: false, plain: true, background: false};

export interface CatalogRead {
  response: Promise<Response>;
  accept(key: string): boolean;
  /** The catalog behind the response, once that is ready. */
  result(): {value: Snapshot; sentAt: number} | undefined;
  close(): void;
}

/** One per hub. Each consumer reaches this point inside its own final dispatch fence. */
export class CodexModels {
  private readonly entries = new Map<string, Entry>();
  // Uncacheable responses can still be awaiting their final authorization check.
  private readonly delivering = new Set<Entry>();
  // Throttle only the identical failed lookup. No error body or stale catalog is retained.
  private readonly pauses = new Map<string, number>();
  private readonly compressions: AccountAdmission;
  constructor(private readonly now: () => number, private readonly encode = gzipCatalog) {
    this.compressions = new AccountAdmission(() => MAX_COMPRESSIONS, now, CATALOG_TIMEOUT_MS, 64, 64, MAX_COMPRESSIONS / 2);
  }

  // A reader may disappear before native compression finishes. Charge the job
  // until completion, independently of admission slots and cache eviction.
  private compress(value: Snapshot, body: Uint8Array, release: () => void) {
    const job = (async () => {
      try { return await this.encode(body); }
      catch { return null; }
      finally { release(); }
    })();
    value.compressing = job;
    void job.then(compressed => {
      // A failure answers the readers that waited for it. The next one tries again.
      if (compressed) value.compressed = compressed;
      else value.compressing = undefined;
    });
    return job;
  }

  /**
   * The shared gzip body for one reader, or null. Only a reader that refuses plain JSON waits for a
   * free place. One that accepts it stops waiting when no more time than the reserve is left.
   */
  private async gzipBody(value: Snapshot, body: Uint8Array, reader: CatalogReader,
                         signal: AbortSignal, trace: CatalogTrace): Promise<Uint8Array<ArrayBuffer> | null> {
    if (value.compressed) return value.compressed;
    const deadline = trace.arrival + CATALOG_TIMEOUT_MS;
    const spare = deadline - COMPRESSION_RESERVE_MS - this.now();
    if (reader.plain && spare <= 0) {
      trace.compression = 'skipped';
      return null;
    }
    let job = value.compressing;
    if (!job) {
      const release = reader.plain === false
        ? await this.compressions.acquire('gzip', signal, () => null, deadline, reader.background)
        : this.compressions.tryAcquire('gzip', reader.background);
      if (!release) {
        trace.compression = 'busy';
        return null;
      }
      // Another reader of this catalog may have started it meanwhile.
      job = value.compressing;
      if (job) release();
      else job = this.compress(value, body, release);
    }
    const compressed = await (reader.plain ? inTime(job, spare, signal) : job);
    if (!compressed) trace.compression = compressed === null ? 'failed' : 'late';
    return compressed ?? null;
  }

  // Observe headers before a subsequent Guard read or adapter retry can mask a denial.
  async observe(accountId: string, operation: Promise<Response>): Promise<Response> {
    const response = await operation;
    if (authDenied(response.status)) this.invalidate(accountId);
    return response;
  }

  private invalidate(accountId: string) {
    for (const entry of this.delivering) if (entry.accountId === accountId) entry.invalid = true;
    for (const [key, entry] of this.entries) {
      if (entry.accountId !== accountId) continue;
      entry.invalid = true;
      this.entries.delete(key);
    }
  }

  private expire(now: number) {
    for (const [id, entry] of this.entries) {
      if (entry.expires !== null && (now >= entry.expires || now < entry.sentAt)) this.entries.delete(id);
    }
  }

  /**
   * `takeFill` is asked for an upstream slot only once this lookup has found nothing to share.
   * Without a slot no download starts and the answer is null: wait, pass admission, ask again.
   */
  read(accountId: string, key: string, signal: AbortSignal, transport: AbortController,
       trace: CatalogTrace, send: () => Promise<Response>, reader = PLAIN_READER, takeFill: () => (() => void) | null = () => () => {}): CatalogRead | null {
    signal.throwIfAborted();
    const now = this.now();
    this.expire(now);
    for (const [id, until] of this.pauses) if (now >= until || now < until - MAX_BACKOFF_MS) this.pauses.delete(id);
    const existing = this.entries.get(key);
    // Capture this per reader: the shared entry settles before any postflight.
    const reuse = existing?.settled === true;
    const paused = this.pauses.has(key);
    if (!existing && this.entries.size >= MAX_ENTRIES) {
      const oldest = [...this.entries].find(([, entry]) => entry.published && !entry.consumers);
      if (!oldest) throw new AdmissionUnavailable('POOL_QUEUE_FULL');
      this.entries.delete(oldest[0]);
    }
    // A backed-off key answers by itself and downloads nothing.
    const fill = existing || paused ? undefined : takeFill();
    if (fill === null) return null;
    trace.cache = paused ? 'backoff' : !existing ? 'miss' : existing.settled ? 'hit' : 'joined';
    if (existing?.settled) trace.ageMs = now - existing.sentAt;
    trace.mark(existing || paused ? 'shared' : 'headers');
    let entry = existing;
    if (!entry) {
      let result: Promise<Snapshot>;
      try {
        result = paused ? Promise.resolve({...invalid('backoff'), status: 503, retryAfter: '1'}) :
          send().then(response => snapshot(response, transport.signal, trace));
      } catch (error) {
        // The transport refused before returning a promise. No entry exists that could free the slot.
        fill?.();
        throw error;
      }
      if (fill) void result.then(fill, fill);
      entry = {accountId, transport, consumers: 0, sentAt: now, expires: null, invalid: false, published: false, settled: false, result};
    }
    return this.attach(entry, !existing, paused, reuse, key, signal, trace, reader);
  }

  /** The response of one reader. The snapshot is shared; the encoding is this reader's choice. */
  async render(value: Snapshot, reader: CatalogReader, signal: AbortSignal, trace: CatalogTrace,
               closed: () => boolean = () => signal.aborted): Promise<Response> {
    // This request may have prepared a catalog of another account before.
    trace.gzip = false;
    trace.compression = undefined;
    const headers = new Headers({'cache-control': 'no-store'});
    if (value.json) headers.set('content-type', 'application/json');
    if (value.status === 200 && value.etag) headers.set('etag', value.etag);
    if (value.retryAfter) headers.set('retry-after', value.retryAfter);
    let {status, body} = value;
    if (body) {
      const strict = reader.plain === false;
      const compressible = value.compressible && (strict || body.length >= MIN_GZIP_BYTES);
      if (compressible || strict) headers.set('vary', 'Accept-Encoding');
      let compressed: Uint8Array<ArrayBuffer> | null = null;
      if (!closed() && reader.gzip && compressible) {
        // Share the asynchronous compression, never the reader's encoding choice.
        trace.step('gzip');
        compressed = await this.gzipBody(value, body, reader, signal, trace);
        trace.step('prepare');
      }
      if (compressed && (strict || compressed.length < body.length)) {
        trace.gzip = true;
        trace.compression = 'used';
        body = compressed;
      } else if (strict) {
        // The same checks follow as for a catalog. Only this reader goes without it.
        body = null;
        status = reader.gzip && compressible ? 503 : 406;
        headers.delete('content-type');
        headers.delete('etag');
        headers.set('x-bb-pool-error', 'POOL_CATALOG_ENCODING');
        if (status === 503) headers.set('retry-after', '1');
      }
    }
    trace.sentBytes = body?.byteLength;
    return new Response(body, {status, headers});
  }

  private attach(entry: Entry, created: boolean, paused: boolean, reuse: boolean, key: string, signal: AbortSignal,
                 trace: CatalogTrace, reader: CatalogReader): CatalogRead {
    const remove = () => { if (this.entries.get(key) === entry) this.entries.delete(key); };
    if (created) {
      const {transport} = entry;
      this.entries.set(key, entry);
      const pause = (delay: number) => {
        if (this.entries.get(key) !== entry || paused || entry.invalid) return;
        if (this.pauses.size >= MAX_ENTRIES) this.pauses.delete(this.pauses.keys().next().value!);
        this.pauses.set(key, this.now() + delay);
      };
      const timer = setTimeout(() => transport.abort(), CATALOG_TIMEOUT_MS);
      entry.result.then(value => {
        clearTimeout(timer);
        entry.settled = true;
        // Reading and validating a response consumes freshness. An aged-out fill
        // can still serve its current readers, but never a subsequent lookup.
        const completedAt = this.now();
        const expires = entry.sentAt + value.ttl;
        if (completedAt >= entry.sentAt && completedAt < expires) entry.expires = expires;
        else {
          if (value.status === 429 || value.status >= 500)
            pause(Math.min(MAX_BACKOFF_MS, Math.max(BACKOFF_MS, Number(value.retryAfter) * 1000)));
          remove();
        }
      }, () => {
        clearTimeout(timer);
        if (!transport.signal.aborted) pause(BACKOFF_MS);
        remove();
      });
    }
    this.delivering.add(entry);
    entry.consumers++;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', close);
      if (--entry.consumers > 0) return;
      this.delivering.delete(entry);
      if (!entry.published) {
        remove();
        if (!entry.settled) entry.transport.abort();
      }
    };
    signal.addEventListener('abort', close, {once: true});
    let denial = false;
    let settled: Snapshot | undefined;
    const response = entry.result.then(async value => {
      settled = value;
      trace.mark('delivery');
      trace.failure = value.failure;
      if (entry.expires === null && !value.failure) {
        trace.cache = 'bypass';
        trace.bypassReason = value.bypass ?? 'expired';
      }
      denial = authDenied(value.status);
      return this.render(value, reader, signal, trace, () => closed);
    });
    return {
      response,
      // Publish only after a live reader passes postflight Guard and policy.
      accept: other => {
        // A denial invalidates its own entry too. Its status must still reach
        // the authorized caller's OAuth handling, without any upstream body.
        if (closed || key !== other || (entry.invalid && !denial)) return false;
        if (entry.expires !== null) {
          const now = this.now();
          if (now >= entry.expires || now < entry.sentAt) {
            remove();
            // Freshness governs reuse, not authorization of the original fill.
            if (reuse) throw new CatalogExpired();
            trace.cache = 'bypass';
            trace.bypassReason = 'expired';
            return true;
          }
          entry.published = true;
        }
        return true;
      },
      result: () => settled && {value: settled, sentAt: entry.sentAt},
      close,
    };
  }
}
