/**
 * The bytes of a request are needed until no attempt can repeat them, which is long before a slow
 * answer has ended. Left to the garbage collector they stay for the whole answer and longer, and
 * large prompts then cause full collections of all of BB. So the pool gives the memory back itself.
 *
 * Detaching a buffer frees its memory at once, also under a write of Node that has not finished: a
 * plain socket keeps only the address. Therefore no socket ever gets a buffer that is freed here.
 * The transport reads it in copied pieces, and it is freed only when nobody reads.
 *
 * A body that fits into one piece goes out as it is and is left to the garbage collector: most
 * requests are that small, and together they hold little.
 */
const PIECE_BYTES = 256 * 1024;

interface Use { readers: number; over: boolean }
/** Only buffers that the transport of the pool has read in pieces, and nobody else. */
const uses = new WeakMap<ArrayBuffer, Use>();

function free(body: ArrayBuffer, use: Use): void {
  if (!use.over || use.readers > 0) return;
  // Node has this since 21; the language level of this plugin does not know it yet.
  (body as ArrayBuffer & { transfer?(length: number): ArrayBuffer }).transfer?.(0);
}

/** An empty request instead of the real one must never leave. */
export function assertBodyKept(body: ArrayBuffer): void {
  if (uses.get(body)?.over) throw new Error("The body of this request has already been released.");
}

/** The whole body from its start. */
export async function* bodyPieces(body: ArrayBuffer): AsyncGenerator<Uint8Array, void, undefined> {
  assertBodyKept(body);
  if (body.byteLength <= PIECE_BYTES) { yield new Uint8Array(body); return; }
  const use = uses.get(body) ?? { readers: 0, over: false };
  uses.set(body, use);
  use.readers++;
  try {
    for (let at = 0, size = body.byteLength; at < size; at += PIECE_BYTES) yield new Uint8Array(body.slice(at, at + PIECE_BYTES));
  } finally {
    use.readers--;
    free(body, use);
  }
}

/** Nobody will send these bytes again. The memory goes now, or when the last reader has ended. */
export function releaseBody(body: ArrayBufferLike): void {
  const buffer = body as ArrayBuffer, use = uses.get(buffer);
  // Small, or taken by another transport, or never sent: then the garbage collector decides.
  if (use === undefined || use.over) return;
  use.over = true;
  free(buffer, use);
}
