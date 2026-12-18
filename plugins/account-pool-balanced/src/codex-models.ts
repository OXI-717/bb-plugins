import { createHash } from 'node:crypto';
import { AdmissionUnavailable } from './account-admission.js';

export const CATALOG_CONCURRENCY = 4;
export const CATALOG_TIMEOUT_MS = 5_000;
const MAX_ENTRIES = 32;
const MAX_BYTES = 512 * 1024;
const TTL_MS = 5_000;

// Only the digest survives admission. Never put this value in diagnostics.
export function catalogKey(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

interface Snapshot {
  status: number;
  body: Uint8Array<ArrayBuffer> | null;
  json: boolean;
  retryAfter: string | null;
  cacheable: boolean;
}

async function snapshot(response: Response, signal: AbortSignal): Promise<Snapshot> {
  if (!response.ok) {
    // Never buffer or share upstream error details, including on OAuth retry.
    void response.body?.cancel().catch(() => undefined);
    const retry = response.status === 429 ? response.headers.get('retry-after') : null;
    return {status: response.status, body: null, json: false, cacheable: false,
      retryAfter: retry && /^\d{1,8}$/.test(retry) ? retry : null};
  }
  const reader = response.body?.getReader();
  const buffer = new Uint8Array(MAX_BYTES);
  let size = 0;
  if (reader) {
    const cancel = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener('abort', cancel, {once: true});
    try {
      while (true) {
        signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        if (size + chunk.value.byteLength > MAX_BYTES) throw Error('Catalog response too large');
        buffer.set(chunk.value, size);
        size += chunk.value.byteLength;
      }
    } catch (error) {
      cancel();
      throw error;
    } finally { signal.removeEventListener('abort', cancel); }
  }
  signal.throwIfAborted();
  const body = reader ? buffer.slice(0, size) : null;
  const json = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json';
  let cacheable = false;
  if (response.status === 200 && body && json && !response.headers.has('content-range') &&
      !/\b(no-store|no-cache|max-age\s*=\s*0)\b/i.test(response.headers.get('cache-control') ?? '') && response.headers.get('vary') !== '*') {
    try {
      const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(body));
      const rows = value.models ?? value.data;
      const field = value.models ? 'slug' : 'id';
      cacheable = !('error' in value) && !('errors' in value) && Array.isArray(rows) && rows.length > 0 &&
        rows.every(row => typeof row?.[field] === 'string' && row[field].trim());
    } catch { /* Forward unexpected payloads once. */ }
  }
  return {status: response.status, body, json, cacheable, retryAfter: null};
}

function authDenied(status: number): boolean {
  return status === 401 || status === 403;
}

interface Entry {
  accountId: string;
  transport: AbortController;
  consumers: number;
  result: Promise<Snapshot>;
  expires: number | null;
  invalid: boolean;
  published: boolean;
  settled: boolean;
}

export interface CatalogRead {
  response: Promise<Response>;
  accept(key: string): boolean;
  close(): void;
}

/** One per hub. Each consumer reaches this point inside its own final dispatch fence. */
export class CodexModels {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly now: () => number) {}

  // Observe headers before a subsequent Guard read or adapter retry can mask a denial.
  async observe(accountId: string, operation: Promise<Response>): Promise<Response> {
    const response = await operation;
    if (authDenied(response.status)) this.invalidate(accountId);
    return response;
  }

  private invalidate(accountId: string) {
    for (const [key, entry] of this.entries) {
      if (entry.accountId !== accountId) continue;
      entry.invalid = true;
      this.entries.delete(key);
    }
  }

  read(accountId: string, key: string, signal: AbortSignal, transport: AbortController,
       send: () => Promise<Response>): CatalogRead {
    signal.throwIfAborted();
    const now = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expires !== null && (now >= entry.expires || now < entry.expires - TTL_MS)) this.entries.delete(id);
    }
    const existing = this.entries.get(key);
    if (!existing && this.entries.size >= MAX_ENTRIES) {
      const oldest = [...this.entries].find(([, entry]) => entry.published && !entry.consumers);
      if (!oldest) throw new AdmissionUnavailable('POOL_QUEUE_FULL');
      this.entries.delete(oldest[0]);
    }
    const entry: Entry = existing ?? {
      accountId, transport, consumers: 0, expires: null, invalid: false, published: false, settled: false,
      result: send().then(response => snapshot(response, transport.signal)),
    };
    const remove = () => { if (this.entries.get(key) === entry) this.entries.delete(key); };
    if (!existing) {
      this.entries.set(key, entry);
      const timer = setTimeout(() => transport.abort(), CATALOG_TIMEOUT_MS);
      entry.result.then(value => {
        clearTimeout(timer);
        entry.settled = true;
        if (value.cacheable) entry.expires = this.now() + TTL_MS;
        else remove();
      }, () => { clearTimeout(timer); remove(); });
    }
    entry.consumers++;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', close);
      if (--entry.consumers === 0 && !entry.published) {
        remove();
        if (!entry.settled) entry.transport.abort();
      }
    };
    signal.addEventListener('abort', close, {once: true});
    let denial = false;
    const response = entry.result.then(value => {
      denial = authDenied(value.status);
      const headers = new Headers({'cache-control': 'no-store'});
      if (value.json) headers.set('content-type', 'application/json');
      if (value.retryAfter) headers.set('retry-after', value.retryAfter);
      return new Response(value.body, {status: value.status, headers});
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
          if (now >= entry.expires || now < entry.expires - TTL_MS) return false;
          entry.published = true;
        }
        return true;
      },
      close,
    };
  }
}
