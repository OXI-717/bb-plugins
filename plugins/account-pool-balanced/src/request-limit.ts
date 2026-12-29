/**
 * The largest request that Pooler takes, the same through BB and in the standalone server. Anthropic
 * accepts up to 128 MB (long conversations with images and documents), and Pooler must not refuse
 * what the provider would answer.
 */
export const MAX_REQUEST_BYTES = 128 * 1024 * 1024;

/** Up to this size a request takes no place among the large ones. */
export const ORDINARY_REQUEST_BYTES = 16 * 1024 * 1024;

/** A body is in memory twice while it is put together, and again while `fetch` sends its own copy. An unpacked one is there with what is read from it. */
export const COPIES = 2;

/** What large requests may hold in memory at one time, copies included: all of them, and those of one client. */
export const LARGE_REQUESTS_TOTAL_BYTES = 4 * COPIES * MAX_REQUEST_BYTES;
export const LARGE_REQUESTS_CLIENT_BYTES = 2 * COPIES * MAX_REQUEST_BYTES;

export class RequestTooLarge extends Error {}
export class LargeRequestsBusy extends Error {}

/**
 * How many values a request may have. JSON is parsed in the event loop, and its cost follows the number
 * of values, not the bytes: millions of tiny ones hold up all of BB for seconds. A long conversation of
 * an agent has some thousands, about 2,000 per MiB.
 */
export const MAX_REQUEST_VALUES = 250_000;
/** Below this size there is no room for so many values that they cost much. */
export const COUNTED_BYTES = 1024 * 1024;

export class RequestTooComplex extends Error {}

/**
 * Refuses JSON with too many values before it is parsed. It counts the commas and the opened arrays and
 * objects outside of strings, which are never fewer than the values, and stops at the limit.
 */
export function assertFewValues(json: Uint8Array): void {
  let at = 0, values = 0;
  while (at < json.length) {
    const byte = json[at++];
    if (byte === 0x22) { // "
      while (at < json.length) {
        const inside = json[at++];
        if (inside === 0x5c) at++; // a backslash and what it escapes
        else if (inside === 0x22) break;
      }
    } else if ((byte === 0x2c || byte === 0x5b || byte === 0x7b) && ++values > MAX_REQUEST_VALUES) throw new RequestTooComplex(); // , [ {
  }
}

/** Memory for large requests. A place is taken before the bytes are read. */
export class LargeRequests {
  private total = 0;
  private readonly clients = new Map<string, number>();
  private line: Promise<void> = Promise.resolve();

  /** The place of one request. It grows by `take` and is given back once, whole. */
  open(client: string): { take(bytes: number): void; release(): void } {
    let held = 0;
    const add = (bytes: number) => {
      held += bytes;
      this.total += bytes;
      const left = (this.clients.get(client) ?? 0) + bytes;
      if (left > 0) this.clients.set(client, left); else this.clients.delete(client);
    };
    return {
      take: bytes => {
        if (this.total + bytes > LARGE_REQUESTS_TOTAL_BYTES || (this.clients.get(client) ?? 0) + bytes > LARGE_REQUESTS_CLIENT_BYTES)
          throw new LargeRequestsBusy();
        add(bytes);
      },
      release: () => { if (held > 0) add(-held); },
    };
  }

  /**
   * The place of a body that is unpacked to be read. It takes a moment, so they go one after another,
   * small ones too: a few packed bytes can stand for very many. One that waits for its `turn` holds
   * nothing but the body as it came, and many at once do not use up the memory of their client.
   */
  unpacking(client: string, signal: AbortSignal): { turn(): Promise<void>; grow(bytes: number): void; release(): void } {
    const place = this.open(client);
    let done: (() => void) | undefined;
    return {
      turn: () => {
        const before = this.line;
        // One that leaves the line early does not let the next one pass those before it.
        this.line = new Promise(resolve => { done = () => { void before.then(resolve); }; });
        return new Promise<void>((resolve, reject) => {
          const leave = () => reject(signal.reason);
          if (signal.aborted) return leave();
          signal.addEventListener("abort", leave, { once: true });
          void before.then(() => { signal.removeEventListener("abort", leave); resolve(); });
        });
      },
      grow: place.take,
      release: () => { place.release(); done?.(); },
    };
  }
}

/**
 * Refuses by the announced length first, then by what really arrives. `take` is asked for memory
 * before a large body is read, for both copies of it: of the announced length, or of the most when
 * none was announced.
 * Without `take` only an ordinary body is accepted.
 */
export async function readRequestBody(body: AsyncIterable<Uint8Array> | null, announced: string | null | undefined, take?: (bytes: number) => void): Promise<Uint8Array> {
  const limit = take ? MAX_REQUEST_BYTES : ORDINARY_REQUEST_BYTES;
  const expected = Number(announced ?? 0);
  if (expected > limit) throw new RequestTooLarge();
  let room = ORDINARY_REQUEST_BYTES;
  let taken = 0;
  const grow = (bytes: number) => { take?.(COPIES * (bytes - taken)); taken = room = bytes; };
  if (expected > room) grow(expected);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.length;
    if (size > limit) throw new RequestTooLarge();
    if (size > room) grow(limit);
    chunks.push(chunk);
  }
  const whole = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { whole.set(chunk, offset); offset += chunk.length; }
  return whole;
}

/** The same answer, with `release` called once it is delivered, broken off or abandoned. */
export function releaseAfter(response: Response, signal: AbortSignal, release: () => void): Response {
  if (response.body === null || signal.aborted) { release(); return response; }
  const reader = response.body.getReader();
  const done = () => { signal.removeEventListener("abort", done); release(); };
  signal.addEventListener("abort", done, { once: true });
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) { done(); controller.close(); } else controller.enqueue(part.value);
      } catch (error) { done(); controller.error(error); }
    },
    cancel(reason) { done(); return reader.cancel(reason); },
  }, { highWaterMark: 0 }), { status: response.status, statusText: response.statusText, headers: response.headers });
}
