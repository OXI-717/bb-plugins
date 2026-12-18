import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { createAccountPoolPlugin } from "./server.js";

it("logs only the Cursor quota stage, reason and retry flag through the plugin logger", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cursor-quota-"));
  const { bb, harness } = createFakePluginHost({
    pluginId: "account-pool-balanced", dataDir,
    sdk: {
      hosts: { list: async () => [{ id: "host-one", name: "Fixture" }] },
      system: { providerStates: async () => ({ providers: [] }) },
      plugins: { list: async () => ({ plugins: [] }) },
    },
  });
  let now = Date.now();
  const usage = vi.fn(async () => Response.json({ error: "synthetic refusal" }));
  const fetch: typeof globalThis.fetch = async input => String(input).endsWith("/token")
    ? Response.json({ accessToken: "fixture" }) : usage();
  try {
    await bb.storage.kv.set("config", { vpnOnlyProviders: [], vpnPolicyVersion: 2 });
    await createAccountPoolPlugin({
      fetch, fetchIpv4: fetch, now: () => now,
      cursorExchangeUrl: "https://fixture.invalid/token", cursorUsageUrl: "https://fixture.invalid/usage",
    })(bb);
    const account = await harness.behavior.callRpc("account.add", {
      provider: "cursor", source: { kind: "api-key", apiKey: "synthetic" }, label: null, priority: 100,
    }) as { id: string };
    now += 300_001;
    usage.mockClear().mockRejectedValueOnce(Object.assign(Error(account.id), { code: "ECONNRESET" }));
    const service = harness.behavior.runService("hub");
    try {
      await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(2), { timeout: 3000 });
      const prefix = "Account Pooler cursor quota refresh ";
      const logs = harness.inspection.logEntries.filter(entry => entry.message.startsWith(prefix));
      expect(logs).toEqual([
        { level: "warn", message: prefix + '{"stage":"usage","reason":"network","retry":true}' },
        { level: "warn", message: prefix + '{"stage":"usage","reason":"refused","retry":false}' },
      ]);
    } finally {
      service.controller.abort();
      await service.done;
    }
  } finally {
    await harness.lifecycle.dispose();
    await rm(dataDir, { recursive: true, force: true });
  }
});
