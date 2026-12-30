import fs, { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { codexLoginPollSchema, codexLoginStartSchema, type AccountSummary } from "./contracts.js";
import { GROK_REFRESH_URL } from "./grok-oauth.js";
import { createAccountPoolPlugin } from "./server.js";
import { AccountStore } from "./store.js";
import { vpnProof } from "./vpn-test-fixture.js";

// The official CLI is replaced by a local script and every request by a stub: nothing leaves the machine.
// Each test starts a whole plugin and several child processes.
vi.setConfig({ testTimeout: 30_000 });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const FAKE_CLI = `
printf x >> "$0.starts"
echo "Open https://login.example/device code: TEST-0000"
grep -q '"fail":true' "$0" && exit 1
cp "$0" "$GROK_HOME/auth.json"
`;

interface SignIn { email: string | null; access: string; refresh: string; expiresAt: number; fail: boolean }

async function setup() {
  const dataDir = await mkdtemp(path.join(tmpdir(), "bb-pool-grok-relogin-"));
  const cliState = path.join(dataDir, "fake-cli.json");
  const outbound: Array<{ url: string; authorization: string | null }> = [];
  const host = createFakePluginHost({
    pluginId: "account-pool",
    dataDir,
    sdk: {
      hosts: { list: async () => [{ id: "host-one", name: "One" }] },
      system: { providerStates: async () => ({ providers: [] }) },
      plugins: { list: async () => ({ plugins: [{ id: "account-pool", enabled: true }] }) },
    },
    experimental_callHostRpc: async () => ({ path: path.join(dataDir, "grok-acp-home") }),
  });
  const fetchStub: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    outbound.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    if (url === GROK_REFRESH_URL) return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({ id: "synthetic-response" });
  };
  await createAccountPoolPlugin({
    vpnPayload: async timestamp => vpnProof(timestamp, "connected"),
    usageUrl: "data:application/json,{}",
    fetch: fetchStub,
    fetchIpv4: fetchStub,
    grokLoginCommand: "/bin/sh",
    grokLoginArgs: ["-c", FAKE_CLI, cliState],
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
  const addDraft = async (email: string, provider = "grok") =>
    await behavior.callRpc("account.add", { provider, source: { kind: "draft", email }, label: "Prepared", priority: 70 }) as AccountSummary;
  const nextSignIn = ({ email = "owner@example.test", access = "synthetic-access", refresh = "synthetic-refresh",
    expiresAt = Date.now() + 3_600_000, fail = false }: Partial<SignIn>) => fs.writeFile(cliState, JSON.stringify({ session: {
    key: access, refresh_token: refresh, oidc_client_id: "synthetic-client", expires_at: expiresAt, fail,
    ...(email === null ? {} : { email }),
  } }));
  const start = async (accountId: string | null) =>
    codexLoginStartSchema.parse(await behavior.callRpc("grokLogin.start", accountId === null ? null : { accountId }));
  const poll = async (sessionId: string) => {
    let result = codexLoginPollSchema.parse(await behavior.callRpc("grokLogin.poll", { sessionId }));
    await vi.waitFor(async () => {
      if (result.status === "pending") result = codexLoginPollSchema.parse(await behavior.callRpc("grokLogin.poll", { sessionId }));
      expect(result.status).not.toBe("pending");
    }, { timeout: 10_000 });
    return result;
  };
  const signIn = async (accountId: string | null, input: Partial<SignIn> = {}) => {
    await nextSignIn(input);
    return poll((await start(accountId)).sessionId);
  };
  const cliStarts = async () => (await fs.readFile(`${cliState}.starts`, "utf8").catch(() => "")).length;
  const request = async () => {
    const entries = await behavior.resolveProviderEnv("acp-grok", { hostId: "host-one", projectId: "project-one", threadId: "thread-one" });
    const token = entries.find(entry => entry.name === "XAI_API_KEY")?.value;
    if (typeof token !== "string") throw new Error("Grok environment has no pool token.");
    return behavior.fetchHttp("POST", "/grok/v1/responses", {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "grok-build", input: "synthetic" }),
    });
  };
  return { behavior, store, list, find, addDraft, nextSignIn, start, poll, signIn, cliStarts, request, outbound };
}

const accountOf = (result: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["poll"]>>) => {
  if (result.status !== "complete") throw new Error(`Sign-in did not complete: ${JSON.stringify(result)}`);
  return result.account;
};

describe("Grok sign-in for an existing account", () => {
  it("brings a refused account back to work without changing its settings", async () => {
    const f = await setup();
    // An access token at its expiry makes the next request refresh, which the provider refuses.
    const { id } = accountOf(await f.signIn(null, { access: "old-access", refresh: "old-refresh", expiresAt: Date.now() + 1_000 }));
    await f.behavior.callRpc("account.setRole", { accountId: id, role: "reserve" });
    await f.behavior.callRpc("account.setPriority", { accountId: id, priority: 42 });
    expect((await f.request()).ok).toBe(false);
    const refused = await f.find(id);
    expect(refused).toMatchObject({ enabled: true, status: "error" });
    expect(refused?.error).toContain("OAUTH_REAUTH_REQUIRED");

    const completed = await f.signIn(id, { email: "OWNER@example.test", access: "new-access", refresh: "new-refresh" });
    expect(accountOf(completed)).toMatchObject({ id, enabled: true, error: null });
    expect(JSON.stringify(completed)).not.toMatch(/new-access|new-refresh/u);
    const { error: _error, status: _status, eligible: _eligible, ...before } = refused!;
    expect(await f.find(id)).toMatchObject({ ...before, role: "reserve", priority: 42, email: "owner@example.test", error: null });
    expect(await f.list()).toHaveLength(1);
    expect(await f.store.readSecret(id)).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh", clientId: "synthetic-client" });

    f.outbound.length = 0;
    expect((await f.request()).status).toBe(200);
    expect(f.outbound.map(call => call.authorization)).toEqual(["Bearer new-access"]);
  });

  it("leaves a switched-off account off", async () => {
    const f = await setup();
    const { id } = accountOf(await f.signIn(null));
    await f.behavior.callRpc("account.disable", { id });
    expect(accountOf(await f.signIn(id, { access: "new-access" }))).toMatchObject({ id, enabled: false });
    expect(await f.store.readSecret(id)).toMatchObject({ accessToken: "new-access" });
  });

  it("keeps the old sign-in after another email, no email, a failed CLI or a cancel", async () => {
    const f = await setup();
    const { id } = accountOf(await f.signIn(null, { access: "old-access" }));
    const before = await f.find(id);
    for (const [input, message] of [
      [{ email: "someone-else@example.test" }, "другой аккаунт"],
      [{ email: null }, "другой аккаунт"],
      [{ fail: true }, "did not finish"],
    ] as const) {
      expect(await f.signIn(id, { access: "stray-access", ...input })).toMatchObject({ status: "error", message: expect.stringContaining(message) });
    }
    await f.nextSignIn({ access: "stray-access" });
    const { sessionId } = await f.start(id);
    expect(await f.behavior.callRpc("grokLogin.cancel", { sessionId })).toEqual({ cancelled: true });
    expect(await f.poll(sessionId)).toMatchObject({ status: "error", message: expect.stringContaining("not found") });
    expect(await f.store.readSecret(id)).toMatchObject({ accessToken: "old-access" });
    expect(await f.find(id)).toEqual(before);
    expect(await f.list()).toHaveLength(1);
  });

  it("refuses an unsuitable account before the CLI starts", async () => {
    const f = await setup();
    const { id: unnamed } = accountOf(await f.signIn(null, { email: null }));
    const codex = await f.addDraft("codex@example.test", "codex");
    const key = await f.behavior.callRpc("account.add", { provider: "grok", source: { kind: "api-key", apiKey: "synthetic-key" }, label: "Key", priority: 100 }) as AccountSummary;
    const starts = await f.cliStarts();
    await expect(f.start(unnamed)).rejects.toThrow("почта аккаунта неизвестна");
    for (const id of [codex.id, key.id, "11111111-1111-4111-8111-111111111111"]) {
      await expect(f.start(id)).rejects.toThrow("no longer exists");
    }
    await expect(f.behavior.callRpc("grokLogin.start", { accountId: "not-an-id" })).rejects.toThrow();
    expect(await f.cliStarts()).toBe(starts);
  });

  it("does not bring back an account removed during the sign-in", async () => {
    const f = await setup();
    const { id } = accountOf(await f.signIn(null));
    await f.nextSignIn({});
    const { sessionId } = await f.start(id);
    await f.behavior.callRpc("account.remove", { id });
    expect(await f.poll(sessionId)).toMatchObject({ status: "error", message: expect.stringContaining("no longer exists") });
    expect(await f.list()).toEqual([]);
    await expect(f.store.readSecret(id)).rejects.toThrow();
  });
});

describe("Grok account added before sign-in", () => {
  it("stays out of routing until its own sign-in, then waits for an explicit enable", async () => {
    const f = await setup();
    const draft = await f.addDraft("owner@example.test");
    await f.behavior.callRpc("account.setProjects", { accountId: draft.id, projects: { onlySelected: true, rules: [{ projectId: "project-one", role: "primary" }] } });
    expect(await f.find(draft.id)).toMatchObject({ provider: "grok", kind: "oauth", draft: true, enabled: false, eligible: false, status: "disabled" });
    await expect(f.behavior.callRpc("account.enable", { id: draft.id })).rejects.toThrow("вход");
    await expect(f.request()).rejects.toThrow("no pool token");
    await expect(f.addDraft("OWNER@example.test")).rejects.toThrow("Grok уже");
    expect(await f.cliStarts()).toBe(0);

    expect(await f.signIn(draft.id, { email: "someone-else@example.test" })).toMatchObject({ status: "error", message: expect.stringContaining("другой аккаунт") });
    expect(await f.find(draft.id)).toMatchObject({ draft: true, enabled: false });
    await expect(f.store.readSecret(draft.id)).rejects.toThrow();

    expect(accountOf(await f.signIn(draft.id))).toMatchObject({ id: draft.id, label: "Prepared", enabled: false });
    const authorized = await f.find(draft.id);
    expect(authorized).toMatchObject({ enabled: false, priority: 70, projects: { onlySelected: true } });
    expect(authorized?.draft).toBeUndefined();
    expect(await f.list()).toHaveLength(1);
    await f.behavior.callRpc("account.enable", { id: draft.id });
    expect((await f.request()).status).toBe(200);
  });

  it("does not duplicate an account that was added directly in the meantime", async () => {
    const f = await setup();
    const draft = await f.addDraft("owner@example.test");
    const { id } = accountOf(await f.signIn(null, { access: "direct-access" }));
    expect(await f.signIn(draft.id)).toMatchObject({ status: "error", message: expect.stringContaining("уже добавлен") });
    expect(await f.find(draft.id)).toMatchObject({ draft: true, enabled: false });
    await expect(f.store.readSecret(draft.id)).rejects.toThrow();
    expect(await f.store.readSecret(id)).toMatchObject({ accessToken: "direct-access" });
  });
});

describe("Grok sign-in from the CLI", () => {
  it("prepares a draft and signs in the chosen account", async () => {
    const f = await setup();
    const added = await f.behavior.runCli(["account", "add", "--provider", "grok", "--draft", "--email", "owner@example.test", "--label", "CLI Grok"]);
    expect(added).toMatchObject({ exitCode: 0, stderr: "" });
    const draft = (await f.list())[0]!;
    expect(draft).toMatchObject({ provider: "grok", draft: true, label: "CLI Grok" });
    await f.nextSignIn({});
    const started = await f.behavior.runCli(["account", "add", "--provider", "grok", "--login", "--account-id", draft.id]);
    const sessionId = /Session ID: (\S+)/u.exec(started.stdout)?.[1];
    const polled = await f.behavior.runCli(["account", "login-poll", "--session", sessionId!, "--provider", "grok"]);
    expect(polled).toMatchObject({ exitCode: 0 });
    expect(await f.list()).toMatchObject([{ id: draft.id, enabled: false }]);
    expect((await f.list())[0]?.draft).toBeUndefined();
    const rejected = await f.behavior.runCli(["account", "add", "--provider", "claude", "--login", "--account-id", draft.id]);
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.stderr).toContain("codex or grok");
  });
});

it("restores the draft when its first Grok sign-in cannot be saved", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bb-pool-grok-store-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const host = createFakePluginHost({ pluginId: "account-pool", dataDir: dir });
  onTestFinished(() => host.harness.lifecycle.dispose());
  const { kv } = host.bb.storage;
  const store = new AccountStore(kv, path.join(dir, "accounts"));
  const draft = await store.addDraft({ provider: "grok", label: "Prepared", email: "owner@example.test", priority: 100 });
  const save = vi.spyOn(kv, "set").mockRejectedValueOnce(new Error("synthetic storage failure"));
  const secret = { kind: "oauth" as const, accessToken: "a", refreshToken: "r", expiresAt: null, clientId: "c" };
  await expect(store.replaceGrokAuthorization(draft.id, "owner@example.test", secret)).rejects.toThrow("synthetic storage failure");
  save.mockRestore();
  expect(await store.get(draft.id)).toMatchObject({ draft: true, enabled: false });
  await expect(store.readSecret(draft.id)).rejects.toThrow();
});
