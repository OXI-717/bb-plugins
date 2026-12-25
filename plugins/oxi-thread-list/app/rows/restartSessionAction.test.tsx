// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { actionContext, actionData, makeSidebarThread, sdkResult } from "../model/fixtures.js";

const app = await loadPluginApp(() => import("../../app.js"));
const { experimental_useAppPanel, useBbNavigate, useSdk } = await import("@get-bb/plugin-sdk/app");
const {
  recoveryPrompt, restartSession, setRestartClockForTest, SETTLE_POLL_MS, SETTLE_TIMEOUT_MS,
} = await import("./restartSessionAction.js");
const action = app.threadActions.find(a => a.id === "restart-session")!;
const Dialog = app.appOverlays.find(o => o.id === "restart-session")!.component;
const label = "Перезапустить сессию";

let clock = 0;
const sleep = vi.fn(async (ms: number) => { clock += ms; });
// Unsigned calls never run out of time unless a test expires them.
const expire = vi.fn((_ms: number) => new Promise<void>(() => {}));
beforeEach(() => {
  clock = 0;
  sleep.mockClear();
  expire.mockReset().mockImplementation(() => new Promise<void>(() => {}));
  setRestartClockForTest({ now: () => clock, sleep, expire });
});
afterEach(() => {
  const cancel = screen.queryByRole("button", { name: "Отмена" });
  if (cancel && !cancel.hasAttribute("disabled")) fireEvent.click(cancel);
  cleanup();
  setRestartClockForTest(null);
  vi.restoreAllMocks();
});

type Row = ReturnType<typeof makeSidebarThread>;
function state(row: Row, status: string, runtime = status, change: Record<string, unknown> = {}) {
  return {
    ...row, status, runtime: { displayStatus: runtime }, deletedAt: null, archivedAt: null,
    visibility: "visible", queuedMessageCount: 0, ...change,
  };
}

function renderAction(id: string, options: { sidebar?: Partial<Row>; target?: Record<string, unknown> } = {}) {
  const row = makeSidebarThread({ id, title: "Synthetic task", status: "active", runtimeStatus: "active", ...options.sidebar });
  const target = { ...row, environment: null, ...options.target };
  const get = vi.fn(sdkResult(state(row, "active")));
  const stop = vi.fn(sdkResult({ ok: true }));
  const clearContext = vi.fn(sdkResult({ ok: true }));
  const send = vi.fn(sdkResult({ delivery: "sent", ok: true }));
  function Probe() {
    const data = action.useData!(actionData([target]));
    const item = action.item({
      data, thread: target, sdk: useSdk(), navigate: useBbNavigate(), ...actionContext(experimental_useAppPanel()),
    });
    return <>
      <Dialog />
      {item && <button data-menu-item disabled={item.disabled} onClick={() => void item.run({ requestRename() {} })}>
        {item.label}
      </button>}
    </>;
  }
  renderSlot({ component: Probe }, {}, {
    sidebarThreads: { threads: [row] },
    sdk: { threads: { get, stop, clearContext, send } },
  });
  return { row, get, stop, clearContext, send };
}

const menuItem = () => screen.getByText(label, { selector: "[data-menu-item]" });
const confirmButton = () => screen.getByRole("button", { name: label });
function openDialog() {
  fireEvent.click(menuItem());
  return screen.getByRole("dialog");
}

it("registers one menu action, which BB shows in row, context, compact and header menus", () => {
  expect(app.threadActions.filter(a => a.id === "restart-session")).toHaveLength(1);
  expect(action.placement ?? "menu").toBe("menu");
  expect(action.title).toBe("Restart session");
  renderAction("thr_visible");
  expect(menuItem()).toBeTruthy();
});

it.each([
  ["an archived target", { target: { archivedAt: 1 } }],
  ["an archived sidebar row", { sidebar: { archivedAt: 1 } }],
  ["a hidden sidebar row", { sidebar: { isHidden: true } }],
] as const)("hides the action for %s", (_name, options) => {
  renderAction("thr_hidden", options);
  expect(screen.queryByText(label)).toBeNull();
});

it("asks for confirmation with the preservation guarantee and recovery unchecked", () => {
  const { stop, get } = renderAction("thr_confirm");
  const dialog = openDialog();
  expect(dialog.textContent).toMatch(/остановлен и выгружен/);
  expect(dialog.textContent).toMatch(/контекст модели очищен на этом же треде/);
  expect(dialog.textContent).toMatch(/Дочерние треды, история переписки и привязки сохранятся/);
  expect(dialog.textContent).toContain("Synthetic task");
  const recover = screen.getByRole("checkbox", { name: /Сразу попросить восстановить контекст/ });
  expect(recover.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(get).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
});

it("stops, waits for idle within the bound, clears context and reports success", async () => {
  const success = vi.spyOn(toast, "success").mockReturnValue("toast");
  const { row, get, stop, clearContext, send } = renderAction("thr_chain");
  get.mockImplementationOnce(sdkResult(state(row, "active")))
    .mockImplementationOnce(sdkResult(state(row, "stopping")))
    .mockImplementationOnce(sdkResult(state(row, "active", "stopping")))
    .mockImplementation(sdkResult(state(row, "idle")));
  openDialog();
  fireEvent.click(confirmButton());
  await waitFor(() => expect(success).toHaveBeenCalledWith("Сессия перезапущена, контекст очищен."));
  expect(stop).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledWith({ threadId: "thr_chain", signal: expect.any(AbortSignal) });
  expect(get).toHaveBeenCalledTimes(4);
  expect(sleep).toHaveBeenCalledTimes(2);
  expect(sleep).toHaveBeenCalledWith(SETTLE_POLL_MS);
  expect(clearContext).toHaveBeenCalledWith({ threadId: "thr_chain", signal: expect.any(AbortSignal) });
  expect(stop.mock.invocationCallOrder[0]).toBeLessThan(clearContext.mock.invocationCallOrder[0]);
  expect(send).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("also stops an idle thread, which releases its loaded runtime, before clearing", async () => {
  const { row, get, stop, clearContext } = renderAction("thr_idle");
  get.mockImplementation(sdkResult(state(row, "error")));
  await expect(restartSession(useSdkFor(get, stop, clearContext), row.id, { recover: false }))
    .resolves.toEqual({ ok: true, recovery: "skipped" });
  expect(stop).toHaveBeenCalledTimes(1);
  expect(clearContext).toHaveBeenCalledTimes(1);
  expect(sleep).not.toHaveBeenCalled();
});

it("sends the recovery prompt after clearing when the owner opts in", async () => {
  const success = vi.spyOn(toast, "success").mockReturnValue("toast");
  const { row, get, clearContext, send } = renderAction("thr_recover");
  get.mockImplementationOnce(sdkResult(state(row, "active"))).mockImplementation(sdkResult(state(row, "idle")));
  openDialog();
  fireEvent.click(screen.getByRole("checkbox", { name: /Сразу попросить/ }));
  fireEvent.click(confirmButton());
  await waitFor(() => expect(send).toHaveBeenCalledWith({
    threadId: "thr_recover", mode: "start", input: [{ type: "text", text: recoveryPrompt, mentions: [] }],
  }));
  expect(clearContext.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
  await waitFor(() => expect(success).toHaveBeenCalledWith(expect.stringMatching(/восстановить контекст/)));
});

it("ignores a second restart of the same thread while one is running", async () => {
  const { row, get, stop, clearContext } = renderAction("thr_double");
  let release!: () => void;
  stop.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ ok: true } as never); }));
  get.mockImplementationOnce(sdkResult(state(row, "active"))).mockImplementation(sdkResult(state(row, "idle")));
  openDialog();
  fireEvent.click(confirmButton());
  await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));

  expect(screen.getByRole("button", { name: "Перезапускаем…" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Отмена" }).hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();
  await waitFor(() => expect(menuItem().hasAttribute("disabled")).toBe(true));
  await expect(restartSession(useSdkFor(get, stop, clearContext), row.id, { recover: false }))
    .resolves.toEqual({ ok: false, reason: "busy" });

  release();
  await waitFor(() => expect(clearContext).toHaveBeenCalledTimes(1));
  expect(stop).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(menuItem().hasAttribute("disabled")).toBe(false));
});

it.each([
  ["an offline machine", { initial: "waiting-for-host" }, "Машина недоступна. Попробуйте позже.", 0],
  ["an archived thread", { archivedAt: 5 }, "Тред архивирован или удалён. Перезапуск отменён.", 0],
  ["a deleted thread", { deletedAt: 5 }, "Тред архивирован или удалён. Перезапуск отменён.", 0],
] as const)("refuses %s before stopping", async (_name, change, message, stops) => {
  const error = vi.spyOn(toast, "error").mockReturnValue("toast");
  const { row, get, stop, clearContext } = renderAction("thr_refuse");
  const { initial, ...rest } = { initial: "active", ...change };
  get.mockImplementation(sdkResult(state(row, "active", initial, rest)));
  openDialog();
  fireEvent.click(confirmButton());
  await waitFor(() => expect(error).toHaveBeenCalledWith(message));
  expect(stop).toHaveBeenCalledTimes(stops);
  expect(clearContext).not.toHaveBeenCalled();
});

it("reports a failed stop and does not clear context", async () => {
  const error = vi.spyOn(toast, "error").mockReturnValue("toast");
  const { stop, clearContext } = renderAction("thr_stop_fail");
  stop.mockRejectedValueOnce(new Error("internal diagnostic"));
  openDialog();
  fireEvent.click(confirmButton());
  await waitFor(() => expect(error).toHaveBeenCalledWith("Не удалось остановить сессию. Контекст не очищен."));
  expect(clearContext).not.toHaveBeenCalled();
  expect(screen.queryByText(/internal diagnostic/)).toBeNull();
});

it("gives up after the settle deadline without clearing context blindly", async () => {
  const error = vi.spyOn(toast, "error").mockReturnValue("toast");
  const { row, get, stop, clearContext } = renderAction("thr_stuck");
  get.mockImplementation(sdkResult(state(row, "stopping")));
  openDialog();
  fireEvent.click(confirmButton());
  await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/не остановилась вовремя/)));
  expect(stop).toHaveBeenCalledTimes(1);
  expect(clearContext).not.toHaveBeenCalled();
  expect(clock).toBeGreaterThanOrEqual(SETTLE_TIMEOUT_MS);
  expect(sleep.mock.calls.length).toBe(Math.ceil(SETTLE_TIMEOUT_MS / SETTLE_POLL_MS));
});

it("reports a machine that goes offline while the stop settles", async () => {
  const { row, get, stop, clearContext } = renderAction("thr_offline_later");
  get.mockImplementationOnce(sdkResult(state(row, "active")))
    .mockImplementation(sdkResult(state(row, "stopping", "waiting-for-host")));
  await expect(restartSession(useSdkFor(get, stop, clearContext), row.id, { recover: false }))
    .resolves.toEqual({ ok: false, reason: "host-offline" });
  expect(clearContext).not.toHaveBeenCalled();
});

it("reports a failed clear and releases the pending guard", async () => {
  const error = vi.spyOn(toast, "error").mockReturnValue("toast");
  const { row, get, stop, clearContext, send } = renderAction("thr_clear_fail");
  get.mockImplementation(sdkResult(state(row, "idle")));
  clearContext.mockRejectedValueOnce(new Error("conflict"));
  openDialog();
  fireEvent.click(screen.getByRole("checkbox", { name: /Сразу попросить/ }));
  fireEvent.click(confirmButton());
  await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/очистить контекст не удалось/)));
  expect(send).not.toHaveBeenCalled();
  await waitFor(() => expect(menuItem().hasAttribute("disabled")).toBe(false));
  await expect(restartSession(useSdkFor(get, stop, clearContext), row.id, { recover: false }))
    .resolves.toEqual({ ok: true, recovery: "skipped" });
});

it("reports a read failure and a failed recovery prompt distinctly", async () => {
  const error = vi.spyOn(toast, "error").mockReturnValue("toast");
  const warning = vi.spyOn(toast, "warning").mockReturnValue("toast");
  const { row, get, stop, clearContext, send } = renderAction("thr_partial");
  get.mockRejectedValueOnce(new Error("offline"));
  openDialog();
  fireEvent.click(confirmButton());
  await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/Не удалось проверить состояние треда/)));
  expect(stop).not.toHaveBeenCalled();

  get.mockImplementation(sdkResult(state(row, "idle")));
  send.mockRejectedValueOnce(new Error("refused"));
  openDialog();
  fireEvent.click(screen.getByRole("checkbox", { name: /Сразу попросить/ }));
  fireEvent.click(confirmButton());
  await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringMatching(/восстановления отправить не удалось/)));
  expect(clearContext).toHaveBeenCalledTimes(1);
});

it("releases the dialog when the recovery prompt never answers", async () => {
  const warning = vi.spyOn(toast, "warning").mockReturnValue("toast");
  const { row, get, send } = renderAction("thr_stalled_send");
  get.mockImplementation(sdkResult(state(row, "idle")));
  send.mockImplementation(() => new Promise(() => {}));
  expire.mockImplementation(async () => {});
  openDialog();
  fireEvent.click(screen.getByRole("checkbox", { name: /Сразу попросить/ }));
  fireEvent.click(confirmButton());
  await waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringMatching(/не подтвердилась вовремя/)));
  expect(send).toHaveBeenCalledTimes(1);
  expect(expire).toHaveBeenCalledWith(15_000);
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(menuItem().hasAttribute("disabled")).toBe(false));
});

type Mock = ReturnType<typeof vi.fn>;
function useSdkFor(get: Mock, stop: Mock, clearContext: Mock) {
  return { threads: { get, stop, clearContext, send: vi.fn() } } as never;
}
