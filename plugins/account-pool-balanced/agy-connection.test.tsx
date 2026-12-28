// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgyConnectDialog, AgyMachines, AgyMachinesBlock, agyConnectionState, type AgyConnectionRpc } from "./agy-connection";
import type { AgyAccountView, AgyStatus } from "./src/agy-account-wire.js";
import { agyMachinesFixture } from "./src/agy-machines-fixture.js";
import { Dialog } from "./ui/components/ui/dialog";
import { saveUiLanguage } from "./ui-language";

beforeEach(() => { saveUiLanguage("ru"); });
afterEach(cleanup);

/** The dialog of the page and the block of the card over the real service with two synthetic machines. */
async function setup(more: Parameters<typeof agyMachinesFixture>[0] = {}) {
  const f = agyMachinesFixture(more), agy = f.create();
  await agy.initialize();
  const rpc = {
    connect: vi.fn(input => agy.connect(input)), check: vi.fn(place => agy.check(place)), repair: vi.fn(place => agy.repair(place)),
    start: vi.fn(place => agy.loginStart(place)), progress: vi.fn(input => agy.loginProgress(input)),
    submit: vi.fn(input => agy.loginSubmit(input)), cancel: vi.fn(input => agy.loginCancel(input)),
  } satisfies AgyConnectionRpc;
  const status = () => agy.status(), close = vi.fn(), signIn = vi.fn();
  function Page({ first, card, accountId, wanted }: { first: AgyStatus; card: boolean; accountId: string | null; wanted: string | null }) {
    const [read, setRead] = useState(first);
    const shared = { status: read, rpc, refresh: async () => setRead(await status()), time: () => "12:00" };
    return card ? <AgyMachines {...shared} account={read.accounts.find(item => item.accountId === accountId)!} signIn={signIn} />
      : <Dialog open><AgyConnectDialog {...shared} accountId={accountId} signIn={wanted} nameAccount={id => f.pool[id]?.label ?? id} close={close} link={url => <a href={url}>Google</a>} /></Dialog>;
  }
  const show = async (accountId: string | null = null, card = false, wanted: string | null = null) => {
    cleanup();
    const ui = render(<Page first={await status()} card={card} accountId={accountId} wanted={wanted} />);
    return within(ui.baseElement);
  };
  const made = async (hostIds = ["host-one", "host-two"]) => {
    const answer = await agy.connect({ accountId: null, hostIds, exitId: "exit-one" });
    if (answer.state !== "saved") throw Error(answer.code);
    return answer.accountId;
  };
  return { ...f, agy, rpc, close, signIn, show, made };
}
type Screen = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["show"]>>;
const press = (screen: Screen, name: string) => fireEvent.click(screen.getByRole("button", { name }));
const machine = (screen: Screen, name: string) => within(screen.getByRole("heading", { name }).closest("li, section")! as HTMLElement);
async function signIn(screen: Screen, who: string) {
  fireEvent.change(await screen.findByLabelText(/^2\./), { target: { value: `code-for-${who}` } });
  press(screen, "Завершить вход");
  await waitFor(() => expect(screen.queryByLabelText(/^2\./)).toBeNull());
}

it("goes from the button to a working account: machines, exit, sign-in on each, check", async () => {
  const f = await setup(), screen = await f.show();
  expect(screen.getAllByRole("checkbox").map(box => (box as HTMLInputElement).checked)).toEqual([true, true]);
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["Exit one", "Exit three", "Exit two"]);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "exit-two" } });
  press(screen, "Продолжить");
  await screen.findByRole("heading", { name: "Laptop" });
  const [accountId] = Object.keys(f.pool);
  expect(f.pool[accountId!]).toMatchObject({ hostIds: ["host-one", "host-two"], enabled: [] });
  // The network and the hooks are known before anybody signs in.
  expect(machine(screen, "Laptop").getByText("Сеть: свой выход")).toBeTruthy();
  expect(machine(screen, "Laptop").getByText("Вход: нужен вход")).toBeTruthy();
  // One machine at a time.
  expect(machine(screen, "Server").queryByRole("button")).toBeNull();
  expect(machine(screen, "Server").getByText("Очередь этой машины после предыдущей.")).toBeTruthy();

  press(screen, "Войти");
  await signIn(screen, "anna");
  expect(machine(screen, "Laptop").getByText("Модели: видны")).toBeTruthy();
  expect(machine(screen, "Laptop").getByText("anna@example.com · проверено 12:00")).toBeTruthy();
  expect(f.pool[accountId!]!.enabled).toEqual(["host-one"]);
  fireEvent.click(machine(screen, "Server").getByRole("button", { name: "Войти" }));
  await signIn(screen, "anna");
  expect(screen.getByRole("status").textContent).toBe("Готово, аккаунт работает");
  expect(f.pool[accountId!]!.enabled).toEqual(["host-one", "host-two"]);
  press(screen, "Готово");
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(f.rpc.connect).toHaveBeenCalledTimes(1);
});

it("goes on with an unfinished account instead of making another one", async () => {
  const f = await setup(), accountId = await f.made();
  const screen = await f.show();
  expect(screen.getByText("Подключение не закончено")).toBeTruthy();
  fireEvent.click(within(screen.getByText("Antigravity · Exit one").parentElement!).getByRole("button", { name: "Продолжить" }));
  expect(await screen.findByRole("heading", { name: "Laptop" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Закончить позже" })).toBeTruthy();
  expect(Object.keys(f.pool)).toEqual([accountId]);
  expect(f.rpc.connect).not.toHaveBeenCalled();
});

it("tells at once at which machine the profile was not made, and why", async () => {
  const f = await setup();
  f.machines["host-two"]!.refuse = { agyCreate: "failed" };
  const screen = await f.show();
  press(screen, "Продолжить");
  await screen.findByRole("heading", { name: "Laptop" });
  const why = "Не получилось. Повторите; если не поможет, посмотрите журнал этой машины.";
  expect(machine(screen, "Server").getByRole("alert").textContent).toBe(why);
  expect(machine(screen, "Laptop").queryByRole("alert")).toBeNull();
  // Work on the other machine does not hide it.
  press(screen, "Войти");
  await signIn(screen, "anna");
  expect(machine(screen, "Server").getByRole("alert").textContent).toBe(why);
  f.machines["host-two"]!.refuse = {};
  fireEvent.click(machine(screen, "Server").getByRole("button", { name: "Создать профиль" }));
  expect(await machine(screen, "Server").findByRole("button", { name: "Войти" })).toBeTruthy();
  expect(machine(screen, "Server").queryByRole("alert")).toBeNull();
});

it("begins the sign-in that was asked for in the card", async () => {
  const f = await setup(), accountId = await f.made();
  const card = await f.show(accountId, true);
  fireEvent.click(machine(card, "Server").getByRole("button", { name: "Войти" }));
  expect(f.signIn).toHaveBeenCalledWith("host-two");
  const screen = await f.show(accountId, false, "host-two");
  expect(await machine(screen, "Server").findByLabelText(/^2\./)).toBeTruthy();
  expect(f.rpc.start).toHaveBeenCalledWith({ accountId, hostId: "host-two", again: false });
  expect(f.rpc.start).toHaveBeenCalledTimes(1);
});

it("makes a profile that failed at first with one more click", async () => {
  const f = await setup();
  f.machines["host-one"]!.refuse = { agyCreate: "exit-unavailable" };
  const accountId = await f.made(), screen = await f.show(accountId);
  press(screen, "Создать профиль");
  expect((await screen.findByRole("alert")).textContent).toContain("Выход аккаунта не отвечает. В обход него ничего не запускается.");
  f.machines["host-one"]!.refuse = {};
  press(screen, "Создать профиль");
  expect(await machine(screen, "Laptop").findByRole("button", { name: "Войти" })).toBeTruthy();
  expect(Object.keys(f.machines["host-one"]!.accounts)).toEqual([accountId]);
});

it("names the machine without the command and offers nothing by hand", async () => {
  const f = await setup({ machines: { "host-two": { installed: false } } }), screen = await f.show();
  const [laptop, server] = screen.getAllByRole("checkbox") as HTMLInputElement[];
  expect([laptop!.disabled, server!.disabled, server!.checked]).toEqual([false, true, false]);
  expect(server!.closest("label")!.textContent).toBe("ServerНа этой машине нет команды подключения Antigravity.");
  fireEvent.click(laptop!);
  expect((screen.getByRole("button", { name: "Продолжить" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole("combobox")).toBeNull();
});

it("offers only exits that every chosen machine has free", async () => {
  const f = await setup({ machines: { "host-two": { exits: { "exit-two": "Exit two" } } } }), screen = await f.show();
  const options = () => screen.queryAllByRole("option").map(option => option.textContent);
  expect(options()).toEqual(["Exit two"]);
  fireEvent.click(screen.getAllByRole("checkbox")[1]!);
  expect(options()).toEqual(["Exit one", "Exit three", "Exit two"]);
  f.machines["host-one"]!.accounts.other = { state: "signed-in", exit: "exit-two" };
  const later = await f.show();
  expect(later.queryAllByRole("option")).toEqual([]);
  expect(later.getByRole("alert").textContent).toBe("Нет свободного выхода");
});

it("without a free exit it says who has each one and who adds another", async () => {
  const f = await setup({ machines: { "host-two": { exits: { "exit-one": "Exit one", "exit-two": "Exit two" } } } });
  await f.made();
  f.machines["host-two"]!.accounts.other = { state: "signed-in", exit: "exit-two" };
  const screen = await f.show();
  expect(screen.getAllByRole("listitem").map(({ textContent }) => textContent)).toEqual([
    "Exit one: Antigravity · Exit one", "Exit three: есть не на всех выбранных машинах", "Exit two: занят аккаунтом не из этого пула"]);
  expect(screen.getByText("Новый выход добавляет администратор серверов.")).toBeTruthy();
  expect((screen.getAllByRole("button", { name: "Продолжить" }).at(-1) as HTMLButtonElement).disabled).toBe(true);
});

it("tells why the account was not made and keeps the choice", async () => {
  const f = await setup(), screen = await f.show();
  f.machines["host-one"]!.accounts.other = { state: "empty", exit: "exit-one" };
  press(screen, "Продолжить");
  expect((await screen.findByRole("alert")).textContent).toBe("Этот выход уже занял другой аккаунт. Выберите другой.");
  expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["Exit three", "Exit two"]);
  f.rpc.connect.mockRejectedValueOnce(Error("gone"));
  press(screen, "Продолжить");
  await screen.findByText(/^Pooler не ответил\. Закройте окно/);
  expect(f.pool).toEqual({});
});

it("asks for the same email on the second machine and for another one when it is taken", async () => {
  const f = await setup(), accountId = await f.made(), screen = await f.show(accountId);
  press(screen, "Войти");
  await signIn(screen, "anna");
  press(screen, "Войти");
  await signIn(screen, "boris");
  expect(machine(screen, "Server").getByRole("alert").textContent).toBe("На другой машине этого аккаунта вход под другой почтой. Войдите на обеих под одной.");
  expect(screen.queryByText("Готово, аккаунт работает")).toBeNull();
  fireEvent.click(machine(screen, "Server").getByRole("button", { name: "Войти снова" }));
  await signIn(screen, "anna");
  expect(f.rpc.start).toHaveBeenLastCalledWith({ accountId, hostId: "host-two", again: true });
  expect(machine(screen, "Server").getByRole("status").textContent).toContain("Теперь здесь вход под anna@example.com, раньше был boris@example.com.");
  expect(screen.getByText("Готово, аккаунт работает")).toBeTruthy();
});

it("lets either machine sign in again when their emails differ", async () => {
  const f = await setup(), accountId = await f.made(), screen = await f.show(accountId);
  for (const _ of [1, 2]) { press(screen, "Войти"); await signIn(screen, "anna"); }
  fireEvent.click(machine(screen, "Server").getByRole("button", { name: "Войти снова" }));
  await signIn(screen, "boris");
  for (const name of ["Laptop", "Server"]) expect(machine(screen, name).getByRole("button", { name: "Войти снова" })).toBeTruthy();
  fireEvent.click(machine(screen, "Server").getByRole("button", { name: "Войти снова" }));
  await signIn(screen, "anna");
  expect(screen.getByText("Готово, аккаунт работает")).toBeTruthy();
});

it("signs in again with a new sign-in, and names another email and the open chats", async () => {
  const f = await setup({ machines: { "host-one": { keepsSignIn: true } } }), accountId = await f.made(["host-one"]);
  let screen = await f.show(accountId);
  const chats = "Открытые чаты остаются на прежнем входе. Чтобы перейти на новый, откройте чат заново.";
  press(screen, "Войти");
  await signIn(screen, "anna");
  // The first sign-in replaces none.
  expect(screen.queryByText(chats)).toBeNull();
  press(screen, "Войти снова");
  await signIn(screen, "anna");
  expect(screen.getByText(chats)).toBeTruthy();
  expect(screen.queryByText(/^Теперь здесь вход/)).toBeNull();
  // The check of an ended sign-in names nobody, and the card is opened anew.
  f.machines["host-one"]!.accounts[accountId]!.state = "sign-in-needed";
  await f.agy.check({ accountId, hostId: "host-one" });
  screen = await f.show(accountId);
  press(screen, "Войти снова");
  await signIn(screen, "boris");
  expect(screen.getByText("Теперь здесь вход под boris@example.com, раньше был anna@example.com.")).toBeTruthy();
  expect(screen.getByText(chats)).toBeTruthy();
  expect(f.rpc.start.mock.calls.map(([{ again }]) => again)).toEqual([false, true, true]);
  press(screen, "Войти снова");
  await screen.findByLabelText(/^2\./);
  expect(screen.queryByText(chats)).toBeNull();
});

it("tells a wrong code from a failure and gives up a sign-in that is left", async () => {
  const f = await setup(), accountId = await f.made(), screen = await f.show(accountId);
  press(screen, "Войти");
  fireEvent.change(await screen.findByLabelText(/^2\./), { target: { value: "not a code" } });
  press(screen, "Завершить вход");
  expect((await screen.findByRole("alert")).textContent).toMatch(/код/i);
  press(screen, "Отмена");
  await waitFor(() => expect(f.rpc.cancel).toHaveBeenCalledTimes(1));
  f.machines["host-one"]!.refuse = { agyLoginStart: "exit-unavailable" };
  press(screen, "Войти");
  await screen.findByRole("button", { name: "Начать заново" });
  expect(screen.getByRole("alert").textContent).toMatch(/выход/i);
});

it("says that the machine is signed in already and checks it", async () => {
  const f = await setup({ machines: { "host-one": { keepsSignIn: true } } }), accountId = await f.made(["host-one"]);
  const screen = await f.show(accountId);
  // Signed in meanwhile, by another window.
  Object.assign(f.machines["host-one"]!.accounts[accountId]!, { state: "signed-in", email: "anna@example.com" });
  let go = () => {};
  f.rpc.check.mockImplementationOnce(async place => { await new Promise<void>(resolve => { go = resolve; }); return f.agy.check(place); });
  press(screen, "Войти");
  expect(await screen.findByText("Уже выполнен вход. Проверяю…")).toBeTruthy();
  expect(screen.queryByLabelText(/^2\./)).toBeNull();
  expect(screen.queryByRole("button", { name: /Завершить|Отмена|заново/ })).toBeNull();
  go();
  expect(await screen.findByText("Готово, аккаунт работает")).toBeTruthy();
  expect(f.pool[accountId]!.enabled).toEqual(["host-one"]);
  expect(f.rpc.cancel).not.toHaveBeenCalled();
});

it("leaves to the installer what only it repairs, and goes on with the other machine", async () => {
  const f = await setup(), accountId = await f.made();
  Object.assign(f.machines["host-one"]!.accounts[accountId]!, { state: "broken" });
  f.machines["host-one"]!.refuse = { agyRepair: "repair-by-installer" };
  const refused = async (screen: Screen) => {
    press(screen, "Починить");
    expect((await screen.findByRole("alert")).textContent).toBe("Это чинит установщик на сервере.");
    expect(machine(screen, "Laptop").getAllByRole("button").map(({ textContent }) => textContent)).toEqual(["Проверить"]);
  };
  await refused(await f.show(accountId, true));
  const screen = await f.show(accountId);
  await refused(screen);
  expect(machine(screen, "Server").getByRole("button", { name: "Войти" })).toBeTruthy();
  // The installer has been there.
  Object.assign(f.machines["host-one"]!, { refuse: {} });
  f.machines["host-one"]!.accounts[accountId]!.state = "empty";
  fireEvent.click(machine(screen, "Laptop").getByRole("button", { name: "Проверить" }));
  expect(await machine(screen, "Laptop").findByRole("button", { name: "Войти" })).toBeTruthy();
});

it("adds the second machine later over the same exit", async () => {
  const f = await setup(), accountId = await f.made(["host-one"]), screen = await f.show(accountId);
  press(screen, "Войти");
  await signIn(screen, "anna");
  press(screen, "Подключить и на Server");
  await screen.findByRole("heading", { name: "Server" });
  expect(await machine(screen, "Server").findByRole("button", { name: "Войти" })).toBeTruthy();
  expect(f.pool[accountId]!.enabled).toEqual(["host-one"]);
});

const good = { email: "anna@example.com", login: "ok", exit: "ok", models: "ok", hooks: "ok", at: 0, seen: "anna@example.com" } as const;
type Machine = AgyAccountView["machines"][number];
it.each<[string, Partial<Machine>, string | null]>([
  ["everything is fine", {}, null],
  ["nobody signed in", { state: "empty", accepted: false, check: null }, "Войти"],
  ["the sign-in has ended", { state: "sign-in-needed", check: { ...good, login: "sign-in-needed", models: "sign-in-needed" } }, "Войти снова"],
  // Broken off between the check and the switch.
  ["the check was good but did not switch it on", { accepted: false }, null],
  ["hooks are missing", { check: { ...good, hooks: "hooks-missing" } }, "Починить"],
  ["the profile is broken", { state: "broken" }, "Починить"],
  // Neither a repair nor a sign-in helps against a silent exit.
  ["the exit is silent", { state: "sign-in-needed", check: { ...good, exit: "exit-unavailable" } }, null],
])("the card offers one button at most when %s", async (_name, change, button) => {
  const account: AgyAccountView = { accountId: "account-one", exit: { id: "exit-one", label: "Exit one" },
    machines: [{ hostId: "host-one", state: "signed-in", accepted: true, check: good, conflict: null, ...change }] };
  const status: AgyStatus = { machines: [{ hostId: "host-one", name: "Laptop", state: "ready", client: "ok" }], exits: [], accounts: [account] };
  const ui = render(<AgyMachines status={status} account={account} rpc={{} as AgyConnectionRpc} refresh={async () => {}} time={() => "12:00"} signIn={() => {}} />);
  expect(ui.getAllByRole("button").map(({ textContent }) => textContent)).toEqual([...button === null ? [] : [button], "Проверить"]);
  expect(agyConnectionState(account, status)).toBe(button !== null || /silent|did not switch/.test(_name) ? "attention" : "good");
});

it("checks and repairs from the card, only by button", async () => {
  const f = await setup(), accountId = await f.made(["host-one"]);
  Object.assign(f.machines["host-one"]!.accounts[accountId]!, { state: "signed-in", email: "anna@example.com" });
  f.machines["host-one"]!.wrong = { hooks: "hooks-missing" };
  const screen = await f.show(accountId, true);
  await act(async () => {});
  expect(f.rpc.check).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Проверить", description: "" }));
  expect(await screen.findByText("Хуки: не хватает")).toBeTruthy();
  press(screen, "Починить");
  expect(await screen.findByText("Хуки: на месте")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Починить" })).toBeNull();
  expect(f.pool[accountId]!.enabled).toEqual(["host-one"]);
});

it.each<[string, Partial<AgyStatus["machines"][number]>, Partial<Machine>, string]>([
  ["has lost the command", { state: "missing", client: null }, { state: null }, "attention"],
  ["has a client that Google did not sign", { client: "client-unsigned" }, {}, "attention"],
  ["has lost the client", { client: "client-missing" }, {}, "attention"],
  ["has a renewed client", { client: "client-changed" }, {}, "good"],
  ["is asleep", { state: "silent", client: null }, { state: null }, "quiet"],
])("the line of the block tells that a machine %s", (_name, host, machine, expected) => {
  const at = (hostId: string, change: Partial<Machine> = {}): Machine => ({ hostId, state: "signed-in", accepted: true, check: good, conflict: null, ...change });
  const account: AgyAccountView = { accountId: "account-one", exit: { id: "exit-one", label: "Exit one" }, machines: [at("host-one", machine), at("host-two")] };
  const status = (change: Partial<AgyStatus["machines"][number]>): AgyStatus => ({ exits: [], accounts: [account], machines: [
    { hostId: "host-one", name: "Laptop", state: "ready", client: "ok", ...host }, { hostId: "host-two", name: "Server", state: "ready", client: "ok", ...change }] });
  expect(agyConnectionState(account, status({}))).toBe(expected);
  // A fault of one machine goes before the silence of another.
  if (expected === "attention") expect(agyConnectionState(account, status({ state: "silent", client: null }))).toBe("attention");
});

it("a sleeping machine is named without an alarm", () => {
  const ui = render(<AgyMachinesBlock state="quiet" content="machines" />);
  expect(ui.container.querySelector("summary")!.textContent).toBe("Подключение по машинам машина не отвечает");
  expect(ui.container.querySelector("details")!.open).toBe(false);
});

it("opens the block for a fault and leaves it open after the repair", async () => {
  const ui = render(<AgyMachinesBlock state="good" content="machines" />), block = () => ui.container.querySelector("details")!;
  expect(block().open).toBe(false);
  ui.rerender(<AgyMachinesBlock state="attention" content="machines" />);
  expect(block().open).toBe(true);
  ui.rerender(<AgyMachinesBlock state="good" content="machines" />);
  expect(block().open).toBe(true);
  expect(block().textContent).toContain("всё в порядке");
});

it("only checks an account connected the old way and offers no second machine", async () => {
  const f = await setup({ machines: { "host-one": { accounts: { "account-old": { state: "legacy", exit: "exit-one", email: "old@example.com" } } } } });
  f.pool["account-old"] = { hostIds: ["host-one"], label: "old@example.com", email: "old@example.com", enabled: ["host-one"] };
  const card = await f.show("account-old", true);
  expect(card.getByText("Подключён по-старому. Здесь его можно только проверить.")).toBeTruthy();
  expect(card.getAllByRole("button").map(({ textContent }) => textContent)).toEqual(["Проверить"]);
  const dialog = await f.show("account-old");
  expect(dialog.queryByRole("button", { name: /Войти|Подключить/ })).toBeNull();
});

it("warns about a renewed client and about one that Google did not sign", async () => {
  const f = await setup({ machines: { "host-one": { client: "client-changed" }, "host-two": { client: "client-unsigned" } } });
  const screen = await f.show(await f.made(), true);
  expect(machine(screen, "Laptop").getByRole("status").textContent).toBe("Клиент Antigravity на этой машине обновился. Чаты работают.");
  expect(machine(screen, "Server").getByRole("status").textContent).toMatch(/не подписан Google/);
});
