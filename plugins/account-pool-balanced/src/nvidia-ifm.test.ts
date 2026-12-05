import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAccountPoolPlugin } from "./management-test-fixture.js";
import { vpnProof } from "./vpn-test-fixture.js";
import { accountPoolConfigSchema, providerSchema, type Account } from "./contracts.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

describe("NVIDIA NIM and IFM providers", () => {
  it("accepts nvidia and ifm in schemas with default upstream base URLs", () => {
    expect(providerSchema.parse("nvidia")).toBe("nvidia");
    expect(providerSchema.parse("ifm")).toBe("ifm");
    const defaults = accountPoolConfigSchema.parse({});
    expect(defaults.nvidiaUpstreamBaseUrl).toBe("https://integrate.api.nvidia.com/v1");
    expect(defaults.ifmUpstreamBaseUrl).toBe("https://api.ifm.ai/v1");
  });

  it.each([
    {
      provider: "nvidia" as const,
      providerId: "acp-opencode-nvidia",
      keyEnv: "NVIDIA_API_KEY",
      baseUrlEnv: "OXI_NVIDIA_BASE_URL",
      prefix: "nvidia",
      configKey: "nvidiaUpstreamBaseUrl" as const,
      apiKey: "synthetic-nvidia-key",
    },
    {
      provider: "ifm" as const,
      providerId: "acp-opencode-ifm",
      keyEnv: "IFM_API_KEY",
      baseUrlEnv: "OXI_IFM_BASE_URL",
      prefix: "ifm",
      configKey: "ifmUpstreamBaseUrl" as const,
      apiKey: "synthetic-ifm-key",
    },
  ])("routes $provider chat/completions and models, injects hub env, guards request body, and skips usage polling", async spec => {
    const dir = await mkdtemp(path.join(tmpdir(), `pool-${spec.provider}-`));
    const host = createFakePluginHost({
      pluginId: "account-pool-balanced",
      dataDir: dir,
      sdk: {
        hosts: { list: async () => [makeHostResponse({ id: "host-one" })] },
        system: { providerStates: async () => ({ providers: [] }) },
        threads: {
          events: { list: async () => [] },
          get: async ({ threadId }) => ({ ...makeThreadResponse({ id: threadId, providerId: spec.providerId, projectId: "project-one" }), environment: { hostId: "host-one" } }) as never,
        },
      },
    });
    const seen: Array<{ url: string; method: string; auth: string | null }> = [];
    const upstream: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      seen.push({ url: request.url, method: request.method, auth: request.headers.get("authorization") });
      return Response.json({ id: "synthetic-ok", object: "list", data: [] });
    };
    await createAccountPoolPlugin({ fetch: upstream, fetchIpv4: upstream, vpnPayload: async now => vpnProof(now, "connected") })(host.bb);
    const service = host.harness.behavior.runService("hub");
    cleanups.push(async () => { service.controller.abort(); await service.done; await host.harness.lifecycle.dispose(); await rm(dir, { recursive: true, force: true }); });

    await host.harness.behavior.callRpc("config.set", { [spec.configKey]: `https://${spec.prefix}.upstream.example/v1` });
    const added = await host.harness.behavior.callRpc("account.add", {
      provider: spec.provider,
      source: { kind: "api-key", apiKey: spec.apiKey },
      label: `synthetic-${spec.provider}`,
      priority: 10,
    }) as Account;

    const env = await host.harness.behavior.resolveProviderEnv(spec.providerId, { threadId: "thread-1", projectId: "project-one", hostId: "host-one" });
    const token = env.find(entry => entry.name === spec.keyEnv)?.value as string;
    const baseUrl = env.find(entry => entry.name === spec.baseUrlEnv)?.value as { serverPath: string };
    expect(token).toBeTruthy();
    expect(token).not.toBe(spec.apiKey);
    expect(baseUrl).toEqual({ serverPath: `/api/v1/plugins/account-pool-balanced/http/${spec.prefix}/v1` });

    // Chat Completions guard rejects Responses-shaped body before reaching upstream.
    const rejected = await host.harness.behavior.fetchHttp("POST", `/${spec.prefix}/v1/chat/completions`, {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "synthetic-model", input: "wrong wire" }),
    });
    expect(rejected.status).toBe(400);
    await rejected.text();
    expect(seen).toEqual([]);

    // Valid Chat Completions and GET /models forward with the stored upstream key.
    const chat = await host.harness.behavior.fetchHttp("POST", `/${spec.prefix}/v1/chat/completions`, {
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "synthetic-model", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(chat.status).toBe(200);
    await chat.text();

    const models = await host.harness.behavior.fetchHttp("GET", `/${spec.prefix}/v1/models`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(models.status).toBe(200);
    await models.text();

    expect(seen).toEqual([
      { url: `https://${spec.prefix}.upstream.example/v1/chat/completions`, method: "POST", auth: `Bearer ${spec.apiKey}` },
      { url: `https://${spec.prefix}.upstream.example/v1/models`, method: "GET", auth: `Bearer ${spec.apiKey}` },
    ]);

    // collectUsage: false -> manual usage refresh does not hit upstream.
    seen.length = 0;
    await host.harness.behavior.callRpc("account.refreshUsage", { accountId: added.id });
    expect(seen).toEqual([]);
  });
});
