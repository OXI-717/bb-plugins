// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { UI_LANGUAGE_KEY } from "./ui-language";
import { agyMachinesFixture } from "./src/agy-machines-fixture.js";
import { codexResetSource } from "./src/codex-reset-wire.js";
import { DEFAULT_ACCOUNT_POOL_CONFIG, EMPTY_FAMILY_WEEKLY, providerSchema, type AccountSummary } from "./src/contracts.js";

const app = await loadPluginApp(() => import("./app"));
afterEach(() => { cleanup(); localStorage.clear(); });

const HOUR = 3_600_000, now = Date.now();
const every = <T,>(value: T) => Object.fromEntries(providerSchema.options.map(id => [id, value]));
const account = (provider: AccountSummary["provider"], more: Partial<AccountSummary> = {}): AccountSummary => ({
  id: `11111111-1111-4111-8111-1111111111${String(10 + providerSchema.options.indexOf(provider))}`, provider, kind: "oauth",
  label: `${provider}@example.com`, email: `${provider}@example.com`, accountUuid: "synthetic-account", subscriptionType: "Max", rateLimitTier: null,
  enabled: true, autopilotAllowed: false, priority: 100, createdAt: 1, lastUsedAt: now - 5 * 60_000, lastUsedHostId: "host-one", lastUsedHostName: "bee",
  role: "primary", cap: null, fiveHourUtilization: 0.21, fiveHourResetAt: now + HOUR, fiveHourStatus: null,
  sevenDayUtilization: 0.63, sevenDayResetAt: now + 30 * HOUR, sevenDayStatus: null, representativeClaim: null,
  familyWeekly: { ...EMPTY_FAMILY_WEEKLY, opus: { utilization: 0.5, resetAt: now + HOUR, status: null, observedAt: now, source: "header" } },
  limitWindows: [], observedAt: now - 2 * HOUR, heldUntil: null, error: null, successfulRequests: 1234, resetCredits: null,
  inFlight: 1, queuedRequests: 0, concurrencyLimit: 2, capLimit: null, eligible: true, capReached: false, drainOpensAt: null, status: "ready", ...more,
});
/** Every state that has words of its own. */
const accounts = [
  account("claude", { drainOnce: true, projects: { onlySelected: true, rules: [{ projectId: "project-one", role: "primary" }] },
    weeklySpending: { mode: "scheduled", ceiling: 0.8, utilization: 0.63, resetAt: now + 30 * HOUR, nextChangeAt: now + 10 * HOUR },
    resetCredits: { availableCount: 2, observedAt: now - HOUR, credits: [
      { title: null, remaining: 2, expiresAt: now + 72 * HOUR, limitTypes: ["seven_day", "five_hour"], usableNow: false, requiresLimit: true },
      { title: null, expiresAt: null }] } }),
  account("codex", { role: "reserve", capLimit: 0.4, capReached: true, drainOpensAt: now + 5 * HOUR, teamKeys: { unaffected: 2, withReserve: 1, limited: 1 },
    codexDay: { total: { responses: 40, withUsage: 30, cachedShare: 0.96, averageInputTokens: 120_400 }, bb: null, keys: [{ name: "team", responses: 5, withUsage: 0, cachedShare: null, averageInputTokens: null }], moreKeys: 2 },
    limitWindows: ([["primary", 300], ["secondary", 10_080]] as const).map(([slot, windowMinutes]) =>
      ({ slot, windowMinutes, utilization: 1, resetAt: now + HOUR, status: null, observedAt: now, source: "usage" as const })) }),
  account("kimi", { status: "held", heldUntil: now + HOUR, kind: "api-key", limitWindows: [{ slot: "primary", windowMinutes: null, utilization: 0.5, resetAt: null, status: null, observedAt: now, source: "usage" }] }),
  account("zai", { status: "disabled", enabled: false, kind: "api-key", observedAt: null, lastUsedAt: null }),
  account("cursor", { status: "exhausted", eligible: false, kind: "api-key", sevenDayUtilization: 1, fiveHourUtilization: null, fiveHourResetAt: null }),
  account("devin", { status: "error", error: "[API_KEY_REJECTED] Провайдер отклонил ключ. Проверьте или замените его в пуле.", kind: "api-key" }),
  account("neuraldeep", { kind: "api-key", providerBudgetEvidence: { provider: "neuraldeep", source: "usage", observedAt: now,
    windows: [{ id: "session", remainingPercent: 10, resetAt: null, durationMinutes: null }, { id: "weekly", remainingPercent: 65, resetAt: null, durationMinutes: 10_080 }],
    chatRequests: { session: { remaining: 2, limit: 20 }, weekly: { remaining: 65, limit: 100 }, cooldownSeconds: 30 } } }),
  account("grok", { draft: true, status: "disabled", enabled: false, policy: { enabled: true, fiveHourKeep: 15, weeklyKeep: null, reserveDrainHours: 6, schedule: null } }),
];
const google = { accountId: "google", label: "google@example.com", role: "primary", priority: 1, active: 1, queued: 0, uncertain: 1, maxConcurrentSessions: 3,
  projects: { onlySelected: false, rules: [] }, projectsRevision: "one", mixedProjects: true, admission: { state: "open", opensAt: null },
  quotaStatus: { observedAt: null, stale: false, error: "collection-failed", reason: "launcher-missing" },
  executors: [{ id: "worker", hostId: "host-one", enabled: true, autopilotAllowed: false }] };

function open(more: Record<string, (input: any) => object | null | Promise<object | null>> = {}, listed = accounts) {
  return renderSlot(app.settingsSections[0]!, {}, { openUrl: () => true, rpc: {
    "status.get": () => ({ route: "/preview", enabledAccountCount: listed.length, inFlight: 2, accepting: true, accounts: listed,
      hosts: [{ hostId: "host-one", hostName: "bee", mintedAt: 1, lastUsedAt: 2 }], activeAccounts: { ...every(null), claude: listed[0]?.id ?? null }, routing: every(true),
      uncertainNativeLeases: [], vpn: { state: "unknown", guardEnabled: true, blockedProviders: ["codex"] } }),
    "models.access": () => ({ providers: [], grants: [], refusals: [], titles: {} }),
    "config.get": () => ({ ...DEFAULT_ACCOUNT_POOL_CONFIG, restDays: [0, 6], weeklyRules: { claude: { mode: "fixed", ceiling: 80 } } }),
    "native.accounts": () => ({ managed: true, selectionRevision: "one", accounts: listed.length ? [google] : [] }),
    "codexResets.status": () => ({ source: codexResetSource, state: "disabled" }),
    "projects.list": () => [{ id: "project-one", name: "Alpha" }],
    "egress.status": () => ({ schema: 1, bindings: {}, pins: {}, unassigned: {}, profiles: [] }),
    "native.egress": () => ({ supported: true, ref: null, port: null, listening: false, lastConnectedAt: null }),
    "journal.list": () => ({ entries: [], total: 0, offset: 0, limit: 30, hasMore: false }),
    ...more,
  } });
}
/** What is seen on the page and what a screen reader says. */
const words = () => [...document.body.querySelectorAll("*")].filter(element => !["STYLE", "SCRIPT"].includes(element.tagName)).flatMap(element => [
  ...["aria-label", "aria-roledescription", "title", "placeholder"].map(name => element.getAttribute(name)),
  ...[...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent),
]).filter((text): text is string => !!text?.trim());
const russian = () => words().filter(text => /[А-Яа-яЁё]/.test(text));
/** Three English words in a row. Names of products and commands are shorter. */
const english = () => words().filter(text => /\b[a-z]{2,} [a-z]{2,} [a-z]{2,}\b/.test(text.replace("bb plugin update account-pool-balanced", "")));
const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });

/** Opens every block and every card of the page, one card at a time. */
async function walk(ui: ReturnType<typeof open>, openCard: (name: string) => string, blocks: string[], foreign: () => string[]) {
  await ui.findByRole("button", { name: openCard("google@example.com") });
  for (const block of blocks) fireEvent.click(ui.getByRole("button", { name: block }));
  await settle();
  expect(foreign()).toEqual([]);
  for (const { email } of [...accounts, { email: "google@example.com" }]) {
    fireEvent.click(ui.getByRole("button", { name: openCard(email!) }));
    const card = await ui.findByRole("region", { name: email! });
    card.querySelectorAll("details").forEach(details => { details.open = true; });
    await settle();
    expect(foreign(), email!).toEqual([]);
  }
}

it("has no Russian text on the English page, whatever the state of an account", async () => {
  localStorage.setItem(UI_LANGUAGE_KEY, "en");
  await walk(open(), name => `Open ${name}`, ["Advanced", "Shared weekly rules", "Machine tokens", "Change journal"], russian);
});

it("has no English phrases on the Russian page", async () => {
  await walk(open(), name => `Открыть ${name}`, ["Дополнительно", "Общие недельные правила", "Токены машин", "Журнал изменений"], english);
});

it("translates the menus and the dialogs", async () => {
  localStorage.setItem(UI_LANGUAGE_KEY, "en");
  const ui = open({
    "login.start": () => ({ sessionId: "one", authorizeUrl: "https://claude.example/authorize", expiresAt: now + HOUR }),
    "codexLogin.start": () => { throw new Error("Codex — этот аккаунт уже добавлен в пул / This Codex account is already in the pool."); },
  });
  const press = (target: HTMLElement) => { fireEvent.pointerDown(target, { button: 0, ctrlKey: false }); fireEvent.click(target); };
  await ui.findByRole("button", { name: "Open claude@example.com" });
  for (const item of ["Set priority…", "Set role…", "Remove"]) {
    press(ui.getByRole("button", { name: "Actions: claude@example.com" }));
    const entry = await ui.findByRole("menuitem", { name: item });
    expect(russian()).toEqual([]);
    fireEvent.click(entry);
    const dialog = await ui.findByRole("dialog");
    expect(russian()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(ui.queryByRole("dialog")).toBeNull());
  }
  for (const [provider, item] of [["claude", /^Sign in to Claude/], ["codex", /^Sign in to Codex/], ["claude", /^Add API key/]] as const) {
    press(within(document.getElementById(`pool-provider-${provider}`)!).getByRole("button", { name: "Add account" }));
    const entry = await ui.findByRole("menuitem", { name: item });
    expect(russian()).toEqual([]);
    fireEvent.click(entry);
    const dialog = await ui.findByRole("dialog");
    await settle();
    expect(russian()).toEqual([]);
    if (provider === "codex") expect(dialog.textContent).toContain("This Codex account is already in the pool.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(ui.queryByRole("dialog")).toBeNull());
  }
});

it("translates connecting an Antigravity account", async () => {
  localStorage.setItem(UI_LANGUAGE_KEY, "en");
  const f = agyMachinesFixture({ now: () => now, machines: { "host-two": { installed: false } } }), agy = f.create();
  await agy.initialize();
  const ui = open(Object.fromEntries((["status", "connect", "check", "loginStart", "loginProgress", "loginSubmit", "loginCancel"] as const)
    .map(method => [`agyAccounts.${method}`, (input: any) => (agy[method] as (input: any) => Promise<any>)(input)])));
  await ui.findByRole("button", { name: "Open claude@example.com" });
  fireEvent.click(await within(document.getElementById("pool-provider-agy")!).findByRole("button", { name: "Add account" }));
  const dialog = within(await ui.findByRole("dialog"));
  await dialog.findByText("This machine has no command for connecting Antigravity.");
  expect(russian()).toEqual([]);
  fireEvent.click(dialog.getByRole("button", { name: "Continue" }));
  fireEvent.click(await within(ui.baseElement).findByRole("button", { name: "Sign in" }));
  const code = await within(ui.baseElement).findByLabelText(/^2\./);
  expect(russian()).toEqual([]);
  fireEvent.change(code, { target: { value: "code-for-anna" } });
  fireEvent.click(within(ui.baseElement).getByRole("button", { name: "Finish sign-in" }));
  await within(ui.baseElement).findByText("Done, the account is working");
  expect(russian()).toEqual([]);
});

it("translates an empty pool", async () => {
  localStorage.setItem(UI_LANGUAGE_KEY, "en");
  const ui = open({}, []);
  await ui.findByRole("heading", { name: "No accounts in the pool" });
  await settle();
  expect(russian()).toEqual([]);
});

it("names every address that is not the provider's own, and whether requests go there", async () => {
  const status = { route: "/preview", enabledAccountCount: 0, inFlight: 0, accepting: true, accounts: [], hosts: [], activeAccounts: every(null), routing: every(true),
    customUpstreams: [{ provider: "claude", name: "Claude", host: "gateway.example:8080", allowed: true }, { provider: "grok", name: "Grok", host: "other.example", allowed: false }] };
  const ui = open({ "status.get": () => status }, []);
  await ui.findByText("Запросы Claude идут на gateway.example:8080, а не на сервер самого провайдера.");
  ui.getByText("Для Grok сохранён адрес other.example. Он не принят, поэтому запросы Grok не отправляются.");
  cleanup();
  localStorage.setItem(UI_LANGUAGE_KEY, "en");
  const other = open({ "status.get": () => status }, []);
  await other.findByText("Claude requests go to gateway.example:8080, not to the provider’s own server.");
  other.getByText("The saved address for Grok is other.example. It is not accepted, so Grok requests are not sent.");
});

it("changes the words of a shown error together with the page", async () => {
  const ui = open({ "account.refreshUsage": () => { throw new Error("Аккаунт занят запросом. Повторите обновление квот после его завершения."); } });
  fireEvent.click(await ui.findByRole("button", { name: "Открыть claude@example.com" }));
  const card = await ui.findByRole("region", { name: "claude@example.com" });
  fireEvent.click(within(card).getByRole("button", { name: "Обновить квоты" }));
  await within(card).findByText(/^Новые квоты не получены\. Аккаунт занят запросом\./);
  fireEvent.click(ui.getByRole("button", { name: "EN" }));
  expect(within(card).getByText("No new quota received. The account is busy with a request. Refresh quotas again after it finishes.")).toBeTruthy();
  expect(ui.getByRole("button", { name: "EN" }).getAttribute("aria-pressed")).toBe("true");
});

it("shows the thread header and its dialog in English", async () => {
  localStorage.setItem(UI_LANGUAGE_KEY, "en");
  const Header = app.threadHeaderActions[0]!.component;
  const ui = renderSlot({ component: (props: { threadId: string; projectId: string; isCompactViewport: boolean }) => <Header {...props} /> },
    { threadId: "thread-one", projectId: "project-one", isCompactViewport: false }, { rpc: {
      "thread.account": () => ({ state: "observed", account: accounts[0]!, lastUsedAt: now }),
      "thread.accountChoices": () => ({ available: true, currentAccountId: accounts[0]!.id, mode: "manual", pinned: true, accounts: [
        { id: accounts[0]!.id, label: "claude@example.com", state: "ready", until: null, selectable: true, assigned: true },
        { id: accounts[1]!.id, label: "second@example.com", state: "exhausted", until: now + HOUR, selectable: false, assigned: false }] }),
      "models.access": () => ({ providers: [], grants: [], refusals: [], titles: {} }),
      "config.get": () => DEFAULT_ACCOUNT_POOL_CONFIG,
    } });
  fireEvent.click(await ui.findByRole("button", { name: "Thread subscription: claude@example.com · available" }));
  await ui.findByRole("group", { name: "Thread accounts" });
  expect(russian()).toEqual([]);
});
