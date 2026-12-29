import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import { build } from "esbuild";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { outlineBody, outlineInThread } from "./body-outline.js";
import { MODEL_RULE_PROVIDERS } from "./contracts.js";
import type { ProviderAdapter } from "./provider-adapter.js";
import { providerHub } from "./provider-hub-fixture.js";
import { MAX_REQUEST_VALUES, READ_HERE_BYTES, READ_HERE_VALUES, RequestTooComplex } from "./request-limit.js";

// Node announces every thread that starts. One that has ended has the number -1.
let threads: Worker[] = [], most = 0;
const running = () => threads.filter(thread => thread.threadId !== -1).length;
const started = (thread: Worker) => { threads.push(thread); most = Math.max(most, running()); };
beforeEach(() => { threads = []; most = 0; process.on("worker", started); });
afterEach(() => { process.off("worker", started); });

const pad = "x".repeat(READ_HERE_BYTES);
const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hi" }] }];
const bodies: Record<string, Uint8Array> = Object.fromEntries(Object.entries({
  claude: { model: "claude-opus-fixture", metadata: { user_id: JSON.stringify({ session_id: "s-1", parent_session_id: "s-0", account_uuid: null }) }, messages: [{ role: "user", content: "Hi" }] },
  olderClaude: { model: "claude-fixture", metadata: { user_id: "user_a_account_b_session_11111111-2222-3333-4444-555555555555" }, messages: [] },
  codex: { model: "gpt-fixture", stream: true, store: false, input, tools: [{ type: "function" }], reasoning: { effort: "high" }, service_tier: "priority", prompt_cache_key: "cache-1",
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "t-1", parent_thread_id: "t-0" }) } },
  codexOwnTools: { model: "gpt-fixture", stream: true, store: false, input, tools: [{ type: "web_search" }], client_metadata: { session_id: "s-1", "x-codex-parent-thread-id": "s-0" } },
  chat: { model: "big-pickle", messages: [{ role: "user", content: "Hi" }] },
  both: { model: "model-one", messages: [], input: "Hi" },
  noModel: { messages: [] }, oddModel: { model: 5, messages: [] }, longModel: { model: `model-${"m".repeat(3000)}` },
  oddMetadata: { model: "model-one", metadata: ["x"], client_metadata: "x", reasoning: null, tools: {} },
  longTexts: { model: "model-one", prompt_cache_key: pad, metadata: { user_id: pad } },
}).map(([name, value]) => [name, Buffer.from(JSON.stringify({ ...value, pad: `${pad}é"\\[,` }))]));
const other: Record<string, Uint8Array> = { list: Buffer.from(`["${pad}"]`), broken: Buffer.from(`{"model":"model-one","x":"${pad}`),
  noUtf8: Buffer.concat([bodies.codex!.subarray(0, -1), Buffer.from([0x2c, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])]) };
const inThread = (body: Uint8Array, options?: Parameters<typeof outlineInThread>[2]) => outlineInThread(zlib.gzipSync(body), "createGunzip", options);

it.each(MODEL_RULE_PROVIDERS)("%s reads the same here and in a thread", async provider => {
  const f = await providerHub(provider, () => Response.json({}));
  const adapter = (f.hub as unknown as { options: { adapters: Map<string, ProviderAdapter> } }).options.adapters.get(provider)!;
  const read = (parsed: ReturnType<ProviderAdapter["parseRequest"]>) => ({ ...parsed, forAccount: undefined });
  for (const [name, body] of Object.entries({ ...bodies, ...other })) {
    const outline = await inThread(body);
    if (outline === null) { expect(outlineBody(body), name).toBeNull(); continue; }
    expect(outline.request).toBeUndefined();
    expect(JSON.stringify(outline).length).toBeLessThan(5_000);
    const plain = read(adapter.parseRequest(body, new Headers()));
    expect(read(adapter.parseRequest(body, new Headers(), undefined, outline)), name).toEqual(plain);
    if (name === "claude" && provider === "claude") expect(plain).toMatchObject({ model: "claude-opus-fixture", affinityId: "session:s-1", parentAffinityId: "session:s-0" });
    if (name === "codex" && provider === "codex") expect(plain).toMatchObject({ affinityId: "session:t-1", parentAffinityId: "session:t-0",
      codex: { effort: "high", tier: "priority" }, codexReplay: { sameRoute: true, otherAccount: true } });
    if (name === "noUtf8" && provider === "codex") expect(plain).toMatchObject({ model: "gpt-fixture", codexReplay: { sameRoute: false } });
    if (name === "chat" && provider === "opencode-go") expect(plain.wire).toEqual({ chat: true, free: true });
  }
  expect(running()).toBe(0);
}, 30_000);

it("works as the plugin is built", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "outline-"));
  try {
    const outfile = path.join(dir, "built.mjs");
    // BB builds a plugin with these options: names are cut, and a mark is added to each named function.
    await build({ entryPoints: [fileURLToPath(new URL("./body-outline.ts", import.meta.url))], outfile, bundle: true, minify: true, keepNames: true, platform: "node", format: "esm", logLevel: "silent" });
    const built = await import(/* @vite-ignore */ pathToFileURL(outfile).href) as { outlineInThread: typeof outlineInThread };
    for (const [name, body] of Object.entries(bodies)) expect(await built.outlineInThread(zlib.zstdCompressSync(body), "createZstdDecompress"), name).toEqual({ ...outlineBody(body), request: undefined });
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}, 30_000);

it("ends the thread with its time, with the caller and with too many values", async () => {
  const large = Buffer.from(`{"model":"model-one","x":"${"x".repeat(20 * READ_HERE_BYTES)}"}`);
  await expect(inThread(large, { limitMs: 1 })).rejects.toThrow(RequestTooComplex);
  expect([threads.length, running()]).toEqual([1, 0]);
  const abort = new AbortController(), gone = Error("gone"), waiting = inThread(large, { signal: abort.signal });
  abort.abort(gone);
  await expect(waiting).rejects.toBe(gone);
  await expect(inThread(large, { signal: abort.signal })).rejects.toBe(gone);
  await expect(inThread(Buffer.from(`{"x":[${Array(2 * MAX_REQUEST_VALUES).fill("[]").join()}]}`))).rejects.toThrow(RequestTooComplex);
  await expect(inThread(large, { grow: () => { throw gone; } })).rejects.toBe(gone);
  expect(running()).toBe(0);
}, 30_000);

const packed = (mebibytes: number) => zlib.zstdCompressSync(JSON.stringify({ model: "model-one", messages: [{ role: "user", content: "x".repeat(mebibytes * READ_HERE_BYTES) }] }));
const init = (body: Uint8Array, signal?: AbortSignal) => ({ body: body as BodyInit, headers: { "content-encoding": "zstd" }, ...(signal && { signal }) });

it("neither parses nor puts together a large body in the event loop, and reads one at a time", async () => {
  const f = await providerHub("claude", () => Response.json({}), { maxConcurrentRequestsPerAccount: 32 });
  const body = packed(20), parse = vi.spyOn(JSON, "parse"), concat = vi.spyOn(Buffer, "concat"), decode = vi.spyOn(TextDecoder.prototype, "decode");
  let longest = 0;
  try {
    const answers = await Promise.all(Array.from({ length: 4 }, () => f.send("key", "claude/v1/messages", init(body))));
    expect(answers.map(answer => answer.status)).toEqual([200, 200, 200, 200]);
    longest = Math.max(...parse.mock.calls.map(([text]) => text?.length ?? 0), ...decode.mock.calls.map(([bytes]) => bytes?.byteLength ?? 0),
      ...concat.mock.calls.map(([chunks]) => chunks.reduce((size, chunk) => size + chunk.length, 0)));
  } finally { for (const spy of [parse, concat, decode]) spy.mockRestore(); }
  expect(longest).toBeLessThan(READ_HERE_BYTES);
  expect([threads.length, most, running()]).toEqual([4, 1, 0]);
  expect(f.sent.map(({ init: { body: sent } }) => Buffer.from(sent as ArrayBuffer).equals(body))).toEqual([true, true, true, true]);
}, 30_000);

it("parses a small packed body with many values in a thread, and an ordinary conversation here", async () => {
  const f = await providerHub("claude", () => Response.json({}));
  const parsed = async (body: Buffer) => {
    const parse = vi.spyOn(JSON, "parse");
    try {
      const answer = await f.send("key", "claude/v1/messages", init(zlib.zstdCompressSync(body)));
      await answer.text();
      return [answer.status, Math.max(0, ...parse.mock.calls.map(([text]) => text?.length ?? 0)) >= body.length, threads.length];
    } finally { parse.mockRestore(); }
  };
  // The body opens one object and one list and has one comma.
  const values = (count: number) => Buffer.from(`{"model":"model-one","x":[${Array(count - 2).fill("1").join()}]}`);
  const turns = Array.from({ length: 200 }, (_, n) => ({ role: n % 2 ? "assistant" : "user", content: [{ type: "text", text: "A sentence. ".repeat(200) }] }));
  const conversation = Buffer.from(JSON.stringify({ model: "model-one", messages: turns }));
  expect(conversation.length).toBeGreaterThan(READ_HERE_BYTES / 4);
  expect(await parsed(conversation)).toEqual([200, true, 0]);
  expect(await parsed(values(READ_HERE_VALUES))).toEqual([200, true, 0]);
  expect(await parsed(values(READ_HERE_VALUES + 1))).toEqual([200, false, 1]);
  expect(await parsed(values(MAX_REQUEST_VALUES + 1))).toEqual([413, false, 1]);
  expect(running()).toBe(0);
}, 30_000);

it("leaves no thread and no memory behind a canceled request or a stopped pool", async () => {
  const f = await providerHub("claude", () => Response.json({}), { maxConcurrentRequestsPerAccount: 32 });
  const { largeRequests: large, stopped } = f.hub as unknown as { largeRequests: { total: number }; stopped: AbortController };
  const body = packed(40), abort = new AbortController(), canceled = f.send("key", "claude/v1/messages", init(body, abort.signal));
  await vi.waitFor(() => expect(threads).toHaveLength(1), { interval: 1, timeout: 20_000 });
  abort.abort();
  expect((await canceled).status).toBe(499);
  expect([running(), large.total]).toEqual([0, 0]);
  const open = [f.send("key", "claude/v1/messages", init(body)), f.send("key", "claude/v1/messages", init(body))];
  await vi.waitFor(() => expect(threads).toHaveLength(2), { interval: 1, timeout: 20_000 });
  stopped.abort(new Error("stopped"));
  for (const answer of await Promise.all(open)) expect([answer.status, answer.headers.get("x-bb-pool-error")]).toEqual([503, "POOL_SHUTTING_DOWN"]);
  expect([threads.length, running(), large.total, f.sent.length]).toEqual([2, 0, 0, 0]);
}, 30_000);
