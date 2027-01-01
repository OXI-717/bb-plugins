import Database from "better-sqlite3";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  accountPoolConfigSchema,
  accountSchema,
  statusReportSchema,
  statusSchema,
} from "./contracts.js";
import { createHub } from "./hub.js";
import { NativeQuota } from "./native-quota.js";
import { readOperationalStatus } from "./operational-status.js";
import { MONTHLY_WINDOW_MINUTES, UNANSWERED_PROBE_INTERVAL_MS, UNKNOWN_RESET_PROBE_INTERVAL_MS } from "./quota.js";
import { RequestJournal } from "./request-journal.js";
import { createAccountPoolPlugin, type AccountPoolPluginOptions } from "./server.js";
import {
  AccountStore,
  HubTokenStore,
  PoolAffinityStore,
  QUOTA_MIGRATIONS,
  QuotaStore,
} from "./store.js";
import { vpnProof } from "./vpn-test-fixture.js";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  vi.restoreAllMocks();
});

const MONTHLY_429_URL =
  "https://example.com/settings/subscription?token=synthetic-url-secret&plan=pro";

function monthlyLimit429(
  phrase: "monthly usage limit" | "billing cycle" = "monthly usage limit",
): Response {
  const message =
    phrase === "monthly usage limit"
      ? `You've reached your monthly usage limit for this billing cycle. Your quota will reset in the next cycle. To continue now, purchase extra usage or upgrade your plan: ${MONTHLY_429_URL}`
      : `Quota exhausted for this billing cycle: ${MONTHLY_429_URL}`;
  return Response.json(
    {
      error: {
        type: "exceeded_current_quota_error",
        message,
      },
    },
    { status: 429 },
  );
}

function deferred<T = Response>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function createKimiFixture(args: {
  accounts: Array<{ label: string; apiKey: string; priority: number }>;
  fetch: typeof fetch;
  now?: () => number;
  options?: Partial<AccountPoolPluginOptions>;
}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "kimi-monthly-"));
  const host = createFakePluginHost({
    pluginId: "account-pool",
    dataDir,
    sdk: {
      hosts: {
        list: async () => [{ id: "host-one", name: "One" }],
        get: async ({ hostId }: { hostId: string }) => makeHostResponse({ id: hostId }),
      },
      system: {
        providerStates: async () => ({ providers: [] }),
      },
      plugins: {
        list: async () => ({ plugins: [{ id: "account-pool", enabled: true }] }),
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          ({
            ...makeThreadResponse({
              id: threadId,
              projectId: "project-one",
              providerId: "acp-opencode-kimi",
            }),
            environment: { hostId: "host-one" },
          }) as never,
      },
    },
  });
  await host.bb.storage.kv.set("config", {
    kimiUpstreamBaseUrl: "https://upstream.example/coding/v1",
    vpnOnlyProviders: [],
    vpnPolicyVersion: 2,
  });
  const plugin = createAccountPoolPlugin({
    vpnPayload: async (timestamp) => vpnProof(timestamp, "connected"),
    kimiUsagesUrl: "https://usages.example/coding/v1/usages",
    fetch: args.fetch,
    fetchIpv4: args.fetch,
    now: args.now,
    ...args.options,
  });
  await plugin(host.bb);
  const added = [];
  for (const item of args.accounts) {
    added.push(
      accountSchema.parse(
        await host.harness.behavior.callRpc("account.add", {
          provider: "kimi",
          source: { kind: "api-key", apiKey: item.apiKey },
          label: item.label,
          priority: item.priority,
        }),
      ),
    );
  }
  const service = host.harness.behavior.runService("hub");
  await vi.waitFor(async () => {
    const result = await host.harness.behavior.runCli(["status", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(statusReportSchema.parse(JSON.parse(result.stdout)).accepting).toBe(true);
  });
  cleanups.push(async () => {
    service.controller.abort();
    await service.done;
    await host.harness.lifecycle.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const entries = await host.harness.behavior.resolveProviderEnv("acp-opencode-kimi", {
    threadId: "thread-kimi-one",
    projectId: "project-one",
    hostId: "host-one",
  });
  const token = entries.find((entry) => entry.name === "KIMI_API_KEY");
  if (token === undefined || typeof token.value !== "string") {
    throw new Error("Kimi pool token was not resolved.");
  }
  const poolToken: string = token.value;
  const send = (
    authToken = poolToken,
    body: Record<string, unknown> = { model: "kimi-k2", messages: [] },
    signal?: AbortSignal,
  ) =>
    host.harness.behavior.fetchHttp("POST", "/kimi/v1/messages", {
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": authToken,
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
  return { dataDir, host, accounts: added, token: token.value, send };
}

describe("Kimi monthly limit handling", () => {
  it("fails over to another Kimi account on monthly 429 and refuses with reason when none remain", async () => {
    let clock = Date.parse("2026-09-17T08:00:00.000Z");
    const keysUsed: string[] = [];
    let failSecond = false;
    const fixture = await createKimiFixture({
      now: () => clock,
      accounts: [
        { label: "kimi-one", apiKey: "kimi-test-one", priority: 100 },
        { label: "kimi-two", apiKey: "kimi-test-two", priority: 200 },
      ],
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith("https://usages.example/")) {
          return Response.json({
            usage: { limit: "100", used: "10", remaining: "90", resetTime: clock + 86_400_000 },
            limits: [
              {
                window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
                detail: { limit: "100", used: "5", remaining: "95", resetTime: clock + 3_600_000 },
              },
            ],
          });
        }
        const key = request.headers.get("x-api-key") ?? "";
        keysUsed.push(key);
        if (key === "kimi-test-one") return monthlyLimit429("monthly usage limit");
        if (failSecond) return monthlyLimit429("billing cycle");
        return Response.json({ id: "msg-ok", servedBy: "two" });
      },
    });

    const first = await fixture.send();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ id: "msg-ok", servedBy: "two" });
    expect(keysUsed).toEqual(["kimi-test-one", "kimi-test-two"]);

    // Next request skips the monthly-exhausted first account directly.
    const second = await fixture.send();
    expect(second.status).toBe(200);
    await second.text();
    expect(keysUsed).toEqual([
      "kimi-test-one",
      "kimi-test-two",
      "kimi-test-two",
    ]);

    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    const firstSummary = status.accounts.find((a) => a.id === fixture.accounts[0]!.id);
    expect(firstSummary).toMatchObject({
      status: "exhausted",
      eligible: false,
      error: null,
    });
    expect(firstSummary?.limitWindows).toEqual(
      expect.arrayContaining([
        {
          slot: "secondary",
          windowMinutes: MONTHLY_WINDOW_MINUTES,
          utilization: 1,
          resetAt: null,
          status: "rejected",
          observedAt: clock,
          source: "header",
        },
      ]),
    );

    // Exhaust the second account too: Pooler refuses with monthly limit reason and unknown reset.
    failSecond = true;
    const refused = await fixture.send();
    expect(refused.status).toBe(400);
    expect(refused.headers.get("x-bb-pool-error")).toBe("POOL_QUOTA_EXHAUSTED");
    expect(refused.headers.get("retry-after")).toBeNull();
    const refusedPayload = (await refused.json()) as {
      type: string;
      error: { code: string; message: string };
    };
    expect(refusedPayload.type).toBe("error");
    expect(refusedPayload.error.code).toBe("POOL_QUOTA_EXHAUSTED");
    expect(refusedPayload.error.message).toContain("месячный лимит");
    expect(refusedPayload.error.message).toContain("Когда откроется, неизвестно / Opening time unknown.");

    // External client gets 403 with the same clear reason without hitting upstream.
    const countBeforeExternal = keysUsed.length;
    const tokenFile = path.join(fixture.dataDir, "external.token");
    expect(
      (
        await fixture.host.harness.behavior.runCli([
          "client",
          "add",
          "kimi-client",
          "--project",
          "project-one",
          "--output",
          tokenFile,
        ])
      ).exitCode,
    ).toBe(0);
    const externalToken = (await fs.readFile(tokenFile, "utf8")).trim();
    const externalRefusal = await fixture.send(externalToken);
    expect(externalRefusal.status).toBe(403);
    expect(externalRefusal.headers.get("x-bb-pool-error")).toBe("POOL_QUOTA_EXHAUSTED");
    const externalPayload = (await externalRefusal.json()) as {
      error: { message: string };
    };
    expect(externalPayload.error.message).toContain("месячный лимит");
    expect(keysUsed).toHaveLength(countBeforeExternal);
  });

  it("keeps ordinary Kimi 429s and oversized 429 bodies unchanged for the client without monthly exhaustion", async () => {
    let clock = Date.parse("2026-09-17T08:00:00.000Z");
    const ordinaryBodies = [
      JSON.stringify({
        error: { type: "rate_limit_error", message: "Too many requests, slow down" },
      }),
      JSON.stringify({
        error: {
          type: "exceeded_current_quota_error",
          message: "Concurrent request limit reached",
        },
      }),
      JSON.stringify({
        error: {
          type: "exceeded_current_quota_error",
          message: "You've reached your monthly usage limit " + "x".repeat(20_000),
        },
      }),
    ];
    let step = -1;
    const fixture = await createKimiFixture({
      now: () => clock,
      accounts: [{ label: "kimi-one", apiKey: "kimi-test-ordinary", priority: 100 }],
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith("https://usages.example/")) {
          return Response.json({
            usage: { limit: "100", used: "10", remaining: "90", resetTime: clock + 86_400_000 },
          });
        }
        if (step < 0) return Response.json({ id: "warm-affinity" });
        return new Response(ordinaryBodies[step]!, {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "60",
          },
        });
      },
    });

    const affinityBody = {
      model: "kimi-k2",
      metadata: { user_id: JSON.stringify({ session_id: "session-affinity-1" }) },
      messages: [],
    };
    const warm = await fixture.send(fixture.token, affinityBody);
    expect(warm.status).toBe(200);
    await warm.text();

    for (let index = 0; index < ordinaryBodies.length; index += 1) {
      step = index;
      const response = await fixture.send(fixture.token, affinityBody);
      expect(response.status).toBe(429);
      expect(await response.text()).toBe(ordinaryBodies[index]);
      const status = statusSchema.parse(
        await fixture.host.harness.behavior.callRpc("status.get", null),
      );
      const account = status.accounts[0]!;
      expect(account.status).toBe("held");
      expect(
        account.limitWindows.some((w) => w.windowMinutes === MONTHLY_WINDOW_MINUTES),
      ).toBe(false);
      // Advance past the 60s hold so the next case hits upstream cleanly.
      clock += 61_000;
    }
  });

  it("keeps the monthly mark across free 5h/7d usage refreshes and surfaces it in status, thread header and operational status", async () => {
    let clock = Date.parse("2026-09-17T08:00:00.000Z");
    let firstOk = true;
    const fixture = await createKimiFixture({
      now: () => clock,
      accounts: [{ label: "kimi-one", apiKey: "kimi-test-refresh", priority: 100 }],
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith("https://usages.example/")) {
          return Response.json({
            usage: { limit: "100", used: "12", remaining: "88", resetTime: clock + 86_400_000 },
            limits: [
              {
                window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
                detail: { limit: "100", used: "8", remaining: "92", resetTime: clock + 3_600_000 },
              },
            ],
          });
        }
        if (firstOk) {
          firstOk = false;
          return Response.json({ id: "initial-ok" });
        }
        return monthlyLimit429("monthly usage limit");
      },
    });

    // Establish thread observation first so thread.account reports this account.
    const initial = await fixture.send();
    expect(initial.status).toBe(200);
    // The account stays busy until the client has read the answer.
    await initial.text();
    const rejectedAt = (clock += 5_000);
    const refused = await fixture.send();
    expect(refused.status).toBe(400);
    expect(refused.headers.get("x-bb-pool-error")).toBe("POOL_QUOTA_EXHAUSTED");

    // Refresh free 5h and 7d usage windows 10 minutes later: monthly rejection must survive untouched.
    clock += 10 * 60_000;
    await fixture.host.harness.behavior.callRpc("account.refreshUsage", {
      accountId: fixture.accounts[0]!.id,
    });
    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    const account = status.accounts[0]!;
    expect(account.status).toBe("exhausted");
    expect(account.eligible).toBe(false);
    expect(account.fiveHourUtilization).toBe(0.08);
    expect(account.sevenDayUtilization).toBe(0.12);
    expect(account.limitWindows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ windowMinutes: 300, utilization: 0.08 }),
        {
          slot: "secondary",
          windowMinutes: MONTHLY_WINDOW_MINUTES,
          utilization: 1,
          resetAt: null,
          status: "rejected",
          observedAt: rejectedAt,
          source: "header",
        },
      ]),
    );

    // bb pool status displays 30d=100% reset unknown and exhausted status.
    const cliStatus = await fixture.host.harness.behavior.runCli(["status"]);
    expect(cliStatus.exitCode).toBe(0);
    expect(cliStatus.stdout).toContain("30d=100% reset unknown");
    expect(cliStatus.stdout).toContain("\texhausted");

    // Thread header RPCs show the exhausted monthly window with unknown reset.
    const threadAccount = (await fixture.host.harness.behavior.callRpc("thread.account", {
      threadId: "thread-kimi-one",
    })) as { state: string; account: { status: string; limitWindows: unknown[] } };
    expect(threadAccount.state).toBe("observed");
    expect(threadAccount.account.status).toBe("exhausted");
    expect(threadAccount.account.limitWindows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          windowMinutes: MONTHLY_WINDOW_MINUTES,
          status: "rejected",
          resetAt: null,
        }),
      ]),
    );
    const choices = (await fixture.host.harness.behavior.callRpc("thread.accountChoices", {
      threadId: "thread-kimi-one",
    })) as { available: boolean; accounts: Array<{ id: string; state: string; until: number | null }> };
    expect(choices.available).toBe(true);
    expect(choices.accounts).toEqual([
      expect.objectContaining({
        id: fixture.accounts[0]!.id,
        state: "exhausted",
        until: null,
      }),
    ]);

    // Operational status projects the monthly window at 0% remaining with null reset.
    const quotas = new QuotaStore(fixture.host.bb.storage.database(), () => clock);
    const snapshot = await readOperationalStatus({
      accounts: { list: async () => [fixture.accounts[0]!] },
      quotas,
      nativeSessions: {
        accounts: async () => ({ managed: false, selectionRevision: "r", accounts: [] }),
      },
      nativeQuota: new NativeQuota(async () => [], async () => ({}) as never, () => clock),
      now: () => clock,
      httpInFlight: () => 0,
      nativeAdmission: () => "open",
    });
    expect(snapshot.accounts[0]?.windows).toEqual(
      expect.arrayContaining([
        {
          windowMinutes: MONTHLY_WINDOW_MINUTES,
          remainingPercent: 0,
          resetAt: null,
          observedAt: rejectedAt,
        },
      ]),
    );

    // Budget endpoint must not report budgetReady: true while monthly limit is rejected.
    const tokenFile = path.join(fixture.dataDir, "budget.token");
    expect(
      (
        await fixture.host.harness.behavior.runCli([
          "client",
          "add",
          "budget-kimi",
          "--project",
          "project-one",
          "--output",
          tokenFile,
        ])
      ).exitCode,
    ).toBe(0);
    const budgetToken = (await fs.readFile(tokenFile, "utf8")).trim();
    const budgetRes = await fixture.host.harness.behavior.fetchHttp("GET", "/budget/kimi", {
      headers: { authorization: `Bearer ${budgetToken}` },
    });
    expect(budgetRes.status).toBe(200);
    expect(await budgetRes.json()).toMatchObject({
      accounts: [{ accountId: fixture.accounts[0]!.id, eligible: false, budgetReady: false }],
    });
  });

  it("allows strictly one probe request per hour, extends on repeat 429 and clears on success", async () => {
    let clock = Date.parse("2026-09-17T08:00:00.000Z");
    let modelCalls = 0;
    let probeGate: ReturnType<typeof deferred<Response>> | null = null;
    let nextResponse: () => Response = () => monthlyLimit429("monthly usage limit");

    const fixture = await createKimiFixture({
      now: () => clock,
      accounts: [{ label: "kimi-one", apiKey: "kimi-test-probe", priority: 100 }],
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith("https://usages.example/")) {
          return Response.json({
            usage: { limit: "100", used: "0", remaining: "100", resetTime: clock + 86_400_000 },
          });
        }
        modelCalls += 1;
        if (probeGate !== null) {
          const gate = probeGate;
          probeGate = null;
          return gate.promise;
        }
        return nextResponse();
      },
    });

    // Initial monthly 429 at T0.
    expect((await fixture.send()).status).toBe(400);
    expect(modelCalls).toBe(1);

    // Just before 1 hour: still blocked, zero upstream calls.
    clock += UNKNOWN_RESET_PROBE_INTERVAL_MS - 1;
    expect((await fixture.send()).status).toBe(400);
    expect(modelCalls).toBe(1);

    // At T0 + 1 hour: two concurrent requests arrive; strictly ONE hits upstream.
    clock += 1;
    const heldProbe = deferred<Response>();
    probeGate = heldProbe;
    const probeReq = fixture.send();
    await vi.waitFor(() => expect(modelCalls).toBe(2));

    const concurrentReq = await fixture.send();
    expect(concurrentReq.status).toBe(400);
    expect(concurrentReq.headers.get("x-bb-pool-error")).toBe("POOL_QUOTA_EXHAUSTED");
    expect(modelCalls).toBe(2);

    // Probe returns the same monthly 429 -> extends by another full hour.
    heldProbe.resolve(monthlyLimit429("billing cycle"));
    expect((await probeReq).status).toBe(400);

    // 59 minutes after the failed probe -> still blocked, zero upstream calls.
    clock += UNKNOWN_RESET_PROBE_INTERVAL_MS - 60_000;
    expect((await fixture.send()).status).toBe(400);
    expect(modelCalls).toBe(2);

    // 1 hour after the failed probe -> one probe succeeds and clears the monthly mark.
    clock += 60_000;
    nextResponse = () => Response.json({ id: "recovered-1" });
    const recovered = await fixture.send();
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ id: "recovered-1" });
    expect(modelCalls).toBe(3);

    const status = statusSchema.parse(
      await fixture.host.harness.behavior.callRpc("status.get", null),
    );
    expect(status.accounts[0]?.status).toBe("ready");
    expect(status.accounts[0]?.eligible).toBe(true);
    expect(
      status.accounts[0]?.limitWindows.some(
        (w) => w.windowMinutes === MONTHLY_WINDOW_MINUTES,
      ),
    ).toBe(false);

    // Subsequent requests proceed immediately without waiting another hour.
    nextResponse = () => Response.json({ id: "recovered-2" });
    const afterRecovery = await fixture.send();
    expect(afterRecovery.status).toBe(200);
    expect(await afterRecovery.json()).toEqual({ id: "recovered-2" });
    expect(modelCalls).toBe(4);
  });

  it("keeps the monthly mark when a request accepted before the limit succeeds later", async () => {
    const early = deferred<Response>();
    let modelCalls = 0;
    const fixture = await createKimiFixture({
      accounts: [{ label: "kimi-one", apiKey: "kimi-test-late", priority: 100 }],
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith("https://usages.example/")) return Response.json({});
        modelCalls += 1;
        return modelCalls === 1 ? early.promise : monthlyLimit429("monthly usage limit");
      },
    });
    const accepted = fixture.send();
    await vi.waitFor(() => expect(modelCalls).toBe(1));
    expect((await fixture.send()).status).toBe(400);
    expect(modelCalls).toBe(2);

    early.resolve(Response.json({ id: "accepted-before-limit" }));
    const answer = await accepted;
    expect(answer.status).toBe(200);
    await answer.text();

    expect((await fixture.send()).status).toBe(400);
    expect(modelCalls).toBe(2);
  });

  it("allows one new check a minute after a client cancels the hourly check", async () => {
    const recovered = deferred<Response>();
    let clock = Date.parse("2026-09-17T08:00:00.000Z");
    let modelCalls = 0;
    const fixture = await createKimiFixture({
      now: () => clock,
      accounts: [{ label: "kimi-one", apiKey: "kimi-test-cancel", priority: 100 }],
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith("https://usages.example/")) return Response.json({});
        modelCalls += 1;
        if (modelCalls === 2) {
          return new Promise<Response>((_resolve, reject) => {
            // The signal of a Request goes quiet once the Request itself is collected.
            const signal = init!.signal!;
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        return modelCalls === 1 ? monthlyLimit429("monthly usage limit") : recovered.promise;
      },
    });
    expect((await fixture.send()).status).toBe(400);

    clock += UNKNOWN_RESET_PROBE_INTERVAL_MS;
    const client = new AbortController();
    const cancelled = Promise.resolve(fixture.send(undefined, undefined, client.signal)).catch(() => null);
    await vi.waitFor(() => expect(modelCalls).toBe(2));
    // The minute starts when the client leaves, however long the check had been waiting.
    clock += 5 * UNANSWERED_PROBE_INTERVAL_MS;
    client.abort();
    await cancelled;

    expect((await fixture.send()).status).toBe(400);
    clock += UNANSWERED_PROBE_INTERVAL_MS - 1;
    expect((await fixture.send()).status).toBe(400);
    expect(modelCalls).toBe(2);
    clock += 1;
    const next = fixture.send();
    await vi.waitFor(() => expect(modelCalls).toBe(3));
    expect((await fixture.send()).status).toBe(400);
    expect(modelCalls).toBe(3);
    recovered.resolve(Response.json({ id: "recovered" }));
    expect((await next).status).toBe(200);
  });

  it("waits the full hour after any refusal of Kimi, also when the client left while reading it", async () => {
    let clock = Date.parse("2026-09-17T08:00:00.000Z");
    let modelCalls = 0;
    const client = new AbortController();
    const fixture = await createKimiFixture({
      now: () => clock,
      accounts: [{ label: "kimi-one", apiKey: "kimi-test-refused", priority: 100 }],
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.startsWith("https://usages.example/")) return Response.json({});
        modelCalls += 1;
        if (modelCalls === 1) return monthlyLimit429("monthly usage limit");
        if (modelCalls === 2) return Response.json({ error: { type: "server_error", message: "synthetic" } }, { status: 500 });
        // The client leaves while the text of the refusal is still on its way.
        if (modelCalls === 3) return new Response(new ReadableStream({
          pull() { client.abort(); return new Promise(() => undefined); },
        }, { highWaterMark: 0 }), { status: 429 });
        return Response.json({ id: "recovered" });
      },
    });
    expect((await fixture.send()).status).toBe(400);
    clock += UNKNOWN_RESET_PROBE_INTERVAL_MS;
    for (const [sent, signal] of [[2, undefined], [3, client.signal]] as const) {
      await Promise.resolve(fixture.send(undefined, undefined, signal)).catch(() => null);
      expect(modelCalls).toBe(sent);
      clock += UNKNOWN_RESET_PROBE_INTERVAL_MS - 1;
      expect((await fixture.send()).status).toBe(400);
      expect(modelCalls).toBe(sent);
      clock += 1;
    }
    expect((await fixture.send()).status).toBe(200);
  });

  it("persists the monthly mark across Pooler restart and keeps secrets and subscription URLs out of journals", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kimi-monthly-restart-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "pool.sqlite");
    const journalPath = path.join(dir, "recent.json");
    const apiKey = "kimi-test-restart";
    let clock = Date.parse("2026-09-17T08:00:00.000Z");

    const host = createFakePluginHost({ pluginId: "account-pool", dataDir: dir });
    cleanups.push(() => host.harness.lifecycle.dispose());
    const accounts = new AccountStore(host.bb.storage.kv, path.join(dir, "accounts"));
    const account = await accounts.add(
      {
        provider: "kimi",
        kind: "api-key",
        label: "kimi-persist",
        email: null,
        accountUuid: null,
        subscriptionType: null,
        rateLimitTier: null,
        enabled: true,
        priority: 100,
      },
      { kind: "api-key", apiKey },
    );
    const tokens = new HubTokenStore(path.join(dir, "tokens"));
    const token = await tokens.forThread("host-one", "project-one", "thr_synthetic1");
    const settings = accountPoolConfigSchema.parse({
      kimiUpstreamBaseUrl: "https://upstream.example/coding/v1",
      vpnOnlyProviders: [],
      vpnPolicyVersion: 2,
    });

    let upstreamCalls = 0;
    let upstreamReply: () => Response = () => monthlyLimit429("monthly usage limit");
    const upstreamFetch: typeof fetch = async (input) => {
      if (String(input).startsWith("https://usages.example/")) {
        return Response.json({});
      }
      upstreamCalls += 1;
      return upstreamReply();
    };
    const makeRequest = () =>
      new Request("http://pool.local/kimi/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": token,
        },
        body: JSON.stringify({ model: "kimi-k2", messages: [] }),
      });

    // Run 1: trigger monthly 429, flush journal, stop hub and close SQLite.
    const db1 = new Database(dbPath);
    for (const sql of QUOTA_MIGRATIONS) db1.exec(sql);
    const journal1 = new RequestJournal(journalPath, () => clock);
    await journal1.initialize();
    const hub1 = createHub({
      route: "/pool",
      kimiUsagesUrl: "https://usages.example/coding/v1/usages",
      accounts,
      quotas: new QuotaStore(db1, () => clock),
      affinity: new PoolAffinityStore(db1),
      hubTokens: tokens,
      journal: journal1,
      getSettings: () => settings,
      fetch: upstreamFetch,
      fetchIpv4: upstreamFetch,
      now: () => clock,
    });
    const stop1 = new AbortController();
    const running1 = hub1.start(stop1.signal);
    const firstRefusal = await hub1.handle(makeRequest(), "kimi");
    expect(firstRefusal.status).toBe(400);
    const firstRefusalText = await firstRefusal.text();
    expect(firstRefusalText).toContain("месячный лимит");
    expect(firstRefusalText).not.toContain(apiKey);
    expect(firstRefusalText).not.toContain("synthetic-url-secret");
    expect(firstRefusalText).not.toContain("example.com/settings/subscription");
    expect(upstreamCalls).toBe(1);

    const journalSnapshot = JSON.stringify(journal1.snapshot());
    expect(journalSnapshot).not.toContain(apiKey);
    expect(journalSnapshot).not.toContain("synthetic-url-secret");
    expect(journalSnapshot).not.toContain("example.com/settings/subscription");
    await journal1.close();
    const persistedJournal = await fs.readFile(journalPath, "utf8");
    expect(persistedJournal).not.toContain(apiKey);
    expect(persistedJournal).not.toContain("synthetic-url-secret");
    expect(persistedJournal).not.toContain("example.com/settings/subscription");

    stop1.abort();
    await running1;
    db1.close();

    // Run 2: reopen SQLite with a brand-new QuotaStore & Hub (simulating full Pooler restart).
    const db2 = new Database(dbPath);
    cleanups.push(async () => db2.close());
    const hub2 = createHub({
      route: "/pool",
      kimiUsagesUrl: "https://usages.example/coding/v1/usages",
      accounts,
      quotas: new QuotaStore(db2, () => clock),
      affinity: new PoolAffinityStore(db2),
      hubTokens: tokens,
      getSettings: () => settings,
      fetch: upstreamFetch,
      fetchIpv4: upstreamFetch,
      now: () => clock,
    });
    const stop2 = new AbortController();
    const running2 = hub2.start(stop2.signal);
    cleanups.push(async () => {
      stop2.abort();
      await running2;
    });

    const restartedStatus = await hub2.status();
    const restoredAccount = restartedStatus.accounts.find((a) => a.id === account.id);
    expect(restoredAccount?.status).toBe("exhausted");
    expect(restoredAccount?.limitWindows).toEqual([
      {
        slot: "secondary",
        windowMinutes: MONTHLY_WINDOW_MINUTES,
        utilization: 1,
        resetAt: null,
        status: "rejected",
        observedAt: clock,
        source: "header",
      },
    ]);
    expect(JSON.stringify(restartedStatus)).not.toContain(apiKey);
    expect(JSON.stringify(restartedStatus)).not.toContain("synthetic-url-secret");

    // 30 minutes after restart: still blocked without hitting upstream.
    clock += 30 * 60_000;
    const stillBlocked = await hub2.handle(makeRequest(), "kimi");
    expect(stillBlocked.status).toBe(400);
    expect(upstreamCalls).toBe(1);

    // 1 hour after the original rejection (spanning restart): probe passes and clears on 200.
    clock += 30 * 60_000;
    upstreamReply = () => Response.json({ id: "post-restart-ok" });
    const probed = await hub2.handle(makeRequest(), "kimi");
    expect(probed.status).toBe(200);
    expect(await probed.json()).toEqual({ id: "post-restart-ok" });
    expect(upstreamCalls).toBe(2);
    expect((await hub2.status()).accounts[0]?.status).toBe("ready");
  });
});
