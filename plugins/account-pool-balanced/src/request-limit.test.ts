import fs from "node:fs/promises";
import { createServer, request as open, type ClientRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { providerHub } from "./provider-hub-fixture.js";
import { MAX_REQUEST_BYTES, readRequestBody } from "./request-limit.js";
import { listenPool } from "./standalone/http.js";
import { openPool } from "./standalone/runtime.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const MIB = 1024 * 1024;
/** One block sent many times: a large request that takes no memory here. */
function stream(mebibytes: number) {
  const block = new Uint8Array(MIB).fill(32);
  let left = mebibytes;
  return new ReadableStream<Uint8Array>({ pull(controller) { if (left-- > 0) controller.enqueue(block); else controller.close(); } }, { highWaterMark: 0 });
}

async function standalone() {
  const received: number[] = [];
  const provider = createServer((request, response) => {
    let size = 0;
    request.on("data", chunk => { size += chunk.length; }).on("end", () => { received.push(size); response.setHeader("content-type", "application/json"); response.end("{}"); });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise(resolve => { provider.close(resolve); provider.closeAllConnections(); }));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "request-limit-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const pool = await openPool(dir, { vpnOnlyProviders: [], anthropicUpstreamBaseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}` });
  cleanups.push(() => pool.close());
  await pool.accounts.add({ provider: "claude", kind: "api-key", label: "fixture", email: null, accountUuid: null, subscriptionType: null, rateLimitTier: null, enabled: true, priority: 0 },
    { kind: "api-key", apiKey: "synthetic-upstream" });
  const token = await pool.tokens.forHost("client");
  const server = await listenPool(pool, { port: 0 });
  cleanups.push(() => server.close());
  const waiting: ClientRequest[] = [];
  /** Requests that announce the largest size and then send nothing, until the server refuses one. */
  const announce = async (client: string, count: number) => {
    const headers = { "x-api-key": await pool.tokens.forHost(client), "content-type": "application/json", "content-length": MAX_REQUEST_BYTES };
    return new Promise<unknown>(resolve => {
      for (let i = 0; i < count; i++) {
        const request = open(`${server.url}/v1/messages`, { method: "POST", headers, agent: false });
        waiting.push(request);
        request.on("error", () => {}).on("response", response => resolve([response.statusCode, response.headers["x-bb-pool-error"]])).flushHeaders();
      }
    });
  };
  const hangUp = () => { for (const request of waiting) request.destroy(); };
  return { received, announce, hangUp, send: (body: BodyInit) => fetch(`${server.url}/v1/messages`, { method: "POST", duplex: "half", body, headers: { "x-api-key": token, "content-type": "application/json" } } as RequestInit) };
}

it("takes a long conversation with images, through BB and in the standalone server", async () => {
  const body = JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1, messages: [{ role: "user", content: "x".repeat(40 * MIB) }] });
  const f = await providerHub("claude", () => Response.json({}));
  expect((await f.send("key", "v1/messages", { headers: { "content-type": "application/json" }, body })).status).toBe(200);
  expect((f.sent[0]!.init.body as ArrayBuffer).byteLength).toBe(body.length);
  const s = await standalone();
  expect([(await s.send(body)).status, s.received]).toEqual([200, [body.length]]);
});

it("refuses the same size through BB and in the standalone server before the provider sees it", async () => {
  const over = MAX_REQUEST_BYTES / MIB + 1;
  const f = await providerHub("claude", () => Response.json({}));
  // By the announced length alone, and by what arrives when no length was announced.
  for (const init of [{ headers: { "content-length": String(MAX_REQUEST_BYTES + 1) }, body: "{}" }, { body: stream(over), duplex: "half" }]) {
    const response = await f.send("key", "v1/messages", init as RequestInit);
    expect([response.status, response.headers.get("x-bb-pool-error")]).toEqual([413, "POOL_REQUEST_TOO_LARGE"]);
    expect(await response.text()).toContain(`${MAX_REQUEST_BYTES / MIB} MiB`);
  }
  expect(f.sent).toEqual([]);
  const s = await standalone();
  // The server may close the connection while the rest is still on its way.
  const status = await s.send(stream(over)).then(response => response.status, () => 413);
  expect([status, s.received]).toEqual([413, []]);
});

it("asks for memory before it reads a large body, and for none when the body is ordinary", async () => {
  const asked = async (mebibytes: number, announced: number | null) => {
    const taken: number[] = [];
    await readRequestBody(stream(mebibytes) as never, announced === null ? null : String(announced * MIB), bytes => { taken.push(bytes / MIB); });
    return taken;
  };
  expect(await asked(16, null)).toEqual([]);
  expect(await asked(16, 16)).toEqual([]);
  // Both copies count.
  expect(await asked(17, 17)).toEqual([34]);
  expect(await asked(17, null)).toEqual([256]);
  // More arrives than was announced.
  expect(await asked(21, 20)).toEqual([40, 216]);
});

it("never holds more than it has asked for", async () => {
  const buffers = () => process.memoryUsage().arrayBuffers;
  const before = buffers();
  let asked = 0, most = 0;
  const parts = async function* () { for (let i = 0; i < 64; i++) { yield new Uint8Array(MIB); most = Math.max(most, buffers() - before); } };
  const body = await readRequestBody(parts(), String(64 * MIB), bytes => { asked += bytes; });
  most = Math.max(most, buffers() - before);
  expect(body.length).toBe(64 * MIB);
  expect(most).toBeLessThanOrEqual(asked + 4 * MIB);
});

it("holds the memory of a large request until its answer is delivered, for each client and for all", async () => {
  const event = 'event: message_start\ndata: {"type":"message_start"}\n\n';
  const answers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const f = await providerHub("claude", () => new Response(new ReadableStream<Uint8Array>({ start(controller) { answers.push(controller); controller.enqueue(new TextEncoder().encode(event)); } }), { headers: { "content-type": "text/event-stream" } }), { maxConcurrentRequestsPerAccount: 32 });
  const large = (from: "key" | "machine", signal?: AbortSignal) => f.send(from, "v1/messages", { headers: { "content-length": String(MAX_REQUEST_BYTES) }, body: "{}", signal });
  const abort = new AbortController();
  const first = await large("key"), second = await large("key", abort.signal);
  const refused = await large("key");
  expect([first.status, second.status, refused.status, refused.headers.get("x-bb-pool-error"), refused.headers.get("retry-after")])
    .toEqual([200, 200, 503, "POOL_LARGE_REQUESTS_BUSY", "10"]);
  expect(answers).toHaveLength(2);
  // An ordinary request and another client go on.
  expect((await f.send("key", "v1/messages", { body: "{}" })).status).toBe(200);
  const third = await large("machine");
  expect(third.status).toBe(200);
  // Delivered to the end, canceled and broken off by the client: each gives its memory back.
  answers[0]!.close();
  expect(await first.text()).toBe(event);
  const fourth = await large("key");
  expect([fourth.status, (await large("key")).status]).toEqual([200, 503]);
  await fourth.body!.cancel();
  const fifth = await large("key");
  expect([fifth.status, (await large("key")).status]).toEqual([200, 503]);
  abort.abort();
  expect((await large("key")).status).toBe(200);
  expect([(await large("machine")).status, (await large("machine")).status]).toEqual([200, 503]);
});

it("keeps the standalone server open for other clients while one announces large requests", async () => {
  const s = await standalone();
  const body = JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1, messages: [{ role: "user", content: "x".repeat(17 * MIB) }] });
  const busy = [503, "POOL_LARGE_REQUESTS_BUSY"];
  expect(await s.announce("first", 3)).toEqual(busy);
  // One client cannot take the memory of all.
  expect((await s.send(body)).status).toBe(200);
  expect(await s.announce("second", 3)).toEqual(busy);
  const refused = await s.send(body);
  expect([refused.status, refused.headers.get("x-bb-pool-error")]).toEqual(busy);
  expect((await s.send("{}")).status).toBe(200);
  s.hangUp();
  await vi.waitFor(async () => expect((await s.send(body)).status).toBe(200), { timeout: 4_000 });
});
