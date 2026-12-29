import zlib from "node:zlib";
import { MAX_REQUEST_BYTES, RequestTooLarge } from "./request-limit.js";

/** The body has a coding that Pooler cannot undo, so the rules for its model cannot be checked. */
export class UnreadableBody extends Error {}

const DECODERS: Readonly<Record<string, ((body: Uint8Array, options: { maxOutputLength: number }) => Uint8Array) | undefined>> = {
  // Only Node 22.15 and later have it.
  zstd: zlib.zstdDecompressSync, gzip: zlib.gunzipSync, "x-gzip": zlib.gunzipSync, br: zlib.brotliDecompressSync, deflate: zlib.inflateSync,
};
const MAX_CODINGS = 2;

/** What the caller wrote before it packed the body. For reading only: the provider gets the original bytes. */
export function readableBody(body: Uint8Array, contentEncoding: string | null, limit = MAX_REQUEST_BYTES): Uint8Array {
  const codings = (contentEncoding ?? "").toLowerCase().split(",").map(name => name.trim()).filter(name => name && name !== "identity");
  if (!body.length || !codings.length) return body;
  if (codings.length > MAX_CODINGS) throw new UnreadableBody();
  return codings.reduceRight((packed, name) => {
    const decode = Object.hasOwn(DECODERS, name) ? DECODERS[name] : undefined;
    if (!decode) throw new UnreadableBody();
    try { return decode(packed, { maxOutputLength: limit }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new RequestTooLarge();
      throw new UnreadableBody();
    }
  }, body);
}
