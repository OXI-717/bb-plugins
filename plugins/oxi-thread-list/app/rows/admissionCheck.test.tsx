// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import { actionContext, actionData, makeSidebarEnvironment, makeSidebarThread, sdkResult } from "../model/fixtures.js";

const app = await loadPluginApp(() => import("../../app.js"));
const { admissionLabel } = await import("./actionNames.js");
const { experimental_useAppPanel, useBbNavigate, useSdk } = await import("@get-bb/plugin-sdk/app");
const action = app.threadActions.find(a => a.id === "check-executor-admission")!;
const Report = app.appOverlays.find(o => o.id === "executor-admission")!.component;
const tuple = { threadId: "thread-a", projectId: "project-a", hostId: "host-a" };
const row = makeSidebarThread({
  id: tuple.threadId, projectId: tuple.projectId, providerId: "acp-agy",
  host: { id: tuple.hostId, name: "Machine" }, environment: makeSidebarEnvironment(),
});
const current = {
  ...row, environmentId: row.environment!.id, deletedAt: null, visibility: "visible",
  environment: { id: row.environment!.id, projectId: tuple.projectId, hostId: tuple.hostId },
};
afterEach(() => {
  const close = screen.queryByText("Закрыть");
  if (close) fireEvent.click(close);
  cleanup();
});
function renderCheck(lookup: unknown, checked?: unknown, latest: Record<string, unknown> = current, sidebar = row) {
  const calls = vi.fn<(method: string, input: unknown) => void>();
  const get = vi.fn(sdkResult(latest));
  function Probe() {
    const data = action.useData!(actionData([{ ...row, environment: null }]));
    const item = action.item({ data, thread: { ...row, environment: null },
      sdk: useSdk(), navigate: useBbNavigate(), ...actionContext(experimental_useAppPanel()) });
    return <><Report />{item && <button onClick={() => void item.run({ requestRename() {} })}>{item.label}</button>}</>;
  }
  renderSlot({ component: Probe }, {}, { sidebarThreads: { threads: [sidebar] }, sdk: {
    threads: { get },
    plugins: { callRpc: async ({ pluginId, method, input, outputSchema }) => {
      expect(pluginId).toBe("account-pool-balanced");
      calls(method, input);
      return outputSchema.parse(method === "native.threadRecovery" ? lookup : checked);
    } },
  } });
  return { calls, get };
}

it.each([
  ["absent", /Состояние процесса неизвестно/], ["active", /допуск активен/],
  ["ambiguous", /однозначно/], ["uncertain", /идентификатор/], ["bad", /Не удалось/],
] as const)("shows %s lookup without a follow-up", async (state, message) => {
  const { calls } = renderCheck({ state });
  expect(calls).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(admissionLabel));
  await screen.findByText(message);
  expect(calls.mock.calls).toEqual([["native.threadRecovery", tuple]]);
});

it.each([
  ["released", /освободил допуск/], ["kept", /Проверка не подтвердила освобождение выбранного допуска/],
  ["absent", /Состояние процесса неизвестно/], ["bad", /Не удалось/],
] as const)("reports %s after checking the exact uncertain lease", async (state, message) => {
  const leaseId = "11111111-2222-4333-8444-555555555555";
  const { calls, get } = renderCheck({ state: "uncertain", leaseId }, { state });
  const button = screen.getByText(admissionLabel);
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByText(message);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith({ threadId: tuple.threadId, include: "environment", signal: expect.anything() });
  expect(calls.mock.calls).toEqual([["native.threadRecovery", tuple], ["native.checkThreadStopped", { ...tuple, leaseId }]]);
});

it.each([
  { id: "other-thread" }, { projectId: "other-project" }, { providerId: "codex" },
  { environmentId: "other-env" }, { environment: { ...current.environment, hostId: "other-host" } },
  { visibility: "hidden" }, { deletedAt: 1 }, { archivedAt: 1 },
])("rejects a stale action for %j", async change => {
  const { calls } = renderCheck({}, undefined, { ...current, ...change });
  fireEvent.click(screen.getByText(admissionLabel));
  await screen.findByText(/Данные треда изменились/);
  expect(calls).not.toHaveBeenCalled();
});

it.each([{ providerId: "acp-other" }, { host: null }, { environment: null }, { isHidden: true }, { archivedAt: 1 }])(
  "hides the action for %j", change => {
    const { get } = renderCheck({}, undefined, current, { ...row, ...change });
    expect(screen.queryByText(admissionLabel)).toBeNull();
    expect(get).not.toHaveBeenCalled();
  },
);


it("contains SDK errors without displaying raw diagnostics", async () => {
  const { get, calls } = renderCheck({});
  get.mockRejectedValueOnce(new Error("internal diagnostic"));
  fireEvent.click(screen.getByText(admissionLabel));
  await screen.findByText(/Не удалось получить результат/);
  expect(screen.queryByText(/internal diagnostic/)).toBeNull();
  expect(calls).not.toHaveBeenCalled();
});
