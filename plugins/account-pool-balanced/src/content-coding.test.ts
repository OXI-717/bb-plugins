import crypto from "node:crypto";
import zlib from "node:zlib";
import { expect, it, vi } from "vitest";
import { outlinePacked, UnreadableBody } from "./content-coding.js";
import { providerHub } from "./provider-hub-fixture.js";
import { READ_HERE_BYTES, LARGE_REQUESTS_CLIENT_BYTES, LargeRequests, LargeRequestsBusy, MAX_REQUEST_BYTES, ORDINARY_REQUEST_BYTES, RequestTooLarge } from "./request-limit.js";

const MIB = 1024 * 1024;
const plain = Buffer.from(JSON.stringify({ model: "gpt-fixture", input: "x".repeat(1_000) }));
/** A request of exactly so many bytes. */
const sized = (size: number) => { const start = '{"model":"gpt-fixture","input":"'; return Buffer.concat([Buffer.from(start), Buffer.alloc(size - start.length - 2, "x"), Buffer.from('"}')]); };
const read = async (...args: Parameters<typeof outlinePacked>) => (await outlinePacked(...args))?.texts.model;
const signal = () => new AbortController().signal;

it("reads the codings that a provider takes", async () => {
  expect(await outlinePacked(plain, null)).toBeUndefined();
  expect(await outlinePacked(plain, "identity")).toBeUndefined();
  expect(await outlinePacked(new Uint8Array(), "unknown")).toBeUndefined();
  for (const body of [plain, sized(READ_HERE_BYTES), sized(READ_HERE_BYTES + 1)]) {
    expect(await read(zlib.zstdCompressSync(body), "zstd")).toBe("gpt-fixture");
    expect(await read(zlib.gzipSync(body), " GZIP ")).toBe("gpt-fixture");
    expect(await read(zlib.brotliCompressSync(body), "br")).toBe("gpt-fixture");
    expect(await read(zlib.deflateSync(body), "deflate")).toBe("gpt-fixture");
  }
  // It does not pack well, so it goes to the thread in several pieces.
  const noise = Buffer.from(JSON.stringify({ model: "gpt-fixture", input: crypto.randomBytes(8 * MIB).toString("base64") }));
  expect(await read(zlib.gzipSync(noise, { level: 1 }), "gzip")).toBe("gpt-fixture");
}, 30_000);

it("refuses what it cannot read", async () => {
  for (const coding of ["unknown", "constructor", "zstd", "gzip", "gzip, zstd"]) await expect(outlinePacked(plain, coding)).rejects.toThrow(UnreadableBody);
  const large = zlib.zstdCompressSync(sized(20 * MIB), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
  for (const body of [large.subarray(0, -1), Buffer.concat([large.subarray(0, -4), Buffer.alloc(4)])]) {
    const outcome = await outlinePacked(body, "zstd").then(outline => outline?.texts.model, (error: Error) => error.constructor);
    // Node may take a body without its last bytes for whole. What it has read is whole JSON then.
    expect([UnreadableBody, "gpt-fixture"]).toContain(outcome);
  }
  await expect(outlinePacked(zlib.zstdCompressSync(sized(20 * MIB).subarray(0, -1)), "zstd")).rejects.toThrow(UnreadableBody);
}, 30_000);

it("asks for memory step by step, before a small body grows past an ordinary one", async () => {
  const asked: number[] = [], grow = (bytes: number) => { asked.push(bytes); };
  expect(await read(zlib.zstdCompressSync(sized(ORDINARY_REQUEST_BYTES)), "zstd", { grow })).toBe("gpt-fixture");
  expect(asked).toEqual([]);
  const large = zlib.zstdCompressSync(sized(40 * MIB));
  expect(large.length).toBeLessThan(10_000);
  expect(await read(large, "zstd", { grow })).toBe("gpt-fixture");
  // Both copies of 32 MiB, and then of the 16 MiB that follow.
  expect(asked).toEqual([64 * MIB, 32 * MIB]);
  await expect(outlinePacked(zlib.zstdCompressSync(sized(MAX_REQUEST_BYTES + 1)), "zstd", { grow })).rejects.toThrow(RequestTooLarge);
  await expect(outlinePacked(large, "zstd", { grow: () => { throw new LargeRequestsBusy(); } })).rejects.toThrow(LargeRequestsBusy);
}, 30_000);

it("stops when the caller has left", async () => {
  const abort = new AbortController(), gone = Error("gone");
  await expect(outlinePacked(zlib.zstdCompressSync(sized(40 * MIB)), "zstd", { signal: abort.signal, grow: () => { abort.abort(gone); } })).rejects.toBe(gone);
  await expect(outlinePacked(zlib.zstdCompressSync(plain), "zstd", { signal: abort.signal })).rejects.toBe(gone);
}, 30_000);

it("unpacks bodies one after another and gives each place back", async () => {
  const large = new LargeRequests(), abort = new AbortController();
  const [first, second, third] = [large.unpacking("one", signal()), large.unpacking("one", abort.signal), large.unpacking("one", signal())];
  await first!.turn();
  first!.grow(LARGE_REQUESTS_CLIENT_BYTES);
  const order: string[] = [];
  const left = second!.turn().catch(() => { order.push("left"); second!.release(); });
  const next = third!.turn().then(() => { third!.grow(LARGE_REQUESTS_CLIENT_BYTES); order.push("next"); });
  abort.abort();
  await left;
  // The one that left does not let the next one in before the first has ended.
  await new Promise(resolve => setImmediate(resolve));
  expect(order).toEqual(["left"]);
  first!.release();
  await next;
  expect(order).toEqual(["left", "next"]);
  third!.release();
  const place = large.open("one");
  place.take(LARGE_REQUESTS_CLIENT_BYTES);
  const refused = large.unpacking("one", signal());
  expect(() => refused.grow(1)).toThrow(LargeRequestsBusy);
  refused.release();
  place.release();
  large.unpacking("one", signal()).grow(LARGE_REQUESTS_CLIENT_BYTES);
}, 30_000);

const codexBody = (size: number, model = "gpt-fixture") => zlib.zstdCompressSync(JSON.stringify({ model, input: "x".repeat(size) }));
const init = (body: Uint8Array, more: RequestInit = {}) => ({ ...more, body: body as BodyInit, headers: { "content-encoding": "zstd", ...more.headers as Record<string, string> } });

it("takes many large packed bodies of one client at once", async () => {
  const f = await providerHub("codex", () => Response.json({}), { maxConcurrentRequestsPerAccount: 32 });
  // Together they would need more memory than one client may have.
  const body = codexBody(40 * MIB);
  const answers = await Promise.all(Array.from({ length: 6 }, () => f.send("key", "v1/responses", init(body))));
  expect(answers.map(answer => answer.status)).toEqual(Array(6).fill(200));
  expect(f.sent).toHaveLength(6);
}, 30_000);

it("unpacks nothing of a body that waits for its turn", async () => {
  // Every decoder is ended with its input when it starts and destroyed when it is over.
  let running = 0, most = 0, started = 0;
  const { end, destroy } = zlib.ZstdDecompress.prototype;
  const ended = vi.spyOn(zlib.ZstdDecompress.prototype, "end").mockImplementation(function (this: zlib.ZstdDecompress, ...args: unknown[]) {
    started++; most = Math.max(most, ++running);
    return Reflect.apply(end, this, args);
  });
  const destroyed = vi.spyOn(zlib.ZstdDecompress.prototype, "destroy").mockImplementation(function (this: zlib.ZstdDecompress, ...args: unknown[]) {
    if (!this.destroyed) running--;
    return Reflect.apply(destroy, this, args);
  });
  try {
    const f = await providerHub("codex", () => Response.json({}), { maxConcurrentRequestsPerAccount: 32 });
    const large = (f.hub as unknown as { largeRequests: Pick<LargeRequests, "unpacking"> & { total: number } }).largeRequests;
    const first = large.unpacking("another", signal()), arrived = vi.spyOn(large, "unpacking");
    await first.turn();
    const bodies = [codexBody(1_000), codexBody(17 * MIB)];
    const aborts = Array.from({ length: 24 }, () => new AbortController());
    const answers = aborts.map((abort, n) => f.send("key", "v1/responses", init(bodies[n % 2]!, { signal: abort.signal })));
    await vi.waitFor(() => expect(arrived).toHaveBeenCalledTimes(24));
    await new Promise(resolve => setImmediate(resolve));
    expect([started, large.total]).toEqual([0, 0]);
    for (const abort of aborts.slice(0, 18)) abort.abort();
    expect((await Promise.all(answers.slice(0, 18))).map(answer => answer.status)).toEqual(Array(18).fill(499));
    expect([started, large.total]).toEqual([0, 0]);
    first.release();
    expect((await Promise.all(answers.slice(18))).map(answer => answer.status)).toEqual(Array(6).fill(200));
    expect([started, most, running, large.total]).toEqual([6, 1, 0, 0]);
    expect(f.sent).toHaveLength(6);
  } finally { ended.mockRestore(); destroyed.mockRestore(); }
}, 30_000);

it("counts an unpacked body with the large requests of its client", async () => {
  const open: ReadableStreamDefaultController<Uint8Array>[] = [];
  const f = await providerHub("codex", () => new Response(new ReadableStream<Uint8Array>({ start(controller) { open.push(controller); controller.enqueue(Buffer.from("data: {}\n\n")); } }),
    { headers: { "content-type": "text/event-stream" } }), { maxConcurrentRequestsPerAccount: 32 });
  const announced = () => f.send("key", "v1/responses", { body: "{}", headers: { "content-length": String(MAX_REQUEST_BYTES) } });
  const held = [await announced(), await announced()];
  expect(held.map(answer => answer.status)).toEqual([200, 200]);
  const large = codexBody(17 * MIB);
  const refused = await f.send("key", "v1/responses", init(large));
  expect([refused.status, refused.headers.get("x-bb-pool-error"), refused.headers.get("retry-after")]).toEqual([503, "POOL_LARGE_REQUESTS_BUSY", "10"]);
  expect(f.sent).toHaveLength(2);
  expect((await f.send("key", "v1/responses", init(codexBody(1_000)))).status).toBe(200);
  await held[0]!.body!.cancel();
  expect((await f.send("key", "v1/responses", init(large))).status).toBe(200);
}, 30_000);

it("gives the memory of a canceled request back", async () => {
  const f = await providerHub("codex", () => Response.json({}), { maxConcurrentRequestsPerAccount: 32 });
  const body = codexBody(40 * MIB);
  const aborts = Array.from({ length: 4 }, () => new AbortController());
  const answers = aborts.map(abort => f.send("key", "v1/responses", init(body, { signal: abort.signal })));
  setTimeout(() => { for (const abort of aborts) abort.abort(); }, 5);
  for (const answer of await Promise.allSettled(answers)) if (answer.status === "fulfilled") expect([200, 499]).toContain(answer.value.status);
  const large = (f.hub as unknown as { largeRequests: { total: number } }).largeRequests;
  await vi.waitFor(() => expect(large.total).toBe(0));
  expect((await f.send("key", "v1/responses", init(body))).status).toBe(200);
}, 30_000);

it("does not let a body pass whose model it could not see", async () => {
  const f = await providerHub("codex", () => Response.json({}));
  const whole = codexBody(10), skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 1, 0, 0, 0, 0]);
  // Node reads only the first frame, and a provider may read all of them.
  for (const body of [Buffer.concat([zlib.zstdCompressSync(""), whole]), Buffer.concat([skippable, whole]), whole.subarray(0, -6), zlib.zstdCompressSync("[]")]) {
    const refused = await f.send("machine", "v1/responses", init(body));
    expect([refused.status, refused.headers.get("x-bb-pool-error")]).toEqual([415, "POOL_BODY_CODING"]);
  }
  expect(f.sent).toHaveLength(0);
  expect((await f.send("machine", "v1/responses", init(whole))).status).toBe(200);
}, 30_000);
