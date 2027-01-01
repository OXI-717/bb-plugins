import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  makeHostResponse,
} from "@get-bb/plugin-sdk/testing";
import { randomUUID } from "node:crypto";
import { pooledRoutes } from "./catalog";
import plugin from "./server";
import { z } from "zod";
import { catalogOutput, pickerOutput } from "./contract";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
});
async function setup(remoteCodex?: { pin: { hostId: string; projectId: string }; configured: boolean },
  subscription?: { state: string; accounts: { provider: string; enabled: boolean }[] }) {
  const fake = createFakePluginHost({ pluginId: "model-connections" });
  cleanups.push(() => fake.harness.lifecycle.dispose());
  const { harness } = fake;
  let pooled = true;
  let bypassed = false;
  harness.sdk.stub("hosts.list", async () => [
    makeHostResponse({ id: "host-one", name: "Test machine" }),
  ]);
  harness.sdk.stub("threads.get", async () =>
    makeThreadResponse({
      id: "thread-one",
      projectId: "project-one",
      environmentId: "environment-one",
      providerId: "codex",
      status: "active",
    }),
  );
  harness.sdk.stub("environments.get", async () => ({
    id: "environment-one",
    hostId: "host-one",
  }));
  harness.sdk.stub("providers.list", async () => [
    {
      id: "codex",
      displayName: "Codex",
      available: true,
      logoUrl: null,
      icon: { glyph: "Bot" },
    },
    {
      id: "pi",
      displayName: "Pi",
      available: true,
      logoUrl: null,
      icon: { glyph: "Bot" },
    },
  ]);
  harness.sdk.stub("system.providerStates", async () => ({
    providers: [
      { providerId: "codex", status: "ready" },
      { providerId: "pi", status: "not_installed" },
    ],
  }));
  harness.sdk.stub("plugins.callRpc", async (...raw: unknown[]) => {
    const args = z
      .object({
        pluginId: z.literal("account-pool-balanced"),
        method: z.enum(["thread.account", "status.get"]),
        outputSchema: z.custom<z.ZodType>(),
      })
      .parse(raw[0]);
    // Like the SDK, check the answer against the caller's schema.
    if (args.method === "thread.account")
      return args.outputSchema.parse({ state: bypassed ? "bypassed" : "unobserved" });
    return args.outputSchema.parse({
      routing: {
        codex: pooled,
        claude: true,
        cursor: true,
        devin: true,
        kimi: true,
        zai: true,
        "opencode-go": true,
      },
      accounts: subscription?.accounts ?? (remoteCodex ? [] : [{ provider: "codex", enabled: true }]),
      remoteCodex,
      ...(subscription ? { remoteSubscription: { state: subscription.state, url: null } } : {}),
    });
  });
  harness.sdk.stub("threads.update", async () => ({ ok: true }));
  harness.sdk.stub("threads.spawn", async () =>
    makeThreadResponse({ id: "thread-created" }),
  );
  await plugin(fake.bb);
  return {
    ...fake,
    setPooled: (value: boolean) => {
      pooled = value;
    },
    setBypassed: (value: boolean) => {
      bypassed = value;
    },
  };
}
const apply = {
  threadId: "thread-one",
  providerId: "codex",
  model: "model-one",
  reasoningLevel: "medium",
  expectedGroup: "pool",
};
const create = () => ({
  requestId: randomUUID(),
  expectedProviderId: "codex",
  expectedGroup: "pool",
  sourceThreadId: "thread-one",
  request: {
    projectId: "project-one",
    providerId: "codex",
    model: "model-one",
    reasoningLevel: "medium",
    permissionMode: "auto",
    executionInputSources: {
      providerId: "explicit",
      model: "explicit",
      reasoningLevel: "explicit",
    },
    environment: { type: "reuse", environmentId: "environment-one" },
    input: [{ type: "text", text: "Continue the work", mentions: [] }],
  },
});
describe("model connections RPC", () => {
  it("recognizes an external Codex route without a local account and checks the project again on create", async () => {
    const pin = { hostId: "host-one", projectId: "project-one" };
    const f = await setup({ pin, configured: true });
    f.setBypassed(true);
    f.setPooled(false);
    const result = catalogOutput.parse(await f.harness.behavior.callRpc("catalog", { threadId: "thread-one" }));
    expect(result.connections.find(row => row.id === "codex")).toMatchObject({
      group: "pool", selectable: true, detail: "Внешний пул Codex",
    });
    const input = create();
    input.request.projectId = "other";
    await expect(f.harness.behavior.callRpc("create", input)).rejects.toThrow("Подключение изменилось");
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });
  it.each([
    ["current pool", null, []],
    ["pool without NeuralDeep", "neuraldeep", [["acp-opencode-neuraldeep", "routeDisabled"]]],
    ["pool without Antigravity", "agy", [["acp-agy", "routeDisabled"]]],
  ])(
    "keeps every pooled route through the check of the pool answer: %s", async (_name, missing, expected) => {
      const f = await setup();
      const ids = Object.keys(pooledRoutes);
      const keys = [...new Set(Object.values(pooledRoutes))].filter((key) => key !== missing);
      f.harness.sdk.stub("providers.list", async () =>
        ids.map((id) => ({ id, displayName: id, available: true, logoUrl: null, icon: { glyph: "Bot" } })));
      f.harness.sdk.stub("system.providerStates", async () => ({
        providers: ids.map((providerId) => ({ providerId, status: "ready" })),
      }));
      f.harness.sdk.stub("plugins.callRpc", async (raw: unknown) => {
        const { method, outputSchema } = z
          .object({ method: z.string(), outputSchema: z.custom<z.ZodType>() }).parse(raw);
        return outputSchema.parse(method === "thread.account" ? { state: "unobserved" } : {
          routing: Object.fromEntries(keys.map((key) => [key, true])),
          // The pool does not report Antigravity accounts to other plugins.
          accounts: keys.filter((key) => key !== "agy").map((provider) => ({ provider, enabled: true })),
        });
      });
      const { connections } = catalogOutput.parse(await f.harness.behavior.callRpc("catalog", { threadId: "thread-one" }));
      const closed = connections.filter((row) => row.group !== "pool" || !row.selectable).map((row) => [row.id, row.detailCode]);
      expect(connections).toHaveLength(ids.length);
      expect(closed).toEqual(expected);
    });
  it("checks the external route against the project of a new chat", async () => {
    const f = await setup({ pin: { hostId: "host-one", projectId: "project-one" }, configured: true });
    f.setPooled(false);
    for (const [projectId, selectable] of [["project-one", true], ["other", false]] as const) {
      const result = catalogOutput.parse(await f.harness.behavior.callRpc("catalog", { hostId: "host-one", projectId }));
      expect(result.connections.find(row => row.id === "codex")).toMatchObject({ group: "pool", selectable });
    }
  });
  it("marks the external route unavailable for another machine or a missing credential", async () => {
    for (const [hostId, configured] of [["other", true], ["host-one", false]] as const) {
      const f = await setup({ pin: { hostId, projectId: "project-one" }, configured });
      f.setPooled(false);
      const result = catalogOutput.parse(await f.harness.behavior.callRpc("catalog", { threadId: "thread-one" }));
      expect(result.connections.find(row => row.id === "codex")).toMatchObject({ group: "pool", selectable: false });
    }
  });
  it.each([
    ["active", "ready", true],
    ["active", "unauthenticated", false],
    ["unavailable", "ready", false],
    ["unauthorized", "ready", false],
    ["damaged", "ready", false],
    ["state-of-a-newer-pool", "ready", false],
  ])("follows the pool's own subscription for any machine and project: %s, provider %s", async (state, status, selectable) => {
    const f = await setup(undefined, { state, accounts: [] });
    f.harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "codex", status }] }));
    f.setPooled(false);
    f.setBypassed(true);
    for (const input of [{ threadId: "thread-one" }, { hostId: "host-one" }]) {
      const result = catalogOutput.parse(await f.harness.behavior.callRpc("catalog", input));
      expect(result.connections.find(row => row.id === "codex")).toMatchObject({
        group: "pool", selectable, detail: selectable ? "Внешний пул Codex" : "Внешний пул Codex недоступен",
      });
    }
  });
  it.each(["none", "conflict"])("keeps local accounts in charge while a subscription is not in force (%s)", async state => {
    const f = await setup(undefined, { state, accounts: [{ provider: "codex", enabled: true }] });
    const result = catalogOutput.parse(await f.harness.behavior.callRpc("catalog", { threadId: "thread-one" }));
    expect(result.connections.find(row => row.id === "codex")).toMatchObject({ group: "pool", selectable: true, detail: "Через пул" });
  });
  it("routes discovery by the thread environment and reports confirmed missing CLI", async () => {
    const f = await setup();
    const data = catalogOutput.parse(
      await f.harness.behavior.callRpc("catalog", { threadId: "thread-one" }),
    );
    expect(data).toMatchObject({
      hostId: "host-one",
      environmentId: "environment-one",
    });
    expect(
      data.connections.find((r: { id: string }) => r.id === "pi"),
    ).toMatchObject({ selectable: false, detail: "Не установлен" });
    expect(
      f.harness.inspection.sdk.callsTo("providers.list")[0][0],
    ).toMatchObject({ environmentId: "environment-one" });
  });
  it("updates only model/reasoning and never stops or sends to an active thread", async () => {
    const f = await setup();
    await f.harness.behavior.callRpc("apply", apply);
    expect(f.harness.inspection.sdk.callsTo("threads.update")[0][0]).toEqual({
      threadId: "thread-one",
      model: "model-one",
      reasoningLevel: "medium",
    });
    expect(f.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
    expect(f.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  });
  it("rejects provider changes in place before mutation", async () => {
    const f = await setup();
    await expect(
      f.harness.behavior.callRpc("apply", { ...apply, providerId: "pi" }),
    ).rejects.toThrow();
    expect(f.harness.inspection.sdk.callsTo("threads.update")).toHaveLength(0);
  });
  it("rechecks routing after the user loaded a snapshot", async () => {
    const f = await setup();
    await f.harness.behavior.callRpc("catalog", { threadId: "thread-one" });
    f.setPooled(false);
    await expect(f.harness.behavior.callRpc("apply", apply)).rejects.toThrow(
      "Подключение изменилось",
    );
    expect(f.harness.inspection.sdk.callsTo("threads.update")).toHaveLength(0);
  });
  it("recognizes thread bypass independently from global routing", async () => {
    const f = await setup();
    f.setBypassed(true);
    await expect(f.harness.behavior.callRpc("apply", apply)).rejects.toThrow(
      "Подключение изменилось",
    );
    await f.harness.behavior.callRpc("apply", {
      ...apply,
      expectedGroup: "local",
    });
  });
  it("stores chooser visibility without disabling a provider or changing pool routing", async () => {
    const f = await setup();
    await f.harness.behavior.callRpc("visibility", {
      hostId: "host-one",
      providerId: "pi",
      hidden: true,
    });
    expect(await f.bb.storage.kv.get("hidden:host-one")).toEqual(["pi"]);
    expect(
      f.harness.inspection.sdk.calls.every(
        (c) => !c.path.includes("setEnabled"),
      ),
    ).toBe(true);
    expect(
      f.harness.inspection.sdk
        .callsTo("plugins.callRpc")
        .every(
          (c) =>
            z.object({ method: z.string() }).parse(c[0]).method !==
            "routing.set",
        ),
    ).toBe(true);
  });
  it("answers the list at the message field without asking the pool or the providers", async () => {
    const f = await setup();
    const asked = () => f.harness.inspection.sdk.calls.map((call) => call.path);
    const favorite = { providerId: "codex", model: "model-one", name: "Model one" };
    await f.harness.behavior.callRpc("favorite", { favorite, starred: true });
    await f.harness.behavior.callRpc("favorite", { favorite: { ...favorite, model: "two" }, starred: true });
    await f.harness.behavior.callRpc("favorite", { favorite, starred: false });
    await f.harness.behavior.callRpc("visibility", { hostId: "host-one", providerId: "pi", hidden: true });
    const before = asked().length;
    expect(await f.harness.behavior.callRpc("picker", { environmentId: "environment-one" })).toEqual({
      hostId: "host-one", environmentId: "environment-one", projectId: null, currentProviderId: null,
      hidden: ["pi"], favorites: [{ ...favorite, model: "two" }], groups: null,
    });
    expect(asked().slice(before)).toEqual(["environments.get"]);
    expect(await f.harness.behavior.callRpc("picker", { threadId: "thread-one" })).toMatchObject({
      hostId: "host-one", environmentId: "environment-one", projectId: "project-one", currentProviderId: "codex",
    });
    expect(asked().slice(before + 1)).toEqual(["threads.get", "environments.get"]);
  });
  it("remembers the groups only when the pool confirmed them for the machine", async () => {
    const f = await setup();
    const groups = async () =>
      pickerOutput.parse(await f.harness.behavior.callRpc("picker", { hostId: "host-one" })).groups;
    f.setBypassed(true);
    await f.harness.behavior.callRpc("catalog", { threadId: "thread-one" });
    expect(await groups()).toBeNull();
    f.setBypassed(false);
    await f.harness.behavior.callRpc("catalog", { threadId: "thread-one" });
    expect(await groups()).toMatchObject({ codex: "pool", pi: "local" });
    f.harness.sdk.stub("plugins.callRpc", async () => { throw Error("down"); });
    await f.harness.behavior.callRpc("catalog", { hostId: "host-one" });
    expect(await groups()).toMatchObject({ codex: "pool" });
  });
  it("keeps the confirmed groups in storage, where a restart finds them, and writes only a change", async () => {
    const f = await setup();
    const set = vi.spyOn(f.bb.storage.kv, "set");
    const check = () => f.harness.behavior.callRpc("catalog", { hostId: "host-one" });
    await check();
    await check();
    expect(set.mock.calls).toEqual([["groups:host-one", { codex: "pool", pi: "local" }]]);
    f.setPooled(false);
    await check();
    expect(set).toHaveBeenCalledTimes(2);
    await f.bb.storage.kv.set("groups:host-one", { codex: "pool" });
    expect(await f.harness.behavior.callRpc("picker", { hostId: "host-one" })).toMatchObject({ groups: { codex: "pool" } });
    await f.bb.storage.kv.set("groups:host-one", { codex: "other" });
    expect(await f.harness.behavior.callRpc("picker", { hostId: "host-one" })).toMatchObject({ groups: null });
  });
  it("hides and restores without waiting for the pool, and only what the machine has", async () => {
    const f = await setup();
    f.harness.sdk.stub("plugins.callRpc", () => new Promise(() => {}));
    await f.harness.behavior.callRpc("visibility", { hostId: "host-one", providerId: "pi", hidden: true });
    await expect(f.harness.behavior.callRpc("visibility", { hostId: "host-one", providerId: "gone", hidden: true }))
      .rejects.toThrow("Подключение не найдено");
    await expect(f.harness.behavior.callRpc("visibility", { hostId: "other", providerId: "pi", hidden: true }))
      .rejects.toThrow("Выберите доступную машину");
    expect(await f.bb.storage.kv.get("hidden:host-one")).toEqual(["pi"]);
  });
  it("preserves concurrent visibility edits on the same host", async () => {
    const f = await setup();
    await Promise.all(
      ["codex", "pi"].map((providerId) =>
        f.harness.behavior.callRpc("visibility", {
          hostId: "host-one",
          providerId,
          hidden: true,
        }),
      ),
    );
    expect(await f.bb.storage.kv.get("hidden:host-one")).toEqual([
      "codex",
      "pi",
    ]);
  });
  it("does not guess current-thread routing when the inspection RPC fails", async () => {
    const f = await setup();
    f.harness.sdk.stub("plugins.callRpc", async (...raw: unknown[]) => {
      const args = z.object({ method: z.string() }).parse(raw[0]);
      if (args.method === "thread.account") throw Error("unavailable");
      return {
        routing: {
          codex: true,
          claude: true,
          cursor: true,
          devin: true,
          kimi: true,
          zai: true,
          "opencode-go": true,
        },
        accounts: [{ provider: "codex", enabled: true }],
      };
    });
    const data = catalogOutput.parse(
      await f.harness.behavior.callRpc("catalog", { threadId: "thread-one" }),
    );
    expect(data.connections.find((row) => row.id === "codex")).toMatchObject({
      selectable: false,
      detail: "Маршрут треда не подтверждён",
    });
  });
  it("uses native spawn with full inputs and parent linkage, and is idempotent on replay", async () => {
    const f = await setup();
    const input = create();
    const first = await f.harness.behavior.callRpc("create", input);
    const second = await f.harness.behavior.callRpc("create", input);
    expect(second).toEqual(first);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    expect(
      f.harness.inspection.sdk.callsTo("threads.spawn")[0][0],
    ).toMatchObject({ ...input.request, parentThreadId: "thread-one" });
  });
  it("does not resend after an unknown spawn result, including plugin reload", async () => {
    const f = await setup();
    f.harness.sdk.stub("threads.spawn", async () => {
      throw Error("connection lost");
    });
    const input = create();
    await expect(f.harness.behavior.callRpc("create", input)).rejects.toThrow(
      "connection lost",
    );
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    const next = await f.harness.lifecycle.reload(plugin);
    await expect(
      next.harness.behavior.callRpc("create", input),
    ).rejects.toThrow("Запуск уже запрошен");
    expect(next.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(
      0,
    );
    await expect(
      next.harness.behavior.callRpc("create", {
        ...input,
        requestId: randomUUID(),
      }),
    ).rejects.toThrow("Запуск уже запрошен");
    expect(next.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(
      0,
    );
  });
  it("rejects a changed request with the same creation id", async () => {
    const f = await setup();
    const input = create();
    await f.harness.behavior.callRpc("create", input);
    await expect(
      f.harness.behavior.callRpc("create", {
        ...input,
        request: { ...input.request, model: "different" },
      }),
    ).rejects.toThrow("Запрос изменился");
  });
  it("hands the options of the provider to spawn unchanged and only when there are any", async () => {
    const f = await setup();
    const sessionOptions = { account: "second", "web-search": false };
    const chosen = create();
    await f.harness.behavior.callRpc("create", { ...chosen, request: { ...chosen.request, sessionOptions } });
    await f.harness.behavior.callRpc("create", create());
    const [first, second] = f.harness.inspection.sdk.callsTo("threads.spawn").map(([args]) => args);
    expect(first).toMatchObject({ ...chosen.request, parentThreadId: "thread-one" });
    expect(first).toHaveProperty("sessionOptions", sessionOptions);
    expect(second).not.toHaveProperty("sessionOptions");
  });
  it.each([
    ["a list", ["second"]],
    ["null", null],
    ["a number as the choice", { account: 2 }],
    ["null as the choice", { account: null }],
    ["a nested choice", { account: { id: "second" } }],
    ["an option without a name", { "": "second" }],
  ])("refuses options of a form that BB does not accept: %s", async (_name, sessionOptions) => {
    const f = await setup();
    const input = create();
    await expect(f.harness.behavior.callRpc("create", { ...input, request: { ...input.request, sessionOptions } }))
      .rejects.toThrow("rpc input validation failed");
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });
  it("still refuses a field of the form that it does not know", async () => {
    const f = await setup();
    const input = create();
    await expect(f.harness.behavior.callRpc("create", { ...input, request: { ...input.request, sessionOption: { account: "second" } } }))
      .rejects.toThrow("rpc input validation failed");
  });
  it("treats another choice of an option as a changed request", async () => {
    const f = await setup();
    const input = create();
    const choose = (account: string) =>
      f.harness.behavior.callRpc("create", { ...input, request: { ...input.request, sessionOptions: { account } } });
    await expect(choose("first")).resolves.toEqual({ threadId: "thread-created" });
    await expect(choose("first")).resolves.toEqual({ threadId: "thread-created" });
    await expect(choose("second")).rejects.toThrow("Запрос изменился");
    await expect(f.harness.behavior.callRpc("create", input)).rejects.toThrow("Запрос изменился");
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
  });
  it("releases an authoritative pre-creation rejection and accepts the corrected request", async () => {
    const f = await setup();
    f.harness.sdk.stub("threads.spawn", async () => {
      throw Object.assign(Error("HTTP 400: invalid model"), {
        name: "BbHttpError",
        status: 400,
        code: "invalid_request",
        body: { code: "invalid_request" },
      });
    });
    const input = create();
    await expect(f.harness.behavior.callRpc("create", input)).rejects.toThrow(
      "invalid model",
    );
    expect(await f.bb.storage.kv.get("creation-claims")).toEqual([]);
    f.harness.sdk.stub("threads.spawn", async () =>
      makeThreadResponse({ id: "thread-corrected" }),
    );
    await expect(
      f.harness.behavior.callRpc("create", {
        ...input,
        request: { ...input.request, model: "corrected" },
      }),
    ).resolves.toEqual({ threadId: "thread-corrected" });
  });
  const refusal = (status: number, code: string, message: string, details?: unknown) =>
    Object.assign(Error(`HTTP ${status}: ${message}`), { name: "BbHttpError", status, code, body: { code, message, ...(details === undefined ? {} : { details }) } });
  it.each([
    ["a tree that is too deep", refusal(400, "parent_thread_invalid", "Parent thread is invalid", { reason: "too_deep", subject: "parent" }), "на такой глубине дерева"],
    ["a busy workspace", refusal(409, "workspace_busy", "Checkout is busy"), "Checkout is busy"],
  ])("gives the reason of a final refusal and lets the same request be sent again: %s", async (_name, error, reason) => {
    const f = await setup();
    f.harness.sdk.stub("threads.spawn", async () => { throw error; });
    const input = create();
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(f.harness.behavior.callRpc("create", input)).rejects.toThrow(reason);
    expect(await f.bb.storage.kv.get("creation-claims")).toEqual([]);
    f.harness.sdk.stub("threads.spawn", async () => makeThreadResponse({ id: "thread-later" }));
    await expect(f.harness.behavior.callRpc("create", input)).resolves.toEqual({ threadId: "thread-later" });
  });
  it.each([
    ["a gateway error", refusal(502, "host_unavailable", "Host is not connected")],
    ["a server timeout", refusal(504, "timeout", "Timed out")],
    ["an unknown conflict", refusal(409, "conflict", "Conflict")],
    ["an aborted request", new DOMException("The operation was aborted due to timeout", "TimeoutError")],
  ])("keeps the claim when it is not certain that no thread exists: %s", async (_name, error) => {
    const f = await setup();
    f.harness.sdk.stub("threads.spawn", async () => { throw error; });
    const input = create();
    await expect(f.harness.behavior.callRpc("create", input)).rejects.toThrow(error.message);
    await expect(f.harness.behavior.callRpc("create", input)).rejects.toThrow("Запуск уже запрошен");
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(1);
    expect(await f.bb.storage.kv.get("creation-claims")).toMatchObject([{ id: input.requestId, threadId: null }]);
  });
  it("rejects inherited execution provenance instead of spawning a different default", async () => {
    const f = await setup();
    const input = create();
    input.request.executionInputSources = {
      providerId: "",
      model: "",
      reasoningLevel: "",
    };
    await expect(f.harness.behavior.callRpc("create", input)).rejects.toThrow();
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });
  it("does not silently switch auth route when creating from a bypassed thread", async () => {
    const f = await setup();
    f.setBypassed(true);
    const input = { ...create(), expectedGroup: "local" };
    await expect(f.harness.behavior.callRpc("create", input)).rejects.toThrow(
      "Подключение изменилось",
    );
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });
});

describe("a provider that runs in the BB server", () => {
  const engine = (id: string, extra: object = {}) => ({
    id, displayName: id, available: true, logoUrl: null, icon: { glyph: "Bot" }, ...extra,
  });
  // Like BB: the provider reports no state, and its threads have no environment.
  async function setupServer({ models = 2, placement = "server", providerId = "server-engine" }: {
    models?: number; placement?: string; providerId?: string;
  } = {}) {
    const f = await setup();
    f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host-one" }));
    f.harness.sdk.stub("providers.list", async () => [
      engine("codex"), engine("pi"), engine("server-engine", placement ? { placement } : {}),
    ]);
    f.harness.sdk.stub("system.providerStates", async () => ({
      providers: [
        { providerId: "codex", status: "ready" },
        { providerId: "pi", status: "unknown" },
        { providerId: "server-engine", status: "unknown" },
      ],
    }));
    f.harness.sdk.stub("providers.models", async () => ({
      models: Array.from({ length: models }, (_, index) => ({ model: `model-${index}` })),
      selectedOnlyModels: [], modelLoadError: null,
    }));
    const thread = (extra: object = {}) =>
      f.harness.sdk.stub("threads.get", async () =>
        makeThreadResponse({ id: "thread-one", projectId: "project-one", environmentId: null, providerId, status: "idle", ...extra }));
    thread();
    const catalog = async (input: object) => catalogOutput.parse(await f.harness.behavior.callRpc("catalog", input));
    const row = async (input: object) => (await catalog(input)).connections.find((item) => item.id === "server-engine");
    return { ...f, thread, catalog, row };
  }
  const applyServer = { ...apply, providerId: "server-engine", expectedGroup: "local" };
  const createServer = (environment: object) => {
    const input = create();
    return {
      ...input, expectedProviderId: "server-engine", expectedGroup: "local",
      request: { ...input.request, providerId: "server-engine", permissionMode: "full", environment },
    };
  };
  const spawned = (f: Awaited<ReturnType<typeof setup>>) => f.harness.inspection.sdk.callsTo("threads.spawn");

  it("is offered on a machine by its models, and only its models are requested", async () => {
    const f = await setupServer();
    expect(await f.row({ hostId: "host-one" })).toMatchObject({ selectable: true, placement: "server", detailCode: "onServer" });
    expect((await f.catalog({ hostId: "host-one" })).connections.find((item) => item.id === "pi"))
      .toMatchObject({ selectable: false, detailCode: "needsCheck" });
    for (const [args] of f.harness.inspection.sdk.callsTo("providers.models"))
      expect(args).toMatchObject({ hostId: "host-one", providerId: "server-engine" });
  });
  it("does not promise a connection before the sign-in or when the models cannot be read", async () => {
    const f = await setupServer({ models: 0 });
    expect(await f.row({})).toMatchObject({ selectable: false, detailCode: "serverNoModels" });
    f.harness.sdk.stub("providers.models", async () => ({
      models: [{ model: "stale" }], selectedOnlyModels: [], modelLoadError: { providerId: "server-engine", code: "failed", detail: null },
    }));
    expect(await f.row({})).toMatchObject({ selectable: false, detailCode: "needsCheck" });
    f.harness.sdk.stub("providers.models", async () => { throw Error("offline"); });
    const data = await f.catalog({});
    expect(data.connections).toMatchObject([{ id: "codex", selectable: true }, { id: "pi" }, { id: "server-engine", selectable: false }]);
  });
  it("changes nothing for a BB that does not report the placement", async () => {
    const f = await setupServer({ placement: "" });
    const row = await f.row({ hostId: "host-one" });
    expect(row).toMatchObject({ selectable: false, detailCode: "needsCheck" });
    expect(row).not.toHaveProperty("placement");
    expect(f.harness.inspection.sdk.callsTo("providers.models")).toHaveLength(0);
    await expect(f.catalog({ threadId: "thread-one" })).rejects.toThrow("Рабочая среда треда недоступна");
  });
  it("lists connections and applies a model in a thread without an environment", async () => {
    const f = await setupServer();
    const data = await f.catalog({ threadId: "thread-one" });
    expect(data).toMatchObject({ hostId: "host-one", environmentId: null, currentProviderId: "server-engine" });
    expect(await f.row({ threadId: "thread-one", hostId: "host-one" })).toMatchObject({ selectable: true });
    await f.harness.behavior.callRpc("apply", applyServer);
    expect(f.harness.inspection.sdk.callsTo("threads.update").map(([args]) => args))
      .toEqual([{ threadId: "thread-one", model: "model-one", reasoningLevel: "medium" }]);
  });
  it("accepts any known machine for a thread that has none", async () => {
    const f = await setupServer();
    f.harness.sdk.stub("hosts.list", async () => ["host-one", "host-two"].map((id) => makeHostResponse({ id, name: id })));
    expect(await f.catalog({ threadId: "thread-one", hostId: "host-two" })).toMatchObject({ hostId: "host-two" });
  });
  it("still refuses a machine thread that lost its environment, and an archived thread", async () => {
    const f = await setupServer({ providerId: "codex" });
    await expect(f.catalog({ threadId: "thread-one" })).rejects.toThrow("Рабочая среда треда недоступна");
    await expect(f.harness.behavior.callRpc("apply", { ...apply })).rejects.toThrow("Рабочая среда треда недоступна");
    f.thread({ providerId: "server-engine", archivedAt: 1 });
    await expect(f.catalog({ threadId: "thread-one" })).rejects.toThrow("Тред недоступен");
    expect(f.harness.inspection.sdk.callsTo("threads.update")).toHaveLength(0);
  });
  it.each([
    ["the default of the project", { type: "project-default" }],
    ["a new machine", { type: "provider", environmentProviderId: "worktree", machine: { type: "new", machineProviderId: "cloud" }, inputs: null }],
    ["a known machine", { type: "host", hostId: "host-one", workspace: { type: "unmanaged", path: null } }],
  ])("creates a thread without requiring a machine: %s", async (_name, environment) => {
    const f = await setupServer();
    await expect(f.harness.behavior.callRpc("create", createServer(environment))).resolves.toEqual({ threadId: "thread-created" });
    expect(spawned(f)).toHaveLength(1);
    expect(spawned(f)[0][0]).toMatchObject({ providerId: "server-engine", environment, parentThreadId: "thread-one" });
  });
  it("does not create a thread without a model to run", async () => {
    const f = await setupServer({ models: 0 });
    await expect(f.harness.behavior.callRpc("create", createServer({ type: "project-default" }))).rejects.toThrow("Подключение изменилось");
    expect(spawned(f)).toHaveLength(0);
  });
  it("keeps the machine required for every other provider", async () => {
    const f = await setupServer();
    const input = create();
    const before = f.harness.inspection.sdk.callsTo("system.providerStates").length;
    await expect(f.harness.behavior.callRpc("create", { ...input, request: { ...input.request, environment: { type: "project-default" } } }))
      .rejects.toThrow("Выберите рабочую среду на конкретной машине");
    expect(f.harness.inspection.sdk.callsTo("system.providerStates")).toHaveLength(before);
    expect(spawned(f)).toHaveLength(0);
  });
});

describe("time limits on a loaded machine", () => {
  // AbortSignal.timeout uses a native timer that a fake clock cannot move.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
      return controller.signal;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const signalOf = (raw: unknown) => z.object({ signal: z.instanceof(AbortSignal) }).parse(raw).signal;
  // Like the SDK request: answers after a delay or rejects as soon as its signal aborts.
  const answerAfter = <T,>(ms: number, raw: unknown, value: T) =>
    new Promise<T>((resolve, reject) => {
      const signal = signalOf(raw);
      const abort = () => reject(signal.reason);
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      setTimeout(() => resolve(value), ms);
    });
  const engine = (id: string, displayName: string) => ({
    id, displayName, available: true, logoUrl: null, icon: { glyph: "Bot" },
  });
  const slowEngines = (f: Awaited<ReturnType<typeof setup>>, ms: number) => {
    f.harness.sdk.stub("providers.list", async (raw: unknown) =>
      answerAfter(ms, raw, [engine("codex", "Codex"), engine("pi", "Pi")]));
    f.harness.sdk.stub("system.providerStates", async (raw: unknown) =>
      answerAfter(ms, raw, {
        providers: [{ providerId: "codex", status: "ready" }, { providerId: "pi", status: "ready" }],
      }));
  };
  // A list gives the delay of each next request; the last one repeats.
  const slowPool = (f: Awaited<ReturnType<typeof setup>>, delays: { status: number | number[]; account: number | number[] }) => {
    const next = { status: [delays.status].flat(), account: [delays.account].flat() };
    const delay = (list: number[]) => (list.length > 1 ? list.shift()! : list[0]!);
    f.harness.sdk.stub("plugins.callRpc", async (raw: unknown) => {
      const { method } = z.object({ method: z.string() }).parse(raw);
      return method === "thread.account"
        ? answerAfter(delay(next.account), raw, { state: "unobserved" })
        : answerAfter(delay(next.status), raw, {
            routing: { codex: true, claude: true, cursor: true, devin: true, kimi: true, zai: true, "opencode-go": true },
            accounts: [{ provider: "codex", enabled: true }],
          });
    });
  };
  const poolCalls = (f: Awaited<ReturnType<typeof setup>>, method: string) =>
    f.harness.inspection.sdk.callsTo("plugins.callRpc")
      .filter(([args]) => (args as { method: string }).method === method).length;
  // Settles within the given fake time, otherwise reports that it is still waiting.
  async function within<T>(ms: number, call: Promise<T>) {
    let outcome: { value: T } | { error: string } | "waiting" = "waiting";
    call.then(
      (value) => { outcome = { value }; },
      (error: unknown) => { outcome = { error: error instanceof Error ? error.message : String(error) }; },
    );
    await vi.advanceTimersByTimeAsync(ms);
    return outcome as { value: T } | { error: string } | "waiting";
  }
  const catalogWithin = async (f: Awaited<ReturnType<typeof setup>>, ms: number, input: object) => {
    const outcome = await within(ms, f.harness.behavior.callRpc("catalog", input));
    if (outcome === "waiting" || "error" in outcome) throw Error(`no catalog: ${JSON.stringify(outcome)}`);
    return catalogOutput.parse(outcome.value);
  };

  it("lists connections when the engines answer in 10 seconds", async () => {
    const f = await setup();
    slowEngines(f, 10_000);
    const data = await catalogWithin(f, 10_100, { threadId: "thread-one" });
    expect(data.poolAvailable).toBe(true);
    expect(data.connections).toMatchObject([
      { id: "codex", group: "pool", selectable: true },
      { id: "pi", group: "local", selectable: true },
    ]);
  });
  it("asks the pool once more after 8 seconds and uses the second answer", async () => {
    const f = await setup();
    slowPool(f, { status: [60_000, 300], account: 0 });
    const data = await catalogWithin(f, 8_400, { hostId: "host-one" });
    expect(poolCalls(f, "status.get")).toBe(2);
    expect(data.poolAvailable).toBe(true);
    expect(data).not.toHaveProperty("poolTimedOut");
    expect(data.connections[0]).toMatchObject({ id: "codex", group: "pool", selectable: true });
  });
  it("keeps local connections and says that the pool did not answer in time after two attempts", async () => {
    const f = await setup();
    slowEngines(f, 7_000);
    slowPool(f, { status: 9_000, account: 0 });
    const data = await catalogWithin(f, 16_100, { hostId: "host-one" });
    expect(poolCalls(f, "status.get")).toBe(2);
    expect(data.poolAvailable).toBe(false);
    expect(data.poolTimedOut).toBe(true);
    expect(data.connections).toMatchObject([
      { id: "codex", group: "pool", selectable: false, detail: "Пул не успел ответить", detailCode: "poolTimeout" },
      { id: "pi", group: "local", selectable: true },
    ]);
  });
  it("does not show an earlier answer of the pool when the next one is late", async () => {
    const f = await setup();
    slowPool(f, { status: [100, 60_000], account: 0 });
    expect((await catalogWithin(f, 200, { hostId: "host-one" })).connections[0]).toMatchObject({ selectable: true });
    const late = await catalogWithin(f, 16_100, { hostId: "host-one" });
    expect(late.connections[0]).toMatchObject({ id: "codex", selectable: false, detailCode: "poolTimeout" });
  });
  it("calls a pool that refuses unavailable at once and does not ask again", async () => {
    const f = await setup();
    f.harness.sdk.stub("plugins.callRpc", async () => { throw Error("plugin is disabled"); });
    const data = await catalogWithin(f, 100, { hostId: "host-one" });
    expect(poolCalls(f, "status.get")).toBe(1);
    expect(data.poolAvailable).toBe(false);
    expect(data).not.toHaveProperty("poolTimedOut");
    expect(data.connections[0]).toMatchObject({ selectable: false, detail: "Пул недоступен", detailCode: "poolUnavailable" });
  });
  it("calls the pool unavailable when it refuses the second request", async () => {
    const f = await setup();
    let calls = 0;
    f.harness.sdk.stub("plugins.callRpc", async (raw: unknown) => {
      if (++calls === 1) return answerAfter(60_000, raw, {});
      throw Error("plugin is disabled");
    });
    const data = await catalogWithin(f, 8_100, { hostId: "host-one" });
    expect(data.connections[0]).toMatchObject({ selectable: false, detailCode: "poolUnavailable" });
  });
  it("refuses to apply or create through a pool that did not answer", async () => {
    const f = await setup();
    slowPool(f, { status: 9_000, account: 0 });
    for (const [method, input] of [["apply", apply], ["create", create()]] as const)
      expect(await within(16_100, f.harness.behavior.callRpc(method, input)))
        .toEqual({ error: expect.stringContaining("Пул не успел ответить") });
    expect(await f.bb.storage.kv.get("creation-claims") ?? []).toEqual([]);
    expect(f.harness.inspection.sdk.callsTo("threads.update")).toHaveLength(0);
    expect(f.harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });
  it("gives the thread route its own 8 seconds and closes the engine when it stays unknown", async () => {
    const f = await setup();
    slowEngines(f, 100);
    slowPool(f, { status: 6_000, account: 6_000 });
    const slow = await catalogWithin(f, 12_100, { threadId: "thread-one" });
    expect(slow.connections[0]).toMatchObject({ id: "codex", selectable: true });
    slowPool(f, { status: 100, account: [60_000, 300] });
    const repeated = await catalogWithin(f, 8_500, { threadId: "thread-one" });
    expect(repeated.connections[0]).toMatchObject({ id: "codex", selectable: true });
    slowPool(f, { status: 100, account: 9_000 });
    const late = await catalogWithin(f, 16_200, { threadId: "thread-one" });
    expect(late.connections).toMatchObject([
      { id: "codex", selectable: false, detail: "Маршрут треда не подтверждён" },
      { id: "pi", group: "local", selectable: true },
    ]);
  });
  it("closes only the server provider when its models need more than 8 seconds", async () => {
    const f = await setup();
    f.harness.sdk.stub("providers.list", async () => [engine("codex", "Codex"), { ...engine("server-engine", "Server"), placement: "server" }]);
    f.harness.sdk.stub("providers.models", async (raw: unknown) =>
      answerAfter(9_000, raw, { models: [{ model: "late" }], selectedOnlyModels: [], modelLoadError: null }));
    const data = await catalogWithin(f, 8_100, { hostId: "host-one" });
    expect(data.connections).toMatchObject([
      { id: "codex", selectable: true },
      { id: "server-engine", selectable: false, detailCode: "needsCheck" },
    ]);
  });
  it("takes no time from the thread route while a server provider lists its models", async () => {
    const f = await setup();
    f.harness.sdk.stub("providers.list", async () => [engine("codex", "Codex"), { ...engine("server-engine", "Server"), placement: "server" }]);
    f.harness.sdk.stub("providers.models", async (raw: unknown) =>
      answerAfter(9_000, raw, { models: [{ model: "late" }], selectedOnlyModels: [], modelLoadError: null }));
    slowPool(f, { status: 7_000, account: 7_000 });
    const data = await catalogWithin(f, 15_100, { threadId: "thread-one" });
    expect(data.connections).toMatchObject([
      { id: "codex", group: "pool", selectable: true },
      { id: "server-engine", selectable: false, detailCode: "needsCheck" },
    ]);
  });
  it("takes no time from the models of a server provider while the pool is asked twice", async () => {
    const f = await setup();
    f.harness.sdk.stub("providers.list", async () => [engine("codex", "Codex"), { ...engine("server-engine", "Server"), placement: "server" }]);
    f.harness.sdk.stub("providers.models", async (raw: unknown) =>
      answerAfter(5_000, raw, { models: [{ model: "one" }], selectedOnlyModels: [], modelLoadError: null }));
    slowPool(f, { status: 60_000, account: 0 });
    const data = await catalogWithin(f, 16_100, { hostId: "host-one" });
    expect(data.connections).toMatchObject([
      { id: "codex", selectable: false, detailCode: "poolTimeout" },
      { id: "server-engine", selectable: true, detailCode: "onServer" },
    ]);
  });
  it("reports a failed list of providers without an unhandled rejection", async () => {
    const f = await setup();
    f.harness.sdk.stub("providers.list", async () => { throw Error("no providers"); });
    expect(await within(100, f.harness.behavior.callRpc("catalog", { hostId: "host-one" })))
      .toEqual({ error: expect.stringContaining("no providers") });
  });
  it("never waits longer than 20 seconds in total for the pool", async () => {
    const f = await setup();
    slowEngines(f, 19_000);
    slowPool(f, { status: 100, account: 5_000 });
    const data = await catalogWithin(f, 20_100, { threadId: "thread-one" });
    expect(data.connections[0]).toMatchObject({ id: "codex", selectable: false });
    expect(poolCalls(f, "thread.account")).toBe(1);
  });
  it("stops the second attempt at 20 seconds in total", async () => {
    const f = await setup();
    f.harness.sdk.stub("hosts.list", async (raw: unknown) =>
      answerAfter(6_000, raw, [makeHostResponse({ id: "host-one", name: "Test machine" })]));
    slowPool(f, { status: 60_000, account: 0 });
    const data = await catalogWithin(f, 20_100, { hostId: "host-one" });
    expect(poolCalls(f, "status.get")).toBe(2);
    expect(data.connections[0]).toMatchObject({ selectable: false, detailCode: "poolTimeout" });
  });
  it("explains a required request that takes longer than 20 seconds", async () => {
    const f = await setup();
    slowEngines(f, 21_000);
    expect(await within(20_100, f.harness.behavior.callRpc("catalog", { hostId: "host-one" })))
      .toEqual({ error: expect.stringContaining("BB не ответил за 20 секунд") });
  });
});
