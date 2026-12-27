import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { accountPoolConfigSchema, DEFAULT_ACCOUNT_POOL_CONFIG, providerSchema, type PoolProvider } from "./contracts.js";
import { guardDecision, serverGuardRead } from "./guard-server.js";
import { createGuardNetworkCheck } from "./guard-network.js";
import { VpnRequiredError } from "./network-errors.js";
import { createAccountPoolPlugin } from "./server.js";
import { configVpnOnly, parseVpnOnly, separateVpnOnly, VPN_ONLY_KEY } from "./vpn-only-store.js";
import { createVpnPolicy } from "./vpn-policy.js";
import { vpnProof } from "./vpn-test-fixture.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const run of cleanup.splice(0).reverse()) await run(); });

/** The field exactly as versions up to 0.4.169 read it. */
const oldField = z.array(z.enum(["codex", "claude", "cursor", "devin", "neuraldeep", "agy"])).max(6)
  .refine(value => new Set(value).size === value.length);
const separate = ["kimi", "zai", "opencode-go", "opendesign", "grok"] as const;

async function start(stored: Record<string, unknown> = {}) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "vpn-only-"));
  cleanup.push(() => fs.rm(dataDir, { recursive: true, force: true }));
  const host = createFakePluginHost({ pluginId: "account-pool-balanced", dataDir,
    sdk: { hosts: { list: async () => [] }, system: { providerStates: async () => ({ providers: [] }) } } });
  cleanup.push(() => host.harness.lifecycle.dispose());
  for (const [key, value] of Object.entries(stored)) await host.bb.storage.kv.set(key, value);
  await createAccountPoolPlugin()(host.bb);
  const rpc = host.harness.behavior.callRpc;
  const read = async (key: string) => host.bb.storage.kv.get<any>(key);
  const providers = async () => accountPoolConfigSchema.parse(await rpc("config.get", null)).vpnOnlyProviders;
  return { rpc, read, providers, stored: async () => ({ config: await read("config"), [VPN_ONLY_KEY]: await read(VPN_ONLY_KEY) }) };
}

it("keeps saved choices and leaves the new switches off after an update", async () => {
  const pool = await start({ config: { ...DEFAULT_ACCOUNT_POOL_CONFIG, vpnOnlyProviders: ["neuraldeep", "codex"], switchThreshold: .9 } });
  expect(await pool.providers()).toEqual(["neuraldeep", "codex"]);
  expect(await pool.read("config")).toMatchObject({ vpnOnlyProviders: ["neuraldeep", "codex"], switchThreshold: .9 });
  expect(await pool.read(VPN_ONLY_KEY)).toBeUndefined();
  expect(await (await start()).providers()).toEqual(["codex", "claude", "cursor", "devin"]);
});

it("stores every provider so that 0.4.169 still reads the settings, and finds the choice again later", async () => {
  const pool = await start();
  const all: PoolProvider[] = [...providerSchema.options];
  await pool.rpc("config.set", { vpnOnlyProviders: all });
  expect(new Set(await pool.providers())).toEqual(new Set(all));
  await pool.rpc("config.set", { switchThreshold: .8 });
  const written = await pool.stored();
  expect(oldField.parse(written.config.vpnOnlyProviders)).toHaveLength(6);
  expect([...written[VPN_ONLY_KEY]].sort()).toEqual([...separate].sort());

  // The old version reads and saves its own part, and leaves the record alone.
  const old = { ...written.config, vpnOnlyProviders: oldField.parse(["codex"]) };
  const again = await start({ ...written, config: old });
  expect(new Set(await again.providers())).toEqual(new Set(["codex", ...separate]));

  await again.rpc("config.set", { vpnOnlyProviders: ["codex", "grok"] });
  expect(await again.stored()).toMatchObject({ config: { vpnOnlyProviders: ["codex"] }, [VPN_ONLY_KEY]: ["grok"] });
  await again.rpc("config.set", { vpnOnlyProviders: [] });
  expect(await (await start(await again.stored())).providers()).toEqual([]);
});

it("skips a provider of a later version and one that belongs to the settings", () => {
  expect(parseVpnOnly(["grok", "later-provider", "codex", "grok"])).toEqual(["grok"]);
  expect(parseVpnOnly(undefined)).toEqual([]);
  expect([...configVpnOnly([...providerSchema.options]), ...separateVpnOnly([...providerSchema.options])]).toHaveLength(providerSchema.options.length);
});

it.each(separate)("requires a verified VPN for %s only while its switch is on", async provider => {
  const now = 1_800_000_000_000;
  let connected = false;
  const settings = accountPoolConfigSchema.parse({});
  const policy = createVpnPolicy(() => settings, () => now, async at => vpnProof(at, connected ? "connected" : "disconnected"));
  await policy.assert(provider);
  settings.vpnOnlyProviders = [provider];
  await expect(policy.assert(provider)).rejects.toBeInstanceOf(VpnRequiredError);
  connected = true;
  await policy.assert(provider);
});

it.each(["kimi", "zai"] as const)("asks Guard about the machine for %s, and only while its switch is on", async provider => {
  let reason = "direct";
  const asked = vi.fn(async (hostId: string, _provider: PoolProvider) => ({
    schema: "bb-vpn-guard/network-decision/2", hostId, allowed: reason !== "manual_block", reason }));
  const check = createGuardNetworkCheck(serverGuardRead({ serverHost: async () => "host-synthetic", decision: guardDecision(asked, asked) }));
  const settings = accountPoolConfigSchema.parse({ vpnGuardEnabled: true });
  const policy = createVpnPolicy(() => settings, Date.now, async () => null, check);
  await policy.assert(provider);
  expect(asked).not.toHaveBeenCalled();
  settings.vpnOnlyProviders = [provider];
  await policy.assert(provider);
  expect(asked.mock.calls.map(call => call[1])).toEqual(["opencode-go"]);
  reason = "connected";
  await expect(policy.assert(provider), "the pool still needs its own evidence").rejects.toBeInstanceOf(VpnRequiredError);
  reason = "manual_block";
  await expect(policy.assert(provider)).rejects.toMatchObject({ code: "VPN_GUARD_BLOCKED" });
});
