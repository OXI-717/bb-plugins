import { vpnProof } from "./vpn-test-fixture.js";
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { AccountRoute } from "./account-egress.js";
import type { ClientAccountScope } from "./client-scope.js";
import { accountPoolConfigSchema, type PoolProvider } from "./contracts.js";
import { createHub } from "./hub.js";
import { createAccountPoolPlugin } from "./server.js";
import { GuardRequiredError, VpnRequiredError } from "./network-errors.js";
import { AccountStore, HubTokenStore, PoolAffinityStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";
import { CODEX_CATALOG_CLIENT_VERSION, SUBSCRIPTION_SCHEMA, subscriptionManifestSchema } from "./subscription-wire.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
async function directory() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "subscription-manifest-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
const model = (slug: string) => ({
  slug, display_name: slug, context_window: 64_000, max_context_window: 128_000, visibility: "list",
  supported_in_api: true, priority: 1, supported_reasoning_levels: [], model_messages: { instructions_template: "fixture" },
  shell_type: "unified_exec", truncation_policy: { mode: "tokens", limit: 10_000 }, support_verbosity: true,
  experimental_supported_tools: [],
});
const catalog = (...slugs: string[]) => Response.json({ models: slugs.map(model) });
const exit = { id: "fixture-exit", version: 1 };
const profiles = {
  "client-account-scope": { ...exit, label: "Fixture exit", node: "fixture-node", hostIds: ["fixture-host"], transport: "ssh-connect",
    endpoint: "http://127.0.0.1:19081", dns: "remote", ipv4: true, ipv6: false, failure: "closed",
    expectedExit: ["192.0.2.1"], assurance: "proxy-enforced" },
  "client-proxy-scope": { ...exit, label: "Fixture proxy", hostIds: ["fixture-host"], transport: "http-connect",
    endpoint: "http://proxy.example:18444/", secretRef: "11111111-1111-4111-8111-111111111111", failure: "closed" },
};
type ScopeKind = keyof typeof profiles;

// A hub with one permitted and one personal Codex account, plus a Claude account.
async function fixture(kind: ScopeKind = "client-account-scope") {
  const dir = await directory();
  const host = createFakePluginHost({ pluginId: "fixture-pool", dataDir: dir });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, "accounts"));
  await accounts.initialize();
  const add = (provider: PoolProvider, name: string) => accounts.add({
    provider, kind: provider === "codex" ? "oauth" : "api-key", label: `${name} label`, email: `${name}@example.com`,
    accountUuid: null, subscriptionType: null, rateLimitTier: null, enabled: true, priority: 1,
    ...(provider === "codex" ? { codexAccountId: `${name}-chatgpt` } : {}),
  }, provider === "codex"
    ? { kind: "oauth", accessToken: name, refreshToken: "fixture-refresh", expiresAt: 1_900_086_400_000 }
    : { kind: "api-key", apiKey: name });
  const permitted = await add("codex", "permitted");
  const personal = await add("codex", "personal");
  const claude = await add("claude", "claude-owner");
  const db = host.bb.storage.database();
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const tokens = new HubTokenStore(path.join(dir, "tokens"));
  const upstream = vi.fn<typeof fetch>(async () => catalog("gpt-one", "gpt-two"));
  const guard = vi.fn(async () => {});
  const route: AccountRoute = { assigned: true, assertCurrent: () => {}, profile: profiles[kind] as AccountRoute["profile"],
    fetch: (_ipv4, admit) => (...args) => admit ? admit(() => upstream(...args)) : upstream(...args) };
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [], vpnPolicyVersion: 2, vpnGuardEnabled: true });
  let now = 1_900_000_000_000;
  const hub = createHub({ route: "/pool", accounts, quotas: new QuotaStore(db), affinity: new PoolAffinityStore(db), hubTokens: tokens,
    getSettings: () => settings, accountRoute: async () => route, quotaRouteMatches: () => true,
    isMachineToken: () => false, guardCheck: async () => { await guard(); return "direct"; },
    fetch: upstream, fetchIpv4: upstream, now: () => now });
  vi.spyOn(hub, "refreshUsage").mockResolvedValue();
  const controller = new AbortController();
  const done = hub.start(controller.signal);
  cleanups.push(async () => { controller.abort(); await done; });
  await new Promise(resolve => setImmediate(resolve));
  const scope = (ids: string[]): ClientAccountScope => ({ schema: `bb-account-pool/${kind}/1`, accountIds: ids, egress: exit });
  let clients = 0;
  const issue = (ids?: string[], purpose?: "autopilot", project = "project") =>
    tokens.forIssuedClient(`external_client${++clients}`, project, purpose, ids && scope(ids));
  const routing = vi.fn(async (_provider: PoolProvider) => true);
  const read = async (token: string | null, query = "") => {
    const response = await hub.subscription(new Request("https://pool.example/v1/subscription" + query,
      { headers: token === null ? {} : { authorization: "Bearer " + token } }), routing);
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: JSON.parse(text) };
  };
  return { accounts, permitted, personal, claude, tokens, upstream, guard, hub, routing, issue, read, advance: (ms: number) => { now += ms; } };
}
const manifest = (...providers: { available: boolean; models: string[] }[]) =>
  ({ schema: SUBSCRIPTION_SCHEMA, providers: providers.map(value => ({ id: "codex", ...value })) });

it.each(["client-account-scope", "client-proxy-scope"] as const)("describes only what a %s token may use and nothing about the pool", async kind => {
  const f = await fixture(kind);
  const token = await f.issue([f.permitted.id]);
  const reply = await f.read(token);
  expect(reply.status).toBe(200);
  expect(reply.body).toEqual(manifest({ available: true, models: ["gpt-one", "gpt-two"] }));
  expect(subscriptionManifestSchema.parse(reply.body)).toEqual(reply.body);
  expect([...reply.headers.keys()].sort()).toEqual(["cache-control", "content-type"]);
  expect(reply.headers.get("cache-control")).toBe("no-store");
  // The catalog itself came through the permitted account, never the personal one.
  expect(f.upstream.mock.calls.map(call => new Headers(call[1]?.headers).get("authorization"))).toEqual(["Bearer permitted"]);
  for (const secret of [f.permitted, f.personal, f.claude].flatMap(a => [a.id, a.email!, a.label, a.codexAccountId ?? a.id])
    .concat(token, exit.id, "fixture-host", "fixture-node", "192.0.2.1", "external_client", "example.com"))
    expect(reply.text).not.toContain(secret);
});

it("omits Codex when the scope, project, purpose or account state leaves this token no account", async () => {
  const f = await fixture();
  const empty = async (token: string) => {
    const reply = await f.read(token);
    expect([reply.status, reply.body]).toEqual([200, manifest()]);
  };
  await empty(await f.issue([]));
  await empty(await f.issue([f.claude.id]));
  await empty(await f.issue([f.permitted.id], "autopilot"));
  await f.accounts.setProjects(f.permitted.id, { onlySelected: true, rules: [{ projectId: "other", role: "inherit" }] });
  const token = await f.issue([f.permitted.id]);
  await empty(token);
  await f.accounts.setProjects(f.permitted.id, undefined);
  expect((await f.read(token)).body.providers).toHaveLength(1);
  await f.accounts.setEnabled(f.permitted.id, false);
  await empty(token);
  // The store reports an unfinished sign-in as disabled. Its mark is enough by itself, as for model requests.
  await f.accounts.setEnabled(f.permitted.id, true);
  const rows = await f.accounts.list();
  vi.spyOn(f.accounts, "list").mockResolvedValue(rows.map(row => ({ ...row, draft: true })));
  await empty(token);
  expect(f.upstream).toHaveBeenCalledTimes(1);
});

it("admits an autopilot client once its account allows that purpose", async () => {
  const f = await fixture();
  await f.accounts.setAutopilotAllowed(f.permitted.id, true, false);
  expect((await f.read(await f.issue([f.permitted.id], "autopilot"))).body)
    .toEqual(manifest({ available: true, models: ["gpt-one", "gpt-two"] }));
});

it("publishes nothing while Codex routing is switched off, without touching the provider", async () => {
  const f = await fixture();
  f.routing.mockResolvedValue(false);
  expect((await f.read(await f.issue([f.permitted.id]))).body).toEqual(manifest());
  expect(f.routing).toHaveBeenCalledWith("codex");
  expect(f.upstream).not.toHaveBeenCalled();
});

it("leaves out models that no permitted account may serve", async () => {
  const f = await fixture();
  const token = await f.issue([f.permitted.id]);
  // The personal account's pin is outside this scope: it must neither hide a model nor be hinted at.
  await f.accounts.setModelRules(f.personal.id, [{ pattern: "gpt-one", mode: "pin" }]);
  await f.accounts.setModelRules(f.permitted.id, [{ pattern: "gpt-two", mode: "deny" }]);
  expect((await f.read(token)).body).toEqual(manifest({ available: true, models: ["gpt-one"] }));
  await f.accounts.setModelRules(f.permitted.id, [{ pattern: "another", mode: "allow" }]);
  expect((await f.read(token)).body).toEqual(manifest({ available: false, models: [] }));
});

it("applies a permission change that lands while the catalog is being read", async () => {
  const f = await fixture();
  const token = await f.issue([f.permitted.id]);
  const during = (change: () => Promise<unknown>) => f.upstream.mockImplementationOnce(async () => {
    await change();
    return catalog("gpt-one", "gpt-two");
  });
  during(() => f.accounts.setModelRules(f.permitted.id, [{ pattern: "gpt-two", mode: "deny" }]));
  // The catalog route refuses a list whose rules changed underway. The next read follows the new rules.
  expect((await f.read(token, "?client_version=1.0.0")).body).toEqual(manifest({ available: false, models: [] }));
  expect((await f.read(token, "?client_version=1.0.0")).body).toEqual(manifest({ available: true, models: ["gpt-one"] }));
  during(() => f.accounts.setEnabled(f.permitted.id, false));
  expect((await f.read(token, "?client_version=2.0.0")).body).toEqual(manifest());
});

it.each([null, "", "unknown", "x".repeat(43)])("refuses a missing or unknown bearer (%j) with JSON 401", async token => {
  const f = await fixture();
  const reply = await f.read(token);
  expect([reply.status, reply.body]).toEqual([401, { error: "Invalid pool token." }]);
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(reply.headers.get("content-type")).toMatch(/^application\/json/);
  expect(f.upstream).not.toHaveBeenCalled();
});

it.each(["scoped", "unscoped"])("rechecks revocation after the last await for a %s token", async mode => {
  const f = await fixture();
  const token = await f.issue(mode === "scoped" ? [f.permitted.id] : undefined);
  const list = f.accounts.list.bind(f.accounts);
  let reads = 0;
  let revoked = -1;
  vi.spyOn(f.accounts, "list").mockImplementation(async () => {
    const rows = await list();
    if (++reads === revoked) await f.tokens.remove("external_client1");
    return rows;
  });
  expect((await f.read(token)).status).toBe(200);
  const total = reads;
  reads = 0;
  revoked = total; // The final account read, right before the reply is built.
  expect((await f.read(token)).status).toBe(401);
  expect((await f.read(token)).status).toBe(401);
});

it.each([
  ["an upstream failure", () => new Response("private upstream diagnostics", { status: 500 })],
  ["a rate limit", () => new Response("private upstream diagnostics", { status: 429 })],
  ["an incomplete catalog", () => Response.json({ models: [] })],
  ["a non-Codex catalog", () => Response.json({ data: [{ id: "gpt-one" }] })],
] as const)("reports Codex as unavailable instead of failing on %s", async (_name, response) => {
  const f = await fixture();
  f.upstream.mockImplementation(async () => response());
  const reply = await f.read(await f.issue([f.permitted.id]));
  expect([reply.status, reply.body]).toEqual([200, manifest({ available: false, models: [] })]);
  expect(reply.text).not.toContain("diagnostics");
});

const undecided = (reply: { status: number; text: string; headers: Headers }) => {
  expect([reply.status, JSON.parse(reply.text)]).toEqual([503, { error: "Pool subscription unavailable." }]);
  expect([...reply.headers.keys()].sort()).toEqual(["cache-control", "content-type", "retry-after"]);
  expect([reply.headers.get("cache-control"), reply.headers.get("retry-after")]).toEqual(["no-store", "1"]);
};
it.each(["valid", "revoked meanwhile"])("answers before the client's own deadline when the provider hangs (%s token)", async mode => {
  const f = await fixture();
  const token = await f.issue([f.permitted.id]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    f.upstream.mockImplementation((_url, init) => new Promise((_, reject) =>
      init!.signal!.addEventListener("abort", () => reject(Error("aborted")), { once: true })));
    const pending = f.read(token);
    await vi.waitFor(() => expect(f.upstream).toHaveBeenCalled());
    if (mode !== "valid") await f.tokens.remove("external_client1");
    await vi.advanceTimersByTimeAsync(4_500);
    const reply = await pending;
    if (mode === "valid") undecided(reply);
    else expect([reply.status, reply.body]).toEqual([401, { error: "Invalid pool token." }]);
  } finally { vi.useRealTimers(); }
});

it.each(["POOL_QUEUE_TIMEOUT", "POOL_QUEUE_FULL", "POOL_CATALOG_EXPIRED", "POOL_SHUTTING_DOWN", "POOL_MAINTENANCE", "VPN_GUARD_UNAVAILABLE"])(
  "does not call Codex unavailable while this pool itself cannot look (%s)", async code => {
    const f = await fixture();
    const token = await f.issue([f.permitted.id]);
    const handle = vi.spyOn(f.hub, "handle").mockImplementation(async () =>
      new Response("private diagnostics", { status: 503, headers: { "x-bb-pool-error": code, "retry-after": "30" } }));
    undecided(await f.read(token));
    handle.mockImplementation(async () => { await f.tokens.remove("external_client1"); return new Response(null, { status: 503, headers: { "x-bb-pool-error": code } }); });
    expect((await f.read(token)).status).toBe(401);
  });

it("does not call Codex unavailable when the Guard gives no answer, the reader leaves or the pool stops", async () => {
  const f = await fixture();
  const token = await f.issue([f.permitted.id]);
  f.guard.mockImplementation(async () => { throw new GuardRequiredError("codex", true, "timeout"); });
  undecided(await f.read(token));
  f.guard.mockImplementation(async () => {});
  const left = await f.hub.subscription(new Request("https://pool.example/v1/subscription",
    { headers: { authorization: "Bearer " + token }, signal: AbortSignal.abort() }), f.routing);
  expect(left.status).toBe(503);
  await f.hub.stop();
  undecided(await f.read(token));
  expect(f.upstream).not.toHaveBeenCalled();
});

it.each(["VPN_GUARD_BLOCKED", "VPN_REQUIRED"])("reports Codex as unavailable when the network policy refuses (%s)", async code => {
  const f = await fixture();
  const token = await f.issue([f.permitted.id]);
  f.guard.mockImplementation(async () => { throw code === "VPN_REQUIRED" ? new VpnRequiredError("codex") : new GuardRequiredError("codex"); });
  const refused = await f.read(token);
  expect([refused.status, refused.body]).toEqual([200, manifest({ available: false, models: [] })]);
});

it("always asks for the catalog with a client version, because the provider refuses a request without one", async () => {
  const f = await fixture();
  const token = await f.issue([f.permitted.id]);
  await f.read(token);
  await f.read(token, "?client_version=9.8.7&projectId=other");
  await f.read(token, "?client_version=bad%20value");
  // The third read repeats the default version and is answered from the catalog cache.
  expect(f.upstream.mock.calls.map(call => new URL(String(call[0])).search))
    .toEqual([`?client_version=${CODEX_CATALOG_CLIENT_VERSION}`, "?client_version=9.8.7"]);
});

it("bounds identifiers and answers 503 without details when the account store fails", async () => {
  const f = await fixture();
  const token = await f.issue([f.permitted.id]);
  f.upstream.mockImplementation(async () => catalog("ok", "bad id", "x".repeat(200), ...Array.from({ length: 300 }, (_, i) => `m-${i}`)));
  const { models } = (await f.read(token)).body.providers[0];
  expect(models.slice(0, 2)).toEqual(["ok", "m-0"]);
  expect(models).toHaveLength(200);
  vi.spyOn(f.accounts, "list").mockRejectedValue(Error("private storage path"));
  const failed = await f.read(token);
  expect([failed.status, failed.body]).toEqual([503, { error: "Pool subscription unavailable." }]);
});

it("serves the manifest next to the model routes and stops at revocation", async () => {
  const dataDir = await directory();
  const upstream = vi.fn<typeof fetch>(async () => catalog("gpt-one"));
  const host = createFakePluginHost({ pluginId: "account-pool-balanced", dataDir,
    sdk: { hosts: { list: async () => [] }, system: { providerStates: async () => ({ providers: [] }) } } });
  cleanups.push(() => host.harness.lifecycle.dispose());
  await createAccountPoolPlugin({ vpnPayload: async at => vpnProof(at, "connected"), fetch: upstream, fetchIpv4: upstream,
    importCodexCredentials: async () => ({ accessToken: "upstream", refreshToken: "refresh", expiresAt: Date.now() + 86_400_000,
      idToken: null, accountId: "chatgpt", email: "owner@example.com" }) })(host.bb);
  const api = host.harness.behavior;
  const service = api.runService("hub");
  cleanups.push(async () => { service.controller.abort(); await service.done; });
  await api.callRpc("account.add", { provider: "codex", source: { kind: "import" }, label: null, priority: 0 });
  const file = path.join(dataDir, "client.token");
  expect((await api.runCli(["client", "add", "team", "--output", file])).exitCode).toBe(0);
  const token = (await fs.readFile(file, "utf8")).trim();
  const get = (headers: Record<string, string> = { authorization: "Bearer " + token }) =>
    api.fetchHttp("GET", "/v1/subscription", { headers });
  expect(await (await get()).json()).toEqual(manifest({ available: true, models: ["gpt-one"] }));
  await api.callRpc("routing.set", { provider: "codex", enabled: false });
  expect(await (await get()).json()).toEqual(manifest());
  await api.callRpc("routing.set", { provider: "codex", enabled: true });
  expect((await get({})).status).toBe(401);
  await api.runCli(["client", "revoke", "team"]);
  expect((await get()).status).toBe(401);
});
