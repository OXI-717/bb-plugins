// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { ACCOUNT_POOL_CONFIG_CHANGED, ACCOUNT_POOL_NATIVE_CHANGED } from "./src/realtime.js";
import { UI_LANGUAGE_KEY } from "./ui-language";
import { version } from "./package.json";
import { egressStateSchema } from "./src/account-egress.js";
import { NativeQuota } from "./src/native-quota.js";
import type { CodexResetObservation } from "./src/codex-reset-wire.js";
import type {
  AccountPoolConfig,
  AccountSummary,
  PoolStatus,
} from "./src/contracts.js";

const app = await loadPluginApp(() => import("./app"));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const LEGACY_STATUS_CACHE_ENTRY = "account-pool:status";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function measureAccountRows() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const handle = this.querySelector(
        'button[aria-roledescription]',
      );
      const rows = Array.from(this.parentElement?.children ?? []);
      return new DOMRect(0, handle ? rows.indexOf(this) * 60 : 0, 600, 60);
    },
  );
}

async function keyboardMove(handle: HTMLElement, code = "ArrowDown") {
  handle.focus();
  fireEvent.keyDown(handle, { code: "Space" });
  await waitFor(() => expect(handle.getAttribute("aria-pressed")).toBe("true"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  fireEvent.keyDown(document, { code });
}

function account(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "claude",
    kind: "oauth",
    label: "person@example.com",
    email: "person@example.com",
    accountUuid: null,
    subscriptionType: "Max",
    rateLimitTier: "default_claude_max_5x",
    enabled: true, autopilotAllowed: false,
    priority: 100,
    createdAt: 1,
    lastUsedAt: 2,
    lastUsedHostId: "host-one",
    role: "primary",
    cap: null,
    lastUsedHostName: "bee",
    fiveHourUtilization: 0.21,
    fiveHourResetAt: null,
    fiveHourStatus: null,
    sevenDayUtilization: null,
    sevenDayResetAt: null,
    sevenDayStatus: null,
    representativeClaim: null,
    familyWeekly: {
      fable: null,
      sonnet: null,
      opus: null,
      haiku: null,
      other: null,
    },
    limitWindows: [],
    observedAt: 1,
    heldUntil: null,
    error: null,
    successfulRequests: 0,
    resetCredits: null,
    inFlight: 0,
    queuedRequests: 0, concurrencyLimit: 2,
    capLimit: null,
    eligible: true,
    capReached: false,
    drainOpensAt: null,
    status: "ready",
    ...overrides,
  };
}

function status(
  accounts: AccountSummary[] = [account()],
  activeAccounts: PoolStatus["activeAccounts"] = {
    claude: null,
    codex: null,
    kimi: null,
    zai: null,
    "opencode-go": null,
    neuraldeep: null, agy: null,
    cursor: null,
    devin: null,
    grok: null,
  },
): PoolStatus {
  return {
    route: "/api/v1/plugins/account-pool/http",
    enabledAccountCount: accounts.filter((item) => item.enabled).length,
    inFlight: 2,
    accepting: true,
    hosts: [
      { hostId: "host-one", hostName: "bee", mintedAt: 1, lastUsedAt: 2 },
    ],
    accounts,
    activeAccounts,
    routing: {
      claude: true,
      codex: true,
      kimi: true,
      zai: true,
      "opencode-go": true,
    neuraldeep: true, agy: true,
      cursor: true,
      devin: true,
      grok: true,
    },
  };
}

describe("the Codex cache in the account card", () => {
  const figures = (responses: number, withUsage: number, cachedShare: number | null, averageInputTokens: number | null) =>
    ({ responses, withUsage, cachedShare, averageInputTokens });
  const open = async (codexDay?: AccountSummary["codexDay"]) => {
    const ui = render([account({ provider: "codex", ...(codexDay ? { codexDay } : {}) })]);
    fireEvent.click(await ui.findByRole("button", { name: /^(Открыть|Open) person@example\.com$/ }));
    await ui.findByRole("region", { name: "person@example.com" });
    return ui;
  };
  const rows = (section: HTMLElement) => [...section.querySelectorAll("dl > div")].map(row =>
    [...row.children].map(cell => cell.textContent!.replace(/\s/g, " ")));
  const day = { total: figures(40, 30, 0.964, 120_400), bb: figures(20, 20, 0.97, 100_000), moreKeys: 2,
    keys: [{ name: "team", ...figures(15, 10, 0, 161_200) }, { name: "silent", ...figures(5, 0, null, null) }] };
  afterEach(() => localStorage.clear());

  it("shows the account, BB and each key, and tells zero from not measured", async () => {
    const section = (await open(day)).getByRole("region", { name: "Кэш Codex за 24 часа" });
    expect(rows(section)).toEqual([
      ["Весь аккаунт", "96,4% из кэша · в среднем 120 400 токенов на входе · измерено ответов: 30 из 40"],
      ["BB", "97% из кэша · в среднем 100 000 токенов на входе"],
      ["Ключ team", "0% из кэша · в среднем 161 200 токенов на входе · измерено ответов: 10 из 15"],
      ["Ключ silent", "не измерено"],
    ]);
    expect(section.textContent).toContain("Ещё ключей: 2");
  });

  it("says the same in English", async () => {
    localStorage.setItem(UI_LANGUAGE_KEY, "en");
    const section = (await open({ ...day, moreKeys: 0 })).getByRole("region", { name: "Codex cache over 24 hours" });
    expect(rows(section)).toEqual([
      ["Whole account", "96.4% from cache · 120,400 input tokens on average · answers measured: 30 of 40"],
      ["BB", "97% from cache · 100,000 input tokens on average"],
      ["Key team", "0% from cache · 161,200 input tokens on average · answers measured: 10 of 15"],
      ["Key silent", "not measured"],
    ]);
    expect(section.textContent).not.toContain("More keys");
  });

  it("is absent when the server does not count", async () => {
    expect((await open()).queryByRole("region", { name: "Кэш Codex за 24 часа" })).toBeNull();
  });
});

describe("team keys behind a reached pool threshold", () => {
  const open = async (overrides: Partial<AccountSummary>) => {
    const row = account({ provider: "codex", status: "exhausted", eligible: false, fiveHourUtilization: 0.99,
      fiveHourResetAt: Date.now() + 3_600_000, teamKeys: { unaffected: 2, withReserve: 1, limited: 1 }, ...overrides });
    // The server omits the field, and a reply with an undefined one is refused.
    if (!row.teamKeys) delete row.teamKeys;
    const ui = render([row]);
    fireEvent.click(await ui.findByRole("button", { name: /^(Открыть|Open) person@example\.com$/ }));
    await ui.findByRole("region", { name: "person@example.com" });
    return ui;
  };
  afterEach(() => localStorage.clear());

  it("says that they keep working, which stop earlier and which are limited", async () => {
    const note = (await open({})).getByRole("note", { name: "Сработал внутренний порог Pooler" });
    expect(note.textContent).toContain("Ключи команды (2) продолжают работать, пока запросы принимает провайдер.");
    expect(note.textContent).toContain("Со своим пределом остатка: 1.");
    expect(note.textContent).toContain("Порог действует и на ключи команды (1): так решил оператор.");
  });

  it("says the same in English", async () => {
    localStorage.setItem(UI_LANGUAGE_KEY, "en");
    const note = (await open({ teamKeys: { unaffected: 1, withReserve: 0, limited: 0 } })).getByRole("note", { name: "Pooler's internal threshold is reached" });
    expect(note.textContent).toContain("Team keys (1) keep working while the provider accepts requests.");
    expect(note.textContent).not.toMatch(/remaining limit|operator/);
  });

  it.each<[string, Partial<AccountSummary>]>([
    ["no threshold is reached", { status: "ready", eligible: true, fiveHourUtilization: 0.2 }],
    ["the provider limit is spent", { fiveHourUtilization: 1 }],
    ["the provider asked to wait", { status: "held", heldUntil: Date.now() + 3_600_000 }],
    ["the account is off", { enabled: false, status: "disabled" }],
    ["no team key uses the account", { teamKeys: undefined }],
  ])("stays silent when %s", async (_case, overrides) => {
    expect((await open(overrides)).queryByRole("note", { name: "Сработал внутренний порог Pooler" })).toBeNull();
  });
});

function config(overrides: Partial<AccountPoolConfig> = {}): AccountPoolConfig {
  return {
    pinnedFailover:false,
    anthropicUpstreamBaseUrl: "https://api.anthropic.com",
    codexUpstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
    kimiUpstreamBaseUrl: "https://api.kimi.com/coding/v1",
    zaiUpstreamBaseUrl: "https://api.z.ai/api/coding/paas/v4",
    opencodeGoUpstreamBaseUrl: "https://opencode.ai/zen/go/v1",
    opencodeFreeUpstreamBaseUrl: "https://opencode.ai/inference/openai/v1",
    neuraldeepUpstreamBaseUrl: "https://api.neuraldeep.ru/v1",
    cursorUpstreamBaseUrl: "https://api2.cursor.sh",
    devinUpstreamBaseUrl: "https://server.codeium.com",
    grokUpstreamBaseUrl: "https://api.x.ai/v1",
    maxConcurrentRequestsPerAccount: 2,
    codexScopedReplayProjectId: null,
    codexScopedReplayWindowMs: 0,
    claudeRequestStartIntervalMs: 0,
    nativeQuotaRefreshSeconds: 210,
    switchThreshold: 0.98,
    fiveHourSwitchThreshold: null,
    weeklySwitchThreshold: null,
    routingStrategy: "sequential",
    reserveDrainHours: 24,
    restDays: [0, 6],
    vpnOnlyProviders: ["codex", "claude", "cursor", "devin"],
    vpnGuardEnabled: false,
    busyOverflow: true,
    vpnPolicyVersion:2,
    vpnStatusFile: null,
    browserHostId: null,
    ...overrides,
  };
}

function render(
  accounts = [account()],
  extraRpc: Record<string, (input: any) => object | null | Promise<object | null>> = {},
) {
  return renderSlot(
    app.settingsSections[0]!,
    {},
    {
      rpc: {
        "status.get": () => status(accounts),
        "config.get": () => config(),
        "models.access": () => ({ providers: [], grants: [], refusals: [], titles: {} }),
        "native.accounts": () => ({managed: false, accounts: []}),
        "codexResets.status": () => ({ source: "codex-resets.com", state: "disabled" }),
        ...extraRpc,
      },
      openUrl: () => true,
    },
  );
}

function providerSection(provider: AccountSummary["provider"]) {
  return within(document.getElementById(`pool-provider-${provider}`)!);
}

it("shows only the remote credential panel for a pinned Codex client", async () => {
  const pin = { url: "https://pool.example/v1", projectId: "project-one", hostId: "host-one" };
  const resetStatus = vi.fn(() => ({ source: "codex-resets.com", state: "disabled" }));
  const view = render([], { "status.get": () => ({ ...status([]), remoteCodex: { pin, configured: false } }), "codexResets.status": resetStatus });
  await view.findByLabelText("Клиентский токен");
  expect(providerSection("codex").getByText(pin.url)).toBeTruthy();
  expect(providerSection("codex").queryByLabelText(/Направлять треды/)).toBeNull();
  expect(providerSection("codex").queryByText("Аккаунтов пока нет.")).toBeNull();
  expect(view.queryByText("Войти в Codex")).toBeNull();
  expect(view.queryByText("В пуле нет аккаунтов")).toBeNull();
  expect(resetStatus).not.toHaveBeenCalled();
  expect(providerSection("claude").getByLabelText(/Направлять треды/)).toBeTruthy();
});

const externalPool = { state: "active", url: "https://pool.example/v1", checkedAt: 1_800_000_000_000,
  providers: [{ id: "codex", available: true, models: ["gpt-one", "gpt-two"] }] };

it("connects an external pool from an empty page, next to the ordinary sign-in", async () => {
  // The server reports a subscription only when there is one.
  let current: object = {};
  const connect = vi.fn(() => { current = { remoteSubscription: externalPool }; return externalPool; });
  const disconnect = vi.fn(() => { current = {}; return { state: "none", url: null, checkedAt: null, providers: [] }; });
  const view = render([], { "status.get": () => ({ ...status([]), ...current }),
    "remoteSubscription.set": connect, "remoteSubscription.clear": disconnect });
  await view.findByText("В пуле нет аккаунтов");
  for (const name of ["Войти в Claude", "Войти в Codex"]) expect(view.getByRole("button", { name })).toBeTruthy();
  const block = within(view.getByRole("region", { name: "Подписка на внешний пул" }));
  fireEvent.change(block.getByLabelText("Адрес внешнего пула"), { target: { value: "https://pool.example" } });
  fireEvent.change(block.getByLabelText("Клиентский токен"), { target: { value: "synthetic-token" } });
  fireEvent.click(block.getByRole("button", { name: "Подключить" }));
  await block.findByText("Внешний пул подключён.");
  expect(connect).toHaveBeenCalledExactlyOnceWith({ url: "https://pool.example", token: "synthetic-token" });
  // Codex now belongs to the external pool: nothing on the page suggests a local account for it.
  expect(view.queryByText("В пуле нет аккаунтов")).toBeNull();
  const codex = providerSection("codex");
  expect(codex.getByText("pool.example")).toBeTruthy();
  expect(codex.getByText("gpt-one, gpt-two")).toBeTruthy();
  expect(codex.getByText(/Локальный вход Codex.*не используется/)).toBeTruthy();
  for (const gone of [codex.queryByLabelText(/Направлять треды/), codex.queryByRole("button", { name: /Добавить аккаунт/ }),
    codex.queryByText("Аккаунтов пока нет."), codex.queryByRole("group", { name: "Публичные сбросы Codex" })]) expect(gone).toBeNull();
  expect(providerSection("claude").getByLabelText(/Направлять треды/)).toBeTruthy();
  expect(block.getByText(/^Проверено .* МСК$/)).toBeTruthy();
  const overview = view.getByRole("region", { name: "Обзор пула" });
  expect(overview.textContent).toContain("Провайдеров в работе1из 1 подключённых");
  expect(overview.textContent).toContain("всё в норме");
  fireEvent.click(block.getByRole("button", { name: "Отключить" }));
  expect(disconnect).not.toHaveBeenCalled();
  fireEvent.click(block.getByRole("button", { name: "Да, отключить" }));
  await view.findByText("В пуле нет аккаунтов");
  expect(disconnect).toHaveBeenCalledExactlyOnceWith(null);
  expect(providerSection("codex").getByLabelText(/Направлять треды/)).toBeTruthy();
});

it("rereads the page after a refused check and shows what the server holds", async () => {
  let current: object = externalPool;
  const view = render([account()], { "status.get": () => ({ ...status(), remoteSubscription: current }),
    "remoteSubscription.refresh": () => { current = { ...externalPool, state: "unauthorized" }; throw new Error("Внешний пул не принял токен."); } });
  const block = within(await view.findByRole("region", { name: "Подписка на внешний пул" }));
  fireEvent.click(await block.findByRole("button", { name: "Проверить и обновить" }));
  expect(await block.findByRole("alert")).toHaveProperty("textContent", "Внешний пул не принял токен.");
  expect(block.getByText("Токен не принят")).toBeTruthy();
  expect(providerSection("codex").getByText("Токен не принят")).toBeTruthy();
  expect(view.getByRole("button", { name: /Внимание \(перейти\).*Codex/ })).toBeTruthy();
});

it.each([{ accepting: false }, { vpn: { blockedProviders: ["codex"] } }])(
  "asks for attention when this BB itself keeps the external pool closed: %o", async closed => {
    const view = render([account()], { "status.get": () => ({ ...status(), ...closed, remoteSubscription: externalPool }) });
    expect(await view.findByRole("button", { name: /Внимание \(перейти\).*Codex/ })).toBeTruthy();
  });

it("keeps local Codex accounts in charge while a saved subscription is not in force", async () => {
  const local = account({ provider: "codex", email: "codex@example.com" });
  const view = render([local], { "status.get": () => ({ ...status([local]), remoteSubscription: { ...externalPool, state: "conflict" } }) });
  const block = within(await view.findByRole("region", { name: "Подписка на внешний пул" }));
  expect(block.getByText(/подписка не действует/)).toBeTruthy();
  expect(block.queryByRole("button", { name: "Проверить и обновить" })).toBeNull();
  expect(providerSection("codex").getByLabelText(/Направлять треды/)).toBeTruthy();
  expect(providerSection("codex").getByRole("button", { name: "Открыть codex@example.com" })).toBeTruthy();
  expect(providerSection("codex").queryByText(/Локальный вход Codex/)).toBeNull();
});

it("shows no subscription block next to the administrator's pin", async () => {
  const pin = { url: "https://pool.example/v1", projectId: "project-one", hostId: "host-one" };
  const view = render([], { "status.get": () => ({ ...status([]), remoteCodex: { pin, configured: true } }) });
  await view.findByText("Внешний пул Codex");
  expect(view.queryByText("Подписка на внешний пул")).toBeNull();
});

it("offers the VPN switch for every provider and changes only the chosen one", async () => {
  let saved = config();
  const view = render([account()], { "config.get": () => saved,
    "config.set": (patch: Partial<AccountPoolConfig>) => saved = { ...saved, ...patch } });
  await view.findByRole("checkbox", { name: "Только через VPN Grok" });
  const box = (name: string) => view.getByRole("checkbox", { name: `Только через VPN ${name}` }) as HTMLInputElement;
  await waitFor(() => expect(box("Grok").disabled).toBe(false));
  expect(view.getAllByRole("checkbox", { name: /^Только через VPN / })).toHaveLength(10);
  for (const name of ["Claude", "Codex", "Cursor", "Devin"]) expect(box(name).checked, name).toBe(true);
  for (const name of ["Kimi For Coding", "Z.ai Coding Plan", "OpenCode Go", "Grok"]) expect(box(name).checked, name).toBe(false);
  fireEvent.click(box("Grok"));
  await waitFor(() => expect(box("Grok").checked).toBe(true));
  expect(view.rpcCalls.filter(call => call.method === "config.set").map(call => call.input))
    .toEqual([{ vpnOnlyProviders: ["codex", "claude", "cursor", "devin", "grok"] }]);
});

const resetObservation: CodexResetObservation = {
  generatedAt: "2030-01-03T03:04:05.000Z", checkedAt: "2030-01-03T03:05:00.000Z",
  latestReset: { id: "confirmed-test", resetType: "regular", announcedAt: "2030-01-01T04:30:45.000Z", source: "observed" },
  scheduledReset: { id: "scheduled-test", resetType: "banked", announcedAt: "2030-01-02T03:01:00.000Z", scheduledFor: "2030-01-02T23:15:00.000Z", source: "x_post" },
};

it("places the public Codex monitor next to account credits without mixing either with usage windows", async () => {
  const now = Date.now();
  const read = vi.fn(() => ({ source: "codex-resets.com", state: "fresh", data: resetObservation }));
  const slot = render([account({
    provider: "codex", email: "codex@example.com", sevenDayResetAt: now + 3_600_000,
    resetCredits: { availableCount: 1, observedAt: now, credits: [{ title: null, expiresAt: null }] },
  })], { "codexResets.status": read });
  const codex = providerSection("codex");
  const monitor = await codex.findByRole("group", { name: "Публичные сбросы Codex" });
  expect(await within(monitor).findByText(/^Подтверждён трекером: обычный/)).toBeTruthy();
  expect(monitor.textContent).toContain("Анонс: накопительный");
  expect(monitor.textContent).toContain("UTC");
  expect(monitor.querySelectorAll("time")).toHaveLength(2);
  expect(monitor.querySelector("a")).toBeNull();
  expect(monitor.textContent).not.toContain("scheduled-test");
  expect(read).toHaveBeenCalledExactlyOnceWith(null);
  expect(providerSection("claude").queryByText("Публичные сбросы Codex")).toBeNull();
  expect(codex.getByText("↻ Сброс ×1")).toBeTruthy();
  fireEvent.click(await slot.findByRole("button", { name: "Открыть codex@example.com" }));
  expect(codex.getByText("Сохранённые сбросы", { selector: "h3" }).closest("details")!.querySelector("summary")!.textContent).toMatch(/^Особенности Codex/);
});

it.each([
  [{ state: "disabled" }, "Монитор выключен"],
  [{ state: "unknown" }, "Статус неизвестен"],
  [{ state: "stale", lastKnown: resetObservation }, "Данные устарели"],
  [{ state: "fresh", data: { ...resetObservation, latestReset: null, scheduledReset: null } }, "Нет подтверждений или анонсов"],
  [new Error("Untrusted RPC error"), "Статус неизвестен"],
] as const)("shows a safe public reset summary when evidence is unavailable (%s)", async (result, label) => {
  render([account()], { "codexResets.status": () => {
    if (result instanceof Error) return Promise.reject(result);
    return { source: "codex-resets.com", ...result };
  } });
  const codex = providerSection("codex");
  const monitor = await codex.findByRole("group", { name: "Публичные сбросы Codex" });
  expect(await within(monitor).findByText(label)).toBeTruthy();
  expect(monitor.textContent).not.toMatch(/Подтверждён трекером|Анонс:|Untrusted RPC error/);
});

function egressSnapshot(accountId: string) {
  return egressStateSchema.parse({
    schema: 1,
    profiles: [{
      id: "prepared-egress",
      version: 2,
      label: "Тестовый выход",
      node: "test-exit",
      hostIds: ["host-one"],
      transport: "ssh-connect",
      endpoint: "http://127.0.0.1:19081",
      dns: "remote",
      ipv4: true,
      ipv6: false,
      failure: "closed",
      expectedExit: ["192.0.2.1"],
      assurance: "proxy-enforced",
    }],
    bindings: { [accountId]: { id: "prepared-egress", version: 2 } },
  });
}

async function openEgressSettings(slot: ReturnType<typeof render>) {
  fireEvent.click(await slot.findByRole("button", { name: "Открыть карточку: person@example.com" }));
  fireEvent.click(slot.getByText(/Доступ и маршрут/, { selector: "summary" }));
  await slot.findByRole("option", { name: "Тестовый выход", selected: true });
}

describe("Account Pool settings", () => {
  it("shows the version and leaves updating to BB", async () => {
    const slot = render([]);
    const panel = within(await slot.findByRole("region", { name: "Обновление Pooler" }));
    expect(panel.getByText(`Версия Pooler ${version}`)).toBeTruthy();
    expect(panel.getByText("bb plugin update account-pool-balanced")).toBeTruthy();
    expect(panel.queryAllByRole("button")).toEqual([]);
    expect(slot.rpcCalls.filter(call => call.method.startsWith("update."))).toEqual([]);
  });

  it("puts hub status at the bottom inside collapsed technical details", async () => {
    const slot = render();
    const hubStatus = await slot.findByText("Хаб принимает · 2 в работе · используют bee");
    const details = hubStatus.closest("details");
    expect(details?.open).toBe(false);
    const content = Array.from(details?.parentElement?.children ?? []).filter((element) => element.tagName !== "STYLE");
    expect(content.at(-1)).toBe(details);
    fireEvent.click(slot.getByText("Технические детали"));
    expect(details?.open).toBe(true);
  });

  it('opens the native card and saves the existing all-projects control',async()=>{
    const projects={onlySelected:true,rules:[{projectId:'project-one',role:'inherit' as const}]};
    const slot=render([],{"native.accounts":()=>({managed:true,selectionRevision:'b'.repeat(64),accounts:[{accountId:'subscription-one',projects,projectsRevision:'a'.repeat(64),mixedProjects:false,executors:[],active:0,queued:0,uncertain:0}]}),"account.setProjects":()=>({account:{}})});
    fireEvent.click(await slot.findByRole('button',{name:'Открыть Аккаунт Google'}));
    const control=await slot.findByLabelText('Где использовать');
    expect(control.closest('.pool-settings')).not.toBeNull();
    expect((control as HTMLSelectElement).value).toBe('selected');
    expect(await slot.findByLabelText('Роль в project-one')).toBeTruthy();
    fireEvent.change(control,{target:{value:'all'}});
    await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'account.setProjects',input:{accountId:'subscription-one',projects:{...projects,onlySelected:false},expectedProjects:projects}}));
  });

  it('opens explicit settings and saves the priority by the common call',async()=>{
    const slot=render([],{"native.accounts":()=>({managed:true,selectionRevision:'b'.repeat(64),accounts:[{
      accountId:'subscription-two',label:'Second Google',projects:{onlySelected:false,rules:[]},projectsRevision:'a'.repeat(64),mixedProjects:false,
      executors:[{id:'second-host',enabled:true,autopilotAllowed:false}],active:0,queued:0,uncertain:0,
    }]}),"account.setPriority":()=>({account:{}}),"native.updateAccount":()=>null});
    expect(await slot.findByRole('button',{name:'Открыть Second Google'})).toBeTruthy();
    expect(slot.queryByRole('button',{name:'Использовать'})).toBeNull();
    fireEvent.pointerDown(slot.getByRole('button',{name:'Действия: Second Google'}));
    fireEvent.click(await slot.findByText('Задать приоритет…'));
    const priority=await slot.findByLabelText('Приоритет аккаунта');
    fireEvent.change(priority,{target:{value:'2'}});fireEvent.click(slot.getByRole('button',{name:'Сохранить'}));
    await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'account.setPriority',input:{accountId:'subscription-two',priority:2}}));
    await waitFor(()=>expect(slot.queryByRole('dialog')).toBeNull());
    fireEvent.click(slot.getByRole('button',{name:'Открыть Second Google'}));
    const concurrency=await slot.findByLabelText('Одновременная работа') as HTMLSelectElement;
    await waitFor(()=>expect(concurrency.disabled).toBe(false));
    expect(concurrency.value).toBe('1');
    fireEvent.change(concurrency,{target:{value:'2'}});
    await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'native.updateAccount',input:{accountId:'subscription-two',maxConcurrentSessions:2,expectedRevision:'b'.repeat(64)}}));
  });

  it('offers higher native concurrency while sessions are active or queued',async()=>{
    const slot=render([],{"native.accounts":()=>({managed:true,selectionRevision:'c'.repeat(64),accounts:[{
      accountId:'subscription-two',label:'Second Google',projects:{onlySelected:false,rules:[]},projectsRevision:'a'.repeat(64),mixedProjects:false,
      executors:[{id:'second-host',enabled:true,autopilotAllowed:false}],active:2,queued:1,uncertain:0,maxConcurrentSessions:2,
    }]}),"native.updateAccount":()=>null});
    fireEvent.click(await slot.findByRole('button',{name:'Открыть Second Google'}));
    const concurrency=await slot.findByLabelText('Одновременная работа') as HTMLSelectElement;
    await waitFor(()=>expect(concurrency.disabled).toBe(false));
    expect(concurrency.value).toBe('2');
    expect((await slot.findByRole('option',{name:'1'}) as HTMLOptionElement).disabled).toBe(true);
    expect((await slot.findByRole('option',{name:'24'}) as HTMLOptionElement).disabled).toBe(false);
    expect(slot.queryByRole('option',{name:'25'})).toBeNull();
    fireEvent.change(concurrency,{target:{value:'8'}});
    await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'native.updateAccount',input:{accountId:'subscription-two',maxConcurrentSessions:8,expectedRevision:'c'.repeat(64)}}));
  });

  it('saves native role, project role and automation switches in the same account settings without legacy preference calls',async()=>{
    const item={accountId:'subscription-two',label:'Second Google',role:'primary',priority:1,projects:{onlySelected:false,rules:[{projectId:'project-one',role:'inherit'}]},projectsRevision:'a'.repeat(64),mixedProjects:false,executors:[{id:'second-host',enabled:true,autopilotAllowed:false}],active:0,queued:0,uncertain:0};
    const slot=render([],{"native.accounts":()=>({managed:true,selectionRevision:'b'.repeat(64),accounts:[item]}),"account.setRole":()=>({account:{}}),"account.setAutopilotAllowed":()=>({account:{}}),"account.setProjects":()=>({account:{}})});
    fireEvent.click(await slot.findByRole('button',{name:'Открыть карточку: Second Google'}));
    fireEvent.click(await slot.findByRole('button',{name:'Изменить роль'}));
    fireEvent.click(await slot.findByRole('button',{name:'Резерв'}));
    fireEvent.click(slot.getByRole('button',{name:'Сохранить'}));
    await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'account.setRole',input:{accountId:'subscription-two',role:'reserve'}}));
    await waitFor(()=>expect(slot.queryByRole('dialog')).toBeNull());
    await waitFor(()=>expect((slot.getByLabelText('Разрешить автопилоту') as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(slot.getByLabelText('Разрешить автопилоту'));
    await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'account.setAutopilotAllowed',input:{accountId:'subscription-two',allowed:true,expectedAllowed:false}}));
    await waitFor(()=>expect(slot.getByLabelText('Роль в project-one').closest('fieldset')?.disabled).toBe(false));
    fireEvent.change(slot.getByLabelText('Роль в project-one'),{target:{value:'primary'}});
    await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'account.setProjects',input:{accountId:'subscription-two',projects:{onlySelected:false,rules:[{projectId:'project-one',role:'primary'}]},expectedProjects:item.projects}}));
    expect(slot.rpcCalls.some(call=>call.method==='native.prefer')).toBe(false);
  });
  it('shows a useful error when native settings conflict instead of claiming a saved priority',async()=>{
    const slot=render([],{"native.accounts":()=>({managed:true,selectionRevision:'b'.repeat(64),accounts:[{accountId:'subscription-two',label:'Second Google',role:'primary',priority:1,projects:{onlySelected:false,rules:[]},projectsRevision:'a'.repeat(64),mixedProjects:false,executors:[],active:0,queued:0,uncertain:0}]}),"account.setRole":()=>{throw Error('native-selection-changed');}});
    fireEvent.click(await slot.findByRole('button',{name:'Открыть Second Google'}));
    fireEvent.click(await slot.findByRole('button',{name:'Изменить роль'}));
    fireEvent.click(await slot.findByRole('button',{name:'Резерв'}));
    fireEvent.click(slot.getByRole('button',{name:'Сохранить'}));
    await within(await slot.findByRole('dialog')).findByText('Настройки изменились в другой сессии. Обновите данные и повторите.');
  });

  it("names a paused machine, the end of the pause and what is still open there", async () => {
    const until = Date.now() + 10 * 60_000, pause = { startedAt: Date.now(), until, starting: 1 };
    const slot = render([], {"native.accounts": () => ({managed: true, accounts: [], pauses: [
      { ...pause, hostId: "host-known", running: 2 }, { ...pause, hostId: "host-over", until: Date.now() - 1, running: 0 }]})});
    const line = await slot.findByText(/^host-known: пауза до \d\d:\d\d\. Новые сеансы ждут и начнутся сами, ещё открыто: 3\.$/);
    expect(line.getAttribute("role")).toBe("status");
    expect(slot.queryByText(/host-over/)).toBeNull();
  });
  it("shows one official Google subscription across executors without an OAuth sign-in", async () => {
    const slot = render([], {"native.accounts": () => ({managed: true, accounts: [{accountId: "subscription-one", executors: [
      {id: "official-desktop", enabled: true, autopilotAllowed: false},
      {id: "official-worker", enabled: true, autopilotAllowed: true},
    ], active: 1, queued: 2, uncertain: 0, maxConcurrentSessions: 2}]})});
    const row = await slot.findByRole("button", { name: "Открыть Аккаунт Google" });
    // The queue and the places are counted for the provider, not in a row, as everywhere.
    expect(row.textContent).not.toMatch(/Сеансы|В очереди/);
    expect(providerSection("agy").getByText(/В работе: 1; в очереди: 2\. Предел на аккаунт: 2\./)).toBeTruthy();
    expect(within(row).getByText("Данные о квотах ещё не получены")).toBeTruthy();
    fireEvent.click(slot.getByText("Выбранные аккаунты", { selector: "summary" }));
    const overview = await slot.findByRole("region", { name: "Выбранные аккаунты" });
    expect(within(overview).getAllByText("Не выбран").length).toBeGreaterThan(0);
    expect(within(overview).queryByText("Выбирается для сеанса")).toBeNull();
    expect(slot.queryByText("В пуле нет аккаунтов")).toBeNull();
    expect(slot.getByRole("switch", {name: "Направлять треды Antigravity"})).toBeTruthy();
    expect(slot.rpcCalls.some(call => call.method === "agyAccounts.loginStart")).toBe(false);
  });
  it("keeps managed routing available when the route was previously disabled", async () => {
    const slot=render([], {
      "native.accounts":()=>({managed:true,accounts:[]}),
      "status.get":()=>({...status([]),routing:{...status([]).routing,agy:false}}),
      "routing.set":()=>null,
    });
    await providerSection("agy").findByText("Аккаунтов пока нет.");
    const toggle=slot.getByRole("switch",{name:"Направлять треды Antigravity"});
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:"routing.set",input:{provider:"agy",enabled:true}}));
  });
  it("surfaces native registry failures without offering an OAuth retry", async () => {
    const slot=render([], {"native.accounts":()=>{throw Error("registry unavailable");}});
    await slot.findByText("Не удалось загрузить аккаунты: registry unavailable");
    expect(slot.getByRole("switch", {name:"Направлять треды Antigravity"})).toBeTruthy();
    expect(slot.rpcCalls.some(call=>call.method === "agyAccounts.loginStart")).toBe(false);
  });
  it("checks the selected lease and refreshes status after a confirmed stop", async () => {
    const leaseId = "11111111-1111-4111-8111-111111111111";
    let released = false;
    const slot = render([], {
      "status.get": () => ({
        ...status([]),
        uncertainNativeLeases: released ? [] : [{leaseId, executorId:"example-executor", kind:"catalog", ageMs:125_000}],
      }),
      "native.checkStopped": () => { released = true; return {state:"released"}; },
    });
    expect(await slot.findByText("example-executor · каталог · 2 мин")).toBeTruthy();
    expect(slot.queryByText(/attest-stopped/)).toBeNull();
    expect(slot.getByRole("button", {name:"Освободить без подтверждения остановки: example-executor"})).toBeTruthy();
    fireEvent.click(slot.getByRole("button", {name:"Проверить процесс и освободить"}));
    await slot.findByText("Остановка подтверждена. Место освобождено.");
    await waitFor(() => expect(slot.queryByText("example-executor · каталог · 2 мин")).toBeNull());
    expect(slot.rpcCalls).toContainEqual({method:"native.checkStopped", input:{leaseId}});
  });

  it("explains why an unconfirmed lease keeps its slot", async () => {
    const leaseId = "22222222-2222-4222-8222-222222222222";
    const slot = render([], {
      "status.get": () => ({
        ...status([]),
        uncertainNativeLeases: [{leaseId, executorId:"example-executor", kind:"task", ageMs:45_000, reason:"receipt-missing"}],
      }),
      "native.checkStopped": () => ({state:"kept", reason:"unit-active"}),
    });
    expect(await slot.findByText("Причина: на машине нет квитанции запуска для этого сеанса")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", {name:"Проверить процесс и освободить"}));
    await slot.findByText("Остановка не подтверждена. Место остаётся занятым. Причина: задача ещё работает.");
    expect(slot.getByText("example-executor · задача · 45 с")).toBeTruthy();
  });

  it("sorts managed priorities without presenting an active admission as usage or copying OAuth quota", async () => {
    const native = {
      projects: {onlySelected:false, rules:[]}, projectsRevision: "a".repeat(64), mixedProjects:false,
      executors: [{id:"fixture", enabled:true, autopilotAllowed:false}], queued: 0, uncertain: 0,
    };
    const slot = render([account({provider:"agy", label:"OAuth only", email:"oauth@example.com"})], {
      "native.accounts": () => ({managed:true, selectionRevision:"b".repeat(64), accounts:[
        {...native, accountId:"second", label:"Google second", priority:20, active:0},
        {...native, accountId:"first", label:"Google first", priority:2, active:1, queued:2},
      ]}),
      "account.setPriority": () => ({account:{}}),
    });
    const first = await slot.findByRole("button", {name:"Открыть Google first"});
    const second = slot.getByRole("button", {name:"Открыть Google second"});
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(first).getByText("Приоритет 2")).toBeTruthy();
    for (const row of [first, second]) expect(within(row).getByText("Данные о квотах ещё не получены")).toBeTruthy();
    expect(providerSection("agy").getByText(/В работе: 1; в очереди: 2\. Предел на аккаунт: 1\./)).toBeTruthy();
    expect(slot.queryByText("Текущий")).toBeNull();
    expect(slot.queryByText(/использован/)).toBeNull();
    expect(slot.queryByRole("button", {name:"Открыть oauth@example.com"})).toBeNull();
    fireEvent.click(first);
    fireEvent.click(await slot.findByRole("button", {name:"Изменить приоритет"}));
    fireEvent.change(await slot.findByRole("spinbutton", {name:"Приоритет аккаунта"}), {target:{value:"4"}});
    fireEvent.click(slot.getByRole("button", {name:"Сохранить"}));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({
      method:"account.setPriority", input:{accountId:"first", priority:4},
    }));
  });

  it("refreshes the sessions and the quota when native telemetry changes", async () => {
    const now = Date.now();
    const initial = {
      accountId: "google-primary", label: "Google primary", maxConcurrentSessions: 8,
      executors: [{id: "fixture", enabled: true, autopilotAllowed: false}],
      active: 3, queued: 0, uncertain: 0,
    };
    const updated = {
      ...initial, active: 9,
      leases: Array.from({length: 9}, (_, i) => ({phase: "active", kind: i === 8 ? "catalog" : "task"})),
      quotaWindows: {
        fiveHour: {utilization: 0.21, resetAt: now + 3_600_000, observedAt: now, stale: false, limit: null},
        weekly: {utilization: 0.63, resetAt: now + 86_400_000, observedAt: now, stale: false, limit: null},
      },
    };
    let current: typeof initial = initial;
    const slot = render([], {"native.accounts": () => ({managed: true, accounts: [current]})});
    const row = await slot.findByRole("button", {name: "Открыть Google primary"});
    expect(providerSection("agy").getByText(/В работе: 3;/)).toBeTruthy();
    current = updated;
    await slot.emitRealtime(ACCOUNT_POOL_NATIVE_CHANGED, {});
    expect(await within(row).findByText("5Ч")).toBeTruthy();
    expect(providerSection("agy").getByText(/В работе: 9;/)).toBeTruthy();
    expect(within(row).getByText("Осталось 79%")).toBeTruthy();
    expect(within(row).getByText("7Д")).toBeTruthy();
    expect(within(row).getByText("Осталось 37%")).toBeTruthy();
    current = {
      ...updated,
      quotaStatus: {observedAt: now, stale: true, error: "collection-failed"},
    } as typeof initial;
    await slot.emitRealtime(ACCOUNT_POOL_NATIVE_CHANGED, {});
    expect(await within(row).findByText("5Ч · устарело")).toBeTruthy();
    expect(within(row).getByText("Осталось 37%")).toBeTruthy();
  });

  it.each([60, 210])("marks a recent snapshot stale when collection fails after %i seconds", async seconds => {
    const target = { accountId: "example", executorId: "preview", hostId: "host-one" };
    const observedAt = Date.now() - seconds * 1000;
    let now = observedAt;
    const collect = vi.fn().mockResolvedValueOnce({
      ...target, schema: "oxi/native-account-quota/1", observedAt, rows: [
        { group: "Example", window: "fiveHour", remainingPercent: 79, resetAt: observedAt + 3_600_000 },
        { group: "Example", window: "weekly", remainingPercent: 37, resetAt: observedAt + 86_400_000 },
      ],
    }).mockRejectedValueOnce(new Error("synthetic collection failure"));
    const collector = new NativeQuota(async () => [target], collect, () => now);
    await collector.refreshAll();
    now += seconds * 1000;
    await collector.refreshAll();
    const { quota, status } = collector.statusAccount([target]);
    expect(status).toEqual({ observedAt, stale: false, error: "collection-failed" });
    const slot = render([], { "native.accounts": () => ({ managed: true, accounts: [{
      accountId: target.accountId, label: "Example", quota, quotaStatus: status,
      quotaWindows: {
        fiveHour: { utilization: 0.21, resetAt: observedAt + 3_600_000, observedAt, stale: false, limit: null },
        weekly: { utilization: 0.63, resetAt: observedAt + 86_400_000, observedAt, stale: false, limit: null },
      },
      executors: [{ id: target.executorId, enabled: true, autopilotAllowed: false }],
      active: 0, queued: 0, uncertain: 0,
    }] }) });
    const row = await slot.findByRole("button", { name: "Открыть Example" });
    expect(row.textContent).toContain("5Ч · устарело");
    expect(row.textContent).toContain("Осталось 37%");
  });

  it("shows counts, real cycle reset, zero and distinct quota collection states", async () => {
    const empty = {fiveHourUtilization:null, observedAt:null, lastUsedAt:null};
    const row = (suffix: number, label: string, props: Partial<AccountSummary>) => account({
      ...empty, id:`11111111-1111-4111-8111-11111111111${suffix}`, email:label, label, ...props,
    });
    const slot = render([
      row(1, "neural@example.com", {provider:"neuraldeep", policy:{enabled:true, fiveHourKeep:null, weeklyKeep:50, reserveDrainHours:null, schedule:null}, providerBudgetEvidence:{
        provider:"neuraldeep", source:"usage", observedAt:Date.now(),
        windows:[
          {id:"session", remainingPercent:0, resetAt:null, durationMinutes:null},
          {id:"weekly", remainingPercent:65, resetAt:null, durationMinutes:10080},
        ],
        chatRequests:{session:{remaining:0, limit:20}, weekly:{remaining:65, limit:100}, cooldownSeconds:30},
      }}),
      row(2, "cycle@example.com", {provider:"cursor", sevenDayUtilization:0.38, sevenDayResetAt:Date.now() + 3_600_000}),
      row(3, "error@example.com", {provider:"cursor", quotaCollection:"error", sevenDayUtilization:0.81}),
      row(4, "pending@example.com", {provider:"cursor"}),
      row(5, "grok@example.com", {provider:"grok"}),
      row(6, "devin@example.com", {provider:"devin", quotaCollection:"error", quotaFailure:{reason:"http", httpStatus:403}}),
    ]);
    const neural = within(await slot.findByRole("button", {name:"Открыть neural@example.com"}));
    expect(neural.getByText("Осталось 0 из 20 запр.")).toBeTruthy();
    expect(neural.getByText("Осталось 65 из 100 запр.")).toBeTruthy();
    expect(neural.getByText(/лимит достигнут/)).toBeTruthy();
    expect(neural.getAllByText("Сброс неизвестен")).toHaveLength(2);
    expect(neural.getByText(/потолок 50% · 70% от потолка/)).toBeTruthy();
    const cycle = within(slot.getByRole("button", {name:"Открыть cycle@example.com"}));
    expect(cycle.getByText("ЦИКЛ")).toBeTruthy();
    expect(cycle.getByText("Осталось 62%")).toBeTruthy();
    expect(cycle.getByText(/через 1 ч/)).toBeTruthy();
    expect(within(slot.getByRole("button", {name:"Открыть error@example.com"})).getByText("Ошибка сбора квот")).toBeTruthy();
    expect(within(slot.getByRole("button", {name:"Открыть pending@example.com"})).getByText("Данные о квотах ещё не получены")).toBeTruthy();
    expect(within(slot.getByRole("button", {name:"Открыть grok@example.com"})).getByText("Источник не отдаёт данные о квотах")).toBeTruthy();
    expect(slot.queryByText("Нет свежих квот")).toBeNull();
    const reason = "Ошибка сбора квот: провайдер отказал (HTTP 403)";
    expect(within(slot.getByRole("button", {name:"Открыть devin@example.com"})).getByText(reason)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", {name:"Открыть devin@example.com"}));
    expect(within(await slot.findByRole("region", {name:"devin@example.com"})).getByText(reason)).toBeTruthy();
  });

  it("uses only fresh matching OAuth Antigravity evidence and clears each value at its real reset", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const proof = {
        provider: "agy" as const, source: "usage" as const, observedAt: now,
        windows: [
          {id:"group:aaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbb", remainingPercent:0, resetAt:now + 5000, durationMinutes:null},
          {id:"group:aaaaaaaaaaaaaaaa:cccccccccccccccc", remainingPercent:72, resetAt:now + 600_000, durationMinutes:null},
        ],
      };
      const foreign = {...proof, provider:"cursor" as const};
      const stale = {...proof, observedAt:now - 600_001};
      const fixtures = [proof, foreign, stale].map((providerBudgetEvidence, index) =>
        account({
          id:`22222222-2222-4222-8222-22222222222${index}`, provider:"agy",
          email:`oauth-${index}@example.com`, fiveHourUtilization:null, providerBudgetEvidence,
        }),
      );
      const slot = render(fixtures);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const scope = (index: number) => within(slot.getByRole("button", {name:`Открыть oauth-${index}@example.com`}));
      expect(scope(0).getByText("Осталось 0%")).toBeTruthy();
      expect(scope(0).getByText("Осталось 72%")).toBeTruthy();
      expect(scope(1).getByText("Данные о квотах ещё не получены")).toBeTruthy();
      expect(scope(2).getByText("Данные о квотах ещё не получены")).toBeTruthy();
      expect(slot.queryByText("Текущий")).toBeNull();

      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(scope(0).getByText(/ждём свежих квот/)).toBeTruthy();
      expect(scope(0).queryByText("Осталось 0%")).toBeNull();
      expect(scope(0).queryByText(/лимит достигнут/)).toBeNull();
      expect(scope(0).getByText("Осталось 72%")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks uncertain execution and does not present it as ready", async () => {
    const slot = render([], {"native.accounts": () => ({managed: true, accounts: [{accountId: "subscription-one", executors: [
      {id: "official-desktop", enabled: true, autopilotAllowed: false},
    ], active: 0, queued: 0, uncertain: 1}]})});
    const row = await slot.findByRole("button", {name: "Открыть Аккаунт Google"});
    expect(within(row).getByText("Ошибка")).toBeTruthy();
    expect(within(row).queryByText("В работе")).toBeNull();
  });

  it("saves the explicit account permission with compare-and-set and reports conflicts", async () => {
    const slot=render([account()], {"account.setAutopilotAllowed":()=>{throw Error("permission changed");}});
    fireEvent.click(await slot.findByRole("button", {name:"Открыть карточку: person@example.com"}));
    fireEvent.click(slot.getByText(/Доступ и маршрут/, { selector: "summary" }));
    const checkbox=slot.getByRole("checkbox",{name:"Разрешить автопилоту"}) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    await slot.findByText("Не удалось сохранить разрешение. Обновите данные и повторите.");
    expect(slot.rpcCalls).toContainEqual({method:"account.setAutopilotAllowed",input:{accountId:account().id,allowed:true,expectedAllowed:false}});
    expect(checkbox.checked).toBe(false);
  });

  it("shows the assigned egress profile in ordinary account settings without an operator grant", async () => {
    const selected = account();
    const snapshot = egressSnapshot(selected.id);
    const slot = render([selected], { "egress.status": () => snapshot });
    await openEgressSettings(slot);

    expect(slot.getByRole("combobox", { name: "Выходной профиль" }).hasAttribute("disabled")).toBe(false);
    expect(slot.rpcCalls).toContainEqual({ method: "egress.status", input: null });
    expect(slot.rpcCalls.some(({ method }) =>
      ["egress.bind", "egress.proxy"].includes(method)
    )).toBe(false);
  });

  it("shows the full display name for an existing assigned profile", async () => {
    const selected = account();
    const snapshot = egressSnapshot(selected.id);
    const slot = render([selected], {
      "egress.status": () => ({...snapshot, displayNames: {"prepared-egress:2": "full-node-name"}}),
    });
    fireEvent.click(await slot.findByRole("button", {name: "Открыть карточку: person@example.com"}));
    fireEvent.click(slot.getByText(/Доступ и маршрут/, {selector: "summary"}));
    await slot.findByRole("option", {name: "full-node-name", selected: true});
    expect(slot.queryByRole("option", {name: "Тестовый выход"})).toBeNull();
  });

  it("explains an unavailable exit once, with a readable exit and machine name", async () => {
    const stored = "Assigned account egress unavailable; no fallback or replay.";
    const selected = account({ status: "error", eligible: false, error: stored });
    const snapshot = egressSnapshot(selected.id);
    const [exit] = snapshot.profiles;
    const prepared = { ...exit!, label: "Managed exit north-1", hostIds: ["host-one"] };
    const slot = render([selected], {
      "egress.status": () => ({ ...snapshot, profiles: [prepared, { ...prepared, id: "other-exit", version: 1 }] }),
      // A check of the account fails for the same reason that is already on the card.
      "account.refreshUsage": () => { throw Error(stored); },
    });
    fireEvent.click(await slot.findByRole("button", { name: "Открыть карточку: person@example.com" }));
    await slot.findByRole("option", { name: "Управляемый выход north-1", selected: true });
    expect(slot.getByRole("option", { name: "Управляемый выход north-1 · 2" })).toBeTruthy();
    expect(slot.getByText(/^Поддерживаемые машины: bee\. При отказе запрос завершается\./)).toBeTruthy();
    const card = within(slot.getByRole("region", { name: "person@example.com" }));
    fireEvent.click(card.getByRole("button", { name: "Обновить квоты" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "account.refreshUsage", input: { accountId: selected.id } }));
    await waitFor(() => expect(card.getByRole("button", { name: "Обновить квоты" }).hasAttribute("disabled")).toBe(false));
    const reason = "Назначенный выход аккаунта недоступен. Запрос не отправлен другим маршрутом и не повторён. Проверьте выходной профиль в разделе «Доступ и маршрут».";
    expect(card.getAllByRole("alert").filter(alert => alert.textContent === reason)).toHaveLength(1);
    expect(card.queryByText(/Assigned|Managed|host-one/)).toBeNull();
    // The names are for reading only: choosing an exit still sends its own reference.
    fireEvent.change(slot.getByRole("combobox", { name: "Выходной профиль" }), { target: { value: "other-exit" } });
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "egress.bind", input: { accountId: selected.id, ref: { id: "other-exit", version: 1 } } }));
  });

  it("keeps the text of an unknown account error off the page", async () => {
    const slot = render([account({ status: "error", eligible: false, error: "Upstream refused org-fixture-1 with HTTP 403." })]);
    fireEvent.click(await slot.findByRole("button", { name: "Открыть карточку: person@example.com" }));
    expect(await slot.findByText(/^Последний запрос аккаунта завершился ошибкой \(HTTP 403\)\./)).toBeTruthy();
    expect(slot.container.textContent).not.toContain("org-fixture-1");
  });

  it("lists each exit once and keeps the assigned version until the user applies a change", async () => {
    const selected = account();
    const snapshot = egressSnapshot(selected.id);
    const newest = snapshot.profiles[0]!;
    const previous = { ...newest, version: 1, hostIds: ["previous-host"] };
    const otherExit = { ...newest, id: "other-exit", version: 1, label: "Другой выход" };
    const slot = render([selected], {
      "egress.status": () => ({
        ...snapshot,
        profiles: [newest, previous, otherExit],
        bindings: { [selected.id]: { id: previous.id, version: previous.version } },
        displayNames: { "prepared-egress:2": "Основной выход" },
      }),
      "egress.bind": () => null,
    });
    fireEvent.click(await slot.findByRole("button", { name: "Открыть карточку: person@example.com" }));
    fireEvent.click(slot.getByText(/Доступ и маршрут/, { selector: "summary" }));

    await slot.findByRole("option", { name: "Основной выход", selected: true });
    const profile = slot.getByRole("combobox", { name: "Выходной профиль" });
    expect(within(profile).getAllByRole("option").map(option => option.textContent)).toEqual([
      "Текущий маршрут Pooler", "Основной выход", "Другой выход",
    ]);
    // The machine is not among the pool's clients, so it has no name to show.
    expect(slot.getByText(/^Поддерживаемые машины: 1 без известного имени\. /)).toBeTruthy();
    expect(slot.container.textContent).not.toContain("previous-host");
    expect(slot.rpcCalls.some(({ method }) => method === "egress.bind")).toBe(false);

    fireEvent.click(slot.getByRole("button", { name: "Применить актуальную конфигурацию" }));
    expect(slot.rpcCalls).toContainEqual({
      method: "egress.bind", input: { accountId: selected.id, ref: { id: newest.id, version: newest.version } },
    });
    await waitFor(() => expect(profile.hasAttribute("disabled")).toBe(false));
    fireEvent.change(profile, { target: { value: otherExit.id } });
    expect(slot.rpcCalls).toContainEqual({
      method: "egress.bind", input: { accountId: selected.id, ref: { id: otherExit.id, version: otherExit.version } },
    });
  });

  it("saves a profile and proxy through the ordinary account settings and reloads the profile", async () => {
    const selected = account();
    const snapshot = egressSnapshot(selected.id);
    const statusRpc = vi.fn(() => snapshot)
      .mockReturnValueOnce(snapshot)
      .mockReturnValueOnce({ ...snapshot, bindings: {} });
    const slot = render([selected], {
      "egress.status": statusRpc,
      "egress.bind": () => null,
      "egress.proxy": () => null,
    });
    await openEgressSettings(slot);

    const profile = slot.getByRole("combobox", { name: "Выходной профиль" });
    const proxy = slot.getByLabelText("Прокси аккаунта");
    fireEvent.change(profile, { target: { value: "" } });
    await slot.findByRole("option", { name: "Текущий маршрут Pooler", selected: true });

    const url = "http://proxy.example:8080";
    fireEvent.change(proxy, { target: { value: url } });
    fireEvent.click(slot.getByRole("button", { name: "Сохранить прокси" }));
    await slot.findByRole("option", { name: "Тестовый выход", selected: true });
    expect(statusRpc).toHaveBeenCalledTimes(3);
    expect(slot.rpcCalls).toContainEqual({ method: "egress.bind", input: { accountId: selected.id, ref: null } });
    expect(slot.rpcCalls).toContainEqual({ method: "egress.proxy", input: { accountId: selected.id, url } });
    expect(slot.rpcCalls.some(({ method }) => method.startsWith("management."))).toBe(false);
  });

  it("opens the selected account browser from its menu", async () => {
    const selected = account();
    const slot = render([selected], { "browser.open": () => ({ opened: true }) });
    fireEvent.pointerDown(await slot.findByRole("button", { name: "Действия: person@example.com" }), { button: 0, ctrlKey: false });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Открыть в браузере" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "browser.open", input: { accountId: selected.id } }));
    await slot.findByText("Браузер открыт на машине Pooler.");
  });

  it("opens a pasted authorization link in the selected profile without adding an account", async () => {
    const selected = account();
    const response = deferred<object>();
    const slot = render([selected], { "browser.open": () => response.promise });
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    fireEvent.click(slot.getByText("Аккаунт и действия", { selector: "summary" }));
    const dialog = within(slot.getByRole("region", { name: "person@example.com" }));
    expect(dialog.queryByRole("textbox", { name: "Ссылка для открытия" })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Открыть другую ссылку" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Ссылка для открытия" }), { target: { value: "https://login.example/authorize?state=synthetic" } });
    fireEvent.click(dialog.getByRole("button", { name: "Открыть ссылку" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "browser.open", input: { accountId: selected.id, url: "https://login.example/authorize?state=synthetic" } }));
    expect(dialog.getByRole("button", { name: "Открываю…" }).hasAttribute("disabled")).toBe(true);
    await act(async () => response.resolve({ opened: true }));
    await dialog.findByText("Браузер открыт на машине Pooler.");
    expect(slot.rpcCalls.some(call => call.method === "account.add")).toBe(false);
  });

  it("keeps browser errors in the card and permits retry without losing the link", async () => {
    let attempts = 0;
    const slot = render([account()], { "browser.open": () => { if (++attempts === 1) throw new Error("VPN confirmation unavailable"); return { opened: true }; } });
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    fireEvent.click(slot.getByText("Аккаунт и действия", { selector: "summary" }));
    const dialog = within(slot.getByRole("region", { name: "person@example.com" }));
    expect(dialog.queryByRole("textbox", { name: "Ссылка для открытия" })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Открыть другую ссылку" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Ссылка для открытия" }), { target: { value: "https://login.example/" } });
    fireEvent.click(dialog.getByRole("button", { name: "Открыть ссылку" }));
    await dialog.findByText("VPN confirmation unavailable");
    expect((dialog.getByRole("textbox", { name: "Ссылка для открытия" }) as HTMLInputElement).value).toBe("https://login.example/");
    fireEvent.click(dialog.getByRole("button", { name: "Открыть ссылку" }));
    await dialog.findByText("Браузер открыт на машине Pooler.");
  });

  it("shows a new OAuth failure instead of a previous browser failure", async () => {
    const slot = render([account()], {
      "browser.open": () => { throw new Error("Synthetic browser VPN failure"); },
      "login.reauthorize": () => { throw new Error("Synthetic OAuth failure"); },
    });
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    fireEvent.click(slot.getByText("Аккаунт и действия", { selector: "summary" }));
    fireEvent.click(within(slot.getByRole("region", { name: "person@example.com" })).getByRole("button", { name: "Открыть в браузере" }));
    await within(slot.getByRole("region", { name: "person@example.com" })).findByText("Synthetic browser VPN failure");
    fireEvent.pointerDown(slot.getByRole("button", { name: "Другие действия аккаунта" }), { button: 0, ctrlKey: false });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Авторизоваться заново" }));
    await within(slot.getByRole("dialog")).findByText("Synthetic OAuth failure");
    expect(slot.queryByText("Synthetic browser VPN failure")).toBeNull();
  });

  it("opens the existing reauthorization URL in that account profile", async () => {
    const selected = account();
    const slot = render([selected], {
      "login.reauthorize": () => ({ sessionId: "fixture-session", authorizeUrl: "https://login.example/authorize?state=synthetic", expiresAt: Date.now() + 600000 }),
      "browser.open": () => ({ opened: true }),
    });
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    fireEvent.click(slot.getByText("Аккаунт и действия", { selector: "summary" }));
    fireEvent.pointerDown(slot.getByRole("button", { name: "Другие действия аккаунта" }), { button: 0, ctrlKey: false });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Авторизоваться заново" }));
    fireEvent.click(await slot.findByRole("button", { name: "Открыть в профиле аккаунта" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "browser.open", input: { accountId: selected.id, url: "https://login.example/authorize?state=synthetic" } }));
  });
  it.each(['start','complete'])('shows a Claude reauthorization %s error and offers retry',async stage=>{
    const selected=account();
    const failure='Вы вошли в другой аккаунт';
    const slot=render([selected],{
      'login.reauthorize':()=>{if(stage==='start')throw new Error(failure);return {sessionId:'fixture-session',authorizeUrl:'https://login.example/authorize',expiresAt:Date.now()+600000};},
      'login.complete':()=>{throw new Error(failure);},
    });
    fireEvent.click(await slot.findByRole('button',{name:'Открыть person@example.com'}));
    fireEvent.click(slot.getByText("Аккаунт и действия", { selector: "summary" }));
    fireEvent.pointerDown(slot.getByRole("button", { name: "Другие действия аккаунта" }), { button: 0, ctrlKey: false });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Авторизоваться заново" }));
    if(stage==='complete'){
      fireEvent.change(await slot.findByRole('textbox',{name:'Код авторизации Claude'}),{target:{value:'code#state'}});
      fireEvent.click(slot.getByRole('button',{name:'Завершить'}));
    }
    await within(slot.getByRole('dialog')).findByText(failure);
    expect(slot.getByRole('button',{name:'Попробовать снова'})).toBeTruthy();
  });
  it("reauthorizes the selected disabled account rather than adding another account", async () => {
    const selected=account({enabled:false,status:'disabled',error:'[OAUTH_REAUTH_REQUIRED] OAuth refresh failed with HTTP 400.'});
    const slot=render([selected],{'login.reauthorize':()=>({sessionId:'fixture-session',authorizeUrl:'https://login.example/authorize',expiresAt:Date.now()+600000})});
    fireEvent.click(await slot.findByRole('button',{name:'Открыть person@example.com'}));
    fireEvent.click(slot.getByText("Аккаунт и действия", { selector: "summary" }));
    fireEvent.pointerDown(slot.getByRole("button", { name: "Другие действия аккаунта" }), { button: 0, ctrlKey: false });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Авторизоваться заново" }));
    await slot.findByText('Повторная авторизация Claude');
    expect(slot.rpcCalls).toContainEqual({method:'login.reauthorize',input:{accountId:selected.id}});
    expect(slot.rpcCalls.some(call=>call.method==='login.start')).toBe(false);
    expect(slot.getByText(/Войдите именно в person@example.com/)).toBeTruthy();
  });
  it("keeps the account card open through debounce and in-flight policy save", async () => {
    const selected = account();
    const response = deferred<object>();
    const slot = render([selected], { "account.setPolicy": () => response.promise });
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    fireEvent.click(slot.getByText(/Доступ и маршрут/, { selector: "summary" }));
    fireEvent.click(slot.getByRole("checkbox", { name: "Индивидуальные настройки" }));
    fireEvent.click(slot.getByRole("button", { name: "Свернуть карточку: person@example.com" }));
    expect(slot.getByRole("region", { name: "person@example.com" })).toBeTruthy();
    fireEvent.keyDown(slot.getByRole("region", { name: "person@example.com" }), { key: "Escape" });
    expect(slot.getByRole("region", { name: "person@example.com" })).toBeTruthy();
    await waitFor(() => expect(slot.rpcCalls.some(call => call.method === "account.setPolicy")).toBe(true));
    fireEvent.click(slot.getByRole("button", { name: "Свернуть карточку: person@example.com" }));
    expect(slot.getByRole("region", { name: "person@example.com" })).toBeTruthy();
    await act(async () => { response.resolve({ account: selected }); });
    await slot.findByText("Настройки сохранены");
    fireEvent.click(slot.getByRole("button", { name: "Свернуть карточку: person@example.com" }));
    await waitFor(() => expect(slot.queryByRole("region", { name: "person@example.com" })).toBeNull());
  });

  it("toggles one-shot draining in the account card", async () => {
    const selected = account({ drainOnce: false });
    const slot = render([selected], { "account.setDrainOnce": () => {
      selected.drainOnce = !selected.drainOnce;
      return { account: selected };
    } });
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    const checkbox = slot.getByRole("checkbox", { name: "Использовать до исчерпания" });
    fireEvent.click(checkbox);
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({
      method: "account.setDrainOnce", input: { accountId: selected.id, enabled: true },
    }));
    await waitFor(() => expect((checkbox as HTMLInputElement).checked).toBe(true));
    fireEvent.click(checkbox);
    await waitFor(() => expect((checkbox as HTMLInputElement).checked).toBe(false));
  });

  const lendLabel = "Временно пустить во все проекты с высшим приоритетом";
  const scoped = { onlySelected: true, rules: [{ projectId: "project-one", role: "inherit" as const }] };

  it("says that draining keeps the selected-project restriction", async () => {
    const slot = render([account({ drainOnce: true, projects: scoped })]);
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    expect(slot.getByText(/Приоритет внутри разрешённых этому аккаунту проектов/).textContent)
      .toMatch(/Ограничение «Только выбранные проекты» сохраняется/);
    expect(slot.queryByText(/без ограничения по проектам/)).toBeNull();
    expect(slot.queryByText(/расписание и ограничения по проектам/)).toBeNull();
    expect(slot.queryByText(/разрешает использование везде/)).toBeNull();
    expect(slot.getByText("Основной · Только выбранные проекты")).toBeTruthy();
    expect(slot.queryByText("Временно все проекты")).toBeNull();
  });

  it("offers the all-projects switch only under draining and sends it with the drain call", async () => {
    const selected = account({ drainOnce: false, projects: scoped });
    const slot = render([selected], { "account.setDrainOnce": (input: { enabled: boolean; allProjects?: boolean }) => {
      selected.drainOnce = input.enabled;
      // The server sends the second switch only while it is on.
      if (input.enabled && input.allProjects === true) selected.drainAllProjects = true;
      else delete selected.drainAllProjects;
      return { account: selected };
    } });
    const calls = () => slot.rpcCalls.filter(call => call.method === "account.setDrainOnce").map(call => call.input);
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    const drain = () => slot.getByRole("checkbox", { name: "Использовать до исчерпания" }) as HTMLInputElement;
    const lend = () => slot.queryByRole("checkbox", { name: lendLabel }) as HTMLInputElement | null;
    expect(lend()).toBeNull();

    fireEvent.click(drain());
    await waitFor(() => expect(lend()?.disabled).toBe(false));
    expect(lend()!.checked).toBe(false);
    expect(slot.getByText(/Не включайте для клиентских аккаунтов под NDA/).textContent)
      .toMatch(/снимает ограничение «Только выбранные проекты»/);

    fireEvent.click(lend()!);
    await waitFor(() => expect(lend()!.checked).toBe(true));
    await waitFor(() => expect(lend()!.disabled).toBe(false));
    expect(slot.getAllByText("Временно все проекты").length).toBeGreaterThan(0);

    fireEvent.click(lend()!);
    await waitFor(() => expect(lend()!.checked).toBe(false));
    await waitFor(() => expect(lend()!.disabled).toBe(false));
    expect(drain().checked).toBe(true);
    expect(slot.queryByText("Временно все проекты")).toBeNull();

    fireEvent.click(lend()!);
    await waitFor(() => expect(lend()!.checked).toBe(true));
    await waitFor(() => expect(drain().disabled).toBe(false));
    fireEvent.click(drain());
    await waitFor(() => expect(lend()).toBeNull());
    expect(calls()).toEqual([
      { accountId: selected.id, enabled: true },
      { accountId: selected.id, enabled: true, allProjects: true },
      { accountId: selected.id, enabled: true, allProjects: false },
      { accountId: selected.id, enabled: true, allProjects: true },
      { accountId: selected.id, enabled: false },
    ]);
  });

  it("does not load or overwrite a persisted account inventory cache", async () => {
    window.localStorage.setItem(
      LEGACY_STATUS_CACHE_ENTRY,
      JSON.stringify(status([account({ fiveHourUtilization: 0.21 })])),
    );
    const live = deferred<PoolStatus>();
    const slot = render([], { "status.get": () => live.promise });
    expect(slot.queryByText("person@example.com")).toBeNull();
    expect(slot.queryByText("21%")).toBeNull();
    expect(slot.getAllByText("Загрузка…").length).toBeGreaterThan(0);
    expect(slot.queryByText("В пуле нет аккаунтов")).toBeNull();
    live.resolve(status([account({ fiveHourUtilization: 0.6 })]));
    expect(await slot.findByText("60%")).toBeTruthy();
    expect(slot.queryByText("обновляю квоты…")).toBeNull();
    expect(slot.queryByText(/· обновляю…$/)).toBeNull();
    const cached = JSON.parse(
      window.localStorage.getItem(LEGACY_STATUS_CACHE_ENTRY) ?? "null",
    ) as PoolStatus;
    expect(cached.accounts[0]?.fiveHourUtilization).toBe(0.21);
  });

  it("ignores a malformed status cache and shows the loading state", async () => {
    window.localStorage.setItem(LEGACY_STATUS_CACHE_ENTRY, '{"accounts":"nope"}');
    const live = deferred<PoolStatus>();
    const slot = render([], { "status.get": () => live.promise });
    const providerLoaders = slot.getAllByText("Загрузка…").filter(element => !element.closest("details"));
    expect(providerLoaders).toHaveLength(10);
    live.resolve(status());
    expect(await slot.findByText("person@example.com")).toBeTruthy();
  });

  it("marks a row as refreshing while its usage refresh is in flight", async () => {
    const refresh = deferred<{ account: null }>();
    const slot = render([account()], {
      "account.refreshUsage": () => refresh.promise,
    });
    fireEvent.pointerDown(
      await slot.findByRole("button", { name: "Действия: person@example.com" }),
    );
    fireEvent.click(await slot.findByText("Обновить квоты"));
    expect(await slot.findByText("обновляю квоты…")).toBeTruthy();
    refresh.resolve({ account: null });
    await waitFor(() => expect(slot.queryByText("обновляю квоты…")).toBeNull());
  });

  it("shows an unknown shared quota and omits unreported family windows", async () => {
    const slot = render();
    expect(await slot.findByText("person@example.com")).toBeTruthy();
    expect(slot.getByText("5Ч")).toBeTruthy();
    expect(slot.getByText("7Д")).toBeTruthy();
    expect(slot.queryByText("FABLE")).toBeNull();
    expect(slot.getByText("—")).toBeTruthy();
  });

  it("shows Claude family-only quotas in the row and in account details", async () => {
    const resetAt = Date.now() + 3_600_000;
    const family = (utilization: number) => ({
      utilization, resetAt, status:null, observedAt:Date.now(), source:"usage" as const,
    });
    const slot = render([account({
      fiveHourUtilization:null,
      familyWeekly:{fable:null, sonnet:family(.25), opus:family(.5), haiku:family(.75), other:null},
    })], {"projects.list":() => []});
    const button = await slot.findByRole("button", {name:"Открыть person@example.com"});
    const row = within(button);
    expect(row.queryByText("Данные о квотах ещё не получены")).toBeNull();
    expect(row.getByText("Осталось 75%")).toBeTruthy();
    expect(row.getByText("Осталось 50%")).toBeTruthy();
    expect(row.getByText("Осталось 25%")).toBeTruthy();
    fireEvent.click(button);
    const details = within(slot.getByRole("region", {name:"person@example.com"}));
    for (const [label, remaining] of [["Sonnet",75],["Opus",50],["Haiku",25]] as const) {
      const familyRow = details.getByText(`${label}, неделя`).parentElement!;
      expect(within(familyRow).getByText(new RegExp(`осталось ${remaining}%`))).toBeTruthy();
    }
    expect(details.queryByText("Данные о квотах ещё не получены")).toBeNull();
  });

  it("keeps the quota slots visible at mobile widths", async () => {
    const slot = render();
    const group = (await slot.findByText("5Ч")).parentElement?.parentElement;
    expect(group).toBeTruthy();
    expect(group?.className).not.toMatch(/(^|\s)hidden(\s|$)/u);
  });

  it("renders only the windows a Codex account reports and no Fable slot", async () => {
    const blockingResetAt = Date.now() + 6 * 24 * 60 * 60 * 1_000;
    const slot = render([
      account({
        id: "22222222-2222-4222-8222-222222222222",
        provider: "codex",
        label: "pro@example.com",
        email: "pro@example.com",
        codexAccountId: "chatgpt-account",
        status: "exhausted",
        fiveHourUtilization: 0.25,
        fiveHourResetAt: Date.now() + 60 * 60 * 1_000,
        limitWindows: [
          {
            slot: "primary",
            windowMinutes: 10_080,
            utilization: 1,
            resetAt: blockingResetAt,
            status: "rejected",
            observedAt: 1,
            source: "usage",
          },
        ],
      }),
    ]);
    expect(await slot.findByText("pro@example.com")).toBeTruthy();
    expect(slot.getByText("7Д")).toBeTruthy();
    expect(slot.getByText("100%")).toBeTruthy();
    expect(slot.getByText("5Ч")).toBeTruthy();
    expect(slot.queryByText("FABLE")).toBeNull();
    expect(
      slot.getByText(text => text.startsWith(
        `Исчерпан · сброс ${new Intl.DateTimeFormat("ru-RU", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Moscow" }).format(blockingResetAt)} МСК`,
      )),
    ).toBeTruthy();
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Открыть карточку: pro@example.com",
      }),
    );
    expect(await slot.findByText("7 дней")).toBeTruthy();
    expect(slot.getByText("5 часов")).toBeTruthy();
  });

  it.each([
    {
      action: "Выключить",
      method: "account.disable",
      input: { id: account().id },
    },
    {
      action: "Обновить квоты",
      method: "account.refreshUsage",
      input: { accountId: account().id },
    },
  ])(
    "dispatches $action to its RPC contract",
    async ({ action, method, input }) => {
      const slot = render([account()], {
        [method]: () => ({ account: null }),
      });
      fireEvent.pointerDown(
        await slot.findByRole("button", {
          name: "Действия: person@example.com",
        }),
      );
      fireEvent.click(await slot.findByText(action));
      expect(slot.rpcCalls).toContainEqual({ method, input });
    },
  );

  it("confirms Remove before dispatching its RPC contract", async () => {
    const slot = render([account()], {
      "account.remove": () => ({ removed: true }),
    });
    fireEvent.pointerDown(
      await slot.findByRole("button", { name: "Действия: person@example.com" }),
    );
    fireEvent.click(await slot.findByText("Удалить"));
    expect(await slot.findByText("Удалить person@example.com?")).toBeTruthy();
    expect(slot.rpcCalls.some((call) => call.method === "account.remove")).toBe(
      false,
    );
    fireEvent.click(slot.getByRole("button", { name: "Удалить" }));
    expect(slot.rpcCalls).toContainEqual({
      method: "account.remove",
      input: { id: account().id },
    });
  });

  it("says in the window why an account was not removed, and forgets it with the window", async () => {
    const slot = render([account()], { "account.remove": () => { throw Error("Disable the account before removing it"); } });
    const ask = async () => {
      fireEvent.pointerDown(await slot.findByRole("button", { name: "Действия: person@example.com" }));
      fireEvent.click(await slot.findByText("Удалить"));
      return within(await slot.findByRole("dialog"));
    };
    const dialog = await ask();
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.getByText(/^Файл секрета аккаунта будет удалён/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Удалить" }));
    expect((await dialog.findByRole("alert")).textContent).toContain("Disable the account before removing it");
    fireEvent.click(dialog.getByRole("button", { name: "Отмена" }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect((await ask()).queryByRole("alert")).toBeNull();
  });

  it("says in the window why a key was not taken", async () => {
    const slot = render([], { "account.add": () => { throw Error("The key was refused"); } });
    fireEvent.pointerDown((await slot.findAllByRole("button", { name: "Добавить аккаунт" }))[0]!);
    fireEvent.click(await slot.findByText(/API-ключ/));
    const dialog = within(await slot.findByRole("dialog"));
    fireEvent.change(dialog.getByLabelText(/Anthropic/), { target: { value: "synthetic" } });
    fireEvent.click(dialog.getByRole("button", { name: "Добавить ключ" }));
    expect((await dialog.findByRole("alert")).textContent).toContain("The key was refused");
  });

  it("opens the correct provider sign-in flow from each Add account menu", async () => {
    const slot = render([], {
      "login.start": () => ({
        sessionId: "22222222-2222-4222-8222-222222222222",
        authorizeUrl: "https://claude.ai/oauth/authorize",
      }),
      "codexLogin.start": () => ({
        sessionId: "33333333-3333-4333-8333-333333333333",
        verificationUri: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
        expiresAt: Date.now() + 600_000,
        intervalMs: 60_000,
      }),
    });
    const addButtons = await slot.findAllByRole("button", {
      name: "Добавить аккаунт",
    });
    fireEvent.pointerDown(addButtons[0]!);
    fireEvent.click(
      await slot.findByText("Вход в Claude", { selector: "span.block" }),
    );
    expect(await slot.findByLabelText("Код авторизации Claude")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Закрыть" }));
    fireEvent.pointerDown(addButtons[1]!);
    fireEvent.click(
      await slot.findByText("Вход в Codex", { selector: "span.block" }),
    );
    expect(
      (await slot.findByLabelText("Код устройства Codex")).textContent,
    ).toContain("ABCD-1234");
  });

  it("opens the connection of Antigravity at once, with nothing to paste or import",async()=>{
    const slot=render([],{'agyAccounts.status':()=>({machines:[{hostId:'host-one',name:'Laptop',state:'ready',client:'ok'}],exits:[{id:'exit-one',label:'Exit one',free:true,holder:null,hostIds:['host-one']}],accounts:[]})});
    await slot.findByRole('switch',{name:'Направлять треды Antigravity'});
    fireEvent.click(await providerSection('agy').findByRole('button',{name:'Добавить аккаунт'}));
    const dialog=within(await slot.findByRole('dialog',{name:'Новый аккаунт Antigravity'}));
    expect(dialog.getByRole('checkbox',{name:'Laptop'})).toBeTruthy();
    expect(dialog.queryByRole('textbox')).toBeNull();
    fireEvent.click(dialog.getByRole('button',{name:'Отмена'}));
    await waitFor(()=>expect(slot.queryByRole('dialog')).toBeNull());
    expect(slot.rpcCalls.filter(({method})=>method.startsWith('agyAccounts.')).every(({method})=>method==='agyAccounts.status')).toBe(true);
  });

  it("shows Devin daily and weekly usage and remaining percentages on the row and card", async () => {
    const observedAt = Date.now();
    const slot = render([account({
      provider: "devin", kind: "api-key", label: "Devin fixture", email: null,
      observedAt, fiveHourUtilization: null, status: "exhausted", eligible: false,
      weeklySpending: { mode: "pool", ceiling: 0.98, utilization: 1, resetAt: observedAt + 86400000, nextChangeAt: null },
      limitWindows: [
        { slot: "primary", source: "usage", observedAt, status: null, utilization: 0.73, windowMinutes: 1440, resetAt: observedAt + 3600000 },
        { slot: "secondary", source: "usage", observedAt, status: null, utilization: 1, windowMinutes: 10080, resetAt: observedAt + 86400000 },
      ],
    })]);
    const button = await slot.findByRole("button", { name: "Открыть Email не указан" });
    for (const text of ["1Д", "7Д", "73%", "Осталось 27%", "Осталось 0%"])
      expect(within(button).getByText(text)).toBeTruthy();
    expect(button.textContent).not.toContain("5Ч");
    fireEvent.click(button);
    const card = await slot.findByRole("region", { name: "Email не указан" });
    for (const text of ["1 день", "7 дней", "73% · осталось 27%", "100% · осталось 0%"])
      expect(card.textContent).toContain(text);
    expect(card.textContent).not.toContain("5 часов");
  });

  it("adds a Devin PAT from its card without offering Codex login", async () => {
    const slot = render([], { "account.add": () => account({ provider: "devin" }) });
    await slot.findByRole("switch", {name:"Направлять треды Antigravity"});
    const addButtons = await slot.findAllByRole("button", { name: "Добавить аккаунт" });
    fireEvent.pointerDown(addButtons[8]!);
    expect(slot.queryByText("Вход в Codex", { selector: "span.block" })).toBeNull();
    fireEvent.click(await slot.findByText("Добавить PAT…"));
    const dialog = await slot.findByRole("dialog", { name: "Добавить PAT Devin" });
    fireEvent.change(slot.getByLabelText("Devin PAT"), { target: { value: "cog_synthetic" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Добавить ключ" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({
      method: "account.add",
      input: { provider: "devin", source: { kind: "api-key", apiKey: "cog_synthetic" }, label: null, priority: 100 },
    }));
  });

  it("persists provider routing from the section switch", async () => {
    const slot = render([account()], {
      "routing.set": () => ({ provider: "claude", enabled: false }),
    });
    fireEvent.click(
      await slot.findByRole("switch", { name: "Направлять треды Claude" }),
    );
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "routing.set",
        input: { provider: "claude", enabled: false },
      }),
    );
  });

  it("shows shared provider pressure and validates the per-account request limit",async()=>{
    const slot=render([account({inFlight:1,queuedRequests:3})],{"config.set":()=>config({maxConcurrentRequestsPerAccount:1})});
    expect(await slot.findByText(/В работе: 1; в очереди: 3/)).toBeTruthy();
    fireEvent.click(await slot.findByRole("button",{name:"Дополнительно"}));
    const input=await slot.findByLabelText("Одновременных запросов на аккаунт");
    fireEvent.change(input,{target:{value:"0"}});fireEvent.blur(input);
    expect(await slot.findByText("Нужно целое число от 1 до 32.")).toBeTruthy();
    expect(slot.rpcCalls.filter(c=>c.method==="config.set")).toHaveLength(0);
    fireEvent.change(input,{target:{value:"1"}});fireEvent.blur(input);
    await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:"config.set",input:{maxConcurrentRequestsPerAccount:1}}));
  });

  it("edits and removes only the chosen provider rule and detects another panel", async () => {
    let persisted = config();
    const resetAt = Date.now() + 72 * 3600000;
    const slot = render([account({ provider: "codex", weeklySpending: { inherited: true, mode: "scheduled",
      ceiling: .5, utilization: .3, resetAt, nextChangeAt: resetAt - 48 * 3600000 } })], {
      "config.get": () => persisted,
      "models.access": () => ({ providers: [], grants: [], refusals: [], titles: {} }),
      "config.set": ({ weeklyRuleChange }) => persisted = config({ weeklyRules: weeklyRuleChange.rule
        ? { codex: weeklyRuleChange.rule } : {} }),
    });
    expect(await slot.findByText(/Codex · общий потолок на неделю 50% · ближайшая ступень/)).toBeTruthy();
    fireEvent.click(await slot.findByRole("button", { name: "Общие недельные правила" }));
    const panel = within(slot.getByRole("region", { name: "Общее правило Codex" }));
    const edit = async () => fireEvent.click(await panel.findByText("Изменить общее правило"));
    const mode = (value: string) => fireEvent.change(panel.getByLabelText("Режим"), { target: { value } });
    const save = () => fireEvent.click(panel.getByText("Сохранить общее правило"));
    await edit();
    mode("scheduled");
    save();
    const rule = { mode: "scheduled", ceiling: 50, steps: [
      { hoursBeforeReset: 48, ceiling: 80 }, { hoursBeforeReset: 24, ceiling: 95 },
    ] };
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "config.set",
      input: { weeklyRuleChange: { provider: "codex", expected: null, rule } } }));
    await edit();
    const changed = { mode: "fixed" as const, ceiling: 72 };
    persisted = config({ weeklyRules: { codex: changed } });
    await slot.emitRealtime(ACCOUNT_POOL_CONFIG_CHANGED, {});
    expect(await panel.findByRole("alert")).toBeTruthy();
    save();
    expect(slot.rpcCalls.filter(c => c.method === "config.set")).toHaveLength(1);
    fireEvent.click(panel.getByText("Закрыть редактор"));
    await edit();
    mode("pool");
    save();
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "config.set",
      input: { weeklyRuleChange: { provider: "codex", expected: changed, rule: null } } }));
  });

  it("writes independent fixed ceilings and restores both after reopening settings", async () => {
    let persisted = config({ switchThreshold: .85 });
    const rpc = {
      "config.get": () => persisted,
      "models.access": () => ({ providers: [], grants: [], refusals: [], titles: {} }),
      "config.set": (patch: Partial<AccountPoolConfig>) => persisted = { ...persisted, ...patch },
    };
    const slot = render([account()], rpc);
    fireEvent.click(await slot.findByRole("button", { name: "Дополнительно" }));
    const short = slot.getByLabelText("Фиксированный потолок 5 ч, %") as HTMLInputElement;
    const week = slot.getByLabelText("Фиксированный потолок 7 д, %") as HTMLInputElement;
    expect(short.placeholder).toBe("85");
    expect(week.placeholder).toBe("85");
    fireEvent.change(short, { target: { value: "50" } });
    fireEvent.blur(short);
    await waitFor(() => expect(week.disabled).toBe(false));
    fireEvent.change(week, { target: { value: "80" } });
    fireEvent.blur(week);
    await waitFor(() => expect(persisted).toMatchObject({ fiveHourSwitchThreshold: .5, weeklySwitchThreshold: .8 }));
    slot.unmount();
    const reopened = render([account()], rpc);
    fireEvent.click(await reopened.findByRole("button", { name: "Дополнительно" }));
    await waitFor(() => {
      expect((reopened.getByLabelText("Фиксированный потолок 5 ч, %") as HTMLInputElement).value).toBe("50");
      expect((reopened.getByLabelText("Фиксированный потолок 7 д, %") as HTMLInputElement).value).toBe("80");
    });
  });

  it("preserves an unsaved weekly draft when another tab saves the five-hour ceiling", async () => {
    let persisted = config({ weeklySwitchThreshold: .8, fiveHourSwitchThreshold: .6 });
    const slot = render([account()], {
      "config.get": () => persisted,
      "models.access": () => ({ providers: [], grants: [], refusals: [], titles: {} }),
      "config.set": (patch: Partial<AccountPoolConfig>) => persisted = { ...persisted, ...patch },
    });
    fireEvent.click(await slot.findByRole("button", { name: "Дополнительно" }));
    const short = slot.getByLabelText("Фиксированный потолок 5 ч, %") as HTMLInputElement;
    const week = slot.getByLabelText("Фиксированный потолок 7 д, %") as HTMLInputElement;
    await waitFor(() => expect(week.value).toBe("80"));
    fireEvent.change(week, { target: { value: "72" } });
    persisted = { ...persisted, fiveHourSwitchThreshold: .5 };
    await slot.emitRealtime(ACCOUNT_POOL_CONFIG_CHANGED, {});
    await waitFor(() => expect(short.value).toBe("50"));
    expect(week.value).toBe("72");
    expect(slot.rpcCalls.filter(call => call.method === "config.set")).toHaveLength(0);
    fireEvent.blur(week);
    await waitFor(() => expect(persisted).toMatchObject({ fiveHourSwitchThreshold: .5, weeklySwitchThreshold: .72 }));
    await waitFor(() => expect(week.disabled).toBe(false));
    fireEvent.change(week, { target: { value: "71" } });
    fireEvent.keyDown(week, { key: "Escape" });
    expect(week.value).toBe("72");
    fireEvent.blur(week);
    expect(slot.rpcCalls.filter(call => call.method === "config.set")).toHaveLength(1);
  });

  it("labels the Cursor long bucket and its inherited ceiling as a billing cycle", async () => {
    const cursor = account({ provider: "cursor", fiveHourUtilization: null, sevenDayUtilization: .65 });
    const slot = render([cursor], {
      "config.get": () => config({ switchThreshold: .85, fiveHourSwitchThreshold: .5, weeklySwitchThreshold: .6 }),
      "projects.list": () => [],
    });
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    const card = within(slot.getByRole("region", { name: "person@example.com" }));
    expect(card.getByText("Расчётный период")).toBeTruthy();
    expect(card.getByText(/· потолок 85% ·/)).toBeTruthy();
    fireEvent.click(card.getByText(/Доступ и маршрут/, { selector: "summary" }));
    const cycle = card.getByRole("spinbutton", { name: /Фиксированный потолок на расчётный цикл/ });
    expect(cycle.getAttribute("placeholder")).toBe("85");
    expect(within(cycle.closest("label")!).getByText(/Унаследован фиксированный потолок 85%/)).toBeTruthy();
    expect(card.queryByText("Фиксированный потолок 7 д, %")).toBeNull();
  });

  it("edits Advanced config fields and shows URL validation inline", async () => {
    const nextConfig = config({
      anthropicUpstreamBaseUrl: "https://proxy.example.com",
    });
    const slot = render([account()], {
      "config.set": () => nextConfig,
    });
    fireEvent.click(await slot.findByRole("button", { name: "Дополнительно" }));
    const anthropic = await slot.findByLabelText(
      "Базовый URL upstream Anthropic",
    );
    if (!(anthropic instanceof HTMLInputElement)) {
      throw new Error("Expected the Anthropic config field to be an input.");
    }
    await waitFor(() =>
      expect(anthropic.value).toBe("https://api.anthropic.com"),
    );
    expect(slot.getByLabelText("Базовый URL upstream Codex")).toBeTruthy();
    expect(slot.getByLabelText("Порог для остальных окон")).toBeTruthy();

    fireEvent.change(anthropic, { target: { value: "ftp://invalid.example" } });
    fireEvent.blur(anthropic);
    expect(await slot.findByText("Нужен адрес http или https.")).toBeTruthy();
    expect(slot.rpcCalls.some((call) => call.method === "config.set")).toBe(
      false,
    );

    fireEvent.change(anthropic, {
      target: { value: "https://proxy.example.com" },
    });
    fireEvent.blur(anthropic);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { anthropicUpstreamBaseUrl: "https://proxy.example.com" },
      }),
    );
  });

  it("opens the quota card between its row and the next account, and saves a rule", async () => {
    const resetAt = Date.now() + (3 * 24 + 4) * 3_600_000;
    const selected = account({
      sevenDayUtilization: 0.52,
      sevenDayResetAt: resetAt,
      fiveHourUtilization: 1,
      fiveHourResetAt: Date.now() + 3_600_000,
      weeklySpending: { mode: "fixed", ceiling: 0.65, utilization: 0.52, resetAt, nextChangeAt: null },
    });
    const next = account({ id: "22222222-2222-4222-8222-222222222222", email: "next@example.com" });
    const slot = render([selected, next], { "account.setWeeklyBudget": () => ({ account: selected }) });
    const row = await slot.findByRole("button", { name: "Открыть person@example.com" });
    expect(within(row).getByText(/80% от потолка/)).toBeTruthy();
    expect(within(row).getByText(/через 3 д 4 ч/)).toBeTruthy();
    const short = within(row).getByText("5Ч").parentElement!;
    expect(within(short).getByText(/лимит достигнут/)).toBeTruthy();
    fireEvent.click(row);
    const card = slot.getByRole("region", { name: "person@example.com" });
    expect(row.getAttribute("aria-controls")).toBe(card.id);
    expect(card.parentElement?.contains(row)).toBe(true);
    expect(card.compareDocumentPosition(slot.getByRole("button", { name: "Открыть next@example.com" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const rule = within(card).getByRole("region", { name: "Недельное правило" });
    fireEvent.click(within(rule).getByRole("button", { name: "Изменить недельное правило" }));
    fireEvent.change(within(rule).getByRole("combobox", { name: "Режим" }), { target: { value: "scheduled" } });
    fireEvent.click(within(rule).getByRole("button", { name: "Сохранить недельное правило" }));
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "account.setWeeklyBudget", input: {
      accountId: selected.id, expected: null,
      change: { kind: "rule", rule: { mode: "scheduled", ceiling: 50, steps: [
        { hoursBeforeReset: 48, ceiling: 65 }, { hoursBeforeReset: 24, ceiling: 80 },
      ] } },
    } }));
  });

  it("marks the current account, reserve role, and live cap in each row", async () => {
    const work = account({
      id: "22222222-2222-4222-8222-222222222222",
      label: "work@example.com",
      email: "work@example.com",
      role: "reserve",
      capLimit: 0.39,
    });
    const slot = render([account(), work], {
      "status.get": () =>
        status([account(), work], {
          claude: account().id,
          codex: null,
          kimi: null,
          zai: null,
          "opencode-go": null,
    neuraldeep: null, agy: null,
          cursor: null,
          devin: null,
          grok: null,
        }),
    });
    const overviewTrigger = await slot.findByText("Выбранные аккаунты", { selector: "summary" });
    const details = overviewTrigger.closest("details");
    expect(details?.open).toBe(false);
    const advancedTrigger = slot.getByRole("button", { name: "Дополнительно" });
    expect(advancedTrigger.compareDocumentPosition(overviewTrigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(overviewTrigger);
    expect(details?.open).toBe(true);
    expect(within(slot.getByRole("region", { name: "Выбранные аккаунты" })).getAllByText("Не выбран")).toHaveLength(9);
    expect(slot.getAllByText("Текущий")).toHaveLength(1);
    expect(slot.getAllByText("Резерв")).toHaveLength(1);
    expect(slot.getByText("потолок сейчас 39% (15%→98%)")).toBeTruthy();
  });

  it("uses email instead of display names in the overview, rows and account dialog", async () => {
    const named = account({ label: "Synthetic Display Name", email: "identity@example.com" });
    const slot = render([named], {
      "status.get": () => status([named], { claude: named.id, codex: null, kimi: null, zai: null, "opencode-go": null,
    neuraldeep: null, agy: null, cursor: null, devin: null, grok: null }),
    });
    fireEvent.click(await slot.findByText("Выбранные аккаунты", { selector: "summary" }));
    const overview = await slot.findByRole("region", { name: "Выбранные аккаунты" });
    expect(within(overview).getByText("identity@example.com")).toBeTruthy();
    expect(slot.queryByText("Synthetic Display Name")).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Открыть identity@example.com" }));
    expect(await slot.findByRole("region", { name: "identity@example.com" })).toBeTruthy();
    expect(slot.queryByText("Synthetic Display Name")).toBeNull();
  });

  it("shows missing email explicitly instead of a display name", async () => {
    const slot = render([account({ label: "Hidden Name", email: null })]);
    expect(await slot.findByRole("button", { name: "Открыть Email не указан" })).toBeTruthy();
    expect(slot.queryByText("Hidden Name")).toBeNull();
  });

  async function savePrimaryRole(slot: ReturnType<typeof render>) {
    const provider = providerSection("claude");
    fireEvent.click(await provider.findByRole("button", { name: "Открыть person@example.com" }));
    const access = provider.getByText(/Доступ и маршрут/, { selector: "summary" });
    fireEvent.click(access);
    fireEvent.click(within(access.closest("details")!).getByRole("button", { name: "Изменить роль" }));
    const role = within(await slot.findByRole("dialog", { name: "Роль · person@example.com" }));
    fireEvent.click(role.getByRole("button", { name: "Основной" }));
    fireEvent.click(role.getByRole("button", { name: "Сохранить" }));
    return role;
  }

  it("changes a reserve account to primary from inside its detail dialog", async () => {
    const reserved = account({ role: "reserve" });
    const slot = render([reserved], { "account.setRole": () => ({ account: reserved }) });
    await savePrimaryRole(slot);
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "account.setRole", input: { accountId: reserved.id, role: "primary" } }));
  });

  it("names the delete confirmation with the selected email", async () => {
    const slot = render([account({ label: "Shared Display Name", email: "selected@example.com" })]);
    fireEvent.click(await slot.findByRole("button", { name: "Открыть selected@example.com" }));
    fireEvent.click(slot.getByText("Аккаунт и действия", { selector: "summary" }));
    fireEvent.pointerDown(slot.getByRole("button", { name: "Другие действия аккаунта" }), { button: 0, ctrlKey: false });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Удалить" }));
    expect(await slot.findByRole("dialog", { name: "Удалить selected@example.com?" })).toBeTruthy();
    expect(slot.queryByText("Shared Display Name")).toBeNull();
  });

  it("keeps role selection open and reports a rejected save", async () => {
    const slot = render([account({ role: "reserve" })], {
      "account.setRole": () => { throw new Error("Role update failed"); },
    });
    const role = await savePrimaryRole(slot);
    expect(await role.findByRole("alert")).toHaveProperty("textContent", "Role update failed");
    const openRole = within(slot.getByRole("dialog", { name: "Роль · person@example.com" }));
    expect(openRole.getByRole("button", { name: "Основной" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("saves a role and a weekly cap from the row actions", async () => {
    const slot = render([account()], {
      "account.setRole": () => ({ account: null }),
      "account.setCap": () => ({ account: null }),
    });
    fireEvent.pointerDown(
      await slot.findByRole("button", { name: "Действия: person@example.com" }),
    );
    fireEvent.click(await slot.findByText("Задать роль…"));
    fireEvent.click(await slot.findByRole("button", { name: "Резерв" }));
    fireEvent.click(slot.getByRole("button", { name: "Сохранить" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "account.setRole",
        input: { accountId: account().id, role: "reserve" },
      }),
    );
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    fireEvent.pointerDown(
      await slot.findByRole("button", { name: "Действия: person@example.com" }),
    );
    fireEvent.click(await slot.findByText("Задать плавный недельный потолок…"));
    fireEvent.change(await slot.findByLabelText("В начале недели, %"), {
      target: { value: "20" },
    });
    fireEvent.change(slot.getByLabelText("К сбросу, %"), {
      target: { value: "90" },
    });
    fireEvent.click(slot.getByRole("button", { name: "Сохранить" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "account.setCap",
        input: { accountId: account().id, cap: { early: 0.2, late: 0.9 } },
      }),
    );
  });

  it("keeps cross-exit failover off by default and reflects the saved setting", async () => {
    const slot = render([account()], {
      "config.set": (patch: Partial<AccountPoolConfig>) => config(patch),
    });
    const toggle = await slot.findByRole("switch", { name: "Переход между выходами" });
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(slot.rpcCalls).toContainEqual({
      method: "config.set", input: { pinnedFailover: true },
    }));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  it("switches balanced routing and saves drain hours and rest days", async () => {
    const slot = render([account()], {
      "config.set": () => config({ routingStrategy: "balanced" }),
    });
    const balanced = await slot.findByRole("switch", {
      name: "Балансировка",
    });
    await waitFor(() =>
      expect((balanced as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(balanced);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { routingStrategy: "balanced" },
      }),
    );
    const drain = await slot.findByLabelText("Часы расхода резерва");
    await waitFor(() =>
      expect((drain as HTMLInputElement).disabled).toBe(false),
    );
    fireEvent.change(drain, { target: { value: "12" } });
    fireEvent.blur(drain);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { reserveDrainHours: 12 },
      }),
    );
    expect(slot.getByText("вс, сб не идут в счёт до сброса.")).toBeTruthy();
    const friday = slot.getByRole("button", { name: "пт" });
    await waitFor(() =>
      expect((friday as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(friday);
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { restDays: [0, 5, 6] },
      }),
    );
    fireEvent.click(slot.getByRole("button", { name: "вс" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "config.set",
        input: { restDays: [6] },
      }),
    );
  });

  it("lists when each reserve account joins the primary ones", async () => {
    const soon = account({
      id: "22222222-2222-4222-8222-222222222222",
      label: "work-soon@example.com",
      email: "work-soon@example.com",
      role: "reserve",
      capLimit: 0.8,
      drainOpensAt: Date.now() - 60_000,
      sevenDayResetAt: Date.now() + 60 * 60 * 1_000,
    });
    const later = account({
      id: "33333333-3333-4333-8333-333333333333",
      label: "work-later@example.com",
      email: "work-later@example.com",
      role: "reserve",
      capLimit: 0.3,
      drainOpensAt: Date.now() + 2 * 24 * 60 * 60 * 1_000,
      sevenDayResetAt: Date.now() + 3 * 24 * 60 * 60 * 1_000,
    });
    const disabled = account({
      id: "44444444-4444-4444-8444-444444444444",
      label: "disabled-reserve@example.com",
      email: "disabled-reserve@example.com",
      role: "reserve",
      enabled: false,
    });
    const slot = render([account(), later, soon, disabled]);
    expect(await slot.findByText("Окна расхода")).toBeTruthy();
    expect(slot.getByText("уже открыто")).toBeTruthy();
    const table = slot.getByLabelText("Окна расхода Claude");
    expect(slot.queryByLabelText("Окна расхода Codex")).toBeNull();
    const rows = Array.from(table.querySelectorAll("tbody tr")).map(
      (row) => row.textContent ?? "",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("work-soon@example.com");
    expect(rows[1]).toContain("work-later@example.com");
    expect(rows[1]).toContain("30%");
    expect(rows[1]).toMatch(/\d{2}\.\d{2} \d{2}:\d{2} \(/);
  });

  it("separates a capped account from a reserve account on standby", async () => {
    const capped = account({
      role: "reserve",
      cap: { early: 0.15, late: 0.98 },
      capLimit: 0.2,
      capReached: true,
      eligible: false,
      sevenDayUtilization: 0.5,
      sevenDayResetAt: Date.now() + 2 * 24 * 60 * 60 * 1_000,
    });
    const standby = account({
      id: "22222222-2222-4222-8222-222222222222",
      label: "standby@example.com",
      email: "standby@example.com",
      role: "reserve",
      capLimit: 0.6,
      eligible: false,
    });
    const slot = render([capped, standby]);
    expect(
      await slot.findByText((text) => text.startsWith("Потолок · ")),
    ).toBeTruthy();
    expect(slot.getByText("Резерв · в запасе")).toBeTruthy();
    expect(slot.getByText("50%").className).toContain("text-destructive-text");
  });

  it("names a Codex window without a reported length by its slot", async () => {
    const codex = account({
      provider: "codex",
      kind: "oauth",
      label: "codex@example.com",
      email: "codex@example.com",
      subscriptionType: "pro",
      fiveHourUtilization: null,
      limitWindows: [
        {
          slot: "secondary",
          windowMinutes: null,
          utilization: 0.12,
          resetAt: null,
          status: null,
          observedAt: 1,
          source: "header",
        },
      ],
    });
    const slot = render([codex]);
    expect(await slot.findByText("7Д")).toBeTruthy();
    expect(slot.queryByText("ЛИМИТ 2")).toBeNull();
    fireEvent.click(
      await slot.findByRole("button", { name: "Открыть codex@example.com" }),
    );
    expect(await slot.findByText("7 дней")).toBeTruthy();
    expect(slot.queryByText("Второй лимит")).toBeNull();
  });

  it("explains the role, the weekly cap, and the effective skip limit in the detail dialog", async () => {
    const work = account({
      successfulRequests: 12,
      role: "reserve",
      cap: { early: 0.15, late: 0.98 },
      capLimit: 0.45,
      sevenDayUtilization: 0.5,
      sevenDayResetAt: Date.now() + 3 * 24 * 60 * 60 * 1_000,
    });
    const slot = render([work]);
    fireEvent.click(
      await slot.findByRole("button", { name: "Открыть person@example.com" }),
    );
    fireEvent.click(slot.getByText(/Доступ и маршрут/, { selector: "summary" }));
    fireEvent.click(slot.getByText("Диагностика", { selector: "summary" }));
    expect(slot.getByText(/Резерв · приоритет/)).toBeTruthy();
    expect(slot.getByText("Плавный недельный потолок · 15% → 98% · сейчас 45%")).toBeTruthy();
    expect(slot.getByText("Запросы через пул")).toBeTruthy();
    expect(slot.getByText("12 успешных с момента начала учёта")).toBeTruthy();
    expect(slot.getAllByText((text) => text.includes("сброс") && text.includes("МСК"))).toBeTruthy();
    expect(
      slot.getByText(
        "Используется, только когда ни один основной аккаунт не подходит, или за 24 рабочих часов до его недельного сброса.",
      ),
    ).toBeTruthy();
    expect(
      within(slot.getByRole("region", { name: "person@example.com" })).getByText((text) => text.includes("потолок 45%") && text.includes("от потолка")),
    ).toBeTruthy();
  });

  it("shows saved resets on collapsed Claude rows and in the provider header", async () => {
    const now = Date.now();
    const row = (id: string, hours: number, enabled = true) => account({
      id, email: id + "@example.com", enabled,
      resetCredits: { availableCount: 2, observedAt: now,
        credits: [{ title: null, remaining: 2, expiresAt: now + hours * 3_600_000 }] },
    });
    const slot = render([row("early", 4), row("later", 240), row("off", 2, false), row("past", -1)]);
    await slot.findByText("early@example.com");
    const section = providerSection("claude");
    const button = (id: string) => section.getByText(id + "@example.com").closest("button")!;
    expect(section.getByText("🔥 Сброс скоро: 4")).toBeTruthy();
    expect(within(button("early")).getByText("🔥 Сброс сгорит · 4 ч")).toBeTruthy();
    expect(button("early").parentElement?.dataset.resetTone).toBe("urgent");
    expect(within(button("later")).getByText("⏳ Сброс · 10 д")).toBeTruthy();
    expect(button("later").parentElement?.dataset.resetTone).toBe("soon");
    expect(within(button("off")).getByText("↻ Сброс ×2")).toBeTruthy();
    expect(button("off").parentElement?.dataset.resetTone).toBe("neutral");
    expect(button("past").querySelector(".pool-reset-badge")).toBeNull();
    expect(button("past").parentElement?.dataset.resetTone).toBeUndefined();
    const description = button("early").getAttribute("aria-describedby");
    expect(document.getElementById(description!)?.textContent).toBe("🔥 Сброс сгорит · 4 ч");
    expect(section.queryByText(/Сохранённые сбросы/)).toBeNull();
    expect(providerSection("codex").queryByText(/Сброс скоро/)).toBeNull();
  });

  it("shows a neutral provider count when only distant resets are available", async () => {
    const slot = render([account({ resetCredits: { availableCount: 3, observedAt: Date.now(),
      credits: [{ title: null, remaining: 3, expiresAt: null }] } })]);
    expect(await slot.findByText("↻ Сброс ×3")).toBeTruthy();
    expect(providerSection("claude").getByText("↻ Сбросы: 3")).toBeTruthy();
  });

  it("shows saved Codex resets separately from automatic usage windows", async () => {
    const slot = render([account({
      provider: "codex",
      label: "codex@example.com",
      email: "codex@example.com",
      resetCredits: {
        availableCount: 2,
        credits: [
          { title: "Полный сброс", expiresAt: Date.parse("2030-10-05T20:17:35Z") },
          { title: "Полный сброс", expiresAt: Date.parse("2030-10-22T22:12:41Z") },
        ],
        observedAt: Date.now(),
      },
    })]);
    fireEvent.click(await slot.findByRole("button", { name: "Открыть codex@example.com" }));
    fireEvent.click(slot.getByText("Особенности Codex", { selector: "summary" }));
    expect(slot.getByText(/Доступно: 2/)).toBeTruthy();
    expect(slot.getByText(/действует до 5 октября 2030.*23:17:35 МСК/)).toBeTruthy();
    expect(slot.getByText(/действует до 23 октября 2030.*01:12:41 МСК/)).toBeTruthy();
  });

  it("shows Claude saved reset quantity, scope, deadline and usage restriction", async () => {
    const slot = render([account({
      resetCredits: {
        availableCount: 2, observedAt: Date.now(),
        credits: [{ title: "Сброс лимитов Claude", remaining: 2,
          expiresAt: Date.parse("2030-04-22T09:17:35Z"),
          limitTypes: ["five_hour", "seven_day"], usableNow: false, requiresLimit: true }],
      },
    })]);
    fireEvent.click(await slot.findByRole("button", { name: "Открыть person@example.com" }));
    fireEvent.click(slot.getByText("Особенности Claude", { selector: "summary" }));
    expect(slot.getByText(/Доступно: 2/)).toBeTruthy();
    expect(slot.getByText("Сброс лимитов Claude · сбросов: 2")).toBeTruthy();
    expect(slot.getByText(/22 апреля 2030.*12:17:35 МСК/)).toBeTruthy();
    expect(slot.getByText("Обновляет: 5 часов, недельный лимит")).toBeTruthy();
    expect(slot.getByText("Можно использовать при достижении лимита")).toBeTruthy();
  });

  it("shows every observed family bucket in the detail dialog", async () => {
    const fable = {
      utilization: 0.91,
      resetAt: Date.now() + 3_600_000,
      status: null,
      observedAt: 1,
      source: "usage" as const,
    };
    const slot = render([
      account({
        familyWeekly: {
          fable,
          sonnet: null,
          opus: { ...fable, utilization: 0.2 },
          haiku: null,
          other: null,
        },
      }),
    ]);
    fireEvent.click(
      await slot.findByRole("button", {
        name: "Открыть карточку: person@example.com",
      }),
    );
    expect(await slot.findByText("Fable, неделя")).toBeTruthy();
    expect(slot.getByText("Opus, неделя")).toBeTruthy();
  });

  it("shows only email in the row and detail dialog", async () => {
    const slot = render([
      account({ label: "Person Example", email: "person@example.com" }),
      account({
        id: "22222222-2222-4222-8222-222222222222",
        label: "Claude API key",
        email: null,
      }),
    ]);
    expect(await slot.findByRole("button", { name: "Открыть person@example.com" })).toBeTruthy();
    expect(slot.queryByText("Person Example")).toBeNull();
    expect(slot.getAllByText("person@example.com")).toHaveLength(1);
    fireEvent.click(
      slot.getByRole("button", { name: "Открыть карточку: person@example.com" }),
    );
    fireEvent.click(slot.getByText("Диагностика", { selector: "summary" }));
    expect(await slot.findByText("Почта")).toBeTruthy();
    // The row over the card and the line in it. The card does not repeat the name of its row.
    expect(slot.getAllByText("person@example.com")).toHaveLength(2);
  });

  function codexLoginStart() {
    return {
      sessionId: "33333333-3333-4333-8333-333333333333",
      verificationUri: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
      expiresAt: Date.now() + 600_000,
      intervalMs: 60_000,
    };
  }

  function mockCompactViewport(matches: boolean) {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 767px)" && matches,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
  }

  it("names the sign-in dialog once and keeps the step instructions", async () => {
    const slot = render([], { "codexLogin.start": codexLoginStart });
    fireEvent.click(await slot.findByRole("button", { name: "Войти в Codex" }));
    const dialog = await slot.findByRole("dialog", {
      name: "Вход в Codex",
    });
    expect(slot.getAllByRole("heading", { name: "Вход в Codex" })).toHaveLength(
      1,
    );
    expect(dialog.textContent).toContain(
      "Откройте страницу проверки, войдите в ChatGPT и введите этот код.",
    );
    expect(
      (await slot.findByLabelText("Код устройства Codex")).textContent,
    ).toContain("ABCD-1234");
    expect(slot.queryByRole("button", { name: "Отмена" })).toBeNull();
  });

  it.each([false, true])(
    "cancels the pending sign-in from the header close with compact viewport %s",
    async (compact) => {
      mockCompactViewport(compact);
      const slot = render([], {
        "codexLogin.start": codexLoginStart,
        "codexLogin.poll": () => ({ status: "pending" }),
        "codexLogin.cancel": () => ({ cancelled: true }),
      });
      fireEvent.click(
        await slot.findByRole("button", { name: "Войти в Codex" }),
      );
      await slot.findByRole("dialog", { name: "Вход в Codex" });
      fireEvent.click(slot.getByRole("button", { name: "Закрыть" }));
      await waitFor(() =>
        expect(slot.rpcCalls).toContainEqual({
          method: "codexLogin.cancel",
          input: { sessionId: codexLoginStart().sessionId },
        }),
      );
      await waitFor(() =>
        expect(slot.queryByRole("dialog", { name: "Вход в Codex" })).toBe(null),
      );
      const polls = () =>
        slot.rpcCalls.filter((call) => call.method === "codexLogin.poll")
          .length;
      const settled = polls();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(polls()).toBe(settled);
    },
  );

  it("copies the exact device code and distinguishes it from the URL copy", async () => {
    const codeWrite = deferred<void>();
    const writeText = vi.fn().mockImplementationOnce(() => codeWrite.promise).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText },
    });
    const slot = render([], { "codexLogin.start": codexLoginStart });
    const loginButton = await slot.findByRole("button", { name: "Войти в Codex" });
    await act(async () => {
      fireEvent.click(loginButton);
    });
    const codeCopyButton = await slot.findByRole("button", {
      name: "Скопировать код входа Codex",
    });
    // Control only the success indicator. Switching the entire mounted Radix
    // dialog to fake timers can race its existing real timers on busy workers.
    const schedule = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    let expirationTimer: ReturnType<typeof setTimeout> | undefined;
    const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((...[callback, delay, ...args]: Parameters<typeof setTimeout>) => {
      if (delay !== 1500 || typeof callback !== "function") return schedule(callback, delay, ...args);
      expect(expire).toBeUndefined();
      expire = () => callback(...args);
      expirationTimer = schedule(() => {}, 60_000);
      return expirationTimer;
    }) as typeof setTimeout);
    try {
      fireEvent.click(codeCopyButton);
      expect(writeText).toHaveBeenCalledWith("ABCD-1234");
      await act(async () => {
        codeWrite.resolve(undefined);
        await codeWrite.promise;
      });
      expect(await slot.findByText("Код входа скопирован")).toBeTruthy();
      expect(codeCopyButton.querySelector('[data-icon="Check"]')).not.toBeNull();
      expect(expire).toBeTypeOf("function");
      clearTimeout(expirationTimer);
      act(() => expire!());
      expect(slot.queryByText("Код входа скопирован")).toBeNull();
      expect(codeCopyButton.querySelector('[data-icon="Check"]')).toBeNull();
      timerSpy.mockRestore();

      await act(async () => {
        fireEvent.click(slot.getByRole("button", { name: "Скопировать ссылку авторизации Codex" }));
        await writeText.mock.results[1]?.value;
      });
      expect(writeText).toHaveBeenCalledWith("https://auth.openai.com/codex/device");
    } finally {
      clearTimeout(expirationTimer);
      timerSpy.mockRestore();
    }
  });

  it("does not claim success when copying the device code fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText },
    });
    const slot = render([], { "codexLogin.start": codexLoginStart });
    fireEvent.click(await slot.findByRole("button", { name: "Войти в Codex" }));
    const button = await slot.findByRole("button", {
      name: "Скопировать код входа Codex",
    });
    fireEvent.click(button);
    await waitFor(() =>
      expect(window.getSelection()?.toString()).toBe("ABCD-1234"),
    );
    expect(slot.queryByText("Код входа скопирован")).toBeNull();
    expect(button.querySelector('[data-icon="Check"]')).toBeNull();
  });

  it("does not claim success when copying the authorization URL fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText },
    });
    const slot = render([], { "codexLogin.start": codexLoginStart });
    fireEvent.click(await slot.findByRole("button", { name: "Войти в Codex" }));
    const button = await slot.findByRole("button", {
      name: "Скопировать ссылку авторизации Codex",
    });
    fireEvent.click(button);
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(button.textContent).not.toContain("Скопировано");
    expect(slot.queryByText("Ссылка авторизации скопирована")).toBeNull();
  });

  it("keeps polling and the close action working after copying the code", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText },
    });
    const slot = render([], {
      "codexLogin.start": codexLoginStart,
      "codexLogin.poll": () => ({ status: "pending" }),
      "codexLogin.cancel": () => ({ cancelled: true }),
    });
    fireEvent.click(await slot.findByRole("button", { name: "Войти в Codex" }));
    fireEvent.click(
      await slot.findByRole("button", { name: "Скопировать код входа Codex" }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("ABCD-1234"));
    expect(
      (await slot.findByRole("dialog", { name: "Вход в Codex" })).textContent,
    ).toContain("Жду авторизацию");
    fireEvent.click(slot.getByRole("button", { name: "Закрыть" }));
    await waitFor(() =>
      expect(slot.rpcCalls).toContainEqual({
        method: "codexLogin.cancel",
        input: { sessionId: codexLoginStart().sessionId },
      }),
    );
  });

  it("offers a fresh Codex login after device-code polling fails", async () => {
    vi.useFakeTimers();
    try {
      const first = codexLoginStart();
      const second = {
        ...first,
        sessionId: "44444444-4444-4444-8444-444444444444",
        userCode: "EFGH-5678",
      };
      const start = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
      const poll = vi.fn(() => ({ status: "error", message: "Code expired." }));
      let slot!: ReturnType<typeof render>;
      await act(async () => {
        slot = render([], {
          "codexLogin.start": start,
          "codexLogin.poll": poll,
        });
      });

      await act(async () => {
        fireEvent.click(slot.getByRole("button", { name: "Войти в Codex" }));
      });
      const dialog = within(slot.getByRole("dialog", { name: "Вход в Codex" }));
      expect(dialog.getByLabelText("Код устройства Codex").textContent).toContain(first.userCode);
      expect(poll).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(first.intervalMs);
      });
      expect(poll).toHaveBeenCalledTimes(1);
      expect(slot.rpcCalls).toContainEqual({
        method: "codexLogin.poll",
        input: { sessionId: first.sessionId },
      });
      expect(dialog.getByText("Code expired.")).toBeTruthy();

      await act(async () => {
        fireEvent.click(dialog.getByRole("button", { name: "Попробовать снова" }));
      });
      expect(start).toHaveBeenCalledTimes(2);
      expect(dialog.getByLabelText("Код устройства Codex").textContent).toContain(second.userCode);
      expect(dialog.queryByText("Code expired.")).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });
  it.each(["claude", "codex"] as const)(
    "reorders %s accounts with the keyboard and persists the displayed order",
    async (provider) => {
      measureAccountRows();
      const first = account({ label: "First", email: "first@example.com", provider });
      const second = account({
        id: "22222222-2222-4222-8222-222222222222",
        label: "Second",
        email: "second@example.com",
        provider,
      });
      const other = account({
        id: "33333333-3333-4333-8333-333333333333",
        provider: provider === "claude" ? "codex" : "claude",
        label: "Other",
        email: "other@example.com",
      });
      const accounts = [first, second, other];
      let finishSave = () => {};
      const slot = render(accounts, {
        "account.reorder": () =>
          new Promise<null>((resolve) => {
            finishSave = () => {
              accounts.splice(0, 2, second, first);
              resolve(null);
            };
          }),
      });
      const handle = await slot.findByRole("button", {
        name: "Переместить first@example.com",
      });
      await keyboardMove(handle);
      fireEvent.keyDown(document, { code: "Space" });
      await waitFor(() =>
        expect(slot.rpcCalls).toContainEqual({
          method: "account.reorder",
          input: { provider, accountIds: [second.id, first.id] },
        }),
      );
      const providerOrder = () =>
        slot
          .getAllByRole("button", { name: /Переместить (first|second)@example\.com/ })
          .map((button) => button.getAttribute("aria-label"));
      expect(providerOrder()).toEqual([
        "Переместить second@example.com",
        "Переместить first@example.com",
      ]);
      expect(handle.hasAttribute("disabled")).toBe(true);
      finishSave();
      await waitFor(() => expect(handle.hasAttribute("disabled")).toBe(false));
      expect(providerOrder()).toEqual([
        "Переместить second@example.com",
        "Переместить first@example.com",
      ]);
      expect(
        slot
          .getByRole("button", { name: "Переместить other@example.com" })
          .hasAttribute("disabled"),
      ).toBe(true);
    },
  );

  it("restores the displayed order and reports a rejected reorder", async () => {
    measureAccountRows();
    const slot = render(
      [
        account({ label: "First", email: "first@example.com" }),
        account({
          id: "22222222-2222-4222-8222-222222222222",
          label: "Second",
          email: "second@example.com",
        }),
      ],
      {
        "account.reorder": () => {
          throw new Error("Refresh the account list and try again.");
        },
      },
    );
    const handle = await slot.findByRole("button", {
      name: "Переместить first@example.com",
    });
    await keyboardMove(handle);
    fireEvent.keyDown(document, { code: "Space" });
    expect(
      await slot.findByText("Refresh the account list and try again."),
    ).toBeTruthy();
    expect(
      slot
        .getAllByRole("button", { name: /Переместить/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Переместить first@example.com", "Переместить second@example.com"]);
    expect(handle.hasAttribute("disabled")).toBe(false);
  });

  it.each(["cancel", "unchanged"])(
    "does not save a %s drag",
    async (action) => {
      measureAccountRows();
      const slot = render([
        account({ label: "First", email: "first@example.com" }),
        account({
          id: "22222222-2222-4222-8222-222222222222",
          label: "Second",
          email: "second@example.com",
        }),
      ]);
      const handle = await slot.findByRole("button", {
        name: "Переместить first@example.com",
      });
      await keyboardMove(handle, action === "cancel" ? "ArrowDown" : "ArrowUp");
      fireEvent.keyDown(document, {
        code: action === "cancel" ? "Escape" : "Space",
      });
      await waitFor(() =>
        expect(handle.getAttribute("aria-pressed")).toBeNull(),
      );
      expect(
        slot.rpcCalls.filter((call) => call.method === "account.reorder"),
      ).toEqual([]);
      expect(
        slot
          .getAllByRole("button", { name: /Переместить/ })
          .map((button) => button.getAttribute("aria-label")),
      ).toEqual(["Переместить first@example.com", "Переместить second@example.com"]);
    },
  );
});


describe("thread subscription indicator", () => {
  it("hides the federation refusal and stops polling the remote thread", async () => {
    vi.useFakeTimers();
    try {
      const ui = renderSlot(app.threadHeaderActions[0]!, {
        threadId: "thr_remote", projectId: "proj_remote", isCompactViewport: true,
      }, {
        rpc: { "thread.account": async () => {
          throw Object.assign(new Error("Plugin RPC is outside federation scope"), {
            serverCode: "federation_plugin_not_federated", status: 409,
          });
        } },
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(ui.queryByRole("button", { name: /Подписка треда/ })).toBeNull();
      expect(ui.rpcCalls).toEqual([{ method: "thread.account", input: { threadId: "thr_remote" } }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps showing unrelated pool check errors", async () => {
    const ui = renderSlot(app.threadHeaderActions[0]!, {
      threadId: "thr_local", projectId: "proj_local", isCompactViewport: false,
    }, {
      rpc: { "thread.account": () => {
        throw Object.assign(new Error("Pool unavailable"), { status: 409 });
      } },
    });
    expect(await ui.findByRole("button", { name: /Пул: ошибка проверки/ })).toBeTruthy();
  });

  it("shows the confirmed account and availability, with details on click", async () => {
    const ui = renderSlot(app.threadHeaderActions[0]!, { threadId: "thr-test", projectId: "project", isCompactViewport: false }, {
      rpc: { "thread.account": () => ({ state: "observed", account: account({ eligible: false }), lastUsedAt: 1800000000000 }) },
    });
    const button = await ui.findByRole("button", { name: /Подписка треда: person@example.com · сейчас недоступен/ });
    fireEvent.click(button);
    expect(await ui.findByText(/Последний подтверждённый запрос/)).toBeTruthy();
  });
  it("does not claim an account before observing a request", async () => {
    const ui = renderSlot(app.threadHeaderActions[0]!, { threadId: "thr-test", projectId: "project", isCompactViewport: false }, {
      rpc: { "thread.account": () => ({ state: "unobserved", account: null, lastUsedAt: null }) },
    });
    const button = await ui.findByRole("button", { name: "Подписка треда: Пул: ещё нет данных" });
    expect(button.textContent).toBe("Пул: ещё нет данных");
    expect(button.className).toContain("max-w-60");
  });
  it.each([
    ["active", undefined, "готов"], ["queued", "account-capacity", "ждёт места"], ["queued", "guard-unavailable", "ждёт проверки VPN"],
    ["uncertain", undefined, "стоп не подтверждён"], ["ended", undefined, "готов"],
  ] as const)("names the Antigravity account of a thread in phase %s %s", async (phase, waitReason, state) => {
    const observedAt = Date.now();
    const ui = renderSlot(app.threadHeaderActions[0]!, { threadId: "thr-test", projectId: "project", isCompactViewport: false }, {
      rpc: {
        "thread.account": () => ({ state: "unobserved", account: null, lastUsedAt: null, native: { phase, ...(waitReason ? { waitReason } : {}), since: observedAt, account: {
          label: "Example Google", role: "reserve", used: 3, capacity: 8, reservedSlots: 1,
          quotaWindows: { fiveHour: null, weekly: { utilization: 0.6, resetAt: observedAt + 3_600_000, observedAt, stale: false, limit: 0.9 } },
          admission: { state: "open", opensAt: null },
          quotaStatus: { observedAt, stale: false, error: null },
        } } }),
        "thread.accountChoices": () => ({ available: false, currentAccountId: null, mode: "auto", pinned: false, accounts: [] }),
        "config.get": () => config(),
        "models.access": () => ({ providers: [], grants: [], refusals: [], titles: {} }),
      },
    });
    const button = await ui.findByRole("button", { name: `Подписка треда: Example Google · ${state}` });
    expect(button.textContent).toBe(`Example Google · ${state}`);
    fireEvent.click(button);
    expect(await ui.findByText(/^Резерв в этом проекте · Antigravity · квоты обновлены /)).toBeTruthy();
    expect(ui.getByText(/Открытых сеансов аккаунта: 3 из 8\./)).toBeTruthy();
    expect(await ui.findByText("7 дней")).toBeTruthy();
    expect(ui.getByText(/60% · осталось 40% .* потолок 90%/)).toBeTruthy();
    expect(ui.queryByRole("region", { name: "Выбор аккаунта" })).toBeNull();
  });
  it("shows a removed Antigravity account without account details", async () => {
    const ui = renderSlot(app.threadHeaderActions[0]!, { threadId: "thr-test", projectId: "project", isCompactViewport: true }, {
      rpc: { "thread.account": () => ({ state: "unobserved", account: null, lastUsedAt: null, native: { phase: "ended", since: 1800000000000, account: null } }) },
    });
    fireEvent.click(await ui.findByRole("button", { name: "Подписка треда: Удалённый аккаунт · сейчас недоступен" }));
    expect(await ui.findByText(/Последний подтверждённый сеанс: Удалённый аккаунт/)).toBeTruthy();
    expect(ui.queryByText(/Открытых сеансов|в этом проекте/)).toBeNull();
  });
  it("renders a compact icon-only header button on narrow viewports without losing accessible label", async () => {
    const ui = renderSlot(app.threadHeaderActions[0]!, { threadId: "thr-test", projectId: "project", isCompactViewport: true }, {
      rpc: { "thread.account": () => ({ state: "observed", account: account({ eligible: true }), lastUsedAt: 1800000000000 }) },
    });
    const button = await ui.findByRole("button", { name: /Подписка треда: person@example.com · доступен/ });
    expect(button.dataset.compact).toBe("true");
    expect(button.textContent?.trim()).toBe("");
    expect(button.querySelector("svg")).toBeTruthy();
    fireEvent.click(button);
    expect(await ui.findByText(/Последний подтверждённый запрос/)).toBeTruthy();
  });
});
it('does not label an armed draining account as outside its closed schedule',async()=>{
 const slot=render([account({drainOnce:true,policy:{enabled:true,fiveHourKeep:null,weeklyKeep:null,reserveDrainHours:null,schedule:{timeZone:'UTC',intervals:[]}}})]);
 await slot.findByText('person@example.com');
 expect(slot.queryByText('Вне расписания')).toBeNull();
});

it('enables fail-closed VPN Guard linkage through the existing autosave config RPC',async()=>{
  const slot=render([],{'config.set':()=>config({vpnGuardEnabled:true})});
  const checkbox=await slot.findByRole('checkbox',{name:'Подчиняться VPN Guard'});
  expect(slot.queryByText(/Старый \/1/)).toBeNull();
  fireEvent.click(checkbox);
  await waitFor(()=>expect(slot.rpcCalls).toContainEqual(expect.objectContaining({method:'config.set',input:{vpnGuardEnabled:true}})));
  slot.unmount();
});

it.each(['kimi','zai','opencode-go','cursor','devin'] as const)('shows the observed %s email in the thread header',async provider=>{
 const ui=renderSlot(app.threadHeaderActions[0]!,{threadId:'thread-one',projectId:'project',isCompactViewport:false},{rpc:{'thread.account':()=>({state:'observed',account:account({provider,kind:'api-key',email:'other@example.com',label:'Subscription'}),lastUsedAt:1800000000000})}});
 expect(await ui.findByRole('button',{name:/Подписка треда: other@example.com/})).toBeTruthy();
});

it('keeps a saved account awaiting login with a dedicated sign-in action',async()=>{
 const a=account({draft:true,enabled:false,status:'disabled',label:'Prepared subscription'});
 const slot=render([a],{'login.reauthorize':()=>({sessionId:'fixture-session',authorizeUrl:'https://login.example/authorize'})});
 await waitFor(()=>expect(slot.getByText('Ожидает входа')).toBeTruthy());
 fireEvent.click(await slot.findByRole('button',{name:'Открыть карточку: person@example.com'}));
 fireEvent.click(await slot.findByRole('button',{name:'Войти в аккаунт'}));
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'login.reauthorize',input:{accountId:a.id}}));
 expect(slot.rpcCalls.some(c=>c.method==='account.enable')).toBe(false);
});

it('adds a Codex account without signing in from the Codex card',async()=>{
 const created=account({id:'66666666-6666-4666-8666-666666666666',provider:'codex',draft:true,enabled:false,status:'disabled',label:'Prepared Codex',email:'prepared@example.test'});
 const slot=render([],{'account.add':()=>created});
 await slot.findByRole('switch',{name:'Направлять треды Codex'});
 const addButtons=await slot.findAllByRole('button',{name:'Добавить аккаунт'});
 fireEvent.pointerDown(addButtons[1]!);
 fireEvent.click(await slot.findByText('Добавить без входа…'));
 const dialog=await slot.findByRole('dialog',{name:'Новый аккаунт Codex'});
 fireEvent.change(within(dialog).getByLabelText('Почта нового аккаунта'),{target:{value:' prepared@example.test '}});
 fireEvent.change(within(dialog).getByLabelText('Имя нового аккаунта'),{target:{value:'Prepared Codex'}});
 fireEvent.click(within(dialog).getByRole('button',{name:'Создать и настроить'}));
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'account.add',input:{provider:'codex',source:{kind:'draft',email:'prepared@example.test'},label:'Prepared Codex',priority:100}}));
 expect(slot.rpcCalls.some(c=>c.method==='codexLogin.start'||c.method==='login.start'||c.method==='browser.open')).toBe(false);
});

it('keeps the Claude add-without-sign-in dialog on Claude',async()=>{
 const slot=render([],{'account.add':()=>account({draft:true,enabled:false})});
 await slot.findByRole('switch',{name:'Направлять треды Claude'});
 const addButtons=await slot.findAllByRole('button',{name:'Добавить аккаунт'});
 fireEvent.pointerDown(addButtons[0]!);
 fireEvent.click(await slot.findByText('Добавить без входа…'));
 const dialog=await slot.findByRole('dialog',{name:'Новый аккаунт Claude'});
 fireEvent.change(within(dialog).getByLabelText('Почта нового аккаунта'),{target:{value:'person@example.test'}});
 fireEvent.click(within(dialog).getByRole('button',{name:'Создать и настроить'}));
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'account.add',input:{provider:'claude',source:{kind:'draft',email:'person@example.test'},label:'person@example.test',priority:100}}));
});

it('does not offer add-without-sign-in for providers without a draft lifecycle',async()=>{
 const slot=render([]);
 await slot.findByRole('switch',{name:'Направлять треды Antigravity'});
 const addButtons=await slot.findAllByRole('button',{name:'Добавить аккаунт'});
 // Antigravity has its own way without a menu.
 for(const index of [2,8]){
  fireEvent.pointerDown(addButtons[index]!);
  await waitFor(()=>expect(slot.queryAllByRole('menu').length).toBeGreaterThan(0));
  expect(slot.queryByText('Добавить без входа…')).toBeNull();
  fireEvent.keyDown(document.activeElement??document.body,{key:'Escape'});
  await waitFor(()=>expect(slot.queryAllByRole('menu')).toHaveLength(0));
 }
});

it.each([['codex','Codex',true],['codex','Codex',false],['grok','Grok',true],['grok','Grok',false]] as const)('explains the manual enable after a %s sign-in; %s, first sign-in=%s',async(provider,title,first)=>{
 const done=account({id:'66666666-6666-4666-8666-666666666666',provider,enabled:false,status:'disabled',label:`Prepared ${title}`,email:'prepared@example.test'});
 const a=first?{...done,draft:true as const}:done;
 const slot=render([a],{
  [`${provider}Login.start`]:()=>({sessionId:'77777777-7777-4777-8777-777777777777',verificationUri:'https://login.example/device',userCode:'TEST-0000',expiresAt:Date.now()+600000,intervalMs:5}),
  [`${provider}Login.poll`]:()=>({status:'complete',account:done}),
 });
 fireEvent.click(await slot.findByRole('button',{name:'Открыть карточку: prepared@example.test'}));
 const card=within(slot.getByRole('region',{name:/prepared@example.test/}));
 if(!first)fireEvent.click(card.getByText('Аккаунт и действия',{selector:'summary'}));
 fireEvent.pointerDown(card.getByRole('button',{name:'Другие действия аккаунта'}),{button:0,ctrlKey:false});
 fireEvent.click(await slot.findByRole('menuitem',{name:first?'Войти в аккаунт':'Авторизоваться заново'}));
 const dialog=await slot.findByRole('dialog');
 if(first){
  expect(within(dialog).getByRole('heading',{name:`Вход в ${title}`})).toBeTruthy();
  expect(within(dialog).getByText(/Войдите именно в prepared@example.test/)).toBeTruthy();
  expect(await within(dialog).findByText(/Вход выполнен:/)).toBeTruthy();
  expect(within(dialog).getByText(/Аккаунт пока выключен и не получает запросы/)).toBeTruthy();
 }else{
  expect(within(dialog).getByRole('heading',{name:`Повторная авторизация ${title}`})).toBeTruthy();
  expect(await within(dialog).findByText(/Авторизация обновлена:/)).toBeTruthy();
  expect(within(dialog).queryByText(/Вход выполнен:/)).toBeNull();
 }
 expect(slot.rpcCalls).toContainEqual({method:`${provider}Login.start`,input:{accountId:done.id}});
 expect(slot.rpcCalls.some(c=>c.method==='account.enable')).toBe(false);
});

it('opens the Codex draft browser and its own device sign-in without enabling it',async()=>{
 const a=account({id:'66666666-6666-4666-8666-666666666666',provider:'codex',draft:true,enabled:false,status:'disabled',label:'Prepared Codex',email:'prepared@example.test'});
 const slot=render([a],{
  'browser.open':()=>({opened:true}),
  'codexLogin.start':()=>({sessionId:'77777777-7777-4777-8777-777777777777',verificationUri:'https://login.example/codex/device',userCode:'TEST-0000',expiresAt:Date.now()+600000,intervalMs:60000}),
 });
 const provider=providerSection('codex');
 expect(await provider.findByText('Ожидает входа')).toBeTruthy();
 fireEvent.click(provider.getByRole('button',{name:'Открыть карточку: prepared@example.test'}));
 const card=within(provider.getByRole('region',{name:/prepared@example\.test/}));
 const actions=within(card.getByText('Аккаунт и действия',{selector:'summary'}).closest('details')!);
 fireEvent.click(actions.getByRole('button',{name:'Открыть в браузере'}));
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'browser.open',input:{accountId:a.id}}));
 expect(actions.getByRole('button',{name:'Обновить квоты'}).hasAttribute('disabled')).toBe(true);
 fireEvent.click(actions.getByRole('button',{name:'Войти в аккаунт'}));
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'codexLogin.start',input:{accountId:a.id}}));
 const login=within(await slot.findByRole('dialog',{name:'Вход в Codex'}));
 expect((await login.findByLabelText('Код устройства Codex')).textContent).toContain('TEST-0000');
 fireEvent.click(login.getByRole('button',{name:'Открыть в профиле аккаунта'}));
 await waitFor(()=>expect(slot.rpcCalls).toContainEqual({method:'browser.open',input:{accountId:a.id,url:'https://login.example/codex/device'}}));
 expect(slot.rpcCalls.some(c=>c.method==='account.enable'||c.method==='login.reauthorize'||c.method==='account.add')).toBe(false);
});

const unavailable={available:false,currentAccountId:null,mode:'auto',pinned:false,accounts:[]};
const pickerProps={threadId:'thr-test',projectId:'project',isCompactViewport:true};
const emptyStatus={state:'unobserved',account:null,lastUsedAt:null};
it.each(['observed','unobserved'])('hides the unavailable thread picker for %s status',async state=>{
 const read=vi.fn(()=>unavailable);
 const ui=renderSlot(app.threadHeaderActions[0]!,pickerProps,{rpc:{
  'thread.account':()=>state==='observed'?{state,account:account({provider:'grok'}),lastUsedAt:1}:emptyStatus,
  'thread.accountChoices':read,
 }});
 await act(async()=>{fireEvent.click(await ui.findByRole('button',{name:/Подписка треда/}));});
 expect(read).toHaveBeenCalledOnce();
 expect(ui.getByRole('dialog')).toBeTruthy();
 expect(ui.queryByRole('region',{name:'Выбор аккаунта'})).toBeNull();
 expect(ui.queryByRole('alert')).toBeNull();
});

it('reports real thread picker read failures',async()=>{
 const ui=renderSlot(app.threadHeaderActions[0]!,pickerProps,{rpc:{
  'thread.account':()=>emptyStatus,'thread.accountChoices':()=>{throw Error('lookup failed');},
 }});
 fireEvent.click(await ui.findByRole('button',{name:/Подписка треда/}));
 expect(await ui.findByRole('alert')).toHaveProperty('textContent','Не удалось загрузить аккаунты');
});

it('refreshes the thread picker across identical status polls and ignores a late switch',async()=>{
 vi.useFakeTimers();
 try{
  const choices={currentAccountId:null,mode:'auto',pinned:false,accounts:[]};
  const pending=deferred<typeof choices>();
  let enabled=true;
  const ui=renderSlot(app.threadHeaderActions[0]!,pickerProps,{rpc:{
   'thread.account':()=>({...emptyStatus}),'thread.accountChoices':()=>enabled?choices:unavailable,
   'thread.switchAccount':()=>pending.promise,
  }});
  await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
  await act(async()=>{fireEvent.click(ui.getByRole('button',{name:/Подписка треда/}));});
  fireEvent.click(ui.getByRole('button',{name:/Автоматически/}));
  enabled=false;
  await act(async()=>{await vi.advanceTimersByTimeAsync(15000);});
  await act(async()=>{pending.resolve(choices);});
  expect(ui.queryByRole('region',{name:'Выбор аккаунта'})).toBeNull();
  enabled=true;
  await act(async()=>{await vi.advanceTimersByTimeAsync(15000);});
  expect(ui.getByRole('button',{name:/Автоматически/})).toBeTruthy();
 }finally{vi.useRealTimers();}
});

it.each(['success','failure','late read'])('preserves a pending picker switch across a status poll (%s)',async outcome=>{
 vi.useFakeTimers();
 try{
  const id='11111111-1111-4111-8111-111111111111';
  const choices={currentAccountId:null,mode:'auto',pinned:false,accounts:[{id,label:'Other',state:'ready',until:null,selectable:true,assigned:false}]};
  const pending=deferred<void>(), read=deferred<void>();
  let reads=0;
  const ui=renderSlot(app.threadHeaderActions[0]!,pickerProps,{rpc:{
   'thread.account':()=>({...emptyStatus}),
   'thread.accountChoices':async()=>{
    if(++reads===2&&outcome==='late read')await read.promise;
    return choices;
   },
   'thread.switchAccount':async()=>{
    await pending.promise;
    if(outcome==='failure')throw Error('switch failed');
    return {...choices,currentAccountId:id,mode:'manual',pinned:true};
   },
  }});
  await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
  await act(async()=>{fireEvent.click(ui.getByRole('button',{name:/Подписка треда/}));});
  fireEvent.click(ui.getByRole('button',{name:/Other/}));
  await act(async()=>{await vi.advanceTimersByTimeAsync(15000);});
  expect(reads).toBe(2);
  await act(async()=>{pending.resolve();});
  await act(async()=>{read.resolve();});
  if(outcome==='failure')expect(ui.getByRole('alert').textContent).toContain('Не удалось переключить');
  else expect(ui.getByRole('button',{name:/Other/}).getAttribute('aria-pressed')).toBe('true');
 }finally{vi.useRealTimers();}
});

it.each([false,true])('switches subscription inside the existing dialog; RPC error=%s',async fails=>{
 const id='11111111-1111-4111-8111-111111111111';
 const choices={currentAccountId:null,mode:'auto',pinned:false,accounts:[{id,label:'person@example.test',state:'ready',until:null,selectable:true,assigned:true}]};
 const ui=renderSlot(app.threadHeaderActions[0]!,{threadId:'thr-test',projectId:'project',isCompactViewport:true},{
  rpc:{'thread.account':()=>({state:'unobserved',account:null,lastUsedAt:null}),
   'thread.accountChoices':()=>choices,
   'thread.switchAccount':(input:any)=>{if(fails)throw Error('synthetic');return {...choices,currentAccountId:input.accountId,mode:input.accountId?'manual':'auto',pinned:!!input.accountId};}}
 });
 fireEvent.click(await ui.findByRole('button',{name:/Подписка треда/}));
 fireEvent.click(await ui.findByRole('button',{name:/person@example.test/}));
 if(fails){expect(await ui.findByRole('alert')).toBeTruthy();expect(ui.getByRole('button',{name:'Автоматически (по умолчанию)'}).getAttribute('aria-pressed')).toBe('true');}
 else{
  await waitFor(()=>expect(ui.getByRole('button',{name:/person@example.test/}).getAttribute('aria-pressed')).toBe('true'));
  expect(ui.rpcCalls).toContainEqual({method:'thread.switchAccount',input:{threadId:'thr-test',accountId:id}});
  fireEvent.click(ui.getByRole('button',{name:'Автоматически (по умолчанию)'}));
  await waitFor(()=>expect(ui.getByRole('button',{name:'Автоматически (по умолчанию)'}).getAttribute('aria-pressed')).toBe('true'));
 }
});

it.each(['ready','disabled'] as const)('uses thread choice state %s for confirmed reserve account',async state=>{
 const a=account({email:'person@example.test',role:'reserve',eligible:false});
 const choices={currentAccountId:a.id,mode:'auto',pinned:false,accounts:[{id:a.id,label:'person@example.test',state,until:null,selectable:state==='ready',assigned:false}]};
 const ui=renderSlot(app.threadHeaderActions[0]!,{threadId:'thr-test',projectId:'project',isCompactViewport:false},{
  rpc:{'thread.account':()=>({state:'observed',account:a,lastUsedAt:1800000000000}),'thread.accountChoices':()=>choices}
 });
 fireEvent.click(await ui.findByRole('button',{name:/Подписка треда: person@example.test · сейчас недоступен/}));
 const expected=state==='ready'?'готов':'выключен';
 await waitFor(()=>expect(ui.getByRole('button',{name:'Подписка треда: person@example.test · '+expected,hidden:true})).toBeTruthy());
 expect(ui.getByText(/Последний подтверждённый запрос/).textContent).toContain('person@example.test · '+expected);
});

it("opens machine tokens independently and keeps the existing rotation action", async () => {
  const rotate = vi.fn(() => ({ token: "synthetic-unshown-value" }));
  const slot = render(undefined, { "token.rotate": rotate });
  const trigger = await slot.findByRole("button", { name: "Токены машин" });
  const advanced = slot.getByRole("button", { name: "Дополнительно" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByRole("button", { name: "Обновить bee" })).toBeNull();

  fireEvent.click(trigger);
  expect(advanced.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(await slot.findByRole("button", { name: "Обновить bee" }));
  await waitFor(() => expect(rotate).toHaveBeenCalledWith({ machine: "host-one" }));
  expect(slot.queryByText("synthetic-unshown-value")).toBeNull();

  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByRole("button", { name: "Обновить bee" })).toBeNull();
});

it("shows the project of a plugin next to its key", async () => {
  const plugin = (id: string, name: string | null) => ({ hostId: `plugin-${id}`, hostName: null, mintedAt: 1, lastUsedAt: null, project: { id: "project-one", name } });
  const slot = render(undefined, { "status.get": () => ({ ...status(), hosts: [...status().hosts, plugin("bb--harness", "Backend"), plugin("other", null)] }) });
  fireEvent.click(await slot.findByRole("button", { name: "Токены машин" }));
  expect(await slot.findByText("bee, plugin-bb--harness (проект «Backend»), plugin-other (проект удалён)")).toBeTruthy();
  expect(slot.getByRole("button", { name: "Обновить plugin-bb--harness" })).toBeTruthy();
});

it("shows the model rules editor only for providers whose HTTP adapter sees the model", async () => {
  const claude = account({ id: "11111111-1111-4111-8111-111111111111", provider: "claude", label: "Synthetic Claude", email: "claude@example.test" });
  const devin = account({ id: "22222222-2222-4222-8222-222222222222", provider: "devin", label: "Synthetic Devin", email: "devin@example.test" });
  const slot = render([claude, devin]);
  const provider = providerSection(claude.provider);
  fireEvent.click(await provider.findByRole("button", { name: /Открыть карточку: claude@example\.test/ }));
  const card = within(provider.getByRole("region", { name: "claude@example.test" }));
  expect(card.getByRole("region", { name: "Правила моделей" })).toBeTruthy();
  fireEvent.click(provider.getByRole("button", { name: "Свернуть карточку: claude@example.test" }));
  fireEvent.click(await providerSection(devin.provider).findByRole("button", { name: /Открыть карточку: devin@example\.test/ }));
  expect(slot.getByRole("region", { name: "devin@example.test" })).toBeTruthy();
  expect(slot.queryByRole("region", { name: "Правила моделей" })).toBeNull();
});

it("navigates from the pool overview to Antigravity after a native account load failure", async () => {
  const slot = render([account()], {
    "native.accounts": () => Promise.reject(new Error("registry unavailable")),
  });
  const overview = within(await slot.findByRole("region", { name: "Обзор пула" }));
  await overview.findByText("из 1 подключённых");
  const target = document.getElementById("pool-provider-agy")!;
  expect(await within(target).findByRole("alert")).toHaveProperty(
    "textContent", "Не удалось загрузить аккаунты: registry unavailable",
  );
  const scrollIntoView = vi.fn();
  target.scrollIntoView = scrollIntoView;
  fireEvent.click(overview.getByRole("button", { name: /Внимание \(перейти\).*Antigravity/ }));
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
});

it("renders the pool KPI overview strip and focuses the provider that needs attention", async () => {
  const reserveClaude = account({
    eligible: false,
    id: "11111111-1111-4111-8111-111111111111",
    provider: "claude",
    email: "claude@example.test",
    inFlight: 1,
    queuedRequests: 2,
  });
  const erroredCodex = account({
    id: "22222222-2222-4222-8222-222222222222",
    provider: "codex",
    email: "codex@example.test",
    status: "error",
    eligible: false,
    error: "Synthetic token failure",
  });
  const slot = render([reserveClaude, erroredCodex]);
  const overview = await slot.findByRole("region", { name: "Обзор пула" });
  await within(overview).findByText("/ 2 включено");
  expect(overview.textContent).toContain("Готово аккаунтов0");
  expect(overview.textContent).toContain("Провайдеров в работе0");
  expect(within(overview).getByRole("button", { name: /Внимание/ }).textContent).toContain("2Codex, Claude");
  const styles = [...document.querySelectorAll("style")].filter((style) =>
    style.textContent?.includes(".pool-kpi-strip"),
  );
  expect(styles).toHaveLength(1);
  expect(overview.textContent).toContain("из 2 подключённых");
  expect(overview.textContent).toContain("/ 2 в очереди");
  const target = document.getElementById("pool-provider-codex");
  expect(target).not.toBeNull();
  const scrollIntoView = vi.fn();
  target!.scrollIntoView = scrollIntoView;
  fireEvent.click(within(overview).getByRole("button", { name: /Внимание \(перейти\)/ }));
  expect(scrollIntoView).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(target);
  fireEvent.click(within(overview).getByRole("button", { name: "перейти · Claude" }));
  expect(document.activeElement).toBe(document.getElementById("pool-provider-claude"));
});

it("pool overview names a first failure, recovers and does not mind a later one", async () => {
  let failed = true;
  const slot = render([], { "status.get": () => {
    if (failed) throw Error("synthetic outage");
    return { ...status(), inFlight: 17 };
  } });
  const region = await slot.findByRole("region", { name: "Обзор пула" });
  await within(region).findByText("Статус пула недоступен");
  expect(region.textContent).not.toMatch(/загрузка|всё в норме/);
  failed = false;
  await slot.emitRealtime(ACCOUNT_POOL_CONFIG_CHANGED, {});
  await within(region).findByText("всё в норме");
  expect(slot.queryByText("synthetic outage")).toBeNull();
  const before = region.textContent;
  expect(before).toContain("В работе сейчас17");
  failed = true;
  await slot.emitRealtime(ACCOUNT_POOL_CONFIG_CHANGED, {});
  expect(region.textContent).toBe(before);
  expect(slot.queryByText("synthetic outage")).toBeNull();
});

it("pool overview ignores a late status success after a newer error", async () => {
  const first = deferred<PoolStatus>();
  let count = 0;
  const slot = render([], { "status.get": () => {
    if (++count === 1) return first.promise;
    throw Error("synthetic outage");
  } });
  const region = await slot.findByRole("region", { name: "Обзор пула" });
  await slot.emitRealtime(ACCOUNT_POOL_CONFIG_CHANGED, {});
  await within(region).findByText("Статус пула недоступен");
  await act(async () => first.resolve(status()));
  expect(region.textContent).toContain("Статус пула недоступен");
});

it("pool overview says that the Antigravity accounts are not known, with routing off without a capacity alarm", async () => {
  const slot = render([], {
    "status.get": () => ({ ...status(), routing: { ...status().routing, agy: false } }),
    "native.accounts": () => { throw Error("registry unavailable"); },
  });
  const region = await slot.findByRole("region", { name: "Обзор пула" });
  await within(region).findByText("Неполные данные");
  expect(region.textContent).not.toContain("всё в норме");
  expect(within(region).queryByRole("button", { name: /Внимание/ })).toBeNull();
  expect(await providerSection("agy").findByText("Не удалось загрузить аккаунты: registry unavailable")).toBeTruthy();
});

it.each(["offline", "blocked"])("pool overview never claims healthy capacity while %s", async reason => {
  const slot = render([], { "status.get": () => ({ ...status(), accepting: reason !== "offline",
    vpn: { state: "unknown", guardEnabled: true, blockedProviders: reason === "blocked" ? ["claude"] : [] },
  }) });
  const region = await slot.findByRole("region", { name: "Обзор пула" });
  await within(region).findByText("из 1 подключённых");
  expect(region.textContent).toContain("Готово аккаунтов0");
  expect(region.textContent).not.toContain("всё в норме");
});

it("pool overview marks pending native data and stays Russian in an English document", async () => {
  const native = deferred<object>();
  document.documentElement.lang = "en-GB";
  try {
    const slot = render([], {
      "status.get": () => ({ ...status(), inFlight: 7 }),
      "native.accounts": () => native.promise,
    });
    const region = await slot.findByRole("region", { name: "Обзор пула" });
    await within(region).findByText("Неполные данные");
    expect(region.textContent).not.toContain("всё в норме");
    await act(async () => native.resolve({ managed: true, accounts: [{
      accountId: "native", executors: [{ id: "worker", enabled: true, autopilotAllowed: false }],
      projects: { onlySelected: false, rules: [] }, projectsRevision: "one", mixedProjects: false,
      active: 3, queued: 4, uncertain: 0,
    }] }));
    // One number for the pool: seven requests and three sessions.
    expect(region.textContent).toContain("В работе сейчас10/ 4 в очереди");
    expect(region.textContent).not.toContain("Сеансы");
  } finally {
    document.documentElement.removeAttribute("lang");
  }
});
