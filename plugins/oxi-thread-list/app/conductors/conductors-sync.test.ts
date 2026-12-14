import { afterEach, describe, expect, it } from "vitest";
import {
  applyConductorsSignal,
  conductorsStore,
  isConductorAtom,
  resetConductorsSyncForTest,
  setConductor,
  setConductorsForTest,
  type ConductorsRpc,
} from "./conductors-sync.js";

type SetInput = { threadId: string; conductor: boolean; origin: string };

function deferredRpc() {
  const calls: { input: SetInput; resolve(threadIds: string[]): void }[] = [];
  const rpc = {
    call(method: string, input: unknown) {
      if (method !== "setConductor") return Promise.resolve({ threadIds: [] });
      return new Promise((resolve) => {
        const set = input as SetInput;
        calls.push({
          input: set,
          resolve: (threadIds) =>
            resolve({ threadId: set.threadId, conductor: set.conductor, threadIds }),
        });
      });
    },
  } as ConductorsRpc;
  return { rpc, calls };
}

const marked = (threadId: string) =>
  conductorsStore.get(isConductorAtom(threadId));

afterEach(() => resetConductorsSyncForTest());

describe("conductor write ordering", () => {
  it("keeps a newer unmark that arrives after this write's own signal", async () => {
    setConductorsForTest([]);
    const { rpc, calls } = deferredRpc();
    const write = setConductor(rpc, "thr_cond_1", true);
    expect(marked("thr_cond_1")).toBe(true);
    const [call] = calls;
    applyConductorsSignal({ threadIds: ["thr_cond_1"], origin: call!.input.origin });
    applyConductorsSignal({ threadIds: [], origin: null });
    call!.resolve(["thr_cond_1"]);
    await write;
    expect(marked("thr_cond_1")).toBe(false);
  });

  it("applies the write over older signals that arrive before its own", async () => {
    setConductorsForTest([]);
    const { rpc, calls } = deferredRpc();
    const write = setConductor(rpc, "thr_cond_1", true);
    applyConductorsSignal({ threadIds: ["thr_regular_2"], origin: null });
    calls[0]!.resolve(["thr_cond_1", "thr_regular_2"]);
    await write;
    expect(marked("thr_cond_1")).toBe(true);
    expect(marked("thr_regular_2")).toBe(true);
  });

  it("gives each request its own origin so concurrent writes are told apart", async () => {
    setConductorsForTest([]);
    const { rpc, calls } = deferredRpc();
    const first = setConductor(rpc, "thr_cond_1", true);
    const second = setConductor(rpc, "thr_cond_2", true);
    expect(calls[0]!.input.origin).not.toBe(calls[1]!.input.origin);
    applyConductorsSignal({ threadIds: ["thr_cond_1"], origin: calls[0]!.input.origin });
    applyConductorsSignal({
      threadIds: ["thr_cond_1", "thr_cond_2"],
      origin: calls[1]!.input.origin,
    });
    applyConductorsSignal({ threadIds: ["thr_cond_2"], origin: null });
    calls[0]!.resolve(["thr_cond_1"]);
    calls[1]!.resolve(["thr_cond_1", "thr_cond_2"]);
    await Promise.all([first, second]);
    expect(marked("thr_cond_1")).toBe(false);
    expect(marked("thr_cond_2")).toBe(true);
  });
});
