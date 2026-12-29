import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, vi } from "vitest";
import { accountPoolConfigSchema, type Account, type AccountPoolConfig, type PoolProvider } from "./contracts.js";
import { createHub } from "./hub.js";
import type { PoolMaintenance } from "./maintenance.js";
import { AccountStore, PoolAffinityStore, QuotaStore, QUOTA_MIGRATIONS } from "./store.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

export type Sent = { url: URL; init: RequestInit; headers: Headers };

/** One account of a provider behind a real hub, for a machine of BB or for an issued key. */
export async function providerHub(provider: PoolProvider, answer: (sent: Sent) => Response | Promise<Response>, config: Partial<AccountPoolConfig> = {}, maintenance?: PoolMaintenance,
  account: Partial<Pick<Account, "modelRules" | "projects">> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "provider-hub-"));
  const host = createFakePluginHost({ pluginId: "fixture-pool", dataDir: dir });
  cleanups.push(async () => { await host.harness.lifecycle.dispose(); await fs.rm(dir, { recursive: true, force: true }); });
  const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, "secrets"));
  const db = host.bb.storage.database();
  for (const sql of QUOTA_MIGRATIONS) db.exec(sql);
  const oauth = provider === "codex";
  await accounts.add({ provider, kind: oauth ? "oauth" : "api-key", label: "Fixture Person", email: "person@example.com", accountUuid: null,
    subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100, ...account, ...(oauth ? { codexAccountId: "fixture-chatgpt" } : {}) },
  oauth ? { kind: "oauth", accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: Date.now() + 86_400_000 }
    : { kind: "api-key", apiKey: "synthetic-account-key" });
  const settings = accountPoolConfigSchema.parse({ vpnOnlyProviders: [], ...config });
  const sent: Sent[] = [];
  const upstream: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/auth/exchange_user_api_key")) return Response.json({ accessToken: "synthetic-access" });
    const row = { url, init, headers: new Headers(init.headers) };
    sent.push(row);
    return answer(row);
  };
  let caller = "fixture-host";
  const hub = createHub({ route: "/pool", accounts, quotas: new QuotaStore(db, Date.now), affinity: new PoolAffinityStore(db),
    ...(maintenance && { maintenance }), getSettings: () => settings, hubTokens: { authenticate: async () => caller, list: async () => [] }, fetch: upstream });
  vi.spyOn(hub, "refreshUsage").mockResolvedValue();
  const running = new AbortController(), done = hub.start(running.signal);
  cleanups.push(async () => { running.abort(); await done; });
  const send = (from: "machine" | "key", mount: string, init: RequestInit = {}) => {
    caller = from === "key" ? "external_team" : "fixture-host";
    const headers = new Headers(init.headers);
    headers.set("authorization", `${provider === "devin" ? "Basic" : "Bearer"} synthetic-pool-key`);
    return hub.handle(new Request(`http://localhost/api/v1/plugins/fixture-pool/http/${mount}`, { method: "POST", ...init, headers }), provider);
  };
  return { hub, settings, sent, send };
}
