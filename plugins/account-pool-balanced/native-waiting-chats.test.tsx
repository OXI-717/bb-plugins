// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeWaitingChats } from "./native-waiting-chats";
import type { NativeAccountChat } from "./src/native-chats-wire.js";

afterEach(() => { cleanup(); window.localStorage.clear(); });
const target = (accountId: string, more: Partial<NativeAccountChat["choices"][number]> = {}): NativeAccountChat["choices"][number] =>
  ({ accountId, label: `${accountId}@example.com`, role: "primary", admission: { state: "open", opensAt: null, closedBy: null }, ...more });
const chat = (id: string, more: Partial<NativeAccountChat> = {}): NativeAccountChat =>
  ({ id, accountId: "old", title: `Чат ${id}`, project: "Витрина", state: "idle", queued: 0, closed: true, choices: [target("second"), target("third")], ...more });
/** A pool that really forgets a chat after its move. */
function pool(chats: NativeAccountChat[], refuse: Record<string, string> = {}, broken = false) {
  const state = { chats, broken };
  const load = vi.fn(async () => { if (state.broken) throw Error("Нет связи"); return { chats: state.chats }; });
  const move = vi.fn(async ({ threadId }: { threadId: string }) => {
    if (refuse[threadId]) throw Error(refuse[threadId]);
    state.chats = state.chats.filter(({ id }) => id !== threadId);
  });
  const show = (changed = "a") => <NativeWaitingChats accountId="old" changed={changed} access={{ load, move }} />;
  return { state, load, move, show, page: render(show()) };
}

describe("the chats that wait for a closed account", () => {
  it("are counted and named with their state, and an account without them shows nothing", async () => {
    const { page } = pool([chat("1", { state: "failed", queued: 2 }), chat("2", { title: null }), chat("3", { closed: false })]);
    await page.findByText("Чатов ждут: 2.");
    expect(page.getAllByRole("listitem")).toHaveLength(2);
    expect(page.getByText("Витрина · последний ход не удался · в очереди сообщений: 2")).toBeTruthy();
    expect(page.getByText("Тред без названия")).toBeTruthy();
    const none = pool([chat("4", { closed: false })]);
    await waitFor(() => expect(none.load).toHaveBeenCalled());
    expect(none.page.container.querySelector("section")).toBeNull();
  });
  it("move one at a time only after a confirmation that names the loss", async () => {
    const { page, move } = pool([chat("1"), chat("2")]);
    fireEvent.change(await page.findByLabelText("Куда перенести"), { target: { value: "third" } });
    fireEvent.click(page.getByRole("button", { name: "Перенести чат «Чат 1»" }));
    const group = page.getByRole("group", { name: "Подтверждение переноса" }), question = within(group);
    // Among several chats the question stands under the one it is about.
    expect(group.closest("li")!.textContent).toContain("Чат 1");
    expect(question.getByText("Новый аккаунт: third@example.com.")).toBeTruthy();
    expect(question.getAllByText(/./, { selector: "p" }).map(line => line.textContent)).toEqual(["Новый аккаунт: third@example.com.", "Прежний разговор агент помнить не будет, сначала прочитает ленту и файлы чата."]);
    expect(move).not.toHaveBeenCalled();
    fireEvent.click(question.getByRole("button", { name: "Отмена" }));
    expect(move).not.toHaveBeenCalled();
    fireEvent.click(page.getByRole("button", { name: "Перенести чат «Чат 1»" }));
    fireEvent.click(page.getByRole("button", { name: "Перенести чат" }));
    await page.findByText("Чатов ждут: 1.");
    expect(move.mock.calls).toEqual([[{ threadId: "1", accountId: "third", expectedAccountId: "old", historyLoss: "accepted" }]]);
    expect(page.getByText("Перенесено чатов: 1. Новый аккаунт: third@example.com. Следующие сообщения пойдут туда.")).toBeTruthy();
  });
  it("say what came of the move even when no chat is left", async () => {
    const { page } = pool([chat("1")]);
    fireEvent.click(await page.findByRole("button", { name: "Перенести чат «Чат 1»" }));
    fireEvent.click(page.getByRole("button", { name: "Перенести чат" }));
    expect(await page.findByText(/^Перенесено чатов: 1\./)).toBeTruthy();
    await waitFor(() => expect(page.queryByRole("listitem")).toBeNull());
    expect(page.getByRole("status").textContent).toMatch(/^Перенесено чатов: 1\./);
  });
  it("that Pooler moves itself are not counted as waiting, and those that stay say why and until when", async () => {
    const { page } = pool([chat("1", { autoMove: { because: "closed", to: { accountId: "second", label: "second@example.com" } } }),
      chat("2", { choices: [], autoMove: { because: "closed", blocked: "no-target", until: Date.now() + 60_000 } }),
      chat("3", { autoMove: { because: "closed", blocked: "cooldown", until: null } })]);
    await page.findByText("Чатов ждут: 2.");
    const [goes, nowhere, moved] = page.getAllByRole("listitem");
    expect(page.getByText(/^Сами перейдут/).textContent).toContain("1");
    expect(goes!.textContent).toContain("second@example.com");
    expect(nowhere!.textContent).toMatch(/Перейти чату некуда.* Не раньше .*\d\d:\d\d/);
    expect(moved!.textContent).toContain("Чат недавно уже переходил сам");
    // The owner may still move by hand.
    expect(page.getByRole("button", { name: "Перенести чат «Чат 1»" })).toHaveProperty("disabled", false);
  });
  it("move all together, and those that cannot go stay with the reason", async () => {
    const { page, move } = pool([chat("1"), chat("2"), chat("3", { choices: [target("second", { blocked: "launcher" })] }), chat("4", { choices: [target("third")] }), chat("5")],
      { 2: "native-chat-process-unconfirmed" });
    await page.findByText("Чатов ждут: 5.");
    expect(page.getByText(/не умеет останавливаться по просьбе Pooler/)).toBeTruthy();
    expect(page.getByText("Этот аккаунт выключен или закрыт для проекта чата.")).toBeTruthy();
    expect(page.getByRole("button", { name: "Перенести чат «Чат 3»" })).toHaveProperty("disabled", true);
    fireEvent.click(page.getByRole("button", { name: "Перенести все (3)" }));
    fireEvent.click(page.getByRole("button", { name: "Перенести чаты (3)" }));
    await page.findByText("Чатов ждут: 3.");
    // A refusal of one chat does not stop the others.
    expect(move.mock.calls.map(([input]) => input.threadId)).toEqual(["1", "2", "5"]);
    expect(page.getByRole("alert").textContent).toContain("Pooler ещё не знает, работает ли прежний процесс чата");
  });
  it("name a running reply only when one of the chosen chats is answering", async () => {
    const { page } = pool([chat("1", { state: "running" }), chat("2"), chat("3")]);
    const running = "Идущий ответ сначала закончится на прежнем аккаунте.";
    for (const [name, says] of [["Перенести чат «Чат 2»", false], ["Перенести чат «Чат 1»", true], ["Перенести все (3)", true]] as const) {
      fireEvent.click(await page.findByRole("button", { name }));
      expect(page.queryByText(running) !== null).toBe(says);
      fireEvent.click(page.getByRole("button", { name: "Отмена" }));
    }
  });
  it("ask whether to repeat a refused turn only where one is, for one chat and for all", async () => {
    const { page, move } = pool([chat("1"), chat("2", { state: "failed", refusedTurn: true }), chat("3"), chat("4")]);
    expect(await page.findByText("Витрина · последнее сообщение не дошло до агента")).toBeTruthy();
    fireEvent.click(page.getByRole("button", { name: "Перенести чат «Чат 1»" }));
    expect(page.queryByRole("checkbox")).toBeNull();
    fireEvent.click(page.getByRole("button", { name: "Отмена" }));
    fireEvent.click(page.getByRole("button", { name: "Перенести чат «Чат 2»" }));
    expect(page.getByText("Снимите галочку, если эта работа уже сделана в другом чате.")).toBeTruthy();
    fireEvent.click(page.getByRole("checkbox", { name: "Повторить сорвавшийся ход" }));
    fireEvent.click(page.getByRole("button", { name: "Отмена" }));
    // Another question begins with the usual answer.
    fireEvent.click(page.getByRole("button", { name: "Перенести все (4)" }));
    const box = page.getByRole("checkbox", { name: "Повторить сорвавшийся ход" });
    expect(box).toHaveProperty("checked", true);
    expect(page.getByText("Снимите галочку, если эта работа уже сделана в другом чате.")).toBeTruthy();
    fireEvent.click(box);
    fireEvent.click(page.getByRole("button", { name: "Перенести чаты (4)" }));
    await waitFor(() => expect(move).toHaveBeenCalledTimes(4));
    expect(move.mock.calls.every(([input]) => (input as { repeatFailedTurn?: boolean }).repeatFailedTurn === false)).toBe(true);
  });
  it("promise nothing to lose when a chat goes back to its memory, and say so when there is nowhere to go", async () => {
    const back = pool([chat("1", { choices: [target("second", { keepsHistory: true })] })]);
    fireEvent.click(await back.page.findByRole("button", { name: "Перенести чат «Чат 1»" }));
    expect(back.page.getByText(/Ничего не потеряется/)).toBeTruthy();
    cleanup();
    const { page } = pool([chat("1", { choices: [] })]);
    await page.findByText(/Перенести чаты сейчас некуда/);
    expect(page.queryByRole("button", { name: /Перенести/ })).toBeNull();
  });
  it("stay on the page while they cannot be read again, and a first failure is said", async () => {
    const { page, state, show, load } = pool([chat("1")]);
    await page.findByText("Чатов ждут: 1.");
    state.broken = true;
    page.rerender(show("b"));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(page.queryByRole("alert")).toBeNull();
    expect(page.getByText("Чатов ждут: 1.")).toBeTruthy();
    page.rerender(show("b"));
    expect(load).toHaveBeenCalledTimes(2);
    page.unmount();
    page.container.remove();
    const first = pool([chat("1")], {}, true);
    expect((await first.page.findByRole("alert")).textContent).toContain("Не удалось узнать, какие чаты ждут");
    first.state.broken = false;
    fireEvent.click(first.page.getByRole("button", { name: "Повторить" }));
    await first.page.findByText("Чатов ждут: 1.");
    expect(first.page.queryByRole("alert")).toBeNull();
  });
});
