import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AccountPoolHub } from "./hub.js";
import { EXECUTOR } from "./native-owner-test-fixture.js";
import { createAccountPoolPlugin } from "./server.js";
import { vpnProof } from "./vpn-test-fixture.js";

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

/** The hub of the running version and everything it is made of: the stores, the journal, the native sessions. */
const parts = new Map<string, WeakRef<object>>();
const start = AccountPoolHub.prototype.start;
AccountPoolHub.prototype.start = function (this: AccountPoolHub, signal) {
  parts.set("hub", new WeakRef(this));
  const { options } = this as unknown as { options: Record<string, unknown> };
  for (const [name, part] of Object.entries(options)) {
    if (part && typeof part === "object" && ![Object.prototype, Array.prototype].includes(Object.getPrototypeOf(part))) parts.set(name, new WeakRef(part));
  }
  return start.call(this, signal);
};
const alive = () => [...parts].filter(([, part]) => part.deref()).map(([name]) => name);

/** BB runs a service in a context that names its registration. Whatever is opened there keeps that context. */
const serviceContext = new AsyncLocalStorage<object>();
/** Connections of BB that were opened for a call of a service and stay in use after the plugin is gone. */
const connections: AsyncResource[] = [];

const event = (type: string, extra: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`;
/** Ends the answer that the provider keeps open during the update. */
let finish = () => {};
const provider = http.createServer((request, response) => {
  request.resume().on("end", () => {
    response.setHeader("content-type", "text/event-stream");
    response.write(event("message_start", { message: { id: "m", model: "claude-sonnet-5-6", usage: { input_tokens: 1, output_tokens: 1 } } }));
    const stop = () => { response.end(event("message_stop")); };
    if (request.headers["x-claude-code-session-id"] === "long") finish = stop; else stop();
  });
});
let url = "";
beforeAll(async () => {
  await new Promise<void>(resolve => { provider.listen(0, "127.0.0.1", resolve); });
  url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
});
afterAll(() => { provider.closeAllConnections(); provider.close(); });

/** One version of the plugin from its start to its unloading. Nothing of it is returned. */
async function version(): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "released-version-"));
  const host = createFakePluginHost({ pluginId: "account-pool", dataDir, sdk: {
    hosts: {
      list: async () => [makeHostResponse({ id: "host-one" })],
      get: async ({ hostId }) => makeHostResponse({ id: hostId }),
    },
    system: { providerStates: async () => ({ providers: [] }) },
    plugins: { list: async () => ({ plugins: [{ id: "account-pool", enabled: true }] }) as never },
  } });
  // A failed chat whose last turn BB does not show: the search for refused turns holds its place and waits for its next try.
  let searches = 0;
  host.harness.sdk.stub("threads.list", (async () => [{ ...makeThreadResponse({ id: "refused", projectId: "project-one", providerId: "acp-agy", status: "error" }),
    environmentHostId: "host-one" }]) as never);
  host.harness.sdk.stub("threads.events.list", (async () => { searches++; throw new Error("BB does not answer"); }) as never);
  const register = host.bb.background.service.bind(host.bb.background);
  host.bb.background.service = (name, service) => {
    const record = { name, start: service.start.bind(service) };
    register(name, { start: signal => serviceContext.run({ service: { record } }, () => {
      connections.push(new AsyncResource("connection"));
      return record.start(signal);
    }) });
  };
  await host.bb.storage.kv.set("config", { anthropicUpstreamBaseUrl: url });
  await createAccountPoolPlugin({ vpnPayload: async (...args: unknown[]) => vpnProof(args[0] as never, "connected"),
    usageUrl: "data:application/json,{}", upstreamOrigins: `claude=${url}` })(host.bb);
  const { behavior, lifecycle } = host.harness;
  await behavior.callRpc("account.add", { provider: "claude", source: { kind: "api-key", apiKey: "sk-synthetic" }, label: null, priority: 100 });
  const services = ["hub", "network-policy", "lost-turn-recovery", "network-retry-recovery", "refused-turn-recovery", "native-quota", "egress-retention", "browser-exit"]
    .map(name => behavior.runService(name));
  // Not expect.poll: vitest keeps its callback, and with it this host, until the end of the test.
  while (!JSON.parse((await behavior.runCli(["status", "--json"])).stdout!).accepting) await new Promise(resolve => { setTimeout(resolve, 20); });
  const env = await behavior.resolveProviderEnv("claude-code", { threadId: "thread-one", projectId: "project-one", hostId: "host-one" });
  const key = env.find(entry => entry.name === "ANTHROPIC_AUTH_TOKEN")!.value;
  const send = async (session: string) => {
    const response = await behavior.fetchHttp("POST", "/v1/messages", {
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "anthropic-version": "2023-06-01", "x-claude-code-session-id": session },
      body: JSON.stringify({ model: "claude-sonnet-5-6", max_tokens: 5, stream: true, messages: [{ role: "user", content: "hello" }] }),
    });
    expect(response.status).toBe(200);
    return response;
  };
  for (let index = 0; index < 5; index++) expect(await (await send("short")).text()).toContain("message_stop");
  const running = await send("long");
  expect(alive()).toEqual(expect.arrayContaining(["hub", "accounts", "quotas", "affinity"]));
  // The change of a native account reaches the same search through its listener.
  const cli = async (...args: string[]) => expect((await behavior.runCli(args)).exitCode).toBe(0);
  await cli("native", "configure", JSON.stringify(EXECUTOR));
  await cli("native", "mode", "managed");
  await cli("account", "disable", EXECUTOR.accountId);
  const before = searches;
  await cli("account", "enable", EXECUTOR.accountId);
  while (searches === before) await new Promise(resolve => { setTimeout(resolve, 20); });
  for (const service of services) service.controller.abort();
  await Promise.all(services.map(service => service.done));
  await lifecycle.dispose();
  finish();
  expect(await running.text()).toContain("message_stop");
  await fs.rm(dataDir, { recursive: true, force: true });
}

it("leaves nothing of an unloaded version in memory", async () => {
  await version();
  expect(connections).toHaveLength(8);
  // Finalizers let go of some objects only in the next round. A look at a weak reference in between would hold its target.
  for (let round = 0; round < 6; round++) {
    await new Promise(resolve => { setTimeout(resolve, 10); });
    collectGarbage();
  }
  expect(alive()).toEqual([]);
}, 30_000);

it("is built into text that the engine keeps at one byte per character", async () => {
  const built = await build({ entryPoints: [path.join(import.meta.dirname, "server.ts")], bundle: true, write: false, minify: true,
    platform: "node", format: "esm", target: "node22", external: ["better-sqlite3", "@get-bb/plugin-sdk"], logLevel: "error" });
  expect(built.outputFiles[0]!.text.match(/[^\u0000-\u00ff]+/g)).toBeNull();
}, 30_000);
