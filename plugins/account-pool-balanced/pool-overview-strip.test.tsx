// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_POOL_CONFIG, EMPTY_FAMILY_WEEKLY, type AccountSummary } from "./src/contracts.js";
import type { NativeAccounts } from "./src/native-accounts.js";
import {
  PoolOverviewStrip,
  summarizePoolOverview,
  summarizeProviderKpis,
} from "./pool-overview-strip";

afterEach(cleanup);

const DEFAULT_THRESHOLD = DEFAULT_ACCOUNT_POOL_CONFIG;
const NOW = 1_800_000_000_000;

function makeAccount(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "claude",
    kind: "oauth",
    label: "Synthetic",
    email: "person@example.test",
    accountUuid: null,
    subscriptionType: "pro",
    rateLimitTier: "tier",
    enabled: true,
    autopilotAllowed: false,
    priority: 0,
    createdAt: NOW - 10_000,
    lastUsedAt: null,
    lastUsedHostId: null,
    lastUsedHostName: null,
    role: "primary",
    cap: null,
    fiveHourUtilization: 0.25,
    fiveHourResetAt: NOW + 3_600_000,
    fiveHourStatus: "allowed",
    sevenDayUtilization: 0.4,
    sevenDayResetAt: NOW + 86_400_000,
    sevenDayStatus: "allowed",
    representativeClaim: null,
    familyWeekly: EMPTY_FAMILY_WEEKLY,
    limitWindows: [],
    heldUntil: null,
    error: null,
    inFlight: 0,
    queuedRequests: 0,
    observedAt: NOW,
    successfulRequests: 0,
    resetCredits: null,
    concurrencyLimit: 2,
    capLimit: null,
    status: "ready",
    eligible: true,
    capReached: false,
    drainOpensAt: null,
    ...overrides,
  };
}

describe("pool-overview-strip", () => {
  function summarize(accounts: AccountSummary[], routingEnabled = true) {
    const kpi = summarizeProviderKpis({
      provider: "claude",
      accounts,
      nativeRows: [],
      managedAgy: false,
      nativeError: null,
      routingEnabled,
      threshold: DEFAULT_THRESHOLD,
      now: NOW,
    });
    return { kpi, overview: summarizePoolOverview([{ title: "Claude", kpi }]) };
  }

  it("flags a routed pool with only ineligible accounts", () => {
    const { kpi, overview } = summarize([makeAccount({ eligible: false })]);
    expect(kpi).toMatchObject({ ready: 0, errored: 0, exhausted: 0 });
    expect(overview).toMatchObject({
      readyAccounts: 0, enabledAccounts: 1, readyProviders: 0,
      configuredProviders: 1, attentionProviders: ["Claude"],
    });
  });

  it.each([{ status: "held" as const }, { heldUntil: NOW + 100 }, { capReached: true }])(
    "reports a completely blocked provider %o", fields => {
      const { overview } = summarize([makeAccount(fields)]);
      expect(overview.readyAccounts).toBe(0);
      expect(overview.attentionProviders).toEqual(["Claude"]);
    },
  );

  it("avoids a healthy verdict for an empty or unrouted pool", () => {
    const { overview } = summarize([makeAccount()], false);
    const view = render(<PoolOverviewStrip overview={overview} loading={false} />);
    expect(view.queryByText("всё в норме")).toBeNull();
    expect(view.getByText("Нет активных маршрутов")).toBeTruthy();
  });

  it.each(["ready", "closed"] as const)("counts a provider that an external pool serves (%s) without inventing accounts", external => {
    const ready = external === "ready";
    const overview = summarizePoolOverview([{ title: "Codex", kpi: summarize([]).kpi, external }]);
    expect(overview).toMatchObject({ readyAccounts: 0, enabledAccounts: 0, totalAccounts: 0,
      configuredProviders: 1, readyProviders: ready ? 1 : 0, attentionProviders: ready ? [] : ["Codex"] });
    const view = render(<PoolOverviewStrip overview={overview} loading={false} onFocusAttention={vi.fn()} />);
    expect(view.queryByText("Нет активных маршрутов")).toBeNull();
    expect(!!view.queryByText("всё в норме")).toBe(ready);
    expect(!!view.queryByRole("button", { name: /Внимание \(перейти\).*Codex/ })).toBe(!ready);
  });

  it("keeps native leases distinct from HTTP requests in both languages without lease details", () => {
    const kpi = summarizeProviderKpis({
      provider: "agy", accounts: [], managedAgy: true, nativeError: null,
      routingEnabled: true, threshold: DEFAULT_THRESHOLD,
      nativeRows: [{
        accountId: "native", executors: [{ id: "worker", enabled: true, autopilotAllowed: false }],
        projects: { onlySelected: false, rules: [] }, projectsRevision: "one", mixedProjects: false,
        active: 3, queued: 4, uncertain: 2,
      }],
    });
    const overview = summarizePoolOverview([{ title: "Antigravity", kpi }]);
    expect(overview).toMatchObject({ inFlight: 0, queued: 0, readyAccounts: 0,
      leases: { active: 3, queued: 4, uncertain: 2 }, attentionProviders: ["Antigravity"] });
    const view = render(<PoolOverviewStrip overview={overview} loading={false} />);
    expect(view.container.textContent).toContain("HTTP-запросы0");
    expect(view.container.textContent).toContain("Аренды Antigravity · активных 3 · в очереди 4 · неопределённых 2");
    view.rerender(<PoolOverviewStrip overview={overview} loading={false} locale="en" />);
    expect(view.container.textContent).toContain("HTTP requests0");
    expect(view.container.textContent).toContain("Antigravity leases · active 3 · queued 4 · uncertain 2");
    expect(view.container.textContent).not.toMatch(/idle/i);
  });

  it.each(["expired", "stale", "error", "exhausted"])("does not claim native capacity on %s quota", reason => {
    const kpi = summarizeProviderKpis({
      provider: "agy", accounts: [], managedAgy: true, nativeError: null,
      routingEnabled: true, threshold: DEFAULT_THRESHOLD, now: NOW,
      nativeRows: [{
        accountId: "native", executors: [{ id: "worker", enabled: true, autopilotAllowed: false }],
        projects: { onlySelected: false, rules: [] }, projectsRevision: "one", mixedProjects: false,
        active: 0, queued: 0, uncertain: 0,
        quotaStatus: { observedAt: NOW, stale: reason === "stale", error: reason === "error" ? "collection-failed" : null },
        quota: { observedAt: NOW, rows: [{ group: "group", window: "weekly",
          resetAt: reason === "expired" ? NOW : NOW + 100, remainingPercent: reason === "exhausted" ? 0 : 80 },
          { group: "group", window: "fiveHour", resetAt: NOW + 100, remainingPercent: 60 }] },
      }],
    });
    expect(kpi.ready).toBe(0);
    expect(kpi.hasQuotaData).toBe(reason === "exhausted");
    expect(summarizePoolOverview([{ title: "Antigravity", kpi }]).attentionProviders).toEqual(["Antigravity"]);
  });

  it("excludes a native account waiting for network admission without counting its lease as HTTP", () => {
    const kpi = summarizeProviderKpis({
      provider: "agy", accounts: [], managedAgy: true, nativeError: null,
      routingEnabled: true, threshold: DEFAULT_THRESHOLD,
      nativeRows: [{
        accountId: "native", executors: [{ id: "worker", enabled: true, autopilotAllowed: false }],
        projects: { onlySelected: false, rules: [] }, projectsRevision: "one", mixedProjects: false,
        active: 0, queued: 1, uncertain: 0,
        leases: [{ phase: "queued", waitReason: "guard-unavailable", kind: "task", ageMs: 200,
          executorId: "worker", hostId: "fixture", leaseId: "11111111-1111-4111-8111-111111111111",
          sessionId: "22222222-2222-4222-8222-222222222222" }],
      }],
    });
    expect(kpi).toMatchObject({ ready: 0, queued: 0, leases: { queued: 1 }, tone: "err" });
  });

  it("counts only selectable rows in a mixed pool and keeps work totals", () => {
    const { kpi, overview } = summarize([
      makeAccount(),
      makeAccount({ eligible: false, fiveHourUtilization: 0.01, inFlight: 1, queuedRequests: 2 }),
      makeAccount({ capReached: true }),
      makeAccount({ enabled: false }),
      makeAccount({ status: "held" }),
    ]);
    expect(kpi).toMatchObject({ ready: 1, bestFiveHourPct: 25 });
    expect(overview).toMatchObject({
      readyAccounts: 1, enabledAccounts: 4, totalAccounts: 5, readyProviders: 1,
      attentionProviders: [], inFlight: 1, queued: 2,
    });
  });

  it("flags exhaustion when none of the enabled accounts can be selected", () => {
    const { overview } = summarize([
      makeAccount({ eligible: false }),
      makeAccount({ status: "exhausted", eligible: false }),
    ]);
    expect(overview).toMatchObject({
      readyAccounts: 0, enabledAccounts: 2, readyProviders: 0, attentionProviders: ["Claude"],
    });
  });

  it("excludes unrouted capacity and errors from the routed totals", () => {
    const { overview } = summarize([makeAccount(), makeAccount({ status: "error" })], false);
    expect(overview).toMatchObject({
      readyAccounts: 0, enabledAccounts: 0, readyProviders: 0,
      configuredProviders: 1, attentionProviders: [],
    });
  });

  it("flags a native account load failure without counting an empty provider as configured", () => {
    function overview(nativeError: string | null) {
      const kpi = summarizeProviderKpis({
        provider: "agy",
        accounts: [],
        nativeRows: [],
        managedAgy: true,
        nativeError,
        routingEnabled: true,
        threshold: DEFAULT_THRESHOLD,
      });
      return summarizePoolOverview([{ title: "Antigravity", kpi }]);
    }

    expect(overview(null).attentionProviders).toEqual([]);
    expect(overview("registry unavailable")).toMatchObject({
      readyAccounts: 0, enabledAccounts: 0, totalAccounts: 0,
      readyProviders: 0, configuredProviders: 0, attentionProviders: ["Antigravity"],
    });
  });

  it("computes per-provider and aggregate pool KPIs across standard and managed Antigravity accounts", () => {
    const claudeKpi = summarizeProviderKpis({
      provider: "claude",
      accounts: [
        makeAccount({ id: "11111111-1111-4111-8111-111111111111", inFlight: 2, queuedRequests: 1 }),
        makeAccount({ id: "22222222-2222-4222-8222-222222222222", status: "exhausted", eligible: false }),
      ],
      nativeRows: [],
      managedAgy: false,
      nativeError: null,
      routingEnabled: true,
      threshold: DEFAULT_THRESHOLD,
      now: NOW,
    });
    expect(claudeKpi).toMatchObject({
      tone: "warn",
      total: 2,
      enabled: 2,
      ready: 1,
      exhausted: 1,
      errored: 0,
      inFlight: 2,
      queued: 1,
      bestFiveHourPct: 25,
      bestWeeklyPct: 40,
    });

    const codexKpi = summarizeProviderKpis({
      provider: "codex",
      accounts: [
        makeAccount({
          id: "33333333-3333-4333-8333-333333333333",
          provider: "codex",
          status: "error",
          eligible: false,
          error: "Synthetic error",
        }),
      ],
      nativeRows: [],
      managedAgy: false,
      nativeError: null,
      routingEnabled: true,
      threshold: DEFAULT_THRESHOLD,
      now: NOW,
    });
    expect(codexKpi.tone).toBe("err");
    expect(codexKpi.errored).toBe(1);

    const nativeRows: NativeAccounts["accounts"] = [
      {
        accountId: "native-1",
        label: "Antigravity One",
        role: "primary",
        active: 1,
        queued: 2,
        uncertain: 0,
        executors: [{ id: "executor-1", enabled: true, autopilotAllowed: false }],
        projects: { onlySelected: false, rules: [] },
        projectsRevision: "revision-1",
        mixedProjects: false,
      },
    ];
    const agyKpi = summarizeProviderKpis({
      provider: "agy",
      accounts: [],
      nativeRows,
      managedAgy: true,
      nativeError: null,
      routingEnabled: true,
      threshold: DEFAULT_THRESHOLD,
      now: NOW,
    });
    expect(agyKpi).toMatchObject({
      tone: "ok",
      total: 1,
      enabled: 1,
      ready: 1,
      inFlight: 0,
      queued: 0,
      leases: { active: 1, queued: 2, uncertain: 0 },
    });

    const overview = summarizePoolOverview([
      { title: "Claude", kpi: claudeKpi },
      { title: "Codex", kpi: codexKpi },
      { title: "Google Antigravity", kpi: agyKpi },
    ]);
    expect(overview).toEqual({
      readyAccounts: 2,
      enabledAccounts: 4,
      totalAccounts: 4,
      readyProviders: 2,
      configuredProviders: 3,
      inFlight: 2,
      queued: 1,
      leases: { active: 1, queued: 2, uncertain: 0 },
      attentionProviders: ["Codex"],
    });
  });

  it("keeps attention navigation unavailable while a previous error is loading", () => {
    const { overview } = summarize([makeAccount({ status: "error", eligible: false })]);
    expect(overview.attentionProviders).toEqual(["Claude"]);
    const view = render(<PoolOverviewStrip overview={overview} loading onFocusAttention={vi.fn()} />);
    expect(view.queryByRole("button")).toBeNull();
    expect(view.queryByText("Claude")).toBeNull();
  });

  it("renders loading placeholders, healthy state, and interactive attention button", () => {
    const empty = {
      readyAccounts: 0,
      enabledAccounts: 0,
      totalAccounts: 0,
      readyProviders: 0,
      configuredProviders: 0,
      inFlight: 0,
      queued: 0,
      attentionProviders: [],
    };
    const loadingView = render(<PoolOverviewStrip overview={empty} loading />);
    const region = loadingView.getByRole("region", { name: "Обзор пула" });
    expect(within(region).getByText("загрузка")).toBeTruthy();
    cleanup();

    const okView = render(
      <PoolOverviewStrip
        overview={{
          readyAccounts: 3,
          enabledAccounts: 3,
          totalAccounts: 3,
          readyProviders: 2,
          configuredProviders: 2,
          inFlight: 1,
          queued: 0,
          attentionProviders: [],
        }}
        loading={false}
      />,
    );
    expect(okView.getByText("всё в норме")).toBeTruthy();
    expect(okView.queryByRole("button", { name: /Внимание/ })).toBeNull();
    cleanup();

    const onFocus = vi.fn();
    const errView = render(
      <PoolOverviewStrip
        overview={{
          readyAccounts: 1,
          enabledAccounts: 2,
          totalAccounts: 2,
          readyProviders: 1,
          configuredProviders: 2,
          inFlight: 0,
          queued: 0,
          attentionProviders: ["Codex", "Claude"],
        }}
        loading={false}
        onFocusAttention={onFocus}
      />,
    );
    const btn = errView.getByRole("button", { name: /Внимание \(перейти\)/ });
    expect(btn.textContent).toContain("Codex, Claude");
    fireEvent.click(btn);
    expect(onFocus).toHaveBeenCalledTimes(1);
  });
});
