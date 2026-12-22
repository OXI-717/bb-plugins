// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteSubscriptionPanel, RemoteSubscriptionSummary, subscriptionEngaged } from "./remote-subscription-form";
import type { RemoteSubscriptionStatus } from "./src/subscription-wire.js";

afterEach(cleanup);
const none: RemoteSubscriptionStatus = { state: "none", url: null, checkedAt: null, providers: [] };
const active: RemoteSubscriptionStatus = { state: "active", url: "https://pool.example/v1", checkedAt: 1_800_000_000_000,
  providers: [{ id: "codex", available: true, models: ["gpt-one", "gpt-two"] }] };
const secret = "synthetic-client-token";

function panel(state: RemoteSubscriptionStatus, props: Partial<Parameters<typeof RemoteSubscriptionPanel>[0]> = {}) {
  const actions = {
    set: vi.fn(async () => active), refresh: vi.fn(async () => active), clear: vi.fn(async () => none), settled: vi.fn(async () => {}),
  };
  const element = (next: RemoteSubscriptionStatus, more: typeof props = {}) =>
    <RemoteSubscriptionPanel state={next} occupied={false} expanded={false} time={at => `время ${at}`} {...actions} {...props} {...more} />;
  const view = render(element(state));
  return {
    ...actions, view, show: (next: RemoteSubscriptionStatus, more?: typeof props) => view.rerender(element(next, more)),
    text: () => view.container.textContent ?? "",
    button: (name: string) => view.queryByRole("button", { name }) as HTMLButtonElement | null,
    click: (name: string) => fireEvent.click(view.getByRole("button", { name })),
    field: (name: string) => view.queryByLabelText(name) as HTMLInputElement | null,
    type: (name: string, value: string) => fireEvent.change(view.getByLabelText(name), { target: { value } }),
  };
}

it("offers the connection at once on an empty BB and reports success only after the server has answered", async () => {
  let answer!: (status: RemoteSubscriptionStatus) => void;
  const set = vi.fn(() => new Promise<RemoteSubscriptionStatus>(resolve => { answer = resolve; }));
  const p = panel(none, { expanded: true, set });
  expect(p.button("Подключить")!.disabled).toBe(true);
  p.type("Адрес внешнего пула", " https://pool.example ");
  expect(p.button("Подключить")!.disabled).toBe(true);
  expect(p.field("Клиентский токен")!.type).toBe("password");
  p.type("Клиентский токен", ` ${secret} `);
  p.click("Подключить");
  expect(set).toHaveBeenCalledExactlyOnceWith({ url: "https://pool.example", token: secret });
  // The credential leaves the page with the request, and nothing claims success yet.
  expect(p.field("Клиентский токен")!.value).toBe("");
  expect(p.button("Проверяю…")!.disabled).toBe(true);
  expect(p.view.queryByRole("status")).toBeNull();
  expect(p.settled).not.toHaveBeenCalled();
  answer(active);
  expect((await p.view.findByRole("status")).textContent).toBe("Внешний пул подключён.");
  expect(p.settled).toHaveBeenCalledOnce();
  p.show(active, { expanded: true });
  expect(p.field("Клиентский токен")).toBeNull();
  expect(p.text()).toContain("pool.example");
});

it("keeps a half-filled form when a background refresh stops reporting an empty pool", () => {
  const p = panel(none, { expanded: true });
  expect(document.activeElement).toBe(document.body);
  p.type("Адрес внешнего пула", "https://pool.example");
  p.type("Клиентский токен", secret);
  p.show(none, { expanded: false });
  expect([p.field("Адрес внешнего пула")!.value, p.field("Клиентский токен")!.value]).toEqual(["https://pool.example", secret]);
  expect(p.button("Подключить")!.disabled).toBe(false);
});

it("shows the server's reason, keeps the address and never repeats the credential", async () => {
  const set = vi.fn(async () => { throw Error("Внешний пул не принял токен."); });
  const p = panel(none, { expanded: true, set });
  p.type("Адрес внешнего пула", "https://pool.example");
  p.type("Клиентский токен", secret);
  p.click("Подключить");
  expect((await p.view.findByRole("alert")).textContent).toBe("Внешний пул не принял токен.");
  expect(p.settled).toHaveBeenCalledOnce();
  expect([p.field("Адрес внешнего пула")!.value, p.field("Клиентский токен")!.value]).toEqual(["https://pool.example", ""]);
  set.mockImplementation(async () => { throw Error(`invalid input ${secret}`); });
  p.type("Клиентский токен", secret);
  p.click("Подключить");
  await waitFor(() => expect(p.view.getByRole("alert").textContent).toMatch(/Не удалось выполнить действие/));
  expect(p.view.container.innerHTML).not.toContain(secret);
});

it("stays one button on a BB with other accounts and one sentence next to local Codex accounts", () => {
  const p = panel(none);
  expect(p.field("Клиентский токен")).toBeNull();
  p.click("Подключить внешний пул");
  expect(p.field("Клиентский токен")).not.toBeNull();
  p.click("Отмена");
  expect(p.field("Клиентский токен")).toBeNull();
  p.click("Подключить внешний пул");
  p.show(none, { occupied: true });
  expect(p.view.queryAllByRole("button")).toEqual([]);
  expect(p.field("Клиентский токен")).toBeNull();
  expect(p.text()).toMatch(/есть локальные аккаунты Codex.*сначала удалите их/);
});

it("checks the connection on request and says what it found", async () => {
  const p = panel(active);
  expect(p.text()).toContain("https://pool.example/v1");
  expect(p.text()).toContain("Подключён");
  expect(p.text()).toContain("Codex: 2 модели");
  expect(p.text()).toContain("время 1800000000000");
  p.click("Проверить и обновить");
  expect(p.button("Проверяю…")!.disabled).toBe(true);
  expect(p.button("Отключить")!.disabled).toBe(true);
  expect((await p.view.findByRole("status")).textContent).toBe("Проверено: Codex доступен, 2 модели.");
  expect(p.settled).toHaveBeenCalledOnce();
  const unavailable: RemoteSubscriptionStatus = { ...active, state: "unavailable", providers: [{ id: "codex", available: false, models: [] }] };
  p.refresh.mockResolvedValueOnce(unavailable);
  p.click("Проверить и обновить");
  await waitFor(() => expect(p.view.getByRole("status").textContent).toBe("Пул ответил, но Codex в нём сейчас недоступен."));
  p.refresh.mockRejectedValueOnce(Error("Не удалось связаться с внешним пулом."));
  p.click("Проверить и обновить");
  expect((await p.view.findByRole("alert")).textContent).toBe("Не удалось связаться с внешним пулом.");
  expect(p.view.queryByRole("status")).toBeNull();
  expect(p.settled).toHaveBeenCalledTimes(3);
});

it("replaces only the credential of the connected pool", async () => {
  const p = panel(active);
  expect(p.field("Клиентский токен")).toBeNull();
  p.click("Обновить токен");
  expect(p.field("Адрес внешнего пула")).toBeNull();
  expect(p.button("Сохранить токен")!.disabled).toBe(true);
  p.type("Клиентский токен", secret);
  p.click("Сохранить токен");
  expect(p.set).toHaveBeenCalledExactlyOnceWith({ url: "https://pool.example/v1", token: secret });
  await p.view.findByRole("status");
  expect(p.field("Клиентский токен")).toBeNull();
  p.click("Обновить токен");
  p.click("Отмена");
  expect(p.button("Обновить токен")).not.toBeNull();
});

it("disconnects only after a second step inside the panel", async () => {
  const p = panel(active);
  p.click("Отключить");
  expect(p.clear).not.toHaveBeenCalled();
  expect(p.text()).toMatch(/Токен будет удалён/);
  p.click("Отмена");
  expect(p.text()).not.toMatch(/Токен будет удалён/);
  p.click("Отключить");
  p.click("Да, отключить");
  await waitFor(() => expect(p.clear).toHaveBeenCalledOnce());
  p.show(none);
  expect((await p.view.findByRole("status")).textContent).toBe("Подписка отключена, токен удалён с этого BB.");
  expect(p.button("Подключить внешний пул")).not.toBeNull();
});

it.each([
  ["unavailable", false, /не отвечает.*защита сети на этом BB.*причину покажет «Проверить и обновить»/, ["Проверить и обновить", "Обновить токен", "Отключить"]],
  ["unauthorized", false, /не принимает токен/, ["Проверить и обновить", "Обновить токен", "Отключить"]],
  ["conflict", true, /подписка не действует/, ["Отключить"]],
  ["conflict", false, /аккаунтов Codex больше нет/, ["Проверить и обновить", "Отключить"]],
  ["damaged", false, /Файл подписки повреждён/, ["Подключить", "Отключить"]],
  // The saved file was unreadable next to local accounts, so its address is unknown.
  ["conflict", true, /подписка не действует/, ["Отключить"], none],
  ["conflict", false, /Нажмите «Проверить и обновить»/, ["Проверить и обновить", "Отключить"], none],
] as const)("explains the state %s (local accounts: %s) and offers only what can help", (state, occupied, text, buttons, known) => {
  const p = panel({ ...(known ?? (state === "damaged" ? none : active)), state }, { occupied });
  expect(p.text()).toMatch(text);
  expect(p.view.getAllByRole("button").map(button => button.textContent)).toEqual(buttons);
});

it("offers the right actions after another tab has changed the connection", () => {
  const p = panel(none, { expanded: true });
  const buttons = () => p.view.getAllByRole("button").map(button => button.textContent);
  p.show(active);
  expect(buttons()).toEqual(["Проверить и обновить", "Обновить токен", "Отключить"]);
  p.click("Отключить");
  p.show(none, { expanded: true });
  expect(buttons()).toEqual(["Подключить"]);
});

it("does not call Codex unavailable once the pool serves it again", () => {
  // A live check before a turn found the pool working. The model list is still the one from the last full check.
  const recovered: RemoteSubscriptionStatus = { ...active, providers: [{ id: "codex", available: false, models: [] }] };
  const p = panel(recovered);
  expect(p.text()).toContain("Codex: доступен, список моделей ещё не получен");
  p.show({ ...recovered, state: "unavailable" });
  expect(p.text()).toContain("Codex: сейчас недоступен");
  const card = render(<RemoteSubscriptionSummary state={recovered} />).container;
  expect(card.textContent).toContain("Подключёндоступен, список моделей ещё не получен");
});

it("tells the Codex card what serves Codex now", () => {
  const view = render(<RemoteSubscriptionSummary state={active} />);
  expect(view.container.textContent).toContain("pool.example");
  expect(view.container.textContent).toContain("Подключён");
  expect(view.container.textContent).toContain("2 модели");
  expect(view.container.textContent).toContain("gpt-one, gpt-two");
  expect(view.container.textContent).toMatch(/Локальный вход Codex.*не используется/);
  view.rerender(<RemoteSubscriptionSummary state={{ ...none, state: "damaged" }} />);
  expect(view.container.textContent).toMatch(/Внешний пул.*Файл повреждён/);
  expect([undefined, none, { ...active, state: "conflict" as const }].map(subscriptionEngaged)).toEqual([false, false, false]);
  expect((["active", "unavailable", "unauthorized", "damaged"] as const).every(state => subscriptionEngaged({ ...active, state }))).toBe(true);
});
