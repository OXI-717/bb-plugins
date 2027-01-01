// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AccountJournal,
  describeJournalEntry,
  formatJournalSource,
  formatJournalTime,
} from "./account-journal";
import { copy } from "./copy";
import { saveUiLanguage } from "./ui-language";
import { adminJournalStateSchema, type AdminJournalAction, type AdminJournalEntry, type AdminJournalListInput, type AdminJournalPage, type AdminJournalState } from "./src/admin-journal.js";

afterEach(() => { cleanup(); localStorage.clear(); });

const SAMPLE_ENTRIES: AdminJournalEntry[] = [
  {
    id: "2",
    at: Date.UTC(2026, 4, 10, 14, 30),
    action: "account.projects",
    provider: "claude",
    targetId: "acc-1",
    outcome: "ok",
    reasonCode: null,
    origin: "bb-client",
    threadId: null,
    before: { projects: { onlySelected: false, rules: [] } },
    after: { projects: { onlySelected: true, rules: [{ projectId: "proj-1", role: "primary" }] } },
  },
  {
    id: "1",
    at: Date.UTC(2026, 4, 10, 14, 25),
    action: "account.role",
    provider: "codex",
    targetId: "acc-2",
    outcome: "refused",
    reasonCode: "conflict",
    origin: "operator-cli",
    threadId: "thr_abc123",
    before: { role: "primary" },
    after: null,
  },
];

describe("one entry", () => {
  const none = { accounts: new Map<string, string>(), projects: new Map<string, string>() };
  it("names a provider once when the account is not known", () => {
    const entry = { ...SAMPLE_ENTRIES[1]!, action: "native.set-egress" as const, provider: "agy" as const, targetId: null };
    expect(describeJournalEntry(entry, none, "ru").match(/Antigravity/g)).toHaveLength(1);
    expect(describeJournalEntry({ ...entry, action: "routing.set", provider: "codex" }, none, "en")).toContain("Codex");
  });
  const ID = "00000000-0000-4000-8000-000000000001";
  const known = { accounts: new Map([[ID, "one@example.com"]]), projects: new Map([["proj", "Backend"]]) };
  const say = (action: AdminJournalAction, before: AdminJournalState | null, after: AdminJournalState, lang: "ru" | "en" = "ru") =>
    describeJournalEntry({ ...SAMPLE_ENTRIES[0]!, targetId: ID, action, before, after }, known, lang);

  it("names the project that a plugin got", () => {
    expect(say("client.project", { projectId: null }, { projectId: "proj" })).toMatch(/^Проект плагина .*: .* → Backend$/);
    expect(say("client.project", { projectId: "proj" }, { projectId: null }, "en")).toMatch(/^Plugin project .*: Backend → /);
  });

  it("shows a temporary weekly ceiling and every step of a rule", () => {
    const fixed = { mode: "fixed" as const, ceiling: 50 }, until = Date.UTC(2026, 1, 10, 12);
    const text = say("account.weekly-budget", { weeklyBudget: { rule: fixed, override: null } },
      { weeklyBudget: { rule: fixed, override: { ceiling: 90, until, resetAt: until } } });
    expect(text).toMatch(/^Недельное правило one@example\.com: 50% → 50%, временно 90% до 10 февр/);
    const steps = (ceiling: number) => ({ weeklyRule: { mode: "scheduled" as const, ceiling: 50, steps: [{ hoursBeforeReset: 48, ceiling }, { hoursBeforeReset: 24, ceiling: 95 }] } });
    expect(say("config.weekly-rule", steps(70), steps(80), "en")).toBe("Shared weekly rule one@example.com: "
      + "50%, 70% from 48 h before reset, 95% from 24 h before reset → 50%, 80% from 48 h before reset, 95% from 24 h before reset");
  });

  it("shows a moved chat from its old account to the new one, each once", () => {
    const FROM = "00000000-0000-4000-8000-000000000002";
    const both = { ...known, accounts: new Map([...known.accounts, [FROM, "two@example.com"]]) };
    const move = (before: AdminJournalState | null, lang: "ru" | "en" = "ru", more: Partial<AdminJournalEntry> = {}) => describeJournalEntry(
      { ...SAMPLE_ENTRIES[0]!, provider: "agy", targetId: ID, action: "native.move-thread", before, after: { threadId: "thr_1", selectedAccountId: ID }, ...more }, both, lang);
    expect(move({ selectedAccountId: FROM })).toBe("Перенос треда Antigravity: two@example.com → one@example.com");
    expect(move({ selectedAccountId: FROM }, "en")).toBe("Moved Antigravity thread: two@example.com → one@example.com");
    // An entry of 0.4.175 to 0.4.177 knows only where the chat went.
    expect(move(null)).toBe("Перенос треда Antigravity: → one@example.com");
    expect(move({ selectedAccountId: FROM }, "ru", { outcome: "refused", reasonCode: "conflict", after: null })).toMatch(/^Перенос треда Antigravity one@example\.com — /);
    expect(say("thread.switch-account", null, { selectedAccountId: ID })).toBe("Аккаунт треда: one@example.com");
  });

  it("shows what a model rule does", () => {
    expect(say("account.model-rules", { modelRules: [] }, { modelRules: [{ pattern: "claude-*", mode: "pin", fallback: true }, { pattern: "gpt-5", mode: "deny" }] }))
      .toBe("Правила моделей one@example.com: нет → закрепить claude-* (иначе другой аккаунт), запретить gpt-5");
  });

  it("names the setting of the pool that was changed", () => {
    expect(say("config.set", { switchThreshold: 0.98, restDays: [0, 6] }, { switchThreshold: 0.85, restDays: [0] }))
      .toBe("Настройки пула one@example.com: порог для остальных окон 98% → 85%; выходные вс, сб → вс");
  });

  // One value of every field. A new field does not compile here until it gets one, and none may reach the page as code.
  const url = "https://api.example.com", ref = { id: "exit-one", version: 1 };
  const EVERY: Required<AdminJournalState> = {
    anthropicUpstreamBaseUrl: url, codexUpstreamBaseUrl: url, kimiUpstreamBaseUrl: url, zaiUpstreamBaseUrl: url, opencodeGoUpstreamBaseUrl: url,
    opencodeFreeUpstreamBaseUrl: url, neuraldeepUpstreamBaseUrl: url, cursorUpstreamBaseUrl: url, devinUpstreamBaseUrl: url, grokUpstreamBaseUrl: url,
    kind: "oauth", sourceKind: "import", label: "one", email: "one@example.com", enabled: true, role: "reserve", priority: 5, order: [ID],
    projects: { onlySelected: true, rules: [{ projectId: "proj", role: "primary" }] }, cap: { early: 0.4, late: 0.8 },
    weeklyBudget: { rule: { mode: "fixed", ceiling: 50 }, override: null }, modelRules: [{ pattern: "claude-*", mode: "allow" }],
    policy: { enabled: true, fiveHourKeep: 15, weeklyKeep: 20, reserveDrainHours: 12, schedule: { timeZone: "UTC", intervals: [{ days: [1, 2], start: "09:00", end: "18:00" }] } },
    drainOnce: true, moveReason: "quota", drainAllProjects: true, autopilotAllowed: true, routingEnabled: true, vpnOnlyProviders: ["claude"], vpnGuardEnabled: true, vpnStatusFile: "status.json",
    browserHostId: "host_one", routingStrategy: "balanced", switchThreshold: 0.9, fiveHourSwitchThreshold: 0.9, weeklySwitchThreshold: 0.9, reserveDrainHours: 24,
    restDays: [0], maxConcurrentRequestsPerAccount: 2, claudeRequestStartIntervalMs: 100, nativeQuotaRefreshSeconds: 200, busyOverflow: true, pinnedFailover: true,
    codexScopedReplayWindowMs: 100, codexScopedReplayProjectId: "proj", codexHostCatalogs: [{ hostId: "host_one", projectId: "proj" }], weeklyRule: { mode: "fixed", ceiling: 50 },
    egressRef: ref, transport: "http-connect", proxyHost: "proxy.example.com:8080", retired: true, displayName: "north", timezone: "UTC", hostId: "host_one", threadId: "thr_1",
    bypassed: true, selectedAccountId: ID, projectId: "proj", purpose: "autopilot", quotaException: true, accountScope: { schema: "bb-account-pool/client-account-scope/1", accountIds: [ID], egress: ref },
    clientLimits: { maxConcurrentRequests: 2, maxRequestsPer5h: null, maxRequestsPer24h: null, minAccountRemaining5hPercent: 10, minAccountRemainingWeeklyPercent: null },
    remoteUrl: url, executorId: "exec", maxConcurrentSessions: 2, managed: true, workGateway: url, leaseId: ID, releaseMode: "emergency", callerIds: ["host_one"], catalogCallerIds: [],
    pauseMinutes: 15, reservedSlots: 2, priorityThreadIds: ["thr_1"], openModels: ["example-flash"], model: "example-large", grantHours: 4,
  };

  it.each(["ru", "en"] as const)("gives every field a name and a readable value (%s)", lang => {
    expect(adminJournalStateSchema.parse(EVERY)).toEqual(EVERY);
    for (const [key, value] of Object.entries(EVERY)) {
      const text = say("config.set", null, { [key]: value } as AdminJournalState, lang).split("one@example.com").slice(1).join("one@example.com");
      expect(text, key).not.toMatch(/\[object|[{}"]|undefined|NaN/);
      if (["kind", "sourceKind", "label", "executorId", "hostId", "threadId"].includes(key)) { expect(text, key).toBe(""); continue; }
      expect(text, key).toMatch(/^: \S+ \S/);
      if (lang === "en") expect(text, key).not.toMatch(/[а-яё]/i);
    }
  });

  it("writes the time in the zone of the pool and names it, as the rest of the page does", () => {
    expect(formatJournalTime(Date.UTC(2026, 1, 10, 22, 5), "en")).toMatch(/^11 Feb,? 01:05 MSK$/);
    expect(formatJournalTime(Date.UTC(2026, 1, 10, 22, 5), "ru")).toMatch(/^11 февр\.,? 01:05 МСК$/);
  });
});

describe("AccountJournal component", () => {
  it("stays collapsed by default, loads on open, resolves account and project names, and paginates", async () => {
    const load = vi.fn(async (query: AdminJournalListInput): Promise<AdminJournalPage> => {
      if ((query.offset ?? 0) === 0) {
        return { entries: [SAMPLE_ENTRIES[0]!], total: 2, offset: 0, limit: 1, hasMore: true };
      }
      return { entries: [SAMPLE_ENTRIES[1]!], total: 2, offset: 1, limit: 1, hasMore: false };
    });

    render(
      <AccountJournal
        load={load}
        pageSize={1}
        accounts={[
          { id: "acc-1", label: "Work Claude", provider: "claude" },
          { id: "acc-2", label: "former label", email: "reserve@example.com", provider: "codex" },
        ]}
        projects={[{ id: "proj-1", name: "Core Backend" }]}
      />,
    );

    expect(load).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: copy.ru.journal.title }));

    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Проекты Work Claude: все проекты → выбранные: Core Backend (основной)")).toBeTruthy();
    expect(screen.queryByText(/acc-1/)).toBeNull();
    expect(screen.queryByText(/proj-1/)).toBeNull();
    expect(screen.getByText(copy.ru.journal.sourceClient)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: copy.ru.journal.loadMore }));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Роль reserve@example.com — Отказ: данные изменились")).toBeTruthy();
    expect(screen.getByText(/Команда · thr_abc123/)).toBeTruthy();
  });

  it("keeps the loaded pages when the page refreshes itself, and follows its language", async () => {
    const load = vi.fn(async ({ offset = 0 }: AdminJournalListInput): Promise<AdminJournalPage> =>
      ({ entries: [SAMPLE_ENTRIES[offset]!], total: 2, offset, limit: 1, hasMore: offset === 0 }));
    // Like the settings page: the call and the list of accounts are new at every render.
    const journal = () => <AccountJournal load={query => load(query)} pageSize={1} accounts={[{ id: "acc-1", label: "Work Claude", provider: "claude" }]} />;
    const { rerender } = render(journal());
    fireEvent.click(screen.getByRole("button", { name: copy.ru.journal.title }));
    fireEvent.click(await screen.findByRole("button", { name: copy.ru.journal.loadMore }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
    rerender(journal());
    await act(async () => { await Promise.resolve(); });
    expect(load).toHaveBeenCalledTimes(2);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);

    act(() => saveUiLanguage("en"));
    expect(screen.getByRole("button", { name: copy.en.journal.title })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/[А-Яа-яЁё]/);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("supports English localization from the shared texts", () => {
    const names = {
      accounts: new Map([["acc-1", "Work Claude"], ["acc-2", "Reserve Codex"]]),
      projects: new Map([["proj-1", "Core Backend"]]),
    };

    const ruText = describeJournalEntry(SAMPLE_ENTRIES[0]!, names, "ru");
    const enText = describeJournalEntry(SAMPLE_ENTRIES[0]!, names, "en");
    expect(ruText).toContain("Проекты Work Claude");
    expect(ruText).toContain("Core Backend (основной)");
    expect(enText).toContain("Projects Work Claude");
    expect(enText).toContain("Core Backend (primary)");

    const enRefused = describeJournalEntry(SAMPLE_ENTRIES[1]!, names, "en");
    expect(enRefused).toContain("Refused: changed concurrently");
    expect(formatJournalSource(SAMPLE_ENTRIES[1]!, "en")).toBe("CLI · thr_abc123");
    // Nobody ordered this: the pool moved the chat itself.
    expect(formatJournalSource({ ...SAMPLE_ENTRIES[1]!, origin: "pooler" }, "ru")).toBe("Pooler сам · thr_abc123");
    expect(formatJournalSource({ ...SAMPLE_ENTRIES[1]!, origin: "pooler" }, "en")).toBe("Pooler itself · thr_abc123");
    const moved = { ...SAMPLE_ENTRIES[1]!, origin: "pooler" as const, outcome: "ok" as const, reasonCode: null, action: "native.move-thread" as const, targetId: null, provider: "agy" as const,
      before: { selectedAccountId: "acc-1" }, after: { selectedAccountId: "acc-2", moveReason: "closed" as const } };
    expect(describeJournalEntry(moved, names, "ru")).toMatch(/Work Claude → Reserve Codex; причина: прежний аккаунт выключен или закрыт для чата$/);
    expect(describeJournalEntry(moved, names, "en")).toMatch(/Work Claude → Reserve Codex; reason: the earlier account is off or closed to the chat$/);
  });
});
