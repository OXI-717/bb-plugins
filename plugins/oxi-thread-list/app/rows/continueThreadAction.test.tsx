// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import { Toaster, toast } from "sonner";
import { actionContext, actionData, makeSidebarThread, sdkResult } from "../model/fixtures.js";
import { copy } from "../copy.js";
import type { ThreadHealthReason } from "./threadHealth.js";

const app = await loadPluginApp(() => import("../../app.js"));
const { experimental_useAppPanel, useBbNavigate, useSdk } = await import("@get-bb/plugin-sdk/app");
const { makeContinueAction } = await import("./continueThreadAction.js");
const registrations = app.threadActions.filter(({ title }) => title === "Continue thread");
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const stopped = { type: "system/thread/interrupted", data: { reason: "manual-stop" } };
type SidebarThread = ReturnType<typeof makeSidebarThread>;
function renderActions(
  id: string,
  reason: ThreadHealthReason,
  status: SidebarThread["status"] = reason === "error" ? "error" : "idle",
) {
  const thread = makeSidebarThread({ id, status, runtimeStatus: status, environment: null });
  const current = {
    ...thread, id, visibility: "visible", deletedAt: null, queuedMessageCount: 0,
    runtime: { displayStatus: status },
  };
  const get = vi.fn(sdkResult(current));
  const retry = vi.fn(sdkResult({ delivery: "sent", ok: true }));
  const send = vi.fn(sdkResult({ delivery: "sent", ok: true }));
  const list = vi.fn(sdkResult([stopped]));

  function Probe() {
    const sdk = useSdk();
    const navigate = useBbNavigate();
    const experimental_panel = experimental_useAppPanel();
    const target = { ...thread, environment: null };
    const sidebar = makeContinueAction(sdk, target, reason, copy.ru);
    const header = registrations.find(({ placement }) => placement === "header")!.item({
      sdk, navigate, ...actionContext(experimental_panel), thread: target, data: { reasons: new Map([[id, reason]]), language: "ru" },
    });
    return <>
      {sidebar && <button onClick={() => void sidebar.run()}>{sidebar.label}</button>}
      {header && <button onClick={() => void header.run({ requestRename() {} })}>{header.label}</button>}
    </>;
  }
  renderSlot({ component: Probe }, {}, { sdk: { threads: { get, retry, send, events: { list } } } });
  return { current, get, retry, send, list };
}

it("retries a failed thread only once across them", async () => {
  const { get, retry, send, list } = renderActions("failed", "error");
  const [sidebar, header] = screen.getAllByRole("button", { name: "Продолжить" });
  fireEvent.click(sidebar);
  fireEvent.click(header);
  await waitFor(() => expect(retry).toHaveBeenCalledWith({ threadId: "failed" }));
  fireEvent.click(sidebar);
  expect(get).toHaveBeenCalledTimes(1);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
});

it("checks the latest idle boundary before starting a manually stopped thread", async () => {
  const { list, send, retry } = renderActions("stopped", "manual-stop");
  list.mockImplementationOnce(sdkResult([{ type: "turn/started" }]));
  const [, header] = screen.getAllByRole("button");
  fireEvent.click(header);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(header);
  await waitFor(() => expect(send).toHaveBeenCalledWith({
    threadId: "stopped", mode: "start", input: [{ type: "text", text: "Продолжаем", mentions: [] }],
  }));
  expect(retry).not.toHaveBeenCalled();
});

it.each([
  { status: "active", runtime: { displayStatus: "active" } },
  { archivedAt: 1 }, { deletedAt: 1 }, { visibility: "hidden" }, { queuedMessageCount: 1 },
])("rejects a stale click after the thread changes to %j", async (change) => {
  const { current, get, retry, send } = renderActions("changed", "error");
  get.mockImplementationOnce(sdkResult({ ...current, ...change }));
  fireEvent.click(screen.getAllByRole("button")[0]);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  expect(retry).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each([["idle", null], ["active", "manual-stop"]] as const)("hides both actions for %s", (status, reason) => {
  renderActions("healthy", reason, status);
  expect(screen.queryAllByRole("button")).toHaveLength(0);
});

it("reports an offline machine, a failed dispatch, and a queued offline retry", async () => {
  const showError = vi.spyOn(toast, "error").mockReturnValue("notification");
  const { current, get, retry } = renderActions("offline", "error");
  get.mockImplementationOnce(sdkResult({ ...current, runtime: { displayStatus: "waiting-for-host" } }));
  const [button] = screen.getAllByRole("button");
  fireEvent.click(button);
  await waitFor(() => expect(showError).toHaveBeenCalledWith("Машина недоступна. Попробуйте позже."));
  expect(retry).not.toHaveBeenCalled();

  retry.mockRejectedValueOnce(new Error("unavailable"));
  fireEvent.click(button);
  await waitFor(() => expect(showError).toHaveBeenCalledWith(expect.stringMatching(/Не удалось продолжить/)));

  retry.mockImplementationOnce(sdkResult({ delivery: "queued", waitingOn: { kind: "host-offline" } }));
  fireEvent.click(button);
  await waitFor(() => expect(showError).toHaveBeenCalledWith(expect.stringMatching(/поставлено в очередь/)));
});

it("derives the native actions from the SDK's visible threads and stop boundary", async () => {
  const threads = [
    makeSidebarThread({ id: "failed", status: "error", runtimeStatus: "error" }),
    makeSidebarThread({ id: "manual" }),
    makeSidebarThread({ id: "ordinary" }),
    makeSidebarThread({ id: "busy", status: "active", runtimeStatus: "active" }),
  ];
  const list = vi.fn(({ threadId }: { threadId: string }) =>
    sdkResult(threadId === "manual" ? [stopped] : [])(),
  );
  function Probe() {
    const data = registrations[0].useData!(actionData(threads.map(thread => ({ ...thread, environment: null }))));
    const sdk = useSdk();
    const navigate = useBbNavigate();
    const experimental_panel = experimental_useAppPanel();
    return threads.map((thread) => {
      const action = registrations[0].item({
        thread: { ...thread, environment: null }, data, sdk, navigate, ...actionContext(experimental_panel),
      });
      return action && <button key={thread.id}>{action.label} {thread.id}</button>;
    });
  }
  renderSlot({ component: Probe }, {}, { sidebarThreads: { threads }, sdk: { threads: { events: { list } } } });
  await screen.findByText("Продолжить manual");
  expect(screen.getAllByRole("button").map((button) => button.textContent))
    .toEqual(["Продолжить failed", "Продолжить manual"]);
});

it("displays the header failure in the host toaster without mounting the session tree", async () => {
  render(<Toaster theme="light" />);
  const { get } = renderActions("unavailable", "error");
  get.mockRejectedValueOnce(new Error("unavailable"));
  fireEvent.click(screen.getAllByRole("button", { name: "Продолжить" })[1]);
  const message = await screen.findByText(/Не удалось продолжить тред/);
  expect(message.closest("[data-sonner-toast]")?.getAttribute("data-type")).toBe("error");
});

it("shows one Continue item when the host folds header actions into the thread menu", async () => {
  const { experimental_ThreadActionsMenu: Menu } = await import("@get-bb/plugin-sdk/app");
  const thread = { ...makeSidebarThread({ status: "error" }), environment: null };
  type Entry = import("@get-bb/plugin-sdk/app").PluginThreadActionEntry;
  let menuEntries: Entry[] = [];
  function Header() {
    const common = {
      thread, data: { reasons: new Map([[thread.id, "error"]]), language: "ru" }, sdk: useSdk(),
      navigate: useBbNavigate(), ...actionContext(experimental_useAppPanel()),
    };
    const inline = [];
    menuEntries = [];
    for (const registration of registrations) {
      const action = registration.item(common);
      if (!action) continue;
      const key = "test/" + registration.id;
      const entry = {
        key, pluginId: "test", group: registration.group,
        action: { ...action, run: async () => { await action.run({ requestRename() {} }); } },
      };
      if (registration.placement === "header") inline.push(entry);
      else menuEntries.push(entry);
    }
    return <Menu thread={thread} inline={inline} trigger={(props) => <button {...props}>Actions</button>} />;
  }
  renderSlot({ component: Header }, {}, { threadActions: () => menuEntries });
  fireEvent.click(screen.getByRole("button", { name: "Actions" }));
  expect(screen.getAllByRole("menuitem", { name: "Продолжить" })).toHaveLength(1);
});
