import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "./server.js";
/** BB with no automations. */
const plugins = {
  callRpc: async ({ outputSchema }: { outputSchema: { parse: (value: unknown) => unknown } }) =>
    outputSchema.parse({ automations: [] }),
};
it("starts observation-only and preserves install timestamp across reloads", async () => {
  let definitions: Record<string, { default: unknown }> = {};
  const data = new Map<string, unknown>([["permanent-migration-v1", true]]);
  const service = vi.fn();
  const register = vi.fn();
  const bb = {
    settings: {
      define: (defs: typeof definitions) => {
        definitions = defs;
        return {
          get: async () =>
            Object.fromEntries(
              Object.entries(defs).map(([k, v]) => [k, v.default]),
            ),
        };
      },
    },
    storage: {
      kv: {
        get: async (key: string) => data.get(key),
        set: async (key: string, value: unknown) => {
          data.set(key, value);
        },
      },
    },
    background: { service }, onDispose: vi.fn(),
    cli: { register },
  } as unknown as BbPluginApi;
  await plugin(bb);
  expect(definitions.dryRun.default).toBe(true);
  expect(definitions.childMinDepth.default).toBe("3");
  expect(definitions.childInactivityHours.default).toBe("");
  expect(definitions.childInactivityDays.default).toBe("");
  expect(definitions.errorInactivityHours.default).toBe("");
  expect(definitions.inactivityDays.default).toBe("14");
  expect(definitions.detachActiveDescendants.default).toBe(false);
  expect(definitions.keepThreadIds.default).toBe("[]");
  expect(definitions.unarchiveGraceMultiplier.default).toBe("2");
  expect(definitions.enableArchivedFileCleanup.default).toBe(false);
  expect(definitions.clearArchivedFilesAfterDays.default).toBe("14");
  expect(definitions.enableAutomatedExportDelete.default).toBe(false);
  expect(definitions.exportDeleteAfterDays.default).toBe("30");
  expect(definitions.exportDir.default).toBe("");
  expect(definitions.retentionMaxPerRun.default).toBe("50");
  expect(definitions.activeStorageGraceMinutes.default).toBe("15");
  const first = data.get("installed-at");
  await plugin(bb);
  expect(data.get("installed-at")).toBe(first);
  expect(service).toHaveBeenCalledWith(
    "sweeper",
    expect.objectContaining({ start: expect.any(Function) }),
  );
  expect(register).toHaveBeenCalled();
});

it("status returns fresh exclusion counts and preserves existing settings and install time", async () => {
  const saved = {
    inactivityDays: "14",
    keepThreadIds: '["thr_kept"]',
    detachActiveDescendants: false,
    dryRun: false,
  };
  const data = new Map<string, unknown>([["installed-at", 123], ["permanent-migration-v1", true]]);
  const set = vi.fn(async () => {});
  const archive = vi.fn();
  const update = vi.fn();
  const list = vi.fn(async ({ archived }: { archived: boolean }) => archived ? [] : [
    {
      activity: {},
      id: "thr_upper",
      title: "DB",
      titleFallback: null,
      pinnedAt: null,
      archivedAt: null,
      deletedAt: null,
    },
    {
      activity: {},
      id: "thr_kept",
      title: "📌 lowercase",
      pinnedAt: 1,
      archivedAt: null,
      deletedAt: null,
    },
  ]);
  const events = vi.fn(async () => []);
  const envStatus = vi.fn(async () => ({
    outcome: "available",
    workspace: { workingTree: { hasUncommittedChanges: false } },
  }));
  const register = vi.fn();
  const bb = {
    settings: { define: () => ({ get: async () => saved }) },
    storage: { kv: { get: async (key: string) => data.get(key), set } },
    background: { service: vi.fn() }, onDispose: vi.fn(),
    cli: { register },
    sdk: { plugins,
      threads: {
        list,
        archive,
        update,
        events: { list: events },
        experimental_listPluginMetadata: async () => ({ threads: [] }),
      },
      environments: { status: envStatus },
    },
  } as unknown as BbPluginApi;
  await plugin(bb);
  const command = register.mock.calls[0][0];
  const result = await command.run(["status"], {
    signal: new AbortController().signal,
  });
  const status = JSON.parse(result.stdout);
  expect(status.plannedBranches).toBeNull();
  expect(status.plannedBranchesAt).toBeNull();
  expect(status.plannedBranchesNote).toMatch(/no completed full sweep/i);
  expect(events).not.toHaveBeenCalled();
  expect(envStatus).not.toHaveBeenCalled();
  expect(status.exclusions).toEqual({
    scanned: 2,
    reasons: { pinned: 1, pinPrefix: 1, permanent: 0, keepThreadIds: 1, automation: 0, automationsUnavailable: 0 },
    overlapping: true,
  });
  expect(status.config).toEqual({
    ...saved,
    inactivityDays: 14,
    childMinDepth: 3,
    childInactivityHours: 6,
    keepThreadIds: ["thr_kept"],
    sinceInstallAt: 123,
    unarchiveGraceMultiplier: 2,
    enableArchivedFileCleanup: false,
    clearArchivedFilesAfterDays: 14,
    enableAutomatedExportDelete: false,
    exportDeleteAfterDays: 30,
    exportDir: "",
    automatedOriginPluginIds: [
      "workflows",
      "automations",
      "automation-catalog",
      "oxi-autopilot",
      "aim-growth",
    ],
    retentionMaxPerRun: 50,
    activeStorageGraceMinutes: 15,
  });
  expect(set).not.toHaveBeenCalled();
  expect(archive).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it("status reads plannedBranches and timestamp from the last full plan without probing 200 threads or environments", async () => {
  const liveRows = Array.from({ length: 200 }, (_, i) => ({
    id: `thr_live_${i}`,
    title: i < 3 ? `📌 pinned ${i}` : `thread ${i}`,
    titleFallback: null,
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    sourceThreadId: null,
    visibility: "visible",
    latestAttentionAt: 1_000,
    status: "idle",
    pinnedAt: i < 2 ? 10 : null,
    archivedAt: null,
    deletedAt: null,
    environmentId: `env_${i}`,
    environmentIsWorktree: true,
    queuedWork: "none",
    hasPendingInteraction: false,
    activity: {},
  }));
  const archivedRows = Array.from({ length: 200 }, (_, i) => ({
    ...liveRows[0],
    id: `thr_arch_${i}`,
    pinnedAt: null,
    title: `archived ${i}`,
    archivedAt: 500,
    environmentId: `env_arch_${i}`,
  }));
  const allRows = [...liveRows, ...archivedRows];
  const lastAt = 1_700_000_123_000;
  const data = new Map<string, unknown>([
    ["installed-at", 123],
    ["permanent-migration-v1", true],
    ["last-full-plan", { at: lastAt, plannedBranches: { root: 4, child: 17 } }],
    ["last-sweep", { at: lastAt + 1, plannedBranches: { root: 4, child: 0 } }],
  ]);
  const list = vi.fn(async ({ archived, offset, limit }: { archived?: boolean; offset: number; limit: number }) =>
    allRows
      .filter((r) => archived === undefined || archived === (r.archivedAt !== null))
      .slice(offset, offset + limit),
  );
  const metaList = vi.fn(async () => ({
    threads: [{ threadId: "thr_live_10", metadata: { permanent: true } }],
  }));
  const events = vi.fn(async () => []);
  const envStatus = vi.fn(async () => ({
    outcome: "available",
    workspace: { workingTree: { hasUncommittedChanges: false } },
  }));
  const register = vi.fn();
  const bb = {
    settings: {
      define: (defs: Record<string, { default: unknown }>) => ({
        get: async () => Object.fromEntries(Object.entries(defs).map(([k, v]) => [k, v.default])),
      }),
    },
    storage: { kv: { get: async (key: string) => data.get(key), set: vi.fn(async () => {}) } },
    background: { service: vi.fn() }, onDispose: vi.fn(),
    cli: { register },
    sdk: { plugins,
      threads: {
        list,
        events: { list: events },
        experimental_listPluginMetadata: metaList,
      },
      environments: { status: envStatus },
    },
  } as unknown as BbPluginApi;
  await plugin(bb);
  const result = await register.mock.calls[0][0].run(["status"], {
    signal: new AbortController().signal,
  });
  const parsed = JSON.parse(result.stdout);
  expect(parsed.plannedBranches).toEqual({ root: 4, child: 17 });
  expect(parsed.plannedBranchesAt).toBe(lastAt);
  expect(parsed.plannedBranchesNote).toBeUndefined();
  expect(parsed.exclusions).toEqual({
    scanned: 200,
    reasons: { pinned: 2, pinPrefix: 3, permanent: 1, keepThreadIds: 0, automation: 0, automationsUnavailable: 0 },
    overlapping: true,
  });
  expect(list).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ archived: false }));
  expect(metaList).toHaveBeenCalledTimes(1);
  expect(events).not.toHaveBeenCalled();
  expect(envStatus).not.toHaveBeenCalled();
});

it("resolves childInactivityHours with legacy childInactivityDays compatibility and fail-closed validation", async () => {
  const HOUR = 3_600_000;
  const now = 100 * 86_400_000;
  vi.useFakeTimers();
  vi.setSystemTime(now);
  try {
    const runWithSettings = async (override: Record<string, unknown>, childQuietHours: number) => {
      const rows = [
        {
          id: "root", title: "root", titleFallback: null, parentThreadId: null,
          lifecycleOwnerThreadId: null, sourceThreadId: null, visibility: "visible",
          archivedAt: null, deletedAt: null, pinnedAt: null, latestAttentionAt: now,
          status: "idle", queuedWork: "none", hasPendingInteraction: false, activity: {},
        },
        {
          id: "branch", title: "branch", titleFallback: null, parentThreadId: "root",
          lifecycleOwnerThreadId: null, sourceThreadId: null, visibility: "visible",
          archivedAt: null, deletedAt: null, pinnedAt: null, latestAttentionAt: now,
          status: "idle", queuedWork: "none", hasPendingInteraction: false, activity: {},
        },
        {
          id: "leaf", title: "leaf", titleFallback: null, parentThreadId: "branch",
          lifecycleOwnerThreadId: null, sourceThreadId: null, visibility: "visible",
          archivedAt: null, deletedAt: null, pinnedAt: null,
          latestAttentionAt: now - childQuietHours * HOUR,
          status: "idle", queuedWork: "none", hasPendingInteraction: false, activity: {},
        },
      ];
      const { bb, run } = makeHost({
        rows: rows as never,
        settings: override,
        threads: {
          list: async () => rows,
          events: { list: async () => [] },
        },
      });
      await plugin(bb);
      const res = await run(["run", "--dry-run"], new AbortController().signal);
      return JSON.parse(res.stdout);
    };

    // Neither set -> default 6 hours.
    expect((await runWithSettings({}, 6)).plannedBranches.child).toBe(1);
    expect((await runWithSettings({}, 5.9)).plannedBranches.child).toBe(0);

    // Owner explicitly changed legacy childInactivityDays=2 -> stays 48h (does not silently drop to 6h).
    const legacy2 = await runWithSettings({ childInactivityDays: "2" }, 24);
    expect(legacy2.config).toMatchObject({ childInactivityHours: 48, childInactivityDays: 2 });
    expect(legacy2.plannedBranches.child).toBe(0);
    expect((await runWithSettings({ childInactivityDays: "2" }, 48)).plannedBranches.child).toBe(1);

    // Owner explicitly set legacy childInactivityDays=1 -> stays 24h.
    expect((await runWithSettings({ childInactivityDays: "1" }, 12)).plannedBranches.child).toBe(0);
    expect((await runWithSettings({ childInactivityDays: "1" }, 24)).plannedBranches.child).toBe(1);

    // Explicit childInactivityHours wins over legacy childInactivityDays (even when set to "6").
    const override6 = await runWithSettings({ childInactivityHours: "6", childInactivityDays: "2" }, 6);
    expect(override6.config).toMatchObject({ childInactivityHours: 6, childInactivityDays: 2 });
    expect(override6.plannedBranches.child).toBe(1);

    // An unset errorInactivityHours is not reported; a set one is.
    expect(override6.config).not.toHaveProperty("errorInactivityHours");
    expect((await runWithSettings({ errorInactivityHours: " 24 " }, 6)).config)
      .toMatchObject({ errorInactivityHours: 24 });

    // Invalid values fail closed even when the other setting is valid.
    for (const bad of [
      { childInactivityHours: "0" },
      { childInactivityHours: "-3" },
      { childInactivityHours: "abc" },
      { childInactivityHours: "876001" },
      { childInactivityHours: "6", childInactivityDays: "0" },
      { childInactivityDays: "nope" },
      { errorInactivityHours: "0" },
      { errorInactivityHours: "abc" },
      { errorInactivityHours: "876001" },
    ]) {
      await expect(runWithSettings(bad, 24)).rejects.toThrow();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("records thread.unarchived events and exposes retention --dry-run CLI command", async () => {
  const data = new Map<string, unknown>([
    ["installed-at", 123],
    ["permanent-migration-v1", true],
  ]);
  const listeners = new Map<string, (payload: unknown) => Promise<void>>();
  const meta = new Map<string, Record<string, unknown>>();
  const register = vi.fn();
  const bb = {
    settings: {
      define: (defs: Record<string, { default: unknown }>) => ({
        get: async () =>
          Object.fromEntries(
            Object.entries(defs).map(([k, v]) => [k, v.default]),
          ),
      }),
    },
    storage: {
      kv: {
        get: async (key: string) => data.get(key),
        set: async (key: string, value: unknown) => {
          data.set(key, value);
        },
      },
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    events: {
      on: (name: string, fn: (payload: unknown) => Promise<void>) => {
        listeners.set(name, fn);
      },
    },
    background: { service: vi.fn() }, onDispose: vi.fn(),
    cli: { register },
    sdk: { plugins,
      threads: {
        list: vi.fn(async () => []),
        getPluginMetadata: vi.fn(async ({ threadId }: { threadId: string }) => meta.get(threadId) ?? {}),
        updatePluginMetadata: vi.fn(
          async ({ threadId, set }: { threadId: string; set?: Record<string, unknown> }) => {
            meta.set(threadId, { ...(meta.get(threadId) ?? {}), ...set });
          },
        ),
        experimental_listPluginMetadata: vi.fn(async () => ({ threads: [] })),
      },
    },
  } as unknown as BbPluginApi;

  await plugin(bb);
  const onUnarchive = listeners.get("thread.unarchived");
  expect(onUnarchive).toBeDefined();
  await onUnarchive!({ thread: { id: "thr_returned" } });
  expect(meta.get("thr_returned")).toEqual(
    expect.objectContaining({ unarchiveCount: 1, lastUnarchivedAt: expect.any(Number) }),
  );

  const command = register.mock.calls[0][0];
  const res = await command.run(["retention", "--dry-run"], {
    signal: new AbortController().signal,
  });
  expect(res.exitCode).toBe(0);
  const parsed = JSON.parse(res.stdout);
  expect(parsed.dryRun).toBe(true);
  expect(parsed.fileCleanup.clearedCount).toBe(0);
  expect(parsed.exportDelete.deletedCount).toBe(0);
});

it("runs root and child sweeps hourly, skips duplicate child sweep on same-hour reload, and keeps root threshold at 14 days", async () => {
  const HOUR = 3_600_000;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-20T22:30:00Z"));
  const data = new Map<string, unknown>([["installed-at", 1], ["permanent-migration-v1", true]]);
  const row = (id: string, parentThreadId: string | null, hoursAgo: number) => ({
    id, parentThreadId, lifecycleOwnerThreadId: null, sourceThreadId: null,
    title: id, archivedAt: null, deletedAt: null, visibility: "visible", pinnedAt: null,
    latestAttentionAt: Date.now() - hoursAgo * HOUR, status: "idle",
    queuedWork: "none", hasPendingInteraction: false, activity: {},
  });
  const rows = [
    row("root", null, 0),
    row("branch", "root", 0),
    row("leaf", "branch", 6),
    row("young-root", null, 12),
    row("independent", null, 20 * 24),
    row("permanent", null, 20 * 24),
  ];
  const service = vi.fn();
  const register = vi.fn();
  const error = vi.fn();
  const eventsList = vi.fn(async () => []);
  const bb = {
    settings: { define: (defs: Record<string, { default: unknown }>) => ({
      get: async () => Object.fromEntries(Object.entries(defs).map(([k, v]) => [k, v.default])),
    }) },
    sdk: { plugins, threads: {
      list: async ({ archived, limit, offset }: { archived: boolean; limit: number; offset: number }) =>
        archived ? [] : rows.slice(offset, offset + limit),
      events: { list: eventsList },
      experimental_listPluginMetadata: async () => ({ threads: [{ threadId: "permanent", metadata: { permanent: true } }] }),
    } },
    storage: { kv: { get: async (k: string) => data.get(k), set: async (k: string, v: unknown) => data.set(k, v) } },
    cli: { register }, background: { service }, onDispose: vi.fn(), log: { info: vi.fn(), warn: vi.fn(), error },
  } as unknown as BbPluginApi;
  let controller = new AbortController();
  let running: Promise<void> | undefined;
  try {
    await plugin(bb);
    running = service.mock.calls[0][1].start(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    // 22:30Z: first hourly pass includes children (leaf at 6h), ignores young-root at 12h.
    expect(data.get("last-sweep")).toMatchObject({ plannedBranches: { root: 1, child: 1 } });
    expect(data.get("last-child-sweep-hour")).toBe("2026-01-20T22");
    controller.abort();
    await running;

    // Reload within the same UTC hour (22:45Z): must NOT run an extra child sweep.
    vi.setSystemTime(new Date("2026-01-20T22:45:00Z"));
    await plugin(bb);
    controller = new AbortController();
    running = service.mock.calls[1][1].start(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(data.get("last-sweep")).toMatchObject({ at: Date.now(), plannedBranches: { root: 1, child: 0 } });
    // That pass did not look at children, so status keeps the last full plan and its time.
    const reloaded = JSON.parse(
      (await register.mock.calls[1][0].run(["status"], { signal: controller.signal })).stdout,
    );
    expect(reloaded).toMatchObject({
      plannedBranches: { root: 1, child: 1 },
      plannedBranchesAt: Date.parse("2026-01-20T22:30:00Z"),
    });

    // Advance 15m to 23:00Z (next UTC hour): child sweep runs again!
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    const at23 = Date.now();
    expect(data.get("last-sweep")).toMatchObject({ at: at23, plannedBranches: { root: 1, child: 1 } });
    expect(data.get("last-child-sweep-hour")).toBe("2026-01-20T23");

    // status reads plannedBranches and its timestamp from the last full plan without probing events.
    eventsList.mockClear();
    const statusOut = JSON.parse(
      (await register.mock.calls[1][0].run(["status"], { signal: controller.signal })).stdout,
    );
    expect(statusOut).toMatchObject({
      plannedBranches: { root: 1, child: 1 },
      plannedBranchesAt: at23,
      exclusions: { reasons: { permanent: 1 } },
    });
    expect(eventsList).not.toHaveBeenCalled();

    // Advance 60m to 00:00Z (next hour across midnight): child sweep runs again.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(data.get("last-sweep")).toMatchObject({ at: Date.now(), plannedBranches: { root: 1, child: 1 } });
    expect(data.get("last-child-sweep-hour")).toBe("2026-01-21T00");

    const extra = Array.from({ length: 105 }, (_, i) => row("leaf-" + i, "branch", 7));
    rows.push(...extra);
    const command = register.mock.calls[1][0];
    const context = { signal: controller.signal };
    const listed = JSON.parse((await command.run(["run", "--dry-run", "--list-ids"], context)).stdout);
    expect(listed.config).toMatchObject({ childMinDepth: 3, childInactivityHours: 6 });
    expect(listed.plannedBranchIds.root).toEqual(["independent"]);
    expect(listed.plannedBranchIds.child.sort()).toEqual(["leaf", ...extra.map(r => r.id)].sort());
    expect(listed.truncated).toBe(true);
    expect(listed.candidates).toHaveLength(100);
    expect(data.get("last-sweep")).not.toHaveProperty("plannedBranchIds");
    await expect(command.run(["run", "--list-ids"], context)).rejects.toThrow("--list-ids requires --dry-run");
    expect(error).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    await running;
    vi.useRealTimers();
  }
});

/** A root with an active branch and one child quiet for seven hours. */
function sweepHost(initial: [string, unknown][] = [], settings: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>([["installed-at", 1], ["permanent-migration-v1", true], ...initial]);
  const row = (id: string, parentThreadId: string | null, hoursAgo: number) => ({
    id, parentThreadId, title: id, titleFallback: null, lifecycleOwnerThreadId: null, sourceThreadId: null,
    archivedAt: null as number | null, deletedAt: null, visibility: "visible", pinnedAt: null,
    latestAttentionAt: Date.now() - hoursAgo * 3_600_000, status: "idle",
    queuedWork: "none", hasPendingInteraction: false, activity: {},
  });
  const rows = [row("root", null, 0), row("branch", "root", 0), row("leaf", "branch", 7), row("target", "root", 0)];
  const archive = vi.fn(async ({ threadId }: { threadId: string }) => {
    rows.find((r) => r.id === threadId)!.archivedAt = Date.now();
  });
  const service = vi.fn();
  const register = vi.fn();
  const bb = {
    settings: { define: (defs: Record<string, { default: unknown }>) => ({
      get: async () => ({ ...Object.fromEntries(Object.entries(defs).map(([k, v]) => [k, v.default])), ...settings }),
    }) },
    storage: { kv: { get: async (k: string) => data.get(k), set: async (k: string, v: unknown) => { data.set(k, v); } } },
    background: { service }, onDispose: vi.fn(), cli: { register }, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    sdk: { plugins, threads: {
      list: async ({ archived, offset, limit }: { archived?: boolean; offset: number; limit: number }) =>
        rows.filter((r) => archived === undefined || archived === (r.archivedAt !== null)).slice(offset, offset + limit),
      archive, events: { list: async () => [] },
      experimental_listPluginMetadata: async () => ({ threads: [] }),
    } },
  } as unknown as BbPluginApi;
  const cli = async (...args: string[]) =>
    JSON.parse((await register.mock.calls.at(-1)![0].run(args, { signal: new AbortController().signal })).stdout);
  /** Loads the plugin again and starts its background service. */
  const start = async () => {
    await plugin(bb);
    const controller = new AbortController();
    const running = service.mock.calls.at(-1)![1].start(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    return async () => { controller.abort(); await running; };
  };
  return { bb, data, rows, archive, cli, start };
}

it("status reports no plan rather than zero children until a full pass has run", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-20T22:30:00Z"));
  try {
    // 0.2.12 left only last-sweep, which may come from a pass without children or from prune.
    const h = sweepHost([
      ["last-child-sweep-hour", "2026-01-20T22"],
      ["last-sweep", { at: 5, plannedBranches: { root: 3, child: 0 } }],
    ]);
    const stop = await h.start();
    expect(h.data.get("last-sweep")).toMatchObject({ at: Date.now(), plannedBranches: { root: 0, child: 0 } });
    expect(await h.cli("status")).toMatchObject({
      plannedBranches: null, plannedBranchesAt: null, plannedBranchesNote: expect.stringMatching(/no completed full sweep/i),
    });
    expect((await h.cli("run", "--dry-run")).plannedBranches).toEqual({ root: 0, child: 1 });
    expect(await h.cli("status")).toMatchObject({ plannedBranches: { root: 0, child: 1 }, plannedBranchesAt: Date.now() });
    await stop();
  } finally { vi.useRealTimers(); }
});

it("prune does not replace the sweep plan shown by status", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-20T22:30:00Z"));
  try {
    const h = sweepHost();
    await plugin(h.bb);
    await h.cli("run", "--dry-run");
    const plannedAt = Date.now();
    vi.advanceTimersByTime(60_000);
    await h.cli("prune", "target", "--dry-run");
    expect(await h.cli("status")).toMatchObject({ plannedBranches: { root: 0, child: 1 }, plannedBranchesAt: plannedAt });
  } finally { vi.useRealTimers(); }
});

it("a failed pass leaves no hour mark, so a reload in the same hour checks children again", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-20T22:30:00Z"));
  try {
    const h = sweepHost([], { dryRun: false });
    h.archive.mockRejectedValueOnce(new Error("archive failed"));
    const stop = await h.start();
    expect(h.archive).toHaveBeenCalledTimes(1);
    expect(h.data.get("last-child-sweep-hour")).toBeUndefined();
    await stop();
    await (await h.start())();
    expect(h.rows[2].archivedAt).toBe(Date.now());
    expect(h.data.get("last-child-sweep-hour")).toBe("2026-01-20T22");
  } finally { vi.useRealTimers(); }
});

it("refuses to run two sweep or retention passes concurrently", async () => {
  let releaseList!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  let started!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    started = resolve;
  });
  let firstCall = true;
  const { bb, run } = makeHost({
    threads: {
      list: async () => {
        if (firstCall) {
          firstCall = false;
          started();
          await gate;
        }
        return [];
      },
      events: { list: async () => [] },
    },
  });
  await plugin(bb);
  const first = run(["run", "--dry-run"], new AbortController().signal);
  await inFlight;
  await expect(run(["run", "--dry-run"], new AbortController().signal)).rejects.toThrow("already running");
  await expect(run(["retention", "--dry-run"], new AbortController().signal)).rejects.toThrow("already running");
  releaseList();
  expect((await first).exitCode).toBe(0);
  expect((await run(["run", "--dry-run"], new AbortController().signal)).exitCode).toBe(0);
});

it("manages permanent metadata through the registered CLI without changing other protections", async () => {
  const register = vi.fn();
  const ids = Array.from({ length: 101 }, (_, index) => "thr_example" + index);
  const rows = ids.map(id => ({ id, archivedAt: null, deletedAt: null as number | null }));
  rows[5].deletedAt = 1;
  const metadata = new Map<string, { permanent: boolean; unarchiveCount: number }>([
    [ids[100], { permanent: true, unarchiveCount: 2 }],
    [ids[5], { permanent: true, unarchiveCount: 0 }],
  ]);
  const get = vi.fn(async ({ threadId }) => rows.find(row => row.id === threadId));
  const update = vi.fn(async ({ threadId, set }) => {
    metadata.set(threadId, { ...metadata.get(threadId), ...set });
  });
  const bb = {
    settings: { define: (defaults: Record<string, { default: unknown }>) => ({
      get: async () => Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, v.default])),
    }) },
    storage: { kv: { get: async () => 1 } }, background: { service: vi.fn() }, onDispose: vi.fn(), cli: { register },
    sdk: { plugins, threads: {
      list: async ({ offset, limit, archived }: { offset: number; limit: number; archived: boolean }) =>
        archived ? [] : rows.slice(offset, offset + limit),
      experimental_listPluginMetadata: async ({ threadIds }: { threadIds: string[] }) => ({
        threads: threadIds.filter(id => metadata.has(id)).map(threadId => ({ threadId, metadata: metadata.get(threadId) })),
      }),
      get, updatePluginMetadata: update,
    } },
  } as unknown as BbPluginApi;
  await plugin(bb);
  const run = (...args: string[]) => register.mock.calls[0][0].run(["permanent", ...args], {
    signal: new AbortController().signal,
  });
  expect(JSON.parse((await run("list")).stdout)).toEqual([ids[100]]);
  for (const invalid of ["thr_missing", ids[5]]) {
    expect((await run("set", ids[0], invalid)).exitCode).not.toBe(0);
    expect(update).not.toHaveBeenCalled();
  }
  expect((await run("set")).exitCode).not.toBe(0);
  expect(JSON.parse((await run("set", ids[0], ids[1], ids[0])).stdout).updated).toEqual(ids.slice(0, 2));
  expect(update).toHaveBeenCalledTimes(2);
  expect(JSON.parse((await run("unset", ids[0], ids[100])).stdout).updated).toEqual([ids[0], ids[100]]);
  expect(metadata.get(ids[100])).toEqual({ permanent: false, unarchiveCount: 2 });
  expect(JSON.parse((await run("list")).stdout)).toEqual([ids[1]]);
  update.mockImplementationOnce(async () => {}).mockRejectedValueOnce(new Error("unavailable"));
  const partial = await run("set", ids[0], ids[1]);
  expect(partial.exitCode).toBe(1);
  expect(JSON.parse(partial.stdout)).toMatchObject({ updated: [ids[0]], failed: ids[1] });
});

it("carries deferred active storage over to the next retention run", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "aa-server-"));
  try {
    const rows = Array.from({ length: 101 }, (_, index) => ({
      id: `thr_${String(index).padStart(3, "0")}`, title: "old", titleFallback: null,
      parentThreadId: null, lifecycleOwnerThreadId: null, sourceThreadId: null,
      visibility: "visible", originKind: null, originPluginId: null,
      archivedAt: 1, deletedAt: null, pinnedAt: null, status: "idle",
      queuedWork: "none", queuedMessageCount: 0, activeBackgroundAgentCount: 0,
      hasPendingInteraction: false, activity: {}, environmentId: null, environmentHostId: null,
    }));
    const dirOf = (id: string) => path.join(dataDir, "thread-storage", id);
    for (const { id } of rows) {
      mkdirSync(dirOf(id), { recursive: true });
      writeFileSync(path.join(dirOf(id), "file"), "x");
    }
    const cold = dirOf("thr_100");
    for (const entry of [path.join(cold, "file"), cold]) utimesSync(entry, 1, 1);
    const register = vi.fn();
    const bb = {
      server: { experimental_dataDir: dataDir },
      settings: { define: (defs: Record<string, { default: unknown }>) => ({
        get: async () => ({
          ...Object.fromEntries(Object.entries(defs).map(([k, v]) => [k, v.default])),
          dryRun: false, enableArchivedFileCleanup: true,
        }),
      }) },
      storage: { kv: { get: async () => 1, set: async () => {} } },
      background: { service: vi.fn() }, onDispose: vi.fn(), cli: { register },
      sdk: { plugins, threads: {
        list: async ({ archived, offset, limit }: { archived?: boolean; offset: number; limit: number }) =>
          archived === false ? [] : rows.slice(offset, offset + limit),
        get: async ({ threadId }: { threadId: string }) => rows.find((r) => r.id === threadId),
        getPluginMetadata: async () => ({}),
        experimental_listPluginMetadata: async () => ({ threads: [] }),
      } },
    } as unknown as BbPluginApi;
    await plugin(bb);
    const run = () => register.mock.calls[0][0].run(["retention"], { signal: new AbortController().signal });
    expect(JSON.parse((await run()).stdout).fileCleanup.skipped["recently-modified"]).toBe(100);
    expect(existsSync(cold)).toBe(true);
    expect(JSON.parse((await run()).stdout).fileCleanup.clearedCount).toBe(1);
    expect(existsSync(cold)).toBe(false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30_000);

const oldThread = (id: string) => ({
  id, title: "old", titleFallback: null, originPluginId: "workflows", originKind: null,
  parentThreadId: null, lifecycleOwnerThreadId: null, sourceThreadId: null, visibility: "visible",
  archivedAt: 1, deletedAt: null, pinnedAt: null, status: "idle", queuedWork: "none",
  queuedMessageCount: 0, activeBackgroundAgentCount: 0, hasPendingInteraction: false,
  activity: {}, environmentId: null, environmentHostId: null,
});

function makeHost(options: {
  rows?: ReturnType<typeof oldThread>[];
  dataDir?: string;
  settings?: Record<string, unknown>;
  threads?: Record<string, unknown>;
} = {}) {
  const { rows = [], dataDir, settings, threads } = options;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = vi.fn();
  const register = vi.fn();
  const bb = {
    server: { experimental_dataDir: dataDir },
    settings: { define: (defs: Record<string, { default: unknown }>) => ({
      get: async () => ({
        ...Object.fromEntries(Object.entries(defs).map(([k, v]) => [k, v.default])), ...settings,
      }),
    }) },
    storage: { kv: { get: async () => 1, set: async () => {} } },
    background: { service }, onDispose: vi.fn(), cli: { register }, log,
    sdk: { plugins, threads: {
      list: async ({ archived, offset, limit }: { archived?: boolean; offset: number; limit: number }) =>
        archived === false ? [] : rows.slice(offset, offset + limit),
      get: async ({ threadId }: { threadId: string }) => rows.find((r) => r.id === threadId),
      getPluginMetadata: async () => ({}),
      experimental_listPluginMetadata: async () => ({ threads: [] }),
      ...threads,
    } },
  } as unknown as BbPluginApi;
  /** Runs one background pass until it has logged a failure or the retention summary. */
  const pass = async () => {
    const controller = new AbortController();
    const running = service.mock.calls[0][1].start(controller.signal);
    try {
      await vi.waitFor(() => expect(
        log.error.mock.calls.length > 0 || log.info.mock.calls.some(([line]) => line.startsWith("retention:")),
      ).toBe(true), 10_000);
    } finally {
      controller.abort();
      await running;
    }
  };
  const run = (args: string[], signal: AbortSignal) => register.mock.calls[0][0].run(args, { signal });
  return { bb, log, pass, run };
}

it.skipIf(process.geteuid?.() === 0)("logs which retention actions are off, what blocks files and why they failed", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "aa-log-"));
  const closed = path.join(dataDir, "thread-storage", "thr_closed", "closed");
  try {
    const rows = ["thr_cold", "thr_closed", "thr_broken"].map(oldThread);
    mkdirSync(closed, { recursive: true });
    for (const { id } of rows) {
      const dir = path.dirname(closed).replace("thr_closed", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "file"), "x");
      for (const entry of [path.join(dir, "file"), dir]) utimesSync(entry, 1, 1);
    }
    chmodSync(closed, 0);
    const { bb, log, pass } = makeHost({
      rows, dataDir,
      settings: { dryRun: false, enableArchivedFileCleanup: true },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          if (threadId === "thr_broken") throw new Error("not available");
          return rows.find((r) => r.id === threadId);
        },
      },
    });
    await plugin(bb);
    await pass();
    expect(log.info).toHaveBeenLastCalledWith(
      "retention: files=1/2 (1B), not-removable=1, deleted=off, errors=1, dryRun=false",
    );
    expect(log.warn.mock.calls).toEqual([["retention: file-cleanup thr_broken: not available"]]);
    expect(log.error).not.toHaveBeenCalled();
  } finally {
    chmodSync(closed, 0o755);
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("logs file cleanup as off when only verified deletion is enabled", async () => {
  const { bb, log, pass } = makeHost({
    settings: { dryRun: false, enableAutomatedExportDelete: true, exportDir: "/synthetic-exports" },
  });
  await plugin(bb);
  await pass();
  expect(log.info).toHaveBeenLastCalledWith("retention: files=off, deleted=0/0, errors=0, dryRun=false");
});

it("logs why a request of the background pass failed", async () => {
  const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  const { bb, log, pass } = makeHost({
    threads: { list: async () => { throw new TypeError("fetch failed", { cause }); } },
  });
  await plugin(bb);
  await pass();
  expect(log.error.mock.calls).toEqual([["TypeError: fetch failed (ECONNRESET)"]]);
});

/** Hangs up while the first thread list is read, like a caller with a timeout of its own. */
function hangUpDuringList() {
  const caller = new AbortController();
  const list = vi.fn(async ({ signal }: { signal?: AbortSignal }) => {
    caller.abort(new Error("Client connection prematurely closed."));
    signal?.throwIfAborted();
    return [] as ReturnType<typeof oldThread>[];
  });
  return { caller, list };
}

it.each([
  ["permanent list", "permanent list"],
  ["status", "status"],
  ["run --dry-run", "run --dry-run"],
  ["prune thr_example --dry-run", "prune --dry-run"],
  ["retention --dry-run", "retention --dry-run"],
])("does not fail when the caller of %s disconnects", async (command, name) => {
  const args = command.split(" ");
  const { caller, list } = hangUpDuringList();
  // The flag alone makes it a preview, also where real actions are enabled.
  const { bb, log, run } = makeHost({ settings: { dryRun: false }, threads: { list } });
  await plugin(bb);
  expect(await run(args, caller.signal)).toMatchObject({ exitCode: 130 });
  expect(log.info.mock.calls).toEqual([
    [expect.stringMatching(new RegExp(`^${name}: caller disconnected after \\d+\\.\\ds$`))],
  ]);
  // Not "already running": the interrupted command has released the plugin.
  list.mockRejectedValue(new Error("not available"));
  await expect(run(args, new AbortController().signal)).rejects.toThrow("not available");
  expect(log.info).toHaveBeenCalledTimes(1);
});

it.each([
  ["run", false],
  ["prune thr_example", false],
  ["retention", false],
  // The dryRun setting does not count: the caller has asked for real actions.
  ["run", true],
  ["prune thr_example", true],
  ["retention", true],
])("still fails when the caller of %s without --dry-run disconnects (dryRun setting: %s)", async (command, dryRun) => {
  const args = command.split(" ");
  const { caller, list } = hangUpDuringList();
  const { bb, log, run } = makeHost({ settings: { dryRun }, threads: { list } });
  await plugin(bb);
  await expect(run(args, caller.signal)).rejects.toThrow("Client connection prematurely closed.");
  expect(log.info).not.toHaveBeenCalled();
  list.mockRejectedValue(new Error("not available"));
  await expect(run(args, new AbortController().signal)).rejects.toThrow("not available");
});

it("keeps the exit code and the JSON report of a prune preview", async () => {
  const { bb, run } = makeHost();
  await plugin(bb);
  const result = await run(["prune", "thr_missing", "--dry-run"], new AbortController().signal);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ dryRun: true, blockedCount: 1, candidateCount: 0 });
});
