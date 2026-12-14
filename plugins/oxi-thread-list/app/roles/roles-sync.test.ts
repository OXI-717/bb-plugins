import { afterEach, describe, expect, it } from "vitest";
import type { ThreadRole } from "../../shared/thread-roles.js";
import {
  applyRolesSignal,
  isRoleSavePending,
  resetRolesSyncForTest,
  roleSavePendingAtom,
  rolesStore,
  setRolesForTest,
  setThreadRole,
  threadRoleAtom,
  type RolesRpc,
} from "./roles-sync.js";

type SetInput = { threadId: string; role: ThreadRole; origin: string };

function deferredRpc() {
  const calls: {
    input: SetInput;
    resolve(roles: Record<string, string>): void;
    reject(error: Error): void;
  }[] = [];
  const rpc = {
    call(method: string, input: unknown) {
      if (method !== "setRole") return Promise.resolve({ roles: {}, threadIds: [] });
      return new Promise((resolve, reject) => {
        const set = input as SetInput;
        calls.push({
          input: set,
          resolve: (roles) => resolve({ threadId: set.threadId, role: set.role, roles }),
          reject,
        });
      });
    },
  } as RolesRpc;
  return { rpc, calls };
}

const roleOf = (threadId: string) => rolesStore.get(threadRoleAtom(threadId));

afterEach(() => resetRolesSyncForTest());

describe("thread role write ordering", () => {
  it("keeps a newer change that arrives after this write's own signal", async () => {
    setRolesForTest({});
    const { rpc, calls } = deferredRpc();
    const write = setThreadRole(rpc, "thr_orch_1", "orchestrator");
    expect(roleOf("thr_orch_1")).toBe("orchestrator");
    const [call] = calls;
    applyRolesSignal({ roles: { thr_orch_1: "orchestrator" }, origin: call!.input.origin });
    applyRolesSignal({ roles: { thr_orch_1: "conductor" }, origin: null });
    call!.resolve({ thr_orch_1: "orchestrator" });
    await write;
    expect(roleOf("thr_orch_1")).toBe("conductor");
  });

  it("applies the write over older signals that arrive before its own", async () => {
    setRolesForTest({});
    const { rpc, calls } = deferredRpc();
    const write = setThreadRole(rpc, "thr_orch_1", "orchestrator");
    applyRolesSignal({ roles: { thr_cond_2: "conductor" }, origin: null });
    calls[0]!.resolve({ thr_orch_1: "orchestrator", thr_cond_2: "conductor" });
    await write;
    expect(roleOf("thr_orch_1")).toBe("orchestrator");
    expect(roleOf("thr_cond_2")).toBe("conductor");
  });

  it("gives each request its own origin so concurrent writes are told apart", async () => {
    setRolesForTest({});
    const { rpc, calls } = deferredRpc();
    const first = setThreadRole(rpc, "thr_cond_1", "conductor");
    const second = setThreadRole(rpc, "thr_orch_2", "orchestrator");
    expect(calls[0]!.input.origin).not.toBe(calls[1]!.input.origin);
    applyRolesSignal({ roles: { thr_cond_1: "conductor" }, origin: calls[0]!.input.origin });
    applyRolesSignal({
      roles: { thr_cond_1: "conductor", thr_orch_2: "orchestrator" },
      origin: calls[1]!.input.origin,
    });
    applyRolesSignal({ roles: { thr_orch_2: "orchestrator" }, origin: null });
    calls[0]!.resolve({ thr_cond_1: "conductor" });
    calls[1]!.resolve({ thr_cond_1: "conductor", thr_orch_2: "orchestrator" });
    await Promise.all([first, second]);
    expect(roleOf("thr_cond_1")).toBe("none");
    expect(roleOf("thr_orch_2")).toBe("orchestrator");
  });

  it("rolls the optimistic role back when the write fails", async () => {
    setRolesForTest({ thr_cond_1: "conductor" });
    const { rpc, calls } = deferredRpc();
    const write = setThreadRole(rpc, "thr_cond_1", "orchestrator");
    expect(roleOf("thr_cond_1")).toBe("orchestrator");
    calls[0]!.reject(new Error("offline"));
    await expect(write).rejects.toThrow("offline");
    expect(roleOf("thr_cond_1")).toBe("conductor");
  });

  it("reports a thread as saving until every write for it settles", async () => {
    setRolesForTest({});
    const { rpc, calls } = deferredRpc();
    expect(isRoleSavePending("thr_orch_1")).toBe(false);
    const first = setThreadRole(rpc, "thr_orch_1", "orchestrator");
    const second = setThreadRole(rpc, "thr_orch_1", "conductor");
    expect(isRoleSavePending("thr_orch_1")).toBe(true);
    expect(rolesStore.get(roleSavePendingAtom("thr_orch_1"))).toBe(true);
    calls[0]!.resolve({ thr_orch_1: "orchestrator" });
    await first;
    expect(isRoleSavePending("thr_orch_1")).toBe(true);
    calls[1]!.reject(new Error("offline"));
    await expect(second).rejects.toThrow();
    expect(isRoleSavePending("thr_orch_1")).toBe(false);
    expect(rolesStore.get(roleSavePendingAtom("thr_orch_1"))).toBe(false);
  });

  it("ignores malformed signals and drops only invalid entries", () => {
    setRolesForTest({ thr_cond_1: "conductor" });
    applyRolesSignal({ roles: "broken", origin: null });
    applyRolesSignal({ roles: {}, origin: 42 });
    applyRolesSignal(null);
    expect(roleOf("thr_cond_1")).toBe("conductor");
    applyRolesSignal({
      roles: { thr_orch_1: "orchestrator", "bad id": "conductor", thr_x: "captain" },
      origin: null,
    });
    expect(roleOf("thr_cond_1")).toBe("none");
    expect(roleOf("thr_orch_1")).toBe("orchestrator");
    expect(roleOf("thr_x")).toBe("none");
  });

  it("keeps a __proto__ thread id as data, not as the map's prototype", () => {
    applyRolesSignal(JSON.parse('{"roles":{"__proto__":"orchestrator"},"origin":null}'));
    expect(roleOf("__proto__")).toBe("orchestrator");
    expect(({} as Record<string, unknown>).orchestrator).toBeUndefined();
  });
});
