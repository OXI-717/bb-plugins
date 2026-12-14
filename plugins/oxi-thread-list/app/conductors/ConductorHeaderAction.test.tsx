// @vitest-environment jsdom

import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { resetConductorsSyncForTest } from "./conductors-sync.js";

const app = await loadPluginApp(() => import("../../app"));
const registration = app.threadHeaderActions.find(
  (action) => action.id === "conductor",
);
if (!registration) throw new Error("conductor header action not registered");
const HeaderAction = registration.component;

function serverRpc(initial: string[], options: { failSet?: () => boolean } = {}) {
  let ids = [...initial];
  return {
    listConductors: () => ({ threadIds: ids }),
    setConductor: (input: { threadId: string; conductor: boolean }) => {
      if (options.failSet?.()) throw new Error("offline");
      ids = input.conductor
        ? [...new Set([...ids, input.threadId])].sort()
        : ids.filter((id) => id !== input.threadId);
      return { threadId: input.threadId, conductor: input.conductor, threadIds: ids };
    },
  };
}

function toggle(threadId: string) {
  const button = document.querySelector<HTMLButtonElement>(
    `[data-test-thread="${threadId}"] button`,
  );
  if (!button) throw new Error(`no toggle for ${threadId}`);
  return button;
}

function renderHeaders(rpc: ReturnType<typeof serverRpc>) {
  const slot = renderSlot(
    {
      component: () => (
        <>
          <span data-test-thread="thr_cond_1">
            <HeaderAction threadId="thr_cond_1" projectId="proj_a" isCompactViewport={false} />
          </span>
          <span data-test-thread="thr_regular_2">
            <HeaderAction threadId="thr_regular_2" projectId="proj_a" isCompactViewport />
          </span>
        </>
      ),
    },
    {},
    { rpc: rpc as never, pluginId: "oxi-thread-list" },
  );
  return slot;
}

afterEach(() => {
  cleanup();
  resetConductorsSyncForTest();
});

describe("conductor header toggle", () => {
  it("registers under the conductor id with the Russian label", () => {
    expect(registration.title).toBe("Дирижёр");
  });

  it("loads the shared list once and toggles the mark both ways in one click", async () => {
    const slot = renderHeaders(serverRpc(["thr_cond_1"]));
    await waitFor(() => expect(toggle("thr_cond_1").disabled).toBe(false));
    expect(toggle("thr_cond_1").getAttribute("aria-pressed")).toBe("true");
    expect(toggle("thr_regular_2").getAttribute("aria-pressed")).toBe("false");
    expect(toggle("thr_cond_1").getAttribute("aria-label")).toBe("Дирижёр");
    expect(
      slot.inspection.rpcCalls.filter((call) => call.method === "listConductors"),
    ).toHaveLength(1);

    fireEvent.click(toggle("thr_regular_2"));
    // Optimistic: pressed before the server answers.
    expect(toggle("thr_regular_2").getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(toggle("thr_regular_2").disabled).toBe(false));
    expect(toggle("thr_regular_2").getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(toggle("thr_regular_2"));
    await waitFor(() =>
      expect(toggle("thr_regular_2").getAttribute("aria-pressed")).toBe("false"),
    );
    await waitFor(() => expect(toggle("thr_regular_2").disabled).toBe(false));

    const sets = slot.inspection.rpcCalls.filter(
      (call) => call.method === "setConductor",
    );
    expect(sets.map((call) => call.input)).toEqual([
      expect.objectContaining({ threadId: "thr_regular_2", conductor: true }),
      expect.objectContaining({ threadId: "thr_regular_2", conductor: false }),
    ]);
    for (const call of sets) {
      expect((call.input as { origin: string }).origin).toMatch(/^[0-9a-f]{32}\.\d+$/);
    }
    expect(
      slot.inspection.rpcCalls.filter((call) => call.method === "listConductors"),
    ).toHaveLength(1);
  });

  it("rolls back and shows the error when saving fails", async () => {
    renderHeaders(serverRpc([], { failSet: () => true }));
    await waitFor(() => expect(toggle("thr_cond_1").disabled).toBe(false));
    fireEvent.click(toggle("thr_cond_1"));
    await waitFor(() =>
      expect(toggle("thr_cond_1").hasAttribute("data-error")).toBe(true),
    );
    expect(toggle("thr_cond_1").getAttribute("aria-pressed")).toBe("false");
    expect(toggle("thr_cond_1").title).toMatch(/Не удалось сохранить/);
  });

  it("follows realtime changes from the CLI or another window", async () => {
    const slot = renderHeaders(serverRpc([]));
    await waitFor(() => expect(toggle("thr_cond_1").disabled).toBe(false));
    await slot.behavior.emitRealtime("conductors", {
      threadIds: ["thr_cond_1", "thr_regular_2"],
      origin: null,
    });
    expect(toggle("thr_cond_1").getAttribute("aria-pressed")).toBe("true");
    expect(toggle("thr_regular_2").getAttribute("aria-pressed")).toBe("true");
    await slot.behavior.emitRealtime("conductors", { threadIds: "broken" });
    expect(toggle("thr_cond_1").getAttribute("aria-pressed")).toBe("true");
    await act(() =>
      slot.behavior.emitRealtime("conductors", { threadIds: [], origin: "elsewhere" }),
    );
    expect(toggle("thr_cond_1").getAttribute("aria-pressed")).toBe("false");
    expect(
      slot.inspection.rpcCalls.filter((call) => call.method === "listConductors"),
    ).toHaveLength(1);
  });
});

describe("conductor list loading", () => {
  it("retries a failed first load and then enables the toggle", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let calls = 0;
      const rpc = serverRpc(["thr_cond_1"]);
      renderHeaders({
        ...rpc,
        listConductors: () => {
          calls += 1;
          if (calls === 1) throw new Error("offline");
          return rpc.listConductors();
        },
      });
      await waitFor(() => expect(calls).toBe(1));
      expect(toggle("thr_cond_1").disabled).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(4_500));
      await waitFor(() => expect(toggle("thr_cond_1").disabled).toBe(false));
      expect(toggle("thr_cond_1").getAttribute("aria-pressed")).toBe("true");
    } finally {
      vi.useRealTimers();
    }
  });
});
