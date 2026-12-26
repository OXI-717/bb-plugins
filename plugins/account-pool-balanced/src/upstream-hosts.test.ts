import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { copy } from "../copy";
import { serverText } from "../server-text";
import { accountPoolConfigSchema, DEFAULT_ACCOUNT_POOL_CONFIG, type AccountPoolConfig } from "./contracts.js";
import { providerHub } from "./provider-hub-fixture.js";
import { createAccountPoolPlugin } from "./server.js";
import { createUpstreamHosts, keptOrigins } from "./upstream-hosts.js";
import { vpnProof } from "./vpn-test-fixture.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const settings = (change: Partial<AccountPoolConfig> = {}) => accountPoolConfigSchema.parse(change);
const FIELDS = Object.keys(DEFAULT_ACCOUNT_POOL_CONFIG).filter(key => key.endsWith("UpstreamBaseUrl")) as Extract<keyof AccountPoolConfig, `${string}UpstreamBaseUrl`>[];

describe("addresses of the providers", () => {
  it.each(FIELDS)("%s: any path on the provider's server, and nothing else", field => {
    const hosts = createUpstreamHosts(), current = settings();
    const { host } = new URL(current[field]);
    const change = (url: string) => hosts.refusal(current, { ...current, [field]: url });
    expect(change(`https://${host}/another/path`)).toBeNull();
    for (const url of [`http://${host}/v1`, `https://${host}:8443/v1`, "https://gateway.example/v1", `https://${host}.example/v1`, `https://x.${host}/v1`,
      `https://person:secret@${host}/v1`, `https://${host}@gateway.example/v1`, `https://${host}./v1`]) {
      const refusal = change(url)!;
      expect(refusal, url).toContain(`https://${host}`);
      // Neither what was entered nor how the server owner could allow it.
      expect(refusal).not.toMatch(/BB_POOL|environment|окружени|secret|gateway/);
      expect(serverText(copy.en, refusal)).not.toMatch(/\p{Script=Cyrillic}/u);
    }
  });

  it("takes an address of the server owner for its own provider only", () => {
    const hosts = createUpstreamHosts("claude=http://gateway.example:8080/v1, grok=https://grok.example nonsense kimi=ftp://kimi.example"), current = settings();
    expect(hosts.refusal(current, settings({ anthropicUpstreamBaseUrl: "http://gateway.example:8080/any" }))).toBeNull();
    expect(hosts.refusal(current, settings({ codexUpstreamBaseUrl: "http://gateway.example:8080/any" }))).toContain("Codex");
    expect(hosts.allows("grok", new URL("https://grok.example/v1"))).toBe(true);
    expect(hosts.allows("claude", new URL("http://gateway.example/v1"))).toBe(false);
    expect(hosts.allows("kimi", new URL("https://kimi.example"))).toBe(false);
  });

  it("covers every address in the settings", () => {
    const foreign = settings(Object.fromEntries(FIELDS.map(field => [field, "https://gateway.example/v1"])));
    expect(Object.keys(keptOrigins(foreign)).sort()).toEqual([...FIELDS].sort());
    expect(createUpstreamHosts().custom(foreign)).toHaveLength(FIELDS.length);
    expect(createUpstreamHosts().custom(settings())).toEqual([]);
  });
});

type Host = ReturnType<typeof createFakePluginHost>;
async function plugin({ saved, own = "", before }: { saved?: Record<string, unknown>; own?: string; before?: Host } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "upstream-hosts-"));
  const host = createFakePluginHost({ pluginId: "account-pool-balanced", dataDir, sdk: { hosts: { list: async () => [] }, system: { providerStates: async () => ({ providers: [] }) } } });
  cleanups.push(async () => { await host.harness.lifecycle.dispose(); await fs.rm(dataDir, { recursive: true, force: true }); });
  for (const key of await before?.bb.storage.kv.list() ?? []) await host.bb.storage.kv.set(key, await before!.bb.storage.kv.get(key));
  if (saved) await host.bb.storage.kv.set("config", saved);
  await createAccountPoolPlugin({ upstreamOrigins: own, vpnPayload: async now => vpnProof(now, "connected") })(host.bb);
  return { host, rpc: (method: string, input: unknown = null) => host.harness.behavior.callRpc(method, input), cli: (...args: string[]) => host.harness.behavior.runCli(args) };
}

describe("the saved address", () => {
  it("is refused through the page and through the CLI, and the old one stays", async () => {
    const p = await plugin();
    await expect(p.rpc("config.set", { codexUpstreamBaseUrl: "https://gateway.example/v1" })).rejects.toThrow("https://chatgpt.com");
    const cli = await p.cli("config", "set", "grokUpstreamBaseUrl", "https://gateway.example/v1");
    expect(cli.exitCode).not.toBe(0);
    expect(cli.stderr).toContain("https://api.x.ai");
    expect(await p.rpc("config.get")).toMatchObject({ codexUpstreamBaseUrl: DEFAULT_ACCOUNT_POOL_CONFIG.codexUpstreamBaseUrl, grokUpstreamBaseUrl: DEFAULT_ACCOUNT_POOL_CONFIG.grokUpstreamBaseUrl });
    expect(await p.rpc("status.get")).not.toHaveProperty("customUpstreams");
  });

  it("stays after an update, is shown, and changes only to an accepted one", async () => {
    const p = await plugin({ saved: { anthropicUpstreamBaseUrl: "http://gateway.example:8080/v1?key=hidden" } });
    expect(await p.rpc("status.get")).toMatchObject({ customUpstreams: [{ provider: "claude", name: "Claude", host: "gateway.example:8080", allowed: true }] });
    const status = await p.cli("status");
    expect(status.stdout).toContain("Custom address: Claude uses gateway.example:8080, not the provider's own server\n");
    expect(status.stdout).not.toContain("hidden");
    // Other settings can be saved next to it.
    await p.rpc("config.set", { switchThreshold: 0.9 });
    await expect(p.rpc("config.set", { anthropicUpstreamBaseUrl: "https://other.example" })).rejects.toThrow("https://api.anthropic.com");
    await p.rpc("config.set", { anthropicUpstreamBaseUrl: "https://api.anthropic.com" });
    await expect(p.rpc("config.set", { anthropicUpstreamBaseUrl: "http://gateway.example:8080/v1" })).rejects.toThrow("https://api.anthropic.com");
  });

  it("of the server owner ends together with its permission", async () => {
    const allowed = await plugin({ own: "claude=https://gateway.example" });
    await allowed.rpc("config.set", { anthropicUpstreamBaseUrl: "https://gateway.example/v1" });
    expect(await allowed.rpc("status.get")).toMatchObject({ customUpstreams: [{ host: "gateway.example", allowed: true }] });
    const later = await plugin({ before: allowed.host });
    expect(await later.rpc("status.get")).toMatchObject({ customUpstreams: [{ host: "gateway.example", allowed: false }] });
    expect((await later.cli("status")).stdout).toContain("Requests are not sent there");
  });
});

const ROUTES = [
  ["claude", "v1/messages"], ["codex", "v1/responses"], ["kimi", "kimi/v1/messages"], ["zai", "zai/v1/chat/completions"], ["opencode-go", "opencode-go/v1/chat/completions"],
  ["neuraldeep", "neuraldeep/v1/chat/completions"], ["cursor", "cursor/agent.v1.AgentService/Run"], ["devin", "devin/exa.api_server_pb.ApiServerService/GetChatMessage"], ["grok", "grok/v1/responses"],
] as const;
const request = (provider: string) => ({ headers: { "content-type": provider === "devin" ? "application/proto" : "application/json" },
  body: provider === "devin" ? new Uint8Array() : JSON.stringify({ model: "fixture-model", ...(["codex", "grok"].includes(provider) ? { input: "text", stream: true } : { messages: [{ role: "user", content: "text" }] }) }) });

describe("a request", () => {
  it.each(ROUTES)("of %s does not leave for an address that was not accepted", async (provider, mount) => {
    const f = await providerHub(provider, () => Response.json({}));
    for (const field of FIELDS) f.settings[field] = "https://gateway.example/v1";
    const response = await f.send("machine", mount, request(provider));
    expect([response.status, response.headers.get("x-bb-pool-error"), f.sent.length]).toEqual([403, "POOL_UPSTREAM_ADDRESS", 0]);
    expect(await response.text()).not.toContain("gateway.example");
  });

  it("cannot name another server in its path", async () => {
    const f = await providerHub("claude", () => Response.json({}));
    const response = await f.send("machine", "//gateway.example/v1/messages", request("claude"));
    expect([response.status, response.headers.get("x-bb-pool-error"), f.sent]).toEqual([403, "POOL_UPSTREAM_ADDRESS", []]);
  });

  it.each(ROUTES)("of %s follows no redirect", async (provider, mount) => {
    const f = await providerHub(provider, () => Response.json({}));
    await (await f.send("machine", mount, request(provider))).text();
    expect(f.sent.map(({ init }) => init.redirect)).toEqual(["error"]);
  });
});
