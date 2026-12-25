import { it, expect, vi } from "vitest";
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
    environmentId: "env_example",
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
  const bb = {
    sdk: {
      threads: { list, update, archive, events: { list: events },
        experimental_listPluginMetadata: vi.fn(async () => ({ threads: [] })) },
      environments: { status },
    },
  } as unknown as BbPluginApi;
  return { bb, rows, list, update, archive, events, status };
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
it("distinguishes path_not_found from unreadable or offline environment status", async () => {
  const h = host();
  h.status.mockResolvedValue({
    outcome: "unavailable",
    failure: {
      code: "path_not_found",
      message: "Directory does not exist",
      workspacePath: "/synthetic/worktrees/gone",
    },
  } as never);
  const snapshots = await collect(h.bb, config, now);
  expect(snapshots[0].workspace).toBe("missing");
  expect(
    (await runOperation(h.bb, config, { now, dryRun: true })).actions.map((a) => a.rootId),
  ).toEqual(["root"]);

  // Other protections still apply even when the working directory is missing.
  const pinnedHost = host({ pinnedAt: 1 });
  pinnedHost.status.mockResolvedValue({
    outcome: "unavailable",
    failure: {
      code: "path_not_found",
      message: "Directory does not exist",
      workspacePath: "/synthetic/worktrees/gone",
    },
  } as never);
  expect(
    (await runOperation(pinnedHost.bb, config, { now, dryRun: true })).actions,
  ).toEqual([]);

  // Every non-path_not_found unavailability code and host failure remains unknown and protects.
  for (const code of [
    "unknown",
    "permission_denied",
    "not_git_repo",
    "unknown_environment",
    "workspace_type_mismatch",
  ] as const) {
    h.status.mockResolvedValue({
      outcome: "unavailable",
      failure: {
        code,
        message: "check failed",
        workspacePath: "/synthetic/worktrees/check",
      },
    } as never);
    const snap = await collect(h.bb, config, now);
    expect(snap[0].workspace).toBe("unknown");
    expect(
      (await runOperation(h.bb, config, { now, dryRun: true })).actions,
    ).toEqual([]);
  }

  // Unreachable host (rejected RPC) remains unknown and protects.
  h.status.mockRejectedValue(new Error("host offline"));
  expect((await collect(h.bb, config, now))[0].workspace).toBe("unknown");
  expect(
    (await runOperation(h.bb, config, { now, dryRun: true })).actions,
  ).toEqual([]);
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
    exclusions: { scanned: 0, overlapping: true as const, reasons: { pinned: 0, permanent: 0, pinPrefix: 0, keepThreadIds: 0 } },
    detached: 0,
    candidates: [],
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
    reasons: { pinned: INVENTORY_PAGE + 1, pinPrefix: 1, permanent: 0, keepThreadIds: 1 },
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
