import { describe, expect, it, vi } from "vitest";
import {
  createOpenDesignAdapter,
  normalizeOpenDesignApiUrl,
  openDesignLinkV1,
  openDesignQuotaFromUsage,
} from "./opendesign-adapter.js";
import { OpenDesignConnectionRejectedError } from "./api-key-errors.js";
import { DEFAULT_ACCOUNT_POOL_CONFIG, EMPTY_FAMILY_WEEKLY, type AccountQuota, type AccountSecret } from "./contracts.js";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const RESET = "2027-01-02T00:00:00.000Z";

function previousQuota(): AccountQuota {
  return {
    accountId: "11111111-1111-4111-8111-111111111111",
    fiveHourUtilization: null,
    fiveHourResetAt: null,
    fiveHourStatus: null,
    sevenDayUtilization: null,
    sevenDayResetAt: null,
    sevenDayStatus: null,
    representativeClaim: null,
    familyWeekly: EMPTY_FAMILY_WEEKLY,
    limitWindows: [],
    observedAt: NOW - 60_000,
    heldUntil: NOW + 30_000,
    error: null,
  };
}

const CONNECTED_SECRET: AccountSecret = {
  kind: "opendesign",
  runtimeKey: "synthetic-runtime-key",
  controlKey: "synthetic-control-key",
  controlKeyId: "control-key-id",
  workspaceId: "ws-synthetic",
  workspaceName: "Personal",
  apiUrl: "https://api.example.test",
  linkUrl: "https://link.example.test",
  userId: "user-synthetic",
};

const API_KEY_SECRET: AccountSecret = { kind: "api-key", apiKey: "synthetic-api-key" };

const ACCOUNT = {
  id: "11111111-1111-4111-8111-111111111111",
  provider: "opendesign",
  kind: "oauth",
  label: "OpenDesign fixture",
  email: "user@example.test",
  accountUuid: null,
  subscriptionType: null,
  rateLimitTier: null,
  enabled: true,
  priority: 100,
  createdAt: 1,
  updatedAt: 1,
} as never;

describe("OpenDesign adapter", () => {
  it("normalizes control and Link addresses", () => {
    expect(normalizeOpenDesignApiUrl("https://api.example.test/")).toBe("https://api.example.test");
    expect(normalizeOpenDesignApiUrl("https://api.example.test/api/")).toBe("https://api.example.test");
    expect(openDesignLinkV1("https://link.example.test/")).toBe("https://link.example.test/v1");
    expect(openDesignLinkV1("https://link.example.test/v1/")).toBe("https://link.example.test/v1");
  });

  it("routes API-key and connected accounts to the Link gateway with their headers", () => {
    const adapter = createOpenDesignAdapter();
    const settings = { ...DEFAULT_ACCOUNT_POOL_CONFIG, opendesignUpstreamBaseUrl: "https://configured.example.test/v1" };
    const request = (suffix: string) => new Request(
      `https://hub.example/api/v1/plugins/account-pool/http/opendesign/v1/${suffix}`,
      { method: "POST" },
    );
    expect(adapter.upstreamUrl(request("responses"), settings, undefined, ACCOUNT, API_KEY_SECRET).toString())
      .toBe("https://configured.example.test/v1/responses");
    const linked = adapter.upstreamUrl(request("chat/completions"), settings, undefined, ACCOUNT, CONNECTED_SECRET);
    expect(linked.toString()).toBe("https://link.example.test/v1/chat/completions");

    const apiHeaders = adapter.requestHeaders(
      new Headers({ authorization: "Bearer pool-token", "x-api-key": "pool-token", "x-extra": "kept" }),
      ACCOUNT,
      API_KEY_SECRET,
    );
    expect(apiHeaders.get("authorization")).toBe("Bearer synthetic-api-key");
    expect(apiHeaders.get("x-api-key")).toBe("synthetic-api-key");
    expect(apiHeaders.get("x-vela-workspace-id")).toBeNull();
    expect(apiHeaders.get("x-extra")).toBe("kept");

    const linkedHeaders = adapter.requestHeaders(
      new Headers({ authorization: "Bearer pool-token", "x-api-key": "pool-token" }),
      ACCOUNT,
      CONNECTED_SECRET,
    );
    expect(linkedHeaders.get("authorization")).toBe("Bearer synthetic-runtime-key");
    expect(linkedHeaders.get("x-api-key")).toBe("synthetic-runtime-key");
    expect(linkedHeaders.get("x-vela-workspace-id")).toBe("ws-synthetic");
  });

  it("maps Coding Plan funding-check windows to 5h and 7d pool windows", () => {
    const payload = {
      schemaVersion: 1,
      workspaceId: "ws-synthetic",
      generatedAt: new Date(NOW).toISOString(),
      codingPlan: {
        workspaceId: "ws-synthetic",
        generatedAt: new Date(NOW).toISOString(),
        eligible: true,
        tier: "go",
        windows: [
          {
            policyId: "week",
            durationSeconds: 604_800,
            resetMode: "anchored_recurring",
            usedCredits: "200",
            limitCredits: "1000",
            remainingCredits: "800",
            windowStart: "2026-12-20T00:00:00.000Z",
            resetsAt: RESET,
          },
          {
            policyId: "five-hour",
            durationSeconds: 18_000,
            resetMode: "activity_triggered",
            usedCredits: "25000",
            limitCredits: "100000",
            remainingCredits: "75000",
            windowStart: null,
            resetsAt: null,
          },
          {
            policyId: "month",
            durationSeconds: 2_592_000,
            usedCredits: "1",
            limitCredits: "10",
            remainingCredits: "9",
          },
        ],
      },
    };
    const quota = openDesignQuotaFromUsage(payload, previousQuota(), NOW);
    expect(quota).not.toBeNull();
    expect(quota!.accountId).toBe(previousQuota().accountId);
    expect(quota!.observedAt).toBe(NOW);
    expect(quota!.heldUntil).toBe(NOW + 30_000);
    expect(quota!.error).toBeNull();
    expect(quota!.limitWindows.map(window => [window.windowMinutes, window.slot, window.utilization, window.resetAt]))
      .toEqual([
        [300, "primary", 0.25, null],
        [10_080, "secondary", 0.2, Date.parse(RESET)],
      ]);
    expect(quota!.limitWindows.every(window => window.source === "usage" && window.observedAt === NOW)).toBe(true);
  });

  it("accepts the direct coding-plan-usage shape and ignores unusable windows", () => {
    const payload = {
      workspaceId: "ws-synthetic",
      generatedAt: new Date(NOW).toISOString(),
      eligible: true,
      tier: "plus",
      windows: [
        {
          policyId: "week",
          durationSeconds: 604_800,
          usedCredits: "0",
          limitCredits: "500",
          remainingCredits: "500",
          resetsAt: RESET,
        },
        {
          policyId: "broken",
          durationSeconds: 18_000,
          usedCredits: "1",
          limitCredits: "0",
          remainingCredits: "0",
        },
      ],
    };
    const quota = openDesignQuotaFromUsage(payload, previousQuota(), NOW);
    expect(quota?.limitWindows).toHaveLength(1);
    expect(quota?.limitWindows[0]).toMatchObject({ windowMinutes: 10_080, utilization: 0, resetAt: Date.parse(RESET) });
    expect(openDesignQuotaFromUsage({ codingPlan: { eligible: false, windows: [] } }, previousQuota(), NOW)?.limitWindows)
      .toEqual([]);
    expect(openDesignQuotaFromUsage(null, previousQuota(), NOW)).toBeNull();
  });

  async function refreshWith(
    fetchImpl: typeof fetch,
    secret: AccountSecret = CONNECTED_SECRET,
  ) {
    const adapter = createOpenDesignAdapter();
    const previous = previousQuota();
    const put = vi.fn();
    const context = {
      account: ACCOUNT,
      freshSecret: vi.fn(async () => secret),
      quotas: { get: vi.fn(() => previous), put },
      fetch: fetchImpl,
      now: () => NOW,
    };
    const result = await adapter.refreshUsage(context as never);
    return { result, put, previous, context };
  }

  it("reads quota from funding-check with the control key", async () => {
    const requests: Request[] = [];
    const { result, put } = await refreshWith(async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json({
        codingPlan: {
          eligible: true,
          tier: "go",
          windows: [{
            policyId: "week", durationSeconds: 604_800, usedCredits: "200", limitCredits: "1000",
            remainingCredits: "800", resetsAt: RESET,
          }],
        },
      });
    });
    expect(result).toBe("observed");
    expect(requests[0]?.url).toBe("https://api.example.test/api/v1/workspaces/ws-synthetic/billing/funding-check");
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer synthetic-control-key");
    expect(put).toHaveBeenCalledOnce();
    expect(put.mock.calls[0]?.[0].limitWindows[0]).toMatchObject({ windowMinutes: 10_080, utilization: 0.2 });
  });

  it("falls back to coding-plan-usage after a missing funding-check endpoint", async () => {
    const urls: string[] = [];
    const { result } = await refreshWith(async (input, init) => {
      const url = new URL(new Request(input, init).url);
      urls.push(url.pathname);
      if (url.pathname.endsWith("/funding-check")) return new Response("not found", { status: 404 });
      return Response.json({
        eligible: true, tier: "plus", windows: [{
          durationSeconds: 604_800, usedCredits: "0", limitCredits: "500", remainingCredits: "500", resetsAt: RESET,
        }],
      });
    });
    expect(urls).toEqual([
      "/api/v1/workspaces/ws-synthetic/billing/funding-check",
      "/api/v1/workspaces/ws-synthetic/billing/coding-plan-usage",
    ]);
    expect(result).toBe("observed");
  });

  it("marks a rejected account connection for reauthorization and skips API-key quota checks", async () => {
    await expect(refreshWith(async () => new Response("denied", { status: 401 })))
      .rejects.toBeInstanceOf(OpenDesignConnectionRejectedError);
    const fetchImpl = vi.fn<typeof fetch>();
    const { result } = await refreshWith(fetchImpl, API_KEY_SECRET);
    expect(result).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports no-data when the plan has no usable windows and error for malformed data", async () => {
    const noWindows = await refreshWith(async () => Response.json({
      codingPlan: { eligible: false, tier: null, windows: [] },
    }));
    expect(noWindows.result).toBe("no-data");
    expect(noWindows.put).toHaveBeenCalledOnce();
    const malformed = await refreshWith(async () => new Response("not json", { status: 200 }));
    expect(malformed.result).toBe("error");
  });
});
