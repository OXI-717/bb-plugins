import { vpnProof } from "./vpn-test-fixture.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createFakePluginHost, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { createAccountPoolPlugin } from "./server.js";
import { POOL_TOKEN_HEADER } from "./contracts.js";
import { accountPoolRpcContract } from "./rpc.js";
import { PoolMaintenance } from "./maintenance.js";

const scope = { hostId: "host-one", projectId: "project-one", threadId: "thread-one" };
const config = { url: "https://pool.example/v1", projectId: scope.projectId, hostId: scope.hostId };
const local = "/remote-codex/v1";
const secret = () => randomBytes(32).toString("base64url");
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function fixture(pin: typeof config | null = config, dir?: string, vpn = true) {
  const dataDir = dir ?? await mkdtemp(join(tmpdir(), "remote-codex-"));
  if (!dir) cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  let now = Date.now();
  const upstream = vi.fn<typeof fetch>(async () => Response.json({ models: [{ slug: "sample" }] }));
  const fake = createFakePluginHost({ pluginId: "account-pool-balanced", dataDir,
    sdk: { hosts: { list: async () => [] } } });
  const handlers: Record<string, (input: unknown, context: unknown) => unknown> = {};
  const register = fake.bb.rpc.register.bind(fake.bb.rpc);
  fake.bb.rpc.register = (contract, methods, options) => {
    Object.assign(handlers, methods);
    return register(contract, methods, options);
  };
  const proof = vi.fn(async (at: number) => vpnProof(at, vpn ? "connected" : "unknown"));
  await createAccountPoolPlugin({ remoteCodex: pin ?? undefined, vpnPayload: proof,
    now: () => now, fetch: upstream, fetchIpv4: upstream })(fake.bb);
  cleanups.push(() => fake.harness.lifecycle.dispose());
  const api = fake.harness.behavior;
  const env = (ctx: typeof scope | { hostId: string; projectId: null; threadId: null } = scope) =>
    api.resolveProviderEnv("codex", ctx as typeof scope);
  const issue = async (ctx?: Parameters<typeof env>[0]) => {
    const entries = await env(ctx);
    expect(entries.find(e => e.name === "CODEX_OPENAI_BASE_URL")?.value).toEqual({
      serverPath: "/api/v1/plugins/account-pool-balanced/http" + local,
    });
    const handle = entries.find(e => e.name === "CODEX_POOL_AUTH_TOKEN")?.value;
    if (typeof handle !== "string" || !handle) throw Error("missing local handle");
    return handle;
  };
  const send = (key: string, route = "/responses") => api.fetchHttp(
    route.startsWith("/models") ? "GET" : "POST", local + route, {
      headers: { [POOL_TOKEN_HEADER]: key, authorization: "Bearer machine", cookie: "test",
        "content-type": "application/json", "session_id": "sample" },
      ...(!route.startsWith("/models") ? { body: '{"model":"sample","stream":true}' } : {}),
    });
  const status = async () => (await api.callRpc("status.get", null) as { remoteCodex?: unknown }).remoteCodex;
  const save = async (token: string, target = pin) => handlers["remoteCodex.set"](
    accountPoolRpcContract["remoteCodex.set"].input.parse({ ...target, token }),
    { experimental_caller: { kind: "client" } });
  const dispatch = (projectId = scope.projectId) => fake.harness.registrations.hooks["message.dispatch"]!(
    makeMessageDispatchHookContext({ requestedExecution: { providerId: "codex" },
      host: { id: scope.hostId }, project: { id: projectId } }));
  return { dataDir, upstream, proof, env, issue, send, save, status, dispatch, api,
    health: (hostId = scope.hostId) => api.resolveProviderEnvHealth("codex", { hostId }),
    advance: (ms: number) => { now += ms; } };
}

it("keeps upgrade sealing blocked during the relay network check", async () => {
  const init = vi.spyOn(PoolMaintenance.prototype, "initialize");
  const f = await fixture();
  const gate = init.mock.contexts[0] as unknown as PoolMaintenance;
  const owner = randomUUID();
  await f.save(secret());
  let release!: () => void;
  const checking = new Promise<void>(resolve => { release = resolve; });
  f.proof.mockClear().mockImplementationOnce(async at => { await checking; return vpnProof(at); });
  const request = f.send(await f.issue());
  try {
    await vi.waitFor(() => expect(f.proof).toHaveBeenCalled());
    await gate.acquireUpgrade(owner);
    expect(f.upstream).not.toHaveBeenCalled();
    await expect(gate.sealUpgrade(owner)).rejects.toThrow("not drained");
    release();
    const response = await request;
    expect(response.status).toBe(200);
    await response.text();
    expect((await gate.sealUpgrade(owner)).lease?.upgrade).toBe("sealed");
  } finally { release(); await gate.release(owner); }
});

it.each(["resume", "expire", "rotate"])("parks authenticated relay arrivals through upgrade and rechecks access (%s)", async mode => {
  const init = vi.spyOn(PoolMaintenance.prototype, "initialize");
  const f = await fixture();
  const gate = init.mock.contexts[0] as unknown as PoolMaintenance;
  const owner = randomUUID();
  await f.save(secret());
  const handle = await f.issue();
  await gate.acquireUpgrade(owner);
  const wait = vi.spyOn(gate, "waitForUpgrade");
  expect((await f.send("not-issued")).status).toBe(401);
  expect(wait).not.toHaveBeenCalled();
  const response = f.send(handle);
  try {
    await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
    expect(await f.health()).toBeNull();
    expect(await f.dispatch()).toMatchObject({ action: "reject" });
    expect(gate.status().transportInFlight).toBe(0);
    expect(f.upstream).not.toHaveBeenCalled();
    await gate.sealUpgrade(owner);
    if (mode === "expire") f.advance(86_400_000);
    if (mode === "rotate") {
      await f.save(secret());
      expect((await response).status).toBe(401);
    }
  } finally { await gate.release(owner); }
  const result = await response;
  expect(result.status).toBe(mode === "resume" ? 200 : 401);
  expect(f.upstream).toHaveBeenCalledTimes(mode === "resume" ? 1 : 0);
  await result.text();
});

it("loads only the server pin and fails closed on partial configuration", async () => {
  vi.stubEnv("BB_POOL_REMOTE_CODEX_URL", config.url);
  vi.stubEnv("BB_POOL_REMOTE_CODEX_PROJECT", config.projectId);
  vi.stubEnv("BB_POOL_REMOTE_CODEX_HOST", undefined);
  const partial = await fixture(null);
  expect(await partial.status()).toEqual({ pin: null, configured: false });
  expect(await partial.dispatch()).toMatchObject({ action: "reject" });
  vi.stubEnv("BB_POOL_REMOTE_CODEX_HOST", config.hostId);
  const complete = await fixture(null);
  expect(await complete.status()).toEqual({ pin: config, configured: false });
  await complete.save(secret(), config);
  expect((await complete.send(await complete.issue())).status).toBe(200);
});

it("keeps the upstream secret out of the environment, status and responses", async () => {
  const f = await fixture();
  const token = secret();
  await f.save(token);
  const handle = await f.issue();
  expect(handle).not.toBe(token);
  expect(JSON.stringify([await f.env(), await f.status()])).not.toContain(token);
  const catalog = await f.issue({ hostId: scope.hostId, projectId: null, threadId: null });
  expect((await f.send(catalog)).status).toBe(403);
  expect((await f.send(catalog, "/models?client_version=1.2.3")).status).toBe(200);
  expect(f.upstream.mock.calls.at(-1)?.[0]).toBe(config.url + "/models?client_version=1.2.3");
  const headers = new Headers(f.upstream.mock.calls.at(-1)?.[1]?.headers);
  expect(headers.get("authorization")).toBe("Bearer " + token);
  expect(headers.has("cookie") || headers.has(POOL_TOKEN_HEADER)).toBe(false);
  expect(f.upstream.mock.calls.at(-1)?.[1]?.redirect).toBe("error");
  expect(await f.health()).toMatchObject({ label: "Ready" });
  expect(await f.dispatch()).toMatchObject({ action: "proceed" });
});

it("isolates project, host and catalog, and expires local handles", async () => {
  const f = await fixture();
  await f.save(secret());
  const key = await f.issue();
  expect(await f.issue()).toBe(key);
  expect(await f.issue({ ...scope, threadId: "another" })).not.toBe(key);
  f.upstream.mockClear();
  for (const ctx of [{ ...scope, hostId: "other" }, { ...scope, projectId: "other" }]) {
    expect((await f.send(await f.issue(ctx))).status).toBe(401);
  }
  expect(await f.health("other")).toBeNull();
  expect(await f.dispatch("other")).toMatchObject({ action: "reject" });
  expect((await f.send("not-issued")).status).toBe(401);
  f.advance(86_400_000);
  expect((await f.send(key)).status).toBe(401);
  expect(await f.issue()).not.toBe(key);
  expect(f.upstream).not.toHaveBeenCalled();
});

it("keeps one pinned process environment usable across turns until a full idle day", async () => {
  const f = await fixture();
  await f.save(secret());
  const key = await f.issue();
  for (const delay of [299_000, 301_000, 3_600_001, 86_399_999]) {
    f.advance(delay);
    expect((await f.send(key)).status).toBe(200);
  }
  f.advance(86_400_000);
  expect((await f.send(key)).status).toBe(401);
  expect(f.upstream).toHaveBeenCalledTimes(4);
});

it("keeps host catalog fingerprints stable and does not upgrade a rejected handle", async () => {
  const f = await fixture();
  const denied = await f.issue();
  expect(await f.issue()).toBe(denied);
  await f.save(secret());
  expect((await f.send(denied)).status).toBe(401);
  const host = { hostId: scope.hostId, projectId: null, threadId: null };
  expect(await f.issue(host)).toBe(await f.issue(host));
  expect(await f.issue(host)).not.toBe(await f.issue());
});

it("only accepts native model catalogs for Codex", async () => {
  const f = await fixture();
  await f.save(secret());
  f.upstream.mockResolvedValueOnce(Response.json({ data: [{ id: "sample" }] }));
  expect(await f.health()).toBeNull();
});

it("streams a first SSE chunk before EOF, propagates cancellation and supports compact", async () => {
  const f = await fixture();
  await f.save(secret());
  const key = await f.issue();
  const cancel = vi.fn();
  const bytes = new TextEncoder().encode("data: first\n\n");
  f.upstream.mockResolvedValueOnce(new Response(new ReadableStream({
    start(c) { c.enqueue(bytes); }, cancel,
  }), { headers: { "content-type": "text/event-stream", "set-cookie": "private" } }));
  const result = await f.send(key);
  const init = f.upstream.mock.calls.at(-1)?.[1];
  expect(init?.method).toBe("POST");
  expect(await new Response(init?.body).json()).toEqual({ model: "sample", stream: true });
  expect(result.headers.has("set-cookie")).toBe(false);
  const reader = result.body!.getReader();
  expect((await reader.read()).value).toEqual(bytes);
  await reader.cancel();
  await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  expect((await f.send(key, "/responses/compact")).status).toBe(200);
  expect(f.upstream.mock.calls.at(-1)?.[0]).toBe(config.url + "/responses/compact");
});

it("accepts a relay bearer but never ignores a conflicting dedicated header", async () => {
  const f = await fixture();
  await f.save(secret());
  const authorization = "Bearer " + await f.issue();
  const get = (headers: Record<string, string>) => f.api.fetchHttp("GET", local + "/models", { headers });
  expect((await get({ authorization })).status).toBe(200);
  expect((await get({ authorization, [POOL_TOKEN_HEADER]: "" })).status).toBe(401);
  expect(f.upstream).toHaveBeenCalledOnce();
});

it("never falls back to local OAuth when unconfigured, revoked or offline", async () => {
  const f = await fixture();
  expect((await f.send(await f.issue())).status).toBe(401);
  expect(await f.dispatch()).toMatchObject({ action: "reject" });
  const token = secret();
  await f.save(token);
  const key = await f.issue();
  f.upstream.mockImplementation(async () => new Response(token, { status: 401 }));
  const denied = await f.send(key);
  expect(denied.status).toBe(401);
  expect(await denied.text()).not.toContain(token);
  f.upstream.mockClear();
  expect((await f.send(key)).status).toBe(401);
  expect(f.upstream).not.toHaveBeenCalled();
  expect(await f.health()).toBeNull();
  f.upstream.mockRejectedValue(Error(token));
  expect(await f.dispatch()).toMatchObject({ action: "reject" });
  expect((await f.send(await f.issue())).status).not.toBe(200);
  expect((await f.env()).length).toBe(2);
});

it("preserves the local network policy for both health and inference", async () => {
  const f = await fixture(config, undefined, false);
  await f.save(secret());
  expect(await f.health()).toBeNull();
  expect((await f.send(await f.issue())).status).toBe(503);
  expect(f.upstream).not.toHaveBeenCalled();
});

it("rejects login pages and empty or malformed catalogs before launch", async () => {
  const f = await fixture();
  await f.save(secret());
  for (const response of [new Response("<html/>"), Response.json({ models: [] }),
    Response.json({ models: [{ slug: " " }] }), Response.json({ error: "bad" })]) {
    f.upstream.mockResolvedValueOnce(response);
    expect(await f.dispatch()).toMatchObject({ action: "reject" });
  }
});

it("persists only for the same destination, with fresh handles after restart", async () => {
  const f = await fixture();
  const token = secret();
  await f.save(token);
  await expect(f.save(token, { ...config, hostId: "other" })).rejects.toThrow();
  await expect(f.api.callRpc("remoteCodex.set", { ...config, token })).rejects.toThrow();
  const old = await f.issue();
  const restart = await fixture(config, f.dataDir);
  expect(await restart.status()).toEqual({ pin: config, configured: true });
  expect((await restart.send(old)).status).toBe(401);
  expect(await restart.dispatch()).toMatchObject({ action: "proceed" });
  const unpinned = await fixture(null, f.dataDir);
  expect(await unpinned.dispatch()).toMatchObject({ action: "reject" });
  expect((await unpinned.send(await unpinned.issue())).status).toBe(401);
  expect(unpinned.upstream).not.toHaveBeenCalled();
});

it("aborts pending traffic when credentials change", async () => {
  const f = await fixture();
  await f.save(secret());
  let started!: (signal: AbortSignal) => void;
  const ready = new Promise<AbortSignal>(resolve => { started = resolve; });
  f.upstream.mockImplementationOnce(async (_, init) => new Promise((_, reject) => {
    started(init!.signal!);
    init!.signal!.addEventListener("abort", () => reject(Error("cancelled")));
  }));
  const pending = f.send(await f.issue());
  const signal = await ready;
  await f.save(secret());
  expect(signal.aborted).toBe(true);
  expect((await pending).status).toBe(503);
});

it.each(["http://pool.example/v1", "https://name@pool.example/v1", "https://pool.example/v1?x=1",
  "https://pool.example/v1#x", "https://localhost./v1", "https://127.0.0.1/v1", ""])("blocks invalid pin %s", async url => {
  const f = await fixture({ ...config, url });
  expect(await f.status()).toEqual({ pin: null, configured: false });
  await expect(f.save(secret())).rejects.toThrow();
  expect(await f.dispatch()).toMatchObject({ action: "reject" });
  expect((await f.send(await f.issue())).status).toBe(401);
  expect(f.upstream).not.toHaveBeenCalled();
});

it("invalidates previous handles on rotation and never sends an old credential to a new URL", async () => {
  const f = await fixture();
  const first = secret();
  await f.save(first);
  const old = await f.issue();
  const second = secret();
  await f.save(second);
  expect((await f.send(old)).status).toBe(401);
  expect((await f.send(await f.issue())).status).toBe(200);
  expect(new Headers(f.upstream.mock.calls.at(-1)?.[1]?.headers).get("authorization")).toBe("Bearer " + second);
  const next = await fixture({ ...config, url: "https://next.example/v1" }, f.dataDir);
  expect((await next.send(await next.issue())).status).toBe(401);
  expect(next.upstream).not.toHaveBeenCalled();
  await next.save(secret());
  expect((await next.send(await next.issue())).status).toBe(200);
  expect(next.upstream.mock.calls.at(-1)?.[0]).toBe("https://next.example/v1/responses");
});
