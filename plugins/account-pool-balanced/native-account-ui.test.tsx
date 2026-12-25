// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { PREVIEW_NOW, fixture, googleAccount, googleQuota, googleSessions, googleStates } from "./preview/fixtures";
import { nativeThreadView } from "./native-account-view";
import type { NativeAccounts, NativeThreadAccount, NativeThreadChoices } from "./src/native-accounts.js";

// The same synthetic replies as the preview, checked against the wire schemas there.
const app = await loadPluginApp(() => import("./app"));
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: PREVIEW_NOW }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

type Google = NativeAccounts["accounts"][number];
const revision = "c".repeat(64);
type Answer = (input: any) => any;
function open(accounts: Google[], extra: Record<string, Answer> = {}) {
  const data = fixture("providers");
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      ...Object.fromEntries(Object.entries(data).map(([method, value]) => [method, () => value])),
      "native.accounts": () => ({ managed: true, selectionRevision: revision, accounts }),
      "native.updateAccount": () => null,
      ...extra,
    },
    openUrl: () => true,
  });
  const section = () => within(document.getElementById("pool-provider-agy")!);
  const saved = () => slot.rpcCalls.filter(call => call.method === "native.updateAccount").map(call => call.input);
  return { slot, section, saved, row: (name = "native") => section().findByRole("button", { name: `Открыть ${name}@example.com` }) };
}
const INTERNAL = /исполнител|аренд|executor|native(?!@)/i;

describe("a Google account in the common list", () => {
  it.each([
    ["open", "В работе"],
    ["reserve-only", "Остаток для приоритетных тредов, обычные с 17:30"],
    ["exhausted", "Исчерпан, новые сеансы с 16:00"],
    ["quota-unknown", "Остаток неизвестен, выбирается последним"],
    ["slots-full", "Все места заняты"],
  ] as const)("says what the server decided: %s", async (state, text) => {
    const { row } = open([googleAccount(googleStates[state])]);
    const found = await row();
    expect(within(found).getByText(text)).toBeTruthy();
    expect(found.textContent).not.toMatch(INTERNAL);
  });

  it("names the day when the time is not today, and no time when the server knows none", async () => {
    const { row } = open([
      googleAccount({ admission: { state: "exhausted", opensAt: PREVIEW_NOW + 48 * 3_600_000 } }),
      googleAccount({ accountId: "b", label: "second@example.com", admission: { state: "reserve-only", opensAt: null } }),
    ]);
    expect(within(await row()).getByText("Исчерпан, новые сеансы с 3 янв., 15:00")).toBeTruthy();
    expect(within(await row("second")).getByText("Только приоритетные треды")).toBeTruthy();
  });

  it("draws the same scales as Claude and Codex, with the limit of each window", async () => {
    const { slot, row } = open([googleAccount({ cap: { early: 0.9, late: 1 }, ...googleQuota(0.21, 0.63, { limits: [0.95, 0.91] }) })]);
    const google = await row();
    for (const name of ["claude", "codex"]) {
      const other = await slot.findByRole("button", { name: `Открыть ${name}@example.com` });
      for (const text of ["5Ч", "7Д", "21%", "63%", "Осталось 79%", "Осталось 37%"]) {
        expect(within(other).getByText(text)).toBeTruthy();
        expect(within(google).getByText(text)).toBeTruthy();
      }
    }
    expect(within(google).getByText("предел сейчас: 5 ч до 95%, 7 д до 91%")).toBeTruthy();
    expect(within(google).getByText("Замер · 14:59")).toBeTruthy();
  });

  it("marks only the window whose reading is old", async () => {
    const account = googleAccount();
    account.quotaWindows!.fiveHour!.stale = true;
    const found = await open([account]).row();
    expect(within(found).getByText("5Ч · устарело")).toBeTruthy();
    expect(within(found).getByText("7Д")).toBeTruthy();
    expect(within(found).getByText("Замер устарел · 14:59")).toBeTruthy();
  });

  it.each([true, false])("reports a failed reading; previous one on the page: %s", async kept => {
    const account = googleAccount({ quotaStatus: { observedAt: null, stale: false, error: "collection-failed" } });
    if (!kept) {
      delete account.quota;
      account.quotaWindows = { fiveHour: null, weekly: null };
    }
    const { row } = open([account]);
    const text = (await row()).textContent;
    expect(text).toContain(kept ? "Замер устарел · 14:59 · машина аккаунта не отдала квоты" : "Замера нет: машина аккаунта не отдала квоты");
    expect(text!.includes("5Ч · устарело")).toBe(kept);
    expect(text!.includes("Ошибка сбора квот")).toBe(!kept);
  });

  it.each([
    ["collection-failed", "машина аккаунта не отдала квоты", /повторит через несколько минут.*машина включена.*«Проверить аккаунт»/],
    ["invalid-report", "машина аккаунта прислала непонятный ответ", /обновите Antigravity на машине/],
    ["storage-unavailable", "Pooler не смог прочитать или сохранить замеры", /место на сервере BB/],
  ] as const)("tells in the card what to do about a failed reading: %s", async (error, reason, advice) => {
    const { row, section } = open([googleAccount({ quotaStatus: { observedAt: PREVIEW_NOW - 60_000, stale: false, error } })]);
    fireEvent.click(await row());
    const text = section().getByRole("region", { name: "native@example.com" }).textContent!;
    expect(text).toContain(`Замер устарел · 14:59 · ${reason}. `);
    expect(text).toMatch(advice);
  });

  it.each([
    ["unsupported-machine", "на машине аккаунта квоты прочитать нельзя", /можно оставить выключенным/],
    ["launcher-outdated", "нужно обновить пускатель на машине аккаунта", /Обновите пускатель/],
    ["profile-missing", "на машине аккаунта нет его профиля", /заново или удалите/],
    ["guard-denied", "VPN Guard не разрешил проверку", /Проверьте VPN/],
  ] as const)("names the known reason of a failed reading: %s", async (reason, text, advice) => {
    const { row, section } = open([googleAccount({ quotaStatus: { observedAt: PREVIEW_NOW - 60_000, stale: false, error: "collection-failed", reason } })]);
    fireEvent.click(await row());
    const card = section().getByRole("region", { name: "native@example.com" }).textContent!;
    expect(card).toContain(`Замер устарел · 14:59 · ${text}. `);
    expect(card).toMatch(advice);
  });

  it("marks the account that got the newest session and says when it began", async () => {
    const { row, slot } = open([
      googleAccount(googleSessions(180)),
      googleAccount({ accountId: "second", label: "second@example.com", ...googleSessions(200, 5) }),
    ]);
    const [first, second] = [await row(), await row("second")];
    expect(within(second).getByText("Текущий")).toBeTruthy();
    expect(within(second).getByText("последний запуск 5 мин назад")).toBeTruthy();
    expect(within(first).queryByText("Текущий")).toBeNull();
    expect(within(first).getByText("последний запуск 3 ч назад")).toBeTruthy();
    expect(slot.getByText(/В работе: 3; в очереди: 0\. Предел на аккаунт: 8\./)).toBeTruthy();
    cleanup();
    const quiet = await open([googleAccount(), googleAccount({ accountId: "second", label: "second@example.com", maxConcurrentSessions: 2 })]).row();
    expect(quiet.textContent).not.toMatch(/Текущий|последний запуск/);
    expect(document.getElementById("pool-provider-agy")!.textContent).toContain("Предел у каждого аккаунта свой.");
  });

  it("shows no accounts, a loading failure and nothing left of a separate section", async () => {
    const none = open([]);
    expect(await none.section().findByText("Аккаунтов пока нет.")).toBeTruthy();
    expect(none.section().getByRole("button", { name: "Добавить аккаунт" })).toBeTruthy();
    cleanup();
    const failed = open([], { "native.accounts": () => { throw Error("registry unavailable"); } });
    expect(await failed.section().findByText("Не удалось загрузить аккаунты: registry unavailable")).toBeTruthy();
    expect(failed.section().queryByText("Аккаунтов пока нет.")).toBeNull();
    expect(failed.section().queryByRole("button", { name: "Добавить аккаунт" })).toBeNull();
  });
});

describe("the card of a Google account", () => {
  const pair = () => [googleAccount(), googleAccount({ accountId: "second", label: "second@example.com", role: "reserve", priority: 1 })];

  it("has the blocks of a Claude card in the same order and keeps the rest folded", async () => {
    const { slot, row, section } = open([googleAccount()]);
    const blocks = (name: string) => {
      const card = slot.getByRole("region", { name });
      return [...card.querySelectorAll(":scope > details > summary")].map(item => item.firstChild!.textContent!.trim());
    };
    fireEvent.click(await slot.findByRole("button", { name: "Открыть claude@example.com" }));
    const claude = blocks("claude@example.com");
    fireEvent.click(await row());
    expect(blocks("native@example.com")).toEqual(claude.map(name => name.startsWith("Сохранённые сбросы") ? "Дополнительно" : name));
    const card = within(section().getByRole("region", { name: "native@example.com" }));
    expect(card.getByText("Дополнительно").closest("details")!.open).toBe(false);
    for (const part of ["Выходной узел", "Одновременные сеансы", "Машины аккаунта", "Проверка доступа"])
      expect(card.getByRole("region", { name: part }).closest("details")!.textContent).toContain("Дополнительно");
    expect(card.getByRole("button", { name: "Приоритетные треды" })).toBeTruthy();
    expect(card.getByRole("button", { name: "Кто может запускать" })).toBeTruthy();
    expect(section().getByRole("region", { name: "native@example.com" }).textContent).not.toMatch(INTERNAL);
  });

  it("names the group of models and the window that hold new sessions back", async () => {
    const { row, section } = open([googleAccount({ ...googleStates["reserve-only"],
      admission: { state: "reserve-only", opensAt: PREVIEW_NOW + 3_600_000, closedBy: { group: "Example", window: "weekly" } } })]);
    fireEvent.click(await row());
    expect(within(section().getByRole("region", { name: "native@example.com" }))
      .getByText("Новые сеансы закрыла группа моделей «Example», окно 7 дней.")).toBeTruthy();
  });

  it("compares each group of models with its own limit", async () => {
    const quota = googleQuota(0.1, 0.7, { limits: [0.8, 0.5] });
    const weekly = quota.quotaWindows.weekly;
    const group = (name: string, utilization: number, limit: number, closed: boolean) => ({ group: name, utilization, resetAt: weekly.resetAt, limit, closed });
    const line = (name: string, used: number) => ({ group: name, window: "weekly" as const, remainingPercent: 100 - used, resetAt: weekly.resetAt });
    const { section, row } = open([googleAccount({ ...quota, quota: { ...quota.quota, rows: [line("First", 70), line("Second", 60)] },
      quotaWindows: { ...quota.quotaWindows, weekly: { ...weekly, group: "Second", groups: [group("First", 0.7, 0.75, false), group("Second", 0.6, 0.5, true)] } } })]);
    fireEvent.click(await row());
    const card = section().getByRole("region", { name: "native@example.com" }).textContent!;
    const [, first, second] = card.split("7 дней · ");
    expect(first).toContain("потолок 75%");
    expect(first).not.toContain("потолок достигнут");
    expect(second).toContain("потолок 50%");
  });

  it.each([
    ["a main account", {}, "Основной", "обычные чаты всех проектов. Автопилот не допущен."],
    ["a reserve with a limit", { role: "reserve", cap: { early: 0.5, late: 0.9 } }, "Резерв",
      "обычные чаты всех проектов, когда основные аккаунты недоступны. После предела только приоритетные треды. Автопилот не допущен."],
    ["a personal reserve", { role: "reserve", cap: { early: 0, late: 0 },
      projects: { onlySelected: true, rules: [{ projectId: "project-one", role: "primary" }] },
      executors: [{ id: "preview", enabled: true, autopilotAllowed: true }] }, "Резерв",
      "только приоритетные треды выбранных проектов (1). Проектов со своей ролью: 1. Автопилот допущен."],
    ["an account that is off", { executors: [{ id: "preview", enabled: false, autopilotAllowed: true }] }, "Основной", "никто, аккаунт выключен."],
  ] as Array<[string, Partial<Google>, string, string]>)("says at once the role and who may use up %s", async (_name, more, role, text) => {
    const { row, section } = open([googleAccount(more)]);
    fireEvent.click(await row());
    const card = section().getByRole("region", { name: "native@example.com" });
    const line = within(card).getByText(`Кто расходует: ${text}`);
    expect(line.closest("details")).toBeNull();
    expect(within(card).getAllByText(role)[0]!.closest("details")).toBeNull();
  });

  it("sets and removes the spending limit through the dialog of the other accounts", async () => {
    const { slot, row, section, saved } = open([googleAccount()]);
    fireEvent.click(await row());
    const block = within(section().getByRole("region", { name: "Предел расхода" }));
    expect(block.getByText("Выключен")).toBeTruthy();
    fireEvent.click(block.getByRole("button", { name: "Изменить предел" }));
    const dialog = within(await slot.findByRole("dialog"));
    expect((dialog.getByRole("button", { name: "Выключить предел" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(dialog.getByLabelText("Предел в начале окна"), { target: { value: "0.8" } });
    fireEvent.click(dialog.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(saved()).toEqual([{ accountId: "example", cap: { early: 0.8, late: 1 }, expectedRevision: revision }]));
    cleanup();

    const limited = open([googleAccount({ role: "reserve", cap: { early: 0.8, late: 1 }, ...googleQuota(0.2, 0.3, { limits: [0.9, 0.85] }) })]);
    fireEvent.click(await limited.row());
    expect(limited.section().getByText("80% → 100% · сейчас 5 ч до 90%, 7 д до 85%")).toBeTruthy();
    fireEvent.click(limited.section().getByRole("button", { name: "Изменить предел" }));
    fireEvent.click(await limited.slot.findByRole("button", { name: "Выключить предел" }));
    await waitFor(() => expect(limited.saved()).toEqual([{ accountId: "example", cap: null, expectedRevision: revision }]));
  });

  it("does not invent a limit for a reserve account", async () => {
    const { row, section } = open([googleAccount({ role: "reserve" })]);
    fireEvent.click(await row());
    expect(within(section().getByRole("region", { name: "Предел расхода" })).getByText("Выключен")).toBeTruthy();
  });

  it("changes the chosen one of two accounts and keeps a reopened card up to date", async () => {
    const accounts = pair();
    const { slot, row, section, saved } = open(accounts, {
      "native.updateAccount": ({ accountId, expectedRevision: _, executor: __, ...patch }) => {
        Object.assign(accounts.find(account => account.accountId === accountId)!, patch);
        return null;
      },
    });
    fireEvent.click(await row("second"));
    expect(section().queryByRole("region", { name: "native@example.com" })).toBeNull();
    fireEvent.click(section().getByRole("button", { name: "Изменить роль" }));
    fireEvent.click(await slot.findByRole("button", { name: "Основной" }));
    fireEvent.click(slot.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(saved()).toEqual([{ accountId: "second", role: "primary", expectedRevision: revision }]);
    fireEvent.click(await row("second"));
    expect(section().queryByRole("region", { name: "second@example.com" })).toBeNull();
    fireEvent.click(await row("second"));
    expect(section().getByText("Основной · приоритет 1")).toBeTruthy();
    const name = section().getByLabelText("Имя аккаунта", { selector: "input" });
    fireEvent.change(name, { target: { value: "renamed@example.com" } });
    fireEvent.click(section().getByRole("button", { name: "Сохранить имя" }));
    await row("renamed");
    expect(saved().at(-1)).toEqual({ accountId: "second", label: "renamed@example.com", expectedRevision: revision });
  });

  it("switches an account on every machine, each time against a fresh version", async () => {
    const executors = ["one", "two"].map(id => ({ id, hostId: id, enabled: true, autopilotAllowed: false }));
    let version = 0;
    const { slot, row, saved } = open([], {
      "native.accounts": () => ({ managed: true, selectionRevision: String(version).repeat(64), accounts: [googleAccount({ executors })] }),
      "native.updateAccount": () => { version++; return null; },
    });
    await row();
    fireEvent.pointerDown(slot.getByRole("button", { name: "Действия: native@example.com" }));
    fireEvent.click(await slot.findByRole("menuitem", { name: "Выключить" }));
    await waitFor(() => expect(saved()).toEqual(executors.map(({ id }, index) =>
      ({ accountId: "example", executor: { id, enabled: false }, expectedRevision: String(index).repeat(64) }))));
    fireEvent.click(await row());
    // Several machines also have their own switches.
    expect((slot.getByLabelText("Включить two") as HTMLInputElement).checked).toBe(true);
  });

  it("shows the saved autopilot permission of an account that is off, so that it can be withdrawn", async () => {
    const { slot, row, saved } = open([googleAccount({ executors: [{ id: "preview", enabled: false, autopilotAllowed: true }] })]);
    fireEvent.click(await row());
    const box = slot.getByRole("checkbox", { name: "Разрешить автопилоту" }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(saved()).toEqual([
      { accountId: "example", executor: { id: "preview", autopilotAllowed: false }, expectedRevision: revision }]));
  });

  it("says why a busy account kept its projects", async () => {
    const { row, section } = open([googleAccount({ active: 1 })], { "native.updateAccount": () => { throw Error("native-executor-busy"); } });
    fireEvent.click(await row());
    fireEvent.change(section().getByLabelText("Где использовать"), { target: { value: "selected" } });
    const card = within(section().getByRole("region", { name: "native@example.com" }));
    expect(await card.findByText("Изменить проекты, машины или снизить предел сеансов можно, когда аккаунт освободится.")).toBeTruthy();
  });
});

describe("a Google account in the thread header", () => {
  const show = (native: Partial<NativeThreadAccount>) => {
    const { quota, quotaStatus, quotaWindows } = googleAccount();
    const data = fixture("providers");
    return renderSlot(app.threadHeaderActions[0]!, { threadId: "thread-one", projectId: "project", isCompactViewport: false }, { rpc: {
      "thread.account": () => ({ state: "unobserved", account: null, lastUsedAt: null, native: { phase: "ended", since: PREVIEW_NOW,
        account: { label: "native@example.com", role: "primary", used: 1, capacity: 8, quota, quotaStatus, quotaWindows, admission: { state: "open", opensAt: null } }, ...native } }),
      "thread.accountChoices": () => ({ available: false, currentAccountId: null, mode: "auto", pinned: false, accounts: [] }),
      "config.get": () => data["config.get"],
    } });
  };
  it.each([
    ["reserve-only", "ждёт остатка", /Последний запуск \(15:00\) не начался: остаток оставлен приоритетным тредам\. Новый сеанс с 17:30\./],
    ["exhausted", "лимит исчерпан", /квота исчерпана\. Новый сеанс с 17:30\./],
    ["account-unavailable", "аккаунт недоступен", /история этого чата на аккаунте, который выключен/],
  ] as const)("explains a refused start: %s", async (reason, state, details) => {
    const ui = show({ refused: { reason, opensAt: PREVIEW_NOW + 2.5 * 3_600_000, at: PREVIEW_NOW } });
    fireEvent.click(await ui.findByRole("button", { name: `Подписка треда: native@example.com · ${state}` }));
    expect(await ui.findByText(details)).toBeTruthy();
    expect(await ui.findByText(/21% · осталось 79%/)).toBeTruthy();
    expect(ui.getByText(/63% · осталось 37%/)).toBeTruthy();
  });
  it("does not call the account removed when a thread never had one", async () => {
    const ui = show({ account: null, refused: { reason: "exhausted", opensAt: null, at: PREVIEW_NOW } });
    expect(await ui.findByRole("button", { name: "Подписка треда: Antigravity · лимит исчерпан" })).toBeTruthy();
  });
  it("says that a started chat stays on its account", async () => {
    const ui = show({ pinned: true });
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    expect(await ui.findByText(/Чат продолжается на этом аккаунте: здесь его история\./)).toBeTruthy();
  });
});

describe("moving a begun chat to another account", () => {
  const open_ = { state: "open", opensAt: null } as const;
  const choices = (currentAccountId: string | null) => ({ currentAccountId, accounts: [
    { accountId: "first", label: "first@example.com", role: "primary" as const, admission: open_ },
    { accountId: "second", label: "second@example.com", role: "reserve" as const, admission: { state: "reserve-only" as const, opensAt: null } },
  ] });
  const show = (current: string | null, move: Answer = () => choices("second"), native: NativeThreadChoices = choices(current), phase: NativeThreadAccount["phase"] = "ended") => renderSlot(app.threadHeaderActions[0]!,
    { threadId: "thread-one", projectId: "project", isCompactViewport: false }, { rpc: {
      "thread.account": () => ({ state: "unobserved", account: null, lastUsedAt: null, native: { phase, since: PREVIEW_NOW, pinned: true,
        account: { label: "first@example.com", role: "primary", used: 0, capacity: 8 } } }),
      "thread.accountChoices": () => ({ available: false, currentAccountId: null, mode: "auto", pinned: false, accounts: [], native }),
      "native.moveThread": move,
      "config.get": () => fixture("providers")["config.get"],
    } });
  const moves = (ui: ReturnType<typeof show>) => ui.rpcCalls.filter(call => call.method === "native.moveThread").map(call => call.input);

  it("moves it only after the owner accepts that the agent forgets the chat", async () => {
    const ui = show("first");
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    const section = within(await ui.findByRole("region", { name: "Перенос чата" }));
    expect(within(section.getByRole("group", { name: "Другие аккаунты" })).getAllByRole("button")).toHaveLength(1);
    const second = section.getByRole("button", { name: "second@example.com · резервный · Только приоритетные треды" });
    fireEvent.click(second);
    expect(section.getByText(/Агент забудет переписку.*Сообщения в BB останутся\./)).toBeTruthy();
    expect(section.getByText(/со следующего сообщения\. До него чат можно вернуть без потерь\./)).toBeTruthy();
    fireEvent.click(section.getByRole("button", { name: "Отмена" }));
    expect(section.queryByRole("group", { name: "Подтверждение переноса" })).toBeNull();
    expect(moves(ui)).toEqual([]);
    fireEvent.click(second);
    fireEvent.click(section.getByRole("button", { name: "Перенести чат" }));
    // The other account is offered now, so the chat can go back.
    expect(await ui.findByRole("button", { name: "first@example.com · основной · В работе" })).toBeTruthy();
    expect(moves(ui)).toEqual([{ threadId: "thread-one", accountId: "second", expectedAccountId: "first", historyLoss: "accepted" }]);
  });

  it.each([
    ["ended", /со следующего сообщения\. До него чат можно вернуть без потерь\./],
    ["active", /Идущий ответ закончится на прежнем аккаунте, затем процесс там остановится\. Сообщение, отправленное раньше этого, ещё получит ответ там\./],
    ["queued", /Сообщение, которое сейчас ждёт места, не запустится: отправьте его ещё раз\./],
  ] as const)("says when the move takes effect: %s", async (phase, text) => {
    const ui = show("first", undefined, undefined, phase);
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    fireEvent.click(await ui.findByRole("button", { name: /^second@example\.com/ }));
    expect(ui.getByText(text)).toBeTruthy();
  });

  it.each([
    ["launcher", /не умеет останавливаться по просьбе Pooler.*Обновите программу запуска Antigravity.*или остановите чат в BB\./],
    ["unconfirmed", /ещё не знает, работает ли прежний процесс чата/],
  ] as const)("is not available and says why: %s", async (blocked, text) => {
    const native = choices("first");
    const ui = show(null, undefined, { ...native, accounts: native.accounts.map(account => account.accountId === "second" ? { ...account, blocked } : account) }, "active");
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    const second = await ui.findByRole("button", { name: /^second@example\.com/ }) as HTMLButtonElement;
    expect(second.disabled).toBe(true);
    fireEvent.click(second);
    expect(ui.queryByRole("group", { name: "Подтверждение переноса" })).toBeNull();
    expect(ui.getByText(text)).toBeTruthy();
    expect(moves(ui)).toEqual([]);
  });

  it("does not warn about a loss on the way back to the account with the history", async () => {
    const native = choices("second");
    const ui = show(null, () => choices("first"), { ...native, accounts: native.accounts.map(account => account.accountId === "first" ? { ...account, keepsHistory: true as const } : account) });
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    fireEvent.click(await ui.findByRole("button", { name: /^first@example\.com/ }));
    expect(ui.getByText("Чат вернётся на аккаунт, где хранится память агента. Ничего не потеряется.")).toBeTruthy();
    expect(ui.queryByText(/Агент забудет/)).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "Перенести чат" }));
    await waitFor(() => expect(moves(ui)).toHaveLength(1));
  });

  it.each([
    ["native-chat-launcher-outdated", /не умеет останавливаться/], ["native-chat-process-unconfirmed", /ещё не знает/],
    ["native-chat-account-changed", /уже сменился/], ["native-executor-denied", /закрыт для проекта/], ["boom", /Повторите попытку/],
  ])("explains a refusal: %s", async (code, text) => {
    const ui = show("first", () => { throw Error(code); });
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    fireEvent.click(await ui.findByRole("button", { name: /^second@example\.com/ }));
    fireEvent.click(ui.getByRole("button", { name: "Перенести чат" }));
    expect((await ui.findByRole("alert")).textContent).toMatch(text);
    expect(ui.getByRole("group", { name: "Подтверждение переноса" })).toBeTruthy();
  });

  it.each([
    ["the chat has not begun", choices(null)],
    ["there is no other account", { ...choices("first"), accounts: choices("first").accounts.slice(0, 1) }],
  ])("offers nothing when %s", async (_name, native) => {
    const ui = show(null, undefined, native);
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    await waitFor(() => expect(ui.rpcCalls.some(call => call.method === "thread.accountChoices")).toBe(true));
    expect(await ui.findByRole("region", { name: "Аккаунт треда" })).toBeTruthy();
    expect(ui.queryByRole("region", { name: "Перенос чата" })).toBeNull();
  });
});

describe("a chat that lost the memory of its agent", () => {
  it.each([
    [{ reason: "moved", at: PREVIEW_NOW, pending: true, to: "second@example.com" }, "Чат переносят на аккаунт «second@example.com»: процесс на прежнем аккаунте остановится после ответа, и дальше агент не будет помнить прежнюю переписку."],
    [{ reason: "moved", at: PREVIEW_NOW, pending: true }, "Чат переносят: следующее сообщение пойдёт на этот аккаунт, и агент не будет помнить прежнюю переписку."],
    [{ reason: "moved", at: PREVIEW_NOW, pending: false }, "Чат перенесён на другой аккаунт: агент не помнит переписку до 15:00."],
    [{ reason: "account-removed", at: PREVIEW_NOW, pending: true }, "Аккаунт чата удалён: следующее сообщение пойдёт на другой аккаунт, и агент не будет помнить прежнюю переписку."],
    [{ reason: "account-removed", at: PREVIEW_NOW, pending: false }, "Прежний аккаунт чата удалён: агент не помнит переписку до 15:00."],
  ] as Array<[NonNullable<NativeThreadAccount["historyLost"]>, string]>)("is told so in the header: %o", (historyLost, text) => {
    const { details } = nativeThreadView({ phase: "active", since: PREVIEW_NOW, pinned: true, historyLost, account: null });
    expect(details).toContain(text);
    expect(details).not.toContain("здесь его история");
  });
});

describe("the page around the accounts", () => {
  const link = { name: "Звезда на GitHub" };

  it("starts with one plain link to the repository, outside cards and dialogs", async () => {
    const { slot, row } = open([googleAccount()]);
    fireEvent.click(await row());
    const [found, ...more] = slot.getAllByRole("link", link) as HTMLAnchorElement[];
    expect(more).toEqual([]);
    expect([found!.href, found!.target, found!.rel, found!.tabIndex]).toEqual(["https://github.com/OXI-717/bb-plugins", "_blank", "noopener noreferrer", 0]);
    expect(found!.closest("details, dialog, [role=dialog], [id^=pool-provider]")).toBeNull();
    const line = document.querySelector(".pool-overview-root")!.firstElementChild!;
    expect([...line.children].map(item => item.textContent)).toEqual([link.name, "Маршрутизация↓"]);
    expect(line.nextElementSibling).toBe(slot.getByRole("region", { name: "Обновление Pooler" }));
    const icons = [...found!.querySelectorAll("[data-icon]")];
    expect(icons.map(icon => [icon.getAttribute("data-icon"), icon.getAttribute("aria-hidden")])).toEqual([["GithubLogo", "true"], ["ArrowUpRight", "true"]]);
    found!.focus();
    expect(document.activeElement).toBe(found);
  });

  it("goes from the first line to the routing settings without changing them", async () => {
    const { slot, row } = open([googleAccount()]);
    await row();
    const routing = slot.getByRole("region", { name: "Маршрутизация" });
    const scroll = vi.fn();
    routing.scrollIntoView = scroll;
    fireEvent.click(slot.getByRole("button", { name: "Маршрутизация" }));
    expect(document.activeElement).toBe(routing);
    expect(scroll).toHaveBeenCalledOnce();
    expect(within(routing).getByRole("switch", { name: "Переход между выходами" })).toBeTruthy();
    expect(slot.rpcCalls.filter(call => call.method === "config.set")).toEqual([]);
  });

  it("shows no such link in an empty pool", async () => {
    const { slot } = open([], { "status.get": () => fixture("empty")["status.get"] });
    expect(await slot.findByText("В пуле нет аккаунтов")).toBeTruthy();
    expect(slot.queryByRole("link", link)).toBeNull();
    expect(slot.getByRole("button", { name: "Маршрутизация" })).toBeTruthy();
  });
});
