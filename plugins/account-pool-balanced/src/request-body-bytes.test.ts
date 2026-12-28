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
import { bodyPieces, releaseBody } from "./sent-body.js";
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

type Seen = { method: string; url: string; length?: string; chunked?: string; head: string[]; body: Buffer };
async function provider(answer: (seen: Seen, response: http.ServerResponse) => void) {
  const seen: Seen[] = [];
  const port = await listen(http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const row = { method: request.method!, url: request.url!, length: request.headers["content-length"],
      chunked: request.headers["transfer-encoding"], head: request.rawHeaders, body: Buffer.concat(chunks) };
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

it.each([["error", 900_000], ["follow", 900_000], ["error", 1000]] as const)("puts the same bytes on the wire as fetch itself (redirect: %s, %i bytes)", async (redirect, size) => {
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
  const body = bytesOf(size);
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

it.each([100_000, 900_000])("repeats a body of %i bytes whole after a 307 and drops it after a 303", async size => {
  const { seen, url } = await provider((row, response) => {
    if (row.url === "/ok") response.end("OK");
    else response.writeHead(Number(row.url.slice(1)), { location: "/ok" }).end();
  });
  const body = bytesOf(size), length = String(size);
  const { fetch: direct } = transport();
  for (const status of [307, 303]) await (await direct(`${url}/${status}`, { method: "POST", body: body.buffer })).text();
  expect(seen.map(row => [row.method, row.url, row.length, row.chunked, row.body.equals(body)])).toEqual([
    ["POST", "/307", length, undefined, true], ["POST", "/ok", length, undefined, true],
    ["POST", "/303", length, undefined, true], ["GET", "/ok", undefined, undefined, false]]);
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
  const init = { method: "POST", headers: { "content-type": "application/json", "x-client": "kept" }, body: body.buffer, redirect: "error" as const };
  await (await fetchWithoutCopy(url, init, agent)).text();
  await (await fetch(url, { ...init, dispatcher: agent } as RequestInit)).text();
  expect([seen.length, seen[0]!.length, seen[0]!.chunked, seen[0]!.body.equals(body)]).toEqual([2, "2000000", undefined, true]);
  // Names, spelling, order and values of all headers.
  expect(seen[0]!.head).toEqual(seen[1]!.head);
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

/** The hub with two accounts, on the real transport. `sent` holds the buffers it gave to that. */
async function twoAccounts(url: string, { provider = "claude", uuids }: { provider?: "claude" | "codex"; uuids?: string[] } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "request-body-"));
  const host = createFakePluginHost({ pluginId: "fixture-pool", dataDir: dir });
  cleanups.push(async () => { await host.harness.lifecycle.dispose(); await fs.rm(dir, { recursive: true, force: true }); });
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, "secrets"));
  const db = host.bb.storage.database();
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  for (const [i, label] of ["First", "Second"].entries()) await accounts.add({ provider, label, email: null, accountUuid: uuids?.[i] ?? null,
    subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100,
    ...(provider === "codex" ? { kind: "oauth", codexAccountId: `fixture-${i}` } : { kind: "api-key" }) } as never,
    (provider === "codex" ? { kind: "oauth", accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: Date.now() + 86_400_000 }
      : { kind: "api-key", apiKey: `synthetic-${label}` }) as never);
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [] });
  const { fetch: direct } = transport();
  const sent: ArrayBuffer[] = [];
  const hub = createHub({ route: "/pool", accounts, quotas: new QuotaStore(db, Date.now), affinity: new PoolAffinityStore(db),
    getSettings: () => settings, hubTokens: { authenticate: async () => "host", list: async () => [] },
    fetch: (_input, init) => { sent.push(init?.body as ArrayBuffer); return direct(url, init); } });
  vi.spyOn(hub, "refreshUsage").mockResolvedValue();
  const running = new AbortController(), done = hub.start(running.signal);
  cleanups.push(async () => { running.abort(); await done; });
  return { sent, stop: () => running.abort(), ask: (path: string, body: Uint8Array<ArrayBuffer>, signal?: AbortSignal) => hub.handle(new Request(`http://localhost/pool${path}`, { method: "POST", body, signal,
    headers: { "content-type": "application/json", authorization: "Bearer synthetic" } }), provider) };
}
const limit = (response: http.ServerResponse) => response.writeHead(429, { "content-type": "application/json", "retry-after": "60" })
  .end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Synthetic limit" } }));
const prompt = (extra: object = {}) => Buffer.from(JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1, messages: [{ role: "user", content: "текст ".repeat(100_000) }], ...extra }));

it("sends the identical body to the next account after a 429, and then gives its memory back", async () => {
  const { seen, url } = await provider((_row, response) => {
    if (seen.length === 1) limit(response);
    else response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const { sent, ask } = await twoAccounts(url);
  const body = prompt();
  const response = await ask("/v1/messages", body);
  await response.text();
  expect([response.status, seen.length]).toEqual([200, 2]);
  for (const row of seen) expect([row.length, row.chunked, row.body.equals(body)]).toEqual([String(body.length), undefined, true]);
  // One buffer for both attempts: the hub makes no copy of its own.
  expect(sent[1]).toBe(sent[0]);
  expect(sent[0]!.byteLength).toBe(0);
});

it("gives the memory back while the answer is still open", async () => {
  let end = () => {};
  const { seen, url } = await provider((_row, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" }).write("event: ping\ndata: {}\n\n");
    end = () => response.end("event: last\ndata: {}\n\n");
  });
  const { sent, ask } = await twoAccounts(url);
  const body = prompt();
  const response = await ask("/v1/messages", body);
  await vi.waitFor(() => expect(sent.map(buffer => buffer.byteLength)).toEqual([0]));
  end();
  expect(await response.text()).toContain("event: last");
  expect(seen[0]!.body.equals(body)).toBe(true);
});

it("gives back the copy made for one account after its attempt and keeps the original for the next", async () => {
  const uuids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const { seen, url } = await provider((_row, response) => {
    if (seen.length === 1) limit(response);
    else response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const { sent, ask } = await twoAccounts(url, { uuids });
  const user = (account_uuid: string) => ({ metadata: { user_id: JSON.stringify({ session_id: "synthetic", account_uuid }) } });
  const response = await ask("/v1/messages", prompt(user("33333333-3333-4333-8333-333333333333")));
  await response.text();
  expect([response.status, sent.length]).toEqual([200, 2]);
  expect(sent[1]).not.toBe(sent[0]);
  expect(seen.map(row => JSON.parse(JSON.parse(row.body.toString()).metadata.user_id).account_uuid).sort()).toEqual(uuids);
  for (const row of seen) expect(JSON.parse(row.body.toString()).messages[0].content).toHaveLength(600_000);
  expect(sent.map(buffer => buffer.byteLength)).toEqual([0, 0]);
});

it("reads a Codex request once", async () => {
  const { url } = await provider((_row, response) => response.writeHead(200, { "content-type": "text/event-stream" })
    .end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_fixture"}}\n\n'));
  const { ask } = await twoAccounts(url, { provider: "codex" });
  const body = Buffer.from(JSON.stringify({ model: "gpt-5.5-codex", stream: true, store: false, tools: [{ type: "function", name: "run" }],
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "text ".repeat(100_000) }] }] }));
  const parse = vi.spyOn(JSON, "parse");
  cleanups.push(async () => parse.mockRestore());
  const response = await ask("/v1/responses", body);
  expect([response.status, parse.mock.calls.filter(([text]) => String(text).length > 100_000).length]).toEqual([200, 1]);
  await response.text();
});

it("never hands the buffer itself to a socket", async () => {
  const { seen, url } = await provider((_row, response) => response.end("OK"));
  const body = bytesOf(1_000_000), written: ArrayBufferLike[] = [];
  const write = net.Socket.prototype.write;
  const spy = vi.spyOn(net.Socket.prototype, "write").mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    if (args[0] instanceof Uint8Array) written.push(args[0].buffer);
    return Reflect.apply(write, this, args) as boolean;
  } as never);
  cleanups.push(async () => spy.mockRestore());
  await (await transport().fetch(url, { method: "POST", body: body.buffer })).text();
  expect(seen[0]!.body.equals(body)).toBe(true);
  expect(written.length).toBeGreaterThan(1);
  expect(written).not.toContain(body.buffer);
});

/** Answers at once and reads the request only when told. */
async function hasty() {
  const all: Buffer[] = [];
  let socket!: net.Socket;
  const port = await listen(net.createServer(client => {
    socket = client;
    client.once("data", chunk => {
      client.pause();
      all.push(chunk);
      client.on("data", more => all.push(more));
      client.pause();
      client.write("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 4\r\n\r\nOK");
    });
  }));
  return { url: `http://127.0.0.1:${port}`, read: () => socket.resume(), leave: () => socket.destroy(), finish: () => socket.end("OK"),
    body: () => { const whole = Buffer.concat(all); return whole.subarray(whole.indexOf("\r\n\r\n") + 4); } };
}

it("sends the rest of the right bytes when the answer came before the end of the request, and only then frees them", async () => {
  const peer = await hasty(), body = bytesOf(24_000_000), copy = Buffer.from(body);
  const response = await transport().fetch(peer.url, { method: "POST", body: body.buffer });
  expect(response.status).toBe(200);
  releaseBody(body.buffer);
  expect(body.byteLength).toBe(24_000_000);
  peer.read();
  await vi.waitFor(() => expect(peer.body().length).toBe(copy.length), { timeout: 20_000 });
  expect(peer.body().equals(copy)).toBe(true);
  await vi.waitFor(() => expect(body.byteLength).toBe(0));
  peer.finish();
  expect(await response.text()).toBe("OKOK");
}, 30_000);

it("frees the bytes also when the provider leaves in the middle", async () => {
  const peer = await hasty(), body = bytesOf(24_000_000);
  const response = await transport().fetch(peer.url, { method: "POST", body: body.buffer });
  releaseBody(body.buffer);
  expect(body.byteLength).toBe(24_000_000);
  peer.leave();
  await expect(response.text()).rejects.toThrow();
  await vi.waitFor(() => expect(body.byteLength).toBe(0));
});

it("cannot send a body again after its release", async () => {
  const { seen, url } = await provider((_row, response) => response.end("OK"));
  const { fetch: direct } = transport(), body = bytesOf(500_000);
  const again = async () => (await direct(url, { method: "POST", body: body.buffer })).text();
  await again();
  await again();
  releaseBody(body.buffer);
  releaseBody(body.buffer);
  await expect(again()).rejects.toThrow("already been released");
  await expect(bodyPieces(body.buffer).next()).rejects.toThrow("already been released");
  expect(seen).toHaveLength(2);
});

it("leaves alone a body that another transport has taken", () => {
  const body = bytesOf(1000);
  releaseBody(body.buffer);
  expect(body.byteLength).toBe(1000);
});

it("sends a small body as it is and does not touch its memory", async () => {
  const { seen, url } = await provider((_row, response) => response.end("OK"));
  const body = bytesOf(262_144);
  const pieces = []; for await (const piece of bodyPieces(body.buffer)) pieces.push(piece.buffer);
  expect(pieces).toEqual([body.buffer]);
  expect(pieces[0]).toBe(body.buffer);
  await (await transport().fetch(url, { method: "POST", body: body.buffer })).text();
  releaseBody(body.buffer);
  expect([body.byteLength, seen[0]!.body.equals(body)]).toEqual([262_144, true]);
});

it("keeps the connection for the next request after a body in pieces", async () => {
  const sockets = new Set<net.Socket>();
  const { seen, url } = await provider((_row, response) => { sockets.add(response.socket!); response.end("OK"); });
  const { fetch: direct } = transport(), body = bytesOf(900_000);
  for (let round = 0; round < 3; round++) {
    await (await direct(url, { method: "POST", body: body.buffer })).text();
    // The dispatcher frees a connection one turn of the event loop after the answer.
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  expect([sockets.size, seen.length]).toEqual([1, 3]);
});

it("sends the whole body on a new connection after the provider closed the former one", async () => {
  const sockets = new Set<net.Socket>();
  const { seen, url } = await provider((_row, response) => { sockets.add(response.socket!); response.end("OK"); });
  const { fetch: direct } = transport(), body = bytesOf(900_000);
  const send = async () => (await direct(url, { method: "POST", body: body.buffer })).text();
  await send();
  const former = [...sockets];
  for (const socket of former) socket.destroy();
  await vi.waitFor(async () => expect(await send()).toBe("OK"));
  expect(sockets.size).toBeGreaterThan(former.length);
  for (const row of seen) expect(row.body.equals(body)).toBe(true);
});

/** A provider that reads the head of the first request only. Later ones are read whole. */
async function impatient(first: ((socket: net.Socket) => void) | null) {
  const connections: { socket: net.Socket; received: number; closed: boolean }[] = [], whole: Buffer[] = [];
  const port = await listen(net.createServer(socket => {
    const row = { socket, received: 0, closed: false }, chunks: Buffer[] = [];
    connections.push(row);
    const early = connections.length === 1;
    socket.on("close", () => { row.closed = true; });
    socket.on("data", chunk => {
      row.received += chunk.length;
      if (early) { if (row.received === chunk.length) { socket.pause(); first?.(socket); } return; }
      chunks.push(chunk);
      const all = Buffer.concat(chunks), end = all.indexOf("\r\n\r\n");
      const length = Number(/content-length: (\d+)/i.exec(all.subarray(0, end).toString())?.[1]);
      if (end < 0 || all.length < end + 4 + length) return;
      whole.push(all.subarray(end + 4));
      socket.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}");
    });
  }));
  return { url: `http://127.0.0.1:${port}`, connections, whole };
}
/** Far more than the buffers of both sockets hold. */
const huge = () => prompt({ messages: [{ role: "user", content: "x".repeat(24_000_000) }] });
const refusal = (status: number) => JSON.stringify({ type: "error", error: { type: "fixture_error", message: `Synthetic ${status} ${"y".repeat(20_000)}` } });
const refuse = (status: number) => (socket: net.Socket) => socket.write(`HTTP/1.1 ${status} Fixture\r\ncontent-type: application/json\r\n${status === 429 ? "retry-after: 60\r\n" : ""}content-length: ${refusal(status).length}\r\n\r\n${refusal(status)}`);

it("delivers a refusal that came before the end of the request whole, and closes that connection", async () => {
  const peer = await impatient(refuse(413)), { sent, ask } = await twoAccounts(peer.url);
  const response = await ask("/v1/messages", huge());
  expect([response.status, await response.text()]).toEqual([413, refusal(413)]);
  await vi.waitFor(() => expect(sent.map(buffer => buffer.byteLength)).toEqual([0]));
  peer.connections[0]!.socket.resume();
  await vi.waitFor(() => expect(peer.connections[0]!.closed).toBe(true));
  // The next request of the same pool does not follow the broken one on its connection.
  const next = prompt(), again = await ask("/v1/messages", next);
  await again.text();
  expect([again.status, peer.connections.length, peer.whole.map(body => body.equals(next))]).toEqual([200, 2, [true]]);
}, 30_000);

it.each([429, 401])("sends the whole body to the next account after a %i that came before its end", async status => {
  const peer = await impatient(refuse(status)), { sent, ask } = await twoAccounts(peer.url), body = huge();
  const response = await ask("/v1/messages", body);
  expect([response.status, await response.text()]).toEqual([200, "{}"]);
  expect(peer.connections).toHaveLength(2);
  expect(peer.whole.map(row => row.equals(body))).toEqual([true]);
  peer.connections[0]!.socket.resume();
  await vi.waitFor(() => expect([peer.connections[0]!.closed, sent.at(-1)!.byteLength]).toEqual([true, 0]));
  expect(peer.connections[0]!.received).toBeLessThan(body.length);
}, 30_000);

it.each(["the client leaves", "the pool stops"])("ends the sending and frees the bytes when %s", async how => {
  const peer = await impatient(null), { sent, ask, stop } = await twoAccounts(peer.url), client = new AbortController(), body = huge();
  const answer = ask("/v1/messages", body, client.signal).then(response => response.text(), () => "refused");
  await vi.waitFor(() => expect(peer.connections[0]?.received).toBeGreaterThan(0));
  if (how === "the client leaves") client.abort(); else stop();
  await answer;
  peer.connections[0]!.socket.resume();
  await vi.waitFor(() => expect([peer.connections[0]!.closed, sent[0]!.byteLength]).toEqual([true, 0]));
  expect([peer.connections.length, peer.connections[0]!.received < body.length]).toEqual([1, true]);
}, 30_000);

it("does not follow a redirect of the provider with the request of an account", async () => {
  const { seen, url } = await provider((_row, response) => response.writeHead(307, { location: "/elsewhere" }).end());
  const { sent, ask } = await twoAccounts(url);
  const response = await ask("/v1/messages", prompt());
  await response.text();
  expect(response.ok).toBe(false);
  expect(seen.every(row => row.url !== "/elsewhere")).toBe(true);
  await vi.waitFor(() => expect(sent.every(buffer => buffer.byteLength === 0)).toBe(true));
});
