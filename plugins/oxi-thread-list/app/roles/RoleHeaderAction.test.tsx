// @vitest-environment jsdom

import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { resetRolesSyncForTest } from "./roles-sync.js";
import {
  isRolePromptPending,
  ROLE_PROMPTS,
  setRolePromptClockForTest,
} from "./rolePrompt.js";

const app = await loadPluginApp(() => import("../../app"));
const registration = app.threadHeaderActions.find(
  (action) => action.id === "conductor",
);
if (!registration) throw new Error("role header action not registered");
const HeaderAction = registration.component;

type Roles = Record<string, "conductor" | "orchestrator">;

function serverRpc(initial: Roles, options: { failSet?: () => boolean } = {}) {
  let roles: Roles = { ...initial };
  return {
    listRoles: () => ({ roles, threadIds: Object.keys(roles).sort() }),
    setRole: (input: { threadId: string; role: string }) => {
      if (options.failSet?.()) throw new Error("offline");
      const next = { ...roles };
      delete next[input.threadId];
      if (input.role !== "none") next[input.threadId] = input.role as Roles[string];
      roles = next;
      return { threadId: input.threadId, role: input.role, roles };
    },
  };
}

function threadState(threadId: string, change: Record<string, unknown> = {}) {
  return {
    id: threadId,
    status: "idle",
    runtime: { displayStatus: "idle" },
    deletedAt: null,
    archivedAt: null,
    visibility: "visible",
    queuedMessageCount: 0,
    ...change,
  };
}

function trigger(threadId: string) {
  const button = document.querySelector<HTMLButtonElement>(
    `[data-test-thread="${threadId}"] button`,
  );
  if (!button) throw new Error(`no role menu for ${threadId}`);
  return button;
}

async function openMenu(threadId: string) {
  fireEvent.keyDown(trigger(threadId), { key: "Enter" });
  return screen.findByRole("menu");
}

function renderHeaders(
  rpc: ReturnType<typeof serverRpc>,
  sdk: { get?: ReturnType<typeof vi.fn>; send?: ReturnType<typeof vi.fn> } = {},
) {
  const get = sdk.get ?? vi.fn(async ({ threadId }: { threadId: string }) => threadState(threadId));
  const send = sdk.send ?? vi.fn(async () => ({ delivery: "sent" }));
  const slot = renderSlot(
    {
      component: () => (
        <>
          <span data-test-thread="thr_cond_1">
            <HeaderAction threadId="thr_cond_1" projectId="proj_a" isCompactViewport={false} />
          </span>
          <span data-test-thread="thr_regular_2">
            <HeaderAction threadId="thr_regular_2" projectId="proj_a" isCompactViewport={false} />
          </span>
        </>
      ),
    },
    {},
    {
      rpc: rpc as never,
      pluginId: "oxi-thread-list",
      sdk: { threads: { get, send } } as never,
    },
  );
  return { slot, get, send };
}

const setRoleCalls = (slot: ReturnType<typeof renderSlot>) =>
  slot.inspection.rpcCalls
    .filter((call) => call.method === "setRole")
    .map((call) => call.input as { threadId: string; role: string; origin: string });

// Unsigned sends never run out of time unless a test expires them.
const expire = vi.fn((_ms: number) => new Promise<void>(() => {}));

beforeEach(() => {
  expire.mockReset().mockImplementation(() => new Promise<void>(() => {}));
  setRolePromptClockForTest({ expire });
});

afterEach(() => {
  cleanup();
  resetRolesSyncForTest();
  setRolePromptClockForTest(null);
  vi.restoreAllMocks();
});

describe("thread role header menu", () => {
  it("registers under the stable conductor id with an English title for the plugin page", () => {
    expect(registration.title).toBe("Thread role");
  });

  it("shows each role on a compact 28px trigger from one list call", async () => {
    const { slot } = renderHeaders(serverRpc({ thr_cond_1: "conductor" }));
    await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));
    expect(trigger("thr_cond_1").getAttribute("aria-label")).toBe("Роль треда: Дирижёр");
    expect(trigger("thr_cond_1").dataset.threadRole).toBe("conductor");
    expect(trigger("thr_cond_1").dataset.conductor).toBe("true");
    expect(trigger("thr_cond_1").textContent).toContain("Дирижёр");
    expect(trigger("thr_regular_2").getAttribute("aria-label")).toBe("Роль треда: Обычная");
    expect(trigger("thr_regular_2").dataset.threadRole).toBe("none");
    expect(trigger("thr_regular_2").textContent).toContain("Роль");
    expect(trigger("thr_cond_1").className).toContain("session-tree-role-toggle");
    expect(
      slot.inspection.rpcCalls.filter((call) => call.method === "listRoles"),
    ).toHaveLength(1);
  });

  it("renders compact icon-only triggers on narrow viewports while keeping aria-label and menu", async () => {
    const rpc = serverRpc({ thr_cond_1: "conductor" });
    const get = vi.fn(async ({ threadId }: { threadId: string }) => threadState(threadId));
    const send = vi.fn(async () => ({ delivery: "sent" }));
    renderSlot(
      {
        component: () => (
          <>
            <span data-test-thread="thr_cond_1">
              <HeaderAction threadId="thr_cond_1" projectId="proj_a" isCompactViewport />
            </span>
            <span data-test-thread="thr_regular_2">
              <HeaderAction threadId="thr_regular_2" projectId="proj_a" isCompactViewport />
            </span>
          </>
        ),
      },
      {},
      {
        rpc: rpc as never,
        pluginId: "oxi-thread-list",
        sdk: { threads: { get, send } } as never,
      },
    );
    await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));
    expect(trigger("thr_cond_1").dataset.compact).toBe("true");
    expect(trigger("thr_cond_1").getAttribute("aria-label")).toBe("Роль треда: Дирижёр");
    expect(trigger("thr_cond_1").textContent?.trim()).toBe("");
    expect(trigger("thr_regular_2").dataset.compact).toBe("true");
    expect(trigger("thr_regular_2").getAttribute("aria-label")).toBe("Роль треда: Обычная");
    expect(trigger("thr_regular_2").textContent?.trim()).toBe("");
    fireEvent.click(trigger("thr_regular_2"));
    const sheet = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(sheet.textContent).toContain("Дирижёр");
      expect(sheet.textContent).toContain("Оркестратор");
      expect(sheet.textContent).toContain("Обычная");
    });
  });

  it("switches none, orchestrator and conductor without sending anything", async () => {
    const { slot, send, get } = renderHeaders(serverRpc({}));
    await waitFor(() => expect(trigger("thr_regular_2").disabled).toBe(false));

    for (const [label, role] of [
      ["Оркестратор", "orchestrator"],
      ["Дирижёр", "conductor"],
      ["Обычная", "none"],
    ] as const) {
      const menu = await openMenu("thr_regular_2");
      const item = Array.from(menu.querySelectorAll('[role="menuitemradio"]')).find(
        (candidate) => candidate.textContent?.includes(label),
      )!;
      fireEvent.click(item);
      // Optimistic: the trigger follows before the server answers.
      await waitFor(() => expect(trigger("thr_regular_2").dataset.threadRole).toBe(role));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
    await waitFor(() => expect(setRoleCalls(slot)).toHaveLength(3));
    expect(setRoleCalls(slot).map(({ threadId, role }) => [threadId, role])).toEqual([
      ["thr_regular_2", "orchestrator"],
      ["thr_regular_2", "conductor"],
      ["thr_regular_2", "none"],
    ]);
    for (const call of setRoleCalls(slot)) expect(call.origin).toMatch(/^[0-9a-f]{32}\.\d+$/);
    expect(send).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it("marks the current role as checked and offers its prompt below a separator", async () => {
    renderHeaders(serverRpc({ thr_cond_1: "orchestrator" }));
    await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));
    const menu = await openMenu("thr_cond_1");
    const radios = Array.from(menu.querySelectorAll('[role="menuitemradio"]'));
    expect(radios.map((item) => item.textContent?.replace("✓", ""))).toEqual([
      "Обычная",
      "Оркестратор",
      "Дирижёр",
    ]);
    expect(radios.map((item) => item.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    expect(menu.querySelector('[role="separator"]')).not.toBeNull();
    expect(screen.getByRole("menuitem", { name: /Отправить промпт роли/ })).toBeDefined();
  });

  it("sends the role's prompt once on an explicit click and confirms it", async () => {
    const success = vi.spyOn(toast, "success").mockImplementation(() => "");
    let finish!: (value: unknown) => void;
    const send = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    const { slot, get } = renderHeaders(serverRpc({ thr_cond_1: "conductor" }), { send });
    await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));

    await openMenu("thr_cond_1");
    fireEvent.click(screen.getByRole("menuitem", { name: /Отправить промпт роли/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    // A second click while the first is in flight sends nothing more.
    await openMenu("thr_cond_1");
    const busyItem = screen.getByRole("menuitem", { name: /Отправляем промпт/ });
    expect(busyItem.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(busyItem);
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => finish({ delivery: "sent" }));
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith("Промпт роли «Дирижёр» отправлен."),
    );
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "thr_cond_1", signal: expect.any(AbortSignal) }),
    );
    expect(send).toHaveBeenCalledWith({
      threadId: "thr_cond_1",
      mode: "start",
      input: [{ type: "text", text: ROLE_PROMPTS.conductor, mentions: [] }],
    });
    // The role was already set: nothing is rewritten.
    expect(setRoleCalls(slot)).toEqual([]);
  });

  it("locks role changes while the role prompt is being sent", async () => {
    vi.spyOn(toast, "success").mockImplementation(() => "");
    let finish!: (value: unknown) => void;
    const send = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    const { slot } = renderHeaders(serverRpc({}), { send });
    await waitFor(() => expect(trigger("thr_regular_2").disabled).toBe(false));
    await openMenu("thr_regular_2");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Назначить Оркестратором и отправить промпт" }),
    );
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(isRolePromptPending("thr_regular_2")).toBe(true);
    expect(setRoleCalls(slot).map(({ role }) => role)).toEqual(["orchestrator"]);

    // Reopened mid-send: every role is locked and choosing one changes nothing.
    // A failed check must still settle the send so later tests are not blocked.
    try {
      await assertLocked();
    } catch (failure) {
      await act(async () => finish({ delivery: "sent" }));
      throw failure;
    }
    async function assertLocked() {
    const menu = await openMenu("thr_regular_2");
    const radios = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
    expect(radios).toHaveLength(3);
    for (const radio of radios) expect(radio.getAttribute("aria-disabled")).toBe("true");
    for (const radio of radios) fireEvent.click(radio);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(setRoleCalls(slot).map(({ role }) => role)).toEqual(["orchestrator"]);
    expect(trigger("thr_regular_2").dataset.threadRole).toBe("orchestrator");
    }

    // The send settles: roles can change again.
    await act(async () => finish({ delivery: "sent" }));
    await waitFor(() => expect(isRolePromptPending("thr_regular_2")).toBe(false));
    const unlocked = await openMenu("thr_regular_2");
    const conductor = Array.from(
      unlocked.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((item) => item.textContent?.includes("Дирижёр"))!;
    expect(conductor.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(conductor);
    await waitFor(() =>
      expect(setRoleCalls(slot).map(({ role }) => role)).toEqual(["orchestrator", "conductor"]),
    );
  });

  it("assigns the role and sends its prompt in one click from a regular thread", async () => {
    vi.spyOn(toast, "success").mockImplementation(() => "");
    const { slot, send } = renderHeaders(serverRpc({}));
    await waitFor(() => expect(trigger("thr_regular_2").disabled).toBe(false));
    await openMenu("thr_regular_2");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Назначить Оркестратором и отправить промпт" }),
    );
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(setRoleCalls(slot).map(({ role }) => role)).toEqual(["orchestrator"]);
    expect(trigger("thr_regular_2").dataset.threadRole).toBe("orchestrator");
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "start",
        input: [{ type: "text", text: ROLE_PROMPTS.orchestrator, mentions: [] }],
      }),
    );
  });

  it("refuses archived, deleted, offline and running threads without sending", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    const cases = [
      [{ archivedAt: 1 }, "Тред архивирован или удалён. Промпт не отправлен."],
      [{ deletedAt: 1 }, "Тред архивирован или удалён. Промпт не отправлен."],
      [
        { runtime: { displayStatus: "waiting-for-host" } },
        "Машина недоступна. Промпт не отправлен, попробуйте позже.",
      ],
      [
        { status: "active", runtime: { displayStatus: "active" } },
        "Тред сейчас работает. Дождитесь окончания хода и повторите.",
      ],
    ] as const;
    for (const [change, message] of cases) {
      error.mockClear();
      const get = vi.fn(async ({ threadId }: { threadId: string }) =>
        threadState(threadId, change),
      );
      const { send, slot } = renderHeaders(serverRpc({}), { get });
      await waitFor(() => expect(trigger("thr_regular_2").disabled).toBe(false));
      await openMenu("thr_regular_2");
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Назначить Дирижёром и отправить промпт" }),
      );
      await waitFor(() => expect(error).toHaveBeenCalledWith(message));
      expect(send).not.toHaveBeenCalled();
      // Nothing is assigned either when the prompt cannot go out.
      expect(setRoleCalls(slot)).toEqual([]);
      cleanup();
      resetRolesSyncForTest();
    }
  });

  it("warns when the send is not confirmed within 15 seconds and on a failed send", async () => {
    const warning = vi.spyOn(toast, "warning").mockImplementation(() => "");
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    expire.mockImplementation(async () => undefined);
    const hanging = vi.fn(() => new Promise(() => {}));
    renderHeaders(serverRpc({ thr_cond_1: "orchestrator" }), { send: hanging });
    await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));
    await openMenu("thr_cond_1");
    fireEvent.click(screen.getByRole("menuitem", { name: /Отправить промпт роли/ }));
    await waitFor(() =>
      expect(warning).toHaveBeenCalledWith(
        "Отправка промпта роли «Оркестратор» не подтвердилась вовремя. Проверьте тред, прежде чем повторять.",
      ),
    );
    expect(expire).toHaveBeenCalledWith(15_000);
    expect(hanging).toHaveBeenCalledTimes(1);
    cleanup();
    resetRolesSyncForTest();

    expire.mockImplementation(() => new Promise<void>(() => {}));
    const failing = vi.fn(async () => {
      throw new Error("rejected");
    });
    renderHeaders(serverRpc({ thr_cond_1: "orchestrator" }), { send: failing });
    await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));
    await openMenu("thr_cond_1");
    fireEvent.click(screen.getByRole("menuitem", { name: /Отправить промпт роли/ }));
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("Не удалось отправить промпт роли. Повторите попытку."),
    );
  });

  it("does not send when saving the role fails, and shows the error", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    const { send } = renderHeaders(serverRpc({}, { failSet: () => true }));
    await waitFor(() => expect(trigger("thr_regular_2").disabled).toBe(false));
    await openMenu("thr_regular_2");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Назначить Дирижёром и отправить промпт" }),
    );
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("Не удалось сохранить роль. Промпт не отправлен."),
    );
    expect(send).not.toHaveBeenCalled();
    expect(trigger("thr_regular_2").dataset.threadRole).toBe("none");
    expect(trigger("thr_regular_2").hasAttribute("data-error")).toBe(true);
  });

  it("bounds a stalled role save to 15 seconds and never sends after it", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "");
    let release!: () => void;
    const expired = new Promise<void>((resolve) => (release = resolve));
    expire.mockImplementation(() => expired);
    let finishSave!: (value: unknown) => void;
    const rpc = serverRpc({});
    const stalled = {
      ...rpc,
      setRole: (input: { threadId: string; role: string }) =>
        new Promise((resolve) => (finishSave = () => resolve(rpc.setRole(input)))),
    };
    const { send } = renderHeaders(stalled as never);
    await waitFor(() => expect(trigger("thr_regular_2").disabled).toBe(false));
    await openMenu("thr_regular_2");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Назначить Дирижёром и отправить промпт" }),
    );
    await waitFor(() => expect(expire).toHaveBeenCalledWith(15_000));
    await act(async () => release());
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        "Сохранение роли не подтвердилось вовремя. Промпт не отправлен, проверьте роль и повторите.",
      ),
    );
    // The send guard is released; the unconfirmed role still cannot be prompted.
    expect(isRolePromptPending("thr_regular_2")).toBe(false);
    await openMenu("thr_regular_2");
    expect(
      screen.getByRole("menuitem", { name: /Сохраняем роль/ }).getAttribute("aria-disabled"),
    ).toBe("true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // A late answer to the save never turns into a send, and frees the action.
    await act(async () => finishSave(undefined));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(send).not.toHaveBeenCalled();
    await openMenu("thr_regular_2");
    expect(
      screen.getByRole("menuitem", { name: /Отправить промпт роли/ }).getAttribute("aria-disabled"),
    ).not.toBe("true");
  });

  it("keeps the prompt action disabled until a chosen role is saved", async () => {
    vi.spyOn(toast, "success").mockImplementation(() => "");
    const rpc = serverRpc({});
    const saves: (() => void)[] = [];
    const slow = {
      ...rpc,
      setRole: (input: { threadId: string; role: string }) =>
        new Promise((resolve) => saves.push(() => resolve(rpc.setRole(input)))),
    };
    const { send } = renderHeaders(slow as never);
    await waitFor(() => expect(trigger("thr_regular_2").disabled).toBe(false));
    const menu = await openMenu("thr_regular_2");
    fireEvent.click(
      Array.from(menu.querySelectorAll('[role="menuitemradio"]')).find((item) =>
        item.textContent?.includes("Оркестратор"),
      )!,
    );
    await waitFor(() => expect(trigger("thr_regular_2").dataset.threadRole).toBe("orchestrator"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // Reopened before the save finished: the optimistic role must not be prompted.
    await openMenu("thr_regular_2");
    const pending = screen.getByRole("menuitem", { name: /промпт/i });
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(pending);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    await act(async () => saves[0]!());
    await openMenu("thr_regular_2");
    const ready = screen.getByRole("menuitem", { name: /Отправить промпт роли/ });
    expect(ready.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(ready);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });

  it("rolls back and shows the error when saving a role fails", async () => {
    renderHeaders(serverRpc({}, { failSet: () => true }));
    await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));
    const menu = await openMenu("thr_cond_1");
    fireEvent.click(
      Array.from(menu.querySelectorAll('[role="menuitemradio"]')).find((item) =>
        item.textContent?.includes("Оркестратор"),
      )!,
    );
    await waitFor(() => expect(trigger("thr_cond_1").hasAttribute("data-error")).toBe(true));
    expect(trigger("thr_cond_1").dataset.threadRole).toBe("none");
    expect(trigger("thr_cond_1").title).toMatch(/Не удалось сохранить/);
    expect(trigger("thr_cond_1").textContent).toContain("⚠");
  });

  it("follows realtime changes from the CLI or another window", async () => {
    const { slot } = renderHeaders(serverRpc({}));
    await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));
    await act(() =>
      slot.behavior.emitRealtime("thread-roles", {
        roles: { thr_cond_1: "conductor", thr_regular_2: "orchestrator" },
        origin: null,
      }),
    );
    expect(trigger("thr_cond_1").dataset.threadRole).toBe("conductor");
    expect(trigger("thr_regular_2").dataset.threadRole).toBe("orchestrator");
    await act(() => slot.behavior.emitRealtime("thread-roles", { roles: "broken" }));
    expect(trigger("thr_cond_1").dataset.threadRole).toBe("conductor");
    // The legacy conductor channel is for older windows; this one ignores it.
    await act(() =>
      slot.behavior.emitRealtime("conductors", { threadIds: [], origin: null }),
    );
    expect(trigger("thr_cond_1").dataset.threadRole).toBe("conductor");
    await act(() =>
      slot.behavior.emitRealtime("thread-roles", { roles: {}, origin: "elsewhere" }),
    );
    expect(trigger("thr_cond_1").dataset.threadRole).toBe("none");
    expect(
      slot.inspection.rpcCalls.filter((call) => call.method === "listRoles"),
    ).toHaveLength(1);
  });
});

describe("thread role menu on a compact viewport", () => {
  it("opens as a sheet with the same roles and prompt action", async () => {
    vi.spyOn(toast, "success").mockImplementation(() => "");
    const rpc = serverRpc({ thr_cond_1: "conductor" });
    const send = vi.fn(async () => ({ delivery: "sent" }));
    const get = vi.fn(async ({ threadId }: { threadId: string }) => threadState(threadId));
    const slot = renderSlot(
      {
        component: () => (
          <span data-test-thread="thr_cond_1">
            <HeaderAction threadId="thr_cond_1" projectId="proj_a" isCompactViewport />
          </span>
        ),
      },
      {},
      { rpc: rpc as never, pluginId: "oxi-thread-list", sdk: { threads: { get, send } } as never },
    );
    await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));
    fireEvent.click(trigger("thr_cond_1"));
    const orchestrator = await screen.findByRole("menuitemradio", { name: /Оркестратор/ });
    expect(screen.getByRole("menuitemradio", { name: /Дирижёр/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(orchestrator);
    await waitFor(() => expect(trigger("thr_cond_1").dataset.threadRole).toBe("orchestrator"));
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(trigger("thr_cond_1"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Отправить промпт роли/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(
      slot.inspection.rpcCalls.filter((call) => call.method === "setRole"),
    ).toHaveLength(1);
  });
});

describe("thread role list loading", () => {
  it("retries a failed first load and then enables the menu", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let calls = 0;
      const rpc = serverRpc({ thr_cond_1: "orchestrator" });
      renderHeaders({
        ...rpc,
        listRoles: () => {
          calls += 1;
          if (calls === 1) throw new Error("offline");
          return rpc.listRoles();
        },
      });
      await waitFor(() => expect(calls).toBe(1));
      expect(trigger("thr_cond_1").disabled).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(4_500));
      await waitFor(() => expect(trigger("thr_cond_1").disabled).toBe(false));
      expect(trigger("thr_cond_1").dataset.threadRole).toBe("orchestrator");
    } finally {
      vi.useRealTimers();
    }
  });
});
