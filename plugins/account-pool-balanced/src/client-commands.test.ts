import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { NO_CLIENT_LIMITS } from "./client-limits.js";
import { accountA, cleanup, directory, exit, onCleanup, proxyScope } from "./client-policy-test-fixture.js";
import type { ClientAccountScope } from "./client-scope.js";
import { createAccountPoolPlugin } from "./server.js";
import { vpnProof } from "./vpn-test-fixture.js";

afterEach(cleanup);

/** The installed plugin with its own stores, egress registry and command line. */
async function plugin() {
  const dataDir = await directory();
  const host = createFakePluginHost({ pluginId: "account-pool-balanced", dataDir, sdk: { hosts: { list: async () => [], get: async ({ hostId }: { hostId: string }) => makeHostResponse({ id: hostId }) },
    system: { config: async () => ({ primaryHostId: "fixture-host" }), providerStates: async () => ({ providers: [] }) } } });
  onCleanup(() => host.harness.lifecycle.dispose());
  const upstream = vi.fn<typeof fetch>(async () => Response.json({ id: "fixture-response" }));
  // The clock stands still, so waiting times are exact however long a step takes.
  const now = Date.now();
  await createAccountPoolPlugin({ fetch: upstream, fetchIpv4: upstream, now: () => now, vpnPayload: async at => vpnProof(at, "connected") })(host.bb);
  const api = host.harness.behavior;
  const service = api.runService("hub");
  onCleanup(async () => { service.controller.abort(); await service.done; });
  const output: string[] = [];
  const run = async (...argv: string[]) => {
    const result = await api.runCli(argv);
    output.push(result.stdout ?? "", result.stderr ?? "");
    return result;
  };
  const read = async (...argv: string[]) => {
    const result = await run(...argv);
    expect([result.exitCode, result.stderr ?? ""]).toEqual([0, ""]);
    expect(result.stdout!.trimEnd()).not.toContain("\n");
    return JSON.parse(result.stdout!);
  };
  return {
    output, run, read, upstream,
    change: (argv: string[], value: object) => run(...argv, "--change-json", JSON.stringify(value)),
    account: async (label: string) => (await api.callRpc("account.add",
      { provider: "claude", source: { kind: "api-key", apiKey: `${label}-key` }, label, priority: 1 }) as { id: string }).id,
    issue: async (name: string, scope?: ClientAccountScope) => {
      const file = path.join(dataDir, `${name}.token`);
      expect((await run("client", "add", name, "--output", file, "--project", "project",
        ...(scope ? ["--account-scope-json", JSON.stringify(scope)] : []))).exitCode).toBe(0);
      return (await fs.readFile(file, "utf8")).trim();
    },
    post: async (token: string, url = "/v1/messages", body = JSON.stringify({ model: "claude-fixture", messages: [] })) => {
      const response = await api.fetchHttp("POST", url, { headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
      await response.text();
      return response;
    },
    logged: () => host.harness.inspection.logEntries.map(entry => JSON.stringify(entry)).filter(line => line.includes("client limit")),
  };
}

it("reads and changes the limits of one key and applies them to its next request", async () => {
  const f = await plugin();
  await f.account("shared");
  const token = await f.issue("team"), other = await f.issue("other");
  const command = ["client", "limits", "team"];
  const expected = await f.read(...command);
  expect(expected).toEqual({ hostId: "external_team", projectId: "project", purpose: null, limits: NO_CLIENT_LIMITS,
    usage: { activeRequests: 0, requestsLast5h: 0, requestsLast24h: 0,
      codexLast24h: { responses: 0, withUsage: 0, cachedShare: null, averageInputTokens: null } }, revision: expect.any(String) });
  for (const limits of [{ maxRequestsPer5h: 0 }, { maxConcurrentRequests: 17 }, { minAccountRemaining5hPercent: 100 }, { unknown: 1 }, {}])
    expect((await f.change(command, { expected, limits })).exitCode).toBe(1);
  for (const argv of [["client", "limits"], ["client", "limits", "missing"], [...command, "extra"], [...command, "--change-json"],
    [...command, "--change-json", "{"], [...command, "--limits", "{}"]]) expect((await f.run(...argv)).exitCode).toBe(1);
  const changed = await f.change(command, { expected, limits: { maxRequestsPer5h: 1 } });
  expect(JSON.parse(changed.stdout!)).toMatchObject({ limits: { ...NO_CLIENT_LIMITS, maxRequestsPer5h: 1 } });
  expect((await f.change(command, { expected, limits: { maxRequestsPer5h: 2 } })).exitCode).toBe(1);

  expect((await f.post(token)).status).toBe(200);
  const refused = await f.post(token);
  expect([refused.status, refused.headers.get("x-bb-pool-error"), refused.headers.get("retry-after")]).toEqual([429, "POOL_CLIENT_REQUEST_LIMIT", "18001"]);
  expect((await f.post(token, "/v1/messages/count_tokens")).status).toBe(200);
  expect((await f.post(other)).status).toBe(200);
  expect(await f.read(...command)).toMatchObject({ limits: { maxRequestsPer5h: 1 }, usage: { activeRequests: 0, requestsLast5h: 1, requestsLast24h: 1 } });
  expect(f.logged()).toHaveLength(1);
  expect(f.logged()[0]).toContain(JSON.stringify('Account Pooler client limit {"hostId":"external_team","provider":"claude","reason":"window_5h"}').slice(1, -1));
  expect((await f.run("client", "revoke", "team")).exitCode).toBe(0);
  expect((await f.run(...command)).exitCode).toBe(1);
  for (const secret of [token, other, "shared-key"]) expect([...f.output, ...f.logged()].join("\n")).not.toContain(secret);
});

it("points a key only at accounts that already leave through its exit", async () => {
  const f = await plugin();
  const [first, second, elsewhere, tunnelled, unbound] = [await f.account("first"), await f.account("second"),
    await f.account("elsewhere"), await f.account("tunnelled"), await f.account("unbound")];
  const proxy = (id: string) => ({ id, version: 1, label: id, hostIds: ["fixture-host"], transport: "http-connect",
    endpoint: "http://proxy.example:18444/", secretRef: accountA, failure: "closed" });
  for (const profile of [proxy(exit.id), proxy("other-exit"), { id: "tunnel", version: 1, label: "tunnel", node: "fixture-node", hostIds: ["fixture-host"],
    transport: "ssh-connect", endpoint: "http://127.0.0.1:19081", dns: "remote", ipv4: true, ipv6: false, failure: "closed",
    expectedExit: ["192.0.2.1"], assurance: "proxy-enforced" }]) expect((await f.run("egress", "configure", JSON.stringify(profile))).exitCode).toBe(0);
  for (const [account, id] of [[first, exit.id], [second, exit.id], [elsewhere, "other-exit"], [tunnelled, "tunnel"]] as const)
    expect((await f.run("egress", "bind", account!, id, "1")).exitCode).toBe(0);
  const token = await f.issue("team", proxyScope(first!));
  const command = ["client", "scope", "team"];
  const expected = await f.read(...command);
  expect(expected).toEqual({ hostId: "external_team", projectId: "project", purpose: null, accountScope: proxyScope(first!), revision: expect.any(String) });

  const at = (id: string, version: number, ...accounts: string[]) => ({ ...proxyScope(...accounts), egress: { id, version } });
  const unknownAccount = "does not have", wrongProfile = "does not fit this scope mode", notBound = "must be bound";
  for (const [accountScope, reason] of [
    [proxyScope(accountA), unknownAccount], [proxyScope(second!, accountA), unknownAccount],
    [at(exit.id, 2, second!), wrongProfile], [at("missing", 1, second!), wrongProfile], [at("tunnel", 1, tunnelled!), wrongProfile],
    [proxyScope(elsewhere!), notBound], [proxyScope(second!, unbound!), notBound], [proxyScope(), "at least one account"],
  ] as const) {
    const refused = await f.change(command, { expected, accountScope });
    expect(refused).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(reason) });
    // The answer names no account.
    expect(refused.stderr).not.toMatch(/[0-9a-f]{8}-/);
  }
  for (const argv of [["client", "scope"], ["client", "scope", "missing"], [...command, "extra"], [...command, "--change-json"]])
    expect((await f.run(...argv)).exitCode).toBe(1);
  expect(await f.read(...command)).toEqual(expected);

  const changed = JSON.parse((await f.change(command, { expected, accountScope: proxyScope(second!, first!) })).stdout!);
  expect(changed).toMatchObject({ hostId: "external_team", accountScope: { accountIds: [first, second].sort() } });
  expect((await f.change(command, { expected, accountScope: proxyScope(second!) })).exitCode).toBe(1);
  // Accounts and exit may change together.
  expect((await f.change(command, { expected: changed, accountScope: at("other-exit", 1, elsewhere!) })).exitCode).toBe(0);
  expect(await f.read(...command)).toMatchObject({ accountScope: at("other-exit", 1, elsewhere!) });
  expect(f.output.join("\n")).not.toContain(token);
  expect(f.upstream).not.toHaveBeenCalled();
});

it("keeps a key with limits away from native executors, which work outside the hub", async () => {
  const f = await plugin();
  const token = await f.issue("team");
  const native = async () => (await f.post(token, "/native/agy", "{}")).status;
  expect(await native()).toBe(400);
  const command = ["client", "limits", "team"];
  await f.change(command, { expected: await f.read(...command), limits: { maxConcurrentRequests: 1 } });
  expect(await native()).toBe(401);
  await f.change(command, { expected: await f.read(...command), limits: { maxConcurrentRequests: null } });
  expect(await native()).toBe(400);
});
