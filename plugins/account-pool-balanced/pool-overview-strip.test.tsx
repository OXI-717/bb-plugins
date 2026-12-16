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

  it("does not count a ready but ineligible account or flag it for attention", () => {
    const { kpi, overview } = summarize([makeAccount({ eligible: false })]);
    expect(kpi).toMatchObject({ ready: 0, errored: 0, exhausted: 0 });
    expect(overview).toMatchObject({
      readyAccounts: 0, enabledAccounts: 1, readyProviders: 0,
      configuredProviders: 1, attentionProviders: [],
    });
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

  it("keeps ready accounts but excludes an unrouted provider from active and attention", () => {
    const { overview } = summarize([makeAccount(), makeAccount({ status: "error" })], false);
    expect(overview).toMatchObject({
      readyAccounts: 1, enabledAccounts: 2, readyProviders: 0,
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
      inFlight: 1,
      queued: 2,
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
      inFlight: 3,
      queued: 3,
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
