// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GoogleUltraSection, type GoogleUltraRpc } from "./google-ultra-section";
import type { GoogleUltraInfo } from "./src/google-ultra-wire.js";
import { saveUiLanguage } from "./ui-language";

const DAY = 24 * 60 * 60_000, ID = "11111111-1111-4111-8111-111111111111", LINK = "https://accounts.google.com/o/oauth2/v2/auth?state=s";
const ADDRESS = "http://127.0.0.1:41234/oauth2callback?state=s&code=one-time";
const signedIn = (email: string | null = "someone@gmail.com", age = DAY): GoogleUltraInfo => ({ login: { email, at: Date.now() - age }, projects: ["proj_a"] });

function setup(info: GoogleUltraInfo | null | undefined, more: Partial<GoogleUltraRpc> = {}) {
  const machines = info === undefined ? [] : [{ hostId: "host_one", name: "Server", info }];
  const rpc = {
    status: vi.fn(async () => ({ unanswered: false, machines })),
    projects: vi.fn(async () => [{ id: "proj_b", name: "Beta" }, { id: "proj_a", name: "Alpha" }]),
    start: vi.fn(async () => ({ state: "started" as const, loginId: ID, authorizeUrl: LINK, takes: "address" as const, expiresAt: Date.now() + 600_000 })),
    progress: vi.fn(async () => ({ state: "waiting" as const })),
    submit: vi.fn(async () => { machines[0]!.info = signedIn("someone@gmail.com", 0); return { state: "complete" as const }; }),
    cancel: vi.fn(async () => null),
    setProject: vi.fn(async ({ projectId, enabled }: { projectId: string; enabled: boolean }) => {
      const now = machines[0]!.info!;
      machines[0]!.info = { ...now, projects: enabled ? [...now.projects!, projectId] : now.projects!.filter(id => id !== projectId) };
      return { state: "done" as const };
    }),
    logout: vi.fn(async () => { machines[0]!.info = { ...machines[0]!.info!, login: null }; return { state: "done" as const }; }),
    ...more,
  } satisfies GoogleUltraRpc;
  const ui = render(<GoogleUltraSection rpc={rpc} time={at => `T${Math.round((at - Date.now()) / DAY)}`} link={url => <a href={url}>Google</a>} />);
  return { ui, rpc, machines };
}
const openLogin = async (ui: ReturnType<typeof render>, name = "Войти") => {
  fireEvent.click(await ui.findByRole("button", { name }));
  return within(await ui.findByRole("dialog"));
};
beforeEach(() => { saveUiLanguage("ru"); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("shows nothing where the launcher is not installed", async () => {
  const { ui, rpc } = setup(undefined);
  await waitFor(() => expect(rpc.status).toHaveBeenCalled());
  await act(async () => {});
  expect(ui.container.innerHTML).toBe("");
});

it("asks a machine that was silent at first again, seldom and not for ever", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const silent = { unanswered: true, machines: [] }, status = vi.fn<GoogleUltraRpc["status"]>(async () => ({ ...silent }));
  const { ui } = setup(undefined, { status });
  const pass = (minutes: number) => act(async () => { await vi.advanceTimersByTimeAsync(minutes * 60_000); });
  // React sets the next timer when an `act` ends.
  await pass(0);
  await pass(0.9);
  expect(status).toHaveBeenCalledTimes(1);
  await pass(0.2);
  expect(status).toHaveBeenCalledTimes(2);
  for (const minutes of [6, 16, 60]) await pass(minutes);
  expect(status).toHaveBeenCalledTimes(4);
  expect(ui.container.innerHTML).toBe("");
  cleanup();
  const later = setup(undefined, { status: vi.fn<GoogleUltraRpc["status"]>().mockResolvedValueOnce(silent)
    .mockResolvedValue({ unanswered: false, machines: [{ hostId: "host_one", name: "Server", info: { login: null, projects: [] } }] }) });
  await pass(0);
  await pass(1.1);
  expect(later.ui.getByRole("status").textContent).toBe("Не подключён");
});

it("says before the first sign-in which account Google expects and what is missing", async () => {
  const { ui } = setup({ login: null, projects: [] });
  expect((await ui.findByRole("status")).textContent).toBe("Не подключён");
  expect(ui.getByText("Google обещает пилот для личных аккаунтов @gmail.com с подпиской Ultra. С другим адресом Google может отказать.")).toBeTruthy();
  expect(ui.getByText("Включите хотя бы один проект, без этого модель не запустится.")).toBeTruthy();
  expect(ui.queryByRole("button", { name: "Выйти на этой машине" })).toBeNull();
});

it.each([
  [signedIn(), "Подключён до T6"], [signedIn("someone@gmail.com", 8 * DAY), "Нужен новый вход: прошлый действовал до T-1"],
  [{ login: { email: null, at: null }, projects: [] }, "Подключён, дата входа неизвестна"],
])("tells the state of a sign-in (%#)", async (info, text) => {
  expect((await setup(info).ui.findByRole("status")).textContent).toBe(text);
});

it("only warns about an address on another domain", async () => {
  const { ui } = setup(signedIn("someone@example.com"));
  expect((await ui.findByRole("status")).textContent).toBe("Подключён до T6");
  expect(ui.getByText("Адрес не @gmail.com: Google может отклонить запросы.")).toBeTruthy();
  expect(ui.queryByRole("alert")).toBeNull();
  cleanup();
  const good = setup(signedIn());
  await good.ui.findByRole("status");
  expect(good.ui.queryByText(/Адрес не @gmail/)).toBeNull();
});

it("signs in and shows the result without a reload", async () => {
  const { ui, rpc } = setup({ login: null, projects: [] });
  const dialog = await openLogin(ui);
  expect((await dialog.findByRole("link", { name: "Google" })).getAttribute("href")).toBe(LINK);
  const field = dialog.getByLabelText(/Вставьте адрес страницы, которая открылась после входа/) as HTMLInputElement;
  // The address holds a one-time code: neither shown nor remembered by the browser.
  expect([field.type, field.autocomplete]).toEqual(["password", "off"]);
  expect(dialog.getByText(/Эта страница не загрузится, так и должно быть/)).toBeTruthy();
  const finish = dialog.getByRole("button", { name: "Завершить вход" }) as HTMLButtonElement;
  expect(finish.disabled).toBe(true);
  fireEvent.change(field, { target: { value: ` ${ADDRESS} ` } });
  fireEvent.click(finish);
  expect(field.value).toBe("");
  await dialog.findByText("Вход выполнен");
  expect(rpc.submit).toHaveBeenCalledWith({ hostId: "host_one", loginId: ID, pasted: ADDRESS });
  expect(dialog.getByText("someone@gmail.com · Подключён до T7")).toBeTruthy();
  expect(dialog.getByText("В новом чате разрешённого проекта выберите «Google AI Ultra · Direct».")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Готово" }));
  await waitFor(() => expect(ui.queryByRole("dialog")).toBeNull());
  expect(ui.getByRole("status").textContent).toBe("Подключён до T7");
  // There is nothing left to cancel.
  expect(rpc.cancel).not.toHaveBeenCalled();
});

it("keeps the sign-in after a foreign address, and starts anew after a refusal of Google", async () => {
  const submit = vi.fn<GoogleUltraRpc["submit"]>().mockResolvedValueOnce({ state: "refused", reason: "other-login" })
    .mockResolvedValueOnce({ state: "failed", reason: "account-not-allowed" });
  const { ui, rpc } = setup({ login: null, projects: [] }, { submit });
  const dialog = await openLogin(ui), field = await dialog.findByLabelText(/Вставьте адрес/);
  fireEvent.change(field, { target: { value: ADDRESS } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect((await dialog.findByRole("alert")).textContent).toContain("Это адрес от другого входа");
  fireEvent.change(field, { target: { value: ADDRESS } });
  expect(dialog.queryByRole("alert")).toBeNull();
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(dialog.getByRole("alert").textContent).toContain("Вход отклонён: Google не пускает этот аккаунт"));
  expect(rpc.start).toHaveBeenCalledTimes(1);
  // One click: the next link is there at once.
  fireEvent.click(dialog.getByRole("button", { name: "Войти другим аккаунтом" }));
  await dialog.findByRole("link", { name: "Google" });
  expect(rpc.start).toHaveBeenCalledTimes(2);
});

it("closing the window ends the sign-in, also one whose link is still being prepared", async () => {
  const { ui, rpc } = setup({ login: null, projects: [] });
  let dialog = await openLogin(ui);
  await dialog.findByRole("link", { name: "Google" });
  fireEvent.click(dialog.getByRole("button", { name: "Отмена" }));
  await waitFor(() => expect(rpc.cancel).toHaveBeenCalledWith({ hostId: "host_one", loginId: ID }));
  cleanup();
  let give = (_: Awaited<ReturnType<GoogleUltraRpc["start"]>>) => {};
  const slow = setup({ login: null, projects: [] }, { start: () => new Promise(resolve => { give = resolve; }) });
  dialog = await openLogin(slow.ui);
  expect(dialog.getByText("Готовлю ссылку, это займёт до 15 секунд…")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Отмена" }));
  await waitFor(() => expect(slow.ui.queryByRole("dialog")).toBeNull());
  expect(slow.rpc.cancel).not.toHaveBeenCalled();
  await act(async () => give({ state: "started", loginId: ID, authorizeUrl: LINK, takes: "address" as const, expiresAt: Date.now() + 600_000 }));
  expect(slow.rpc.cancel).toHaveBeenCalledWith({ hostId: "host_one", loginId: ID });
});

it("notices by itself that the sign-in ended", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const progress = vi.fn<GoogleUltraRpc["progress"]>().mockRejectedValueOnce(new Error("away")).mockResolvedValueOnce({ state: "waiting" }).mockResolvedValue({ state: "failed", reason: "expired" });
  const { ui, rpc } = setup({ login: null, projects: [] }, { progress });
  const dialog = await openLogin(ui);
  await dialog.findByRole("link", { name: "Google" });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect((await dialog.findByRole("alert")).textContent).toContain("прошло 10 минут");
  expect(progress).toHaveBeenCalledTimes(3);
  expect(rpc.cancel).not.toHaveBeenCalled();
});

it("allows and forbids projects one by one", async () => {
  const { ui, rpc } = setup(signedIn());
  fireEvent.click(await ui.findByRole("button", { name: "Разрешённые проекты: 1" }));
  const beta = await ui.findByRole("switch", { name: "Разрешить Google AI Ultra в проекте Beta" });
  expect(ui.getAllByRole("switch").map(item => item.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  // The warning stands next to the switches, and there is no switch for all of them.
  expect(ui.getByText(/Google может просматривать запросы и код и обучать на них модели/)).toBeTruthy();
  expect(ui.queryByRole("button", { name: /все/i })).toBeNull();
  fireEvent.click(beta);
  await ui.findByRole("button", { name: "Разрешённые проекты: 2" });
  expect(rpc.setProject).toHaveBeenCalledWith({ hostId: "host_one", projectId: "proj_b", enabled: true });
  await waitFor(() => expect((beta as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(ui.getByRole("switch", { name: "Разрешить Google AI Ultra в проекте Alpha" }));
  await ui.findByRole("button", { name: "Разрешённые проекты: 1" });
  expect(rpc.setProject).toHaveBeenLastCalledWith({ hostId: "host_one", projectId: "proj_a", enabled: false });
});

it("tells the next step only when it leads somewhere", async () => {
  const step = "В новом чате разрешённого проекта выберите «Google AI Ultra · Direct».";
  for (const [info, shown] of [[signedIn(), true], [{ ...signedIn(), projects: [] }, false], [signedIn("someone@gmail.com", 8 * DAY), false],
    [{ login: null, projects: ["proj_a"] }, false], [{ ...signedIn(), projects: null }, false]] as const) {
    const { ui } = setup(info as GoogleUltraInfo);
    await ui.findByRole("status");
    expect(ui.queryByText(step) !== null).toBe(shown);
    cleanup();
  }
});

it("shows an allowed project that BB no longer has, and a refused change", async () => {
  const { ui } = setup({ ...signedIn(), projects: ["proj_gone"] }, { setProject: async () => ({ state: "refused", code: "project-unknown" }) });
  fireEvent.click(await ui.findByRole("button", { name: "Разрешённые проекты: 1" }));
  expect(await ui.findByText("Проекта нет в BB: proj_gone")).toBeTruthy();
  fireEvent.click(ui.getByRole("switch", { name: "Разрешить Google AI Ultra в проекте Alpha" }));
  expect((await ui.findByRole("alert")).textContent).toBe("Не удалось сохранить. Показано то, что сейчас действует.");
});

it("does not offer to change a damaged list", async () => {
  const { ui } = setup({ login: null, projects: null });
  expect((await ui.findByRole("alert")).textContent).toContain("Список проектов на этой машине повреждён");
  expect(ui.queryByRole("button", { name: /Разрешённые проекты/ })).toBeNull();
});

it("signs out after a question and says when it failed", async () => {
  const logout = vi.fn<GoogleUltraRpc["logout"]>().mockResolvedValueOnce({ state: "refused", code: "logout-failed" });
  const { ui, rpc, machines } = setup(signedIn(), { logout });
  logout.mockImplementationOnce(async () => { machines[0]!.info = { login: null, projects: ["proj_a"] }; return { state: "done" }; });
  fireEvent.click(await ui.findByRole("button", { name: "Выйти на этой машине" }));
  const dialog = within(await ui.findByRole("dialog"));
  expect(rpc.logout).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Выйти" }));
  expect((await dialog.findByRole("alert")).textContent).toBe("Выйти не удалось, вход остался. Повторите.");
  fireEvent.click(dialog.getByRole("button", { name: "Выйти" }));
  await waitFor(() => expect(ui.queryByRole("dialog")).toBeNull());
  expect(ui.getByRole("status").textContent).toBe("Не подключён");
});

it("offers a choice of machines and tells a silent one", async () => {
  const { ui, rpc, machines } = setup({ login: null, projects: [] });
  machines.push({ hostId: "host_two", name: "Laptop", info: null });
  fireEvent.change(await ui.findByLabelText("Машина"), { target: { value: "host_two" } });
  expect(ui.getByRole("status").textContent).toContain("Laptop сейчас не отвечает");
  fireEvent.click(ui.getByRole("button", { name: "Повторить" }));
  await waitFor(() => expect(rpc.status).toHaveBeenCalledTimes(2));
});

it("speaks English", async () => {
  saveUiLanguage("en");
  const { ui } = setup(signedIn("someone@example.com"));
  const dialog = await openLogin(ui, "Sign in again");
  await dialog.findByRole("link", { name: "Google" });
  expect(document.body.textContent).not.toMatch(/[а-яё]/i);
});
