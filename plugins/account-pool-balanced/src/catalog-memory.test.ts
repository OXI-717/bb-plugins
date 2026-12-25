import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { AccountRoute } from "./account-egress.js";
import type { CatalogDiagnostic } from "./catalog-diagnostics.js";
import { CatalogMemory, MEMORY_LIMIT_MS, type RememberedCatalog } from "./catalog-memory.js";
import type { ClientAccountScope } from "./client-scope.js";
import { accountPoolConfigSchema } from "./contracts.js";
import { createHub } from "./hub.js";
import { PoolMaintenance } from "./maintenance.js";
import { GuardRequiredError, VpnRequiredError } from "./network-errors.js";
import { AccountStore, HubTokenStore, PoolAffinityStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";

const MINUTE = 60_000;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

const model = (slug: string, instructions = "fixture") => ({
  slug, display_name: slug, context_window: 64_000, max_context_window: 128_000, visibility: "list",
  supported_in_api: true, priority: 1, supported_reasoning_levels: [], model_messages: { instructions_template: instructions },
  shell_type: "unified_exec", truncation_policy: { mode: "tokens", limit: 10_000 }, support_verbosity: true,
  experimental_supported_tools: [],
});
/** Marked no-store, as the provider marks every catalog. */
const catalog = (slug: string, headers: Record<string, string> = {}, instructions?: string) =>
  Response.json({ models: [model(slug, instructions)] }, { headers: { "cache-control": "no-store", ...headers } });
const hang: typeof fetch = (_url, init) => new Promise((_, reject) =>
  init!.signal!.addEventListener("abort", () => reject(Error("aborted")), { once: true }));
const exit = { id: "fixture-exit", version: 1 };
const scope = (...accountIds: string[]): ClientAccountScope =>
  ({ schema: "bb-account-pool/client-proxy-scope/1", accountIds, egress: exit });

/** A hub with two Codex accounts behind one exit. The provider names the account it was asked with. */
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "catalog-memory-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const host = createFakePluginHost({ pluginId: "fixture-pool", dataDir: dir });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, "accounts"));
  await accounts.initialize();
  const add = (name: string) => accounts.add({
    provider: "codex", kind: "oauth", label: name, email: `${name}@example.com`, accountUuid: null,
    subscriptionType: null, rateLimitTier: null, enabled: true, priority: 1, codexAccountId: `${name}-chatgpt`,
  }, { kind: "oauth", accessToken: name, refreshToken: "fixture-refresh", expiresAt: 1_900_864_000_000 });
  const first = await add("first"), second = await add("second");
  const db = host.bb.storage.database();
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const quotas = new QuotaStore(db);
  const tokens = new HubTokenStore(path.join(dir, "tokens"));
  const upstream = vi.fn<typeof fetch>(async (_url, init) => catalog(new Headers(init!.headers).get("authorization")!.slice(7)));
  const guard = vi.fn(async () => {});
  const route = { version: 1, current: true };
  const lookup = vi.fn(async (): Promise<AccountRoute> => ({
    assigned: true,
    assertCurrent: () => { if (!route.current) throw Error("binding changed"); },
    profile: { ...exit, version: route.version, label: "Fixture proxy", hostIds: ["fixture-host"], transport: "http-connect",
      endpoint: "http://proxy.example:18444/", secretRef: "11111111-1111-4111-8111-111111111111", failure: "closed" } as AccountRoute["profile"],
    fetch: (_ipv4, admit) => (...args) => admit ? admit(() => upstream(...args)) : upstream(...args),
  }));
  let now = 1_900_000_000_000;
  const maintenance = new PoolMaintenance(async () => {}, () => now);
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [], vpnPolicyVersion: 2, vpnGuardEnabled: true });
  const memory = new CatalogMemory(() => now);
  const lines: CatalogDiagnostic[] = [];
  const hub = createHub({ route: "/pool", accounts, quotas, affinity: new PoolAffinityStore(db), hubTokens: tokens,
    getSettings: () => settings, accountRoute: lookup, quotaRouteMatches: () => true, isMachineToken: () => false,
    guardCheck: async () => { await guard(); return "direct"; }, onCatalog: line => { lines.push(line); }, maintenance,
    catalogMemory: memory, fetch: upstream, fetchIpv4: upstream, now: () => now });
  vi.spyOn(hub, "refreshUsage").mockResolvedValue();
  const controller = new AbortController();
  const done = hub.start(controller.signal);
  cleanups.push(async () => { controller.abort(); await done; });
  await new Promise(resolve => setImmediate(resolve));
  let clients = 0;
  const issue = (ids: string[] | null = [first.id], purpose?: "autopilot") =>
    tokens.forIssuedClient(`external_client${++clients}`, "project", purpose, ids === null ? undefined : scope(...ids));
  const ask = (token: string, query = "?client_version=1.0.0", headers: Record<string, string> = {}) =>
    hub.handle(new Request("https://pool.example/v1/models" + query, { headers: { authorization: "Bearer " + token, ...headers } }), "codex");
  /** The model that the catalog names, or the status of a refusal. */
  const read = async (...args: Parameters<typeof ask>) => {
    const response = await ask(...args);
    return response.ok ? (await response.json()).models[0].slug as string : response.status;
  };
  return { accounts, first, second, tokens, quotas, upstream, guard, lookup, route, maintenance, memory, lines, hub, issue, ask, read,
    advance: (ms: number) => { now += ms; },
    /** Lets work without a caller finish. */
    settled: async (calls: number) => {
      await vi.waitFor(() => expect(lines.filter(line => "refresh" in line)).toHaveLength(calls));
      await new Promise(resolve => setImmediate(resolve));
    } };
}

describe("a remembered catalog", () => {
  it("answers for ten minutes without Guard, the provider or its credentials", async () => {
    const f = await fixture();
    const token = await f.issue();
    expect(await f.read(token)).toBe("first");
    const [asked, checked] = [f.upstream.mock.calls.length, f.guard.mock.calls.length];
    f.guard.mockRejectedValue(new GuardRequiredError("codex"));
    f.upstream.mockRejectedValue(Error("offline"));
    const secrets = vi.spyOn(f.accounts, "readSecret");
    f.advance(5 * MINUTE - 1);
    const response = await f.ask(token);
    expect([response.status, response.headers.get("cache-control"), (await response.json()).models[0].slug]).toEqual([200, "no-store", "first"]);
    // Another valid key of the same account needs no download of its own.
    expect(await f.read(await f.issue())).toBe("first");
    expect([f.upstream.mock.calls.length, f.guard.mock.calls.length]).toEqual([asked, checked]);
    expect(secrets).not.toHaveBeenCalled();
    expect(f.lines.at(-1)).toMatchObject({ status: 200, failure: null, cache: "memory", ageMs: 5 * MINUTE - 1, scope: "project" });
  });

  it("belongs to one kind of request and to one account", async () => {
    const f = await fixture();
    const token = await f.issue();
    expect(await f.read(token)).toBe("first");
    f.upstream.mockClear();
    expect(await f.read(token, "?client_version=2.0.0")).toBe("first");
    expect(await f.read(token, undefined, { version: "2" })).toBe("first");
    expect(await f.read(token, undefined, { originator: "fixture" })).toBe("first");
    expect(await f.read(await f.issue([f.second.id]))).toBe("second");
    expect(f.upstream).toHaveBeenCalledTimes(4);
    // The accepted media type and coding belong to the reader, not to the answer.
    expect(await f.read(token, undefined, { accept: "application/json", "accept-encoding": "gzip" })).toBe("first");
    expect(f.upstream).toHaveBeenCalledTimes(4);
  });

  it("learns from any session of this BB but answers only clients with an issued key", async () => {
    const f = await fixture();
    const session = await f.tokens.forThread("host", "project", "thread");
    const internal = async () => (await f.ask(session)).status;
    await f.accounts.setEnabled(f.second.id, false);
    expect(await internal()).toBe(200);
    f.upstream.mockClear();
    expect(await f.read(await f.issue())).toBe("first");
    expect(f.upstream).not.toHaveBeenCalled();
    expect(await internal()).toBe(200);
    expect(f.upstream).toHaveBeenCalledTimes(1);
  });

  it("leaves a read that belongs to a conversation to the ordinary way", async () => {
    const f = await fixture();
    const token = await f.issue();
    await f.read(token);
    await f.read(token, undefined, { "session-id": "conversation" });
    expect(f.upstream).toHaveBeenCalledTimes(2);
  });

  it("keeps the coding and the entity tag that each reader needs", async () => {
    const f = await fixture();
    const token = await f.issue();
    f.upstream.mockImplementation(async () => catalog("first", { etag: 'W/"fixture"' }, "x".repeat(64 * 1024)));
    await f.read(token);
    const plain = await f.ask(token);
    const packed = await f.ask(token, undefined, { "accept-encoding": "gzip" });
    expect([plain.headers.get("etag"), plain.headers.get("content-encoding")]).toEqual(['W/"fixture"', null]);
    expect([packed.headers.get("etag"), packed.headers.get("content-encoding")]).toEqual(['W/"fixture"', "gzip"]);
    expect(gunzipSync(Buffer.from(await packed.arrayBuffer())).toString()).toBe(await plain.text());
    expect((await f.ask(token, undefined, { "accept-encoding": "identity;q=0" })).status).toBe(406);
    expect(f.upstream).toHaveBeenCalledTimes(1);
  });

  it("never keeps an answer that depends on unknown request properties", async () => {
    const f = await fixture();
    const token = await f.issue();
    f.upstream.mockImplementation(async () => catalog("first", { vary: "*" }));
    await f.read(token);
    await f.read(token);
    expect(f.upstream).toHaveBeenCalledTimes(2);
  });
});

describe("access is checked before each answer", () => {
  it.each(["revoked key", "disabled account", "removed account", "project", "purpose", "quota", "exit", "maintenance"] as const)(
    "stops at once after a change: %s", async change => {
      const f = await fixture();
      const purpose = change === "purpose" ? "autopilot" as const : undefined;
      await f.accounts.setAutopilotAllowed(f.first.id, true, false);
      const token = await f.issue([f.first.id], purpose);
      expect(await f.read(token)).toBe("first");
      expect(await f.read(token)).toBe("first");
      f.upstream.mockClear();
      switch (change) {
        case "revoked key": await f.tokens.remove("external_client1"); break;
        case "disabled account": await f.accounts.setEnabled(f.first.id, false); break;
        case "removed account": await f.accounts.remove(f.first.id); break;
        case "project": await f.accounts.setProjects(f.first.id, { onlySelected: true, rules: [{ projectId: "other", role: "inherit" }] }); break;
        case "purpose": await f.accounts.setAutopilotAllowed(f.first.id, false, true); break;
        case "quota": f.quotas.put({ ...f.quotas.get(f.first.id), error: "fixture unavailable" }); break;
        case "exit": f.route.version = 2; break;
        case "maintenance": await f.maintenance.acquireGraceful("11111111-1111-4111-8111-111111111111"); break;
      }
      expect(await f.read(token)).toEqual(expect.any(Number));
      expect(f.upstream).not.toHaveBeenCalled();
    });

  it("follows the key to its new accounts", async () => {
    const f = await fixture();
    const token = await f.issue();
    expect(await f.read(token)).toBe("first");
    await f.read(await f.issue([f.second.id]));
    f.upstream.mockClear();
    const expected = await f.tokens.clientScopePolicy("external_client1");
    await f.tokens.clientScopePolicy("external_client1", { expected, accountScope: scope(f.second.id) }, async () => {});
    expect(await f.read(token)).toBe("second");
    expect(f.upstream).not.toHaveBeenCalled();
  });

  it.each(["key", "account", "exit", "memory"] as const)("sees a change that lands while the answer is prepared: %s", async change => {
    const f = await fixture();
    const token = await f.issue();
    await f.read(token);
    f.upstream.mockImplementation(async () => new Response(null, { status: 500 }));
    const snapshot = f.accounts.withSnapshot.bind(f.accounts);
    vi.spyOn(f.accounts, "withSnapshot").mockImplementationOnce(async action => {
      if (change === "key") await f.tokens.remove("external_client1");
      if (change === "account") await f.accounts.setEnabled(f.first.id, false);
      if (change === "exit") f.route.current = false;
      if (change === "memory") f.memory.forget(f.first.id);
      return snapshot(action);
    });
    expect(await f.read(token)).toEqual(expect.any(Number));
    expect(f.lines.at(-1)!.cache).not.toBe("memory");
  });

  it("applies the model rules that hold now to the subscription", async () => {
    const f = await fixture();
    const token = await f.issue();
    const models = async () => (await (await f.hub.subscription(new Request("https://pool.example/v1/subscription?client_version=1.0.0",
      { headers: { authorization: "Bearer " + token, "user-agent": "fixture" } }), async () => true)).json()).providers;
    // One catalog serves both routes of a client.
    await f.read(token, undefined, { "user-agent": "fixture" });
    expect(await models()).toEqual([{ id: "codex", available: true, models: ["first"] }]);
    f.upstream.mockRejectedValue(Error("offline"));
    f.advance(MINUTE);
    expect(await models()).toEqual([{ id: "codex", available: true, models: ["first"] }]);
    await f.accounts.setModelRules(f.first.id, [{ pattern: "first", mode: "deny" }]);
    expect(await models()).toEqual([{ id: "codex", available: false, models: [] }]);
    expect(f.upstream).toHaveBeenCalledTimes(1);
  });
});

describe("a refresh", () => {
  it("starts once per account from a request that finds the answer older than five minutes", async () => {
    const f = await fixture();
    const token = await f.issue();
    await f.read(token);
    await f.read(token, "?client_version=2.0.0");
    let answer!: () => void;
    f.upstream.mockClear().mockImplementation(() => new Promise(resolve => { answer = () => resolve(catalog("renewed")); }));
    f.advance(5 * MINUTE);
    // Nobody asked during these minutes, so nothing was sent.
    expect(f.upstream).not.toHaveBeenCalled();
    expect(await Promise.all([f.read(token), f.read(token), f.read(token, "?client_version=2.0.0")])).toEqual(["first", "first", "first"]);
    await vi.waitFor(() => expect(f.upstream).toHaveBeenCalledTimes(1));
    expect(await f.read(token)).toBe("first");
    answer();
    await f.settled(1);
    expect(await f.read(token)).toBe("renewed");
    expect(f.upstream).toHaveBeenCalledTimes(1);
    expect(f.guard.mock.calls.length).toBeGreaterThan(2);
  });

  it("comes first when the answer is ten minutes old", async () => {
    const f = await fixture();
    const token = await f.issue();
    await f.read(token);
    f.upstream.mockImplementation(async () => catalog("renewed"));
    f.advance(10 * MINUTE);
    expect(await f.read(token)).toBe("renewed");
    expect(f.lines.at(-1)).toMatchObject({ cache: "memory", ageMs: 0 });
  });

  it("follows the refresh of another kind of request when there is time", async () => {
    const f = await fixture();
    const token = await f.issue();
    const kinds = ["?client_version=1.0.0", "?client_version=2.0.0"];
    for (const kind of kinds) await f.read(token, kind);
    f.upstream.mockClear().mockImplementation(async () => catalog("renewed"));
    f.advance(10 * MINUTE);
    expect(await Promise.all(kinds.map(kind => f.read(token, kind)))).toEqual(["renewed", "renewed"]);
    expect(f.upstream).toHaveBeenCalledTimes(2);
  });

  it("does not keep a client waiting for a slow provider", async () => {
    const f = await fixture();
    const token = await f.issue();
    await f.read(token);
    let asked!: () => void;
    const sent = new Promise<void>(resolve => { asked = resolve; });
    f.upstream.mockImplementation((...args) => { asked(); return hang(...args); });
    f.advance(10 * MINUTE);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answered: unknown;
    const pending = f.read(token).then(value => { answered = value; });
    await sent;
    await vi.advanceTimersByTimeAsync(1_999);
    expect(answered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(answered).toBe("first");
    expect(f.lines.at(-1)).toMatchObject({ status: 200, cache: "stale", ageMs: 10 * MINUTE });
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await f.settled(1);
    expect(await f.read(token)).toBe("first");
  });

  it.each([
    ["a server error", async () => new Response(null, { status: 503 })],
    ["a rate limit", async () => new Response(null, { status: 429 })],
    ["a broken connection", async () => { throw Error("offline"); }],
    ["an incomplete catalog", async () => Response.json({ models: [] })],
    ["an unanswered Guard check", null],
  ] as const)("that fails for now leaves the answer for up to six hours: %s", async (_name, reply) => {
    const f = await fixture();
    const token = await f.issue();
    await f.read(token);
    f.upstream.mockClear();
    if (reply) f.upstream.mockImplementation(reply);
    else f.guard.mockRejectedValue(new GuardRequiredError("codex", true, "timeout"));
    f.advance(10 * MINUTE);
    expect(await f.read(token)).toBe("first");
    const attempts = f.upstream.mock.calls.length;
    // The account rests, so the next clients do not wait for the same failure.
    expect(await f.read(token)).toBe("first");
    expect(f.upstream).toHaveBeenCalledTimes(attempts);
    f.advance(MEMORY_LIMIT_MS - 10 * MINUTE - 1);
    expect(await f.read(token)).toBe("first");
    if (reply) expect(f.upstream.mock.calls.length).toBeGreaterThan(attempts);
    f.advance(1);
    expect(await f.read(token)).toEqual(expect.any(Number));
  });

  it.each([
    ["the provider answers 401", 401], ["the provider answers 403", 403],
    ["Guard forbids it", new GuardRequiredError("codex")], ["the VPN is required", new VpnRequiredError("codex")],
  ] as const)("that is refused erases the answer: %s", async (_name, refusal) => {
    const f = await fixture();
    const token = await f.issue();
    await f.read(token);
    const other = await f.issue([f.second.id]);
    await f.read(other);
    if (typeof refusal === "number") f.upstream.mockImplementation(async () => new Response(null, { status: refusal }));
    else f.guard.mockRejectedValue(refusal);
    f.advance(5 * MINUTE);
    expect(await f.read(token)).toBe("first");
    await f.settled(1);
    expect(await f.read(token)).toEqual(expect.any(Number));
    // The refusal says nothing about the other account.
    f.advance(-MINUTE);
    expect(await f.read(other)).toBe("second");
  });

  it("does not outlive a revoked key or take the refusal of a key for one of the provider", async () => {
    const f = await fixture();
    const token = await f.issue(), other = await f.issue();
    await f.read(token);
    f.advance(5 * MINUTE);
    f.upstream.mockClear();
    f.guard.mockImplementationOnce(async () => { await f.tokens.remove("external_client1"); });
    expect(await f.read(token)).toBe("first");
    await f.settled(1);
    expect(f.upstream).not.toHaveBeenCalled();
    expect(await f.read(token)).toBe(401);
    expect(await f.read(other)).toBe("first");
  });
});

describe("the size of the memory", () => {
  const entry = (accountId: string, bytes: number, sentAt = 0): RememberedCatalog => ({ accountId, kind: "kind", sentAt,
    value: { status: 200, body: new Uint8Array(bytes), json: true, retryAfter: null, ttl: 0, memorable: true } });

  it("is limited by count, and the least recently used entry goes first", () => {
    const memory = new CatalogMemory(() => 0);
    const kept = Array.from({ length: 65 }, (_, i) => entry(`account-${i}`, 1));
    for (const [i, row] of kept.slice(0, 64).entries()) memory.remember(`key-${i}`, row);
    expect(memory.use("key-0", kept[0]!)).toBe(true);
    memory.remember("key-64", kept[64]!);
    expect([memory.find("key-0"), memory.find("key-1"), memory.find("key-64")]).toEqual([kept[0], undefined, kept[64]]);
  });

  it("is limited by bytes and forgets what it dropped", () => {
    const memory = new CatalogMemory(() => 0);
    const big = 2 * 1024 * 1024;
    for (let round = 0; round < 3; round++) for (let i = 0; i < 5; i++) memory.remember(`key-${i}`, entry("account", big));
    expect([0, 1, 2, 3, 4].map(i => memory.find(`key-${i}`) !== undefined)).toEqual([false, true, true, true, true]);
    memory.forget("account");
    for (let i = 0; i < 4; i++) memory.remember(`next-${i}`, entry("account", big));
    expect([0, 1, 2, 3].every(i => memory.find(`next-${i}`))).toBe(true);
  });

  it("does not replace a newer answer with an older one and drops one from the future", () => {
    let now = 10;
    const memory = new CatalogMemory(() => now);
    const newer = entry("account", 1, 10);
    memory.remember("key", newer);
    memory.remember("key", entry("account", 1, 5));
    expect(memory.find("key")).toBe(newer);
    now = 0;
    expect(memory.find("key")).toBeUndefined();
  });
});
