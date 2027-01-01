import fs from "node:fs/promises";
import http, { type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountSchema, statusReportSchema, type ProviderReadiness } from "./contracts.js";
import { adminJournalPageSchema } from "./admin-journal.js";
import { forwardedRouteContract, forwardedRouteMethod, pluginRouteContract, pluginRouteMethod, pluginRouteSchema, ROUTE_BRIDGE_ID } from "./plugin-route.js";
import { createAccountPoolPlugin, type AccountPoolPluginOptions } from "./server.js";
import { HubTokenStore } from "./store.js";
import { vpnProof } from "./vpn-test-fixture.js";

type Provider = "claude" | "codex";
type Api = "anthropic-messages" | "openai-codex-responses";
interface Seen { url: string; headers: IncomingHttpHeaders; body: Buffer }
type Answer = (seen: Seen, response: ServerResponse) => void;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });

const HARNESS = { experimental_caller: { kind: "plugin", pluginId: "bb--harness" } };
const SSE = ["event: message_start\ndata: {\"type\":\"message_start\"}\n\n", "event: ping\ndata: {\"n\":1}\n\n", "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"];
const stream: Answer = (_seen, response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const parts = [...SSE];
  const next = () => { const part = parts.shift(); if (part === undefined) response.end(); else { response.write(part); setImmediate(next); } };
  next();
};

async function upstream(answer: Answer) {
  const seen: Seen[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
      const row = { url: request.url!, headers: request.headers, body: Buffer.concat(chunks) };
      seen.push(row);
      answer(row, response);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { seen, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

/** The whole plugin on a fake BB, a real HTTP provider behind it, and calls with the caller that BB would state. */
const only = (...projects: string[]) => ({ onlySelected: true, rules: projects.map(projectId => ({ projectId, role: "inherit" })) });

async function pool({ provider = "claude", accounts = 1, answer = stream, config = {}, options = {}, dataDir }: {
  provider?: Provider; accounts?: number; answer?: Answer; config?: object; options?: AccountPoolPluginOptions; dataDir?: string } = {}) {
  const { seen, url } = await upstream(answer);
  const dir = dataDir ?? await fs.mkdtemp(path.join(tmpdir(), "plugin-route-"));
  if (!dataDir) cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const installed = [{ id: "fixture-pool", enabled: true }, { id: "bb--harness", enabled: true }, { id: "other", enabled: true }];
  const world = { installed, machines: [{ id: "host-one", name: "One" }], projects: [{ id: "project-one", name: "First" }, { id: "project-two", name: "Second" }], pluginsAnswer: true, busy: false, vpn: "connected" as "connected" | "disconnected" };
  const host = createFakePluginHost({ pluginId: "fixture-pool", dataDir: dir, sdk: {
    hosts: { list: async () => world.machines, get: async ({ hostId }: { hostId: string }) => makeHostResponse({ id: hostId }) },
    system: { providerStates: async () => ({ providers: [] }) },
    projects: { list: async () => { if (!world.pluginsAnswer) throw Error("BB is busy"); return world.projects; } },
    plugins: { list: async () => { if (!world.pluginsAnswer) throw Error("BB is busy"); return { plugins: world.installed }; } },
  } } as Parameters<typeof createFakePluginHost>[0]);
  await host.bb.storage.kv.set("config", { anthropicUpstreamBaseUrl: url, codexUpstreamBaseUrl: url, vpnOnlyProviders: [], vpnPolicyVersion: 2, ...config });
  const handlers: Record<string, (input: unknown, context?: unknown) => Promise<unknown>> = {};
  const published: Record<string, unknown> = {};
  const register = host.bb.rpc.register.bind(host.bb.rpc) as (...args: unknown[]) => void;
  vi.spyOn(host.bb.rpc, "register").mockImplementation(((contract: object, own: typeof handlers, about: unknown) => {
    Object.assign(handlers, own);
    for (const name of Object.keys(contract)) published[name] = about;
    register(contract, own, about);
  }) as never);
  let imported = 0;
  await createAccountPoolPlugin({
    vpnPayload: async at => vpnProof(at, world.vpn), usageUrl: "data:application/json,{}", codexUsageUrl: "data:application/json,{}",
    importCodexCredentials: async () => {
      const n = ++imported;
      return { accessToken: `codex-access-${n}`, refreshToken: "synthetic-refresh", idToken: null, accountId: `chatgpt-${n}`,
        email: `person${n}@example.com`, expiresAt: Date.now() + 86_400_000 };
    }, ...options,
  })(host.bb);
  const { callRpc, runCli, fetchHttp } = host.harness.behavior;
  const added = [];
  for (let n = 1; n <= accounts; n++) added.push(accountSchema.parse(await callRpc("account.add", { provider, label: `Fixture ${n}`, priority: n,
    source: provider === "codex" ? { kind: "import" } : { kind: "api-key", apiKey: `synthetic-key-${n}` } })));
  const service = host.harness.behavior.runService("hub");
  const stop = async () => { service.controller.abort(); await service.done; await host.harness.lifecycle.dispose(); };
  cleanups.push(stop);
  const status = async () => statusReportSchema.parse(JSON.parse((await runCli(["status", "--json"])).stdout));
  await vi.waitFor(async () => expect((await status()).accepting).toBe(true));
  const ask = async (api: Api = provider === "codex" ? "openai-codex-responses" : "anthropic-messages", context: unknown = HARNESS) =>
    pluginRouteSchema.parse(await handlers[pluginRouteMethod]!({ api }, context));
  const routed = async (context?: unknown) => {
    const route = await ask(undefined, context);
    if (route.kind !== "routed") throw Error("The plugin was not routed.");
    return route;
  };
  /** Calls the address as harness builds it: the base from the answer and its own ending. */
  const post = (route: { baseUrl: string; token: string }, ending: string, init: { headers?: Record<string, string>; body: string | Uint8Array }) => {
    const { origin, pathname } = new URL(route.baseUrl + ending);
    expect(origin).toBe(new URL(host.bb.server.loopbackBaseUrl).origin);
    const mount = "/api/v1/plugins/fixture-pool/http";
    expect(pathname.startsWith(mount)).toBe(true);
    return fetchHttp("POST", pathname.slice(mount.length), { headers: { authorization: `Bearer ${route.token}`, "content-type": "application/json", ...init.headers }, body: init.body as string });
  };
  const claude = (route: { baseUrl: string; token: string }, session = "one", headers: Record<string, string> = {}) => post(route, "/v1/messages", {
    headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219,oauth-2025-04-20", ...headers },
    body: JSON.stringify({ model: "claude-fixture", stream: true, messages: [], metadata: { user_id: JSON.stringify({ session_id: session }) } }) });
  const codexBody = (session: string, model = "gpt-fixture") => zlib.zstdCompressSync(JSON.stringify({ model, stream: true, store: false, input: [], prompt_cache_key: session }));
  const codex = (route: { baseUrl: string; token: string }, session = "one", { model, headers = {}, body = codexBody(session, model) }: { model?: string; headers?: Record<string, string>; body?: Uint8Array } = {}) =>
    post(route, "/responses", { body, headers: { "content-encoding": "zstd", accept: "text/event-stream", "openai-beta": "responses=experimental",
      originator: "pi", "session-id": session, "x-client-request-id": session, ...headers } });
  return { ask, routed, post, claude, codex, codexBody, seen, world, status, stop, handlers, published, callRpc, runCli, fetchHttp, host, dir, accounts: added,
    secrets: path.join(dir, "plugins", "fixture-pool", "secrets", "accounts") };
}
const reason = (response: Response) => [response.status, response.headers.get("x-bb-pool-error")];

describe("who may ask for a route", () => {
  it("is found by the method name and answers a plugin only", async () => {
    const f = await pool();
    expect(f.published[pluginRouteMethod]).toMatchObject({ experimental_discoverable: true });
    // BB reports the page, the CLI and an agent in a chat alike as a client.
    for (const context of [undefined, {}, { experimental_caller: undefined }, { experimental_caller: { kind: "client" } },
      { experimental_caller: { kind: "client", pluginId: "bb--harness" } }, { experimental_caller: { kind: "plugin" } }, { experimental_caller: { kind: "cli" } }])
      await expect(f.handlers[pluginRouteMethod]!({ api: "anthropic-messages" }, context)).rejects.toMatchObject({
        code: "forbidden", [Symbol.for("@get-bb/plugin-sdk/rpc-refusal")]: true });
    await expect(f.ask("anthropic-messages", { experimental_caller: { kind: "plugin", pluginId: "../host-one" } })).rejects.toMatchObject({ code: "invalid" });
    expect((await f.status()).hosts.map(host => host.hostId)).not.toContain("plugin-bb--harness");
    await expect(f.callRpc(pluginRouteMethod, { api: "anthropic-messages" })).rejects.toThrow();
    await expect(f.callRpc(pluginRouteMethod, { api: "other" })).rejects.toThrow();
  });

  it("gives each plugin one key of its own and shows it with the other clients", async () => {
    const f = await pool();
    const first = await f.routed(), again = await f.routed();
    const other = await f.routed({ experimental_caller: { kind: "plugin", pluginId: "other" } });
    expect(again).toEqual(first);
    expect(other.token).not.toBe(first.token);
    expect(first.baseUrl).toMatch(/\/api\/v1\/plugins\/fixture-pool\/http$/);
    const report = await f.runCli(["status", "--json"]);
    expect(report.stdout).toContain("plugin-bb--harness");
    expect(report.stdout).not.toContain(first.token);
    await f.callRpc("token.rotate", { machine: "plugin-bb--harness" });
    expect((await f.routed()).token).not.toBe(first.token);
    // Harness keeps a key for ten minutes, and so long the replaced one goes on.
    expect((await f.claude(first)).status).toBe(200);
  });
});

describe("a question that the route plugin passes on", () => {
  const by = (pluginId: string, kind = "plugin") => ({ experimental_caller: { kind, pluginId } });
  const BRIDGE = by(ROUTE_BRIDGE_ID);

  it("gets the key of the plugin that asked, the same as without the route plugin", async () => {
    const f = await pool();
    const forward = async (plugin: string) => pluginRouteSchema.parse(await f.handlers[forwardedRouteMethod]!({ api: "anthropic-messages", plugin }, BRIDGE));
    const direct = await f.routed();
    expect(await forward("bb--harness")).toEqual(direct);
    expect(await forward("other")).not.toEqual(direct);
    const clients = (await f.runCli(["status", "--json"])).stdout;
    expect(clients).toContain("plugin-bb--harness");
    expect(clients).not.toContain(`plugin-${ROUTE_BRIDGE_ID}`);
    expect((await f.claude(direct)).status).toBe(200);
  });

  it("keeps the project of the plugin that asked", async () => {
    const f = await pool();
    const forward = (plugin: string) => f.handlers[forwardedRouteMethod]!({ api: "anthropic-messages", plugin }, BRIDGE);
    await f.callRpc("account.setProjects", { accountId: f.accounts[0]!.id, projects: only("project-one") });
    await f.runCli(["client", "project", "bb--harness", "--project", "project-one"]);
    expect(await forward("bb--harness")).toMatchObject({ kind: "routed" });
    expect(await forward("other")).toEqual({ kind: "unavailable" });
  });

  it("is taken from no one else, and never for a person or for the route plugin itself", async () => {
    const f = await pool();
    const ask = (plugin: string, context?: unknown) => f.handlers[forwardedRouteMethod]!({ api: "anthropic-messages", plugin }, context);
    for (const context of [undefined, HARNESS, by("other"), by(ROUTE_BRIDGE_ID, "client")])
      await expect(ask("bb--harness", context)).rejects.toMatchObject({ code: "forbidden" });
    for (const plugin of ["bb", ROUTE_BRIDGE_ID]) await expect(ask(plugin, BRIDGE)).rejects.toMatchObject({ code: "forbidden" });
    await expect(ask("../host-one", BRIDGE)).rejects.toMatchObject({ code: "invalid" });
    // BB checks the input by these forms: a name in the method for everyone is an error and not left out of account.
    expect(pluginRouteContract[pluginRouteMethod].input.safeParse({ api: "anthropic-messages", plugin: "bb--harness" }).success).toBe(false);
    expect((await f.status()).hosts.map(host => host.hostId)).toEqual([]);
    // Other plugins do not find this method by its name.
    expect(f.published[forwardedRouteMethod]).toBeUndefined();
  });
});

describe("the route plugin itself", () => {
  it("has no access of its own, with and without the method for everyone", async () => {
    const f = await pool(), bridge = { experimental_caller: { kind: "plugin", pluginId: ROUTE_BRIDGE_ID } };
    await expect(f.ask("anthropic-messages", bridge)).rejects.toMatchObject({ code: "forbidden" });
    expect(forwardedRouteContract[forwardedRouteMethod].input.safeParse({ api: "anthropic-messages" }).success).toBe(false);
    expect((await f.status()).hosts.map(host => host.hostId)).not.toContain(`plugin-${ROUTE_BRIDGE_ID}`);
  });
});

describe("unavailable", () => {
  it("while routing is off, without an account and while no account is on", async () => {
    const f = await pool();
    expect(await f.ask("openai-codex-responses")).toEqual({ kind: "unavailable" });
    await f.runCli(["routing", "claude", "--off"]);
    expect(await f.ask()).toEqual({ kind: "unavailable" });
    await f.runCli(["routing", "claude"]);
    expect((await f.ask()).kind).toBe("routed");
    await f.callRpc("account.disable", { id: f.accounts[0]!.id });
    expect(await f.ask()).toEqual({ kind: "unavailable" });
  });

  it("while the network of the provider is closed, and a key given before does not pass either", async () => {
    const f = await pool({ config: { vpnOnlyProviders: ["claude"] } });
    const route = await f.routed();
    f.world.vpn = "disconnected";
    await vi.waitFor(async () => expect(await f.ask()).toEqual({ kind: "unavailable" }), { timeout: 5_000 });
    const refused = await f.claude(route);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("x-bb-pool-error")).toMatch(/^VPN_/);
    expect(f.seen).toHaveLength(0);
  });

  it("for an account limited to projects, which the hub does not give either", async () => {
    const f = await pool();
    const route = await f.routed();
    await f.callRpc("account.setProjects", { accountId: f.accounts[0]!.id, projects: { onlySelected: true, rules: [{ projectId: "project-one", role: "inherit" }] } });
    expect(await f.ask()).toEqual({ kind: "unavailable" });
    expect(reason(await f.claude(route))).toEqual([403, "POOL_PROJECT_RESTRICTED"]);
    // A project that the caller names itself changes nothing.
    expect(reason(await f.claude(route, "one", { "x-bb-project-id": "project-one" }))).toEqual([403, "POOL_PROJECT_RESTRICTED"]);
    expect(f.seen).toHaveLength(0);
  });
});

/** Every way to a provider that a plugin has, as harness and the CLIs write them. */
const WAYS: Record<Provider, [method: string, path: string][]> = {
  claude: [["POST", "/v1/messages"], ["POST", "/v1/messages/count_tokens"], ["GET", "/claude/v1/models"]],
  codex: [["POST", "/v1/responses"], ["POST", "/v1/responses/compact"], ["POST", "/v1/images/generations"], ["POST", "/v1/images/edits"], ["POST", "/v1/alpha/search"],
    ["GET", "/v1/models?client_version=1.0.0"]],
};
const everyWay = async (f: Awaited<ReturnType<typeof pool>>, provider: Provider, token: string) => Promise.all(WAYS[provider].map(async ([method, path]) => {
  const answer = await f.fetchHttp(method, path, { headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(method === "POST" && { body: '{"model":"model-one"}' }) });
  // One that is not read to its end keeps its place on the account.
  await answer.text();
  return reason(answer);
}));

describe("a key that was given before", () => {
  type Fixture = Awaited<ReturnType<typeof pool>>;
  const OWNER = "11111111-2222-4333-8444-555555555555";
  // A new reason does not compile here until it is known how a request that comes with the key is refused.
  const CLOSED: Record<Exclude<ProviderReadiness["reason"], "ready">, [close: (f: Fixture, key: Awaited<ReturnType<Fixture["routed"]>>) => Promise<unknown>, refusal: unknown[] | "waits"]> = {
    "routing-disabled": [f => f.runCli(["routing", "claude", "--off"]), [503, "POOL_ROUTING_DISABLED"]],
    paused: [f => f.runCli(["maintenance", "acquire", "--owner", OWNER, "--json"]), [503, "POOL_MAINTENANCE"]],
    "no-enabled-account": [f => f.callRpc("account.disable", { id: f.accounts[0]!.id }), [503, "POOL_NO_ACCOUNTS"]],
    "no-selectable-account": [f => f.callRpc("account.setProjects", { accountId: f.accounts[0]!.id, projects: only("project-one") }), [403, "POOL_PROJECT_RESTRICTED"]],
    cooldown: [async (f, key) => { f.world.busy = true; await (await f.claude(key)).text(); f.world.busy = false; f.seen.length = 0; }, "waits"],
    "network-unavailable": [async f => { f.world.vpn = "disconnected"; await vi.waitFor(async () => expect((await f.ask()).kind).toBe("unavailable"), { timeout: 5_000 }); }, [503, expect.stringMatching(/^VPN_/)]],
    "credential-unavailable": [async f => { for (const name of await fs.readdir(f.secrets)) if (name.includes(f.accounts[0]!.id)) await fs.rename(path.join(f.secrets, name), path.join(f.dir, name)); }, [403, "POOL_ACCOUNT_UNAVAILABLE"]],
  };
  it.each(Object.entries(CLOSED))("does not pass where a route would be unavailable: %s", async (why, [close, refusal]) => {
    const f = await pool({ config: { vpnOnlyProviders: why === "network-unavailable" ? ["claude"] : [] }, answer: (seen, response) => {
      if (!f.world.busy) return stream(seen, response);
      response.writeHead(429, { "content-type": "application/json", "retry-after": "3600" });
      response.end(JSON.stringify({ error: { type: "rate_limit_error", message: "limit" } }));
    } });
    const key = await f.routed();
    await close(f, key);
    expect(JSON.parse((await f.runCli(["readiness", "--json"])).stdout)).toContainEqual(expect.objectContaining({ provider: "claude", reason: why }));
    expect(await f.ask()).toEqual({ kind: "unavailable" });
    const answer = f.claude(key).then(reason);
    if (refusal === "waits") {
      // As a request of a chat does.
      await vi.waitFor(async () => expect((await f.status()).accounts[0]!.queuedRequests).toBe(1));
      await f.stop();
    }
    expect(await answer).toEqual(refusal === "waits" ? [503, "POOL_SHUTTING_DOWN"] : refusal);
    expect(f.seen).toHaveLength(0);
  });

  it.each(["claude", "codex"] as const)("opens no way to %s once its routing is off, and the other provider stays", async provider => {
    const f = await pool();
    accountSchema.parse(await f.callRpc("account.add", { provider: "codex", label: "Codex", priority: 1, source: { kind: "import" } }));
    const { token } = await f.routed();
    const other = provider === "claude" ? "codex" : "claude";
    await f.runCli(["routing", provider, "--off"]);
    expect(await everyWay(f, provider, token)).toEqual(WAYS[provider].map(() => [503, "POOL_ROUTING_DISABLED"]));
    expect(f.seen).toHaveLength(0);
    for (const [status, code] of (await everyWay(f, other, token)).slice(0, 2)) expect([status, code]).toEqual([200, null]);
    await f.runCli(["routing", provider]);
    expect((await everyWay(f, provider, token))[0]).toEqual([200, null]);
  });

  it("opens no way to Codex once an external pool has taken its place", async () => {
    const f = await pool({ provider: "codex" });
    const { token } = await f.routed();
    expect((await everyWay(f, "codex", token))[0]).toEqual([200, null]);
    await f.stop();
    const next = await pool({ provider: "codex", accounts: 0, dataDir: f.dir, options: { remoteCodex: { url: "https://pool.example/v1", projectId: "project-one", hostId: "host-one" } } });
    expect(await next.ask()).toEqual({ kind: "unavailable" });
    expect(await everyWay(next, "codex", token)).toEqual(WAYS.codex.map(() => [503, "POOL_ROUTING_DISABLED"]));
    expect(next.seen).toHaveLength(0);
  });

  it.each([
    ["the routing went off", (f: Fixture) => f.runCli(["routing", "claude", "--off"]), [503, "POOL_ROUTING_DISABLED"]],
    ["the plugin went off", async (f: Fixture) => { f.world.installed = f.world.installed.filter(plugin => plugin.id !== "bb--harness"); }, [401, "POOL_AUTH_REQUIRED"]],
    ["the project changed", (f: Fixture) => f.runCli(["client", "project", "bb--harness", "--project", "project-one"]), [503, "POOL_PLUGIN_PROJECT_CHANGED"]],
    ["BB stopped answering", async (f: Fixture) => { f.world.pluginsAnswer = false; }, [503, "POOL_PLUGIN_CHECK"]],
  ] as const)("does not leave for the provider if it waited while %s", async (_name, change, refusal) => {
    const open: ServerResponse[] = [];
    const f = await pool({ config: { maxConcurrentRequestsPerAccount: 1 }, answer: (_seen, response) => { open.push(response); response.writeHead(200, { "content-type": "text/event-stream" }); response.write(SSE[0]!); } });
    const key = await f.routed(), first = await f.claude(key, "one"), waiting = f.claude(key, "two");
    await vi.waitFor(async () => expect((await f.status()).accounts[0]!.queuedRequests).toBe(1));
    await change(f);
    open[0]!.end();
    await first.text();
    expect(reason(await waiting)).toEqual(refusal);
    expect(f.seen).toHaveLength(1);
    // The refused one holds no place.
    expect((await f.status()).accounts[0]).toMatchObject({ inFlight: 0, queuedRequests: 0 });
  });
});

describe("requests of a plugin", () => {
  it("streams Claude whole, with the access of the account and the headers of the caller", async () => {
    const f = await pool();
    const response = await f.claude(await f.routed(), "one", { "x-future-header": "kept", "x-bb-private": "stopped" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SSE.join(""));
    const [sent] = f.seen;
    expect(sent!.url).toBe("/v1/messages");
    expect(sent!.headers).toMatchObject({ "x-api-key": "synthetic-key-1", "x-future-header": "kept", "anthropic-beta": "claude-code-20250219,oauth-2025-04-20" });
    expect(sent!.headers).not.toHaveProperty("x-bb-private");
    expect(sent!.headers).not.toHaveProperty("authorization");
    expect(JSON.parse(sent!.body.toString()).metadata.user_id).toBe('{"session_id":"one"}');
  });

  it("streams Codex whole at <baseUrl>/responses, with the packed body as it came", async () => {
    const f = await pool({ provider: "codex" });
    const route = await f.routed();
    expect(route.baseUrl).toMatch(/\/http\/v1$/);
    const body = f.codexBody("one");
    const response = await f.codex(route, "one", { body, headers: { "chatgpt-account-id": "somebody-else", "x-future-header": "kept" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(SSE.join(""));
    const [sent] = f.seen;
    expect(sent!.url).toBe("/responses");
    expect(sent!.body.equals(body)).toBe(true);
    expect(sent!.headers).toMatchObject({ authorization: "Bearer codex-access-1", "chatgpt-account-id": "chatgpt-1", "content-encoding": "zstd",
      "session-id": "one", "x-client-request-id": "one", originator: "pi", "openai-beta": "responses=experimental", "x-future-header": "kept" });
  });

  it("keeps the model rules for a packed body and refuses one that it cannot read", async () => {
    const f = await pool({ provider: "codex" });
    const route = await f.routed();
    await f.callRpc("account.setModelRules", { accountId: f.accounts[0]!.id, expectedModelRules: [], modelRules: [{ pattern: "gpt-banned", mode: "deny" }] });
    const banned = await f.codex(route, "one", { model: "gpt-banned" });
    expect(banned.status).toBeGreaterThanOrEqual(400);
    await banned.text();
    expect(f.seen).toHaveLength(0);
    expect((await f.codex(route)).status).toBe(200);
    expect(reason(await f.codex(route, "one", { body: Buffer.from("not packed") }))).toEqual([415, "POOL_BODY_CODING"]);
    expect(reason(await f.codex(route, "one", { headers: { "content-encoding": "unknown" } }))).toEqual([415, "POOL_BODY_CODING"]);
    expect(f.seen).toHaveLength(1);
  });

  it.each(["claude", "codex"] as const)("keeps a %s conversation on one account and moves it when the limit of the account is spent", async provider => {
    const spent = new Set<string>(), busy = new Set<string>(), resetAt = String(Math.floor(Date.now() / 1_000) + 3_600);
    const limit = provider === "claude"
      ? { "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-utilization": "1", "anthropic-ratelimit-unified-5h-reset": resetAt }
      : { "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": resetAt };
    const accountOf = ({ headers }: Seen) => String(provider === "claude" ? headers["x-api-key"] : headers["chatgpt-account-id"]);
    const f = await pool({ provider, accounts: 2, config: { routingStrategy: "balanced" }, answer: (seen, response) => {
      if (!spent.has(accountOf(seen)) && !busy.has(accountOf(seen))) return stream(seen, response);
      response.writeHead(429, { "content-type": "application/json", "retry-after": "3600", ...(spent.has(accountOf(seen)) ? limit : {}) });
      response.end(JSON.stringify({ error: { type: "usage_limit_reached", message: "limit" } }));
    } });
    const route = await f.routed();
    const say = async (session: string) => {
      const response = await (provider === "claude" ? f.claude(route, session) : f.codex(route, session));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(SSE.join(""));
      return accountOf(f.seen.at(-1)!);
    };
    const home = await say("one");
    // Now new conversations go to the other account, and the one that began stays where it is.
    await f.callRpc("account.setPriority", { accountId: f.accounts[0]!.id, priority: 50 });
    expect(await say("two")).not.toBe(home);
    expect(await say("one")).toBe(home);
    spent.add(home);
    const next = await say("one");
    expect(next).not.toBe(home);
    expect(await say("one")).toBe(next);
    // As in chats, a conversation that began does not leave its account over a 429 that spends no limit.
    busy.add(next);
    expect((await (provider === "claude" ? f.claude(route, "one") : f.codex(route, "one"))).status).toBe(429);
  });

  // bb harness repeats a 403 and an `api_error`, and tells the person to sign in again after a 403.
  it.each([
    ["claude", 94, "POOL_QUOTA_THRESHOLD", "Anthropic: достигнут порог квоты в настройках пула / Pool quota threshold reached. Использовано / used 94%, порог / threshold 90%."],
    ["claude", 100, "POOL_QUOTA_EXHAUSTED", "Anthropic: лимит провайдера исчерпан / Provider quota exhausted."],
    ["codex", 94, "POOL_QUOTA_THRESHOLD", "ChatGPT: достигнут порог квоты в настройках пула / Pool quota threshold reached. Использовано / used 94%, порог / threshold 90%."],
    ["codex", 100, "POOL_QUOTA_EXHAUSTED", "ChatGPT: лимит провайдера исчерпан / Provider quota exhausted."],
  ] as const)("ends a request of a plugin at a spent quota of %s (%i%%) with a final 400, and answers a chat of BB as before", async (provider, used, code, text) => {
    const reset = Math.floor(Date.now() / 1_000) + 86_400;
    const week = provider === "claude"
      ? { "anthropic-ratelimit-unified-7d-status": "allowed", "anthropic-ratelimit-unified-7d-utilization": String(used / 100), "anthropic-ratelimit-unified-7d-reset": String(reset) }
      : { "x-codex-secondary-used-percent": String(used), "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": String(reset) };
    const f = await pool({ provider, config: { weeklySwitchThreshold: 0.9 }, answer: (_seen, response) => {
      response.writeHead(200, { "content-type": "text/event-stream", ...week });
      response.end(SSE.join(""));
    } });
    const route = await f.routed();
    const env = await f.host.harness.behavior.resolveProviderEnv(provider === "claude" ? "claude-code" : "codex", { threadId: "thread-one", projectId: "project-one", hostId: "host-one" });
    const chat = { ...route, token: env.find(entry => entry.name === (provider === "claude" ? "ANTHROPIC_AUTH_TOKEN" : "CODEX_POOL_AUTH_TOKEN"))!.value as string };
    const send = (key: typeof route) => provider === "claude" ? f.claude(key) : f.codex(key);
    const first = await send(route);
    expect(first.status).toBe(200);
    await first.text();
    const body = (type: string) => {
      const error = { type, code, message: `[${code}] ${text} Откроется / Opens: ${new Date(reset * 1_000).toISOString()}.` };
      return JSON.stringify(provider === "claude" ? { type: "error", error } : { error });
    };
    const toPlugin = await send(route), toChat = await send(chat);
    expect(reason(toPlugin)).toEqual([400, code]);
    expect(await toPlugin.text()).toBe(body("invalid_request_error"));
    expect(toPlugin.headers.has("retry-after")).toBe(false);
    expect(reason(toChat)).toEqual([403, code]);
    expect(await toChat.text()).toBe(body("api_error"));
    expect(f.seen).toHaveLength(1);
  });

  it("does not tell a plugin whose account it works on", async () => {
    const f = await pool({ provider: "codex", answer: (_seen, response) => {
      response.writeHead(200, { "content-type": "text/event-stream", "chatgpt-account-id": "private", "openai-organization": "private", "x-codex-primary-used-percent": "10" });
      response.end(SSE.join(""));
    } });
    const response = await f.codex(await f.routed());
    expect(await response.text()).toBe(SSE.join(""));
    expect(JSON.stringify([...response.headers])).not.toContain("private");
    expect(response.headers.get("x-codex-primary-used-percent")).toBe("10");
  });

  it("gives the memory for a large packed body back once it has been read", async () => {
    const f = await pool({ provider: "codex" });
    const route = await f.routed();
    const body = zlib.zstdCompressSync(JSON.stringify({ model: "gpt-fixture", stream: true, input: "x".repeat(17 * 1024 * 1024), prompt_cache_key: "one" }));
    // Each would take the half that one client may have.
    for (let n = 0; n < 3; n++) expect(await (await f.codex(route, "one", { body })).text()).toBe(SSE.join(""));
    expect(f.seen.every(seen => seen.body.equals(body))).toBe(true);
  });

  it("opens no other provider and no page about quotas", async () => {
    const f = await pool();
    const { token } = await f.routed(), headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    expect(reason(await f.fetchHttp("POST", "/kimi/v1/messages", { headers, body: "{}" }))).toEqual([403, "POOL_ACCESS_DENIED"]);
    for (const page of ["/budget/codex", "/budget/zai", "/budget/claude", "/budget/agy", "/codex/reset-signal", "/v1/subscription"])
      expect((await f.fetchHttp("GET", page, { headers })).status, page).toBe(401);
    // No WebSocket, and nothing in front of or behind the known paths.
    for (const path of ["/v1/responses", "/http/v1/messages", "/v1/v1/messages", "/claude/v1/messages", "/v1/messages/"])
      await expect(f.fetchHttp(path === "/v1/responses" ? "GET" : "POST", path, { headers: { ...headers, connection: "upgrade", upgrade: "websocket" } }).then(answer => answer.status), path).rejects.toThrow();
    expect(f.seen).toHaveLength(0);
  });
});

describe("the life of the key", () => {
  it("outlives the cleanup of machines and a restart of the pool", async () => {
    const f = await pool();
    const route = await f.routed();
    f.world.machines = [];
    expect((await f.status()).hosts.map(host => host.hostId)).toEqual(["plugin-bb--harness"]);
    expect((await f.claude(route)).status).toBe(200);
    await f.stop();
    const next = await pool({ dataDir: f.dir, accounts: 0 });
    expect(await new HubTokenStore(next.secrets).authenticate(route.token)).toBe("plugin-bb--harness");
  });

  it.each([["is switched off", [{ id: "fixture-pool", enabled: true }, { id: "bb--harness", enabled: false }]],
    ["is removed", [{ id: "fixture-pool", enabled: true }]]])("ends with the next request after the plugin %s", async (_name, installed) => {
    const f = await pool();
    const route = await f.routed();
    expect((await f.claude(route)).status).toBe(200);
    const { installed: before } = f.world;
    f.world.installed = installed;
    expect((await f.claude(route)).status).toBe(401);
    expect(await new HubTokenStore(f.secrets).authenticate(route.token)).toBeNull();
    // Once the plugin is back it gets another key, and the former one stays dead.
    f.world.installed = before;
    expect((await f.claude(route)).status).toBe(401);
    const next = await f.routed();
    expect(next.token).not.toBe(route.token);
    expect((await f.claude(next)).status).toBe(200);
    expect(f.seen).toHaveLength(2);
  });

  it("leaves the list of clients without a request too, and stays while BB does not answer", async () => {
    const f = await pool();
    const route = await f.routed();
    const listed = async () => (await f.status()).hosts.some(host => host.hostId === "plugin-bb--harness");
    f.world.pluginsAnswer = false;
    expect(reason(await f.claude(route))).toEqual([503, "POOL_PLUGIN_CHECK"]);
    expect(await listed()).toBe(true);
    f.world.pluginsAnswer = true;
    const { installed } = f.world;
    f.world.installed = [];
    expect(reason(await f.claude(route))).toEqual([503, "POOL_PLUGIN_CHECK"]);
    f.world.installed = installed.filter(plugin => plugin.id !== "bb--harness");
    expect(await listed()).toBe(false);
  });
});

describe("the project that the owner gives a plugin", () => {
  const command = async (f: Awaited<ReturnType<typeof pool>>, ...args: string[]) => {
    const { exitCode, stdout, stderr } = await f.runCli(["client", "project", ...args]);
    return exitCode === 0 ? JSON.parse(stdout) : { refused: stderr };
  };
  const bound = (f: Awaited<ReturnType<typeof pool>>) => command(f, "bb--harness");
  const limit = (f: Awaited<ReturnType<typeof pool>>, account: number, projects: object) =>
    f.callRpc("account.setProjects", { accountId: f.accounts[account]!.id, projects });

  it("opens the accounts of that project, with their roles, and can be set before the first request", async () => {
    const f = await pool({ accounts: 3 });
    await limit(f, 0, only("project-two"));
    await limit(f, 1, { onlySelected: true, rules: [{ projectId: "project-one", role: "reserve" }] });
    await limit(f, 2, { onlySelected: true, rules: [{ projectId: "project-one", role: "primary" }] });
    expect(await f.ask()).toEqual({ kind: "unavailable" });
    expect(await bound(f)).toMatchObject({ state: "none", projectId: null });
    expect((await f.status()).hosts).toEqual([]);
    expect(await command(f, "bb--harness", "--project", "project-one")).toMatchObject({ pluginId: "bb--harness", state: "set", projectId: "project-one", projectName: "First",
      summary: { ru: expect.stringContaining("«First»"), en: expect.stringContaining('"First"') } });
    const route = await f.routed();
    expect((await f.claude(route)).status).toBe(200);
    // The primary account of the project comes first although its own priority is the last.
    expect(f.seen.at(-1)!.headers["x-api-key"]).toBe("synthetic-key-3");
    // Neither a header nor the question of the plugin names another project.
    expect((await f.claude(route, "two", { "x-bb-project-id": "project-two" })).status).toBe(200);
    expect(f.seen.at(-1)!.headers["x-api-key"]).toBe("synthetic-key-3");
    expect(pluginRouteContract[pluginRouteMethod].input.safeParse({ api: "anthropic-messages", projectId: "project-two" }).success).toBe(false);
    // Another plugin stays without a project.
    expect(await f.ask(undefined, { experimental_caller: { kind: "plugin", pluginId: "other" } })).toEqual({ kind: "unavailable" });
  });

  it.each(["claude", "codex"] as const)("changes with the next request, also for a %s conversation that began", async provider => {
    const f = await pool({ provider, accounts: 2 });
    await limit(f, 0, only("project-one"));
    await limit(f, 1, only("project-two"));
    await command(f, "bb--harness", "--project", "project-one");
    const route = await f.routed();
    const say = () => provider === "claude" ? f.claude(route) : f.codex(route);
    const used = () => String(f.seen.at(-1)!.headers[provider === "claude" ? "x-api-key" : "chatgpt-account-id"]).at(-1);
    expect((await say()).status).toBe(200);
    expect(used()).toBe("1");
    await command(f, "bb--harness", "--project", "project-two");
    expect((await say()).status).toBe(200);
    expect(used()).toBe("2");
    expect(await command(f, "bb--harness", "--off")).toMatchObject({ state: "none" });
    expect(reason(await say())).toEqual([403, "POOL_PROJECT_RESTRICTED"]);
    expect(f.seen).toHaveLength(2);
  });

  it("refuses what BB does not have, and writes every change to the journal", async () => {
    const f = await pool();
    expect((await command(f, "bb--harness", "--project", "project-none")).refused).toMatch(/Проекта «project-none» нет.*does not exist/s);
    expect((await command(f, "typo", "--project", "project-one")).refused).toMatch(/Плагина «typo» нет.*does not exist/s);
    expect((await command(f, "typo", "--off")).refused).toMatch(/typo/);
    expect((await command(f, "bb--harness", "--project", "project-one", "--off")).refused).toContain("bb pool client project");
    f.world.pluginsAnswer = false;
    expect((await command(f, "bb--harness", "--project", "project-one")).refused).toMatch(/BB не ответил/);
    f.world.pluginsAnswer = true;
    expect(await bound(f)).toMatchObject({ state: "none" });
    await command(f, "bb--harness", "--project", "project-one");
    await command(f, "bb--harness", "--project", "project-two");
    await command(f, "bb--harness", "--off");
    const { entries } = adminJournalPageSchema.parse(JSON.parse((await f.runCli(["journal", "--json"])).stdout));
    const rows = entries.filter(entry => entry.action === "client.project").map(({ targetId, outcome, reasonCode, before, after }) => ({ targetId, outcome, reasonCode, before, after }));
    const change = (before: string | null, after: string | null) => ({ targetId: "plugin-bb--harness", outcome: "ok", reasonCode: null, before: { projectId: before }, after: { projectId: after } });
    expect(rows.slice(0, 3)).toEqual([change("project-two", null), change("project-one", "project-two"), change(null, "project-one")]);
    expect(rows.filter(row => row.outcome === "refused" && row.reasonCode === "not-found")).toHaveLength(3);
  });

  it("is saved, outlives the switch of the plugin, and ends when the plugin is removed", async () => {
    const f = await pool();
    await limit(f, 0, only("project-one"));
    await command(f, "bb--harness", "--project", "project-one");
    expect(await f.host.bb.storage.kv.get("plugin-projects:v1")).toEqual({ "plugin-bb--harness": "project-one" });
    const route = await f.routed(), all = f.world.installed;
    f.world.installed = all.map(plugin => ({ ...plugin, enabled: plugin.id !== "bb--harness" }));
    expect((await f.claude(route)).status).toBe(401);
    expect((await f.status()).hosts).toEqual([]);
    expect(await bound(f)).toMatchObject({ state: "set", projectId: "project-one" });
    f.world.installed = all;
    expect((await f.claude(await f.routed())).status).toBe(200);
    // Seen by the request of the plugin itself, and without one by the page and the status command.
    const next = await f.routed();
    f.world.installed = all.filter(plugin => plugin.id !== "bb--harness");
    expect((await f.claude(next)).status).toBe(401);
    f.world.installed = all;
    expect(await bound(f)).toMatchObject({ state: "none" });
    await command(f, "bb--harness", "--project", "project-one");
    f.world.installed = all.filter(plugin => plugin.id !== "bb--harness");
    await f.status();
    f.world.installed = all;
    expect(await bound(f)).toMatchObject({ state: "none" });
    expect(await f.ask()).toEqual({ kind: "unavailable" });
  });

  it("counts as none after the project is deleted, and holds the request while BB does not answer", async () => {
    const f = await pool();
    await limit(f, 0, only("project-one"));
    await command(f, "bb--harness", "--project", "project-one");
    const route = await f.routed();
    const shown = async () => (await f.status()).hosts.find(host => host.hostId === "plugin-bb--harness")?.project;
    expect(await shown()).toEqual({ id: "project-one", name: "First" });
    expect((await f.runCli(["status"])).stdout).toMatch(/plugin-bb--harness\t.*\tproject First/);
    f.world.pluginsAnswer = false;
    expect(reason(await f.claude(route))).toEqual([503, "POOL_PLUGIN_CHECK"]);
    f.world.pluginsAnswer = true;
    f.world.projects = f.world.projects.filter(project => project.id !== "project-one");
    expect(reason(await f.claude(route))).toEqual([403, "POOL_PROJECT_RESTRICTED"]);
    expect(await f.ask()).toEqual({ kind: "unavailable" });
    expect(await bound(f)).toMatchObject({ state: "project-deleted", projectId: "project-one", projectName: null });
    expect(await shown()).toEqual({ id: "project-one", name: null });
    // An account that is open to everybody serves the plugin as before.
    await limit(f, 0, { onlySelected: false, rules: [] });
    expect((await f.claude(route)).status).toBe(200);
  });

  it("tells the log once why there is no account and which command helps", async () => {
    const f = await pool();
    const warn = vi.spyOn(f.host.bb.log, "warn");
    const lines = () => warn.mock.calls.map(([line]) => String(line)).filter(line => line.includes("bb--harness"));
    await f.callRpc("account.disable", { id: f.accounts[0]!.id });
    await f.ask();
    expect(lines()).toEqual([]);
    await f.callRpc("account.enable", { id: f.accounts[0]!.id });
    await limit(f, 0, only("project-one"));
    await f.ask();
    await f.ask();
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("bb pool client project bb--harness --project <project-id>");
    expect(lines()[0]).toMatch(/Claude.*не задан.*no project/s);
    expect(lines()[0]).not.toContain("\n");
    await command(f, "bb--harness", "--project", "project-two");
    await f.ask();
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toContain("project-two");
    await command(f, "bb--harness", "--project", "project-one");
    expect((await f.ask()).kind).toBe("routed");
    await command(f, "bb--harness", "--off");
    await f.ask();
    expect(lines()).toHaveLength(3);
  });
});
