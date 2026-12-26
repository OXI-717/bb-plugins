import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { providerHub } from "./provider-hub-fixture.js";
import { MAX_REQUEST_BYTES } from "./request-limit.js";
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
  return { received, send: (body: BodyInit) => fetch(`${server.url}/v1/messages`, { method: "POST", duplex: "half", body, headers: { "x-api-key": token, "content-type": "application/json" } } as RequestInit) };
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
