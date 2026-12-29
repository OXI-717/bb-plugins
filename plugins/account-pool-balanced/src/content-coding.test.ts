import zlib from "node:zlib";
import { expect, it } from "vitest";
import { readableBody, UnreadableBody } from "./content-coding.js";
import { LargeRequests, LargeRequestsBusy, MAX_REQUEST_BYTES, ORDINARY_REQUEST_BYTES, RequestTooLarge } from "./request-limit.js";

const text = JSON.stringify({ model: "gpt-fixture", input: "x".repeat(1_000) }), plain = Buffer.from(text);
const read = (body: Uint8Array, coding: string | null) => Buffer.from(readableBody(body, coding)).toString();

it("reads the codings that a provider takes", () => {
  expect(readableBody(plain, null)).toBe(plain);
  expect(readableBody(plain, "identity")).toBe(plain);
  expect(readableBody(new Uint8Array(), "unknown")).toHaveLength(0);
  expect(read(zlib.zstdCompressSync(plain), "zstd")).toBe(text);
  expect(read(zlib.gzipSync(plain), " GZIP ")).toBe(text);
  expect(read(zlib.brotliCompressSync(plain), "br")).toBe(text);
  expect(read(zlib.deflateSync(plain), "deflate")).toBe(text);
  expect(read(zlib.zstdCompressSync(zlib.gzipSync(plain)), "gzip, zstd")).toBe(text);
});

it("refuses what it cannot read", () => {
  for (const coding of ["unknown", "constructor", "gzip", "gzip, gzip, gzip"]) expect(() => readableBody(plain, coding)).toThrow(UnreadableBody);
});

it("asks for memory before a small body grows past an ordinary one, and never past the limit", () => {
  const packed = (size: number) => zlib.zstdCompressSync(Buffer.alloc(size));
  const asked: number[] = [], take = (bytes: number) => { asked.push(bytes); };
  expect(readableBody(packed(ORDINARY_REQUEST_BYTES), "zstd", take)).toHaveLength(ORDINARY_REQUEST_BYTES);
  expect(asked).toEqual([]);
  const large = packed(ORDINARY_REQUEST_BYTES + 1);
  expect(large.length).toBeLessThan(10_000);
  expect(() => readableBody(large, "zstd")).toThrow(RequestTooLarge);
  expect(readableBody(large, "zstd", take)).toHaveLength(ORDINARY_REQUEST_BYTES + 1);
  expect(asked).toEqual([2 * MAX_REQUEST_BYTES]);
  expect(() => readableBody(packed(MAX_REQUEST_BYTES + 1), "zstd", take)).toThrow(RequestTooLarge);
  // The memory is the one that large requests share.
  const place = new LargeRequests();
  for (let n = 0; n < 2; n++) place.open("one").take(2 * MAX_REQUEST_BYTES);
  expect(() => readableBody(large, "zstd", place.open("one").take)).toThrow(LargeRequestsBusy);
});
