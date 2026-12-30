import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import plugin from "./server.js";
import { defaultPreferences } from "./shared/preferences.js";
import { ROLE_ADDRESS_HISTORY_MAX, ROLE_ADDRESSES_KV_KEY } from "./role-addresses.js";

type Thread = ReturnType<typeof makeThreadResponse>;
const notFound = () =>
  Object.assign(new Error("HTTP 404: Thread not found"), {
    name: "BbHttpError", status: 404, code: "thread_not_found",
  });

/** A fake BB with four live role threads; `get` failures are set per thread. */
async function setup(options: { seed?: unknown } = {}) {
  const threads = new Map<string, Thread>();
  const failures = new Map<string, Error>();
  const put = (id: string, patch: Partial<Thread> = {}) =>
    threads.set(id, makeThreadResponse({ id, status: "idle", archivedAt: null, deletedAt: null, ...patch }));
  for (const id of ["thr_one", "thr_two", "thr_three", "thr_plain"]) put(id);
  const { bb, harness } = createFakePluginHost({
    pluginId: "oxi-thread-list",
    sdk: {
      plugins: { callRpc: async () => ({ preferences: defaultPreferences() }) },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const failure = failures.get(threadId);
          if (failure) throw failure;
          const thread = threads.get(threadId);
          if (!thread) throw notFound();
          return thread;
        },
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  await bb.storage.kv.set("conductors:v1", ["thr_one"]);
  await bb.storage.kv.set("orchestrators:v1", ["thr_three", "thr_two"]);
  if (options.seed !== undefined) await bb.storage.kv.set(ROLE_ADDRESSES_KV_KEY, options.seed);
  await plugin(bb);
  const run = async (...argv: string[]) => {
    const result = await harness.behavior.runCli([...argv, "--json"]);
    return { exitCode: result.exitCode, body: JSON.parse(result.stdout), stdout: result.stdout };
  };
  const stored = () => bb.storage.kv.get<Record<string, any>>(ROLE_ADDRESSES_KV_KEY);
  return { bb, harness, run, stored, put, threads, failures };
}

const entry = (threadId: string, revision = 1) => ({
  threadId, role: "orchestrator", revision, updatedAt: 1_700_000_000_000, history: [],
});

describe("role address set, unset and list", () => {
  it("assigns an address, repeats as a no-op and resolves it", async () => {
    const { run, stored } = await setup();
    const first = await run("role", "address", "set", "demo:memory", "thr_two");
    expect(first.exitCode).toBe(0);
    expect(first.body).toMatchObject({
      address: "demo:memory", threadId: "thr_two", role: "orchestrator", revision: 1, changed: true,
    });
    const before = await stored();
    const again = await run("role", "address", "set", "demo:memory", "thr_two");
    expect(again).toMatchObject({ exitCode: 0, body: { revision: 1, changed: false } });
    // A retry after a lost answer still carries the old revision.
    const retry = await run("role", "address", "set", "demo:memory", "thr_two", "--expected-revision", "0");
    expect(retry).toMatchObject({ exitCode: 0, body: { revision: 1, changed: false } });
    expect(await stored()).toEqual(before);
    const resolved = await run("role", "resolve", "demo:memory");
    expect(resolved).toMatchObject({ exitCode: 0 });
    expect(resolved.body).toEqual({
      address: "demo:memory", threadId: "thr_two", role: "orchestrator", revision: 1, status: "idle",
    });
  });

  it("refuses an occupied address without the current revision and replaces it with one", async () => {
    const { run, stored } = await setup();
    await run("role", "address", "set", "demo:memory", "thr_two");
    const before = await stored();
    expect(await run("role", "address", "set", "demo:memory", "thr_three")).toMatchObject({
      exitCode: 20, body: { ok: false, error: { code: "address_taken" } },
    });
    expect(
      await run("role", "address", "set", "demo:memory", "thr_three", "--expected-revision", "7"),
    ).toMatchObject({ exitCode: 21, body: { error: { code: "revision_conflict" } } });
    expect(await stored()).toEqual(before);
    expect(
      await run("role", "address", "set", "demo:memory", "thr_three", "--expected-revision", "1"),
    ).toMatchObject({ exitCode: 0, body: { threadId: "thr_three", revision: 2, changed: true } });
    expect((await stored())!["demo:memory"].history).toMatchObject([{ threadId: "thr_two", revision: 1 }]);
  });

  it("checks an expected revision on a free address too", async () => {
    const { run } = await setup();
    expect(
      await run("role", "address", "set", "demo:memory", "thr_two", "--expected-revision", "3"),
    ).toMatchObject({ exitCode: 21 });
    expect(
      await run("role", "address", "set", "demo:memory", "thr_two", "--expected-revision", "0"),
    ).toMatchObject({ exitCode: 0, body: { revision: 1 } });
  });

  it("lets exactly one of two racing sets win and keeps racing role writes", async () => {
    const { run, stored, bb } = await setup();
    const [a, b, role, other] = await Promise.all([
      run("role", "address", "set", "demo:memory", "thr_two"),
      run("role", "address", "set", "demo:memory", "thr_three"),
      run("role", "set", "thr_plain", "orchestrator"),
      run("role", "address", "set", "demo:conductor", "thr_one"),
    ]);
    expect([a.exitCode, b.exitCode].sort()).toEqual([0, 20]);
    expect([role.exitCode, other.exitCode]).toEqual([0, 0]);
    const winner = a.exitCode === 0 ? "thr_two" : "thr_three";
    expect(await stored()).toMatchObject({
      "demo:memory": { threadId: winner, revision: 1 }, "demo:conductor": { threadId: "thr_one" },
    });
    expect(await bb.storage.kv.get("orchestrators:v1")).toEqual(["thr_plain", "thr_three", "thr_two"]);
  });

  it("gives a thread at most one address", async () => {
    const { run } = await setup();
    await run("role", "address", "set", "demo:memory", "thr_two");
    expect(await run("role", "address", "set", "demo:other", "thr_two")).toMatchObject({
      exitCode: 22, body: { error: { code: "thread_has_address" } },
    });
    await run("role", "address", "unset", "demo:memory");
    expect(await run("role", "address", "set", "demo:other", "thr_two")).toMatchObject({ exitCode: 0 });
  });

  it("assigns only live threads with a role", async () => {
    const { run, put, failures, stored } = await setup();
    expect(await run("role", "address", "set", "demo:x", "thr_plain")).toMatchObject({
      exitCode: 13, body: { error: { code: "role_missing" } },
    });
    put("thr_two", { archivedAt: 1 });
    expect(await run("role", "address", "set", "demo:x", "thr_two")).toMatchObject({ exitCode: 11 });
    put("thr_two", { deletedAt: 1 });
    expect(await run("role", "address", "set", "demo:x", "thr_two")).toMatchObject({ exitCode: 12 });
    expect(await run("role", "address", "set", "demo:x", "thr_unknown")).toMatchObject({ exitCode: 12 });
    failures.set("thr_two", new TypeError("fetch failed"));
    expect(await run("role", "address", "set", "demo:x", "thr_two")).toMatchObject({ exitCode: 14 });
    expect(await stored()).toBeUndefined();
  });

  it("rejects malformed addresses", async () => {
    const { run } = await setup();
    for (const address of ["demo", "demo:", ":memory", "Demo:memory", "demo:a:b", "demo:a b", "demo/x:y", "a".repeat(65) + ":b"]) {
      expect(await run("role", "address", "set", address, "thr_two")).toMatchObject({
        exitCode: 2, body: { error: { code: "invalid_address" } },
      });
    }
  });

  it("keeps revisions growing after unset, and unset is idempotent", async () => {
    const { run } = await setup();
    await run("role", "address", "set", "demo:memory", "thr_two");
    expect(await run("role", "address", "unset", "demo:memory")).toMatchObject({
      exitCode: 0, body: { address: "demo:memory", changed: true, revision: 2 },
    });
    expect(await run("role", "address", "unset", "demo:memory")).toMatchObject({
      exitCode: 0, body: { changed: false },
    });
    expect(await run("role", "resolve", "demo:memory")).toMatchObject({ exitCode: 10 });
    expect((await run("role", "address", "list")).body.addresses).toEqual([]);
    expect(await run("role", "address", "set", "demo:memory", "thr_three")).toMatchObject({
      exitCode: 0, body: { revision: 3 },
    });
  });

  it("keeps the last twenty changes", async () => {
    const { run, stored } = await setup();
    await run("role", "address", "set", "demo:memory", "thr_two");
    for (let revision = 1; revision <= 24; revision++) {
      const next = revision % 2 ? "thr_three" : "thr_two";
      await run("role", "address", "set", "demo:memory", next, "--expected-revision", String(revision));
    }
    const { history, revision } = (await stored())!["demo:memory"];
    expect(revision).toBe(25);
    expect(history).toHaveLength(ROLE_ADDRESS_HISTORY_MAX);
    expect(history.map((item: { revision: number }) => item.revision)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 5),
    );
  });

  it("lists addresses of one project and marks a removed role", async () => {
    const { run, harness } = await setup();
    await run("role", "address", "set", "demo:memory", "thr_two");
    await run("role", "address", "set", "demo-two:memory", "thr_three");
    await run("role", "unset", "thr_two");
    const { body } = await run("role", "address", "list", "--project", "demo");
    expect(body.addresses).toHaveLength(1);
    expect(body.addresses[0]).toMatchObject({ address: "demo:memory", threadId: "thr_two", role: null, revision: 1 });
    expect(body.invalid).toEqual([]);
    const rpc = (await harness.behavior.callRpc("listRoleAddresses", null)) as { addresses: unknown[] };
    expect(rpc.addresses).toHaveLength(2);
  });
});

describe("role resolve", () => {
  it("uses different codes for every reason and never prints the thread id", async () => {
    const { run, put, threads } = await setup({ seed: { "demo:memory": entry("thr_two") } });
    const refusal = async (exitCode: number, code: string) => {
      const result = await run("role", "resolve", "demo:memory");
      expect(result).toMatchObject({ exitCode, body: { ok: false, error: { code } } });
      expect(result.stdout).not.toContain("thr_two");
    };
    expect(await run("role", "resolve", "demo:nobody")).toMatchObject({
      exitCode: 10, body: { error: { code: "address_not_found" } },
    });
    put("thr_two", { archivedAt: 5 });
    await refusal(11, "thread_archived");
    put("thr_two", { deletedAt: 5, archivedAt: 5 });
    await refusal(12, "thread_deleted");
    threads.delete("thr_two");
    await refusal(12, "thread_deleted");
  });

  it("returns a failed thread with its status instead of refusing", async () => {
    const { run, put } = await setup({ seed: { "demo:memory": entry("thr_two") } });
    for (const status of ["error", "active"] as const) {
      put("thr_two", { status });
      expect(await run("role", "resolve", "demo:memory")).toMatchObject({
        exitCode: 0, body: { threadId: "thr_two", status },
      });
    }
  });

  it("keeps the address of a thread that lost its role and says why it refuses", async () => {
    const { run, stored } = await setup();
    await run("role", "address", "set", "demo:memory", "thr_two");
    const before = await stored();
    expect(await run("role", "set", "thr_two", "none")).toMatchObject({ exitCode: 0 });
    expect(await stored()).toEqual(before);
    const result = await run("role", "resolve", "demo:memory");
    expect(result).toMatchObject({ exitCode: 13, body: { error: { code: "role_missing" } } });
    expect(result.stdout).not.toContain("thr_two");
    await run("role", "set", "thr_two", "conductor");
    expect(await run("role", "resolve", "demo:memory")).toMatchObject({ exitCode: 0, body: { role: "conductor" } });
  });

  it("reports an unavailable BB with its own code and no earlier answer", async () => {
    const { run, failures, harness } = await setup({ seed: { "demo:memory": entry("thr_two") } });
    expect((await run("role", "resolve", "demo:memory")).exitCode).toBe(0);
    for (const failure of [
      new TypeError("fetch failed"),
      Object.assign(new Error("HTTP 503"), { status: 503 }),
      Object.assign(new Error("HTTP 404: no such route"), { status: 404 }),
      new DOMException("timed out", "TimeoutError"),
    ]) {
      failures.set("thr_two", failure);
      const result = await run("role", "resolve", "demo:memory");
      expect(result).toMatchObject({ exitCode: 14, body: { error: { code: "bb_unavailable" } } });
      expect(result.stdout).not.toContain("thr_two");
    }
    expect(await harness.behavior.callRpc("resolveRoleAddress", { address: "demo:memory" })).toEqual({
      ok: false, code: "bb_unavailable", message: expect.any(String),
    });
    failures.clear();
    expect(await harness.behavior.callRpc("resolveRoleAddress", { address: "demo:memory" })).toEqual({
      ok: true, address: "demo:memory", threadId: "thr_two", role: "orchestrator", revision: 1, status: "idle",
    });
  });
});

describe("damaged address storage", () => {
  const broken = { threadId: 7, revision: "x" };

  it("works with the valid part and never erases the rest", async () => {
    const { run, stored, harness } = await setup({
      seed: { "demo:memory": entry("thr_two"), "demo:broken": broken, "BAD KEY": 1 },
    });
    expect(await run("role", "resolve", "demo:memory")).toMatchObject({ exitCode: 0 });
    expect(await run("role", "resolve", "demo:broken")).toMatchObject({
      exitCode: 15, body: { error: { code: "address_corrupt" } },
    });
    const listed = await run("role", "address", "list");
    expect(listed.body.addresses).toHaveLength(1);
    expect(listed.body.invalid).toEqual(["BAD KEY", "demo:broken"]);
    expect(await run("role", "address", "set", "demo:broken", "thr_three")).toMatchObject({ exitCode: 15 });
    expect(await run("role", "address", "set", "demo:conductor", "thr_one")).toMatchObject({ exitCode: 0 });
    expect(await stored()).toMatchObject({ "demo:broken": broken, "BAD KEY": 1, "demo:memory": { threadId: "thr_two" } });
    expect(harness.logEntries.some((log) => log.level === "warn")).toBe(true);
    // An explicit unset frees the address and keeps the damaged value in history.
    expect(await run("role", "address", "unset", "demo:broken")).toMatchObject({ exitCode: 0 });
    expect((await stored())!["demo:broken"].history).toEqual([broken]);
    expect(await run("role", "address", "set", "demo:broken", "thr_three")).toMatchObject({ exitCode: 0 });
    expect((await stored())!["demo:broken"].history[0]).toEqual(broken);
  });

  it("refuses to read or overwrite a value that is not a registry", async () => {
    for (const seed of ["oops", ["demo:memory"], null]) {
      const { run, stored } = await setup({ seed });
      expect(await run("role", "resolve", "demo:memory")).toMatchObject({
        exitCode: 16, body: { error: { code: "registry_corrupt" } },
      });
      expect(await run("role", "address", "set", "demo:memory", "thr_two")).toMatchObject({ exitCode: 16 });
      expect(await run("role", "address", "list")).toMatchObject({ exitCode: 16 });
      expect(await stored()).toEqual(seed);
      expect(await run("role", "list")).toMatchObject({ exitCode: 0 });
    }
  });

  it("refuses a write that no longer fits one storage value", async () => {
    const seed = { "demo:memory": entry("thr_two"), "demo:big": { junk: "x".repeat(250_000) } };
    const { run, stored } = await setup({ seed });
    expect(await run("role", "address", "set", "demo:conductor", "thr_one")).toMatchObject({
      exitCode: 23, body: { error: { code: "registry_full" } },
    });
    expect(await stored()).toEqual(seed);
  });
});

describe("existing role commands", () => {
  it("answer exactly as before while addresses exist", async () => {
    const { run, harness } = await setup();
    await run("role", "address", "set", "demo:memory", "thr_two");
    const roles = { thr_one: "conductor", thr_three: "orchestrator", thr_two: "orchestrator" };
    expect((await run("role", "list")).body).toEqual({ roles, threadIds: ["thr_one", "thr_three", "thr_two"] });
    expect((await run("conductor", "list")).body).toEqual({ threadIds: ["thr_one"] });
    expect((await run("role", "set", "thr_two", "orchestrator")).body).toEqual({
      threadId: "thr_two", role: "orchestrator", roles,
    });
    expect(await harness.behavior.callRpc("listRoles", null)).toEqual({
      roles, threadIds: ["thr_one", "thr_three", "thr_two"],
    });
    const { thr_two: _removed, ...rest } = roles;
    expect((await run("role", "unset", "thr_two")).body).toEqual({ threadId: "thr_two", role: "none", roles: rest });
  });
});
