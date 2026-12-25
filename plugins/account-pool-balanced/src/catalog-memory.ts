import { catalogKey, type Snapshot } from './codex-models.js';

/** Up to this age a remembered catalog answers at once. */
export const MEMORY_FRESH_MS = 10 * 60_000;
/** From this age on a request that uses it also starts one refresh, for later requests. */
export const MEMORY_REFRESH_MS = 5 * 60_000;
/** An older one is never used, not even when the provider cannot answer. */
export const MEMORY_LIMIT_MS = 6 * 60 * 60_000;
/**
 * How long a request waits for a refresh of an answer that is no longer fresh, counted from its
 * arrival. A connected BB gives up after four seconds and the subscription read after three and a half.
 */
export const MEMORY_WAIT_MS = 2_000;
/** After a failed refresh the account rests: its requests use what is remembered without waiting. */
const PAUSE_MS = 10_000;
const MAX_ENTRIES = 64;
/** Decoded bytes, counted twice: a compressed copy may be kept next to the plain one. */
const MAX_BYTES = 16 * 1024 * 1024;

// These describe one caller or one turn, or are replaced by the credentials of the account.
const NOT_IN_KIND = new Set(['accept', 'accept-encoding', 'authorization', 'content-encoding', 'content-type',
  'session-id', 'session_id', 'thread-id', 'x-codex-turn-state', 'x-codex-turn-metadata']);

/** Everything besides the account that the provider's answer may depend on. */
export function catalogKind(url: URL | string, inbound: Headers, forwarded: Iterable<[string, string]>): string {
  return catalogKey([String(url), inbound.get('version'), [...forwarded].filter(([name]) => !NOT_IN_KIND.has(name.toLowerCase()))
    .sort(([left], [right]) => left < right ? -1 : 1)]);
}

export interface RememberedCatalog {
  readonly accountId: string;
  readonly kind: string;
  readonly value: Snapshot;
  /** When the request for it went to the provider. */
  readonly sentAt: number;
}
interface Flight { key: string; done: Promise<void> }

/**
 * The last complete catalog of each account and kind of request, for clients with an issued key.
 * Process memory only. It decides nothing about access: the hub checks every reader before each use.
 */
export class CatalogMemory {
  // Map order is the order of use, so the first entry is the one to drop.
  private readonly entries = new Map<string, RememberedCatalog>();
  private bytes = 0;
  private readonly flights = new Map<string, Flight>();
  private readonly pauses = new Map<string, number>();
  constructor(private readonly now: () => number) {}

  ageOf(entry: RememberedCatalog): number { return this.now() - entry.sentAt; }

  /** Whether any account has a usable catalog of this kind. */
  knows(kind: string): boolean {
    for (const [key, entry] of this.entries) if (entry.kind === kind && this.find(key)) return true;
    return false;
  }

  find(key: string): RememberedCatalog | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const age = this.ageOf(entry);
    if (age >= 0 && age < MEMORY_LIMIT_MS) return entry;
    this.drop(key);
    return undefined;
  }

  /** Marks the entry as used just now. False when it was replaced or erased in the meantime. */
  use(key: string, entry: RememberedCatalog): boolean {
    if (this.find(key) !== entry) return false;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return true;
  }

  remember(key: string, entry: RememberedCatalog): void {
    const known = this.entries.get(key);
    if (!entry.value.memorable || (known && known.sentAt > entry.sentAt && this.ageOf(known) >= 0)) return;
    this.drop(key);
    this.entries.set(key, entry);
    this.bytes += sizeOf(entry);
    while (this.entries.size > MAX_ENTRIES || this.bytes > MAX_BYTES) this.drop(this.entries.keys().next().value!);
  }

  /** The provider or Guard refused this account. */
  forget(accountId: string): void {
    for (const [key, entry] of this.entries) if (entry.accountId === accountId) this.drop(key);
  }

  private drop(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= sizeOf(entry);
  }

  /** The refresh that runs for this account, possibly for another kind, or a new one; undefined while it rests. */
  refresh(accountId: string, key: string, run: () => Promise<void>): Flight | undefined {
    const running = this.flights.get(accountId);
    if (running) return running;
    const startedAt = this.now(), until = this.pauses.get(accountId);
    if (until !== undefined && startedAt < until && startedAt >= until - PAUSE_MS) return undefined;
    this.pauses.delete(accountId);
    const done = run().catch(() => undefined).then(() => {
      this.flights.delete(accountId);
      const entry = this.entries.get(key);
      if (entry && entry.sentAt < startedAt) this.pauses.set(accountId, this.now() + PAUSE_MS);
    });
    const flight = {key, done};
    this.flights.set(accountId, flight);
    return flight;
  }
}

const sizeOf = (entry: RememberedCatalog) => 2 * (entry.value.body?.byteLength ?? 0);
