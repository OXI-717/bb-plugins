import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexLoginPollSchema, codexLoginStartSchema, type AccountSummary } from "./contracts.js";
import { createAccountPoolPlugin } from "./server.js";
import { AccountStore } from "./store.js";
import { vpnProof } from "./vpn-test-fixture.js";

// Synthetic device OAuth only: every endpoint is a local loopback server.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function jwt(payload: object): string {
  return [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify(payload)).toString("base64url"),
    "signature",
  ].join(".");
}

interface AuthState {
  email: string | null;
  workspace: string;
  tokenStatus: number;
  hits: string[];
}

async function syntheticAuth(state: AuthState): Promise<string> {
  const server = http.createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    request.on("end", () => {
      state.hits.push(request.url ?? "");
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/accounts/deviceauth/usercode") {
        response.end(JSON.stringify({ device_auth_id: "synthetic-device", user_code: "TEST-0000", interval: 1, expires_in: 600 }));
      } else if (request.url === "/api/accounts/deviceauth/token") {
        response.end(JSON.stringify({ authorization_code: "synthetic-code", code_challenge: "synthetic-challenge", code_verifier: "synthetic-verifier" }));
      } else if (request.url === "/oauth/token") {
        response.statusCode = state.tokenStatus;
        response.end(JSON.stringify({
          access_token: jwt({ exp: 2_000_000_000 }),
          refresh_token: "synthetic-refresh",
          id_token: jwt({
            ...(state.email === null ? {} : { email: state.email }),
            "https://api.openai.com/auth": { chatgpt_account_id: state.workspace },
          }),
        }));
      } else {
        response.statusCode = 404;
        response.end("{}");
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Synthetic auth did not bind.");
  return `http://127.0.0.1:${address.port}`;
}

async function setup() {
  const auth: AuthState = { email: "prepared@example.test", workspace: "workspace-prepared", tokenStatus: 200, hits: [] };
  const authBaseUrl = await syntheticAuth(auth);
  const dataDir = await mkdtemp(path.join(tmpdir(), "bb-pool-codex-draft-"));
  const host = createFakePluginHost({
    pluginId: "account-pool",
    dataDir,
    sdk: {
      hosts: { list: async () => [{ id: "host-one", name: "One" }] },
      system: { providerStates: async () => ({ providers: [] }) },
      plugins: { list: async () => ({ plugins: [{ id: "account-pool", enabled: true }] }) },
    },
  });
  let skew = 0;
  await createAccountPoolPlugin({
    vpnPayload: async timestamp => vpnProof(timestamp, "connected"),
    now: () => Date.now() + skew,
    codexAuthBaseUrl: authBaseUrl,
    codexUsageUrl: "data:application/json,{}",
    usageUrl: "data:application/json,{}",
  })(host.bb);
  cleanups.push(async () => {
    await host.harness.lifecycle.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const { behavior } = host.harness;
  const service = behavior.runService("hub");
  cleanups.push(async () => { service.controller.abort(); await service.done; });
  await vi.waitFor(async () => {
    const result = await behavior.runCli(["status", "--json"]);
    expect(JSON.parse(result.stdout)).toMatchObject({ accepting: true });
  });
  const store = new AccountStore(host.bb.storage.kv, path.join(dataDir, "plugins", host.bb.pluginId, "secrets", "accounts"));
  const list = async () => await behavior.callRpc("account.list", null) as AccountSummary[];
  const find = async (id: string) => (await list()).find(account => account.id === id);
  const addDraft = async (provider: string, email: string, label?: string) =>
    await behavior.callRpc("account.add", { provider, source: { kind: "draft", email }, label: label ?? null, priority: 100 }) as AccountSummary;
  const start = async (accountId: string) => codexLoginStartSchema.parse(await behavior.callRpc("codexLogin.start", { accountId }));
  const poll = async (sessionId: string) => {
    skew += 2_000;
    return codexLoginPollSchema.parse(await behavior.callRpc("codexLogin.poll", { sessionId }));
  };
  return { auth, behavior, store, list, find, addDraft, start, poll, host };
}

describe("Codex account added before sign-in", () => {
  it("stays out of routing until its own device sign-in, then waits for an explicit enable", async () => {
    const f = await setup();
    const other = await f.addDraft("claude", "prepared@example.test", "Claude mailbox");
    const draft = await f.addDraft("codex", "prepared@example.test", "Prepared Codex");
    await f.behavior.callRpc("account.setProjects", { accountId: draft.id, projects: { onlySelected: true, rules: [{ projectId: "project-one", role: "primary" }] } });
    expect(await f.find(draft.id)).toMatchObject({ provider: "codex", kind: "oauth", draft: true, enabled: false, eligible: false, status: "disabled" });
    await expect(f.store.readSecret(draft.id)).rejects.toThrow();
    await expect(f.behavior.callRpc("account.enable", { id: draft.id })).rejects.toThrow("вход");
    expect(await f.find(draft.id)).toMatchObject({ draft: true, enabled: false });
    const result = await f.behavior.runCli(["readiness", "--project", "project-one", "--json"]);
    expect(result.exitCode).toBe(0);
    const readiness = JSON.parse(result.stdout) as Array<{ provider: string; reason: string }>;
    expect(readiness.find(item => item.provider === "codex")?.reason).toBe("no-enabled-account");
    expect(f.auth.hits).toEqual([]);
    const egressBefore = JSON.stringify(await f.behavior.callRpc("egress.status", null));
    const otherBefore = JSON.stringify(await f.find(other.id));

    const started = await f.start(draft.id);
    expect(started.userCode).toBe("TEST-0000");
    const completed = await f.poll(started.sessionId);
    expect(completed).toMatchObject({ status: "complete", account: { id: draft.id, provider: "codex", email: "prepared@example.test", codexAccountId: "workspace-prepared", enabled: false } });

    const authorized = await f.find(draft.id);
    expect(authorized).toMatchObject({ label: "Prepared Codex", enabled: false, projects: { onlySelected: true, rules: [{ projectId: "project-one", role: "primary" }] } });
    expect(authorized?.draft).toBeUndefined();
    expect(await f.store.readSecret(draft.id)).toMatchObject({ kind: "oauth", refreshToken: "synthetic-refresh" });
    expect((await f.list()).filter(account => account.provider === "codex")).toHaveLength(1);
    expect(JSON.stringify(await f.find(other.id))).toBe(otherBefore);
    expect(JSON.stringify(await f.behavior.callRpc("egress.status", null))).toBe(egressBefore);

    await f.behavior.callRpc("account.enable", { id: draft.id });
    expect(await f.find(draft.id)).toMatchObject({ enabled: true });
  });

  it("allows drafts only for Claude, Codex and Grok and keeps one draft per provider email", async () => {
    const f = await setup();
    await expect(f.addDraft("kimi", "prepared@example.test")).rejects.toThrow("Claude, Codex и Grok");
    await expect(f.addDraft("agy", "prepared@example.test")).rejects.toThrow();
    await f.addDraft("codex", "prepared@example.test");
    await expect(f.addDraft("codex", "PREPARED@example.test")).rejects.toThrow("Codex уже");
    await expect(f.addDraft("claude", "prepared@example.test")).resolves.toMatchObject({ provider: "claude", draft: true });
    const cli = await f.behavior.runCli(["account", "add", "--provider", "codex", "--draft", "--email", "cli@example.test", "--label", "CLI Codex"]);
    expect(cli).toMatchObject({ exitCode: 0, stderr: "" });
    expect((await f.list()).find(account => account.email === "cli@example.test")).toMatchObject({ provider: "codex", draft: true, enabled: false, label: "CLI Codex" });
    const rejected = await f.behavior.runCli(["account", "add", "--provider", "kimi", "--draft", "--email", "kimi@example.test"]);
    expect(rejected.exitCode).not.toBe(0);
    expect(f.auth.hits).toEqual([]);
  });

  it("keeps the draft unchanged after a different identity, a failed exchange, a cancel or a wrong provider", async () => {
    const f = await setup();
    const draft = await f.addDraft("codex", "prepared@example.test");
    const claude = await f.addDraft("claude", "claude@example.test");
    const unchanged = async () => {
      expect(await f.find(draft.id)).toMatchObject({ draft: true, enabled: false, email: "prepared@example.test" });
      expect((await f.find(draft.id))?.codexAccountId).toBeUndefined();
      await expect(f.store.readSecret(draft.id)).rejects.toThrow();
      expect(await f.list()).toHaveLength(2);
    };

    f.auth.email = "someone-else@example.test";
    let started = await f.start(draft.id);
    expect(await f.poll(started.sessionId)).toMatchObject({ status: "error" });
    await unchanged();

    f.auth.email = null;
    started = await f.start(draft.id);
    expect(await f.poll(started.sessionId)).toMatchObject({ status: "error" });
    await unchanged();

    f.auth.email = "prepared@example.test";
    f.auth.tokenStatus = 400;
    started = await f.start(draft.id);
    expect(await f.poll(started.sessionId)).toMatchObject({ status: "error", message: expect.stringContaining("HTTP 400") });
    await unchanged();

    f.auth.tokenStatus = 200;
    started = await f.start(draft.id);
    expect(await f.behavior.callRpc("codexLogin.cancel", { sessionId: started.sessionId })).toEqual({ cancelled: true });
    expect(await f.poll(started.sessionId)).toMatchObject({ status: "error", message: expect.stringContaining("not found") });
    await unchanged();

    const hits = f.auth.hits.length;
    await expect(f.start(claude.id)).rejects.toThrow("Codex OAuth account no longer exists");
    expect(f.auth.hits).toHaveLength(hits);
    expect(await f.find(claude.id)).toMatchObject({ provider: "claude", draft: true, enabled: false });
    await unchanged();
  });

  it("does not resurrect or duplicate a draft removed or claimed during sign-in", async () => {
    const f = await setup();
    const removed = await f.addDraft("codex", "removed@example.test");
    let started = await f.start(removed.id);
    await f.behavior.callRpc("account.remove", { id: removed.id });
    f.auth.email = "removed@example.test";
    expect(await f.poll(started.sessionId)).toMatchObject({ status: "error" });
    expect(await f.list()).toEqual([]);
    await expect(f.store.readSecret(removed.id)).rejects.toThrow();

    const draft = await f.addDraft("codex", "claimed@example.test");
    f.auth.email = "claimed@example.test";
    f.auth.workspace = "workspace-claimed";
    const direct = codexLoginStartSchema.parse(await f.behavior.callRpc("codexLogin.start", null));
    expect(await f.poll(direct.sessionId)).toMatchObject({ status: "complete" });
    const existing = (await f.list()).find(account => account.id !== draft.id)!;
    expect(existing).toMatchObject({ provider: "codex", enabled: true, codexAccountId: "workspace-claimed" });
    started = await f.start(draft.id);
    expect(await f.poll(started.sessionId)).toMatchObject({ status: "error" });
    expect(await f.find(draft.id)).toMatchObject({ draft: true, enabled: false });
    await expect(f.store.readSecret(draft.id)).rejects.toThrow();
    expect(await f.find(existing.id)).toMatchObject({ enabled: true, codexAccountId: "workspace-claimed" });
  });
  it("keeps the first sign-in when parallel draft sign-ins return a shared workspace with another or missing email", async () => {
    const f = await setup();
    const draft = await f.addDraft("codex", "prepared@example.test");
    f.auth.workspace = "workspace-shared";
    const first = await f.start(draft.id);
    const other = await f.start(draft.id);
    const missing = await f.start(draft.id);
    f.auth.email = "prepared@example.test";
    expect(await f.poll(first.sessionId)).toMatchObject({ status: "complete", account: { id: draft.id, email: "prepared@example.test" } });
    const firstSecret = await f.store.readSecret(draft.id);
    f.auth.email = "teammate@example.test";
    expect(await f.poll(other.sessionId)).toMatchObject({ status: "error", message: expect.stringContaining("другой") });
    f.auth.email = null;
    expect(await f.poll(missing.sessionId)).toMatchObject({ status: "error", message: expect.stringContaining("другой") });
    expect(await f.store.readSecret(draft.id)).toEqual(firstSecret);
    expect(await f.find(draft.id)).toMatchObject({ email: "prepared@example.test", codexAccountId: "workspace-shared", enabled: false });
    expect(await f.list()).toHaveLength(1);

    // A reauthorization started after the first sign-in is ordinary and keeps its existing rules.
    for (const email of [null, "renamed@example.test"]) {
      f.auth.email = email;
      const again = await f.start(draft.id);
      expect(await f.poll(again.sessionId)).toMatchObject({ status: "complete", account: { id: draft.id } });
      expect(await f.find(draft.id)).toMatchObject({ email: "prepared@example.test", codexAccountId: "workspace-shared", enabled: false });
    }
    expect(await f.store.readSecret(draft.id)).not.toEqual(firstSecret);
  });
});
