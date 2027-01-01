import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAccountPoolPlugin } from "./server.js";
import { PoolManagementLocked } from "./management-denied.js";
import { accountPoolRpcContract } from "./rpc.js";
import { OPEN_MODEL_PROVIDERS, type ModelAccessView } from "./model-access-wire.js";
import { vpnProof } from "./vpn-test-fixture.js";
import type { Account, PoolProvider } from "./contracts.js";

const HOUR = 3_600_000, FLASH = "deepseek-v4.1-flash";
const CHAT_PATH = "/opencode-go/v1/chat/completions";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

type Caller = { kind: "client" } | { kind: "plugin"; pluginId: string };
type Method = "models.access" | "models.setOpen" | "models.grant" | "models.revoke";

/** The plugin with one synthetic account. `sent` has the models that left the server. */
async function setup(provider: PoolProvider = "opencode-go") {
  const dir = await mkdtemp(path.join(tmpdir(), "pool-model-access-"));
  let clock = Date.now();
  const sent: string[] = [];
  /** While it is set, the provider does not answer. */
  let held: Promise<void> | undefined;
  const upstream: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = request.method === "POST" ? await request.text() : "";
    if (body.includes('"model"')) sent.push((JSON.parse(body) as { model: string }).model);
    await held;
    return Response.json({ id: "synthetic-response", data: [], models: [] });
  };
  const host = createFakePluginHost({
    pluginId: "account-pool-balanced", dataDir: dir,
    sdk: {
      hosts: { list: async () => [makeHostResponse({ id: "host-one" })] },
      system: { providerStates: async () => ({ providers: [] }) },
      projects: { list: async () => [{ id: "project-one", name: "Example project" }] },
      threads: {
        events: { list: async () => [] },
        get: async ({ threadId }) => ({ ...makeThreadResponse({ id: threadId, title: `Chat ${threadId}`, providerId: "acp-opencode-go", projectId: "project-one" }), environment: { hostId: "host-one" } }) as never,
      },
    },
  });
  let handlers: Record<string, (input: unknown, context: unknown) => unknown> = {};
  const plugin = (bb: typeof host.bb) => {
    const register = bb.rpc.register.bind(bb.rpc);
    handlers = {};
    bb.rpc.register = (contract, methods, options) => { Object.assign(handlers, methods); return register(contract, methods, options); };
    return createAccountPoolPlugin({
      fetch: upstream, fetchIpv4: upstream, now: () => clock, vpnPayload: async now => vpnProof(now, "connected"),
      importCodexCredentials: async () => ({ accessToken: "synthetic-access", refreshToken: "synthetic-refresh", idToken: null, accountId: "fixture", email: null, expiresAt: clock + 24 * HOUR }),
    })(bb);
  };
  await plugin(host.bb);
  let harness = host.harness;
  let service = harness.behavior.runService("hub");
  const stop = async () => { service.controller.abort(); await service.done; };
  cleanup.push(async () => { await stop(); await harness.lifecycle.dispose(); await rm(dir, { recursive: true, force: true }); });
  await harness.behavior.callRpc("account.add", { provider, label: "Synthetic subscription", priority: 0,
    source: provider === "codex" ? { kind: "import" } : { kind: "api-key", apiKey: "synthetic-key" } });
  /** As BB delivers the calls of the page, with the caller it states. */
  const call = async (method: Method, input: unknown, caller: Caller = { kind: "client" }) =>
    await handlers[method]!(accountPoolRpcContract[method].input.parse(input), { experimental_caller: caller }) as ModelAccessView;
  const cli = async (...argv: string[]) => await harness.behavior.runCli(argv);
  let keys = 0;
  const key = async (name: string) => {
    const output = path.join(dir, `key-${++keys}.token`);
    expect((await cli("client", "add", name, "--output", output)).exitCode).toBe(0);
    return (await readFile(output, "utf8")).trim();
  };
  const chat = async (threadId: string | null, projectId = "project-one") => {
    const env = await harness.behavior.resolveProviderEnv("acp-opencode-go",
      // BB sends a null chat as well, which the SDK type does not name.
      { threadId, projectId, hostId: "host-one" } as { threadId: string; projectId: string; hostId: string });
    return env.find(entry => entry.name === "OPENCODE_API_KEY")!.value as string;
  };
  const send = async (token: string, model: string | undefined, route = CHAT_PATH, method = "POST") => {
    const response = await harness.behavior.fetchHttp(method, route, {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      ...method === "POST" ? { body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: "user", content: "synthetic" }] }) } : {},
    });
    return { status: response.status, code: response.headers.get("x-bb-pool-error"), retryAfter: response.headers.get("retry-after"), body: await response.text() };
  };
  const limit = (models: string[]) => call("models.setOpen", { provider, models, expected: [] });
  const reload = async () => {
    await stop();
    harness = (await harness.lifecycle.reload(plugin)).harness;
    service = harness.behavior.runService("hub");
  };
  /** What the pool holds against its accounts. */
  const accounts = async () => (JSON.parse(JSON.stringify(await harness.behavior.callRpc("account.list", null))) as Account[]);
  const hold = () => { let release = () => {}; held = new Promise<void>(resolve => { release = resolve; }); return () => { held = undefined; release(); }; };
  const status = async () => await harness.behavior.callRpc("status.get", null) as { accounts: Array<{ inFlight: number; queuedRequests: number }> };
  return { config: (input: unknown) => harness.behavior.callRpc("config.set", input), hold, status, call, cli, key, chat, send, sent, limit, reload, accounts, advance: (ms: number) => { clock += ms; } };
}
const CLOSED = { status: 400, code: "POOL_MODEL_NOT_OPEN", retryAfter: null };

describe("OpenCode Go with one open model", () => {
  it("passes the open one and refuses every other before anything leaves the server", async () => {
    const f = await setup(), token = await f.chat("thread-one");
    await f.limit([FLASH]);
    expect((await f.send(token, FLASH)).status).toBe(200);
    expect(f.sent).toEqual([FLASH]);
    for (const model of ["deepseek-v4-pro", "glm-5.3", "mimo-v2.6-pro", "kimi-k3", "qwen-4-max", "minimax-m3", "step-4", `${FLASH}-free`, `${FLASH}-fast`]) {
      const refused = await f.send(token, model);
      expect(refused, model).toMatchObject(CLOSED);
      expect(refused.body).toContain(model);
      expect(refused.body).toContain("[POOL_MODEL_NOT_OPEN]");
      expect(JSON.parse(refused.body)).toMatchObject({ error: { type: "invalid_request_error", code: "POOL_MODEL_NOT_OPEN" } });
    }
    expect(await f.send(token, undefined)).toMatchObject(CLOSED);
    expect(f.sent).toEqual([FLASH]);
  });

  it("holds on every path of the provider, in the form its client reads, and leaves the catalog open", async () => {
    const f = await setup(), token = await f.chat("thread-one");
    await f.limit([FLASH]);
    for (const wire of ["chat/completions", "responses", "messages"]) expect(await f.send(token, "glm-5.3", `/opencode-go/v1/${wire}`), wire).toMatchObject(CLOSED);
    expect(JSON.parse((await f.send(token, "glm-5.3", "/opencode-go/v1/messages")).body)).toMatchObject({ type: "error", error: { type: "invalid_request_error", code: "POOL_MODEL_NOT_OPEN" } });
    expect(f.sent).toEqual([]);
    expect((await f.send(token, undefined, "/opencode-go/v1/models", "GET")).status).toBe(200);
  });

  it("leaves the account as it was: no pause, no error, no use", async () => {
    const f = await setup(), token = await f.chat("thread-one");
    await f.limit([FLASH]);
    const before = await f.accounts();
    for (let i = 0; i < 5; i++) expect(await f.send(token, "glm-5.3")).toMatchObject(CLOSED);
    expect(await f.accounts()).toEqual(before);
    expect((await f.send(token, FLASH)).status).toBe(200);
  });
});

const ROUTES: Partial<Record<PoolProvider, string>> = { claude: "/v1/messages", codex: "/v1/responses", kimi: "/kimi/v1/messages", zai: "/zai/v1/chat/completions",
  "opencode-go": CHAT_PATH, neuraldeep: "/neuraldeep/v1/chat/completions", grok: "/grok/v1/responses" };
it.each(OPEN_MODEL_PROVIDERS)("changes nothing for %s without a list, and holds a list for it", async provider => {
  const route = ROUTES[provider]!;
  const f = await setup(provider), token = await f.key("laptop");
  expect((await f.send(token, "synthetic-model", route)).status).toBe(200);
  await f.limit(["synthetic-open"]);
  expect(await f.send(token, "synthetic-model", route)).toMatchObject(CLOSED);
  expect((await f.send(token, "synthetic-open", route)).status).toBe(200);
  await f.call("models.setOpen", { provider, models: [], expected: ["synthetic-open"] });
  expect((await f.send(token, "synthetic-model", route)).status).toBe(200);
  expect(f.sent).toEqual(["synthetic-model", "synthetic-open", "synthetic-model"]);
});

it("sends nothing of Codex to an external pool while Codex is limited: that one gets requests unread", async () => {
  const f = await setup("codex");
  const relayed = () => f.send("not-a-token", "synthetic-model", "/remote-codex/v1/responses");
  expect((await relayed()).code).not.toBe("POOL_MODEL_NOT_OPEN");
  await f.limit(["synthetic-open"]);
  expect(await relayed()).toMatchObject(CLOSED);
  expect(f.sent).toEqual([]);
});

describe("the owner opens a refused model", () => {
  it("for one chat, until the time is over, also across a reload", async () => {
    const f = await setup(), one = await f.chat("thread-one"), two = await f.chat("thread-two");
    await f.limit([FLASH]);
    expect(await f.send(one, "glm-5.3")).toMatchObject(CLOSED);
    const seen = await f.call("models.access", null);
    expect(seen).toMatchObject({ refusals: [{ provider: "opencode-go", model: "glm-5.3", threadId: "thread-one", client: null, count: 1 }], titles: { "thread-one": "Chat thread-one" } });
    const pair = { provider: "opencode-go", model: "glm-5.3", threadId: "thread-one", client: null, projectId: null };
    await f.call("models.grant", { ...pair, hours: 4 });
    expect((await f.send(one, "glm-5.3")).status).toBe(200);
    expect(await f.send(one, "mimo-v2.6-pro")).toMatchObject(CLOSED);
    expect(await f.send(two, "glm-5.3")).toMatchObject(CLOSED);
    await f.reload();
    expect((await f.send(one, "glm-5.3")).status).toBe(200);
    expect(await f.send(two, "glm-5.3")).toMatchObject(CLOSED);
    f.advance(4 * HOUR);
    expect(await f.send(one, "glm-5.3")).toMatchObject(CLOSED);
    await f.call("models.grant", { ...pair, hours: 1 });
    expect((await f.send(one, "glm-5.3")).status).toBe(200);
    await f.call("models.revoke", pair);
    expect(await f.send(one, "glm-5.3")).toMatchObject(CLOSED);
  });

  it("and may close it again: what runs goes on, what still waits for a place is not sent", async () => {
    const f = await setup(), token = await f.chat("thread-one");
    await f.config({ maxConcurrentRequestsPerAccount: 1 });
    await f.limit([FLASH]);
    await f.send(token, "glm-5.3");
    const pair = { provider: "opencode-go", model: "glm-5.3", threadId: "thread-one", client: null, projectId: null };
    await f.call("models.grant", { ...pair, hours: 1 });
    const release = f.hold();
    const running = f.send(token, "glm-5.3");
    await vi.waitFor(() => expect(f.sent).toEqual(["glm-5.3"]));
    const waiting = f.send(token, "glm-5.3");
    try {
      await vi.waitFor(async () => expect((await f.status()).accounts[0]).toMatchObject({ queuedRequests: 1 }));
      await f.call("models.revoke", pair);
    } finally { release(); }
    expect((await running).status).toBe(200);
    expect(await waiting).toMatchObject(CLOSED);
    expect(f.sent).toEqual(["glm-5.3"]);
  });

  it("for one key when its client names no chat", async () => {
    const f = await setup(), laptop = await f.key("laptop"), other = await f.key("other");
    await f.limit([FLASH]);
    expect(await f.send(laptop, "glm-5.3")).toMatchObject(CLOSED);
    const { refusals } = await f.call("models.access", null);
    expect(refusals).toMatchObject([{ threadId: null, client: "external_laptop", model: "glm-5.3" }]);
    await f.call("models.grant", { provider: "opencode-go", model: "glm-5.3", threadId: null, client: "external_laptop", projectId: null, hours: 1 });
    expect((await f.send(laptop, "glm-5.3")).status).toBe(200);
    expect(await f.send(other, "glm-5.3")).toMatchObject(CLOSED);
    // A new key of the same name is another client.
    expect((await f.cli("client", "revoke", "laptop")).exitCode).toBe(0);
    expect(await f.send(await f.key("laptop"), "glm-5.3")).toMatchObject(CLOSED);
  });

  it("for one project when a machine sends a request without a chat", async () => {
    const f = await setup(), one = await f.chat(null), two = await f.chat(null, "project-two");
    await f.limit([FLASH]);
    for (const token of [one, two]) expect(await f.send(token, "glm-5.3")).toMatchObject(CLOSED);
    const { refusals, titles } = await f.call("models.access", null);
    expect(titles).toEqual({ "project-one": "Example project" });
    expect(refusals.map(row => [row.client, row.projectId]).sort()).toEqual([["host-one", "project-one"], ["host-one", "project-two"]]);
    await f.call("models.grant", { provider: "opencode-go", model: "glm-5.3", threadId: null, client: "host-one", projectId: "project-one", hours: 1 });
    expect((await f.send(one, "glm-5.3")).status).toBe(200);
    expect(await f.send(two, "glm-5.3")).toMatchObject(CLOSED);
  });

  it("on the page only: no plugin may, and the command shows but does not change", async () => {
    const f = await setup(), token = await f.chat("thread-one");
    await f.limit([FLASH]);
    await f.send(token, "glm-5.3");
    const pair = { provider: "opencode-go", model: "glm-5.3", threadId: "thread-one", client: null, projectId: null };
    for (const [method, input] of [["models.access", null], ["models.grant", { ...pair, hours: 1 }], ["models.revoke", pair], ["models.setOpen", { provider: "opencode-go", models: [], expected: [FLASH] }]] as const)
      await expect(f.call(method, input, { kind: "plugin", pluginId: "synthetic-plugin" }), method).rejects.toThrow(PoolManagementLocked);
    for (const argv of [["models", "grant", "glm-5.3"], ["models", "--allow", "glm-5.3"], ["config", "set", "openModels", "glm-5.3"]])
      expect((await f.cli(...argv)).exitCode, argv.join(" ")).not.toBe(0);
    expect(await f.send(token, "glm-5.3")).toMatchObject(CLOSED);

    await f.call("models.grant", { ...pair, hours: 1 });
    const shown = await f.cli("models", "--json");
    expect(shown.exitCode).toBe(0);
    expect(JSON.parse(shown.stdout!)).toEqual({ providers: [{ provider: "opencode-go", models: [FLASH] }], refusals: [],
      grants: [{ ...pair, grantedAt: expect.any(Number), expiresAt: expect.any(Number) }] });
    const text = (await f.cli("models")).stdout!;
    for (const part of [`opencode-go\t${FLASH}`, "glm-5.3\tthread-one\tuntil ", "Only the owner opens models"]) expect(text).toContain(part);
  });

  it("and the journal keeps which chat was given what, and for how long", async () => {
    const f = await setup(), token = await f.chat("thread-one");
    await f.limit([FLASH]);
    await f.send(token, "glm-5.3");
    const pair = { provider: "opencode-go", model: "glm-5.3", threadId: "thread-one", client: null, projectId: null };
    await f.call("models.grant", { ...pair, hours: 24 });
    await f.call("models.revoke", pair);
    const { entries } = JSON.parse((await f.cli("journal", "--json")).stdout!) as { entries: Array<{ action: string }> };
    expect(entries.filter(entry => entry.action.startsWith("models."))).toMatchObject([
      { action: "models.revoke", provider: "opencode-go", targetId: "thread-one", outcome: "ok", after: { model: "glm-5.3" } },
      { action: "models.grant", provider: "opencode-go", targetId: "thread-one", outcome: "ok", after: { model: "glm-5.3", grantHours: 24 } },
      { action: "models.open", provider: "opencode-go", outcome: "ok", before: { openModels: [] }, after: { openModels: [FLASH] } },
    ]);
  });
});
