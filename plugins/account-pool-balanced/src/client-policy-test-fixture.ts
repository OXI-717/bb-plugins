import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { AccountRoute } from "./account-egress.js";
import type { ClientLimits } from "./client-limits.js";
import type { ClientAccountScope } from "./client-scope.js";
import { ClientUsage } from "./client-usage.js";
import { codexQuotaFromUsage } from "./codex-adapter.js";
import { accountPoolConfigSchema, type Account } from "./contracts.js";
import { combinedTokens, ExternalClients } from "./external-clients.js";
import { createHub } from "./hub.js";
import { RequestJournal } from "./request-journal.js";
import { AccountStore, HubTokenStore, PoolAffinityStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";

const cleanups: (() => unknown)[] = [];
export const onCleanup = (close: () => unknown) => { cleanups.push(close); };
export async function cleanup() {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
}
export async function directory() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "client-policy-"));
  onCleanup(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

export const accountA = "11111111-1111-4111-8111-111111111111";
export const accountB = "22222222-2222-4222-8222-222222222222";
export const exit = { id: "fixture-exit", version: 1 };
export const proxyScope = (...accountIds: string[]): ClientAccountScope =>
  ({ schema: "bb-account-pool/client-proxy-scope/1", accountIds, egress: { ...exit } });
export const catalogModel = (slug: string) => ({
  slug, display_name: slug, context_window: 64_000, max_context_window: 128_000, visibility: "list",
  supported_in_api: true, priority: 1, supported_reasoning_levels: [], model_messages: { instructions_template: "fixture" },
  shell_type: "unified_exec", truncation_policy: { mode: "tokens", limit: 10_000 }, support_verbosity: true,
  experimental_supported_tools: [],
});

/** An answer whose body stays open until the test ends it. */
export function openBody() {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { source = controller; controller.enqueue(new TextEncoder().encode("data: {}\n\n")); },
  }), { headers: { "content-type": "text/event-stream" } });
  return { response, end: () => source.close(), fail: () => source.error(Error("Fixture stream failure")) };
}

/** A hub with two Codex accounts behind one exit, the owner's own machine and issued clients. */
export async function poolFixture({ journaled = false } = {}) {
  const dir = await directory();
  const host = createFakePluginHost({ pluginId: "fixture-pool", dataDir: dir });
  onCleanup(() => host.harness.lifecycle.dispose());
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, "accounts"));
  let now = 1_900_000_000_000;
  const add = (name: string, priority: number) => accounts.add({
    provider: "codex", kind: "oauth", label: name, email: `${name}@example.com`, accountUuid: null,
    subscriptionType: null, rateLimitTier: null, enabled: true, priority, codexAccountId: `${name}-chatgpt`,
  }, { kind: "oauth", accessToken: name, refreshToken: "fixture-refresh", expiresAt: now + 30 * 86_400_000 });
  const first = await add("first", 1), second = await add("second", 2);
  const db = new Database(path.join(dir, "pool.db"));
  onCleanup(() => db.close());
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);

  // The accounts that model requests and catalog reads reached, in this order.
  const served: string[] = [], listed: string[] = [];
  const answer = vi.fn(async (_init: RequestInit): Promise<Response> => Response.json({ id: "fixture-response" }));
  let signIn = () => {}, prepare = () => {};
  const upstream = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith("/oauth/token")) {
      signIn();
      return Response.json({ access_token: "first-renewed", refresh_token: "fixture-refresh" });
    }
    const account = /^Bearer (\w+)/.exec(new Headers(init?.headers).get("authorization")!)![1]!;
    (init?.method === "GET" ? listed : served).push(account);
    return init?.method === "GET" ? Response.json({ models: [catalogModel(`${account}-model`)] }) : answer(init!);
  });
  const route = { assigned: true, assertCurrent: () => {}, profile: { ...exit, label: "Fixture proxy", hostIds: ["fixture-host"],
    transport: "http-connect", endpoint: "http://proxy.example:18444/", secretRef: accountA, failure: "closed" },
    fetch: (_ipv4, admit) => async (...args) => {
      prepare();
      return admit ? admit(() => upstream(...args)) : upstream(...args);
    } } as AccountRoute;
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [], vpnPolicyVersion: 2, vpnGuardEnabled: true, maxConcurrentRequestsPerAccount: 16 });
  const onClientLimit = vi.fn();
  let guard = async () => {};
  let pinned: string | null = null;
  let sameExit = true;

  /** The process. A restart creates all of this again; the files and the database stay. */
  const open = async () => {
    const hosts = new HubTokenStore(path.join(dir, "hosts"), () => now);
    const usage = new ClientUsage(db, () => now);
    const clients = new ExternalClients(path.join(dir, "clients"), { usage, validateScope: async () => {} });
    await clients.tokens.initialize();
    const quotas = new QuotaStore(db, () => now);
    const journal = journaled ? new RequestJournal(path.join(dir, "metadata", "recent.json"), () => now) : undefined;
    await journal?.initialize();
    const hub = createHub({ route: "/pool", journal, accounts, quotas, affinity: new PoolAffinityStore(db), hubTokens: combinedTokens(hosts, clients.tokens),
      clientUsage: usage, onClientLimit, getSettings: () => settings, accountRoute: async () => route,
      allowsReserve: () => true, quotaRouteMatches: () => sameExit, pinnedRouteAccount: () => pinned,
      guardCheck: async () => { await guard(); return "direct"; }, fetch: upstream, fetchIpv4: upstream, now: () => now });
    vi.spyOn(hub, "refreshUsage").mockResolvedValue();
    const controller = new AbortController(), done = hub.start(controller.signal);
    const stop = async () => { controller.abort(); await done; await journal?.close();
      await Promise.all([hosts.settled(), clients.tokens.settled()]); };
    onCleanup(stop);
    await new Promise(resolve => setImmediate(resolve));
    return { hosts, clients, quotas, hub, journal, stop };
  };
  let live = await open();

  const request = (token: string, url: string, init: RequestInit = {}, session = "fixture-session") => new Request("https://pool.example" + url,
    { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", session_id: session } });
  const read = async (response: Response) =>
    ({ status: response.status, code: response.headers.get("x-bb-pool-error"), headers: response.headers, text: await response.text() });
  const post = (token: string, { url = "/v1/responses", signal, session, body = { model: "gpt-5.3-codex", store: false, stream: true } }:
    { url?: string; signal?: AbortSignal; session?: string; body?: object } = {}) =>
    live.hub.handle(request(token, url, { method: "POST", signal, body: JSON.stringify(body) }, session), "codex");
  const limits = (name = "team") => live.clients.limitsPolicy(name);
  return {
    db, accounts, first, second, served, listed, answer, onClientLimit, limits, post,
    clientFiles: path.join(dir, "clients"),
    owner: await live.hosts.forProject("fixture-host", "project"),
    get clients() { return live.clients; },
    get hub() { return live.hub; },
    get journal() { return live.journal!; },
    client: (name: string, ...allowed: Account[]) => live.clients.tokens.forIssuedClient(`external_${name}`, "project", undefined,
      allowed.length ? proxyScope(...allowed.map(account => account.id)) : undefined),
    limit: async (change: Partial<ClientLimits>, name = "team") => live.clients.limitsPolicy(name, { expected: await limits(name), limits: change }),
    rebind: async (...allowed: Account[]) => live.clients.scopePolicy("team",
      { expected: await live.clients.scopePolicy("team"), accountScope: proxyScope(...allowed.map(account => account.id)) }),
    /** The operator's decision whether the key may pass the pool's own thresholds. */
    decide: async (enabled: boolean) => live.clients.quotaPolicy("team", { expected: await live.clients.quotaPolicy("team"), enabled }),
    status: async (account: Account) => (await live.hub.status()).accounts.find(row => row.id === account.id)!,
    /** A complete usage answer, as the regular quota check saves it. */
    quota: (account: Account, usedFiveHours: number, usedWeek = 0) => {
      const window = (used_percent: number, limit_window_seconds: number) => ({ used_percent, limit_window_seconds, reset_after_seconds: 3_600 });
      live.quotas.put(codexQuotaFromUsage(account.id, { rate_limit: { allowed: true, limit_reached: false,
        primary_window: window(usedFiveHours, 18_000), secondary_window: window(usedWeek, 604_800) } }, live.quotas.get(account.id), now)!);
    },
    send: async (token: string, options?: Parameters<typeof post>[1]) => read(await post(token, options)),
    models: async (token: string) => read(await live.hub.handle(request(token, "/v1/models?client_version=1.0.0"), "codex")),
    subscription: async (token: string) => read(await live.hub.subscription(request(token, "/v1/subscription"), async () => true)),
    reasons: () => onClientLimit.mock.calls.map(([event]) => event.reason),
    advance: (ms: number) => { now += ms; },
    pin: (account: Account, matches = true) => { pinned = account.id; sameExit = matches; },
    onGuard: (action: () => Promise<void>) => { guard = action; },
    /** Runs when an account signs in again. */
    onSignIn: (action: () => void) => { signIn = action; },
    /** Runs after admission, while the assigned exit is being prepared. */
    onRoute: (action: () => void) => { prepare = action; },
    restart: async () => { await live.stop(); live = await open(); },
  };
}
