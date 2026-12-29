import zlib from "node:zlib";
import { COPIES, MAX_REQUEST_BYTES, ORDINARY_REQUEST_BYTES, RequestTooLarge } from "./request-limit.js";

/** The body has a coding that Pooler cannot undo, so the rules for its model cannot be checked. */
export class UnreadableBody extends Error {}

const DECODERS: Readonly<Record<string, ((body: Uint8Array, options: { maxOutputLength: number }) => Uint8Array) | undefined>> = {
  // Only Node 22.15 and later have it.
  zstd: zlib.zstdDecompressSync, gzip: zlib.gunzipSync, "x-gzip": zlib.gunzipSync, br: zlib.brotliDecompressSync, deflate: zlib.inflateSync,
};
const MAX_CODINGS = 2;

/**
 * What the caller wrote before it packed the body. For reading only: the provider gets the original bytes.
 * A few packed bytes can stand for very many, so `take` is asked for memory before more than an ordinary
 * body is unpacked. Without `take` only an ordinary one is.
 */
export function readableBody(body: Uint8Array, contentEncoding: string | null, take?: (bytes: number) => void): Uint8Array {
  const codings = (contentEncoding ?? "").toLowerCase().split(",").map(name => name.trim()).filter(name => name && name !== "identity");
  if (!body.length || !codings.length) return body;
  if (codings.length > MAX_CODINGS) throw new UnreadableBody();
  let limit = ORDINARY_REQUEST_BYTES;
  return codings.reduceRight((packed, name) => {
    const decode = Object.hasOwn(DECODERS, name) ? DECODERS[name] : undefined;
    if (!decode) throw new UnreadableBody();
    const unpack = () => {
      try { return decode(packed, { maxOutputLength: limit }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") return null;
        throw new UnreadableBody();
      }
    };
    let whole = unpack();
    if (!whole && take && limit < MAX_REQUEST_BYTES) {
      take(COPIES * MAX_REQUEST_BYTES);
      limit = MAX_REQUEST_BYTES;
      whole = unpack();
    }
    if (!whole) throw new RequestTooLarge();
    return whole;
  }, body);
}
