import { vpnProof } from "./vpn-test-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { POOL_TOKEN_HEADER, statusSchema } from "./contracts.js";
import { PoolMaintenance } from "./maintenance.js";
import { PoolManagementLocked } from "./management-denied.js";
import { normalizePoolUrl, remoteSubscriptionClient } from "./remote-subscription.js";
import { accountPoolRpcContract } from "./rpc.js";
import { createAccountPoolPlugin } from "./server.js";
import { CODEX_CATALOG_CLIENT_VERSION, SUBSCRIPTION_SCHEMA, type RemoteSubscriptionStatus } from "./subscription-wire.js";

const URL_V1 = "https://pool.example/v1";
const CLIENT = { experimental_caller: { kind: "client" } };
const LOCAL = "/remote-codex/v1";
const scope = { hostId: "host-one", projectId: "project-one", threadId: "thread-one" };
const elsewhere = { hostId: "host-two", projectId: "project-two", threadId: "thread-two" };
const secret = () => randomBytes(32).toString("base64url");
const slugs = (...models: string[]) => Response.json({ models: models.map(slug => ({ slug })) });
const manifest = (...providers: object[]) => Response.json({ schema: SUBSCRIPTION_SCHEMA, providers });

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function directory() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "remote-subscription-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A pool that serves one key. `routes` replaces the reply of one path. */
function syntheticPool() {
  const token = secret();
  const routes: Record<string, (init: RequestInit) => Response | Promise<Response>> = {
    "/v1/subscription": () => manifest({ id: "codex", available: true, models: ["gpt-one", "gpt-two"] }),
    "/v1/models": () => slugs("gpt-one", "gpt-two"),
    "/v1/responses": () => new Response("data: first\n\n", { headers: { "content-type": "text/event-stream" } }),
    "/v1/responses/compact": () => Response.json({ compacted: true }),
  };
  const pool = { token, revoked: false, routes, urls: [] as string[] };
  const network = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    pool.urls.push(url.pathname);
    if (pool.revoked || new Headers(init?.headers).get("authorization") !== `Bearer ${token}`)
      return Response.json({ error: "Invalid pool token." }, { status: 401 });
    return routes[url.pathname]?.(init!) ?? Response.json({ error: "Not found" }, { status: 404 });
  });
  return { ...pool, pool, network };
}
type Pool = ReturnType<typeof syntheticPool>;

async function fixture(options: { dir?: string; pool?: Pool; pin?: unknown; withHost?: boolean } = {}) {
  const dataDir = options.dir ?? await directory();
  const external = options.pool ?? syntheticPool();
  let now = Date.now();
  let handlers: Record<string, (input: unknown, context?: unknown) => unknown> = {};
  const proof = vi.fn(async (at: number) => vpnProof(at, "connected"));
  let contributed: ((context: typeof scope) => unknown) | undefined;
  const plugin = async (bb: BbPluginApi) => {
    const contribute = bb.providers.experimental_contributeEnv.bind(bb.providers);
    bb.providers.experimental_contributeEnv = (provider, callback) => {
      if (provider === "codex") contributed = callback as typeof contributed;
      return contribute(provider, callback);
    };
    const registered = handlers = {} as typeof handlers;
    const register = bb.rpc.register.bind(bb.rpc);
    bb.rpc.register = (contract, methods, registration) => {
      Object.assign(registered, methods);
      return register(contract, methods, registration);
    };
    await createAccountPoolPlugin({ remoteCodex: options.pin, vpnPayload: proof,
      now: () => now, fetch: external.network, fetchIpv4: external.network,
      importCodexCredentials: async () => ({ accessToken: "local-login", refreshToken: "local-refresh", expiresAt: now + 86_400_000,
        idToken: null, accountId: "local", email: "local@example.com" }) })(bb);
  };
  const secrets = path.join(dataDir, "plugins", "account-pool-balanced", "secrets", "accounts");
  const file = path.join(secrets, "remote-subscription.json");
  const host = createFakePluginHost({ pluginId: "account-pool-balanced", dataDir,
    sdk: { hosts: { list: async () => [] }, system: { providerStates: async () => ({ providers: [] }) },
      threads: { get: async ({ threadId }) => ({ ...makeThreadResponse({ id: threadId, providerId: "codex", projectId: scope.projectId }),
        environment: options.withHost ? {hostId:scope.hostId} : null }) as never } } });
  await plugin(host.bb);
  return open(host);

  function open(fake: ReturnType<typeof createFakePluginHost>) {
    cleanups.push(() => fake.harness.lifecycle.dispose());
    const methods = handlers;
    const api = fake.harness.behavior;
    /** As the settings page calls it: contract in, handler with the host's caller statement, contract out. */
    const client = async (method: keyof typeof accountPoolRpcContract, input: unknown) => JSON.parse(JSON.stringify(
      accountPoolRpcContract[method].output.parse(await methods[method]!(accountPoolRpcContract[method].input.parse(input), CLIENT))));
    const env = async (context: object = scope) => api.resolveProviderEnv("codex", context as typeof scope);
    const handle = async (context?: object) => {
      const entries = await env(context);
      expect(entries.map(entry => entry.name)).toEqual(["CODEX_OPENAI_BASE_URL", "CODEX_POOL_AUTH_TOKEN"]);
      expect(entries[0]!.value).toEqual({ serverPath: "/api/v1/plugins/account-pool-balanced/http" + LOCAL });
      return entries[1]!.value as string;
    };
    const send = (key: string, route = "/responses") => {
      const reads = route.startsWith("/models");
      return api.fetchHttp(reads ? "GET" : "POST", LOCAL + route, {
        headers: { [POOL_TOKEN_HEADER]: key, authorization: "Bearer machine", cookie: "private", "content-type": "application/json" },
        ...(reads ? {} : { body: '{"model":"gpt-one","stream":true}' }),
      });
    };
    return {
      dataDir, external, proof, api, sdk: fake.harness.sdk, client, env, handle, send, secrets, file, handlers: methods,
      logs: () => JSON.stringify(fake.harness.inspection.logEntries),
      needsConfiguration: () => fake.harness.inspection.needsConfigurationMessages,
      signals: () => fake.harness.inspection.realtimeSignals.length,
      set: (token = external.token, url = "https://pool.example"): Promise<RemoteSubscriptionStatus> =>
        client("remoteSubscription.set", { url, token }),
      refresh: (): Promise<RemoteSubscriptionStatus> => client("remoteSubscription.refresh", null),
      clear: (): Promise<RemoteSubscriptionStatus> => client("remoteSubscription.clear", null),
      status: async (): Promise<RemoteSubscriptionStatus> => (await client("status.get", null)).remoteSubscription ?? none,
      saved: async () => JSON.parse(await fs.readFile(file, "utf8")),
      exists: () => fs.lstat(file).then(() => true, () => false),
      addLocal: () => client("account.add", { provider: "codex", source: { kind: "import" }, label: null, priority: 0 }),
      dispatch: (machine: string | null = "any-host", projectId = "any-project") => fake.harness.registrations.hooks["message.dispatch"]!(
        makeMessageDispatchHookContext({ requestedExecution: { providerId: "codex" },
          ...(machine === null ? { host: null } : { host: { id: machine } }), project: { id: projectId } })),
      health: (context: object = { hostId: "any-host" }) => api.resolveProviderEnvHealth("codex", context as { hostId: string }),
      advance: (ms: number) => { now += ms; },
      /** Unloads the plugin and asks the callback it had registered, as a launch that was already on its way does. */
      lateLaunch: async () => {
        const hook = fake.harness.registrations.hooks["message.dispatch"]!;
        await fake.harness.lifecycle.dispose();
        return {
          entries: await contributed!(scope) as { name: string; value: unknown }[],
          decision: await hook(makeMessageDispatchHookContext({ requestedExecution: { providerId: "codex" }, host: { id: "any-host" } })),
        };
      },
      /** A plugin reload on the same storage, as after a BB restart. */
      restart: async () => open(await fake.harness.lifecycle.reload(plugin)),
    };
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const none: RemoteSubscriptionStatus = { state: "none", url: null, checkedAt: null, providers: [] };
const active = { state: "active", url: URL_V1, checkedAt: expect.any(Number),
  providers: [{ id: "codex", available: true, models: ["gpt-one", "gpt-two"] }] };
/** The local side never falls back: the pair stays, no handle works, nothing is started. */
async function expectBlocked(f: Fixture) {
  f.external.network.mockClear();
  expect((await f.send(await f.handle(), "/responses")).status).toBe(401);
  expect(f.external.network).not.toHaveBeenCalled();
  expect(await f.dispatch()).toMatchObject({ action: "reject" });
  expect(await f.health()).toBeNull();
}

describe("the pool address", () => {
  it.each([
    ["https://pool.example", URL_V1],
    ["https://pool.example/", URL_V1],
    ["https://pool.example/v1", URL_V1],
    ["  HTTPS://Pool.Example:443/v1/  ", URL_V1],
    ["https://pool.example:8443", "https://pool.example:8443/v1"],
    ["https://bb.example/api/v1/plugins/account-pool-balanced/http", "https://bb.example/api/v1/plugins/account-pool-balanced/http/v1"],
    ["https://bb.example/team-pool/v1", "https://bb.example/team-pool/v1"],
  ])("accepts %s and keeps one canonical form", (input, canonical) => {
    expect(normalizePoolUrl(input)).toBe(canonical);
    expect(normalizePoolUrl(canonical)).toBe(canonical);
  });

  const refused = [
    "", "pool.example", "http://pool.example", "ftp://pool.example", "https://", "https:pool.example",
    "https://name@pool.example", "https://name:word@pool.example/v1", "https://pool.example?x=1", "https://pool.example/v1?x=1",
    "https://pool.example#x", "https://pool.example/v1#x", "https://pool.example/v1?", "https://pool.example/v1#",
    "https://localhost", "https://localhost./v1", "https://pool.example./v1", "https://team.localhost", "https://pool",
    "https://127.0.0.1", "https://127.0.0.1/v1", "https://0x7f.1", "https://2130706433", "https://[::1]/v1", "https://[::ffff:127.0.0.1]",
    "https://pool.example/../v1", "https://pool.example/a/../v1", "https://pool.example/%2e%2e/v1", "https://pool..example/v1",
    "https://pool.example/a//v1", "https://pool.example\\v1", "https://pool.example/v1 x", "https://pool%2eexample",
    // The URL parser would silently drop the tab and the line break.
    "https://pool.\texample", "https://pool.exam\nple/v1", "https://pool.example:99999", "https://pool.example:port",
    `https://pool.example/${"a".repeat(512)}`,
  ];
  it.each(refused)("refuses %j", input => { expect(normalizePoolUrl(input)).toBeNull(); });

  it("refuses the same addresses at the owner action before any request and without repeating the input", async () => {
    const f = await fixture();
    for (const url of refused) {
      const error = await f.set(f.external.token, url).then(() => null, (e: Error) => e.message);
      expect(error).toMatch(/^Укажите адрес внешнего пула/);
    }
    for (const token of ["", "short", "x".repeat(42), "x".repeat(44), "x".repeat(42) + "!"])
      await expect(f.set(token)).rejects.toThrow(/43 символа/);
    expect(f.external.network).not.toHaveBeenCalled();
    expect([await f.exists(), await f.status()]).toEqual([false, none]);
  });
});

describe("connecting", () => {
  it("leaves the status of an ordinary pool exactly as it was for readers that accept no new fields", async () => {
    const f = await fixture();
    const read = async () => statusSchema.safeParse(await f.client("status.get", null)).success;
    expect(await read()).toBe(true);
    await f.set();
    expect(await read()).toBe(false);
    await f.clear();
    expect(await read()).toBe(true);
  });

  it("checks the pool, stores the credential privately and never returns it", async () => {
    const f = await fixture();
    const signals = f.signals();
    expect(await f.status()).toEqual(none);
    expect(await f.set(f.external.token, "https://pool.example/")).toEqual(active);
    expect(f.signals()).toBeGreaterThan(signals);
    // One request for the manifest, with the same safety as the relay.
    expect(f.external.network).toHaveBeenCalledOnce();
    const [url, init] = f.external.network.mock.calls[0]!;
    expect(url).toBe(`${URL_V1}/subscription?client_version=${CODEX_CATALOG_CLIENT_VERSION}`);
    expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    const saved = await f.saved();
    expect(saved).toEqual({ schema: "bb-account-pool/remote-subscription/1", url: URL_V1, token: f.external.token,
      snapshot: { checkedAt: expect.any(Number), providers: active.providers } });
    const info = await fs.lstat(f.file);
    expect([info.isFile(), info.mode & 0o777, info.nlink]).toEqual([true, 0o600, 1]);
    expect((await fs.readdir(f.secrets)).filter(name => name.startsWith("remote-subscription"))).toEqual(["remote-subscription.json"]);
    expect(await f.status()).toEqual(active);
    const visible = JSON.stringify([await f.client("status.get", null), await f.env(), await f.refresh()]) + f.logs();
    expect(visible).not.toContain(f.external.token);
    expect(f.logs()).not.toContain("pool.example");
  });

  it.each(["enabled", "disabled", "draft"])("refuses while this BB has a local Codex account (%s), before any request", async kind => {
    const f = await fixture();
    const account = kind === "draft"
      ? await f.client("account.add", { provider: "codex", source: { kind: "draft", email: "draft@example.com" }, label: null, priority: 0 })
      : await f.addLocal();
    if (kind === "disabled") await f.client("account.disable", { id: account.id });
    f.external.network.mockClear();
    await expect(f.set()).rejects.toThrow(/локальные аккаунты Codex.*удалите/);
    expect(f.external.network).not.toHaveBeenCalled();
    expect([await f.exists(), await f.status()]).toEqual([false, none]);
    // The local pool keeps serving through its own route.
    expect((await f.env())[0]!.value).toEqual({ serverPath: "/api/v1/plugins/account-pool-balanced/http/v1" });
    await f.client("account.remove", { id: account.id });
    expect(await f.set()).toEqual(active);
  });

  it("does not confuse accounts of other providers with Codex", async () => {
    const f = await fixture();
    await f.client("account.add", { provider: "claude", source: { kind: "api-key", apiKey: "synthetic-key" }, label: "Claude", priority: 0 });
    expect(await f.set()).toEqual(active);
  });

  it("keeps local Codex accounts out from the start of the check until the subscription is removed", async () => {
    const f = await fixture();
    let answer!: (response: Response) => void;
    f.external.routes["/v1/subscription"] = () => new Promise(resolve => { answer = resolve; });
    const connecting = f.set();
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    const draft = { provider: "codex", source: { kind: "draft", email: "draft@example.com" }, label: null, priority: 0 };
    await expect(f.addLocal()).rejects.toThrow(/сначала отключите подписку/);
    await expect(f.client("account.add", draft)).rejects.toThrow(/сначала отключите подписку/);
    answer(new Response("nothing", { status: 500 }));
    await expect(connecting).rejects.toThrow();
    // A failed connection leaves the ordinary pool as it was.
    const added = await f.client("account.add", draft);
    await f.client("account.remove", { id: added.id });
    delete f.external.routes["/v1/subscription"];
    expect(await f.set()).toEqual(active);
    await expect(f.addLocal()).rejects.toThrow(/сначала отключите подписку/);
    await f.client("account.add", { provider: "claude", source: { kind: "api-key", apiKey: "synthetic-key" }, label: "Claude", priority: 0 });
    await f.clear();
    await f.addLocal();
  });

  it("falls back to the model catalog only when the pool has no manifest", async () => {
    const f = await fixture();
    f.external.routes["/v1/subscription"] = () => Response.json({ error: "Not found" }, { status: 404 });
    f.external.routes["/v1/models"] = () => slugs("gateway-model", "gateway-model", "bad id");
    expect(await f.set()).toEqual({ ...active, providers: [{ id: "codex", available: true, models: ["gateway-model"] }] });
    expect(f.external.network.mock.calls.map(call => String(call[0]))).toEqual(["subscription", "models"]
      .map(route => `${URL_V1}/${route}?client_version=${CODEX_CATALOG_CLIENT_VERSION}`));
    for (const status of [400, 403, 405, 410, 429, 500, 503]) {
      f.external.network.mockClear();
      f.external.routes["/v1/subscription"] = () => Response.json({ error: "private details" }, { status });
      const message = await f.refresh().then(() => "", (error: Error) => error.message);
      expect(message).toMatch(/^Внешний пул/);
      expect(message).not.toContain("private details");
      expect(f.external.network).toHaveBeenCalledOnce();
    }
  });

  const html = () => new Response("<html>private</html>", { headers: { "content-type": "text/html" } });
  const noManifest = () => new Response(null, { status: 404 });
  it.each([
    ["a page instead of a manifest", html, undefined, /не похож на пул/],
    ["a manifest that is not declared as JSON", () => new Response(JSON.stringify({ schema: SUBSCRIPTION_SCHEMA,
      providers: [{ id: "codex", available: true, models: ["gpt-one"] }] }), { headers: { "content-type": "text/plain" } }), undefined, /не похож на пул/],
    ["broken JSON", () => new Response("{", { headers: { "content-type": "application/json" } }), undefined, /не похож на пул/],
    ["another schema", () => Response.json({ schema: "other/1", providers: [] }), undefined, /не похож на пул/],
    ["an oversized manifest", () => manifest({ id: "codex", available: true, models: [], note: "x".repeat(70_000) }), undefined, /не похож на пул/],
    ["no Codex for this key", () => manifest({ id: "claude", available: true, models: ["claude-one"] }), undefined, /не даёт доступа к Codex/],
    ["an empty manifest", () => manifest(), undefined, /не даёт доступа к Codex/],
    ["a page instead of a catalog", noManifest, html, /не похож на пул/],
    ["an OpenAI-style catalog", noManifest, () => Response.json({ object: "list", data: [{ id: "gpt-one" }] }), /не похож на пул/],
    ["an empty catalog", noManifest, () => Response.json({ models: [] }), /не похож на пул/],
    ["a catalog of unusable names", noManifest, () => slugs(" "), /не похож на пул/],
    ["an oversized catalog", noManifest, () => Response.json({ models: [{ slug: "gpt-one" }], note: "x".repeat(4_200_000) }), /не похож на пул/],
    ["neither route", noManifest, noManifest, /не найден пул/],
    ["a refused catalog", noManifest, () => new Response(null, { status: 403 }), /запретил/],
  ] as const)("saves nothing when the server answers with %s", async (_name, subscription, models, message) => {
    const f = await fixture();
    f.external.routes["/v1/subscription"] = subscription;
    if (models) f.external.routes["/v1/models"] = models;
    await expect(f.set()).rejects.toThrow(message);
    expect([await f.exists(), await f.status()]).toEqual([false, none]);
    // Without a subscription this BB works as before.
    expect((await f.env())[0]!.value).toEqual({ serverPath: "/api/v1/plugins/account-pool-balanced/http/v1" });
  });

  it("names a network failure without details", async () => {
    const f = await fixture();
    f.external.network.mockRejectedValueOnce(Error("connect ECONNREFUSED 192.0.2.1:443"));
    const failure = await f.set().then(() => "", (error: Error) => error.message);
    expect(failure).toMatch(/Не удалось связаться/);
    expect(failure).not.toContain("192.0.2.1");
  });

  it("says which protection of this BB stopped the connection and what helps", async () => {
    const f = await fixture();
    // A new BB has no VPN evidence, while Codex requires it by default.
    f.proof.mockImplementation(async at => vpnProof(at, "unknown"));
    await expect(f.set()).rejects.toThrow(/«Только VPN».*снимите/);
    await f.api.callRpc("config.set", { vpnGuardEnabled: true });
    await expect(f.set()).rejects.toThrow(/VPN Guard/);
    expect(f.external.network).not.toHaveBeenCalled();
    await f.api.callRpc("config.set", { vpnGuardEnabled: false, vpnOnlyProviders: [] });
    expect(await f.set()).toEqual(active);
  });

  it.each(["the pool", "the local network check"])("stops waiting after five seconds when %s hangs", async place => {
    const f = await fixture();
    const deadline = new AbortController();
    const limits: number[] = [];
    const hang = vi.fn(() => new Promise<never>(() => {}));
    if (place === "the pool") f.external.network.mockImplementation(hang);
    else f.proof.mockImplementation(hang);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => { limits.push(ms); return deadline.signal; });
    const pending = f.set().then(() => "", (error: Error) => error.message);
    await vi.waitFor(() => expect(hang).toHaveBeenCalled());
    deadline.abort();
    expect(await pending).toMatch(/Не удалось связаться/);
    expect(limits).toContain(5000);
    f.proof.mockImplementation(async at => vpnProof(at, "connected"));
    expect(await f.status()).toEqual(none);
  });

  it("accepts a pool that knows the key while Codex is temporarily unavailable there", async () => {
    const f = await fixture();
    f.external.routes["/v1/subscription"] = () => manifest({ id: "codex", available: false, models: [] });
    const unavailable = { ...active, state: "unavailable", providers: [{ id: "codex", available: false, models: [] }] };
    expect(await f.set()).toEqual(unavailable);
    expect(await f.status()).toEqual(unavailable);
    expect((await f.saved()).snapshot.providers).toEqual(unavailable.providers);
  });

  it("ignores what a newer pool may add and keeps the saved file within its limit", async () => {
    const f = await fixture();
    const models = Array.from({ length: 200 }, (_, index) => `${"m".repeat(100)}-${index}`);
    f.external.routes["/v1/subscription"] = () => Response.json({ schema: SUBSCRIPTION_SCHEMA, issued: "later", providers: [
      { id: "claude", available: true, models: ["claude-one"], extra: 1 }, { id: "codex", available: true, models, extra: 1 }] });
    const status = await f.set();
    expect(status.providers.map(provider => provider.id)).toEqual(["codex"]);
    const kept = status.providers[0]!.models;
    expect(kept.length).toBeGreaterThan(50);
    expect(kept).toEqual(models.slice(0, kept.length));
    expect((await fs.stat(f.file)).size).toBeLessThanOrEqual(8192);
    expect(await (await f.restart()).status()).toEqual(status);
  });
});

describe("an active subscription", () => {
  it("relays Codex for every local project and machine with temporary handles only", async () => {
    const f = await fixture();
    await f.set();
    f.external.network.mockClear();
    for (const context of [scope, elsewhere]) {
      const key = await f.handle(context);
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(key).not.toBe(f.external.token);
      const response = await f.send(key);
      expect([response.status, response.headers.get("content-type")]).toEqual([200, "text/event-stream"]);
      expect(await response.text()).toBe("data: first\n\n");
      expect(await (await f.send(key, "/responses/compact")).json()).toEqual({ compacted: true });
      expect(await (await f.send(key, "/models?client_version=0.200.0")).json()).toEqual({ models: [{ slug: "gpt-one" }, { slug: "gpt-two" }] });
    }
    expect(f.external.network.mock.calls.map(call => String(call[0])).slice(0, 3)).toEqual([
      `${URL_V1}/responses`, `${URL_V1}/responses/compact`, `${URL_V1}/models?client_version=0.200.0`]);
    for (const [, init] of f.external.network.mock.calls) {
      const headers = new Headers(init!.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${f.external.token}`);
      expect(headers.has("cookie") || headers.has(POOL_TOKEN_HEADER)).toBe(false);
      expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
    }
    expect(await new Response(f.external.network.mock.calls[0]![1]!.body).json()).toEqual({ model: "gpt-one", stream: true });
    // A catalog handle has no thread, so it cannot start work.
    const catalog = await f.handle({ hostId: "host-three", projectId: null, threadId: null });
    expect((await f.send(catalog)).status).toBe(403);
    expect((await f.send(catalog, "/models")).status).toBe(200);
    expect(await f.handle(scope)).not.toBe(await f.handle(elsewhere));
  });

  it("starts work on any machine once a live check passes", async () => {
    const f = await fixture();
    await f.set();
    expect(await f.dispatch("host-nine", "project-nine")).toMatchObject({ action: "proceed" });
    expect(await f.dispatch(null)).toMatchObject({ action: "proceed" });
    expect(await f.health()).toMatchObject({ label: "Ready" });
    expect(await f.health({ hostId: "host-nine", projectId: "project-nine" })).toMatchObject({ label: "Ready" });
  });

  it("renews a subscribed thread handle on requests and expires it after a full idle day", async () => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    expect(await f.handle()).toBe(key);
    for (const route of ["/responses", "/responses/compact", "/models"]) {
      f.advance(86_399_999);
      expect((await f.send(key, route)).status).toBe(200);
    }
    f.advance(86_400_000);
    expect((await f.send(key)).status).toBe(401);
    expect(await f.handle()).not.toBe(key);
  });

  it("uses the version of a real local Codex in later checks", async () => {
    const f = await fixture();
    await f.set();
    await f.send(await f.handle(), "/models?client_version=0.201.0");
    await f.refresh();
    expect(String(f.external.network.mock.calls.at(-1)![0])).toBe(`${URL_V1}/subscription?client_version=0.201.0`);
  });

  it("revokes every handle on the first 401 and never returns to a local login", async () => {
    const f = await fixture();
    await f.set();
    const keys = [await f.handle(scope), await f.handle(elsewhere)];
    const signals = f.signals();
    f.external.pool.revoked = true;
    expect((await f.send(keys[0]!)).status).toBe(401);
    expect(await f.status()).toMatchObject({ state: "unauthorized", url: URL_V1 });
    expect(f.signals()).toBeGreaterThan(signals);
    f.external.network.mockClear();
    for (const key of keys) expect((await f.send(key)).status).toBe(401);
    expect(f.external.network).not.toHaveBeenCalled();
    const rejection = await f.dispatch();
    expect(rejection).toMatchObject({ action: "reject", message: expect.stringMatching(/не принимает токен/) });
    expect(await f.health()).toBeNull();
    expect(await f.health({ hostId: "any-host", projectId: "any-project" })).toMatchObject({ status: "unavailable" });
    // Switching the pool or one thread off is not a way back to the local login.
    await f.client("routing.set", { provider: "codex", enabled: false });
    await f.client("bypass.set", { threadId: scope.threadId, bypassed: true });
    expect((await f.send(await f.handle())).status).toBe(401);
    // A network failure proves nothing about the key, so the reason stays visible.
    f.external.network.mockRejectedValueOnce(Error("offline"));
    await f.dispatch();
    expect((await f.status()).state).toBe("unauthorized");
    f.external.pool.revoked = false;
    expect(await f.dispatch()).toMatchObject({ action: "proceed" });
    expect((await f.status()).state).toBe("active");
  });

  it("stays closed while the pool is unreachable and recovers by itself", async () => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    f.external.network.mockRejectedValue(Error("offline"));
    expect(await f.dispatch()).toMatchObject({ action: "reject", message: expect.stringMatching(/недоступен/) });
    expect((await f.status()).state).toBe("unavailable");
    expect(f.logs()).not.toContain("offline");
    expect((await f.send(key)).status).toBe(503);
    expect(await f.health()).toBeNull();
    await f.handle();
    f.external.network.mockReset().mockImplementation(async () => slugs("gpt-one"));
    expect(await f.dispatch()).toMatchObject({ action: "proceed" });
    expect((await f.status()).state).toBe("active");
  });

  it("does not ask for local accounts and does not retry through them", async () => {
    const f = await fixture();
    expect(f.needsConfiguration()).toHaveLength(1);
    await f.set();
    expect((await f.restart()).needsConfiguration()).toHaveLength(0);
  });

  it("does not call a thread local when the switch that is now ignored was off", async () => {
    const f = await fixture();
    await f.api.callRpc("routing.set", { provider: "codex", enabled: false });
    const thread = () => f.client("thread.account", { threadId: scope.threadId });
    expect(await thread()).toMatchObject({ state: "bypassed" });
    await f.set();
    expect(await thread()).toEqual({ state: "unobserved", account: null, lastUsedAt: null });
    await f.clear();
    expect(await thread()).toMatchObject({ state: "bypassed" });
  });

  it("stays closed for a launch that arrives while the plugin is unloading", async () => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    f.external.network.mockClear();
    const { entries: [address, handle], decision } = await f.lateLaunch();
    expect(decision).toMatchObject({ action: "reject" });
    expect(f.external.network).not.toHaveBeenCalled();
    expect(address).toMatchObject({ name: "CODEX_OPENAI_BASE_URL", value: { serverPath: expect.stringMatching(/\/remote-codex\/v1$/) } });
    expect(handle).toMatchObject({ name: "CODEX_POOL_AUTH_TOKEN", value: expect.stringMatching(/^[\w-]{43}$/) });
    expect(handle!.value).not.toBe(key);
  });

  it("survives a restart without a request, with new handles", async () => {
    const f = await fixture();
    const status = await f.set();
    const old = await f.handle();
    const next = await f.restart();
    f.external.network.mockClear();
    expect(await next.status()).toEqual(status);
    expect((await next.send(old)).status).toBe(401);
    expect(f.external.network).not.toHaveBeenCalled();
    expect((await next.send(await next.handle())).status).toBe(200);
    expect(await next.dispatch()).toMatchObject({ action: "proceed" });
  });
});

describe("a short interruption of the pool", () => {
  it("retries before it refuses a turn and stays active", async () => {
    const f = await fixture();
    await f.set();
    f.external.network.mockClear().mockImplementationOnce(async () => new Response(null, { status: 503 }));
    expect(await f.dispatch()).toMatchObject({ action: "proceed" });
    expect(f.external.network).toHaveBeenCalledTimes(2);
    expect((await f.status()).state).toBe("active");
  });

  it("does not stop turns or hide Codex for ten minutes after a good answer, and never uses a local login instead", async () => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    expect((await f.send(key)).status).toBe(200);
    const signals = f.signals();
    f.external.network.mockImplementation(async () => new Response(null, { status: 503 }));
    for (let turn = 0; turn < 2; turn++) {
      expect(await f.dispatch()).toMatchObject({ action: "proceed" });
      expect(await f.health()).toMatchObject({ label: "Ready" });
      expect((await f.send(await f.handle())).status).toBe(503);
    }
    expect([(await f.status()).state, f.signals()]).toEqual(["active", signals]);
    f.advance(600_000);
    expect(await f.dispatch()).toMatchObject({ action: "reject", message: expect.stringMatching(/недоступен/) });
    expect((await f.status()).state).toBe("unavailable");
  });

  it.each(["/responses", "/responses/compact", "/models"])("ends with the first good answer to a running session (%s)", async route => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    f.external.routes["/v1/subscription"] = () => new Response(null, { status: 503 });
    await expect(f.refresh()).rejects.toThrow(/503/);
    expect((await f.status()).state).toBe("unavailable");
    const signals = f.signals();
    expect((await f.send(key, route)).status).toBe(200);
    expect(await f.status()).toEqual(active);
    expect(f.signals()).toBe(signals + 1);
  });

  it("keeps a refused key refused when an older request still succeeds", async () => {
    const f = await fixture();
    await f.set();
    f.external.pool.revoked = true;
    await expect(f.refresh()).rejects.toThrow(/не принял токен/);
    f.external.pool.revoked = false;
    expect((await f.send(await f.handle())).status).toBe(200);
    expect((await f.status()).state).toBe("unauthorized");
  });
});

describe("VPN Guard of this BB", () => {
  const decision = (allowed: boolean, reason: string) => ({ schema: "bb-vpn-guard/network-decision/2", hostId: "pool-host", allowed, reason });
  /** Connected through the real policy. `guard` is what the Guard plugin does with each question. */
  async function guarded() {
    const f = await fixture();
    const guard = vi.fn(async (): Promise<unknown> => decision(true, "direct"));
    f.sdk.stub("system.config", async () => ({ primaryHostId: "pool-host" }) as never);
    f.sdk.stub("hosts.get", async () => ({ id: "pool-host", status: "connected", lifecycle: { phase: "active" } }) as never);
    f.sdk.stub("plugins.callRpc", guard as never);
    await f.api.callRpc("config.set", { vpnGuardEnabled: true });
    await f.set();
    const key = await f.handle();
    return { ...f, guard, key };
  }
  const silent = {
    timeout: async () => { throw Object.assign(Error("late"), { code: "plugin_rpc_timeout" }); },
    rpc_failed: async () => { throw Error("offline"); },
  };

  it.each(["timeout", "rpc_failed"] as const)("lets a turn start after a recent success while it is silent, but sends nothing without its permission (%s)", async reason => {
    const f = await guarded();
    expect((await f.send(f.key)).status).toBe(200);
    f.guard.mockImplementation(silent[reason]);
    f.external.network.mockClear();
    expect(await f.dispatch()).toMatchObject({ action: "proceed" });
    expect((await f.status()).state).toBe("active");
    expect((await f.send(f.key)).status).toBe(503);
    expect((await f.send(f.key, "/responses/compact")).status).toBe(503);
    expect(f.external.network).not.toHaveBeenCalled();
    // That refused request did not end the allowance either.
    expect(await f.dispatch()).toMatchObject({ action: "proceed" });
    f.guard.mockImplementation(async () => decision(true, "direct"));
    expect((await f.send(f.key)).status).toBe(200);
  });

  it.each(["timeout", "rpc_failed"] as const)("refuses a turn without a recent success while it is silent (%s)", async reason => {
    const f = await guarded();
    f.guard.mockImplementation(silent[reason]);
    f.external.network.mockClear();
    expect(await f.dispatch()).toMatchObject({ action: "reject", message: expect.stringMatching(/недоступен/) });
    expect(f.external.network).not.toHaveBeenCalled();
    expect((await f.status()).state).toBe("unavailable");
  });

  it("refuses at once when it blocks and forgets the recent success", async () => {
    const f = await guarded();
    expect((await f.send(f.key)).status).toBe(200);
    f.guard.mockImplementation(async () => decision(false, "manual_block"));
    f.external.network.mockClear();
    expect(await f.dispatch()).toMatchObject({ action: "reject" });
    expect((await f.status()).state).toBe("unavailable");
    f.guard.mockImplementation(silent.rpc_failed);
    expect(await f.dispatch()).toMatchObject({ action: "reject" });
    expect(f.external.network).not.toHaveBeenCalled();
  });
});

describe("recovery in the background", () => {
  afterEach(() => { vi.useRealTimers(); });
  /** The client alone: every faked timer belongs to it. */
  async function client(dir?: string) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const external = syntheticPool();
    const maintenance = new PoolMaintenance(async () => {});
    const states: string[] = [];
    const dirname = dir ?? await directory();
    const open = () => remoteSubscriptionClient({ directory: dirname, base: "", send: external.network, now: Date.now, maintenance,
      accounts: { list: async () => [], withSnapshot: async (action: (rows: never[]) => unknown) => ({ value: await action([]) }) } as never,
      changed: state => { states.push(state); } });
    const subscription = await open();
    cleanups.push(async () => subscription.dispose());
    const connect = () => subscription.set({ url: "https://pool.example", token: external.token });
    const offline = () => { external.network.mockClear(); external.routes["/v1/models"] = external.routes["/v1/subscription"] = () => new Response(null, { status: 503 }); };
    const online = () => { external.network.mockClear(); external.routes["/v1/models"] = () => slugs("gpt-one"); };
    /** Connected, and then a check of the owner found the pool out of reach. */
    const interrupted = async () => {
      await connect();
      offline();
      await expect(subscription.refresh()).rejects.toThrow(/503/);
      external.network.mockClear();
      expect([subscription.status().state, vi.getTimerCount()]).toEqual(["unavailable", 1]);
    };
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    return { ...external, subscription, maintenance, states, dirname, open, connect, offline, online, interrupted, pass };
  }

  it("returns Codex without the owner once the pool answers", async () => {
    const f = await client();
    await f.connect();
    expect(vi.getTimerCount()).toBe(0);
    await f.interrupted();
    // 10, 20, 30 and then again 30 seconds. One request each time.
    for (const [index, wait] of [10_000, 20_000, 30_000, 30_000].entries()) {
      await f.pass(wait - 1);
      expect(f.network).toHaveBeenCalledTimes(index);
      await f.pass(1);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), { interval: 0 });
      expect(f.network).toHaveBeenCalledTimes(index + 1);
    }
    expect(f.subscription.status().state).toBe("unavailable");
    f.online();
    const seen = f.states.length;
    await f.pass(30_000);
    await vi.waitFor(() => expect(f.subscription.status().state).toBe("active"), { interval: 0 });
    expect(f.states.slice(seen)).toEqual(["active"]);
    expect([f.network.mock.calls.length, vi.getTimerCount()]).toEqual([1, 0]);
  });

  it("keeps the saved description on 503 from the pool's manifest and goes on trying", async () => {
    const f = await client();
    await f.connect();
    const file = path.join(f.dirname, "remote-subscription.json");
    const before = await fs.readFile(file, "utf8");
    f.offline();
    await expect(f.subscription.refresh()).rejects.toThrow(/503/);
    expect(await fs.readFile(file, "utf8")).toBe(before);
    expect(f.subscription.status()).toEqual({ ...active, state: "unavailable" });
    f.online();
    await f.pass(10_000);
    await vi.waitFor(() => expect(f.subscription.status()).toEqual(active), { interval: 0 });
  });

  it("also starts from a saved description without Codex", async () => {
    const f = await client();
    f.routes["/v1/subscription"] = () => manifest({ id: "codex", available: false, models: [] });
    expect((await f.connect()).state).toBe("unavailable");
    f.subscription.dispose();
    expect(vi.getTimerCount()).toBe(0);
    const next = await f.open();
    try {
      expect([next.status().state, vi.getTimerCount()]).toEqual(["unavailable", 1]);
      await f.pass(10_000);
      await vi.waitFor(() => expect(next.status().state).toBe("active"), { interval: 0 });
    } finally { next.dispose(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for the end of maintenance without a request", async () => {
    const f = await client();
    await f.interrupted();
    f.online();
    const owner = randomUUID();
    await f.maintenance.acquireUpgrade(owner);
    await f.pass(25_000);
    expect(f.network).not.toHaveBeenCalled();
    expect([f.subscription.status().state, vi.getTimerCount()]).toEqual(["unavailable", 1]);
    await f.maintenance.release(owner);
    await f.pass(10_000);
    await vi.waitFor(() => expect(f.subscription.status().state).toBe("active"), { interval: 0 });
  });

  it("stops at a refused key and never starts for one", async () => {
    const f = await client();
    await f.interrupted();
    f.routes["/v1/models"] = () => new Response(null, { status: 401 });
    await f.pass(10_000);
    await vi.waitFor(() => expect(f.subscription.status().state).toBe("unauthorized"), { interval: 0 });
    f.online();
    expect(vi.getTimerCount()).toBe(0);
    await f.pass(120_000);
    expect(f.network).not.toHaveBeenCalled();
    expect(f.subscription.status().state).toBe("unauthorized");
  });

  it.each(["set", "clear", "dispose"] as const)("leaves no timer after %s, not even from a check that was on its way", async action => {
    const f = await client();
    await f.interrupted();
    let answer!: (response: Response) => void;
    f.routes["/v1/models"] = () => new Promise(resolve => { answer = resolve; });
    await f.pass(10_000);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"), { interval: 0 });
    f.routes["/v1/subscription"] = () => manifest({ id: "codex", available: true, models: ["gpt-one"] });
    if (action === "set") await f.connect();
    else await f.subscription[action]();
    const state = f.subscription.status().state;
    const seen = f.states.length;
    answer(slugs("late"));
    await f.pass(120_000);
    expect(state).toBe({ set: "active", clear: "none", dispose: "unavailable" }[action]);
    expect([f.subscription.status().state, f.states.length, vi.getTimerCount()]).toEqual([state, seen, 0]);
  });

  it("leaves no waiting timer after set, clear and dispose", async () => {
    const f = await client();
    await f.interrupted();
    f.routes["/v1/subscription"] = () => manifest({ id: "codex", available: true, models: ["gpt-one"] });
    await f.connect();
    expect(vi.getTimerCount()).toBe(0);
    await f.interrupted();
    await f.subscription.clear();
    expect(vi.getTimerCount()).toBe(0);
    f.routes["/v1/subscription"] = () => manifest({ id: "codex", available: true, models: ["gpt-one"] });
    await f.interrupted();
    f.subscription.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tells the page about the recovery of the running plugin", async () => {
    const f = await fixture();
    await f.set();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f.external.routes["/v1/subscription"] = () => new Response(null, { status: 503 });
    await expect(f.refresh()).rejects.toThrow(/503/);
    const signals = f.signals();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(async () => expect(await f.status()).toEqual(active), { interval: 0 });
    expect(f.signals()).toBe(signals + 1);
  });
});

describe("replacing the key", () => {
  it("revokes the old handles and never sends the old key to the new address", async () => {
    const f = await fixture();
    await f.set();
    const old = await f.handle();
    const next = secret();
    f.external.network.mockClear().mockImplementation(async (_url, init) =>
      new Headers(init?.headers).get("authorization") === `Bearer ${next}` ? slugs("next-model") : new Response(null, { status: 401 }));
    f.external.network.mockImplementationOnce(async () => new Response(null, { status: 404 }));
    expect(await f.set(next, "https://next.example")).toMatchObject({ state: "active", url: "https://next.example/v1" });
    expect((await f.send(old)).status).toBe(401);
    await f.send(await f.handle(), "/models");
    expect(f.external.network.mock.calls.length).toBeGreaterThan(2);
    for (const [url, init] of f.external.network.mock.calls) {
      expect(new URL(String(url)).host).toBe("next.example");
      expect(new Headers(init!.headers).get("authorization")).toBe(`Bearer ${next}`);
    }
  });

  it("keeps the saved key when the pool rejects the new one, and closes current connections", async () => {
    const f = await fixture();
    await f.set();
    const before = await fs.readFile(f.file, "utf8");
    const old = await f.handle();
    const wrong = secret();
    const message = await f.set(wrong).then(() => "", (error: Error) => error.message);
    expect(message).toMatch(/не принял токен/);
    expect(message).not.toContain(wrong);
    expect(await fs.readFile(f.file, "utf8")).toBe(before);
    expect(await f.status()).toEqual(active);
    expect((await f.send(old)).status).toBe(401);
    expect((await f.send(await f.handle())).status).toBe(200);
  });

  it("aborts traffic that still uses the previous key", async () => {
    const f = await fixture();
    await f.set();
    let started!: (signal: AbortSignal) => void;
    const running = new Promise<AbortSignal>(resolve => { started = resolve; });
    f.external.routes["/v1/responses"] = init => new Promise((_, reject) => {
      started(init.signal!);
      init.signal!.addEventListener("abort", () => reject(Error("cancelled")));
    });
    const pending = f.send(await f.handle());
    const signal = await running;
    await f.set();
    expect(signal.aborted).toBe(true);
    expect((await pending).status).toBe(503);
  });

  it("reports a storage failure and keeps the previous key in force", async () => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    await fs.unlink(f.file);
    await fs.mkdir(f.file); // A file cannot replace a directory.
    await expect(f.set()).rejects.toThrow(/Не удалось сохранить/);
    expect((await fs.readdir(f.secrets)).filter(name => name.startsWith("remote-subscription"))).toEqual(["remote-subscription.json"]);
    expect((await f.send(key)).status).toBe(200);
  });
});

describe("checking again", () => {
  it("updates the models without interrupting running work", async () => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    f.advance(60_000);
    f.external.routes["/v1/subscription"] = () => manifest({ id: "codex", available: true, models: ["gpt-three"] });
    const before = (await f.status()).checkedAt!;
    const status = await f.refresh();
    expect(status).toEqual({ ...active, checkedAt: before + 60_000, providers: [{ id: "codex", available: true, models: ["gpt-three"] }] });
    expect((await f.saved()).snapshot).toEqual({ checkedAt: before + 60_000, providers: status.providers });
    expect((await f.send(key)).status).toBe(200);
  });

  it("closes current connections when the pool no longer accepts the key", async () => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    f.external.pool.revoked = true;
    await expect(f.refresh()).rejects.toThrow(/не принял токен/);
    f.external.network.mockClear();
    expect((await f.send(key)).status).toBe(401);
    expect(f.external.network).not.toHaveBeenCalled();
    expect((await f.status()).state).toBe("unauthorized");
    expect(await f.exists()).toBe(true);
  });

  it("treats a 401 from the fallback catalog the same way", async () => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    f.external.routes["/v1/subscription"] = () => new Response(null, { status: 404 });
    f.external.routes["/v1/models"] = () => new Response(null, { status: 401 });
    await expect(f.refresh()).rejects.toThrow(/не принял токен/);
    f.external.network.mockClear();
    expect((await f.send(key)).status).toBe(401);
    expect(f.external.network).not.toHaveBeenCalled();
  });

  it("says that the pool is unavailable but keeps the last known models", async () => {
    const f = await fixture();
    await f.set();
    f.external.network.mockRejectedValue(Error("offline"));
    await expect(f.refresh()).rejects.toThrow(/Не удалось связаться/);
    expect(await f.status()).toEqual({ ...active, state: "unavailable" });
  });

  it("forgets the models when the pool takes Codex away from this key", async () => {
    const f = await fixture();
    await f.set();
    f.external.routes["/v1/subscription"] = () => manifest();
    await expect(f.refresh()).rejects.toThrow(/не даёт доступа к Codex/);
    expect(await f.status()).toEqual({ ...active, state: "unavailable", providers: [] });
    expect((await f.saved()).snapshot.providers).toEqual([]);
    await f.handle(); // Still closed to the local login.
  });

  it("needs a saved subscription", async () => {
    const f = await fixture();
    await expect(f.refresh()).rejects.toThrow(/не подключена/);
    expect(f.external.network).not.toHaveBeenCalled();
  });
});

describe("disconnecting", () => {
  it("deletes the credential, revokes the handles and returns to the ordinary pool", async () => {
    const f = await fixture();
    await f.set();
    const key = await f.handle();
    expect(await f.clear()).toEqual(none);
    expect(await f.exists()).toBe(false);
    f.external.network.mockClear();
    expect((await f.send(key)).status).toBe(401);
    expect(f.external.network).not.toHaveBeenCalled();
    expect((await f.env())[0]!.value).toEqual({ serverPath: "/api/v1/plugins/account-pool-balanced/http/v1" });
    expect(await f.dispatch()).toMatchObject({ action: "proceed" });
    expect(await (await f.restart()).status()).toEqual(none);
    expect(await f.clear()).toEqual(none);
  });

  it.each(["set", "refresh"] as const)("wins over a running %s: a late answer cannot bring the subscription back", async action => {
    const f = await fixture();
    if (action === "refresh") await f.set();
    let answer!: (response: Response) => void;
    f.external.routes["/v1/subscription"] = () => new Promise(resolve => { answer = resolve; });
    const running = f[action]().then(() => "done", (error: Error) => error.message);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    f.external.network.mockClear();
    const queued = f.set().then(() => "done", (error: Error) => error.message);
    const cleared = f.clear();
    answer(manifest({ id: "codex", available: true, models: ["late"] }));
    expect(await cleared).toEqual(none);
    expect([await running, await queued]).toEqual(["Проверка отменена.", "Проверка отменена."]);
    expect(f.external.network).not.toHaveBeenCalled(); // The queued check never sends its key.
    expect([await f.exists(), await f.status()]).toEqual([false, none]);
    await f.addLocal(); // The aborted check released its claim.
  });

  it("does not wait for a local network check that hangs, not even for a queued one", async () => {
    const f = await fixture();
    const hang = vi.fn(() => new Promise<never>(() => {}));
    f.proof.mockImplementation(hang);
    const asked = [f.set(), f.set()].map(check => check.then(() => "done", (error: Error) => error.message));
    await vi.waitFor(() => expect(hang).toHaveBeenCalled());
    expect(await f.clear()).toEqual(none);
    expect(await Promise.all(asked)).toEqual(["Проверка отменена.", "Проверка отменена."]);
    f.proof.mockImplementation(async at => vpnProof(at, "connected"));
  });

  it("stays in force when the file cannot be deleted", async () => {
    const f = await fixture();
    await f.set();
    await fs.unlink(f.file);
    await fs.mkdir(f.file); // Only a file can be unlinked.
    await expect(f.clear()).rejects.toThrow(/Не удалось удалить/);
    expect((await f.status()).state).toBe("active");
    await f.handle();
  });
});

describe("the saved file", () => {
  const record = (patch: object = {}) => JSON.stringify({ schema: "bb-account-pool/remote-subscription/1", url: URL_V1, token: secret(),
    snapshot: { checkedAt: 1, providers: [{ id: "codex", available: true, models: ["gpt-one"] }] }, ...patch });
  const plant = async (f: Fixture, content: string, mode = 0o600) => { await fs.writeFile(f.file, content, { mode }); };
  it.each([
    ["readable by others", (f: Fixture) => plant(f, record(), 0o644)],
    ["readable by the group", (f: Fixture) => plant(f, record(), 0o640)],
    ["a symbolic link", async (f: Fixture) => {
      await fs.writeFile(f.file + ".real", record(), { mode: 0o600 });
      await fs.symlink(f.file + ".real", f.file);
    }],
    // Reading it would never end.
    ["a pipe", async (f: Fixture) => { execFileSync("mkfifo", ["-m", "600", f.file]); }],
    ["a second hard link", async (f: Fixture) => { await plant(f, record()); await fs.link(f.file, f.file + ".copy"); }],
    ["too large", (f: Fixture) => plant(f, record() + " ".repeat(8192))],
    ["not JSON", (f: Fixture) => plant(f, "{")],
    ["another schema", (f: Fixture) => plant(f, record({ schema: "bb-account-pool/remote-subscription/2" }))],
    ["a malformed token", (f: Fixture) => plant(f, record({ token: "short" }))],
    ["an address that is not canonical", (f: Fixture) => plant(f, record({ url: "https://pool.example" }))],
    ["an unsafe address", (f: Fixture) => plant(f, record({ url: "http://pool.example/v1" }))],
  ] as const)("blocks Codex instead of falling back when it is %s", async (_name, prepare) => {
    const first = await fixture();
    await prepare(first);
    const f = await first.restart();
    expect(await f.status()).toEqual({ ...none, state: "damaged" });
    await expectBlocked(f);
    await expect(f.refresh()).rejects.toThrow(/повреждён/);
    await expect(f.addLocal()).rejects.toThrow(/сначала отключите подписку/);
    expect(await f.clear()).toEqual(none);
    expect(await f.exists()).toBe(false);
    await f.addLocal();
  });

  it("is replaced in one step, never rewritten in place", async () => {
    const f = await fixture();
    await f.set();
    const before = await fs.readFile(f.file, "utf8");
    const reader = await fs.open(f.file);
    try {
      f.advance(1000);
      await f.refresh();
      expect(await reader.readFile("utf8")).toBe(before);
      expect(await fs.readFile(f.file, "utf8")).not.toBe(before);
    } finally { await reader.close(); }
  });

  it("can be replaced by a new connection", async () => {
    const first = await fixture();
    await plant(first, "{");
    const f = await first.restart();
    expect(await f.set()).toEqual(active);
    expect(await (await f.restart()).status()).toEqual(active);
  });

  it("never takes over a pool that has local Codex accounts", async () => {
    const first = await fixture();
    const account = await first.addLocal();
    await plant(first, record({ token: first.external.token }));
    const f = await first.restart();
    first.external.network.mockClear();
    expect(await f.status()).toMatchObject({ state: "conflict", url: URL_V1 });
    // The local accounts keep serving as if the file were not there.
    expect((await f.env())[0]!.value).toEqual({ serverPath: "/api/v1/plugins/account-pool-balanced/http/v1" });
    expect(await f.dispatch()).toMatchObject({ action: "proceed" });
    await expect(f.refresh()).rejects.toThrow(/локальные аккаунты Codex/);
    expect(first.external.network).not.toHaveBeenCalled();
    // Removing the last account is not consent either: the owner activates the subscription explicitly.
    await f.client("account.remove", { id: account.id });
    expect((await f.env())[0]!.value).toEqual({ serverPath: "/api/v1/plugins/account-pool-balanced/http/v1" });
    // From that request on Codex belongs to the pool, even if the pool refuses it.
    first.external.pool.revoked = true;
    await expect(f.refresh()).rejects.toThrow(/не принял токен/);
    expect((await f.status()).state).toBe("unauthorized");
    await f.handle();
    expect(await f.dispatch()).toMatchObject({ action: "reject" });
    first.external.pool.revoked = false;
    expect(await f.refresh()).toEqual(active);
    expect((await f.send(await f.handle())).status).toBe(200);
  });

  it("comes into force at the next start that finds no local Codex accounts", async () => {
    const first = await fixture();
    const account = await first.addLocal();
    await plant(first, record({ token: first.external.token }));
    const f = await first.restart();
    await f.client("account.remove", { id: account.id });
    expect((await f.status()).state).toBe("conflict");
    const next = await f.restart();
    expect((await next.status()).state).toBe("active");
    expect((await next.send(await next.handle())).status).toBe(200);
  });

  it("reports a conflict for a damaged file too, without blocking the local accounts", async () => {
    const first = await fixture();
    await first.addLocal();
    await plant(first, "{");
    const f = await first.restart();
    expect(await f.status()).toEqual({ ...none, state: "conflict" });
    expect((await f.env())[0]!.value).toEqual({ serverPath: "/api/v1/plugins/account-pool-balanced/http/v1" });
    expect(await f.clear()).toEqual(none);
  });
});

it.each(["subscription","pin","partial pin"])("keeps the local picker unavailable for external Codex (%s)", async mode=>{
  const pin = {url:"https://pinned.example/v1",projectId:scope.projectId,hostId:scope.hostId};
  const f=await fixture({withHost:true,pin:mode==="subscription"?undefined:mode==="pin"?pin:{url:pin.url}});
  const input={threadId:scope.threadId};
  if(mode==="subscription"){
    expect(await f.client("thread.accountChoices",input)).toMatchObject({available:true,mode:"auto",accounts:[]});
    await f.set();
  }
  expect(await f.client("thread.accountChoices",input)).toEqual({available:false,currentAccountId:null,mode:"auto",pinned:false,accounts:[]});
  expect(await f.client("thread.account",input)).toEqual({state:"unobserved",account:null,lastUsedAt:null});
  for(const accountId of [null,randomUUID()])
    await expect(f.client("thread.switchAccount",{...input,accountId})).rejects.toThrow();
  if(mode==="subscription"){
    await f.clear();
    expect((await f.client("thread.accountChoices",input)).available).not.toBe(false);
  }
});

describe("the server administrator's pin", () => {
  const pin = { url: "https://pinned.example/v1", projectId: scope.projectId, hostId: scope.hostId };
  it.each(["options", "environment", "partial environment"])("has priority over the page (%s)", async source => {
    const first = await fixture();
    await first.set();
    const file = await fs.readFile(first.file, "utf8");
    if (source !== "options") {
      vi.stubEnv("BB_POOL_REMOTE_CODEX_URL", pin.url);
      if (source === "environment") {
        vi.stubEnv("BB_POOL_REMOTE_CODEX_PROJECT", pin.projectId);
        vi.stubEnv("BB_POOL_REMOTE_CODEX_HOST", pin.hostId);
      }
    }
    const f = await fixture({ dir: first.dataDir, pool: first.external, ...(source === "options" ? { pin } : {}) });
    first.external.network.mockClear();
    for (const action of [f.set, f.refresh, f.clear]) await expect(action()).rejects.toThrow(/администратор/);
    const status = await f.client("status.get", null);
    expect(status.remoteCodex).toEqual({ pin: source === "partial environment" ? null : pin, configured: false });
    expect(status).not.toHaveProperty("remoteSubscription");
    // The pinned mode has no key yet, so it stays closed instead of using the saved subscription.
    await expectBlocked(f);
    expect(await fs.readFile(first.file, "utf8")).toBe(file);
    if (source === "partial environment") return;
    await f.client("remoteCodex.set", { ...pin, token: first.external.token });
    first.external.network.mockClear();
    expect((await f.send(await f.handle(elsewhere))).status).toBe(401);
    expect((await f.send(await f.handle(scope))).status).toBe(200);
    // The pinned catalog request is passed on exactly as Codex sent it.
    await f.send(await f.handle(scope), "/models");
    expect(first.external.network.mock.calls.map(call => String(call[0]))).toEqual([`${pin.url}/responses`, `${pin.url}/models`]);
  });
});

describe("maintenance", () => {
  it("holds new checks, parks running threads and is not sealed while a check is open", async () => {
    const init = vi.spyOn(PoolMaintenance.prototype, "initialize");
    const f = await fixture();
    const gate = init.mock.contexts[0] as unknown as PoolMaintenance;
    const owner = randomUUID();
    await f.set();
    const key = await f.handle();
    // The check waits for the local network policy: no request is counted anywhere else yet.
    let release!: () => void;
    const policy = new Promise<void>(resolve => { release = resolve; });
    f.proof.mockClear().mockImplementationOnce(async at => { await policy; return vpnProof(at, "connected"); });
    f.external.network.mockClear();
    const checking = f.refresh();
    await vi.waitFor(() => expect(f.proof).toHaveBeenCalled());
    await gate.acquireUpgrade(owner);
    try {
      expect(f.external.network).not.toHaveBeenCalled();
      await expect(gate.sealUpgrade(owner)).rejects.toThrow("not drained");
      const wait = vi.spyOn(gate, "waitForUpgrade");
      const parked = f.send(key);
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
      expect(await f.dispatch()).toMatchObject({ action: "reject" });
      release();
      await checking;
      // A drain refuses new work, but it is not a failure of the external pool.
      expect(await f.dispatch()).toMatchObject({ action: "reject" });
      expect((await f.status()).state).toBe("active");
      f.external.network.mockClear();
      await expect(f.refresh()).rejects.toThrow(/обслуживани/);
      expect((await f.status()).state).toBe("active");
      expect(f.external.network).not.toHaveBeenCalled();
      expect((await gate.sealUpgrade(owner)).lease?.upgrade).toBe("sealed");
      await gate.release(owner);
      const response = await parked;
      expect(response.status).toBe(200);
      await response.text();
    } finally { release(); await gate.release(owner); }
  });
});

describe("who may manage the subscription", () => {
  it.each([["set", { url: "https://other.example", token: secret() }], ["refresh", null], ["clear", null]] as const)(
    "admits only a BB client to %s, on the running plugin", async (action, input) => {
      const f = await fixture();
      await f.set();
      const before = await fs.readFile(f.file, "utf8");
      f.external.network.mockClear();
      const method = `remoteSubscription.${action}`;
      for (const caller of [undefined, null, {}, { kind: "plugin" }, { kind: "plugin", pluginId: "model-connections" },
        { kind: "plugin", pluginId: "vpn-guard" }, { kind: "client", pluginId: "model-connections" }])
        expect(() => f.handlers[method]!(input, { experimental_caller: caller })).toThrow(PoolManagementLocked);
      await expect(f.api.callRpc(method, input)).rejects.toThrow();
      expect(f.external.network).not.toHaveBeenCalled();
      expect([await fs.readFile(f.file, "utf8"), await f.status()]).toEqual([before, active]);
    });
});

it.each(["declared", "missing", "delayed", "extended", "future"])("connects a BB without local accounts to a real pool and closes on revocation (%s MIME)", async mime => {
  const dataDir = await directory();
  const opening = mime==="future" ? 'event: future.v2\r\ndata: {"revision":2,\r\ndata: "note":"café"}\r\n\r\n' :
    'event: response.created\r\ndata: {"type":"response.created","sequence_number":0,' +
    (mime==="extended" ? '"extra":{"revision":2,"tags":["one"]},' : '') +
    '"response":{"id":"resp_fixture","object":"response","status":"in_progress","output":[],"instructions":"' +
    (mime === "delayed" ? "x".repeat(572812) : "café") + '"}}\r\n\r\n';
  const tail = 'data: {"type":"response.completed","sequence_number":1,"response":{"id":"resp_fixture","object":"response","status":"completed","output":[]}}\n\n';
  let source!: ReadableStreamDefaultController<Uint8Array>;
  let posts = 0;
  let invalid = false;
  const provider = vi.fn<typeof fetch>(async input => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/models")) return Response.json({ models: ["gpt-one", "gpt-two"].map(slug => ({ slug, display_name: slug,
      context_window: 64_000, max_context_window: 128_000, visibility: "list", supported_in_api: true, priority: 1,
      supported_reasoning_levels: [], model_messages: { instructions_template: "fixture" }, shell_type: "unified_exec",
      truncation_policy: { mode: "tokens", limit: 10_000 }, support_verbosity: true, experimental_supported_tools: [] })) });
    if (pathname.endsWith("/responses/compact")) return Response.json({ output: [] });
    if (pathname.endsWith("/responses")) {
      posts++;
      if (invalid) return new Response(Buffer.from('data: {"type":}\n\n'));
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          source = controller;
          const bytes = Buffer.from(opening);
          if (mime === "delayed") {
            controller.enqueue(bytes.subarray(0,2000));
            const timer = setTimeout(() => controller.enqueue(bytes.subarray(2000)),580);
            cleanups.push(async()=>clearTimeout(timer));
            return;
          }
          const split = bytes.indexOf(0xc3) + 1;
          for (const part of [bytes.subarray(0, split), bytes.subarray(split, -1), bytes.subarray(-1)])
            controller.enqueue(part);
        },
      }), {headers: {"x-codex-turn-state":"fixture", ...(mime==="declared"?{"content-type":"text/event-stream"}:{})}});
    }
    return Response.json({});
  });
  const server = createFakePluginHost({ pluginId: "account-pool-balanced", dataDir,
    sdk: { hosts: { list: async () => [] }, system: { providerStates: async () => ({ providers: [] }) } } });
  cleanups.push(() => server.harness.lifecycle.dispose());
  await createAccountPoolPlugin({ vpnPayload: async at => vpnProof(at, "connected"), fetch: provider, fetchIpv4: provider,
    importCodexCredentials: async () => ({ accessToken: "provider-login", refreshToken: "refresh", expiresAt: Date.now() + 86_400_000,
      idToken: null, accountId: "chatgpt", email: "owner@example.com" }) })(server.bb);
  const pool = server.harness.behavior;
  const service = pool.runService("hub");
  cleanups.push(async () => { service.controller.abort(); await service.done; });
  await pool.callRpc("account.add", { provider: "codex", source: { kind: "import" }, label: null, priority: 0 });
  const tokenFile = path.join(dataDir, "client.token");
  expect((await pool.runCli(["client", "add", "team", "--output", tokenFile])).exitCode).toBe(0);
  const token = (await fs.readFile(tokenFile, "utf8")).trim();

  // The only network of the subscribing BB is that pool's HTTP surface.
  const f = await fixture();
  f.external.network.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://pool.example");
    const response = await pool.fetchHttp(init?.method ?? "GET", url.pathname + url.search, init);
    // Model a gateway's plain-text default before the existing relay checks the MIME.
    if (!response.headers.has("content-type")) response.headers.set("content-type", "text/plain");
    return response;
  });
  expect(await f.set(token)).toEqual(active);
  expect(await f.dispatch()).toMatchObject({ action: "proceed" });
  const key = await f.handle();
  expect((await (await f.send(key, "/models?client_version=0.179.0")).json()).models.map((row: { slug: string }) => row.slug))
    .toEqual(["gpt-one", "gpt-two"]);
  const stream = await f.send(key);
  expect(stream.status).toBe(200);
  expect(stream.headers.get("content-type")).toBe("text/event-stream");
  expect(stream.headers.get("x-codex-turn-state")).toBe("fixture");
  const reader = stream.body!.getReader();
  const first = await reader.read();
  expect(first.value?.length).toBeGreaterThan(0); // No EOF or terminal event yet.
  source.enqueue(Buffer.from(tail));
  source.close();
  const chunks = [first.value!];
  for (let part = await reader.read(); !part.done; part = await reader.read()) chunks.push(part.value);
  expect(Buffer.concat(chunks).equals(Buffer.from(opening + tail))).toBe(true);
  expect(posts).toBe(1);
  invalid = true;
  const rejected = await f.send(key);
  expect(rejected.status).toBe(502);
  await rejected.body?.cancel();
  expect(posts).toBe(2);
  expect((await f.send(key, "/responses/compact")).status).toBe(200);
  // The provider saw the pool's own login, never the client credential or the local one.
  const logins = provider.mock.calls.map(call => new Headers(call[1]?.headers).get("authorization")).filter(Boolean);
  expect(new Set(logins)).toEqual(new Set(["Bearer provider-login"]));

  expect((await pool.runCli(["client", "revoke", "team"])).exitCode).toBe(0);
  expect((await f.send(key)).status).toBe(401);
  expect(await f.dispatch()).toMatchObject({ action: "reject" });
  await expect(f.refresh()).rejects.toThrow(/не принял токен/);
  expect((await f.status()).state).toBe("unauthorized");
  await f.handle();
});
