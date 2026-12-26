import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAccountPoolPlugin } from "./server.js";
import { vpnProof } from "./vpn-test-fixture.js";
import type { Account } from "./contracts.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const OK = () => Response.json({ id: "synthetic-response", type: "message", content: [], usage: { input_tokens: 1, output_tokens: 1 } });

/** Two synthetic Claude accounts; A has the better priority. The upstream records which key it was called with. */
async function setup(answer: (request: Request, key: string) => Response | Promise<Response> = OK) {
  const dir = await mkdtemp(path.join(tmpdir(), "pool-model-rules-"));
  const host = createFakePluginHost({
    pluginId: "account-pool-balanced", dataDir: dir,
    sdk: {
      hosts: { list: async () => [makeHostResponse({ id: "host-one" })] },
      system: { providerStates: async () => ({ providers: [] }) },
      threads: {
        events: { list: async () => [] },
        get: async ({ threadId }) => ({ ...makeThreadResponse({ id: threadId, providerId: "claude-code", projectId: "project-one" }), environment: { hostId: "host-one" } }) as never,
      },
    },
  });
  const calls: string[] = [];
  const upstream: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const key = request.headers.get("x-api-key") ?? request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? "";
    calls.push(key);
    return answer(request, key);
  };
  await createAccountPoolPlugin({ fetch: upstream, fetchIpv4: upstream, vpnPayload: async now => vpnProof(now, "connected") })(host.bb);
  const service = host.harness.behavior.runService("hub");
  cleanup.push(async () => { service.controller.abort(); await service.done; await host.harness.lifecycle.dispose(); await rm(dir, { recursive: true, force: true }); });
  const call = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
  const add = async (apiKey: string, priority: number) =>
    await call("account.add", { provider: "claude", source: { kind: "api-key", apiKey }, label: apiKey, priority }) as Account;
  const a = await add("synthetic-key-a", 0);
  const b = await add("synthetic-key-b", 1);
  // Each conversation sticks to the account it started on, so every request here is its own conversation.
  let conversation = 0;
  const autopilotToken = async () => {
    const output = path.join(dir, "autopilot.token");
    const issued = await host.harness.behavior.runCli([
      "client", "add", "worker", "--output", output, "--project", "project-one", "--purpose", "autopilot",
    ]);
    expect(issued.exitCode).toBe(0);
    return (await readFile(output, "utf8")).trim();
  };
  const send = async (model: string, threadId = `thread-${++conversation}`, clientToken?: string, signal?: AbortSignal) => {
    const env = clientToken === undefined
      ? await host.harness.behavior.resolveProviderEnv("claude-code", { threadId, projectId: "project-one", hostId: "host-one" })
      : [];
    const token = clientToken ?? env.find(entry => entry.name === "ANTHROPIC_AUTH_TOKEN")!.value as string;
    return host.harness.behavior.fetchHttp("POST", "/v1/messages", {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    signal,
    body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: "user", content: "synthetic" }] }),
    });
  };
  return { call, a, b, calls, send, autopilotToken };
}

it("keeps today's choice for a model without a rule", async () => {
  const { a, calls, send } = await setup();
  expect((await send("model-plain")).status).toBe(200);
  expect(calls).toEqual(["synthetic-key-a"]);
  expect(a.id).toBeTruthy();
});

it("sends a pinned model to its account although another has the better priority and is the current one", async () => {
  const { call, b, calls, send } = await setup();
  expect((await send("model-other")).status).toBe(200);
  expect(calls).toEqual(["synthetic-key-a"]);
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-pinned*", mode: "pin" }] });
  expect((await send("model-pinned-large")).status).toBe(200);
  expect(calls).toEqual(["synthetic-key-a", "synthetic-key-b"]);
});

it("only applies a strict pin to autopilot after the pinned account opts in", async () => {
  const { call, a, b, calls, send, autopilotToken } = await setup();
  const token = await autopilotToken();
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-pinned", mode: "pin" }] });

  const refused = await send("model-pinned", undefined, token);
  expect(refused.status).toBe(403);
  expect(refused.headers.get("x-bb-pool-error")).toBe("POOL_ACCOUNT_POLICY");
  expect(await refused.text()).not.toContain(b.label);
  expect(calls).toEqual([]);

  await call("account.setAutopilotAllowed", { accountId: a.id, allowed: true, expectedAllowed: false });
  const automatic = await send("model-pinned", undefined, token);
  expect(automatic.status).toBe(200);
  await automatic.text();
  const manual = await send("model-pinned");
  expect(manual.status).toBe(200);
  await manual.text();
  expect(calls).toEqual(["synthetic-key-a", "synthetic-key-b"]);

  await call("account.setAutopilotAllowed", { accountId: b.id, allowed: true, expectedAllowed: false });
  const pinned = await send("model-pinned", undefined, token);
  expect(pinned.status).toBe(200);
  await pinned.text();
  expect(calls).toEqual(["synthetic-key-a", "synthetic-key-b", "synthetic-key-b"]);
});

it("keeps a denied model off the account", async () => {
  const { call, a, calls, send } = await setup();
  await call("account.setModelRules", { accountId: a.id, modelRules: [{ pattern: "model-denied", mode: "deny" }] });
  expect((await send("model-denied")).status).toBe(200);
  expect(calls).toEqual(["synthetic-key-b"]);
});

it("tells the caller the pinned account cannot serve instead of using another account", async () => {
  const { call, b, calls, send } = await setup();
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-pinned", mode: "pin" }] });
  await call("account.disable", { id: b.id });
  const response = await send("model-pinned");
  expect(response.status).toBe(429);
  expect(response.headers.get("x-bb-pool-error")).toBe("POOL_MODEL_PINNED_UNAVAILABLE");
  expect(await response.text()).toContain("model-pinned");
  expect(calls).toEqual([]);
});

it("tells an issued key why and until when, but not whose account it is", async () => {
  const { call, b, calls, send, autopilotToken } = await setup();
  await call("account.setAutopilotAllowed", { accountId: b.id, allowed: true, expectedAllowed: false });
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-pinned", mode: "pin" }] });
  await call("account.disable", { id: b.id });
  expect(await (await send("model-pinned")).text()).toContain(b.label);
  const response = await send("model-pinned", undefined, await autopilotToken());
  expect([response.status, response.headers.get("x-bb-pool-error")]).toEqual([429, "POOL_MODEL_PINNED_UNAVAILABLE"]);
  const text = await response.text();
  expect(text).toContain("отключён / disabled");
  expect(text).not.toContain(b.label);
  expect(calls).toEqual([]);
});

it("lets the other accounts take over when the rule allows a fallback", async () => {
  const { call, b, calls, send } = await setup();
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-pinned", mode: "pin", fallback: true }] });
  await call("account.disable", { id: b.id });
  expect((await send("model-pinned")).status).toBe(200);
  expect(calls).toEqual(["synthetic-key-a"]);
});

it("keeps a rule on an account outside the caller's project off the request and out of the response", async () => {
  const { call, a, b, calls, send } = await setup();
  await call("account.setProjects", { accountId: b.id, projects: { onlySelected: true, rules: [{ projectId: "project-two", role: "primary" }] } });
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-foreign", mode: "pin" }] });
  const served = await send("model-foreign");
  expect(served.status).toBe(200);
  await served.text();
  expect(calls).toEqual(["synthetic-key-a"]);
  // With nothing left for this project the refusal is the pool's own; the other project's account stays unnamed.
  await call("account.disable", { id: a.id });
  const refused = await send("model-foreign");
  const text = await refused.text();
  expect([403, 503]).toContain(refused.status);
  expect(refused.headers.get("x-bb-pool-error")).not.toBe("POOL_MODEL_PINNED_UNAVAILABLE");
  expect(text).not.toContain("synthetic-key-b");
  expect(calls).toEqual(["synthetic-key-a"]);
});

it("re-checks the rules before sending a request that waited for its account", async () => {
  let release!: () => void;
  let held = true;
  const { call, a, calls, send } = await setup((_request, key) => {
    if (key !== "synthetic-key-a" || !held) return OK();
    held = false;
    return new Promise<Response>(resolve => { release = () => resolve(OK()); });
  });
  await call("config.set", { maxConcurrentRequestsPerAccount: 1 });
  await call("account.setModelRules", { accountId: a.id, modelRules: [{ pattern: "model-wait", mode: "pin" }] });
  const load = async () => {
    const status = await call("status.get", null) as { accounts: Array<{ id: string; inFlight: number; queuedRequests: number }> };
    return status.accounts.find(account => account.id === a.id);
  };
  const first = send("model-wait");
  await expect.poll(async () => (await load())?.inFlight, { timeout: 5000 }).toBe(1);
  const second = send("model-wait");
  // The second request has chosen the pinned account and now waits for it.
  await expect.poll(async () => (await load())?.queuedRequests, { timeout: 5000 }).toBe(1);
  // The operator denies the model on the pinned account while the second request is still waiting for it.
  await call("account.setModelRules", { accountId: a.id, modelRules: [{ pattern: "model-wait", mode: "deny" }] });
  release();
  const firstResponse = await first;
  expect(firstResponse.status).toBe(200);
  await firstResponse.text();
  const secondResponse = await second;
  expect(secondResponse.status).toBe(200);
  await secondResponse.text();
  expect(calls).toEqual(["synthetic-key-a", "synthetic-key-b"]);
});

it("names the model in a refusal only when it is shaped like a model id", async () => {
  const { call, b, send } = await setup();
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "evil-model*", mode: "pin" }] });
  await call("account.disable", { id: b.id });
  const response = await send("evil-model <b>injected</b>");
  expect(response.status).toBe(429);
  const text = await response.text();
  expect(text).not.toContain("<b>injected</b>");
  expect(text).toContain("This model");
  const plain = await send("evil-model");
  expect(await plain.text()).toContain("Model evil-model");
});

const LIMITED = () => Response.json({ type: "error", error: { type: "rate_limit_error", message: "synthetic limit" } }, { status: 429, headers: { "anthropic-ratelimit-unified-5h-status": "rejected" } });

it.each([
  ["deny", [{ pattern: "model-choice", mode: "deny" }]],
  ["allow", [{ pattern: "model-other", mode: "allow" }]],
] as const)("refuses a manual choice that a %s rule keeps off the model instead of switching accounts", async (_mode, modelRules) => {
  const { call, a, calls, send } = await setup();
  await call("account.setModelRules", { accountId: a.id, modelRules });
  await call("thread.switchAccount", { threadId: "thread-manual", accountId: a.id });
  const response = await send("model-choice", "thread-manual");
  expect(response.status).toBe(409);
  expect(response.headers.get("x-bb-pool-error")).toBe("POOL_MODEL_RULE_CONFLICT");
  expect(await response.text()).toContain("model-choice");
  expect(calls).toEqual([]);
});

it.each([false, true])("refuses a manual choice that a pin (fallback %s) gives to another account instead of switching accounts", async fallback => {
  const { call, a, b, calls, send } = await setup();
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-choice", mode: "pin", fallback }] });
  await call("thread.switchAccount", { threadId: "thread-manual", accountId: a.id });
  const response = await send("model-choice", "thread-manual");
  expect(response.status).toBe(409);
  expect(response.headers.get("x-bb-pool-error")).toBe("POOL_MODEL_RULE_CONFLICT");
  const text = await response.text();
  expect(text).not.toContain("synthetic-key-b");
  expect(calls).toEqual([]);
});

it("keeps a manual choice the rules leave alone", async () => {
  const { call, a, b, calls, send } = await setup();
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-choice", mode: "deny" }] });
  await call("thread.switchAccount", { threadId: "thread-manual", accountId: a.id });
  const response = await send("model-choice", "thread-manual");
  expect(response.status).toBe(200);
  await response.text();
  expect(calls).toEqual(["synthetic-key-a"]);
});

it.each([
  ["refused", LIMITED],
  ["asked to wait", () => Response.json({ type: "error", error: { type: "rate_limit_error", message: "synthetic busy" } }, { status: 429, headers: { "retry-after": "120" } })],
] as const)("lets the fallback take over after the pinned account is %s by the provider", async (_case, answer) => {
  const { call, b, calls, send } = await setup((_request, key) => key === "synthetic-key-b" ? answer() : OK());
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-pinned", mode: "pin", fallback: true }] });
  const response = await send("model-pinned");
  expect(response.status).toBe(200);
  await response.text();
  expect(calls).toEqual(["synthetic-key-b", "synthetic-key-a"]);
});

it("sees an already-held pin as unavailable to a fresh request with a ready fallback", async () => {
  const { call, b, calls, send } = await setup((_request, key) => key === "synthetic-key-b"
    ? Response.json({ error: "synthetic busy" }, { status: 429, headers: { "retry-after": "120" } })
    : OK());
  await call("account.setModelRules", { accountId: b.id, modelRules: [
    { pattern: "model-hold", mode: "pin" },
    { pattern: "model-pinned", mode: "pin", fallback: true },
  ] });
  const hold = await send("model-hold");
  expect(hold.status).toBe(429);
  await hold.text();
  const response = await send("model-pinned", undefined, undefined, AbortSignal.timeout(1500));
  expect(response.status).toBe(200);
  await response.text();
  expect(calls).toEqual(["synthetic-key-b", "synthetic-key-a"]);
});

it("reports the exhausted pool, not the pin, when the pinned account and its fallback are both out of quota", async () => {
  const { call, b, calls, send } = await setup(LIMITED);
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-pinned", mode: "pin", fallback: true }] });
  const response = await send("model-pinned");
  const text = await response.text();
  expect(response.status).toBe(403);
  expect(response.headers.get("x-bb-pool-error")).not.toBe("POOL_MODEL_PINNED_UNAVAILABLE");
  expect(text).not.toContain("no other account may serve it");
  expect(calls).toEqual(["synthetic-key-b", "synthetic-key-a"]);
});

it("still answers with the pin when a strict pin's account is refused by the provider", async () => {
  const { call, b, calls, send } = await setup((_request, key) => key === "synthetic-key-b" ? LIMITED() : OK());
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-pinned", mode: "pin" }] });
  const response = await send("model-pinned");
  expect(response.status).toBe(429);
  expect(response.headers.get("x-bb-pool-error")).toBe("POOL_MODEL_PINNED_UNAVAILABLE");
  await response.text();
  expect(calls).toEqual(["synthetic-key-b"]);
});

it("still names the pinned account when the fallback is allowed but nobody can take over", async () => {
  const { call, a, b, calls, send } = await setup((_request, key) => key === "synthetic-key-b" ? LIMITED() : OK());
  await call("account.disable", { id: a.id });
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "model-pinned", mode: "pin", fallback: true }] });
  const response = await send("model-pinned");
  expect(response.status).toBe(429);
  expect(response.headers.get("x-bb-pool-error")).toBe("POOL_MODEL_PINNED_UNAVAILABLE");
  await response.text();
  expect(calls).toEqual(["synthetic-key-b"]);
});

it("applies rules to a model id that names a provider and a tag", async () => {
  const { call, b, calls, send } = await setup();
  await call("account.setModelRules", { accountId: b.id, modelRules: [{ pattern: "openai/gpt-5*", mode: "pin" }] });
  const response = await send("openai/gpt-5:high");
  expect(response.status).toBe(200);
  await response.text();
  expect(calls).toEqual(["synthetic-key-b"]);
});

it("refuses rules on an account whose provider does not show the pool its model", async () => {
  const { call } = await setup();
  const devin = await call("account.add", { provider: "devin", source: { kind: "api-key", apiKey: "synthetic-devin" }, label: "synthetic-devin", priority: 0 }) as Account;
  await expect(call("account.setModelRules", { accountId: devin.id, modelRules: [{ pattern: "model", mode: "deny" }] })).rejects.toThrow("not supported");
  await call("account.setModelRules", { accountId: devin.id, modelRules: [] });
});

it("clears the last model rule and accepts a subsequent save with null or empty expected baseline", async () => {
  const { call, a } = await setup();
  const first = [{ pattern: "claude-sonnet-4*", mode: "pin" as const }];
  const saved = await call("account.setModelRules", { accountId: a.id, modelRules: first, expectedModelRules: null }) as { account: Account };
  expect(saved.account.modelRules).toEqual(first);
  const cleared = await call("account.setModelRules", { accountId: a.id, modelRules: [], expectedModelRules: first }) as { account: Account };
  expect(cleared.account.modelRules).toBeUndefined();
  const second = [{ pattern: "claude-haiku-4*", mode: "deny" as const }];
  const readded = await call("account.setModelRules", { accountId: a.id, modelRules: second, expectedModelRules: null }) as { account: Account };
  expect(readded.account.modelRules).toEqual(second);
  await expect(call("account.setModelRules", { accountId: a.id, modelRules: [], expectedModelRules: first })).rejects.toThrow("Model rules changed");
});
