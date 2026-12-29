import zlib from "node:zlib";
import { COPIES, MAX_REQUEST_BYTES, ORDINARY_REQUEST_BYTES, RequestTooLarge } from "./request-limit.js";

/** The body has a coding that Pooler cannot undo, so the rules for its model cannot be checked. */
export class UnreadableBody extends Error {}

const CHUNK_BYTES = 256 * 1024;
const DECODERS: Readonly<Record<string, ((options: { chunkSize: number }) => zlib.Gunzip | zlib.BrotliDecompress | zlib.Inflate) | undefined>> = {
  // Only Node 22.15 and later have it.
  zstd: zlib.createZstdDecompress, gzip: zlib.createGunzip, "x-gzip": zlib.createGunzip, br: zlib.createBrotliDecompress, deflate: zlib.createInflate,
};

/**
 * What the caller wrote before it packed the body. For reading only: the provider gets the original bytes.
 * It is unpacked outside the event loop, and not before its `turn`. A few packed bytes can stand for very many, so `grow` is
 * asked for memory, as much as is needed next, before more than an ordinary body is unpacked. Without `grow` only an ordinary one is.
 */
export async function readableBody(body: Uint8Array, contentEncoding: string | null,
  { turn, grow, signal }: { turn?: () => Promise<void>; grow?: (bytes: number) => void; signal?: AbortSignal } = {}): Promise<Uint8Array> {
  const coding = (contentEncoding ?? "").trim().toLowerCase();
  if (!body.length || !coding || coding === "identity") return body;
  const create = Object.hasOwn(DECODERS, coding) ? DECODERS[coding] : undefined;
  if (!create) throw new UnreadableBody();
  await turn?.();
  signal?.throwIfAborted();
  const decoder = create({ chunkSize: CHUNK_BYTES });
  const stop = () => { decoder.destroy(); };
  signal?.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0, room = ORDINARY_REQUEST_BYTES, taken = 0;
  try {
    decoder.end(body);
    for await (const chunk of decoder as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES || size > room && !grow) throw new RequestTooLarge();
      if (size > room) {
        room = Math.min(room + ORDINARY_REQUEST_BYTES, MAX_REQUEST_BYTES);
        grow!(COPIES * (room - taken));
        taken = room;
      }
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
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
}
