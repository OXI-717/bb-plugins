// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_FAMILY_WEEKLY, DEFAULT_ACCOUNT_POOL_CONFIG, type AccountSummary } from "./src/contracts.js";
import {
  PoolOverviewStrip,
  PoolProvidersToolbar,
  ProviderAccordionSection,
  formatShortReset,
  summarizePoolOverview,
  summarizeProviderKpis,
} from "./provider-accordion";

afterEach(cleanup);

const NOW = Date.parse("2026-12-05T20:00:00Z");

function makeAccount(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "claude",
    kind: "oauth",
    label: "work@example.com",
    email: "work@example.com",
    accountUuid: null,
    subscriptionType: "Max",
    rateLimitTier: "default_claude_max_5x",
    enabled: true,
    autopilotAllowed: false,
    priority: 100,
    createdAt: 1,
    lastUsedAt: 2,
    lastUsedHostId: "host-one",
    lastUsedHostName: "host",
    role: "primary",
    cap: null,
    fiveHourUtilization: 0.2,
    fiveHourResetAt: NOW + 3_600_000,
    fiveHourStatus: null,
    sevenDayUtilization: 0.35,
    sevenDayResetAt: NOW + 86_400_000,
    sevenDayStatus: null,
    representativeClaim: null,
    familyWeekly: EMPTY_FAMILY_WEEKLY,
    limitWindows: [],
    observedAt: NOW,
    heldUntil: null,
    error: null,
    successfulRequests: 0,
    resetCredits: null,
    inFlight: 0,
    queuedRequests: 0,
    concurrencyLimit: 2,
    capLimit: null,
    eligible: true,
    capReached: false,
    drainOpensAt: null,
    status: "ready",
    ...overrides,
  };
}

describe("summarizeProviderKpis", () => {
  it("computes best headroom and healthy tone for active accounts", () => {
    const kpi = summarizeProviderKpis({
      provider: "claude",
      accounts: [
        makeAccount({ id: "a", fiveHourUtilization: 0.65, sevenDayUtilization: 0.5, inFlight: 1 }),
        makeAccount({ id: "b", fiveHourUtilization: 0.18, sevenDayUtilization: 0.22, inFlight: 0 }),
      ],
      nativeRows: [],
      managedAgy: false,
      nativeError: null,
      routingEnabled: true,
      threshold: DEFAULT_ACCOUNT_POOL_CONFIG,
      now: NOW,
    });
    expect(kpi.tone).toBe("ok");
    expect(kpi.ready).toBe(2);
    expect(kpi.enabled).toBe(2);
    expect(kpi.bestFiveHourPct).toBe(18);
    expect(kpi.bestWeeklyPct).toBe(22);
    expect(kpi.inFlight).toBe(1);
    expect(kpi.soonestResetAt).toBeNull();
  });

  it("reports err tone and soonest reset when all accounts are exhausted", () => {
    const resetAt = NOW + 42 * 60_000;
    const kpi = summarizeProviderKpis({
      provider: "zai",
      accounts: [
        makeAccount({
          provider: "zai",
          status: "exhausted",
          eligible: false,
          fiveHourUtilization: 1,
          fiveHourResetAt: resetAt,
          sevenDayUtilization: 0.9,
          sevenDayResetAt: NOW + 86_400_000,
        }),
      ],
      nativeRows: [],
      managedAgy: false,
      nativeError: null,
      routingEnabled: true,
      threshold: DEFAULT_ACCOUNT_POOL_CONFIG,
      now: NOW,
    });
    expect(kpi.tone).toBe("err");
    expect(kpi.ready).toBe(0);
    expect(kpi.exhausted).toBe(1);
    expect(kpi.soonestResetAt).toBe(resetAt);
    expect(formatShortReset(kpi.soonestResetAt, NOW)).toBe("сброс через 42м");
  });

  it("aggregates pool-wide overview KPIs accurately", () => {
    const claude = summarizeProviderKpis({
      provider: "claude",
      accounts: [makeAccount({ inFlight: 2, queuedRequests: 1 })],
      nativeRows: [],
      managedAgy: false,
      nativeError: null,
      routingEnabled: true,
      threshold: DEFAULT_ACCOUNT_POOL_CONFIG,
      now: NOW,
    });
    const zai = summarizeProviderKpis({
      provider: "zai",
      accounts: [makeAccount({ provider: "zai", status: "exhausted", eligible: false })],
      nativeRows: [],
      managedAgy: false,
      nativeError: null,
      routingEnabled: true,
      threshold: DEFAULT_ACCOUNT_POOL_CONFIG,
      now: NOW,
    });
    const empty = summarizeProviderKpis({
      provider: "kimi",
      accounts: [],
      nativeRows: [],
      managedAgy: false,
      nativeError: null,
      routingEnabled: true,
      threshold: DEFAULT_ACCOUNT_POOL_CONFIG,
      now: NOW,
    });
    const overview = summarizePoolOverview([
      { title: "Claude", kpi: claude },
      { title: "Z.ai", kpi: zai },
      { title: "Kimi", kpi: empty },
    ]);
    expect(overview).toEqual({
      readyAccounts: 1,
      enabledAccounts: 2,
      totalAccounts: 2,
      readyProviders: 1,
      configuredProviders: 2,
      inFlight: 2,
      queued: 1,
      attentionProviders: ["Z.ai"],
    });
  });
});

describe("ProviderAccordionSection accessibility and modern-web behavior", () => {
  it("renders collapsed by default with Russian KPI stats, heading button outside actions, hidden='until-found', and opens on beforematch", () => {
    const onToggle = vi.fn();
    const onOpenFromSearch = vi.fn();
    const kpi = summarizeProviderKpis({
      provider: "claude",
      accounts: [makeAccount({ fiveHourUtilization: 0.18, sevenDayUtilization: 0.34, inFlight: 1 })],
      nativeRows: [],
      managedAgy: false,
      nativeError: null,
      routingEnabled: true,
      threshold: DEFAULT_ACCOUNT_POOL_CONFIG,
      now: NOW,
    });

    const view = render(
      <ProviderAccordionSection
        id="claude"
        title="Claude"
        description="Треды Claude Code"
        kpi={kpi}
        open={false}
        deferBelowFold={false}
        onToggle={onToggle}
        onOpenFromSearch={onOpenFromSearch}
        action={<button type="button">Добавить аккаунт</button>}
      >
        <div>work@example.com</div>
      </ProviderAccordionSection>,
    );

    const heading = view.getByRole("heading", { level: 2 });
    const trigger = within(heading).getByRole("button");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("Claude");
    expect(trigger.textContent).toContain("1/1 готово");
    expect(trigger.textContent).toContain("5ч 18% · 7д 34%");
    expect(trigger.textContent).toContain("1 в работе");

    const addBtn = view.getByRole("button", { name: "Добавить аккаунт" });
    expect(trigger.contains(addBtn)).toBe(false);

    const panel = document.getElementById("pool-provider-panel-claude")!;
    expect(panel.getAttribute("hidden")).toBe("until-found");

    fireEvent.click(trigger);
    expect(onToggle).toHaveBeenCalledTimes(1);

    fireEvent(panel, new Event("beforematch"));
    expect(onOpenFromSearch).toHaveBeenCalledTimes(1);
  });

  it("renders PoolOverviewStrip and PoolProvidersToolbar controls cleanly", () => {
    const onToggleHideEmpty = vi.fn();
    const onExpandAll = vi.fn();
    const onCollapseAll = vi.fn();
    const onFocusAttention = vi.fn();
    const view = render(
      <>
        <PoolOverviewStrip
          loading={false}
          onFocusAttention={onFocusAttention}
          overview={{
            readyAccounts: 7,
            enabledAccounts: 18,
            totalAccounts: 18,
            readyProviders: 5,
            configuredProviders: 6,
            inFlight: 2,
            queued: 0,
            attentionProviders: ["Z.ai"],
          }}
        />
        <PoolProvidersToolbar
          emptyCount={6}
          hideEmpty={true}
          onToggleHideEmpty={onToggleHideEmpty}
          onExpandAll={onExpandAll}
          onCollapseAll={onCollapseAll}
          allExpanded={false}
          allCollapsed={true}
        />
      </>,
    );
    const overview = view.getByLabelText("Обзор пула");
    expect(overview.textContent).toContain("7");
    fireEvent.click(within(overview).getByRole("button", { name: /Внимание/ }));
    expect(onFocusAttention).toHaveBeenCalledTimes(1);
    fireEvent.click(view.getByRole("button", { name: "Показать пустые провайдеры (6)" }));
    expect(onToggleHideEmpty).toHaveBeenCalledTimes(1);
    fireEvent.click(view.getByRole("button", { name: "Развернуть все" }));
    expect(onExpandAll).toHaveBeenCalledTimes(1);
    expect(view.getByRole("button", { name: "Свернуть все" }).hasAttribute("disabled")).toBe(true);
  });
});
