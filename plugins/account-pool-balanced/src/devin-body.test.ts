import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import { build } from "esbuild";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rewriteDevinBody } from "./devin-adapter.js";
import { concat, rewriteDevinBody as before, varint } from "./devin-body-fixture.js";
import { providerHub } from "./provider-hub-fixture.js";
import { RequestTooComplex } from "./request-limit.js";

// Node announces every thread that starts. One that has ended has the number -1.
let threads: Worker[] = [], most = 0;
const running = () => threads.filter(thread => thread.threadId !== -1).length;
const started = (thread: Worker) => { threads.push(thread); most = Math.max(most, running()); };
beforeEach(() => { threads = []; most = 0; process.on("worker", started); });
afterEach(() => { process.off("worker", started); });

const MIB = 1024 * 1024, PROTO = "application/proto", CONNECT = "application/connect+proto";
const field = (number: number, content: Uint8Array) => concat([varint(number * 8 + 2), varint(content.length), content]);
const text = (value: string) => new TextEncoder().encode(value);
const metadata = field(1, concat([field(1, text("chisel")), field(3, text("client-token")), field(10, text("session-one"))]));
const message = (content: Uint8Array) => concat([metadata, Uint8Array.of(0x28, ...Array(9).fill(0xff), 1), field(21, text("model-one")), field(15, content),
  Uint8Array.of(0x31, ...Array(8).fill(7), 0x35, 1, 2, 3, 4)]);
const frame = (flag: number, content: Uint8Array) => { const header = Buffer.alloc(5); header[0] = flag; header.writeUInt32BE(content.length, 1); return Buffer.concat([header, content]); };
const talk = (size: number) => Buffer.from('A sentence, with "quotes".\n'.repeat(Math.ceil(size / 27)).slice(0, size));

/** Each with the number of threads it needs. */
const bodies: Record<string, [type: string, coding: string | null, body: Uint8Array, threads: number]> = {
  plain: [PROTO, null, message(talk(1_000)), 0],
  packed: [PROTO, "gzip", zlib.gzipSync(message(talk(100_000))), 0],
  frames: [CONNECT, null, Buffer.concat([frame(1, zlib.gzipSync(message(talk(9_000)))), frame(0, message(talk(9))), frame(2, text("{}"))]), 0],
  "packed frames": [CONNECT, " GZIP ", zlib.gzipSync(frame(1, zlib.gzipSync(message(talk(9_000))))), 0],
  empty: [PROTO, null, new Uint8Array(), 0],
  "large plain": [PROTO, null, message(randomBytes(MIB)), 1],
  "large packed": [PROTO, "gzip", zlib.gzipSync(message(talk(12 * MIB))), 1],
  "large noise": [PROTO, "gzip", zlib.gzipSync(message(randomBytes(3 * MIB))), 1],
  "large frames": [CONNECT, null, Buffer.concat([...Array(4).fill(frame(1, zlib.gzipSync(message(talk(2 * MIB))))), frame(2, text("{}"))]), 1],
  "many small fields": [PROTO, null, concat([metadata, ...Array(9_000).fill(field(15, text("x")))]), 1],
};
const WRONG: Record<string, [type: string, coding: string | null, body: Uint8Array]> = {
  "a coding": [PROTO, "br", metadata],
  "no gzip": [PROTO, "gzip", metadata],
  "too long inside": [PROTO, "gzip", zlib.gzipSync(Buffer.alloc(17 * MIB))],
  "too long": [PROTO, null, Buffer.alloc(17 * MIB)],
  "half a field": [PROTO, null, metadata.subarray(0, -3)],
  "a wire type": [PROTO, null, Uint8Array.of(0x0b)],
  "field 0": [PROTO, null, Uint8Array.of(0)],
  "half a frame": [CONNECT, null, Uint8Array.of(1, 0, 0)],
  "a frame flag": [CONNECT, null, frame(4, metadata)],
  "a frame length": [CONNECT, null, Uint8Array.of(0, 0, 0, 0, 9, 1)],
  "too many fields": [PROTO, null, concat(Array(100_001).fill(Uint8Array.of(0x28, 1)))],
};
const same = (made: Uint8Array, expected: Uint8Array, name: string) => expect(Buffer.compare(made, expected), name).toBe(0);
const refusal = async (work: () => unknown) => { try { await work(); } catch (error) { return (error as Error).message; } return null; };

it("sends the same bytes as before, a small body at once and a costly one from a thread", async () => {
  for (const [name, [type, coding, body, count]] of Object.entries(bodies)) {
    const arrived = Buffer.from(body), made = rewriteDevinBody(body, type, "account-pat", coding);
    expect(made instanceof Promise, name).toBe(count > 0);
    same(await made, before(body, type, "account-pat", coding), name);
    same(body, arrived, name);
    expect([threads.splice(0).length, running()], name).toEqual([count, 0]);
  }
}, 30_000);

it("refuses with the same words as before", async () => {
  for (const [name, [type, coding, body]] of Object.entries(WRONG)) {
    const words = await refusal(() => before(body, type, "account-pat", coding));
    expect(words, name).not.toBeNull();
    expect(await refusal(() => rewriteDevinBody(body, type, "account-pat", coding)), name).toBe(words);
  }
  expect(running()).toBe(0);
}, 30_000);

it("works as the plugin is built", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "devin-body-"));
  try {
    const outfile = path.join(dir, "built.mjs");
    // BB builds a plugin with these options: names are cut, and a mark is added to each named function.
    await build({ entryPoints: [fileURLToPath(new URL("./devin-adapter.ts", import.meta.url))], outfile, bundle: true, minify: true, keepNames: true, platform: "node", format: "esm", logLevel: "silent" });
    const built = await import(/* @vite-ignore */ pathToFileURL(outfile).href) as { rewriteDevinBody: typeof rewriteDevinBody };
    for (const [name, [type, coding, body]] of Object.entries(bodies)) same(await built.rewriteDevinBody(body, type, "account-pat", coding), before(body, type, "account-pat", coding), name);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}, 30_000);

it("ends the thread with its time, with the caller and before a body that stands for too much", async () => {
  const [type, coding, body] = bodies["large packed"]!, abort = new AbortController(), gone = Error("gone");
  await expect(rewriteDevinBody(body, type, "k", coding, { limitMs: 1 })).rejects.toThrow(RequestTooComplex);
  const waiting = rewriteDevinBody(body, type, "k", coding, { signal: abort.signal });
  abort.abort(gone);
  await expect(waiting).rejects.toBe(gone);
  await expect(rewriteDevinBody(body, type, "k", coding, { signal: abort.signal })).rejects.toBe(gone);
  const piece = frame(1, zlib.gzipSync(field(15, Buffer.alloc(15 * MIB))));
  await expect(rewriteDevinBody(Buffer.concat(Array(9).fill(piece)), CONNECT, "k")).rejects.toThrow("exceeds the protobuf limit");
  expect(running()).toBe(0);
}, 30_000);

it("rewrites one costly request at a time and packs nothing in the event loop", async () => {
  const f = await providerHub("devin", () => new Response(new Uint8Array()), { maxConcurrentRequestsPerAccount: 32 });
  const [type, coding, body] = bodies["large packed"]!;
  const send = (signal?: AbortSignal) => f.send("key", "devin/exa.api_server_pb.ApiServerService/GetChatMessage",
    { body: body as BodyInit, headers: { "content-type": type, "content-encoding": coding! }, ...(signal && { signal }) });
  const pack = vi.spyOn(zlib, "gzipSync");
  try {
    const abort = new AbortController(), left = send(abort.signal), stay = [send(), send(), send()];
    await vi.waitFor(() => expect(threads.length).toBeGreaterThan(0), { interval: 1, timeout: 20_000 });
    abort.abort();
    expect((await left).status).toBe(499);
    expect((await Promise.all(stay)).map(answer => answer.status)).toEqual([200, 200, 200]);
    expect(pack).not.toHaveBeenCalled();
  } finally { pack.mockRestore(); }
  expect([most, running(), f.sent.length]).toEqual([1, 0, 3]);
  for (const { init } of f.sent) same(Buffer.from(init.body as ArrayBuffer), before(body, type, "synthetic-account-key", coding), "sent");
}, 30_000);
