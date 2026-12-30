import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  exclusionStatus,
  runOperation,
  collect,
  parseKeep,
  parseDays,
  parseHours,
  parseChildMinDepth,
  parseGraceMinutes,
  resolveChildThreshold,
  summarize,
} from "./runtime.js";
import { INVENTORY_PAGE } from "./inventory.js";
import { DAY } from "./policy.js";
const config = {
  inactivityDays: 14,
  sinceInstallAt: DAY,
  keepThreadIds: [],
  detachActiveDescendants: false,
  dryRun: false,
};
const now = 100 * DAY;
function host(
  extra: Record<string, unknown> = {},
  children: Record<string, unknown>[] = [],
) {
  const row = (id: string, fields: Record<string, unknown> = {}) => ({
    id,
    title: id,
    titleFallback: null,
    parentThreadId: null as string | null,
    lifecycleOwnerThreadId: null as string | null,
    sourceThreadId: null as string | null,
    visibility: "visible",
    latestAttentionAt: 70 * DAY,
    status: "idle",
    pinnedAt: null as number | null,
    archivedAt: null as number | null,
    environmentId: "env_example" as string | null,
    environmentHostId: "host_example" as string | null,
    environmentIsWorktree: true,
    queuedWork: "none",
    hasPendingInteraction: false,
    activity: {},
    ...fields,
  });
  const rows = [
    row("root", extra),
    ...children.map((c, i) => row("child" + i, c)),
  ];
  const list = vi.fn(
    async ({
      archived,
      limit,
      offset,
    }: {
      archived?: boolean;
      limit: number;
      offset: number;
    }) =>
      rows
        .filter(
          (r) => archived === undefined || archived === (r.archivedAt !== null),
        )
        .slice(offset, offset + limit),
  );
  const update = vi.fn(
    async ({
      threadId,
      parentThreadId,
    }: {
      threadId: string;
      parentThreadId: null;
    }) => {
      Object.assign(rows.find((t) => t.id === threadId)!, { parentThreadId });
      return {};
    },
  );
  const archive = vi.fn(async ({ threadId }: { threadId: string }) => {
    const ids = new Set([threadId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) {
        if (
          !ids.has(row.id) &&
          [
            row.parentThreadId,
            row.lifecycleOwnerThreadId,
            row.visibility === "hidden" ? row.sourceThreadId : null,
          ].some((id) => id !== null && ids.has(id))
        ) {
          ids.add(row.id);
          changed = true;
        }
      }
    }
    for (const row of rows) if (ids.has(row.id)) row.archivedAt = now;
    return {};
  });
  const events = vi.fn(
    async (_args?: { threadId: string }) => [] as { createdAt: number }[],
  );
  const status = vi.fn(async () => ({
    outcome: "available",
    workspace: { workingTree: { hasUncommittedChanges: false } },
  }));
  const data = new Map<string, unknown>();
  const environment = vi.fn(async ({ environmentId }: { environmentId: string }) => ({
    id: environmentId, hostId: "host_example", path: `/synthetic/${environmentId}`, managed: true, isGitRepo: true,
  }) as Record<string, unknown>);
  /** What the thread's machine answers; by default nothing holds a thread. */
  const work = {
    threads: {} as Record<string, number> | null,
    worktrees: {} as Record<string, { processes: number | null; commits: number | null; reason?: string }>,
  };
  const call = vi.fn(async (_method: string, input: { worktrees: { id: string }[] }, _options: { hostId: string }) => ({
    threads: work.threads,
    worktrees: Object.fromEntries(input.worktrees.map(({ id }) =>
      [id, work.worktrees[id] ?? { processes: 0, commits: 0 }])),
  }));
  const overview = vi.fn(async () => ({ automations: [] as unknown[] }) as unknown);
  const bb = {
    hosts: { experimental_client: () => ({ call }) },
    storage: { kv: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, structuredClone(value)); },
    } },
    sdk: {
      threads: { list, update, archive, events: { list: events },
        experimental_listPluginMetadata: vi.fn(async () => ({ threads: [] })) },
      environments: { status, get: environment },
      plugins: { callRpc: async (args: { pluginId: string; method: string; input: unknown; outputSchema: { parse: (v: unknown) => unknown } }) => {
        expect(args).toMatchObject({ pluginId: "automations", method: "automations_overview", input: null });
        return args.outputSchema.parse(await overview());
      } },
    },
  } as unknown as BbPluginApi;
  return { bb, overview, data, rows, list, update, archive, events, status, environment, work, call };
}
it("dry-run never updates or archives even when prune can detach", async () => {
  const h = host({}, [{ parentThreadId: "root", latestAttentionAt: now }]);
  const r = await runOperation(h.bb, config, {
    now,
    targetId: "child0",
    dryRun: true,
  });
  expect(r.detachIds).toEqual(["child0"]);
  expect(r.actions).toHaveLength(1);
  expect(h.update).not.toHaveBeenCalled();
  expect(h.archive).not.toHaveBeenCalled();
});
it("config dryRun cannot be overridden false", async () => {
  const h = host();
  await runOperation(h.bb, { ...config, dryRun: true }, { now, dryRun: false });
  expect(h.archive).not.toHaveBeenCalled();
});
it("prune executes detach then archives ancestor while target stays live", async () => {
  const h = host({}, [{ parentThreadId: "root", latestAttentionAt: now }]);
  const r = await runOperation(h.bb, config, { now, targetId: "child0" });
  expect(r.archivedRoots).toBe(1);
  expect(h.rows[1].parentThreadId).toBeNull();
  expect(h.rows[1].archivedAt).toBeNull();
  expect(h.update.mock.invocationCallOrder[0]).toBeLessThan(
    h.archive.mock.invocationCallOrder[0],
  );
});
it("background detaches active child before archive", async () => {
  const h = host({}, [{ parentThreadId: "root", latestAttentionAt: now }]);
  const r = await runOperation(
    h.bb,
    { ...config, detachActiveDescendants: true },
    { now },
  );
  expect(r.detached).toBe(1);
  expect(r.archivedRoots).toBe(1);
});
it("child turn events protect root even with old attention timestamp", async () => {
  const h = host({}, [{ parentThreadId: "root" }]);
  h.events.mockImplementation(async (args) =>
    args?.threadId === "child0" ? [{ createdAt: now }] : [],
  );
  expect(
    (await runOperation(h.bb, config, { now, dryRun: true })).actions,
  ).toEqual([]);
});
const HOUR = 3_600_000;
const gone = (workspacePath = "/synthetic/worktrees/gone") => ({
  outcome: "unavailable",
  failure: { code: "path_not_found", message: "Directory does not exist", workspacePath },
}) as never;
const present = (hasUncommittedChanges: boolean) => ({
  outcome: "available",
  workspace: { workingTree: { hasUncommittedChanges } },
}) as never;
const rootsOf = async (h: ReturnType<typeof host>, at: number, dryRun = true) =>
  (await runOperation(h.bb, config, { now: at, dryRun })).actions.map((a) => a.rootId);

it("protects a missing directory until real passes have seen it missing for an hour", async () => {
  const h = host();
  h.status.mockResolvedValue(gone());
  // Previews neither start nor advance the count.
  expect(await rootsOf(h, now)).toEqual([]);
  expect(h.data.size).toBe(0);
  expect(await rootsOf(h, now + HOUR)).toEqual([]);
  expect(await rootsOf(h, now + HOUR, false)).toEqual([]);
  const recorded = structuredClone([...h.data]);
  expect(recorded).toHaveLength(1);
  expect(await rootsOf(h, now + 2 * HOUR - 1)).toEqual([]);
  expect(await rootsOf(h, now + 2 * HOUR - 1, false)).toEqual([]);
  h.data.clear();
  for (const [key, value] of recorded) h.data.set(key, value);
  // The preview, the pass and its rechecks reach the same decision.
  expect(await rootsOf(h, now + 2 * HOUR)).toEqual(["root"]);
  expect([...h.data]).toEqual(recorded);
  expect(h.archive).not.toHaveBeenCalled();
  expect(await rootsOf(h, now + 2 * HOUR, false)).toEqual(["root"]);
  expect(h.archive).toHaveBeenCalledTimes(1);
});

it("counts absence across consecutive passes, not from the latest one", async () => {
  const h = host();
  h.status.mockResolvedValue(gone());
  for (const minutes of [0, 20, 40]) expect(await rootsOf(h, now + minutes * 60_000, false)).toEqual([]);
  expect(await rootsOf(h, now + HOUR, false)).toEqual(["root"]);
});

it("does not record absence while the dryRun setting is on", async () => {
  const h = host();
  h.status.mockResolvedValue(gone());
  await runOperation(h.bb, { ...config, dryRun: true }, { now });
  expect(h.data.size).toBe(0);
});

it.each([
  ["the directory came back", (h: ReturnType<typeof host>) => h.status.mockResolvedValueOnce(present(true)), 1],
  ["the status is unknown", (h: ReturnType<typeof host>) => h.status.mockResolvedValueOnce({ outcome: "unavailable", failure: { code: "unknown" } } as never), 1],
  ["the machine is unreachable", (h: ReturnType<typeof host>) => h.status.mockRejectedValueOnce(new Error("offline")), 1],
  ["another directory is missing", (h: ReturnType<typeof host>) => h.status.mockResolvedValueOnce(gone("/synthetic/worktrees/other")), 1],
  ["another machine reports it", (h: ReturnType<typeof host>) => { Object.assign(h.rows[0], { environmentHostId: "host_b" }); }, 1, true],
  ["the last observation is stale", () => {}, 3.01, true],
  ["the clock went back", () => {}, -5, true],
] as [string, (h: ReturnType<typeof host>) => unknown, number, boolean?][])("starts the count again when %s", async (_name, change, hours, restarted = false) => {
  const h = host({ environmentHostId: "host_a" });
  h.status.mockResolvedValue(gone());
  await rootsOf(h, now, false);
  change(h);
  const second = now + hours * HOUR;
  expect(await rootsOf(h, second, false)).toEqual([]);
  // One more hour is not enough unless the new series itself is an hour old.
  expect(await rootsOf(h, second + HOUR - 1)).toEqual([]);
  expect(await rootsOf(h, second + HOUR)).toEqual(restarted ? ["root"] : []);
  expect(h.archive).not.toHaveBeenCalled();
});

it.each([
  ["reappears", (h: ReturnType<typeof host>) => h.status.mockResolvedValue(present(true))],
  ["cannot be checked", (h: ReturnType<typeof host>) => h.status.mockRejectedValue(new Error("offline"))],
])("stops when a missing directory %s before the archive and forgets its absence", async (_name, change) => {
  const h = host();
  h.status.mockResolvedValue(gone());
  await rootsOf(h, now, false);
  for (const reads of [1, 2]) {
    h.status.mockReset();
    for (let i = 0; i < reads; i++) h.status.mockResolvedValueOnce(gone());
    change(h);
    await expect(rootsOf(h, now + HOUR, false)).rejects.toThrow("changed");
    expect(h.archive).not.toHaveBeenCalled();
    h.status.mockResolvedValue(gone());
    expect(await rootsOf(h, now + HOUR + 1)).toEqual([]);
    // Seed the same confirmed state for the next variant.
    h.data.clear();
    await rootsOf(h, now, false);
  }
});

it("does not trust earlier absence after the directory was seen during the same pass", async () => {
  const h = host({ environmentId: "env_a" });
  h.status.mockResolvedValue(gone());
  await rootsOf(h, now, false);
  h.status.mockReset();
  h.status.mockResolvedValueOnce(present(false)).mockResolvedValueOnce(present(false)).mockResolvedValue(gone());
  await expect(rootsOf(h, now + HOUR, false)).rejects.toThrow("changed");
  expect(h.archive).not.toHaveBeenCalled();
});

it("forgets environments that left and ignores a damaged record", async () => {
  const h = host();
  h.status.mockResolvedValue(gone());
  await rootsOf(h, now, false);
  const [[key, value]] = [...h.data];
  expect(JSON.stringify(value)).toContain("env_example");
  h.rows[0].environmentId = "env_next";
  await rootsOf(h, now + HOUR, false);
  expect(JSON.stringify(h.data.get(key))).not.toContain("env_example");
  h.rows[0].environmentId = "env_example";
  for (const bad of [null, "x", 7, [], { env_example: null }, { env_example: { since: 0 } },
    { env_example: { ...(value as Record<string, object>).env_example, since: "0" } }]) {
    h.data.set(key, bad);
    expect(await rootsOf(h, now + HOUR)).toEqual([]);
  }
});

it("bounds the absence record", async () => {
  const h = host({}, Array.from({ length: 1_100 }, (_, i) => ({ environmentId: "env_" + String(i).padStart(4, "0") })));
  h.status.mockResolvedValue(gone("/synthetic/" + "x".repeat(4_000)));
  await rootsOf(h, now, false);
  const [value] = [...h.data.values()];
  expect(Object.keys(value as object)).toHaveLength(1_000);
  expect(JSON.stringify(value).length).toBeLessThan(256 * 1024);
});

it("confirmed absence lifts only the workspace guard; other failures keep protecting", async () => {
  const pinned = host();
  pinned.status.mockResolvedValue(gone());
  await rootsOf(pinned, now, false);
  pinned.rows[0].pinnedAt = 1;
  expect(await rootsOf(pinned, now + HOUR, false)).toEqual([]);

  const h = host();
  for (const code of [
    "unknown", "permission_denied", "not_git_repo", "unknown_environment", "workspace_type_mismatch",
  ]) {
    h.status.mockResolvedValue({
      outcome: "unavailable",
      failure: { code, message: "check failed", workspacePath: "/synthetic/worktrees/check" },
    } as never);
    for (const at of [now, now + HOUR]) {
      expect((await collect(h.bb, config, at))[0].workspace).toBe("unknown");
      expect(await rootsOf(h, at, false)).toEqual([]);
    }
  }
  h.status.mockRejectedValue(new Error("host offline"));
  for (const at of [now, now + HOUR]) expect(await rootsOf(h, at, false)).toEqual([]);
  expect(h.archive).not.toHaveBeenCalled();
});

it("dirty and unavailable environment status protect the whole tree", async () => {
  const h = host();
  h.status.mockResolvedValue({
    outcome: "available",
    workspace: { workingTree: { hasUncommittedChanges: true } },
  });
  expect(
    (await runOperation(h.bb, config, { now, dryRun: true })).actions,
  ).toEqual([]);
  h.status.mockRejectedValue(new Error("offline"));
  expect(
    (await runOperation(h.bb, config, { now, dryRun: true })).actions,
  ).toEqual([]);
});
it("refuses archive if activity changes between preview and execution", async () => {
  const h = host();
  let n = 0;
  h.events.mockImplementation(async () =>
    ++n > 1 ? [{ createdAt: now }] : [],
  );
  await expect(runOperation(h.bb, config, { now })).rejects.toThrow(
    "inventory changed",
  );
  expect(h.archive).not.toHaveBeenCalled();
});
it("detach failure never falls through to archive", async () => {
  const h = host({}, [{ parentThreadId: "root", latestAttentionAt: now }]);
  h.update.mockRejectedValue(new Error("denied"));
  await expect(
    runOperation(h.bb, config, { now, targetId: "child0" }),
  ).rejects.toThrow("denied");
  expect(h.archive).not.toHaveBeenCalled();
});
it("pages through all threads including archived bridge nodes", async () => {
  const h = host();
  h.rows.push(
    ...Array.from({ length: INVENTORY_PAGE }, (_, i) => ({
      ...h.rows[0], id: "t" + i, archivedAt: i % 2 ? now : null,
    })),
  );
  const r = await collect(h.bb, config, now);
  expect(r).toHaveLength(INVENTORY_PAGE + 1);
  expect(r.filter((t) => t.archived)).toHaveLength(INVENTORY_PAGE / 2);
  expect(h.list).toHaveBeenCalledTimes(2);
});
it("asks only for the metadata of live threads", async () => {
  const h = host({}, [{ parentThreadId: "root", archivedAt: now }, { parentThreadId: "child0" }]);
  await collect(h.bb, config, now);
  const read = vi.mocked(h.bb.sdk.threads.experimental_listPluginMetadata);
  expect(read.mock.calls.flatMap(([args]) => args.threadIds)).toEqual(["root", "child1"]);
});
it("rejects malformed settings before destructive actions", () => {
  for (const value of ["0", "NaN", "Infinity", "-5"])
    expect(() => parseDays(value)).toThrow();
  for (const value of ["", " ", "0", "-1", "NaN", "Infinity", "876001", "abc"])
    expect(() => parseHours(value)).toThrow("childInactivityHours");
  expect(["1", "6", "12.5", "876000"].map((v) => parseHours(v))).toEqual([1, 6, 12.5, 876000]);
  expect(resolveChildThreshold("", "")).toEqual({ childInactivityHours: 6 });
  expect(resolveChildThreshold("", "2")).toEqual({ childInactivityHours: 48, childInactivityDays: 2 });
  expect(resolveChildThreshold("6", "2")).toEqual({ childInactivityHours: 6, childInactivityDays: 2 });
  expect(() => resolveChildThreshold("6", "0")).toThrow("childInactivityDays");
  for (const value of ["", "1", "0", "2.5", "Infinity", "invalid"])
    expect(() => parseChildMinDepth(value)).toThrow("childMinDepth");
  expect(parseChildMinDepth("2")).toBe(2);
  expect(parseDays("14")).toBe(14);
  expect(parseKeep('["thr_example"]')).toEqual(["thr_example"]);
  for (const value of ["{}", "[1]", '["anything"]'])
    expect(() => parseKeep(value)).toThrow();
});
it("accepts only whole grace minutes from 1 through 1440", () => {
  for (const value of ["0", "-5", "abc", "", "1.5", "1441", "Infinity"])
    expect(() => parseGraceMinutes(value)).toThrow("activeStorageGraceMinutes");
  expect(["1", "15", "1440"].map(parseGraceMinutes)).toEqual([1, 15, 1440]);
});
it("unrelated active thread changes do not prevent an old independent root archive", async () => {
  const h = host();
  h.rows.push({ ...h.rows[0], id: "unrelated", latestAttentionAt: now });
  let n = 0;
  h.events.mockImplementation(async (args) =>
    args?.threadId === "unrelated" ? [{ createdAt: now + ++n }] : [],
  );
  expect((await runOperation(h.bb, config, { now })).archivedRoots).toBe(1);
});
it("a newly attached active descendant aborts before mutations", async () => {
  const h = host();
  let n = 0;
  const original = h.list.getMockImplementation()!;
  h.list.mockImplementation(async (args) => {
    if (++n === 2)
      h.rows.push({
        ...h.rows[0],
        id: "new-child",
        parentThreadId: "root",
        latestAttentionAt: now,
      });
    return original(args);
  });
  await expect(runOperation(h.bb, config, { now })).rejects.toThrow(
    "inventory changed",
  );
  expect(h.archive).not.toHaveBeenCalled();
  expect(h.update).not.toHaveBeenCalled();
});
it("workspace dirtied after detach blocks archive and leaves target safe", async () => {
  const h = host({}, [{ parentThreadId: "root", latestAttentionAt: now }]);
  let n = 0;
  h.status.mockImplementation(async () => ({
    outcome: "available",
    workspace: { workingTree: { hasUncommittedChanges: ++n >= 4 } },
  }));
  await expect(
    runOperation(h.bb, { ...config, detachActiveDescendants: true }, { now }),
  ).rejects.toThrow("Tree changed after detach");
  expect(h.update).toHaveBeenCalledOnce();
  expect(h.archive).not.toHaveBeenCalled();
});
it("full sweep preserves cross-owned descendants of a retained active branch", async () => {
  const h = host({}, [
    { id: "active", parentThreadId: "root", latestAttentionAt: now },
    { id: "leaf", parentThreadId: "active", lifecycleOwnerThreadId: "root2" },
  ]);
  h.rows.push({ ...h.rows[0], id: "root2" });
  await runOperation(
    h.bb,
    { ...config, detachActiveDescendants: true },
    { now },
  );
  expect(h.archive.mock.calls.map(([a]) => a.threadId)).toEqual(["root"]);
  expect(h.rows.find((t) => t.id === "leaf")!.archivedAt).toBeNull();
});
it("prune archives a quiet sibling while retaining a recent ancestor", async () => {
  const h = host({ latestAttentionAt: now }, [
    { id: "target", parentThreadId: "root", latestAttentionAt: now },
    { id: "side", parentThreadId: "root" },
  ]);
  const r = await runOperation(h.bb, config, { now, targetId: "target" });
  expect(r.archivedRoots).toBe(1);
  expect(h.archive).toHaveBeenCalledWith({ threadId: "side" });
  expect(h.rows[0].archivedAt).toBeNull();
});

it("omits unbounded internal prune ancestry from diagnostics", () => {
  const report = {
    config: { childMinDepth: 3, childInactivityHours: 6 },
    actions: [],
    detachIds: [],
    blocked: [],
    backlogRoots: 0,
    dryRun: true,
    scanned: 0,
    archivedRoots: 0,
    archivedChildren: 0,
    exclusions: { scanned: 0, overlapping: true as const, reasons: { pinned: 0, permanent: 0, pinPrefix: 0, keepThreadIds: 0, automation: 0, automationsUnavailable: 0 } },
    detached: 0,
    held: [], heldReasons: { threads: 0, liveProcess: 0, unsentCommits: 0, uncommittedChanges: 0, notChecked: 0 }, candidates: [],
    pruneAncestorIds: Array.from({ length: 105 }, (_, i) => "thread-" + i),
  };
  expect(summarize(report)).not.toHaveProperty("pruneAncestorIds");
  expect(report.pruneAncestorIds).toHaveLength(105);
});

it("uses explicit title only for permanent protection; fallback is display-only", async () => {
  const h = host({ title: null, titleFallback: "PERMANENT" });
  const rows = await collect(h.bb, config, now);
  expect(rows[0].title).toBeNull();
  const r = await runOperation(h.bb, config, { now, dryRun: true });
  expect(r.actions).toHaveLength(1);
  expect(r.candidates[0].title).toBe("PERMANENT");
});
it("live exclusion status pages, deduplicates and counts reasons using title only", async () => {
  const h = host({ title: "DB", pinnedAt: 1, deletedAt: null }, [
    { id: "kept", title: "📌 lowercase", deletedAt: null },
    {
      id: "fallback",
      title: null,
      titleFallback: "UPPERCASE",
      deletedAt: null,
    },
  ]);
  h.rows.push(
    ...Array.from({ length: INVENTORY_PAGE }, (_, i) => ({
      ...h.rows[0],
      id: "row" + i,
      title: "regular",
    })),
  );
  expect(
    await exclusionStatus(h.bb, { keepThreadIds: ["kept", "missing"] }),
  ).toEqual({
    scanned: INVENTORY_PAGE + 3,
    reasons: { pinned: INVENTORY_PAGE + 1, pinPrefix: 1, permanent: 0, keepThreadIds: 1, automation: 0, automationsUnavailable: 0 },
    overlapping: true,
  });
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(h.list).toHaveBeenCalledWith(expect.objectContaining({ archived: false }));
  expect(h.events).not.toHaveBeenCalled();
  expect(h.status).not.toHaveBeenCalled();
  expect(h.archive).not.toHaveBeenCalled();
  expect(h.update).not.toHaveBeenCalled();
});
it("preserves pin-prefixed fallback titles in selection and live status", async () => {
  const h = host({
    title: null,
    titleFallback: "📌 permanent",
    deletedAt: null,
  });
  expect(
    (await runOperation(h.bb, config, { now, dryRun: true })).actions,
  ).toEqual([]);
  expect((await exclusionStatus(h.bb, config)).reasons).toEqual({
    pinned: 0,
    pinPrefix: 1,
    permanent: 0,
    keepThreadIds: 0,
    automation: 0,
    automationsUnavailable: 0,
  });
});

it("permanent metadata protects ancestors and failed metadata reads never archive", async () => {
  const h = host({}, [{parentThreadId: "root"}]);
  const read = vi.mocked(h.bb.sdk.threads.experimental_listPluginMetadata);
  read.mockResolvedValue({threads: [{threadId: "child0", metadata: {permanent: true}}]});
  expect((await runOperation(h.bb, config, {now})).actions).toEqual([]);
  read.mockRejectedValue(new Error("metadata unavailable"));
  await expect(runOperation(h.bb, config, {now})).rejects.toThrow("metadata unavailable");
  expect(h.archive).not.toHaveBeenCalled();
});

it("previews and archives a deep quiet branch under a recent root", async () => {
  const h = host({ latestAttentionAt: now }, [
    { parentThreadId: "root", latestAttentionAt: now },
    { parentThreadId: "child0", latestAttentionAt: now - 6 * 3_600_000 },
    { id: "independent" },
  ]);
  const preview = summarize(await runOperation(h.bb, config, { now, dryRun: true }));
  expect(preview.config).toEqual({ childMinDepth: 3, childInactivityHours: 6 });
  expect(preview.plannedBranches).toEqual({ root: 1, child: 1 });
  expect(preview.candidates).toContainEqual({ id: "child1", title: "child1", scope: "child" });
  expect(h.archive).not.toHaveBeenCalled();
  h.rows.pop();
  h.rows.push({ ...h.rows[0], id: "unrelated" });
  h.events.mockClear();
  const applied = await runOperation(h.bb, config, { now });
  expect(applied.archivedRoots).toBe(0);
  expect(applied.archivedChildren).toBe(1);
  expect(h.archive.mock.calls).toEqual([[{ threadId: "child1" }]]);
  expect(h.events.mock.calls.filter(([args]) => args?.threadId === "unrelated")).toHaveLength(2);
});

it("revalidates child depth against current ownership before archiving", async () => {
  const h = host({ latestAttentionAt: now }, [
    { parentThreadId: "root", latestAttentionAt: now },
    { parentThreadId: "child0" },
  ]);
  const original = h.list.getMockImplementation()!;
  let scans = 0;
  h.list.mockImplementation(async (args) => {
    if (!args.archived && ++scans === 3) h.rows[1].parentThreadId = null;
    return original(args);
  });
  await expect(runOperation(h.bb, config, { now })).rejects.toThrow("Archive plan changed");
  expect(h.archive).not.toHaveBeenCalled();
  expect(h.update).not.toHaveBeenCalled();
});

it("keeps an errored child across preview and sweep while archiving an idle sibling, until the root window passes", async () => {
  const cfg7d = { ...config, inactivityDays: 7 };
  const h = host({ latestAttentionAt: now }, [
    { parentThreadId: "root", latestAttentionAt: now },
    { id: "errored", parentThreadId: "child0", status: "error", latestAttentionAt: now - 7 * HOUR },
    { id: "quiet-idle", parentThreadId: "child0", status: "idle", latestAttentionAt: now - 7 * HOUR },
  ]);
  const preview = await runOperation(h.bb, cfg7d, { now, dryRun: true });
  expect(preview.actions.map((a) => a.rootId)).toEqual(["quiet-idle"]);
  const applied = await runOperation(h.bb, cfg7d, { now });
  expect(applied.archivedChildren).toBe(1);
  expect(h.archive.mock.calls).toEqual([[{ threadId: "quiet-idle" }]]);
  expect(h.rows.find((r) => r.id === "errored")!.archivedAt).toBeNull();
  // Once the errored child passes inactivityDays, preview and sweep both archive it.
  h.rows.find((r) => r.id === "errored")!.latestAttentionAt = now - 7 * DAY - 1;
  expect((await runOperation(h.bb, cfg7d, { now, dryRun: true })).actions.map((a) => a.rootId)).toEqual(["errored"]);
  const later = await runOperation(h.bb, cfg7d, { now });
  expect(later.archivedChildren).toBe(1);
  expect(h.archive.mock.calls).toEqual([[{ threadId: "quiet-idle" }], [{ threadId: "errored" }]]);
});

it("archives a child that failed 25 hours ago but not 23 with errorInactivityHours=24, and leaves roots alone", async () => {
  const cfg24h = { ...config, inactivityDays: 7, errorInactivityHours: 24 };
  const failed = { parentThreadId: "child0", status: "error" };
  const h = host({ latestAttentionAt: now }, [
    { parentThreadId: "root", latestAttentionAt: now },
    { ...failed, id: "failed-23h", latestAttentionAt: now - 23 * HOUR },
    { ...failed, id: "failed-25h", latestAttentionAt: now - 25 * HOUR },
    { id: "failed-root", parentThreadId: null, status: "error", latestAttentionAt: now - 25 * HOUR },
  ]);
  const preview = await runOperation(h.bb, cfg24h, { now, dryRun: true });
  expect(preview.actions.map((a) => a.rootId)).toEqual(["failed-25h"]);
  expect(preview.config).toMatchObject({ errorInactivityHours: 24 });
  const thresholds: [string, number][] = [];
  await runOperation(h.bb, cfg24h, {
    now, announce: (b) => { thresholds.push(...b.thresholds); return () => {}; },
  });
  expect(h.archive.mock.calls).toEqual([[{ threadId: "failed-25h" }]]);
  // The journal of failed threads gets the threshold that was applied.
  expect(thresholds).toEqual([["failed-25h", 24]]);
});

it.each([
  ["pre-mutation inventory check", 2, "inventory changed"],
  ["per-action revalidation", 3, "Archive plan changed"],
] as const)(
  "keeps a child branch when it turns from idle to error before archiving (%s)",
  async (_stage, flipAtScan, expectedError) => {
    const cfg7d = { ...config, inactivityDays: 7 };
    const h = host({ latestAttentionAt: now }, [
      { parentThreadId: "root", latestAttentionAt: now },
      { id: "worker", parentThreadId: "child0", status: "idle", latestAttentionAt: now - 7 * HOUR },
    ]);
    const original = h.list.getMockImplementation()!;
    let scans = 0;
    h.list.mockImplementation(async (args) => {
      if (!args.archived && ++scans === flipAtScan) h.rows[2].status = "error";
      return original(args);
    });
    await expect(runOperation(h.bb, cfg7d, { now })).rejects.toThrow(expectedError);
    expect(h.archive).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  },
);

it("keeps a child branch when its grandchild turns from idle to error right before archiving", async () => {
  const cfg7d = { ...config, inactivityDays: 7 };
  const h = host({ latestAttentionAt: now }, [
    { parentThreadId: "root", latestAttentionAt: now },
    { id: "worker", parentThreadId: "child0", status: "idle", latestAttentionAt: now - 30 * DAY },
    { id: "grandchild", parentThreadId: "worker", status: "idle", latestAttentionAt: now - 7 * HOUR },
  ]);
  const original = h.list.getMockImplementation()!;
  let scans = 0;
  h.list.mockImplementation(async (args) => {
    if (!args.archived && ++scans === 3) h.rows[3].status = "error";
    return original(args);
  });
  await expect(runOperation(h.bb, cfg7d, { now })).rejects.toThrow("Archive plan changed");
  expect(h.archive).not.toHaveBeenCalled();
  expect(h.update).not.toHaveBeenCalled();
});


it("rechecks permanent metadata across archived bridges just before a child archive", async () => {
  const h = host({ latestAttentionAt: now }, [
    { parentThreadId: "root", latestAttentionAt: now },
    { parentThreadId: "child0" },
    { parentThreadId: "child1", archivedAt: now },
    { parentThreadId: "child2" },
  ]);
  const metadata = vi.mocked(h.bb.sdk.threads.experimental_listPluginMetadata);
  metadata.mockResolvedValueOnce({ threads: [] }).mockResolvedValueOnce({ threads: [] })
    .mockResolvedValue({ threads: [{ threadId: "child3", metadata: { permanent: true } }] });
  await expect(runOperation(h.bb, config, { now })).rejects.toThrow("Archive plan changed");
  expect(h.archive).not.toHaveBeenCalled();
});

it("does not archive a thread that is unpinned while the list is being read", async () => {
  const h = host();
  const original = h.list.getMockImplementation()!;
  let scan = 0;
  h.list.mockImplementation(async args => {
    if (args.offset === 0) scan++;
    if (scan !== 3) return original(args);
    const unpinned = h.rows[0];
    if (args.offset) return [unpinned];
    return [
      ...Array.from({ length: INVENTORY_PAGE - 1 }, (_, i) => ({ ...unpinned, id: "other-" + i })),
      { ...unpinned, pinnedAt: 1 },
    ];
  });
  await expect(runOperation(h.bb, config, { now })).rejects.toThrow("Archive plan changed");
  expect(h.archive).not.toHaveBeenCalled();
  expect(h.update).not.toHaveBeenCalled();
});

it.each([true, false])("rechecks root priority when permanent protection clears (detach=%s)", async detach => {
  const h = host({}, [
    { parentThreadId: "root", latestAttentionAt: detach ? now : 70 * DAY },
    { parentThreadId: "child0" },
  ]);
  const read = vi.mocked(h.bb.sdk.threads.experimental_listPluginMetadata);
  const protectedRoot = { threads: [{ threadId: "root", metadata: { permanent: true } }] };
  read.mockResolvedValueOnce(protectedRoot).mockResolvedValueOnce(protectedRoot)
    .mockResolvedValue({ threads: [] });
  await expect(runOperation(h.bb, { ...config, detachActiveDescendants: detach }, { now }))
    .rejects.toThrow("Archive plan changed");
  expect(h.archive).not.toHaveBeenCalled();
  expect(h.update).not.toHaveBeenCalled();
});

it("checks a sibling that determines whether its quiet root or a deeper child wins", async () => {
  const h = host({}, [
    { parentThreadId: "root" },
    { parentThreadId: "child0" },
    { parentThreadId: "root", pinnedAt: 1 },
  ]);
  const original = h.list.getMockImplementation()!;
  let scan = 0;
  h.list.mockImplementation(async args => {
    if (!args.archived && ++scan === 3) Object.assign(h.rows[3], { pinnedAt: null });
    return original(args);
  });
  await expect(runOperation(h.bb, config, { now })).rejects.toThrow("Archive plan changed");
  expect(h.archive).not.toHaveBeenCalled();
});

it.each([true, false])("probes a protected sibling only when it can decide root priority (recent root=%s)", async recentRoot => {
  const h = host({ latestAttentionAt: recentRoot ? now : 70 * DAY }, [
    { parentThreadId: "root" },
    { parentThreadId: "child0" },
    { parentThreadId: "root", pinnedAt: 1 },
  ]);
  await runOperation(h.bb, config, { now });
  expect(h.archive.mock.calls).toEqual([[{ threadId: "child1" }]]);
  const siblingReads = h.events.mock.calls.filter(([args]) => args?.threadId === "child2");
  expect(siblingReads).toHaveLength(recentRoot ? 2 : 3);
});

it.each(["parentThreadId", "lifecycleOwnerThreadId"] as const)(
  "cancels a root archive when the candidate acquires a %s before the write",
  async owner => {
    const h = host({}, [{}, { parentThreadId: "child0", pinnedAt: 1 }]);
    const original = h.list.getMockImplementation()!;
    let scans = 0;
    h.list.mockImplementation(async args => {
      if (!args.archived && ++scans === 3) h.rows[0][owner] = "child0";
      return original(args);
    });
    await expect(runOperation(h.bb, config, { now })).rejects.toThrow("Archive plan changed");
    expect(h.archive).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  },
);

it.each(["created", "archived"])("finishes a sweep while other threads are being %s", async (change) => {
  const h = host();
  const [root] = h.rows;
  // Newest first, like the server lists them; the quiet root is the oldest.
  h.rows.unshift(
    ...Array.from({ length: 1200 }, (_, i) => ({
      ...root, id: "other-" + i, latestAttentionAt: now, archivedAt: i < 150 ? null : now - i,
    })),
  );
  let requests = 0;
  h.list.mockImplementation(async ({ archived, limit, offset }) => {
    if (++requests % 5 === 0) {
      if (change === "created") h.rows.unshift({ ...root, id: "new-" + requests, latestAttentionAt: now });
      else h.rows.find((r) => r.id !== "root" && r.archivedAt === null)!.archivedAt = now + requests;
    }
    const rows = h.rows.filter((r) => archived === undefined || archived === (r.archivedAt !== null));
    if (archived) rows.sort((a, b) => b.archivedAt! - a.archivedAt!);
    return rows.slice(offset, offset + limit).map((r) => ({ ...r }));
  });
  const report = await runOperation(h.bb, config, { now });
  expect(report.archivedRoots).toBe(1);
  expect(h.archive.mock.calls).toEqual([[{ threadId: "root" }]]);
});

describe("automation targets", () => {
  const automation = (targetThreadId: string | undefined, extra: Record<string, unknown> = {}) => ({
    project: { id: "proj_other", name: "Other" },
    automation: {
      id: "auto_example", projectId: "proj_other", name: "Example", enabled: true,
      trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      execution: { mode: "agent", prompt: "Check", ...(targetThreadId ? { targetThreadId } : {}) },
      ...extra,
    },
  });
  /** An active root and branch; the leaf is quiet for a day, "old" for a month. */
  const tree = () => {
    const h = host({ latestAttentionAt: now }, [
      { parentThreadId: "root", latestAttentionAt: now },
      { id: "leaf", parentThreadId: "child0", latestAttentionAt: now - DAY },
      { id: "old" },
    ]);
    for (const row of h.rows) Object.assign(row, { deletedAt: null });
    return h;
  };
  const plan = async (h: ReturnType<typeof host>, dryRun = true) =>
    (await runOperation(h.bb, config, { now, dryRun })).actions.map((a) => a.rootId).sort();

  it.each([
    ["daily", {}],
    ["one-shot", { trigger: { triggerType: "once", runAt: now + 2 * DAY } }],
    ["not yet scheduled", { nextRunAt: null }],
    ["without a prompt", { problem: "missing-agent-prompt" }],
  ])("protects child and root targets of an enabled automation: %s", async (_name, extra) => {
    const h = tree();
    expect(await plan(h)).toEqual(["leaf", "old"]);
    h.overview.mockResolvedValue({ automations: [automation("leaf", extra), automation("old", extra)] });
    expect(await plan(h)).toEqual([]);
    const report = await runOperation(h.bb, config, { now, dryRun: false });
    expect(report.actions).toEqual([]);
    expect(report.exclusions.reasons).toMatchObject({ automation: 2, automationsUnavailable: 0 });
    expect(report.blocked.join()).toContain("automation");
    expect(h.archive).not.toHaveBeenCalled();
  });

  it("ignores disabled automations and those without a target thread", async () => {
    const h = tree();
    h.overview.mockResolvedValue({ automations: [
      automation("leaf", { enabled: false }), automation(undefined),
      automation(undefined, { execution: { mode: "script", scriptFile: "check.py" } }),
    ] });
    expect(await plan(h, false)).toEqual(["leaf", "old"]);
    expect(h.archive).toHaveBeenCalledTimes(2);
  });

  it("protects every ancestor that would take the target along, but not its quiet children", async () => {
    const h = host({}, [{ parentThreadId: "root" }, { id: "target", parentThreadId: "child0" }]);
    h.overview.mockResolvedValue({ automations: [automation("target")] });
    expect(await plan(h, false)).toEqual([]);
    const prune = await runOperation(h.bb, config, { now, targetId: "target" });
    expect(prune.actions).toEqual([]);
    expect(prune.detachIds).toEqual([]);
    expect(h.archive).not.toHaveBeenCalled();
    h.rows.push({ ...h.rows[2], id: "worker", parentThreadId: "target" });
    expect(await plan(h)).toEqual(["worker"]);
  });

  it("prune keeps a side branch that an automation wakes", async () => {
    const h = host({}, [
      { id: "keep", parentThreadId: "root", latestAttentionAt: now },
      { id: "woken", parentThreadId: "root" }, { id: "quiet", parentThreadId: "root" },
    ]);
    h.rows[0].latestAttentionAt = now;
    h.overview.mockResolvedValue({ automations: [automation("woken")] });
    const r = await runOperation(h.bb, config, { now, targetId: "keep", dryRun: true });
    expect(r.actions.map((a) => a.rootId)).toEqual(["quiet"]);
  });

  it("notices an automation enabled between the plan and any archive", async () => {
    for (const reads of [1, 2]) {
      const h = tree();
      for (let i = 0; i < reads; i++) h.overview.mockResolvedValueOnce({ automations: [automation("leaf", { enabled: false })] });
      h.overview.mockResolvedValue({ automations: [automation("leaf"), automation("old")] });
      await expect(plan(h, false)).rejects.toThrow("changed");
      expect(h.archive).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["request fails", async () => { throw new Error("HTTP 500"); }, "HTTP 500"],
    ["plugin is not running", async () => { throw Object.assign(new Error("not running"), { status: 503, code: "plugin_not_running" }); }, "not running"],
    ["method is unknown", async () => { throw Object.assign(new Error("no rpc method"), { status: 404, code: "unknown_method" }); }, "no rpc method"],
    ["answer is not a list", async () => ({ automations: null }), "unexpected"],
    ["entry has no enabled flag", async () => ({ automations: [automation("leaf", { enabled: undefined })] }), "unexpected"],
    ["entry has an unknown mode", async () => ({ automations: [automation("leaf", { execution: { mode: "future" } })] }), "unexpected"],
    ["target is malformed", async () => ({ automations: [automation("leaf", { execution: { mode: "agent", targetThreadId: 7 } })] }), "unexpected"],
    ["stored entry is damaged", async () => ({ automations: [{ project: { id: "p", name: "P" }, automation: { id: "auto_bad", projectId: "p", name: "Bad", problem: "invalid-stored-data" } }] }), "auto_bad"],
  ])("protects everything with a reason when the %s", async (_name, answer, reason) => {
    const h = tree();
    h.overview.mockImplementation(answer);
    for (const dryRun of [true, false]) {
      const r = summarize(await runOperation(h.bb, config, { now, dryRun }));
      expect(r.actions).toEqual([]);
      expect(r.automationsUnavailable).toContain(reason);
      expect(r.exclusions.reasons).toMatchObject({ automation: 0, automationsUnavailable: 4 });
      expect(r.blocked.join()).toContain("automation list");
    }
    expect(h.archive).not.toHaveBeenCalled();
    const status = await exclusionStatus(h.bb, config);
    expect(status.automationsUnavailable).toContain(reason);
  });

  describe("of a script", () => {
    let dir: string;
    beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "aa-scripts-")); });
    afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
    const HIDDEN = "not-for-reports";
    const script = (execution: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      automation(undefined, { id: "auto_script", execution: { mode: "script", scriptFile: "run.sh", ...execution }, ...extra });
    const stored = async (text: string, name = "run.sh") => {
      const path = join(dir, name);
      await writeFile(path, text);
      return path;
    };
    /** An active root and branch; "thr_leaf" and "thr_old" are quiet. */
    const quiet = () => {
      const h = tree();
      h.rows[2].id = "thr_leaf";
      h.rows[3].id = "thr_old";
      return h;
    };

    it("protects threads named in its environment or text", async () => {
      const h = quiet();
      expect(await plan(h)).toEqual(["thr_leaf", "thr_old"]);
      h.overview.mockResolvedValue({ automations: [script({ env: { TARGET: "thr_leaf" } })] });
      expect(await plan(h)).toEqual(["thr_old"]);
      h.overview.mockResolvedValue({ automations: [script({ env: {}, storedScriptPath: await stored("send --to 'thr_old'\n") })] });
      expect(await plan(h)).toEqual(["thr_leaf"]);
      h.overview.mockResolvedValue({ automations: [
        script({ env: { TARGET: "/data/thr_leaf/state.json" }, storedScriptPath: await stored("# also thr_old") }),
      ] });
      const r = await runOperation(h.bb, config, { now, dryRun: false });
      expect(r.actions).toEqual([]);
      expect(r.exclusions.reasons).toMatchObject({ automation: 2, automationsUnavailable: 0 });
      expect((await exclusionStatus(h.bb, config)).reasons).toMatchObject({ automation: 2 });
      expect(h.archive).not.toHaveBeenCalled();
    });

    it("finds the targets of many scripts", async () => {
      const h = quiet();
      h.overview.mockResolvedValue({ automations: await Promise.all(Array.from({ length: 20 }, async (_, i) =>
        script({ storedScriptPath: await stored(i === 3 ? "thr_leaf" : i === 19 ? "thr_old" : "true", `${i}.sh`) }))) });
      expect(await plan(h)).toEqual([]);
    });

    it.each([
      ["two in one value", "thr_leaf,thr_old", []],
      ["JSON with escapes", String.raw`{"text":"\nthr_leaf\tthr_old"}`, []],
      ["an encoded address", "https://bb.example/?next=%2Fthr_leaf%2Fthr_old", []],
      ["a search pattern", String.raw`\bthr_leaf\b|\x2Fthr_old`, []],
      ["Unicode and terminal escapes", String.raw`\u002Fthr_leaf \033[1mthr_old`, []],
      ["the end of a word", "xthr_leaf 7thr_old", []],
      ["longer ids", "thr_leaf2 thr_older", ["thr_leaf", "thr_old"]],
    ])("finds ids in any surroundings: %s", async (_name, text, left) => {
      const h = quiet();
      h.overview.mockResolvedValue({ automations: [script({ env: { VALUE: text } })] });
      expect(await plan(h)).toEqual(left);
      h.overview.mockResolvedValue({ automations: [script({ storedScriptPath: await stored(text) })] });
      expect(await plan(h)).toEqual(left);
    });

    it("protects the ancestors of a named thread", async () => {
      const h = host({}, [{ parentThreadId: "root" }, { id: "thr_named", parentThreadId: "child0" }]);
      expect(await plan(h)).toEqual(["root"]);
      h.overview.mockResolvedValue({ automations: [script({ env: { TARGET: "thr_named" } })] });
      expect(await plan(h, false)).toEqual([]);
      expect(h.archive).not.toHaveBeenCalled();
    });

    it("ignores a disabled automation, even if its script cannot be read", async () => {
      const h = quiet();
      h.overview.mockResolvedValue({ automations: [
        script({ env: { TARGET: "thr_leaf" }, storedScriptPath: await stored("thr_old") }, { enabled: false }),
        script({ storedScriptPath: dir }, { enabled: false }),
      ] });
      expect(await plan(h)).toEqual(["thr_leaf", "thr_old"]);
    });

    it("uses only the environment when the script is gone or not reported", async () => {
      const h = quiet();
      const env = { TARGET: "thr_leaf" };
      const file = await stored("");
      for (const extra of [
        { storedScriptPath: join(dir, "gone", "run.sh") }, { storedScriptPath: join(file, "run.sh") },
        { storedScriptPath: null }, {},
      ]) {
        h.overview.mockResolvedValue({ automations: [script({ env, ...extra })] });
        expect(await plan(h)).toEqual(["thr_old"]);
      }
      for (const older of [{}, { env: null, storedScriptPath: null }]) {
        h.overview.mockResolvedValue({ automations: [script(older)] });
        expect(await plan(h)).toEqual(["thr_leaf", "thr_old"]);
      }
      h.overview.mockResolvedValue({ automations: [script({ storedScriptPath: await stored("thr_old") })] });
      expect(await plan(h)).toEqual(["thr_leaf"]);
    });

    it("follows a script that was replaced while the list was read", async () => {
      const h = quiet();
      const gone = script({ env: { TARGET: "thr_leaf" }, storedScriptPath: join(dir, "before.sh") });
      const path = await stored("thr_old", "after.sh");
      h.overview.mockResolvedValueOnce({ automations: [gone] });
      h.overview.mockResolvedValue({ automations: [script({ env: {}, storedScriptPath: path })] });
      const status = await exclusionStatus(h.bb, config);
      expect(status.reasons).toMatchObject({ automation: 1, automationsUnavailable: 0 });
      expect(h.overview).toHaveBeenCalledTimes(2);
      h.overview.mockResolvedValueOnce({ automations: [gone] });
      expect(await plan(h)).toEqual(["thr_leaf"]);
    });

    it("reads the list only once more for a script that is gone", async () => {
      const h = quiet();
      h.overview.mockResolvedValue({ automations: [script({ env: { TARGET: "thr_leaf" }, storedScriptPath: join(dir, "gone.sh") })] });
      const status = await exclusionStatus(h.bb, config);
      expect(status.reasons).toMatchObject({ automation: 1, automationsUnavailable: 0 });
      expect(h.overview).toHaveBeenCalledTimes(2);
    });

    it("archives nothing when the replacement is missing too or the list fails", async () => {
      const h = quiet();
      const at = (name: string) => ({ automations: [script({ storedScriptPath: join(dir, name) })] });
      let reads = 0;
      h.overview.mockImplementation(async () => at(`${reads++}.sh`));
      const status = await exclusionStatus(h.bb, config);
      expect(status.automationsUnavailable).toBe("the script of automation auto_script changed while it was read");
      expect(reads).toBe(2);
      expect(await plan(h, false)).toEqual([]);
      h.overview.mockImplementation(async () => {
        if (reads++ % 2) throw new Error("stopped");
        return at("gone.sh");
      });
      reads = 0;
      expect((await exclusionStatus(h.bb, config)).automationsUnavailable).toBe("stopped");
      expect(h.archive).not.toHaveBeenCalled();
    });

    it.each(["not-for-reports/run.sh", ""])("archives nothing when the path of a script is not absolute: '%s'", async (path) => {
      const h = quiet();
      h.overview.mockResolvedValue({ automations: [script({ storedScriptPath: path })] });
      const r = summarize(await runOperation(h.bb, config, { now, dryRun: false }));
      expect(r.automationsUnavailable).toBe("BB returned an unexpected script path for automation auto_script");
      expect(r.actions).toEqual([]);
      expect(h.archive).not.toHaveBeenCalled();
    });

    it.each([
      ["a folder", (path: string) => mkdir(path), "is not a file"],
      ["larger than 1 MiB", (path: string) => writeFile(path, "#".repeat(1024 * 1024 + 1)), "is too large"],
      ["a link to itself", (path: string) => symlink(path, path), "cannot be read (ELOOP)"],
    ])("archives nothing when a script is %s", async (_name, prepare, reason) => {
      const path = join(dir, HIDDEN);
      await prepare(path);
      const h = quiet();
      h.overview.mockResolvedValue({ automations: [
        script({ env: { VALUE: HIDDEN } }, { id: "auto_fine" }),
        script({ env: { VALUE: HIDDEN }, storedScriptPath: path }),
      ] });
      const r = summarize(await runOperation(h.bb, config, { now, dryRun: false }));
      const status = await exclusionStatus(h.bb, config);
      expect(r.actions).toEqual([]);
      expect(r.automationsUnavailable).toBe(`the script of automation auto_script ${reason}`);
      expect(status.automationsUnavailable).toBe(r.automationsUnavailable);
      expect(r.exclusions.reasons).toMatchObject({ automation: 0, automationsUnavailable: 4 });
      expect(h.archive).not.toHaveBeenCalled();
      for (const hidden of [HIDDEN, dir]) expect(JSON.stringify([r, status])).not.toContain(hidden);
    });

    it("reads a script of exactly 1 MiB", async () => {
      const h = quiet();
      h.overview.mockResolvedValue({ automations: [script({ storedScriptPath: await stored("thr_leaf".padStart(1024 * 1024)) })] });
      expect(await plan(h)).toEqual(["thr_old"]);
    });

    it("keeps the environment, the text and the path out of reports", async () => {
      const h = quiet();
      h.overview.mockResolvedValue({ automations: [
        script({ env: { VALUE: `${HIDDEN} thr_leaf` }, storedScriptPath: await stored(`${HIDDEN} thr_old`) }),
      ] });
      const reports: unknown[] = [await runOperation(h.bb, config, { now, dryRun: true }), await exclusionStatus(h.bb, config)];
      h.overview.mockResolvedValue({ automations: [script({ env: { VALUE: { [HIDDEN]: HIDDEN } } })] });
      const broken = await runOperation(h.bb, config, { now, dryRun: true });
      expect(broken.automationsUnavailable).toContain("unexpected");
      reports.push(broken);
      for (const hidden of [HIDDEN, dir]) expect(JSON.stringify(reports)).not.toContain(hidden);
    });

    it("reads a script again before the archive", async () => {
      for (const quietReads of [1, 2]) {
        const h = quiet();
        const path = await stored("");
        let reads = 0;
        h.overview.mockImplementation(async () => {
          if (reads++ === quietReads) await writeFile(path, "thr_leaf thr_old");
          return { automations: [script({ storedScriptPath: path })] };
        });
        await expect(plan(h, false)).rejects.toThrow("changed");
        expect(h.archive).not.toHaveBeenCalled();
      }
    });
  });

  it("treats a BB without the automations plugin as having no automations", async () => {
    const h = tree();
    h.overview.mockRejectedValue(Object.assign(new Error("unknown plugin"), { status: 404, code: "plugin_not_found" }));
    const r = await runOperation(h.bb, config, { now, dryRun: true });
    expect(r.actions).toHaveLength(2);
    expect(r).not.toHaveProperty("automationsUnavailable");
  });

  it("reads the list once per inventory and once for status", async () => {
    const h = tree();
    h.overview.mockResolvedValue({ automations: [automation("leaf")] });
    await plan(h);
    expect(h.overview).toHaveBeenCalledTimes(1);
    const status = await exclusionStatus(h.bb, config);
    expect(h.overview).toHaveBeenCalledTimes(2);
    expect(status.reasons).toMatchObject({ automation: 1, automationsUnavailable: 0 });
    expect(h.events).toHaveBeenCalledTimes(4);
  });

  it("passes on a cancelled request instead of calling the list unavailable", async () => {
    const h = tree();
    const controller = new AbortController();
    h.overview.mockImplementation(async () => { controller.abort(); throw new Error("aborted"); });
    await expect(runOperation(h.bb, config, { now, dryRun: true, signal: controller.signal })).rejects.toThrow();
  });
});

describe("live work on the thread's machine", () => {
  const preview = async (h: ReturnType<typeof host>, extra = {}) =>
    runOperation(h.bb, { ...config, ...extra }, { now, dryRun: true });
  const childConfig = { ...config, childInactivityHours: 6 };
  const quiet = { parentThreadId: "child0", latestAttentionAt: now - 7 * HOUR };
  /** root > child0 > child1, where only child1 is quiet for hours. */
  const family = (...more: Record<string, unknown>[]) => host({ latestAttentionAt: now, environmentId: "env_root" }, [
    { parentThreadId: "root", latestAttentionAt: now, environmentId: "env_middle" },
    { ...quiet, environmentId: "env_leaf" },
    ...more,
  ]);

  it("keeps a thread and its ancestors while a process it started runs", async () => {
    const h = host({}, [{ parentThreadId: "root", environmentId: "env_child" }]);
    h.work.threads = { child0: 2 };
    const r = await preview(h);
    expect(r.actions).toEqual([]);
    expect(r.held).toEqual([{ id: "child0", title: "child0", reasons: ["live process (2)"] }]);
    expect(r.blocked.join()).toContain("live process (2)");
    await runOperation(h.bb, config, { now });
    expect(h.archive).not.toHaveBeenCalled();
    h.work.threads = {};
    expect((await runOperation(h.bb, config, { now })).archivedRoots).toBe(1);
  });

  it("holds a quiet child branch but not its quiet sibling", async () => {
    const h = family({ ...quiet, environmentId: "env_other" });
    h.work.threads = { child1: 1 };
    const r = await runOperation(h.bb, childConfig, { now });
    expect(r.actions.map((a) => a.rootId)).toEqual(["child2"]);
    expect(h.archive.mock.calls).toEqual([[{ threadId: "child2" }]]);
  });

  it("keeps unsent commits only while the archive would remove their worktree", async () => {
    const h = family();
    h.work.worktrees = { env_leaf: { processes: 0, commits: 3 } };
    expect((await preview(h, childConfig)).held).toEqual([
      { id: "child1", title: "child1", reasons: ["unsent commits (3)"] },
    ]);
    // Another live thread keeps the same worktree.
    h.rows[1].environmentId = "env_leaf";
    expect((await preview(h, childConfig)).actions.map((a) => a.rootId)).toEqual(["child1"]);
    expect((await runOperation(h.bb, childConfig, { now })).archivedChildren).toBe(1);
  });

  it("does not hold unsent commits of a checkout that BB does not remove", async () => {
    const h = family();
    h.work.worktrees = { env_leaf: { processes: 0, commits: 3 } };
    h.environment.mockResolvedValue({ hostId: "host_example", path: "/synthetic/shared", managed: false, isGitRepo: true });
    expect((await preview(h, childConfig)).actions.map((a) => a.rootId)).toEqual(["child1"]);
  });

  it("counts a process that only works inside the doomed worktree", async () => {
    const h = family();
    h.work.worktrees = { env_leaf: { processes: 1, commits: 0 } };
    expect((await preview(h, childConfig)).held[0].reasons).toEqual(["live process (1)"]);
  });

  it("protects and names what could not be checked", async () => {
    const h = family();
    h.call.mockRejectedValueOnce(new Error("synthetic /private/path"));
    const offline = await preview(h, childConfig);
    expect(offline.actions).toEqual([]);
    expect(offline.held[0].reasons).toEqual(["could not check: machine did not answer"]);
    expect(JSON.stringify(offline)).not.toContain("/private/path");
    h.work.threads = null;
    expect((await preview(h, childConfig)).held[0].reasons).toEqual(["could not check: process list"]);
    h.work.threads = {};
    h.work.worktrees = { env_leaf: { processes: 0, commits: null, reason: "remote" } };
    expect((await preview(h, childConfig)).held[0].reasons).toEqual(["could not check: remote repository"]);
    h.work.worktrees = {};
    h.environment.mockRejectedValueOnce(new Error("gone"));
    expect((await preview(h, childConfig)).held[0].reasons).toEqual(["could not check: environment"]);
  });

  it("treats an answer without the thread's worktree as unchecked", async () => {
    const h = family();
    h.call.mockResolvedValue({ threads: {}, worktrees: {} });
    expect((await preview(h, childConfig)).held[0].reasons).toEqual(["could not check: git"]);
  });

  it("notices a process that starts between the plan and the archive", async () => {
    const h = family();
    h.call.mockImplementationOnce(async () => ({ threads: {}, worktrees: { env_leaf: { processes: 0, commits: 0 } } }));
    h.work.threads = { child1: 1 };
    await expect(runOperation(h.bb, childConfig, { now })).rejects.toThrow(/child1: live process \(1\)/);
    expect(h.archive).not.toHaveBeenCalled();
  });

  describe("a real pass beside held threads", () => {
    const archived = (h: ReturnType<typeof host>) => h.archive.mock.calls.map(([a]) => a.threadId);
    /** Every thread is quiet for weeks, so its root would be planned if nothing held it. */
    const quietTree = (...parents: string[]) => host({ environmentId: "env_root" },
      parents.map((parentThreadId, i) => ({ parentThreadId, environmentId: `env_${i}` })));

    it("archives the quiet branch of a held root", async () => {
      const h = quietTree("root", "child0");
      h.work.threads = { root: 1 };
      const r = await runOperation(h.bb, childConfig, { now });
      expect(archived(h)).toEqual(["child1"]);
      expect(r.archivedChildren).toBe(1);
      expect(r.held.map((t) => t.id)).toEqual(["root"]);
      // Only what is being archived is asked about again.
      expect(h.call.mock.calls.at(-1)![1]).toMatchObject({ threads: ["child1"], worktrees: [{ id: "env_1" }] });
    });
    it("does so below two held levels", async () => {
      const h = quietTree("root", "child0", "child1");
      h.work.threads = { root: 1, child1: 1 };
      expect((await runOperation(h.bb, childConfig, { now })).archivedChildren).toBe(1);
      expect(archived(h)).toEqual(["child2"]);
    });
    it("does so when only a sibling of the branch is held", async () => {
      const h = quietTree("root", "child0", "child0");
      h.work.threads = { child1: 1 };
      await runOperation(h.bb, childConfig, { now });
      expect(archived(h)).toEqual(["child2"]);
    });
    it("archives several branches below held threads in one pass", async () => {
      const h = quietTree("root", "child0", "child0", "child1");
      h.work.threads = { root: 1, child1: 1 };
      await runOperation(h.bb, childConfig, { now });
      expect(archived(h).sort()).toEqual(["child2", "child3"]);
    });
    it("finishes with held threads while active descendants are detached", async () => {
      // root and child1 are held, child0 is active; child2 is free, a second root loses its active child.
      const h = host({ environmentId: "env_root" }, [
        { parentThreadId: "root", latestAttentionAt: now, environmentId: "env_0" },
        { ...quiet, environmentId: "env_1" },
        { ...quiet, environmentId: "env_2" },
        { environmentId: "env_3" },
        { parentThreadId: "child3", latestAttentionAt: now, environmentId: "env_4" },
      ]);
      h.work.threads = { root: 1, child1: 1 };
      const r = await runOperation(h.bb, { ...childConfig, detachActiveDescendants: true }, { now });
      expect(archived(h).sort()).toEqual(["child2", "child3"]);
      expect(r.detached).toBe(1);
      expect(h.rows[1].parentThreadId).toBe("root");
    });
    it("prunes nothing below a held ancestor, and says so", async () => {
      // root (held) > child0 (quiet) > child1 (target)
      const h = host({ environmentId: "env_root" }, [
        { parentThreadId: "root", environmentId: "env_0" },
        { parentThreadId: "child0", latestAttentionAt: now, environmentId: "env_1" },
      ]);
      h.work.threads = { root: 1 };
      const r = await runOperation(h.bb, config, { now, targetId: "child1" });
      expect(r.held.map((t) => t.id)).toEqual(["root"]);
      expect(r.blocked[0]).toContain("live process (1)");
      expect(archived(h)).toEqual([]);
    });
    it("still stops when the branch itself gets work before its archive", async () => {
      const h = quietTree("root", "child0");
      h.work.threads = { root: 1 };
      h.call.mockImplementation((async (_method: string, input: { threads: string[]; worktrees: { id: string }[] }) => ({
        // Root and branch are asked about together once, then the branch alone.
        threads: input.threads.includes("root") ? { root: 1 } : { child1: 2 },
        worktrees: Object.fromEntries(input.worktrees.map(({ id }) => [id, { processes: 0, commits: 0 }])),
      })) as never);
      await expect(runOperation(h.bb, childConfig, { now })).rejects.toThrow("Archive plan changed (child1: live process (2)); retry preview");
      expect(h.archive).not.toHaveBeenCalled();
    });
  });

  describe("a thread whose agent runs on the BB server", () => {
    /** Such a thread has no environment of its own, only the ones it made or attached. */
    const remoteAgent = (workEnvironmentIds: unknown, ...more: Record<string, unknown>[]) => family(
      { ...quiet, environmentId: null, environmentHostId: null, environmentIsWorktree: null, workEnvironmentIds }, ...more,
    );
    const planned = (r: { actions: { rootId: string }[] }) => r.actions.map((a) => a.rootId);
    const heldAs = (r: { held: { id: string; reasons: string[] }[] }) => r.held.find((t) => t.id === "child2")?.reasons;
    const on = (hosts: Record<string, Record<string, unknown>>) =>
      async ({ environmentId }: { environmentId: string }) => ({
        id: environmentId, hostId: "host_example", path: `/synthetic/${environmentId}`, managed: true, isGitRepo: true, status: "ready",
        ...hosts[environmentId],
      });

    it("is archived when all its worktrees are clean, and each machine is asked", async () => {
      const h = remoteAgent(["env_one", "env_two"]);
      h.environment.mockImplementation(on({ env_two: { hostId: "host_other" } }));
      expect(planned(await preview(h, childConfig))).toContain("child2");
      const asked = Object.fromEntries(h.call.mock.calls.map(([, input, options]) => [options.hostId, input]));
      expect(asked.host_other).toMatchObject({ threads: ["child2"], worktrees: [{ id: "env_two" }] });
      expect(asked.host_example.worktrees.map((w) => w.id)).toEqual(["env_leaf", "env_one"]);
    });
    it("stays for commits, processes and uncommitted changes in any of them", async () => {
      const h = remoteAgent(["env_one", "env_two"]);
      h.work.worktrees = { env_one: { processes: 0, commits: 1 }, env_two: { processes: 0, commits: 2 } };
      expect(heldAs(await preview(h, childConfig))).toEqual(["unsent commits (3)"]);
      h.work.worktrees = {};
      h.work.threads = { child2: 1 };
      expect(heldAs(await preview(h, childConfig))).toEqual(["live process (1)"]);
      h.work.threads = {};
      h.status.mockImplementation((async ({ environmentId }: { environmentId: string }) => present(environmentId === "env_two")) as never);
      const r = await preview(h, childConfig);
      expect(heldAs(r)).toEqual(["uncommitted changes"]);
      expect(r.heldReasons.uncommittedChanges).toBe(1);
    });
    it("looks for processes but not for commits in a checkout that stays", async () => {
      const h = remoteAgent(["env_shared"]);
      h.environment.mockImplementation(on({ env_shared: { managed: false } }));
      h.status.mockImplementation((async ({ environmentId }: { environmentId: string }) => present(environmentId === "env_shared")) as never);
      h.work.worktrees = { env_shared: { processes: 0, commits: 5 } };
      expect(planned(await preview(h, childConfig))).toContain("child2");
      h.work.threads = { child2: 1 };
      expect(heldAs(await preview(h, childConfig))).toEqual(["live process (1)"]);
    });
    it("shares a worktree with another live thread, in both directions", async () => {
      const h = remoteAgent(["env_leaf"]);
      h.work.worktrees = { env_leaf: { processes: 0, commits: 1 } };
      // Both users of env_leaf would leave, so it is checked for both.
      expect((await preview(h, childConfig)).held.map((t) => t.id)).toEqual(["child1", "child2"]);
      // The thread that attached it stays active and keeps it.
      h.rows[3].latestAttentionAt = now;
      expect(planned(await preview(h, childConfig))).toEqual(["child1"]);
    });
    it("is not held by a worktree that is already gone", async () => {
      const h = remoteAgent(["env_old"]);
      h.environment.mockImplementation(on({ env_old: { status: "destroyed", path: null } }));
      expect(planned(await preview(h, childConfig))).toContain("child2");
    });
    it("stays when the list or an environment cannot be read", async () => {
      for (const odd of [null, "env_one", [{ id: "env_one" }], [""]])
        expect(heldAs(await preview(remoteAgent(odd), childConfig))).toEqual(["could not check: environment"]);
      const h = remoteAgent(["env_one"]);
      h.environment.mockImplementation(async (args) => {
        if (args.environmentId === "env_one") throw new Error("gone");
        return on({})(args);
      });
      expect(heldAs(await preview(h, childConfig))).toEqual(["could not check: environment"]);
      const offline = remoteAgent(["env_one"]);
      offline.status.mockImplementation((async ({ environmentId }: { environmentId: string }) =>
        environmentId === "env_one" ? { outcome: "unavailable", failure: { code: "unknown" } } : present(false)) as never);
      expect(heldAs(await preview(offline, childConfig))).toEqual(["could not check: environment"]);
      // An older BB does not have the field.
      expect(planned(await preview(remoteAgent(undefined), childConfig))).toContain("child2");
    });
  });

  it("applies to prune", async () => {
    const h = host({}, [{ parentThreadId: "root", latestAttentionAt: now, environmentId: "env_child" }]);
    h.work.threads = { root: 1 };
    const r = await runOperation(h.bb, config, { now, targetId: "child0", dryRun: true });
    expect(r.actions).toEqual([]);
    expect(r.held.map((t) => t.id)).toEqual(["root"]);
  });

  it("asks each machine once, and only about threads it would archive", async () => {
    const h = family(
      { ...quiet, environmentId: "env_b" },
      { ...quiet, environmentId: "env_c", environmentHostId: "host_other" },
      { ...quiet, environmentId: null, environmentHostId: null, environmentIsWorktree: false },
    );
    expect((await preview(h, childConfig)).actions).toHaveLength(4);
    const calls = h.call.mock.calls.map(([method, input, options]) => ({ method, input, host: options.hostId }));
    expect(calls).toHaveLength(2);
    expect(calls.find((c) => c.host === "host_example")?.input).toMatchObject({
      threads: ["child1", "child2"],
      worktrees: [{ id: "env_leaf", paths: ["/synthetic/env_leaf"] }, { id: "env_b", paths: ["/synthetic/env_b"] }],
    });
  });

  it("checks branches that become candidates because their root is held", async () => {
    const h = host({ environmentId: "env_root" }, [
      { parentThreadId: "root", environmentId: "env_middle" },
      { parentThreadId: "child0", environmentId: "env_leaf" },
    ]);
    h.work.threads = { root: 1 };
    expect((await preview(h, childConfig)).actions.map((a) => a.rootId)).toEqual(["child1"]);
    h.work.threads = { root: 1, child1: 1 };
    expect((await preview(h, childConfig)).actions).toEqual([]);
  });

  it("checks a branch that was no candidate before its root was held", async () => {
    // The active child would be detached with its quiet branch, so only the root is planned at first.
    const h = host({ environmentId: "env_root" }, [
      { parentThreadId: "root", latestAttentionAt: now, environmentId: "env_middle" },
      { ...quiet, environmentId: "env_leaf" },
    ]);
    const detaching = { ...childConfig, detachActiveDescendants: true };
    expect((await preview(h, detaching)).actions.map((a) => a.rootId)).toEqual(["root"]);
    h.work.threads = { root: 1 };
    expect((await preview(h, detaching)).actions.map((a) => a.rootId)).toEqual(["child1"]);
    h.work.threads = { root: 1, child1: 1 };
    const r = await preview(h, detaching);
    expect(r.actions).toEqual([]);
    expect(r.held.map((t) => t.id)).toEqual(["child1", "root"]);
  });

  it("does not ask git about a confirmed missing directory", async () => {
    const h = family();
    h.status.mockResolvedValue(gone());
    await runOperation(h.bb, childConfig, { now });
    const r = await runOperation(h.bb, childConfig, { now: now + HOUR, dryRun: true });
    expect(r.actions.map((a) => a.rootId)).toEqual(["child1"]);
    expect(h.call.mock.calls.at(-1)![1].worktrees).toEqual([]);
  });

  it("bounds the saved list and counts every reason", async () => {
    const h = family(...Array.from({ length: 119 }, (_, i) => ({ ...quiet, environmentId: `env_${i}` })));
    h.work.threads = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`child${i + 1}`, 1]));
    const s = summarize(await preview(h, childConfig));
    expect(s.held).toHaveLength(100);
    expect(s.heldReasons).toEqual({ threads: 120, liveProcess: 120, unsentCommits: 0, uncommittedChanges: 0, notChecked: 0 });
    expect(s.truncated).toBe(true);
  });
});
