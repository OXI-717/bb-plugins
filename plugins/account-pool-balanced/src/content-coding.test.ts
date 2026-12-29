import zlib from "node:zlib";
import { expect, it } from "vitest";
import { readableBody, UnreadableBody } from "./content-coding.js";
import { RequestTooLarge } from "./request-limit.js";

const text = JSON.stringify({ model: "gpt-fixture", input: "x".repeat(1_000) }), plain = Buffer.from(text);
const read = (body: Uint8Array, coding: string | null, limit?: number) => Buffer.from(readableBody(body, coding, limit)).toString();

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

it("refuses what it cannot read and what would grow past the limit", () => {
  for (const coding of ["unknown", "constructor", "gzip", "gzip, gzip, gzip"]) expect(() => readableBody(plain, coding)).toThrow(UnreadableBody);
  for (const [body, coding] of [[zlib.zstdCompressSync(plain), "zstd"], [zlib.gzipSync(plain), "gzip"], [zlib.brotliCompressSync(plain), "br"]] as const) {
    expect(() => readableBody(body, coding, 100)).toThrow(RequestTooLarge);
    expect(read(body, coding, plain.length)).toBe(text);
  }
});
