import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { rpcContract as vpnGuardRpcContract } from "../../vpn-guard/contract.js";
import { createAccountPoolPlugin } from "./management-test-fixture.js";
import { vpnProof } from "./vpn-test-fixture.js";
import {
  accountPoolConfigSchema,
  accountPoolConfigSetInputSchema,
  isAllowedHttpsOrLoopbackUrl,
  providerSchema,
  type Account,
  type AccountPoolConfig,
} from "./contracts.js";
import { createHub } from "./hub.js";
import type { AccountStore, PoolAffinityStore, QuotaStore } from "./store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

describe("NVIDIA NIM and IFM providers", () => {
  it("accepts nvidia and ifm in schemas, vpnOnlyProviders, and rejects non-loopback HTTP upstream URLs", () => {
    expect(providerSchema.parse("nvidia")).toBe("nvidia");
    expect(providerSchema.parse("ifm")).toBe("ifm");
    const defaults = accountPoolConfigSchema.parse({});
    expect(defaults.nvidiaUpstreamBaseUrl).toBe("https://integrate.api.nvidia.com/v1");
    expect(defaults.ifmUpstreamBaseUrl).toBe("https://api.ifm.ai/v1");

    const withVpn = accountPoolConfigSetInputSchema.parse({
      vpnOnlyProviders: ["codex", "claude", "nvidia", "ifm"],
    });
    expect(withVpn.vpnOnlyProviders).toEqual(["codex", "claude", "nvidia", "ifm"]);

    // HTTPS and loopback HTTP are allowed; external plain HTTP must be rejected to protect Bearer keys.
    expect(isAllowedHttpsOrLoopbackUrl("https://integrate.api.nvidia.com/v1")).toBe(true);
    expect(isAllowedHttpsOrLoopbackUrl("http://127.0.0.1:8787/v1")).toBe(true);
    expect(isAllowedHttpsOrLoopbackUrl("http://localhost:8787/v1")).toBe(true);
    expect(isAllowedHttpsOrLoopbackUrl("http://[::1]:8787/v1")).toBe(true);
    expect(isAllowedHttpsOrLoopbackUrl("http://nvidia.upstream.example/v1")).toBe(false);
    expect(isAllowedHttpsOrLoopbackUrl("http://10.0.0.10:8080/v1")).toBe(false);

    expect(
      accountPoolConfigSetInputSchema.safeParse({ nvidiaUpstreamBaseUrl: "http://nvidia.upstream.example/v1" }).success,
    ).toBe(false);
    expect(
      accountPoolConfigSetInputSchema.safeParse({ ifmUpstreamBaseUrl: "http://ifm.upstream.example/v1" }).success,
    ).toBe(false);
    expect(
      accountPoolConfigSetInputSchema.safeParse({ nvidiaUpstreamBaseUrl: "http://127.0.0.1:4100/v1" }).success,
    ).toBe(true);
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

  it.each([
    {
      provider: "nvidia" as const,
      prefix: "nvidia",
      configKey: "nvidiaUpstreamBaseUrl" as const,
      insecureUrl: "http://nvidia.remote.example/v1",
    },
    {
      provider: "ifm" as const,
      prefix: "ifm",
      configKey: "ifmUpstreamBaseUrl" as const,
      insecureUrl: "http://ifm.remote.example/v1",
    },
  ])("refuses external HTTP upstream for $provider before calling transport (zero outbound calls)", async spec => {
    const transport = vi.fn(async () => Response.json({ ok: true }));
    const settings: AccountPoolConfig = {
      ...accountPoolConfigSchema.parse({ vpnGuardEnabled: false, vpnOnlyProviders: [] }),
      [spec.configKey]: spec.insecureUrl,
    };
    const hub = createHub({
      route: "/pool",
      accounts: { list: async () => [] } as unknown as AccountStore,
      affinity: {
        loadBindings: () => [],
        loadActiveAccounts: () => [],
        loadProjectActiveAccounts: () => [],
      } as unknown as PoolAffinityStore,
      quotas: {} as QuotaStore,
      getSettings: () => settings,
      hubTokens: {
        list: async () => [],
        authenticate: async () => "host-one",
      },
      fetch: transport,
      fetchIpv4: transport,
      now: () => 1_800_000_000_000,
      vpnPayload: async () => null,
    });
    const controller = new AbortController();
    const running = hub.start(controller.signal);
    try {
      const req = new Request(`http://127.0.0.1:38896/api/v1/plugins/account-pool-balanced/http/${spec.prefix}/v1/chat/completions`, {
        method: "POST",
        headers: { "x-bb-account-pool-token": "synthetic-token", "content-type": "application/json" },
        body: JSON.stringify({ model: "synthetic-model", messages: [{ role: "user", content: "hi" }] }),
      });
      const res = await hub.handle(req, spec.provider);
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe("insecure_upstream_url");
      expect(transport).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await running;
    }
  });

  it.each([
    {
      provider: "nvidia" as const,
      providerId: "acp-opencode-nvidia",
      keyEnv: "NVIDIA_API_KEY",
      prefix: "nvidia",
      configKey: "nvidiaUpstreamBaseUrl" as const,
    },
    {
      provider: "ifm" as const,
      providerId: "acp-opencode-ifm",
      keyEnv: "IFM_API_KEY",
      prefix: "ifm",
      configKey: "ifmUpstreamBaseUrl" as const,
    },
  ])("validates $provider through the real VPN Guard contract (allows with verified VPN, denies when unavailable)", async spec => {
    const dir = await mkdtemp(path.join(tmpdir(), `pool-guard-${spec.provider}-`));
    const guardProvidersSeen: string[] = [];
    let vpnConnected = true;

    const host = createFakePluginHost({
      pluginId: "account-pool-balanced",
      dataDir: dir,
      sdk: {
        hosts: { list: async () => [makeHostResponse({ id: "host-one" })] },
        system: {
          config: async () => ({ primaryHostId: "host-one" }),
          providerStates: async () => ({ providers: [] }),
        },
        threads: {
          events: { list: async () => [] },
          get: async ({ threadId }) => ({ ...makeThreadResponse({ id: threadId, providerId: spec.providerId, projectId: "project-one" }), environment: { hostId: "host-one" } }) as never,
        },
      },
    });

    // Exercise the real VPN Guard RPC validator schemas (both V2 used by hub traffic and V3).
    host.harness.sdk.stub("plugins.callRpc", async (args: { pluginId: string; method: string; input: unknown }) => {
      expect(args.pluginId).toBe("vpn-guard");
      if (args.method === "networkDecisionV3") {
        const parsed = vpnGuardRpcContract.networkDecisionV3.input.parse(args.input);
        guardProvidersSeen.push(parsed.provider);
        return vpnGuardRpcContract.networkDecisionV3.output.parse(
          vpnConnected
            ? {
                schema: "bb-vpn-guard/network-decision/3",
                hostId: parsed.hostId,
                checkId: parsed.checkId,
                allowed: true,
                temporary: false,
                reason: "connected",
              }
            : {
                schema: "bb-vpn-guard/network-decision/3",
                hostId: parsed.hostId,
                checkId: parsed.checkId,
                allowed: false,
                temporary: false,
                reason: "vpn_unavailable",
              },
        ) as never;
      }
      const parsed = vpnGuardRpcContract.networkDecisionV2.input.parse(args.input);
      // Confirm the exact same provider is also accepted by networkDecisionV3's validator.
      vpnGuardRpcContract.networkDecisionV3.input.parse({
        ...parsed,
        checkId: "11111111-1111-4111-8111-111111111111",
      });
      guardProvidersSeen.push(parsed.provider);
      return vpnGuardRpcContract.networkDecisionV2.output.parse(
        vpnConnected
          ? {
              schema: "bb-vpn-guard/network-decision/2",
              hostId: parsed.hostId,
              allowed: true,
              reason: "connected",
            }
          : {
              schema: "bb-vpn-guard/network-decision/2",
              hostId: parsed.hostId,
              allowed: false,
              reason: "vpn_unavailable",
            },
      ) as never;
    });

    const upstream = vi.fn(async () => Response.json({ id: "synthetic-ok", object: "list", data: [] }));
    await createAccountPoolPlugin({
      fetch: upstream,
      fetchIpv4: upstream,
      vpnPayload: async now => vpnProof(now, vpnConnected ? "connected" : "disconnected"),
    })(host.bb);
    const service = host.harness.behavior.runService("hub");
    cleanups.push(async () => { service.controller.abort(); await service.done; await host.harness.lifecycle.dispose(); await rm(dir, { recursive: true, force: true }); });

    await host.harness.behavior.callRpc("config.set", {
      [spec.configKey]: `https://${spec.prefix}.upstream.example/v1`,
      vpnGuardEnabled: true,
      vpnOnlyProviders: [spec.provider],
    });
    await host.harness.behavior.callRpc("account.add", {
      provider: spec.provider,
      source: { kind: "api-key", apiKey: `synthetic-${spec.provider}-key` },
      label: `synthetic-${spec.provider}`,
      priority: 10,
    });
    const env = await host.harness.behavior.resolveProviderEnv(spec.providerId, { threadId: "thread-1", projectId: "project-one", hostId: "host-one" });
    const token = env.find(entry => entry.name === spec.keyEnv)?.value as string;

    // 1. VPN policy enabled + verified VPN connected -> real Guard validator admits request.
    const allowedRes = await host.harness.behavior.fetchHttp("GET", `/${spec.prefix}/v1/models`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(allowedRes.status).toBe(200);
    await allowedRes.text();
    expect(guardProvidersSeen).toContain(spec.provider);
    expect(upstream).toHaveBeenCalledTimes(1);

    // 2. VPN unavailable -> refused without hitting upstream transport.
    vpnConnected = false;
    upstream.mockClear();
    const deniedRes = await host.harness.behavior.fetchHttp("GET", `/${spec.prefix}/v1/models`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(deniedRes.status).toBe(503);
    await deniedRes.text();
    expect(upstream).not.toHaveBeenCalled();
  });
});
