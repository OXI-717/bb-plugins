// @vitest-environment jsdom
import { cleanup, configure, fireEvent, waitFor, within } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { PREVIEW_NOW, fixture, googleAccount, googleGroups, googleQuota, googleSessions, googleStates } from "./preview/fixtures";
import { copy } from "./copy";
import { nativeThreadView } from "./native-account-view";
import { providerSchema } from "./src/contracts.js";
import { ACCOUNT_POOL_NATIVE_CHANGED } from "./src/realtime.js";
import type { NativeAccounts, NativeThreadAccount, NativeThreadChoices } from "./src/native-accounts.js";
import type { AgyStatus } from "./src/agy-account-wire.js";
import type { NativeAccountChat } from "./src/native-chats-wire.js";

// The same synthetic replies as the preview, checked against the wire schemas there.
const app = await loadPluginApp(() => import("./app"));
// A whole settings page is drawn for every case; a loaded machine needs more than a second for it.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 30_000 });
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
    ["reserve-only", "Потолок · сброс 1 янв., 17:30 МСК · через 2 ч 30 мин"],
    ["exhausted", "Исчерпан · сброс 1 янв., 16:00 МСК · через 1 ч 0 мин"],
    ["quota-unknown", "В работе"],
    ["schedule", "Вне расписания"],
    // As for Claude: full places mean a queue, not another state.
    ["slots-full", "В работе"],
  ] as const)("says what the server decided in the common words: %s", async (state, text) => {
    const { row } = open([googleAccount(googleStates[state])]);
    const found = await row();
    expect(within(found).getByText(text)).toBeTruthy();
    expect(found.textContent).not.toMatch(INTERNAL);
  });

  it("draws the same row as Claude and Codex, with the ceiling of the account", async () => {
    const { slot, row } = open([googleAccount({ cap: { early: 0.8, late: 0.95 }, ...googleQuota(0.21, 0.63, { limits: [0.92, 0.93] }) })]);
    const google = await row();
    for (const name of ["claude", "codex"]) {
      const other = await slot.findByRole("button", { name: `Открыть ${name}@example.com` });
      for (const text of ["5Ч", "7Д", "21%", "63%", "Осталось 79%", "Осталось 37%", "Правило пула", "В работе"]) {
        expect(within(other).getByText(text)).toBeTruthy();
        expect(within(google).getByText(text)).toBeTruthy();
      }
    }
    expect(google.textContent).toContain("потолок 93%");
    // Words that no other provider has.
    expect(google.textContent).not.toMatch(/Google|Сеансы|Замер|последний запуск|предел/i);
  });

  it("marks only the window whose reading is old", async () => {
    const account = googleAccount();
    account.quotaWindows!.fiveHour!.stale = true;
    const found = await open([account]).row();
    expect(within(found).getByText("5Ч · устарело")).toBeTruthy();
    expect(within(found).getByText("7Д")).toBeTruthy();
  });

  it.each([true, false])("reports a failed reading once; previous one on the page: %s", async kept => {
    const { row, section } = open([googleAccount({ quotaStatus: { observedAt: null, stale: false, error: "collection-failed" },
      ...(kept ? {} : { quota: undefined, quotaWindows: { fiveHour: null, weekly: null } }) })]);
    const text = (await row()).textContent!;
    expect(text.includes("5Ч · устарело")).toBe(kept);
    expect(text.includes("Ошибка сбора квот")).toBe(!kept);
    fireEvent.click(await row());
    const card = within(section().getByRole("region", { name: "native@example.com" }));
    expect(card.getAllByRole("alert").map(alert => alert.textContent)).toEqual([expect.stringMatching(/^Машина аккаунта не отдала квоты\./)]);
  });

  it.each([
    ["collection-failed", /не отдала квоты.*она включена.*«Обновить квоты» в разделе «Аккаунт и действия».*повторит через несколько минут/],
    ["invalid-report", /непонятный ответ о квотах.*Обновите на ней Antigravity.*«Обновить квоты» в разделе «Аккаунт и действия»/],
    ["storage-unavailable", /не смог прочитать или сохранить квоты.*место на сервере BB/],
  ] as const)("tells in the card what to do about a failed reading: %s", async (error, advice) => {
    const { row, section } = open([googleAccount({ quotaStatus: { observedAt: PREVIEW_NOW - 60_000, stale: false, error } })]);
    fireEvent.click(await row());
    expect(section().getByRole("alert").textContent).toMatch(advice);
  });

  it.each([
    [undefined, null],
    [{ open: 3, lasting: 0 }, "Ещё открыто чатов: 3. Остановятся после ответа."],
    [{ open: 1, lasting: 0 }, "Ещё открыто чатов: 1. Остановится после ответа."],
    [{ open: 3, lasting: 1 }, "Ещё открыто чатов: 3, из них 1 сам не остановится, закройте его вручную."],
    [{ open: 2, lasting: 2 }, "Ещё открыто чатов: 2, сами не остановятся, закройте их вручную."],
  ])("tells about the chats left on an account that is switched off: %o", async (closedChats, text) => {
    const account = googleAccount({ executors: [{ id: "preview", hostId: "host_example1", enabled: false, autopilotAllowed: false }] });
    if (closedChats) Object.assign(account.summary!, { closedChats });
    const { row, section } = open([account]);
    fireEvent.click(await row());
    const card = within(section().getByRole("region", { name: "native@example.com" }));
    expect(card.queryByText(/^Ещё открыто чатов/)?.textContent ?? null).toBe(text);
  });

  it.each([
    ["unsupported-machine", /^На машине аккаунта квоты прочитать нельзя\. .*можно оставить выключенным/],
    ["launcher-outdated", /^Пускатель Antigravity на машине аккаунта устарел.*Обновите его/],
    ["profile-missing", /^На машине аккаунта нет его профиля\. .*заново или удалите/],
    ["guard-denied", /^VPN Guard не разрешил проверку\. Проверьте VPN/],
  ] as const)("names the known reason of a failed reading once: %s", async (reason, text) => {
    const { row, section } = open([googleAccount({ quotaStatus: { observedAt: PREVIEW_NOW - 60_000, stale: false, error: "collection-failed", reason } })]);
    fireEvent.click(await row());
    expect(section().getAllByRole("alert").map(alert => alert.textContent)).toEqual([expect.stringMatching(text)]);
  });

  it("marks the account that got the newest session and says when it was used", async () => {
    const { row, slot } = open([
      googleAccount(googleSessions(180)),
      googleAccount({ accountId: "second", label: "second@example.com", ...googleSessions(200, 5) }),
    ]);
    const [first, second] = [await row(), await row("second")];
    expect(within(second).getByText("Текущий")).toBeTruthy();
    expect(within(second).getByText("использован 5 мин назад")).toBeTruthy();
    expect(within(first).queryByText("Текущий")).toBeNull();
    expect(within(first).getByText("использован 3 ч назад")).toBeTruthy();
    expect(slot.getByText(/Треды Antigravity на всех машинах идут через эти аккаунты\. В работе: 3; в очереди: 0\. Предел на аккаунт: 8\./)).toBeTruthy();
    cleanup();
    const quiet = await open([googleAccount(), googleAccount({ accountId: "second", label: "second@example.com", maxConcurrentSessions: 2 })]).row();
    expect(quiet.textContent).not.toMatch(/Текущий|использован/);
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
    // The overview names the provider among the others that need attention.
    expect(failed.slot.getByRole("button", { name: /Внимание.*Antigravity/ })).toBeTruthy();
  });

  it("counts its sessions as the work of the pool", async () => {
    const { row, slot } = open([googleAccount({ ...googleSessions(5, 6), queued: 1 })]);
    await row();
    expect(slot.getByRole("region", { name: "Обзор пула" }).textContent).toMatch(/В работе сейчас2\/ 1 в очереди/);
    expect(slot.queryByText(/Сеансы Antigravity/)).toBeNull();
  });
});

describe("one card for every provider", () => {
  /** What a card of a provider may lack or have besides the card of Claude, and why.
   * Any other difference in blocks, fields or menu items fails here. */
  const DIFFERENCES: Record<string, { lacks: string[]; has: string[] }> = {
    codex: { lacks: [], has: [] },
    // The pool does not see the model of a Google session. The address is not known from the sign-in.
    agy: { lacks: ["Правила моделей"], has: ["Email аккаунта"] },
    // One billing period instead of a week; a key instead of a sign-in.
    cursor: { lacks: ["Правила моделей", "HTTP/HTTPS-прокси аккаунта", "Недельное правило", "Фиксированный потолок 7 д, %", "Авторизоваться заново"],
      has: ["Правило расхода на цикл", "Фиксированный потолок на расчётный цикл, %", "Email аккаунта"] },
    // A key instead of a sign-in; the pool gives it no exit of its own.
    devin: { lacks: ["Правила моделей", "HTTP/HTTPS-прокси аккаунта", "Авторизоваться заново"], has: ["Email аккаунта"] },
  };
  const own = (element: Element) => [...element.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent!.trim()).join(" ").trim();
  /** The block with the things of one provider: it is compared by its place, not by its contents. */
  const isSpecific = (text: string) => text.startsWith("Особенности ");
  function read(card: Element) {
    const common = [...card.querySelectorAll(":scope > details")].filter(block => !isSpecific(own(block.querySelector("summary")!)));
    return {
      blocks: [...card.querySelectorAll(":scope > details > summary")].map(item => own(item).replace(/^Особенности .*/, "Особенности")),
      rule: own(card.querySelector(":scope > section .pool-settings-heading")!),
      fields: common.flatMap(block => [...block.querySelectorAll("summary, h3, h4, label, label > span:first-child, .pool-settings-field > span:first-child, dt, button")].map(own))
        .filter((text, index, all) => text && all.indexOf(text) === index && !["Скрыть", "×"].includes(text)),
    };
  }
  async function cards() {
    const { slot } = open([googleAccount()]);
    const found: Record<string, ReturnType<typeof read> & { row: string[]; more: string[] }> = {};
    for (const [id, name] of [["claude", "claude"], ["codex", "codex"], ["agy", "native"], ["cursor", "cursor"], ["devin", "devin"]]) {
      const section = within(document.getElementById(`pool-provider-${id}`)!);
      const items = async (trigger: HTMLElement) => {
        fireEvent.pointerDown(trigger);
        const texts = (await slot.findAllByRole("menuitem")).map(item => item.textContent!.trim());
        fireEvent.keyDown(slot.getByRole("menu"), { key: "Escape" });
        await waitFor(() => expect(slot.queryByRole("menu")).toBeNull());
        return texts;
      };
      const row = await items(await section.findByRole("button", { name: `Действия: ${name}@example.com` }));
      fireEvent.click(await section.findByRole("button", { name: `Открыть ${name}@example.com` }));
      const card = section.getByRole("region", { name: `${name}@example.com` });
      // The exits come with a request of their own.
      await within(card).findByText("Выходной профиль");
      found[id!] = { ...read(card), row, more: await items(within(card).getByRole("button", { name: "Другие действия аккаунта" })) };
    }
    return found;
  }

  it("has the same blocks, fields and menus in the same order", async () => {
    const { claude, ...others } = await cards();
    expect(claude!.blocks).toEqual(["Доступ и маршрут", "Аккаунт и действия", "Особенности", "Диагностика"]);
    expect(claude!.fields).toEqual(expect.arrayContaining(["Выходной профиль", "HTTP/HTTPS-прокси аккаунта", "Одновременная работа", "Правила моделей", "Проекты",
      "Индивидуальные настройки", "Личное расписание", "Использовать до исчерпания", "Обновить квоты", "Квоты обновлены"]));
    for (const [id, card] of Object.entries(others)) {
      const { lacks, has } = DIFFERENCES[id]!;
      const same = (texts: string[]) => texts.filter(text => !lacks.includes(text) && !has.includes(text));
      const words = (text: string) => id === "cursor" ? text.replace("Правило расхода на цикл", "Недельное правило") : text;
      expect(card.blocks, id).toEqual(id === "cursor" || id === "devin" ? claude!.blocks.filter(block => block !== "Особенности") : claude!.blocks);
      expect(words(card.rule), id).toBe(claude!.rule);
      // Model rules have fields of their own inside.
      const rules = ["Модель", "Режим", "Добавить правило"];
      const base = same(claude!.fields).filter(text => !lacks.includes("Правила моделей") || !rules.includes(text)).filter(text => !lacks.includes("HTTP/HTTPS-прокси аккаунта") || text !== "Сохранить прокси");
      const email = ["Сохранить email", "Сбросить"], known = has.includes("Email аккаунта") ? email : [];
      expect(same(card.fields).filter(text => !known.includes(text) && text !== "ID аккаунта"), id).toEqual(base.filter(text => text !== "ID аккаунта"));
      expect(card.row, id).toEqual(claude!.row);
      expect(card.more, id).toEqual(same(claude!.more));
    }
  });

  it("keeps everything that only Google accounts have in one folded block", async () => {
    const { row, section } = open([googleAccount({ reservedSlots: 2 })]);
    fireEvent.click(await row());
    const card = section().getByRole("region", { name: "native@example.com" });
    const block = within(card).getByText("Особенности Antigravity").closest("details")!;
    expect(block.open).toBe(false);
    const titles = ["Приоритетные треды", "Кто может запускать", "Машина входа", "Проверка доступа", "Имя аккаунта"];
    expect([...block.querySelectorAll("h3")].map(title => title.textContent)).toEqual(titles);
    for (const title of titles) expect(within(card).getAllByText(title).every(found => block.contains(found)), title).toBe(true);
    expect(within(block).getByText("Держим свободными: 2 из 8")).toBeTruthy();
    expect(within(card).queryByText("Дополнительно")).toBeNull();
    expect(card.textContent).not.toMatch(INTERNAL);
  });

  it("opens the block of the provider only when a place is stuck, and says so as an error of an account without another one", async () => {
    const lease = { leaseId: "11111111-1111-4111-8111-111111111111", executorId: "preview", accountId: "example", hostId: "host_example1", kind: "task", ageMs: 60_000 };
    const { row, section } = open([googleAccount({ uncertain: 1, maxConcurrentSessions: 1 })], {
      "status.get": () => ({ ...fixture("providers")["status.get"], uncertainNativeLeases: [lease] }),
    });
    expect(within(await row()).getByText("Ошибка")).toBeTruthy();
    fireEvent.click(await row());
    const card = within(section().getByRole("region", { name: "native@example.com" }));
    expect(card.getByRole("alert").textContent).toContain("занято мест: 1. Проверьте их в блоке «Особенности Antigravity»");
    const block = card.getByText("Особенности Antigravity").closest("details")!;
    expect(block.open).toBe(true);
    expect(block.querySelector("h3")!.textContent).toBe("Зависшие места");
    expect(within(block).getByRole("button", { name: "Проверить процесс и освободить" })).toBeTruthy();
    // It is told once: not above the list as well.
    expect(section().getAllByRole("region", { name: "Зависшие места" })).toHaveLength(1);
  });

  it("keeps an account with a free place at work, and names the machine that holds the others", async () => {
    const lease = (digit: string, executorId = "preview", ageMs = 60_000) => ({ leaseId: `${digit.repeat(8)}-1111-4111-8111-111111111111`, executorId, kind: "task", ageMs });
    const status = fixture("providers")["status.get"];
    const account = (uncertain: number, maxConcurrentSessions: number) => googleAccount({ uncertain, maxConcurrentSessions,
      executors: [{ id: "preview", hostId: "host-laptop", enabled: true, autopilotAllowed: false }, { id: "second", hostId: "host-server", enabled: true, autopilotAllowed: false }] });
    const answers = { "status.get": () => ({ ...status, hosts: [{ hostId: "host-laptop", hostName: "laptop", mintedAt: 1, lastUsedAt: null }],
      uncertainNativeLeases: [lease("1"), lease("2", "preview", 6 * 3_600_000), lease("3", "second", 3 * 86_400_000)] }) };
    const { row, section } = open([account(3, 8)], answers);
    expect(within(await row()).queryByText("Ошибка")).toBeNull();
    fireEvent.click(await row());
    const places = within(section().getByRole("region", { name: "native@example.com" })).getByRole("region", { name: "Зависшие места" });
    expect(within(places).getByText("Машина laptop, занято мест: 2")).toBeTruthy();
    expect(within(places).getByText("Машина host-server, занято мест: 1")).toBeTruthy();
    for (const place of ["preview · задача · 1 мин", "preview · задача · 6 ч", "second · задача · 3 дн."]) expect(within(places).getByText(place)).toBeTruthy();
    expect(within(places).getAllByRole("button", { name: "Проверить процесс и освободить" })).toHaveLength(3);
    cleanup();
    expect(within(await open([account(3, 3)], answers).row()).getByText("Ошибка")).toBeTruthy();
    cleanup();
    // The server knows of a hold that free places do not show, such as an unfinished unlock.
    expect(within(await open([{ ...account(3, 8), heldByStop: true }], answers).row()).getByText("Ошибка")).toBeTruthy();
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
    const [, first, second] = card.split(/· 7\sдней/);
    expect(first).toContain("потолок 75%");
    expect(second).toContain("потолок 50%");
  });

  it("shows a spent group next to one that nobody has used", async () => {
    const { section, row } = open([googleAccount(googleGroups(googleQuota(1, 0.63), null, "exhausted"))]);
    const closed = await row();
    expect(closed.textContent).toMatch(/В работе, кроме Gemini · сброс/);
    expect(closed.textContent!.match(/(Gemini|Claude и GPT) · \d/g)).toEqual(["Gemini · 5", "Gemini · 7", "Claude и GPT · 5", "Claude и GPT · 7"]);
    expect(closed.textContent!.match(/окно не начато/g)).toHaveLength(2);
    fireEvent.click(closed);
    const card = section().getByRole("region", { name: "native@example.com" });
    expect(card.textContent).toMatch(/Claude и GPT · 5.часов0% · осталось 100% · окно не начато/);
    // The time of the reset is in the row; one line of a phone has no place for both.
    expect(within(card).getByText("В работе, кроме Gemini")).toBeTruthy();
  });
});

describe("a check of the quota, the same for every provider", () => {
  const ids = providerSchema.options;
  /** One account of every provider. The Google one comes from the native registry. */
  const pool = (accounts: Google[], extra: Record<string, Answer>) => {
    const base = fixture("providers")["status.get"], [claude] = base.accounts;
    return open(accounts, { "status.get": () => ({ ...base, accounts: ids.filter(id => id !== "agy").map((provider, index) => ({ ...claude!, provider,
      id: `00000000-0000-4000-8000-00000000010${index}`, email: `${provider}@example.com`, label: `${provider}@example.com`,
      kind: ["claude", "codex", "grok"].includes(provider) ? "oauth" : "api-key" })) }), ...extra });
  };
  const place = async (id: string) => {
    const section = within(document.getElementById(`pool-provider-${id}`)!), name = `${id === "agy" ? "native" : id}@example.com`;
    fireEvent.click(await section.findByRole("button", { name: `Открыть ${name}` }));
    const card = section.getByRole("region", { name });
    const block = within(card).getByText("Аккаунт и действия", { selector: "summary" }).closest("details")!;
    return { section, name, card: within(card), block, buttons: () => [...block.querySelectorAll("button")].slice(0, 2).map(button => button.textContent!.trim()) };
  };

  it("stands first beside «Ещё» in the card and in the menu of the row", async () => {
    const { slot } = pool([googleAccount()], {});
    await slot.findByRole("button", { name: "Открыть claude@example.com" });
    for (const id of ids) {
      const { section, name, buttons } = await place(id);
      expect(buttons(), id).toEqual(["Обновить квоты", "Ещё"]);
      fireEvent.pointerDown(section.getByRole("button", { name: `Действия: ${name}` }));
      expect((await slot.findAllByRole("menuitem")).filter(item => item.textContent!.trim() === "Обновить квоты"), id).toHaveLength(1);
      fireEvent.keyDown(slot.getByRole("menu"), { key: "Escape" });
      await waitFor(() => expect(slot.queryByRole("menu")).toBeNull());
    }
  });

  it("shows that it waits, then the new numbers", async () => {
    const accounts = [googleAccount()];
    let answer = () => {};
    const { slot } = pool(accounts, { "account.refreshUsage": () => new Promise<object>(resolve => { answer = () => resolve({ account: null }); }) });
    await slot.findByRole("button", { name: "Открыть claude@example.com" });
    const { card, buttons, block } = await place("agy");
    fireEvent.click(card.getByRole("button", { name: "Обновить квоты" }));
    const busy = await card.findByRole("button", { name: "Обновляю квоты…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    expect(buttons()).toEqual(["Обновляю квоты…", "Ещё"]);
    accounts[0] = googleAccount(googleQuota(0.3, 0.7, { observedAt: PREVIEW_NOW }));
    answer();
    expect((await within(block).findByRole("status")).textContent).toBe("Квоты обновлены.");
    expect(card.getByText(/70% · осталось 30%/)).toBeTruthy();
  });

  it("says why there are no new numbers: the machine of a Google account, the refusal of any other provider", async () => {
    const accounts = [googleAccount()];
    const { slot } = pool(accounts, { "account.refreshUsage": ({ accountId }) => {
      if (accountId !== "example") throw Error("Провайдер отказал (HTTP 403).");
      accounts[0] = googleAccount({ quotaStatus: { observedAt: PREVIEW_NOW - 60_000, stale: false, error: "collection-failed" } });
      return { account: null };
    } });
    await slot.findByRole("button", { name: "Открыть claude@example.com" });
    for (const [id, reason] of [["agy", /^Новые квоты не получены\. Машина аккаунта не отдала квоты\. .*нажмите «Обновить квоты» в разделе «Аккаунт и действия»/],
      ["devin", /^Новые квоты не получены\. Провайдер отказал \(HTTP 403\)\.$/], ["codex", /^Новые квоты не получены\. Провайдер отказал/]] as const) {
      const { card, block } = await place(id);
      fireEvent.click(card.getByRole("button", { name: "Обновить квоты" }));
      expect((await within(block).findByRole("status")).textContent, id).toMatch(reason);
    }
  });

  it("gives the reason that the server names, not the technical text of the error", async () => {
    let failed = false;
    const base = fixture("providers")["status.get"], devin = { ...base.accounts[0]!, provider: "devin" as const, kind: "api-key" as const, email: "devin@example.com" };
    const page = open([googleAccount()], {
      "status.get": () => ({ ...base, accounts: [failed ? { ...devin, quotaCollection: "error", quotaFailure: { reason: "http", httpStatus: 403 } } : devin] }),
      "account.refreshUsage": () => { failed = true; throw Error("Devin quota request failed."); },
    });
    fireEvent.pointerDown(await page.slot.findByRole("button", { name: "Действия: devin@example.com" }));
    fireEvent.click(await page.slot.findByRole("menuitem", { name: "Обновить квоты" }));
    const row = within(page.slot.getByRole("button", { name: "Открыть devin@example.com" }));
    // The closed row says the reason once, in the place of the scales.
    expect((await row.findByText(/^Новые квоты не получены/)).textContent).toBe("Новые квоты не получены.");
    expect(row.getByText("Ошибка сбора квот: провайдер отказал (HTTP 403)")).toBeTruthy();
    const { block } = await place("devin");
    expect(within(block).getByRole("status").textContent).toBe("Новые квоты не получены. Провайдер отказал (HTTP 403).");
  });

  it("offers to sign in again only where the server can do it", async () => {
    const base = fixture("providers")["status.get"], agy = { ...base.accounts[0]!, provider: "agy" as const, email: "held@example.com", kind: "oauth" as const };
    const actions = async (slot: ReturnType<typeof open>["slot"], email: string) => {
      fireEvent.click(await slot.findByRole("button", { name: `Открыть ${email}` }));
      fireEvent.pointerDown(within(slot.getByRole("region", { name: email })).getByRole("button", { name: "Другие действия аккаунта" }));
      return (await slot.findAllByRole("menuitem")).map(item => item.textContent!.trim());
    };
    // The official client signs in; a Google account that Pooler holds itself has no such call.
    const managed = open([googleAccount()]);
    expect(await actions(managed.slot, "native@example.com")).toEqual(["Выключить", "Авторизоваться заново", "Удалить"]);
    managed.slot.unmount();
    const held = open([], { "status.get": () => ({ ...base, accounts: [agy] }), "native.accounts": () => ({ managed: false, selectionRevision: revision, accounts: [] }) });
    expect(await actions(held.slot, "held@example.com")).toEqual(["Выключить", "Удалить"]);
  });

  it("offers an exit and a proxy only where the server can assign them", async () => {
    const base = fixture("providers")["status.get"], agy = { ...base.accounts[0]!, provider: "agy" as const, email: "held@example.com", kind: "oauth" as const };
    const controls = async (slot: ReturnType<typeof open>["slot"], email: string) => {
      fireEvent.click(await slot.findByRole("button", { name: `Открыть ${email}` }));
      const card = within(slot.getByRole("region", { name: email }));
      return [card.queryAllByRole("combobox", { name: "Выходной профиль", hidden: true }).length, card.queryAllByLabelText("Прокси аккаунта").length,
        card.queryAllByText("Выбор выхода для этого провайдера пока не поддержан.").length];
    };
    const managed = open([googleAccount()]);
    expect(await controls(managed.slot, "native@example.com")).toEqual([1, 1, 0]);
    managed.slot.unmount();
    // The exits of the server know accounts of Claude, Codex and the official Google client, not this one.
    const held = open([], { "status.get": () => ({ ...base, accounts: [agy] }), "native.accounts": () => ({ managed: false, selectionRevision: revision, accounts: [] }) });
    expect(await controls(held.slot, "held@example.com")).toEqual([0, 0, 1]);
  });

  it("answers in the closed row when it was started from the menu there", async () => {
    const { slot } = pool([googleAccount()], { "account.refreshUsage": () => { throw Error("Провайдер отказал (HTTP 403)."); } });
    fireEvent.pointerDown(await slot.findByRole("button", { name: "Действия: devin@example.com" }));
    fireEvent.click(await slot.findByRole("menuitem", { name: "Обновить квоты" }));
    const row = slot.getByRole("button", { name: "Открыть devin@example.com" });
    expect((await within(row).findByText(/^Новые квоты не получены/)).textContent).toBe("Новые квоты не получены. Провайдер отказал (HTTP 403).");
  });

  it("says that nothing newer has come", async () => {
    const { slot } = pool([googleAccount()], { "account.refreshUsage": () => ({ account: null }) });
    await slot.findByRole("button", { name: "Открыть claude@example.com" });
    const { card, block } = await place("agy");
    fireEvent.click(card.getByRole("button", { name: "Обновить квоты" }));
    expect((await within(block).findByRole("status")).textContent).toBe("Новых данных нет, последние получены 1 мин назад.");
  });
});

describe("hints", () => {
  /** Names that are not of this page: BB, a command, a kind of client. */
  const ELSEWHERE = ["Плагины", "Plugins", "автопилот", "autopilot"];
  const unknown = (names: Iterable<string>, page: string) => [...names].filter(name =>
    !ELSEWHERE.includes(name) && !name.startsWith("bb pool ") && !page.toLowerCase().includes(name.toLowerCase()));
  it("name only buttons and blocks that the page has", () => {
    const sources = readdirSync(".").filter(file => /\.tsx?$/.test(file) && !/\.test\.|config/.test(file))
      .map(file => readFileSync(file, "utf8").replace(/\/\*[^]*?\*\/|^\s*\/\/.*$/gm, ""));
    const names = new Set(sources.flatMap(text => [...text.matchAll(/«([^»$]+)»/g)].map(match => match[1]!)));
    expect(names.size).toBeGreaterThan(10);
    // The same name outside the quotes is the label itself.
    const page = sources.join("\n").replace(/«[^»]*»/g, "").replace("Особенности ${provider}", "Особенности Antigravity");
    expect(unknown(names, page)).toEqual([]);
  });

  it("do the same in English", () => {
    const texts = (value: unknown): unknown[] => value && typeof value === "object" ? Object.values(value).flatMap(texts) : [value];
    const { server: _server, ...sections } = copy.en;
    // The code of a function has quotes of its own, so only plain texts name a button here.
    const all = texts(sections), plain = all.filter(text => typeof text === "string" && !/[а-я]/i.test(text)) as string[];
    const names = new Set(plain.flatMap(text => [...text.matchAll(/"([^"]+)"/g)].map(match => match[1]!)));
    expect(names.size).toBeGreaterThan(5);
    const page = [...all.map(text => typeof text === "string" ? text.replace(/"[^"]*"/g, "") : String(text)), copy.en.specifics.summary("Antigravity")];
    expect(unknown(names, page.join("\n"))).toEqual([]);
  });

  it("for a failed reading lead to the button in the open card", async () => {
    for (const error of ["collection-failed", "invalid-report", "storage-unavailable"] as const) {
      const { row, section } = open([googleAccount({ quotaStatus: { observedAt: null, stale: false, error } })]);
      fireEvent.click(await row());
      const card = within(section().getByRole("region", { name: "native@example.com" }));
      const names = [...card.getByRole("alert").textContent!.matchAll(/«([^»]+)»/g)].map(match => match[1]!);
      expect(names, error).toEqual(["Обновить квоты", "Аккаунт и действия"]);
      const block = card.getByText(names[1]!, { selector: "summary" }).closest("details")!;
      expect(within(block).getByRole("button", { name: names[0]! })).toBeTruthy();
      cleanup();
    }
  });
});

describe("the chats that wait for a switched off account", () => {
  it("are counted in the closed row, with one question for all accounts, and not twice when the card is open", async () => {
    let waiting: Record<string, number> = { example: 3 };
    const chat = { accountId: "example", project: null, state: "idle", queued: 1, closed: true,
      choices: [{ accountId: "second", label: "second@example.com", role: "primary", admission: { state: "open", opensAt: null, closedBy: null } }] };
    const { slot, row } = open([googleAccount({ executors: [{ id: "preview", enabled: false, autopilotAllowed: false }] }),
      googleAccount({ accountId: "second", label: "second@example.com" })], {
      "native.waitingChats": () => ({ waiting }),
      "native.accountChats": () => ({ chats: Object.values(waiting).flatMap(count => Array.from({ length: count }, (_, id) => ({ ...chat, id: String(id), title: `Чат ${id}` }))) }),
      "native.moveThread": () => { waiting = { example: 1 }; return { currentAccountId: "second", accounts: [] }; },
    });
    expect(await slot.findByText("Чатов ждут: 3")).toBeTruthy();
    expect(slot.getAllByText(/^Чатов ждут/)).toHaveLength(1);
    expect(slot.rpcCalls.filter(call => call.method === "native.waitingChats")).toHaveLength(1);
    expect(slot.rpcCalls.filter(call => call.method === "native.accountChats")).toEqual([]);
    fireEvent.click(await row());
    await slot.findByText("Чатов ждут: 3.");
    expect(slot.queryByText("Чатов ждут: 3")).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Перенести все (3)" }));
    fireEvent.click(slot.getByRole("button", { name: "Перенести чаты (3)" }));
    await slot.findByText("Чатов ждут: 1.");
    fireEvent.click(slot.getByRole("button", { name: "Свернуть карточку: native@example.com" }));
    expect(await slot.findByText("Чатов ждут: 1")).toBeTruthy();
  });
  it("leave the row as it is when BB does not name them", async () => {
    const { slot, row } = open([googleAccount({ executors: [{ id: "preview", enabled: false, autopilotAllowed: false }] })],
      { "native.waitingChats": () => { throw Error("BB does not answer"); } });
    await row();
    await waitFor(() => expect(slot.rpcCalls.some(call => call.method === "native.waitingChats")).toBe(true));
    expect(slot.queryByText(/^Чатов ждут/)).toBeNull();
    expect(slot.queryByRole("alert")).toBeNull();
  });
  it("can go to another account as soon as that one is switched on", async () => {
    let on = false;
    const second = () => googleAccount({ accountId: "second", label: "second@example.com", executors: [{ id: "second", enabled: on, autopilotAllowed: false }] });
    const { slot, row } = open([], {
      "native.accounts": () => ({ managed: true, selectionRevision: (on ? "d" : "c").repeat(64),
        accounts: [googleAccount({ executors: [{ id: "preview", enabled: false, autopilotAllowed: false }] }), second()] }),
      "native.accountChats": () => ({ chats: [{ id: "one", accountId: "example", title: "Чат", project: null, state: "idle", queued: 1, closed: true,
        choices: on ? [{ accountId: "second", label: "second@example.com", role: "primary", admission: { state: "open", opensAt: null, closedBy: null } }] : [] }] }),
    });
    fireEvent.click(await row());
    await slot.findByText(/^Перенести чаты сейчас некуда/);
    on = true;
    await slot.emitRealtime(ACCOUNT_POOL_NATIVE_CHANGED, {});
    expect(await slot.findByRole("button", { name: "Перенести чат «Чат»" })).toHaveProperty("disabled", false);
  });
});

describe("the settings of a Google account go through the calls of the other accounts", () => {
  const calls = (slot: ReturnType<typeof open>["slot"]) => slot.rpcCalls.filter(call => call.method.startsWith("account.") || call.method.startsWith("egress.") && call.method !== "egress.status");
  const answers = Object.fromEntries(["account.setRole", "account.setPriority", "account.setCap", "account.setWeeklyBudget", "account.setProjects", "account.setPolicy",
    "account.setAutopilotAllowed", "account.setDrainOnce", "account.setEmail", "account.enable", "account.disable", "account.refreshUsage", "account.remove", "account.reorder"]
    .map(method => [method, () => ({ account: {} })]));
  const waiting = (id: string, more: Partial<NativeAccountChat> = {}): NativeAccountChat => ({ id, accountId: "example", title: `Чат ${id}`, project: "Витрина", state: "idle", queued: 0, closed: false,
    choices: [{ accountId: "second", label: "second@example.com", role: "primary", admission: { state: "open", opensAt: null, closedBy: null } }], ...more });
  const act = async (item: string, more: Partial<Google> = {}, extra: Record<string, unknown> = {}) => {
    const page = open([googleAccount(more)], { "native.accountChats": () => ({ chats: [] }), ...answers, ...extra, "egress.bind": () => null, "egress.proxy": () => null });
    fireEvent.pointerDown(await page.section().findByRole("button", { name: "Действия: native@example.com" }));
    fireEvent.click(await page.slot.findByRole("menuitem", { name: item }));
    return page;
  };

  it.each([
    ["Выключить", {}, [{ method: "account.disable", input: { id: "example" } }]],
    ["Включить", { executors: [{ id: "preview", enabled: false, autopilotAllowed: false }] }, [{ method: "account.enable", input: { id: "example" } }]],
    ["Обновить квоты", {}, [{ method: "account.refreshUsage", input: { accountId: "example" } }]],
  ] as Array<[string, Partial<Google>, unknown[]]>)("at once: %s", async (item, more, expected) => {
    const { slot } = await act(item, more);
    await waitFor(() => expect(calls(slot)).toEqual(expected));
  });

  describe("switching off an account with chats asks what becomes of them", () => {
    const orders = (slot: ReturnType<typeof open>["slot"]) => slot.rpcCalls.filter(call => call.method === "account.disable" || call.method === "native.moveThread");
    const off = { method: "account.disable", input: { id: "example" } };
    const moved = (threadId: string) => ({ method: "native.moveThread", input: { threadId, accountId: "second", expectedAccountId: "example", historyLoss: "accepted" } });
    const blocked = waiting("3", { choices: [{ ...waiting("3").choices[0]!, blocked: "launcher" }] });
    const ask = async (chats: NativeAccountChat[], extra: Record<string, unknown> = {}) => {
      const { slot } = await act("Выключить", {}, { "native.accountChats": () => ({ chats }), "native.moveThread": () => ({ currentAccountId: "second", accounts: [] }), ...extra });
      const dialog = within(await slot.findByRole("dialog", { name: "Выключить native@example.com?" }));
      // It opens while the page still reads the accounts again. Until then its buttons are off.
      await waitFor(() => expect(dialog.getByRole("button", { name: "Только выключить" })).toHaveProperty("disabled", false));
      return { slot, dialog };
    };
    const closed = (slot: ReturnType<typeof open>["slot"]) => waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    /** The window says what came of the moves and stays until the owner has read it. */
    const finish = async (slot: ReturnType<typeof open>["slot"], text: string | RegExp) => {
      const dialog = within(await slot.findByRole("dialog", { name: "native@example.com" }));
      expect(dialog.getByRole("status").textContent).toMatch(text);
      fireEvent.click(dialog.getAllByRole("button", { name: "Закрыть" }).at(-1)!);
      await closed(slot);
    };

    it("names them with their state and does nothing before the answer", async () => {
      const { slot, dialog } = await ask([waiting("1", { state: "running" }), waiting("2", { queued: 2 }), blocked]);
      expect(dialog.getByText("Чатов на этом аккаунте: 3.")).toBeTruthy();
      expect(dialog.getAllByRole("listitem").map(item => item.textContent)).toEqual([expect.stringContaining("Чат 1Витрина · идёт ответ"),
        expect.stringContaining("Чат 2Витрина · без дела · в очереди сообщений: 2"), expect.stringContaining("прежний процесс чата ещё открыт")]);
      expect(dialog.getByText("Прежний разговор агент помнить не будет, сначала прочитает ленту и файлы чата.")).toBeTruthy();
      expect(dialog.getByText("Идущий ответ сначала закончится на прежнем аккаунте.")).toBeTruthy();
      fireEvent.click(dialog.getByRole("button", { name: "Отмена" }));
      await closed(slot);
      expect(orders(slot)).toEqual([]);
    });
    it("switches off only, and leaves the chats where they are", async () => {
      const { slot, dialog } = await ask([waiting("1")]);
      // Nothing is being answered here.
      expect(dialog.queryByText(/Идущий ответ/)).toBeNull();
      fireEvent.click(dialog.getByRole("button", { name: "Только выключить" }));
      await closed(slot);
      expect(orders(slot)).toEqual([off]);
    });
    it("switches off first and then moves every chat that can go", async () => {
      const { slot, dialog } = await ask([waiting("1"), waiting("2"), blocked]);
      fireEvent.click(dialog.getByRole("button", { name: "Выключить и перенести" }));
      await finish(slot, "Аккаунт выключен. Перенесено чатов: 2. Новый аккаунт: second@example.com.");
      expect(orders(slot)).toEqual([off, moved("1"), moved("2")]);
    });
    it("asks about a turn that would be repeated only when there is one, and passes on the answer", async () => {
      const plain = await ask([waiting("1")]);
      expect(plain.dialog.queryByRole("checkbox")).toBeNull();
      cleanup();
      const { slot, dialog } = await ask([waiting("1", { state: "failed", refusedTurn: true }), waiting("2")]);
      const box = dialog.getByRole("checkbox", { name: "Повторить сорвавшийся ход" });
      expect(box).toHaveProperty("checked", true);
      fireEvent.click(box);
      fireEvent.click(dialog.getByRole("button", { name: "Выключить и перенести" }));
      await finish(slot, /^Аккаунт выключен\. Перенесено чатов: 2\./);
      expect(orders(slot)).toEqual([off, ...["1", "2"].map(id => ({ ...moved(id), input: { ...moved(id).input, repeatFailedTurn: false } }))]);
    });
    it("names a chat whose move was refused, and moves the others", async () => {
      const { slot, dialog } = await ask([waiting("1"), waiting("2")], { "native.moveThread": (input: { threadId: string }) => {
        if (input.threadId === "1") throw Error("native-chat-process-unconfirmed");
        return { currentAccountId: "second", accounts: [] };
      } });
      fireEvent.click(dialog.getByRole("button", { name: "Выключить и перенести" }));
      const rest = within(await slot.findByRole("dialog", { name: "native@example.com" }));
      expect(rest.getByText("Аккаунт выключен. Не удалось перенести чатов: 1. Они ждут в карточке аккаунта.")).toBeTruthy();
      expect(rest.getAllByRole("listitem").map(item => item.textContent)).toEqual([expect.stringContaining("Чат 1")]);
      expect(orders(slot)).toEqual([off, moved("1"), moved("2")]);
      fireEvent.click(rest.getAllByRole("button", { name: "Закрыть" }).at(-1)!);
      await closed(slot);
    });
    it("only says who goes and who stays when Pooler moves the chats itself", async () => {
      const goes = { because: "closed", to: { accountId: "second", label: "second@example.com" } } as const;
      const { slot } = await act("Выключить", {}, { "native.accountChats": () => ({ chats: [waiting("1", { autoMove: goes }), waiting("2", { autoMove: goes }),
        waiting("3", { autoMove: { because: "closed", blocked: "launcher" } })] }) });
      const dialog = within(await slot.findByRole("dialog", { name: "Выключить native@example.com?" }));
      expect(dialog.getByText("Сами перейдут на second@example.com со следующим сообщением: 2.")).toBeTruthy();
      expect(dialog.getByText("Прежний разговор агент помнить не будет, сначала прочитает ленту и файлы чата.")).toBeTruthy();
      expect(dialog.getByText("Останутся ждать этот аккаунт: 1.")).toBeTruthy();
      expect(dialog.getAllByRole("listitem").map(item => item.textContent)).toEqual([expect.stringMatching(/^Чат 3.*Pooler сам попробует снова(?!.*Дождитесь конца ответа)/)]);
      expect(dialog.queryByRole("combobox")).toBeNull();
      expect(dialog.queryByRole("button", { name: /перенести/i })).toBeNull();
      const off_ = dialog.getByRole("button", { name: "Выключить" });
      await waitFor(() => expect(off_).toHaveProperty("disabled", false));
      fireEvent.click(off_);
      await closed(slot);
      expect(orders(slot)).toEqual([off]);
    });
    it("moves nothing when the account could not be switched off", async () => {
      const { slot, dialog } = await ask([waiting("1")], { "account.disable": () => { throw Error("Сервер отказал"); } });
      fireEvent.click(dialog.getByRole("button", { name: "Выключить и перенести" }));
      expect(await dialog.findByText("Сервер отказал")).toBeTruthy();
      expect(orders(slot)).toEqual([off]);
    });
    it("says so when BB does not name the chats, and still lets the owner switch off", async () => {
      let silent = true;
      const { slot, dialog } = await ask([], { "native.accountChats": () => { if (silent) throw Error("BB does not answer"); return { chats: [waiting("1")] }; } });
      expect(dialog.getByText(/^Не удалось узнать, какие чаты остаются/)).toBeTruthy();
      expect(dialog.queryByRole("button", { name: /перенести/ })).toBeNull();
      silent = false;
      fireEvent.click(dialog.getByRole("button", { name: "Повторить" }));
      expect(await dialog.findByText("Чатов на этом аккаунте: 1.")).toBeTruthy();
      silent = true;
      fireEvent.click(dialog.getByRole("button", { name: "Только выключить" }));
      await closed(slot);
      expect(orders(slot)).toEqual([off]);
    });
  });

  it("through the common dialogs: the role, the smooth ceiling and the removal", async () => {
    const role = await act("Задать роль…");
    fireEvent.click(await role.slot.findByRole("button", { name: "Резерв" }));
    fireEvent.click(role.slot.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(calls(role.slot)).toEqual([{ method: "account.setRole", input: { accountId: "example", role: "reserve" } }]));
    cleanup();
    const cap = await act("Задать плавный недельный потолок…");
    const dialog = within(await cap.slot.findByRole("dialog"));
    // This ceiling of a Google account also holds the short window. The dialog must not hide it.
    expect(dialog.getByText(/действует и на окно 5 часов/)).toBeTruthy();
    fireEvent.change(dialog.getByLabelText("В начале недели, %"), { target: { value: "80" } });
    fireEvent.click(dialog.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(calls(cap.slot)).toEqual([{ method: "account.setCap", input: { accountId: "example", cap: { early: 0.8, late: 0.98 } } }]));
    cleanup();
    const removal = await act("Удалить");
    const removing = within(await removal.slot.findByRole("dialog"));
    // Pooler keeps no secret of it.
    expect(removing.queryByText(/Файл секрета/)).toBeNull();
    expect(removing.getByText(/^Профиль без входа удалится и с машин/)).toBeTruthy();
    fireEvent.click(removing.getByRole("button", { name: "Удалить" }));
    await waitFor(() => expect(calls(removal.slot)).toEqual([{ method: "account.remove", input: { id: "example" } }]));
  });

  it("in the card: autopilot, the exit, use until exhaustion", async () => {
    const { slot, row, section } = open([googleAccount()], { ...answers, "egress.bind": () => null });
    fireEvent.click(await row());
    const card = within(section().getByRole("region", { name: "native@example.com" }));
    fireEvent.click(card.getByRole("checkbox", { name: "Разрешить автопилоту" }));
    await waitFor(() => expect(calls(slot).at(-1)).toEqual({ method: "account.setAutopilotAllowed", input: { accountId: "example", allowed: true, expectedAllowed: false } }));
    await waitFor(() => expect((card.getByLabelText("Выходной профиль") as HTMLSelectElement).options.length).toBe(3));
    fireEvent.change(card.getByLabelText("Выходной профиль"), { target: { value: "exit-two" } });
    await waitFor(() => expect(calls(slot).at(-1)).toEqual({ method: "egress.bind", input: { accountId: "example", ref: { id: "exit-two", version: 1 } } }));
    fireEvent.click(card.getByRole("checkbox", { name: "Использовать до исчерпания" }));
    await waitFor(() => expect(calls(slot).at(-1)).toEqual({ method: "account.setDrainOnce", input: { accountId: "example", enabled: true } }));
  });

  it("says why a busy account kept its exit", async () => {
    const { row, section } = open([googleAccount({ active: 1 })], { "egress.bind": () => { throw Error("native-egress-account-busy"); } });
    fireEvent.click(await row());
    const card = within(section().getByRole("region", { name: "native@example.com" }));
    await waitFor(() => expect((card.getByLabelText("Выходной профиль") as HTMLSelectElement).options.length).toBe(3));
    fireEvent.change(card.getByLabelText("Выходной профиль"), { target: { value: "" } });
    expect(await card.findByText("У аккаунта есть сеансы. Сменить выход можно, когда они завершатся.")).toBeTruthy();
  });

  it("offers no exit and no proxy to an account on another machine", async () => {
    const account = googleAccount();
    const { row, section } = open([{ ...account, summary: { ...account.summary!, unavailable: ["requests", "modelRules", "proxy"] } }]);
    fireEvent.click(await row());
    const card = within(section().getByRole("region", { name: "native@example.com" }));
    expect(card.getByText("Выбор выхода работает для аккаунтов, которые запускаются на сервере Pooler.")).toBeTruthy();
    expect(card.queryByLabelText("Прокси аккаунта")).toBeNull();
    expect(card.queryByRole("combobox", { name: "Выходной профиль" })).toBeNull();
  });

  it("changes the number of sessions where the others show the common limit", async () => {
    const { slot, row, section, saved } = open([googleAccount()]);
    fireEvent.click(await slot.findByRole("button", { name: "Открыть claude@example.com" }));
    expect(slot.getByLabelText("Одновременная работа").textContent).toBe("2 · общий предел пула");
    fireEvent.click(await row());
    fireEvent.change(section().getByLabelText("Одновременная работа"), { target: { value: "12" } });
    await waitFor(() => expect(saved()).toEqual([{ accountId: "example", maxConcurrentSessions: 12, expectedRevision: revision }]));
  });

  it("switches one of several machines and renames the account, each against the current version", async () => {
    const executors = ["one", "two"].map(id => ({ id, hostId: id, enabled: true, autopilotAllowed: false }));
    const { row, section, saved } = open([googleAccount({ executors })]);
    fireEvent.click(await row());
    const machine = section().getByLabelText("Включить two") as HTMLInputElement;
    expect(machine.checked).toBe(true);
    fireEvent.click(machine);
    await waitFor(() => expect(saved()).toEqual([{ accountId: "example", executor: { id: "two", enabled: false }, expectedRevision: revision }]));
    fireEvent.change(section().getByLabelText("Имя аккаунта"), { target: { value: "Запасной" } });
    fireEvent.click(section().getByRole("button", { name: "Сохранить имя" }));
    await waitFor(() => expect(saved().at(-1)).toEqual({ accountId: "example", label: "Запасной", expectedRevision: revision }));
  });

  it("puts the accounts in order by the common call and keeps the priority of the server", async () => {
    const { row } = open([googleAccount({ priority: 10 })]);
    expect(within(await row()).getByText("Приоритет 10")).toBeTruthy();
  });
});

describe("connecting a Google account by machine", () => {
  const good = { login: "ok", exit: "ok", models: "ok", hooks: "ok", email: "native@example.com", at: PREVIEW_NOW } as const;
  const status = (change: object = {}): AgyStatus => ({ exits: [], machines: [{ hostId: "host_example1", name: "example-server", state: "ready", client: "ok" }],
    accounts: [{ accountId: "example", exit: { id: "exit-one", label: "Exit one" }, machines: [{ hostId: "host_example1", state: "signed-in", accepted: true, check: good, conflict: null, ...change }] }] });
  const card = async (answer: AgyStatus, more: Partial<Google> = {}) => {
    const { slot, section, row } = open([googleAccount(more)], { "agyAccounts.status": () => answer });
    fireEvent.click(await row());
    return { slot, card: within(await section().findByRole("region", { name: "native@example.com" })) };
  };
  const block = (at: Awaited<ReturnType<typeof card>>["card"]) => at.queryByText("Подключение по машинам", { selector: "summary" })?.closest("details") ?? null;

  it("stays closed while all is well and names the exit that the owner cannot change here", async () => {
    const { card: at } = await card(status(), { summary: { ...googleAccount().summary!, unavailable: ["requests", "modelRules", "proxy", "browser"] } });
    await waitFor(() => expect(block(at)?.open).toBe(false));
    expect(block(at)!.textContent).toContain("всё в порядке");
    expect(at.getByText("Выход задан при подключении и один на всех машинах: Exit one.")).toBeTruthy();
  });

  it("opens by itself when something needs the owner and leads to the sign-in", async () => {
    const { slot, card: at } = await card(status({ state: "sign-in-needed", check: { ...good, login: "sign-in-needed", models: "sign-in-needed" } }));
    await waitFor(() => expect(block(at)?.open).toBe(true));
    fireEvent.click(within(block(at)!).getByRole("button", { name: "Войти снова" }));
    expect(await slot.findByRole("dialog", { name: "Подключение: native@example.com" })).toBeTruthy();
    expect(slot.rpcCalls.some(({ method }) => method === "agyAccounts.check")).toBe(false);
  });

  it("shows nothing where no machine knows the account", async () => {
    const { card: at } = await card({ ...status(), accounts: [{ accountId: "example", exit: null, machines: [{ hostId: "host_example1", state: null, accepted: true, check: null, conflict: null }] }] });
    await at.findByText("Диагностика", { selector: "summary" });
    expect(block(at)).toBeNull();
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
      "models.access": () => data["models.access"],
    } });
  };
  it.each([
    ["reserve-only", "ждёт остатка", /Последний запуск \(15:00\) не начался: остаток оставлен приоритетным тредам\. Новый сеанс с 17:30\./],
    ["exhausted", "лимит исчерпан", /квота исчерпана\. Новый сеанс с 17:30\./],
    // Priority threads wait for the schedule too, so the text does not name them.
    ["schedule", "вне расписания", /не начался: аккаунт работает по расписанию\. Новый сеанс с 17:30\./],
    ["account-unavailable", "аккаунт недоступен", /история этого чата на аккаунте, который выключен/],
  ] as const)("explains a refused start: %s", async (reason, state, details) => {
    const ui = show({ refused: { reason, opensAt: PREVIEW_NOW + 2.5 * 3_600_000, at: PREVIEW_NOW } });
    fireEvent.click(await ui.findByRole("button", { name: `Подписка треда: native@example.com · ${state}` }));
    expect(await ui.findByText(details)).toBeTruthy();
    expect(await ui.findByText(/21% · осталось 79%/)).toBeTruthy();
    expect(ui.getByText(/63% · осталось 37%/)).toBeTruthy();
  });
  it.each([
    ["claude", ["Claude и GPT", "Gemini"], /У моделей Gemini на этом аккаунте квота есть/],
    ["gemini", ["Gemini", "Claude и GPT"], /У моделей Claude на этом аккаунте квота есть/],
  ] as const)("begins with the quota of the model a chat uses: %s", async (group, order, hint) => {
    const { quota, quotaStatus, quotaWindows } = googleAccount(googleGroups(googleQuota(0.21, 0.63), { fiveHour: 0.4, weekly: 0.5 }));
    const opensAt = PREVIEW_NOW + 2.5 * 3_600_000;
    const ui = show({ refused: { reason: "exhausted", opensAt, at: PREVIEW_NOW, group, otherFree: true },
      account: { label: "native@example.com", role: "primary", used: 0, capacity: 8, quota, quotaStatus, quotaWindows, admission: { state: "exhausted", opensAt, group } } });
    fireEvent.click(await ui.findByRole("button", { name: /^Подписка треда/ }));
    const text = (await ui.findByRole("dialog")).textContent!;
    await waitFor(() => expect(ui.getByRole("dialog").textContent!.match(/(Gemini|Claude и GPT)(?= · 5.часов)/g)).toEqual(order));
    expect(text).toMatch(new RegExp(`кончилась квота ${order[0]}, откроется 17:30`));
    expect(text).toMatch(hint);
  });
  it("does not call the account removed when a thread never had one", async () => {
    const ui = show({ account: null, refused: { reason: "exhausted", opensAt: null, at: PREVIEW_NOW } });
    expect(await ui.findByRole("button", { name: "Подписка треда: Antigravity · лимит исчерпан" })).toBeTruthy();
  });
  it.each([
    ["off", "ended", "аккаунт выключен, чат ждёт", /Новые сообщения ждут в очереди, пока аккаунт не включат или чат не перенесут\./],
    ["denied", "ended", "аккаунт закрыт для чата, чат ждёт", /не работает с проектом или машиной этого чата/],
    // A running answer is finished, so the chat does not wait yet.
    ["off", "active", "аккаунт выключен", /Новые сообщения ждут в очереди, пока аккаунт не включат/],
  ] as const)("never calls a closed account ready: %s, %s", async (closed, phase, state, details) => {
    const ui = show({ closed, phase, pinned: true, refused: { reason: "account-unavailable", opensAt: null, at: PREVIEW_NOW } });
    const button = await ui.findByRole("button", { name: `Подписка треда: native@example.com · ${state}` });
    expect(button.className).toContain("text-warning-text");
    fireEvent.click(button);
    expect(await ui.findByText(details)).toBeTruthy();
    expect(within(ui.getByRole("dialog")).getByText(`native@example.com · ${state}`).className).toContain("text-warning-text");
    expect(ui.queryByText(/готов|Тред закреплён/)).toBeNull();
  });
  it.each([
    [{ closed: "off", autoMove: { because: "closed", to: { label: "second@example.com" } } }, "аккаунт выключен, чат перейдёт сам", /Чат сам перейдёт на second@example\.com со следующим сообщением\. Прежний разговор агент помнить не будет/, false],
    [{ autoMove: { because: "quota", to: { label: "second@example.com" } }, refused: { reason: "exhausted", opensAt: null, at: PREVIEW_NOW } }, "лимит исчерпан, чат перейдёт сам", /Чат сам перейдёт на second@example\.com/, false],
    [{ closed: "off", autoMove: { because: "closed", blocked: "no-target", until: PREVIEW_NOW + 3_600_000 } }, "аккаунт выключен, чат ждёт", /Перейти чату некуда.* Не раньше 16:00\./, true],
    [{ closed: "off", autoMove: { because: "closed", blocked: "cooldown", until: null } }, "аккаунт выключен, чат ждёт", /Чат недавно уже переходил сам/, true],
    // The advice to try again is for a move by hand: here Pooler goes on trying.
    [{ closed: "off", autoMove: { because: "closed", blocked: "launcher" } }, "аккаунт выключен, чат ждёт", /Pooler сам попробует снова в течение минуты\./, true],
  ] as Array<[Partial<NativeThreadAccount>, string, RegExp, boolean]>)("says where Pooler takes the chat or why it waits: %o", async (native, state, details, warns) => {
    const ui = show({ pinned: true, ...native });
    const button = await ui.findByRole("button", { name: `Подписка треда: native@example.com · ${state}` });
    expect(button.className.includes("text-warning-text")).toBe(warns);
    expect(button.title).toMatch(details);
  });
  it("says that a started chat stays on its account", async () => {
    const ui = show({ pinned: true });
    expect((await ui.findByRole("button", { name: "Подписка треда: native@example.com · готов" })).className).not.toContain("text-warning-text");
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    expect(await ui.findByText(/Тред закреплён за аккаунтом: здесь его история\./)).toBeTruthy();
  });
  it("says once in the window that the chat moves by itself", async () => {
    const ui = renderSlot(app.threadHeaderActions[0]!, { threadId: "thread-one", projectId: "project", isCompactViewport: false }, { rpc: {
      "thread.account": () => ({ state: "unobserved", account: null, lastUsedAt: null, native: { phase: "ended", since: PREVIEW_NOW, pinned: true, closed: "off",
        autoMove: { because: "closed", to: { label: "second@example.com" } }, account: { label: "native@example.com", role: "primary", used: 0, capacity: 8 } } }),
      "thread.accountChoices": () => ({ available: false, currentAccountId: null, mode: "auto", pinned: false, accounts: [], native: { currentAccountId: "native", closed: "off", accounts: [
        { accountId: "second", label: "second@example.com", role: "reserve", admission: { state: "open", opensAt: null } }] } }),
    } });
    const button = await ui.findByRole("button", { name: "Подписка треда: native@example.com · аккаунт выключен, чат перейдёт сам" });
    // The header has no room for the whole state beside the account name.
    expect(button.textContent).toBe("native@example.com · чат перейдёт сам");
    fireEvent.click(button);
    const section = within(await ui.findByRole("region", { name: "Выбор аккаунта" }));
    // That is the first thing said; a move by hand comes after it and does not warn again.
    expect(section.getAllByText(/./, { selector: "p" }).map(line => line.textContent)).toEqual([
      "Чат сам перейдёт на second@example.com со следующим сообщением.", "Прежний разговор агент помнить не будет, сначала прочитает ленту и файлы чата."]);
    expect(ui.queryAllByText(/помнить не будет/).length).toBe(1);
    expect(ui.getByRole("button", { name: /Перенести на second@example\.com/ })).toBeTruthy();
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
      "models.access": () => fixture("providers")["models.access"],
    } });
  const moves = (ui: ReturnType<typeof show>) => ui.rpcCalls.filter(call => call.method === "native.moveThread").map(call => call.input);

  it("moves it only after the owner accepts that the agent forgets the chat", async () => {
    const ui = show("first");
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    const section = within(await ui.findByRole("region", { name: "Выбор аккаунта" }));
    expect(within(section.getByRole("group", { name: "Аккаунты треда" })).getAllByRole("button").map(button => button.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    const second = section.getByRole("button", { name: "second@example.com · потолок" });
    expect(section.getByRole("button", { name: "first@example.com · готов · чат сейчас здесь" })).toBeTruthy();
    expect(section.queryByText("Ещё не перенесено.")).toBeNull();
    fireEvent.click(second);
    const confirm = within(section.getByRole("group", { name: "Подтверждение переноса" }));
    expect(confirm.getByText("Ещё не перенесено.").parentElement!.contains(confirm.getByRole("button", { name: "Перенести чат" }))).toBe(true);
    expect(confirm.getAllByText(/./, { selector: "p" }).map(line => line.textContent)).toEqual(["Прежний разговор агент помнить не будет, сначала прочитает ленту и файлы чата.", "Ещё не перенесено."]);
    fireEvent.click(section.getByRole("button", { name: "Отмена" }));
    expect(section.queryByRole("group", { name: "Подтверждение переноса" })).toBeNull();
    expect(moves(ui)).toEqual([]);
    fireEvent.click(second);
    fireEvent.click(section.getByRole("button", { name: "Перенести чат" }));
    // The other account is offered now, so the chat can go back.
    expect(await ui.findByRole("button", { name: "first@example.com · готов" })).toBeTruthy();
    expect(section.getByRole("status").textContent).toBe("Чат перенесён. Следующее сообщение пойдёт на новый аккаунт.");
    expect(moves(ui)).toEqual([{ threadId: "thread-one", accountId: "second", expectedAccountId: "first", historyLoss: "accepted" }]);
  });

  it("repeats the turn a closed account had refused unless the owner declines", async () => {
    for (const repeat of [true, false]) {
      const ui = show("first", undefined, { ...choices("first"), refusedTurn: true });
      fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
      expect(ui.queryByRole("checkbox")).toBeNull();
      fireEvent.click(await ui.findByRole("button", { name: /^second@example\.com/ }));
      const box = ui.getByRole("checkbox", { name: "Повторить сорвавшийся ход" });
      expect(box).toHaveProperty("checked", true);
      if (!repeat) fireEvent.click(box);
      fireEvent.click(ui.getByRole("button", { name: "Перенести чат" }));
      await waitFor(() => expect(moves(ui)).toEqual([{ threadId: "thread-one", accountId: "second", expectedAccountId: "first", historyLoss: "accepted",
        ...(repeat ? {} : { repeatFailedTurn: false }) }]));
      cleanup();
    }
  });

  it.each([
    ["ended", null],
    ["active", "Идущий ответ сначала закончится на прежнем аккаунте."],
    ["queued", "Сообщение, которое сейчас ждёт места, не запустится: отправьте его ещё раз."],
  ] as const)("names a reply or a message that the move meets, and nothing else: %s", async (phase, text) => {
    const ui = show("first", undefined, undefined, phase);
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    fireEvent.click(await ui.findByRole("button", { name: /^second@example\.com/ }));
    expect(within(ui.getByRole("group", { name: "Подтверждение переноса" })).getAllByText(/./, { selector: "p" }).map(line => line.textContent))
      .toEqual(["Прежний разговор агент помнить не будет, сначала прочитает ленту и файлы чата.", ...(text ? [text] : []), "Ещё не перенесено."]);
  });

  it.each([
    ["launcher", /прежний процесс чата ещё открыт\. Дождитесь конца ответа/],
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
    expect(ui.queryByText(/помнить не будет/)).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "Перенести чат" }));
    await waitFor(() => expect(moves(ui)).toHaveLength(1));
  });

  it.each([
    ["native-chat-launcher-outdated", /прежний процесс чата ещё открыт/], ["native-chat-process-unconfirmed", /ещё не знает/],
    ["native-chat-account-changed", /уже сменился/], ["native-executor-denied", /закрыт для проекта/], ["boom", /Повторите попытку/],
  ])("explains a refusal: %s", async (code, text) => {
    const ui = show("first", () => { throw Error(code); });
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    fireEvent.click(await ui.findByRole("button", { name: /^second@example\.com/ }));
    fireEvent.click(ui.getByRole("button", { name: "Перенести чат" }));
    const alert = await ui.findByRole("alert");
    expect(alert.textContent).toMatch(text);
    expect(alert.parentElement!.contains(ui.getByRole("button", { name: "Перенести чат" }))).toBe(true);
    expect(ui.queryByRole("status")).toBeNull();
  });

  it.each([
    ["the chat has not begun", choices(null)],
    ["there is no other account", { ...choices("first"), accounts: choices("first").accounts.slice(0, 1) }],
  ])("offers nothing when %s", async (_name, native) => {
    const ui = show(null, undefined, native);
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    await waitFor(() => expect(ui.rpcCalls.some(call => call.method === "thread.accountChoices")).toBe(true));
    expect(ui.queryByRole("region", { name: "Выбор аккаунта" })).toBeNull();
  });
});

describe("a chat whose account is closed", () => {
  type Choice = NativeThreadChoices["accounts"][number];
  const open_ = { state: "open", opensAt: null } as const;
  const second: Choice = { accountId: "second", label: "second@example.com", role: "reserve", admission: open_ };
  const third: Choice = { accountId: "third", label: "third@example.com", role: "primary", admission: { state: "exhausted", opensAt: null } };
  const consent = "Прежний разговор агент помнить не будет, сначала прочитает ленту и файлы чата.";
  const show = async (accounts: Choice[], { closed = "off", move, reading }: { closed?: "off" | "denied"; move?: Answer; reading?: () => Promise<never> } = {}) => {
    let current = "first";
    const native = (): NativeThreadChoices => current === "first" ? { currentAccountId: "first", closed, accounts, refusedTurn: true } : { currentAccountId: current, accounts };
    const ui = renderSlot(app.threadHeaderActions[0]!, { threadId: "thread-one", projectId: "project", isCompactViewport: false }, { rpc: {
      "thread.account": () => current !== "first" && reading ? reading() : ({ state: "unobserved", account: null, lastUsedAt: null, native: { phase: "ended", since: PREVIEW_NOW, pinned: true,
        ...(current === "first" ? { closed } : {}), account: { label: `${current}@example.com`, role: "primary", used: 0, capacity: 8 } } }),
      "thread.accountChoices": () => ({ available: false, currentAccountId: null, mode: "auto", pinned: false, accounts: [], native: native() }),
      "native.moveThread": move ?? (input => { current = (input as { accountId: string }).accountId; return native(); }),
      "config.get": () => fixture("providers")["config.get"],
      "models.access": () => fixture("providers")["models.access"],
    } });
    fireEvent.click(await ui.findByRole("button", { name: /Подписка треда/ }));
    const section = within(await ui.findByRole("region", { name: "Выбор аккаунта" }));
    return { ui, section, moves: () => ui.rpcCalls.filter(call => call.method === "native.moveThread").map(call => call.input) };
  };

  it("begins with the reason and moves with one click to the only account there is", async () => {
    const { ui, section, moves } = await show([second]);
    expect(section.getByText("Аккаунт выключен. Чтобы чат продолжил, перенесите его.")).toBeTruthy();
    // What the click means is said before it.
    expect(section.getByText(consent)).toBeTruthy();
    expect(section.getByRole("checkbox", { name: "Повторить сорвавшийся ход" })).toHaveProperty("checked", true);
    const [button, ...more] = section.getAllByRole("button");
    expect(more).toEqual([]);
    expect(button!.textContent).toBe("Перенести на second@example.com");
    expect(moves()).toEqual([]);
    fireEvent.click(button!);
    expect((await section.findByRole("status")).textContent).toBe("Чат перенесён. Следующее сообщение пойдёт на новый аккаунт. Сорвавшийся ход повторится сам.");
    expect(moves()).toEqual([{ threadId: "thread-one", accountId: "second", expectedAccountId: "first", historyLoss: "accepted" }]);
    await waitFor(() => expect(document.querySelector('[aria-label="Подписка треда: second@example.com · доступен"]')).not.toBeNull());
    expect(ui.queryByText(/Аккаунт выключен/)).toBeNull();
    expect(section.getByRole("status")).toBeTruthy();
  });

  it("offers an account that can answer first, and moves to the one the owner picks", async () => {
    const { section, moves } = await show([third, second]);
    const list = within(section.getByRole("group", { name: "Аккаунты треда" }));
    expect(list.getAllByRole("button").map(button => button.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    fireEvent.click(list.getByRole("button", { name: /^third@/ }));
    expect(section.queryByRole("button", { name: "Перенести на second@example.com" })).toBeNull();
    fireEvent.click(section.getByRole("checkbox"));
    fireEvent.click(section.getByRole("button", { name: "Перенести на third@example.com" }));
    expect((await section.findByRole("status")).textContent).toBe("Чат перенесён. Следующее сообщение пойдёт на новый аккаунт.");
    expect(moves()).toEqual([{ threadId: "thread-one", accountId: "third", expectedAccountId: "first", historyLoss: "accepted", repeatFailedTurn: false }]);
  });

  it("does not go on about the old account while the server has not answered yet", async () => {
    const { ui, section } = await show([second], { reading: () => new Promise<never>(() => {}) });
    fireEvent.click(section.getByRole("button", { name: "Перенести на second@example.com" }));
    await section.findByRole("status");
    await waitFor(() => expect(document.querySelector('[aria-label="Подписка треда: first@example.com · чат переносится"]')).not.toBeNull());
    expect(ui.queryByText(/аккаунт выключен/i)).toBeNull();
  });

  it("shows a failure at the button and lets the owner try again", async () => {
    const { section } = await show([second], { move: () => { throw Error("boom"); } });
    const button = section.getByRole("button", { name: "Перенести на second@example.com" });
    fireEvent.click(button);
    const alert = await section.findByRole("alert");
    expect(alert.textContent).toBe("Не удалось перенести чат. Повторите попытку.");
    expect(alert.parentElement!.contains(button)).toBe(true);
    expect(button).toHaveProperty("disabled", false);
    expect(section.queryByRole("status")).toBeNull();
  });

  it.each([
    ["there is no other account", [], /Перенести сейчас некуда/],
    ["the old process cannot be stopped", [{ ...second, blocked: "launcher" }], /прежний процесс чата ещё открыт/],
  ] as Array<[string, Choice[], RegExp]>)("says why nothing can be done: %s", async (_name, accounts, text) => {
    // Nobody is asked to move a chat that has nowhere to go.
    const reason = accounts.length ? "Аккаунт закрыт для этого чата. Чтобы чат продолжил, перенесите его." : "Аккаунт закрыт для этого чата.";
    const { section } = await show(accounts, { closed: "denied" });
    expect(section.getByText(reason)).toBeTruthy();
    expect(section.getByText(text)).toBeTruthy();
    expect(section.queryAllByRole("button")).toEqual([]);
  });
});

describe("a chat that lost the memory of its agent", () => {
  it.each([
    [{ reason: "moved", at: PREVIEW_NOW, pending: true, to: "second@example.com" }, "Чат переносят на аккаунт «second@example.com»: процесс на прежнем аккаунте остановится после ответа, и дальше агент не будет помнить прежнюю переписку."],
    [{ reason: "moved", at: PREVIEW_NOW, pending: true }, "Чат переносят: следующее сообщение пойдёт на этот аккаунт, и агент не будет помнить прежнюю переписку."],
    [{ reason: "moved", at: PREVIEW_NOW, pending: false }, "Чат перенесён на другой аккаунт: агент не помнит переписку до 15:00."],
    [{ reason: "moved", at: PREVIEW_NOW, pending: false, by: "pool", because: "quota", from: "first@example.com" }, "Чат сам перешёл"],
    [{ reason: "moved", at: PREVIEW_NOW, pending: true, by: "pool", because: "closed" }, "прежнего аккаунта"],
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
    expect([...line.children].map(item => item.textContent)).toEqual([link.name, "Маршрутизация↓", "RUEN"]);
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
