import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Agent, ProxyAgent } from "undici";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accountPoolConfigSchema } from "./contracts.js";
import { createHub } from "./hub.js";
import { AccountStore, PoolAffinityStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";
import { createUpstreamTransport, fetchWithoutCopy } from "./upstream-transport.js";

const cleanups: (() => Promise<unknown>)[] = [];
beforeEach(() => { vi.stubEnv("NO_PROXY", "*"); vi.stubEnv("no_proxy", "*"); });
afterEach(async () => { vi.unstubAllEnvs(); while (cleanups.length) await cleanups.pop()!(); });

/** Every byte value, so that a body treated as text would not survive. */
const bytesOf = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8)) & 255);

async function listen(server: net.Server) {
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket: net.Socket) => { sockets.add(socket); socket.on("error", () => {}); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(done => server.close(done));
  });
  return (server.address() as net.AddressInfo).port;
}

type Seen = { method: string; url: string; length?: string; chunked?: string; body: Buffer };
async function provider(answer: (seen: Seen, response: http.ServerResponse) => void) {
  const seen: Seen[] = [];
  const port = await listen(http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const row = { method: request.method!, url: request.url!, length: request.headers["content-length"],
      chunked: request.headers["transfer-encoding"], body: Buffer.concat(chunks) };
    seen.push(row);
    answer(row, response);
  }));
  return { seen, url: `http://127.0.0.1:${port}` };
}

function transport() {
  const created = createUpstreamTransport();
  cleanups.push(() => created.destroy());
  return created;
}

it.each(["error", "follow"] as const)("puts the same bytes on the wire as fetch itself (redirect: %s)", async redirect => {
  const requests: Buffer[] = [];
  const port = await listen(net.createServer(socket => {
    const chunks: Buffer[] = [];
    socket.on("data", chunk => {
      chunks.push(chunk);
      const all = Buffer.concat(chunks), end = all.indexOf("\r\n\r\n");
      const length = Number(/content-length: (\d+)/i.exec(all.subarray(0, end).toString())?.[1]);
      if (end < 0 || all.length < end + 4 + length) return;
      requests.push(all);
      socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nOK");
    });
  }));
  const agent = new Agent();
  cleanups.push(() => agent.destroy());
  const body = bytesOf(300_000);
  const init = { method: "POST", headers: { "content-type": "application/json", "x-client": "kept" }, body: body.buffer, redirect };
  const url = `http://127.0.0.1:${port}/v1/messages`;
  await (await fetch(url, { ...init, dispatcher: agent } as RequestInit)).text();
  const { fetch: direct, fetchIpv4 } = transport();
  await (await direct(url, init)).text();
  await (await fetchIpv4(url, init)).text();
  expect(requests).toHaveLength(3);
  expect(requests[0]!.subarray(-body.length).equals(body)).toBe(true);
  expect(requests[1]!.equals(requests[0]!)).toBe(true);
  expect(requests[2]!.equals(requests[0]!)).toBe(true);
});

it("gives fetch no bytes to copy", async () => {
  const { url } = await provider((_seen, response) => response.end("OK"));
  const spy = vi.spyOn(globalThis, "fetch");
  cleanups.push(async () => spy.mockRestore());
  await (await transport().fetch(url, { method: "POST", body: bytesOf(1000).buffer })).text();
  expect(spy.mock.calls[0]![1]!.body).toBeNull();
});

it("repeats the whole body after a 307 and drops it after a 303", async () => {
  const { seen, url } = await provider((row, response) => {
    if (row.url === "/ok") response.end("OK");
    else response.writeHead(Number(row.url.slice(1)), { location: "/ok" }).end();
  });
  const body = bytesOf(100_000);
  const { fetch: direct } = transport();
  for (const status of [307, 303]) await (await direct(`${url}/${status}`, { method: "POST", body: body.buffer })).text();
  expect(seen.map(row => [row.method, row.url, row.length, row.chunked, row.body.equals(body)])).toEqual([
    ["POST", "/307", "100000", undefined, true], ["POST", "/ok", "100000", undefined, true],
    ["POST", "/303", "100000", undefined, true], ["GET", "/ok", undefined, undefined, false]]);
});

it("sends the same body through the proxy of an account", async () => {
  const { seen, url } = await provider((_row, response) => response.end("OK"));
  const proxy = http.createServer();
  proxy.on("connect", (request, client) => {
    const [host, port] = request.url!.split(":");
    const origin = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      origin.pipe(client).pipe(origin);
    });
    origin.on("error", () => client.destroy());
  });
  const agent = new ProxyAgent(`http://127.0.0.1:${await listen(proxy)}`);
  cleanups.push(() => agent.destroy());
  const body = bytesOf(2_000_000);
  await (await fetchWithoutCopy(url, { method: "POST", body: body.buffer, redirect: "error" }, agent)).text();
  expect([seen.length, seen[0]!.length, seen[0]!.chunked, seen[0]!.body.equals(body)]).toEqual([1, "2000000", undefined, true]);
});

it("stops sending when the caller cancels", async () => {
  let received = 0, reading!: net.Socket, closed = false;
  const port = await listen(net.createServer(socket => {
    reading = socket;
    socket.on("data", chunk => { if (received === 0) socket.pause(); received += chunk.length; });
    socket.on("close", () => { closed = true; });
  }));
  const size = 32_000_000, controller = new AbortController();
  const sending = transport().fetch(`http://127.0.0.1:${port}`, { method: "POST", body: new ArrayBuffer(size), signal: controller.signal });
  const failure = expect(sending).rejects.toThrow("client left");
  await vi.waitFor(() => expect(received).toBeGreaterThan(0));
  controller.abort(new Error("client left"));
  await failure;
  // The provider reads on and finds a broken connection instead of the rest of the body.
  reading.resume();
  await vi.waitFor(() => expect(closed).toBe(true));
  expect(received).toBeLessThan(size);
});

it("sends the identical body to the next account after a 429", async () => {
  const { seen, url } = await provider((_row, response) => {
    if (seen.length === 1) response.writeHead(429, { "content-type": "application/json", "retry-after": "60" })
      .end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Synthetic limit" } }));
    else response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "request-body-"));
  const host = createFakePluginHost({ pluginId: "fixture-pool", dataDir: dir });
  cleanups.push(async () => { await host.harness.lifecycle.dispose(); await fs.rm(dir, { recursive: true, force: true }); });
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, "secrets"));
  const db = host.bb.storage.database();
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  for (const label of ["First", "Second"]) await accounts.add({ provider: "claude", kind: "api-key", label, email: null, accountUuid: null,
    subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100 }, { kind: "api-key", apiKey: `synthetic-${label}` });
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [] });
  const { fetch: direct } = transport();
  const sent: unknown[] = [];
  const hub = createHub({ route: "/pool", accounts, quotas: new QuotaStore(db, Date.now), affinity: new PoolAffinityStore(db),
    getSettings: () => settings, hubTokens: { authenticate: async () => "host", list: async () => [] },
    fetch: (_input, init) => { sent.push(init?.body); return direct(url, init); } });
  vi.spyOn(hub, "refreshUsage").mockResolvedValue();
  const running = new AbortController(), done = hub.start(running.signal);
  cleanups.push(async () => { running.abort(); await done; });
  const body = Buffer.from(JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1, messages: [{ role: "user", content: "текст ".repeat(20_000) }] }));
  const response = await hub.handle(new Request("http://localhost/pool/v1/messages", { method: "POST", body,
    headers: { "content-type": "application/json", authorization: "Bearer synthetic" } }), "claude");
  await response.text();
  expect([response.status, seen.length]).toEqual([200, 2]);
  for (const row of seen) expect([row.length, row.chunked, row.body.equals(body)]).toEqual([String(body.length), undefined, true]);
  // One buffer for both attempts: the hub makes no copy of its own.
  expect(sent[1]).toBe(sent[0]);
});
