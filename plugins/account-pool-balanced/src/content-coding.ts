import zlib from "node:zlib";
import { CHUNK_BYTES, countBody, outlineBody, outlineInThread, type BodyOutline, type Decoder } from "./body-outline.js";
import { READ_HERE_BYTES, READ_HERE_VALUES } from "./request-limit.js";

/** The body has a coding that Pooler cannot undo, so the rules for its model cannot be checked. */
export class UnreadableBody extends Error {}

const DECODERS: Readonly<Record<string, Decoder>> = { zstd: "createZstdDecompress", gzip: "createGunzip", "x-gzip": "createGunzip", br: "createBrotliDecompress", deflate: "createInflate" };

/** What the caller wrote before it packed the body, or null when that is more than is read in the event loop. */
async function unpackSmall(body: Uint8Array, name: Decoder, signal?: AbortSignal): Promise<Uint8Array | null> {
  const decoder = zlib[name]({ chunkSize: CHUNK_BYTES });
  const stop = () => { decoder.destroy(); };
  signal?.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    decoder.end(body);
    for await (const chunk of decoder as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > READ_HERE_BYTES) return null;
      chunks.push(chunk);
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error === decoder.errored) throw new UnreadableBody();
    throw error;
  } finally {
    signal?.removeEventListener("abort", stop);
    decoder.destroy();
  }
  signal?.throwIfAborted();
  return Buffer.concat(chunks, size);
}

/**
 * What Pooler reads from a packed body; undefined when it is not packed. For reading only: the provider
 * gets the original bytes. Nothing is unpacked before its `turn`. What turns out to be large or to
 * have many values is unpacked and read in a thread, which asks `grow` for memory.
 */
export async function outlinePacked(body: Uint8Array, contentEncoding: string | null,
  { turn, grow, signal }: { turn?: () => Promise<void>; grow?: (bytes: number) => void; signal?: AbortSignal } = {}): Promise<BodyOutline | undefined> {
  const coding = (contentEncoding ?? "").trim().toLowerCase();
  if (!body.length || !coding || coding === "identity") return undefined;
  const decoder = Object.hasOwn(DECODERS, coding) ? DECODERS[coding]! : undefined;
  // Only Node 22.15 and later have zstd.
  if (!decoder || !zlib[decoder]) throw new UnreadableBody();
  await turn?.();
  signal?.throwIfAborted();
  const small = await unpackSmall(body, decoder, signal);
  const values = small && countBody(small);
  const outline = small === null || (values ?? 0) > READ_HERE_VALUES ? await outlineInThread(body, decoder, { grow, signal }) : outlineBody(small, values);
  // Node reads only the first frame of zstd and takes a broken one for its beginning. The provider
  // may read more than that, so what is no whole object must not pass as a body without a model.
  if (outline === null || outline.oddModel) throw new UnreadableBody();
  return { ...outline, request: undefined };
}
