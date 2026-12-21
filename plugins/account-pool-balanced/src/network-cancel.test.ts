import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createClaudeAdapter } from "./claude-adapter.js";
import { createCodexAdapter } from "./codex-adapter.js";
import { NetworkFlights } from "./network-flights.js";
import { AccountStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";

function track(upstream: typeof fetch) {
  const stop = new AbortController();
  return new NetworkFlights(upstream, () => stop.signal, async () => {});
}

async function serve(statuses: number[], payload?: unknown) {
  const loopback = Object.values(networkInterfaces()).flat().find(a => a?.internal && a.family === "IPv4");
  if (!loopback) throw Error("Missing IPv4 loopback");
  const requests: Array<string | undefined> = [];
  let closed = 0;
  const server = createServer((request, response) => {
    const status = statuses[requests.length] ?? 500;
    requests.push(request.headers.authorization);
    response.writeHead(status);
    if (status === 200) return response.end(JSON.stringify(payload));
    // Keep the response open until the client discards it.
    response.once("close", () => { closed++; });
    response.write("unread");
  });
  server.listen(0, loopback.address);
  onTestFinished(async () => {
    const done = once(server, "close");
    server.close();
    server.closeAllConnections();
    await done;
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing bound address");
  return {
    url: `http://${address.address}:${address.port}/usage`,
    requests,
    expectClosed: () => vi.waitFor(() => expect(closed).toBe(statuses.filter(s => s !== 200).length)),
  };
}

it("releases the flight and closes an unread fetch response", async () => {
  const server = await serve([401]);
  const flights = track(fetch);
  const response = await flights.fetch("codex", server.url);
  expect(flights.size).toBe(1);
  await expect(response.body!.cancel()).resolves.toBeUndefined();
  expect(flights.size).toBe(0);
  await server.expectClosed();
});

it("handles an upstream stream that errors synchronously on abort", async () => {
  const flights = track(async (_, init) => new Response(new ReadableStream({
    start(controller) {
      init!.signal!.addEventListener("abort", () => controller.error(init!.signal!.reason));
    },
  })));
  const response = await flights.fetch("codex", "data:,");
  await expect(response.body!.cancel()).resolves.toBeUndefined();
  expect(flights.size).toBe(0);
});

it("aborts immediately even if reader cleanup stalls and later rejects", async () => {
  let signal!: AbortSignal;
  let reject!: (error: Error) => void;
  const cancel = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  const flights = track(async (_, init) => {
    signal = init!.signal!;
    return new Response(new ReadableStream({ cancel }));
  });
  const response = await flights.fetch("claude", "data:,");
  const reason = Error("discard");
  const done = response.body!.cancel(reason);
  expect(signal.reason).toBe(reason);
  expect(flights.size).toBe(0);
  expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
  await expect(Promise.race([done, setImmediate("pending")])).resolves.toBeUndefined();
  reject(Error("late cleanup failure"));
  await setImmediate();
});

describe.each(["codex", "claude"] as const)("%s usage through NetworkFlights", provider => {
  it.each([200, 401, 403, 429, 500])("preserves the result for final HTTP %i", async status => {
    const retry = status === 200 || status === 401;
    const server = await serve(retry ? [401, status] : [status], provider === "codex"
      ? { rate_limit: { primary_window: { used_percent: 40 } } }
      : { five_hour: { utilization: 40 } });
    const dataDir = await fs.mkdtemp(join(tmpdir(), "usage-"));
    onTestFinished(() => fs.rm(dataDir, { recursive: true, force: true }));
    const host = createFakePluginHost({ pluginId: "account-pool", dataDir });
    onTestFinished(() => host.harness.lifecycle.dispose());
    const accounts = new AccountStore(host.bb.storage.kv, join(dataDir, "secrets"));
    await accounts.initialize();
    const db = host.bb.storage.database();
    host.bb.storage.migrate(db, QUOTA_MIGRATIONS);
    const quotas = new QuotaStore(db);
    const secret = { kind: "oauth" as const, accessToken: "old", refreshToken: "unused", expiresAt: null };
    const account = await accounts.add({
      provider, kind: "oauth", label: "synthetic", email: null, accountUuid: randomUUID(),
      codexAccountId: "synthetic", subscriptionType: null, rateLimitTier: null, enabled: true, priority: 1,
    }, secret);
    const options = { usageUrl: server.url, refreshUrl: server.url, profileUrl: server.url };
    const adapter = provider === "codex" ? createCodexAdapter(options) : createClaudeAdapter(options);
    const flights = track(fetch);
    const rejected: Array<string | undefined> = [];
    const result = adapter.refreshUsage({
      accounts, account, quotas, now: Date.now,
      fetch: (url, init) => flights.fetch(provider, url, init),
      freshSecret: async token => {
        expect(flights.size).toBe(0);
        rejected.push(token);
        return token === undefined ? secret : { ...secret, accessToken: "new" };
      },
    });
    if (status === 200) {
      await expect(result).resolves.toBeUndefined();
      const quota = quotas.get(account.id);
      expect(provider === "codex" ? quota.limitWindows?.[0]?.utilization : quota.fiveHourUtilization).toBe(0.4);
    } else {
      await expect(result).rejects.toThrow(`HTTP ${status}`);
    }
    expect(rejected).toEqual(retry ? [undefined, "old"] : [undefined]);
    expect(server.requests).toEqual(retry ? ["Bearer old", "Bearer new"] : ["Bearer old"]);
    expect(flights.size).toBe(0);
    await server.expectClosed();
  });
});
