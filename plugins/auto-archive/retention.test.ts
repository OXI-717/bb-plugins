import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  opendir,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { DAY } from "./policy.js";
import { EXPORT_FORMAT, validateExportDir } from "./export.js";
import { DEFAULT_AUTOMATED_ORIGIN_PLUGINS, type RetentionConfig } from "./retention-policy.js";
import {
  measureLocalThreadStorage,
  runRetention,
  type StorageScanLimits,
} from "./retention.js";

const NOW = 100 * DAY;
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const MINUTE = 60_000;

/** Backdate every entry below (and including) `target`, deepest first. */
async function ageTree(target: string, ageMs: number): Promise<void> {
  if ((await lstat(target)).isDirectory())
    for (const name of await readdir(target))
      await ageTree(path.join(target, name), ageMs);
  const at = new Date(Date.now() - ageMs);
  await utimes(target, at, at);
}

async function makeStorage(
  dataDir: string,
  threadId: string,
  ageMs = 60 * MINUTE,
): Promise<{ dir: string; file: string }> {
  const dir = path.join(dataDir, "thread-storage", threadId);
  const file = path.join(dir, "state", "job.lock");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "data");
  await ageTree(dir, ageMs);
  return { dir, file };
}

async function startProcess(code: string, cwd: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", code], {
    cwd,
    stdio: ["ignore", "pipe", "inherit"],
  });
  await once(child.stdout!, "data");
  return child;
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

interface MockRow {
  id: string;
  title: string | null;
  titleFallback: string | null;
  parentThreadId: string | null;
  lifecycleOwnerThreadId: string | null;
  sourceThreadId: string | null;
  visibility: "visible" | "hidden";
  originKind: "fork" | null;
  originPluginId: string | null;
  archivedAt: number | null;
  deletedAt: number | null;
  pinnedAt: number | null;
  status: string;
  queuedWork: "none" | "waiting" | "failed";
  queuedMessageCount: number;
  activeBackgroundAgentCount: number;
  hasPendingInteraction: boolean;
  activity: {
    activeBackgroundAgentCount: number;
    activeBackgroundCommandCount: number;
    activeGoalCount: number;
    activePlanModeCount: number;
    activeWorkflowCount: number;
  };
  environmentId: string | null;
  environmentHostId: string | null;
}

function makeRow(id: string, overrides: Partial<MockRow> = {}): MockRow {
  return {
    id,
    title: id,
    titleFallback: null,
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    sourceThreadId: null,
    visibility: "visible",
    originKind: null,
    originPluginId: null,
    archivedAt: NOW - 40 * DAY,
    deletedAt: null,
    pinnedAt: null,
    status: "idle",
    queuedWork: "none",
    queuedMessageCount: 0,
    activeBackgroundAgentCount: 0,
    hasPendingInteraction: false,
    activity: {
      activeBackgroundAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activeGoalCount: 0,
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
    },
    environmentId: null,
    environmentHostId: null,
    ...overrides,
  };
}

function makeHarness(
  rows: MockRow[],
  options: {
    dataDir: string;
    meta?: Record<string, Record<string, unknown>>;
    eventsByThread?: Record<string, { id: string; seq: number; threadId: string; type: string; createdAt: number; data: Record<string, unknown> }[]>;
    storageLocations?: Record<string, { hostId: string; storageRootPath: string }>;
    childCounts?: Record<string, number>;
    onBeforeGet?: (threadId: string, callIndex: number) => void;
  },
) {
  const rowMap = new Map(rows.map((r) => [r.id, r]));
  const metaMap = new Map(Object.entries(options.meta ?? {}));
  const deleteCalls: { threadId: string; childThreadsConfirmed: boolean }[] = [];
  const getCalls = new Map<string, number>();

  const bb = {
    server: { experimental_dataDir: options.dataDir },
    sdk: {
      threads: {
        list: vi.fn(
          async ({ archived, limit, offset }: { archived?: boolean; limit: number; offset: number }) =>
            [...rowMap.values()]
              .filter((r) => archived === undefined || archived === (r.archivedAt !== null))
              .slice(offset, offset + limit),
        ),
        get: vi.fn(async ({ threadId }: { threadId: string }) => {
          const count = (getCalls.get(threadId) ?? 0) + 1;
          getCalls.set(threadId, count);
          options.onBeforeGet?.(threadId, count);
          const row = rowMap.get(threadId);
          if (!row) throw new Error(`Missing thread ${threadId}`);
          return row;
        }),
        getPluginMetadata: vi.fn(async ({ threadId }: { threadId: string }) => {
          return metaMap.get(threadId) ?? {};
        }),
        experimental_listPluginMetadata: vi.fn(
          async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds
              .filter((id) => metaMap.has(id))
              .map((threadId) => ({ threadId, metadata: metaMap.get(threadId)! })),
          }),
        ),
        storageLocation: vi.fn(async ({ threadId }: { threadId: string }) => {
          const loc = options.storageLocations?.[threadId];
          if (!loc) throw new Error("No storage location");
          return loc;
        }),
        childSummary: vi.fn(async ({ threadId }: { threadId: string }) => ({
          nonDeletedChildCount: options.childCounts?.[threadId] ?? 0,
          unarchivedDescendantCount: 0,
        })),
        events: {
          list: vi.fn(
            async ({
              threadId,
              afterSeq,
              limit,
            }: {
              threadId: string;
              afterSeq?: string;
              limit?: string;
            }) => {
              const all = options.eventsByThread?.[threadId] ?? [];
              const minSeq = afterSeq !== undefined ? Number(afterSeq) : -Infinity;
              const pageLimit = Number(limit ?? "200");
              return all.filter((e) => e.seq > minSeq).slice(0, pageLimit);
            },
          ),
        },
        delete: vi.fn(
          async (args: { threadId: string; childThreadsConfirmed: boolean }) => {
            deleteCalls.push(args);
            rowMap.delete(args.threadId);
            return { ok: true as const };
          },
        ),
      },
    },
  } as unknown as BbPluginApi;

  return { bb, rowMap, metaMap, deleteCalls };
}

function makeConfig(
  overrides: Partial<RetentionConfig & { dryRun: boolean }> = {},
): RetentionConfig & { dryRun: boolean } {
  return {
    dryRun: false,
    keepThreadIds: [],
    unarchiveGraceMultiplier: 2,
    enableArchivedFileCleanup: false,
    clearArchivedFilesAfterDays: 14,
    enableAutomatedExportDelete: false,
    exportDeleteAfterDays: 30,
    exportDir: "",
    automatedOriginPluginIds: [...DEFAULT_AUTOMATED_ORIGIN_PLUGINS],
    retentionMaxPerRun: 50,
    activeStorageGraceMinutes: 15,
    ...overrides,
  };
}

describe("validateExportDir", () => {
  it("rejects relative paths, root, and parent traversal", () => {
    expect(validateExportDir("")).toBe("");
    expect(() => validateExportDir("relative/path")).toThrow();
    expect(() => validateExportDir("/")).toThrow();
    expect(() => validateExportDir("/tmp/a/../b")).toThrow();
    expect(validateExportDir("/tmp/bb-exports")).toBe("/tmp/bb-exports");
  });
});

describe("measureLocalThreadStorage", () => {
  it("refuses symlinked thread storage directories", async () => {
    const dataDir = await makeTempDir("aa-sym-");
    const tsRoot = path.join(dataDir, "thread-storage");
    const outside = await makeTempDir("aa-outside-");
    await mkdir(tsRoot, { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "keep me");
    await symlink(outside, path.join(tsRoot, "thr_symlink"));

    const m = await measureLocalThreadStorage(tsRoot, "thr_symlink");
    expect(m.exists).toBe(false);
    expect(m.skippedReason).toBe("not-a-directory");
    expect(m.newestMtimeMs).toBeNull();
  });

  it("reports the newest mtime across the directory, subdirectories, files and symlinks", async () => {
    const dataDir = await makeTempDir("aa-mtime-");
    const root = path.join(dataDir, "thread-storage");
    const { dir, file } = await makeStorage(dataDir, "thr_m", 100 * MINUTE);
    const newest = async () =>
      (await measureLocalThreadStorage(root, "thr_m")).newestMtimeMs;
    const base = Date.now();
    for (const [index, entry] of [dir, path.dirname(file), file].entries()) {
      const at = new Date(base - (50 - index) * MINUTE);
      await utimes(entry, at, at);
      expect(await newest()).toBe((await lstat(entry)).mtimeMs);
    }
    const link = path.join(dir, "link");
    await symlink("missing-target", link);
    const old = new Date(base - 90 * MINUTE);
    await utimes(dir, old, old);
    expect(await newest()).toBe((await lstat(link)).mtimeMs);
    expect((await measureLocalThreadStorage(root, "thr_absent")).newestMtimeMs).toBeNull();
  });
});

describe("measureLocalThreadStorage limits", () => {
  it("gives up without a usable result when a scan exceeds a limit", async () => {
    const dataDir = await makeTempDir("aa-scan-");
    const root = path.join(dataDir, "thread-storage");
    // Two entries below the root: state (depth 1) and state/job.lock.
    await makeStorage(dataDir, "thr_big");
    const measure = (limits?: Partial<StorageScanLimits>) =>
      measureLocalThreadStorage(root, "thr_big", undefined, limits);
    for (const limits of [{ timeoutMs: 0 }, { entries: 1 }, { depth: 0 }]) {
      expect(await measure(limits)).toEqual({
        exists: false,
        path: null,
        sizeBytes: 0,
        fileCount: 0,
        newestMtimeMs: null,
        skippedReason: "storage-scan-limit",
      });
    }
    for (const limits of [undefined, { entries: 2, depth: 1 }])
      expect((await measure(limits)).fileCount).toBe(1);
  });

  it("notices an abort inside a single flat directory", async () => {
    const dataDir = await makeTempDir("aa-scan-abort-");
    const { dir } = await makeStorage(dataDir, "thr_flat");
    await Promise.all(
      Array.from({ length: 200 }, (_, index) => writeFile(path.join(dir, `${index}`), "")),
    );
    let checks = 0;
    const signal = {
      throwIfAborted: () => {
        if (++checks > 3) throw new Error("aborted");
      },
    } as AbortSignal;
    await expect(
      measureLocalThreadStorage(path.join(dataDir, "thread-storage"), "thr_flat", signal),
    ).rejects.toThrow("aborted");
    const all = await measureLocalThreadStorage(
      path.join(dataDir, "thread-storage"),
      "thr_flat",
    );
    expect(all.fileCount).toBe(201);
  });

  it("takes a directory that vanishes during the scan as a change, not as blocked", async () => {
    const dataDir = await makeTempDir("aa-scan-vanish-");
    const { dir } = await makeStorage(dataDir, "thr_busy");
    await mkdir(path.join(dir, "other"));
    // The scan opens the last listed directory first, the other one is waiting.
    const listing = await opendir(dir);
    const waiting = path.join(dir, (await listing.read())!.name);
    await listing.close();
    let checks = 0;
    const signal = {
      throwIfAborted: () => {
        if (++checks === 2) rmSync(waiting, { recursive: true });
      },
    } as AbortSignal;
    expect(
      await measureLocalThreadStorage(path.join(dataDir, "thread-storage"), "thr_busy", signal),
    ).toMatchObject({ newestMtimeMs: Infinity, blockedBy: undefined });
  });
});

describe("runRetention", () => {
  it("previews file cleanup and export+delete without mutating anything when opt-in flags are false", async () => {
    const dataDir = await makeTempDir("aa-data-");
    const tsDir = path.join(dataDir, "thread-storage", "thr_manual_old");
    await mkdir(tsDir, { recursive: true });
    await writeFile(path.join(tsDir, "blob.bin"), Buffer.alloc(1024, 1));
    await ageTree(tsDir, 60 * MINUTE);

    const { bb, deleteCalls } = makeHarness(
      [
        makeRow("thr_manual_old", { archivedAt: NOW - 20 * DAY }),
        makeRow("thr_wf_old", {
          originPluginId: "workflows",
          archivedAt: NOW - 45 * DAY,
        }),
      ],
      { dataDir },
    );

    const report = await runRetention(
      bb,
      makeConfig({
        dryRun: false,
        enableArchivedFileCleanup: false,
        enableAutomatedExportDelete: false,
      }),
      { now: NOW, checkActiveUse: async () => "unused" },
    );

    expect(report.fileCleanup.candidateCount).toBe(1);
    expect(report.fileCleanup.clearedCount).toBe(0);
    expect(report.fileCleanup.reclaimableBytes).toBe(1024);
    expect(report.exportDelete.candidateCount).toBe(1);
    expect(report.exportDelete.deletedCount).toBe(0);
    expect(deleteCalls).toHaveLength(0);
    // File must still exist on disk
    expect((await readFile(path.join(tsDir, "blob.bin"))).byteLength).toBe(1024);
  });

  it("clears local archived thread-storage files when enabled while skipping permanent and remote-host threads", async () => {
    const dataDir = await makeTempDir("aa-clean-");
    const localDir = path.join(dataDir, "thread-storage", "thr_local_old");
    const permDir = path.join(dataDir, "thread-storage", "thr_perm_old");
    const remoteDir = path.join(dataDir, "thread-storage", "thr_remote_old");
    await mkdir(localDir, { recursive: true });
    await mkdir(permDir, { recursive: true });
    await mkdir(remoteDir, { recursive: true });
    await writeFile(path.join(localDir, "artifact.dat"), Buffer.alloc(2048, 2));
    await writeFile(path.join(permDir, "keep.dat"), Buffer.alloc(512, 3));
    await writeFile(path.join(remoteDir, "other.dat"), Buffer.alloc(512, 4));
    for (const dir of [localDir, permDir, remoteDir]) await ageTree(dir, 60 * MINUTE);

    const { bb } = makeHarness(
      [
        makeRow("thr_local_old", {
          archivedAt: NOW - 20 * DAY,
          environmentId: "env_local",
        }),
        makeRow("thr_perm_old", { archivedAt: NOW - 40 * DAY }),
        makeRow("thr_remote_old", {
          archivedAt: NOW - 40 * DAY,
          environmentId: "env_remote",
        }),
      ],
      {
        dataDir,
        meta: { thr_perm_old: { permanent: true } },
        storageLocations: {
          thr_local_old: { hostId: "host_local", storageRootPath: localDir },
          thr_remote_old: {
            hostId: "host_remote",
            storageRootPath: "/remote-host/data/thread-storage/thr_remote_old",
          },
        },
      },
    );

    const report = await runRetention(
      bb,
      makeConfig({
        dryRun: false,
        enableArchivedFileCleanup: true,
      }),
      { now: NOW, checkActiveUse: async () => "unused" },
    );

    expect(report.fileCleanup.clearedCount).toBe(1);
    expect(report.fileCleanup.reclaimedBytes).toBe(2048);
    expect(report.fileCleanup.skipped["remote-host-storage"]).toBe(1);
    expect(report.fileCleanup.skipped.permanent).toBe(1);
    expect((await measureLocalThreadStorage(path.join(dataDir, "thread-storage"), "thr_local_old")).exists).toBe(false);
    expect((await measureLocalThreadStorage(path.join(dataDir, "thread-storage"), "thr_perm_old")).exists).toBe(true);
    expect((await measureLocalThreadStorage(path.join(dataDir, "thread-storage"), "thr_remote_old")).exists).toBe(true);
  });

  it("exports verified .jsonl.gz + .sha256 archives before deleting automated threads bottom-up", async () => {
    const dataDir = await makeTempDir("aa-exp-data-");
    const exportDir = await makeTempDir("aa-exp-out-");
    const archivedAt = Date.UTC(2026, 7, 15, 12, 0, 0);
    const now = archivedAt + 40 * DAY;

    const { bb, deleteCalls } = makeHarness(
      [
        makeRow("thr_wf_parent", {
          originPluginId: "workflows",
          archivedAt,
        }),
        makeRow("thr_wf_child", {
          originPluginId: "workflows",
          parentThreadId: "thr_wf_parent",
          archivedAt,
        }),
        makeRow("thr_manual_keep", {
          originPluginId: null,
          archivedAt,
        }),
      ],
      {
        dataDir,
        eventsByThread: {
          thr_wf_child: [
            { id: "ev1", seq: 1, threadId: "thr_wf_child", type: "turn/started", createdAt: archivedAt - 1000, data: { msg: "hello" } },
            { id: "ev2", seq: 2, threadId: "thr_wf_child", type: "turn/completed", createdAt: archivedAt - 500, data: { ok: true } },
          ],
          thr_wf_parent: [
            { id: "ev3", seq: 1, threadId: "thr_wf_parent", type: "turn/started", createdAt: archivedAt - 2000, data: {} },
          ],
        },
      },
    );

    const report = await runRetention(
      bb,
      makeConfig({
        dryRun: false,
        enableAutomatedExportDelete: true,
        exportDir,
      }),
      { now },
    );

    expect(report.errors).toEqual([]);
    expect(report.exportDelete.exportedCount).toBe(2);
    expect(report.exportDelete.deletedCount).toBe(2);
    // Child deleted BEFORE parent, both with childThreadsConfirmed: false!
    expect(deleteCalls).toEqual([
      { threadId: "thr_wf_child", childThreadsConfirmed: false },
      { threadId: "thr_wf_parent", childThreadsConfirmed: false },
    ]);

    // Verify exported archive & checksum on disk
    const childArchive = path.join(exportDir, "2026-08", "thr_wf_child.jsonl.gz");
    const childSha = (await readFile(`${childArchive}.sha256`, "utf8")).trim();
    expect(childSha).toMatch(/^[a-f0-9]{64}  thr_wf_child\.jsonl\.gz$/);
    const lines = gunzipSync(await readFile(childArchive))
      .toString("utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    expect(lines[0].format).toBe(EXPORT_FORMAT);
    expect(lines[0].eventCount).toBe(2);
    expect(lines[1].seq).toBe(1);
    expect(lines[2].seq).toBe(2);
  });

  it("refuses deletion if exportDir is empty, thread is unarchived during export, or childSummary is non-zero", async () => {
    const dataDir = await makeTempDir("aa-abort-data-");
    const exportDir = await makeTempDir("aa-abort-out-");

    // Case 1: empty exportDir
    const h1 = makeHarness(
      [makeRow("thr_wf_1", { originPluginId: "workflows", archivedAt: NOW - 45 * DAY })],
      { dataDir },
    );
    const r1 = await runRetention(
      h1.bb,
      makeConfig({ dryRun: false, enableAutomatedExportDelete: true, exportDir: "" }),
      { now: NOW },
    );
    expect(r1.exportDelete.deletedCount).toBe(0);
    expect(r1.errors[0]).toContain("exportDir is empty");
    expect(h1.deleteCalls).toHaveLength(0);

    // Case 2: thread unarchived mid-export (second get() sees archivedAt === null)
    const row2 = makeRow("thr_wf_2", { originPluginId: "workflows", archivedAt: NOW - 45 * DAY });
    const h2 = makeHarness([row2], {
      dataDir,
      onBeforeGet: (_id, callIndex) => {
        if (callIndex === 2) row2.archivedAt = null;
      },
    });
    const r2 = await runRetention(
      h2.bb,
      makeConfig({ dryRun: false, enableAutomatedExportDelete: true, exportDir }),
      { now: NOW },
    );
    expect(r2.exportDelete.exportedCount).toBe(1);
    expect(r2.exportDelete.deletedCount).toBe(0);
    expect(r2.exportDelete.skipped["changed-during-export"]).toBe(1);
    expect(h2.deleteCalls).toHaveLength(0);

    // Case 3: non-deleted children reported by server
    const h3 = makeHarness(
      [makeRow("thr_wf_3", { originPluginId: "workflows", archivedAt: NOW - 45 * DAY })],
      { dataDir, childCounts: { thr_wf_3: 1 } },
    );
    const r3 = await runRetention(
      h3.bb,
      makeConfig({ dryRun: false, enableAutomatedExportDelete: true, exportDir }),
      { now: NOW },
    );
    expect(r3.exportDelete.deletedCount).toBe(0);
    expect(r3.exportDelete.skipped["has-non-deleted-children"]).toBe(1);
    expect(h3.deleteCalls).toHaveLength(0);
  });

  it("rechecks owners against fresh state before export and before delete", async () => {
    const dataDir = await makeTempDir("aa-owner-data-");
    const exportDir = await makeTempDir("aa-owner-out-");
    const config = makeConfig({ dryRun: false, enableAutomatedExportDelete: true, exportDir });

    // Parent is unarchived during the child's first fresh read: no export, no delete.
    const parentA = makeRow("thr_parent_a", { archivedAt: NOW - 45 * DAY });
    const childA = makeRow("thr_child_a", { parentThreadId: "thr_parent_a", archivedAt: NOW - 45 * DAY });
    const hA = makeHarness([parentA, childA], {
      dataDir,
      onBeforeGet: (id, callIndex) => {
        if (id === "thr_child_a" && callIndex === 1) parentA.archivedAt = null;
      },
    });
    const rA = await runRetention(hA.bb, config, { now: NOW });
    expect(rA.exportDelete.exportedCount).toBe(0);
    expect(rA.exportDelete.skipped["recheck-owner-live-or-reclassified"]).toBe(1);
    expect(hA.deleteCalls).toHaveLength(0);

    // Parent is unarchived while the child is being exported: export kept, delete refused.
    const parentB = makeRow("thr_parent_b", { archivedAt: NOW - 45 * DAY });
    const childB = makeRow("thr_child_b", { parentThreadId: "thr_parent_b", archivedAt: NOW - 45 * DAY });
    const hB = makeHarness([parentB, childB], {
      dataDir,
      onBeforeGet: (id, callIndex) => {
        if (id === "thr_child_b" && callIndex === 2) parentB.archivedAt = null;
      },
    });
    const rB = await runRetention(hB.bb, config, { now: NOW });
    expect(rB.exportDelete.exportedCount).toBe(1);
    expect(rB.exportDelete.skipped["owner-changed-during-export"]).toBe(1);
    expect(hB.deleteCalls).toHaveLength(0);

    // A known owner that can no longer be read fails closed.
    const parentC = makeRow("thr_parent_c", { archivedAt: NOW - 45 * DAY });
    const childC = makeRow("thr_child_c", { parentThreadId: "thr_parent_c", archivedAt: NOW - 45 * DAY });
    const hC = makeHarness([parentC, childC], {
      dataDir,
      onBeforeGet: (id) => {
        if (id === "thr_parent_c") throw new Error("transient");
      },
    });
    const rC = await runRetention(hC.bb, config, { now: NOW });
    expect(rC.exportDelete.skipped["recheck-owner-recheck-failed"]).toBe(1);
    expect(hC.deleteCalls).toHaveLength(0);

    // An owner missing from the inventory stays missing: the orphan child is deleted.
    const childD = makeRow("thr_child_d", { parentThreadId: "thr_gone", archivedAt: NOW - 45 * DAY });
    const hD = makeHarness([childD], { dataDir });
    const rD = await runRetention(hD.bb, config, { now: NOW });
    expect(rD.exportDelete.deletedCount).toBe(1);
    expect(hD.deleteCalls.map((c) => c.threadId)).toEqual(["thr_child_d"]);
  });
});

describe("active storage protection", () => {
  const cleanup = makeConfig({ enableArchivedFileCleanup: true });
  const unused = async () => "unused" as const;
  const archived = (id: string) => makeRow(id, { archivedAt: NOW - 20 * DAY });
  const automated = (id: string, overrides: Partial<MockRow> = {}) =>
    makeRow(id, {
      originPluginId: "workflows",
      archivedAt: NOW - 45 * DAY,
      ...overrides,
    });
  const realProcesses = it.runIf(["linux", "darwin"].includes(process.platform));

  realProcesses("keeps files a live process has open and clears them once it exits", async () => {
    const dataDir = await makeTempDir("aa-live-fd-");
    const { dir, file } = await makeStorage(dataDir, "thr_active");
    const { bb } = makeHarness([archived("thr_active")], { dataDir });
    const child = await startProcess(
      `const fs = require("fs"); fs.writeSync(fs.openSync(${JSON.stringify(file)}, "w"), "busy"); console.log("ready"); setInterval(() => {}, 1000);`,
      dataDir,
    );
    try {
      // Cold timestamps: only the open descriptor can protect the directory.
      await ageTree(dir, 60 * MINUTE);
      const busy = await runRetention(bb, cleanup, { now: NOW });
      expect(busy.fileCleanup.skipped["in-use-by-process"]).toBe(1);
      expect(busy.fileCleanup).toMatchObject({
        clearedCount: 0,
        reclaimableBytes: 0,
        items: [],
      });
      expect(existsSync(file)).toBe(true);
    } finally {
      await stopProcess(child);
    }

    const finishedAt = new Date();
    await utimes(file, finishedAt, finishedAt);
    const quiet = await runRetention(bb, cleanup, { now: NOW });
    expect(quiet.fileCleanup.skipped["recently-modified"]).toBe(1);
    expect(existsSync(file)).toBe(true);

    await ageTree(dir, 16 * MINUTE);
    const idle = await runRetention(bb, cleanup, { now: NOW });
    expect(idle.errors).toEqual([]);
    expect(idle.fileCleanup.clearedCount).toBe(1);
    expect(existsSync(dir)).toBe(false);
  }, 30_000);

  realProcesses("keeps the working directory of a live process", async () => {
    const dataDir = await makeTempDir("aa-live-cwd-");
    const { dir, file } = await makeStorage(dataDir, "thr_cwd");
    const { bb } = makeHarness([archived("thr_cwd")], { dataDir });
    const child = await startProcess(
      `console.log("ready"); setInterval(() => {}, 1000);`,
      dir,
    );
    try {
      const report = await runRetention(bb, cleanup, { now: NOW });
      expect(report.fileCleanup.skipped["in-use-by-process"]).toBe(1);
      expect(existsSync(file)).toBe(true);
    } finally {
      await stopProcess(child);
    }
  }, 30_000);

  it("skips recently modified storage and clears it after the grace window", async () => {
    const dataDir = await makeTempDir("aa-fresh-");
    const fresh = await makeStorage(dataDir, "thr_fresh", 10_000);
    const cold = await makeStorage(dataDir, "thr_cold", 16 * MINUTE);
    const { bb } = makeHarness([archived("thr_fresh"), archived("thr_cold")], { dataDir });
    const report = await runRetention(bb, cleanup, { now: NOW, checkActiveUse: unused });
    expect(report.fileCleanup.skipped["recently-modified"]).toBe(1);
    expect(report.fileCleanup.items.map((i) => i.id)).toEqual(["thr_cold"]);
    expect([existsSync(fresh.file), existsSync(cold.dir)]).toEqual([true, false]);

    const later = await runRetention(bb, cleanup, {
      now: NOW,
      fsNow: Date.now() + 16 * MINUTE,
      checkActiveUse: unused,
    });
    expect(later.fileCleanup.clearedCount).toBe(1);
    expect(existsSync(fresh.dir)).toBe(false);
  });

  it("honours the configured window and treats changes after the clock reading as fresh", async () => {
    const dataDir = await makeTempDir("aa-window-");
    const { dir } = await makeStorage(dataDir, "thr_w", 16 * MINUTE);
    const mtime = (await lstat(dir)).mtimeMs;
    const { bb } = makeHarness([archived("thr_w")], { dataDir });
    const run = async (activeStorageGraceMinutes: number, fsNow: number) =>
      (
        await runRetention(
          bb,
          { ...cleanup, dryRun: true, activeStorageGraceMinutes },
          { now: NOW, fsNow, checkActiveUse: unused },
        )
      ).fileCleanup;
    expect((await run(20, Date.now())).skipped["recently-modified"]).toBe(1);
    expect((await run(1, mtime - 5 * MINUTE)).skipped["recently-modified"]).toBe(1);
    expect((await run(1, mtime + 10 * MINUTE)).candidateCount).toBe(1);
  });

  it("excludes active storage from dry-run totals and only checks processes for existing files", async () => {
    const dataDir = await makeTempDir("aa-dry-");
    const { file } = await makeStorage(dataDir, "thr_busy");
    const { bb } = makeHarness([archived("thr_busy"), archived("thr_nofiles")], { dataDir });
    const checkActiveUse = vi.fn(async () => "in-use-by-process" as const);
    const report = await runRetention(
      bb,
      { ...cleanup, dryRun: true },
      { now: NOW, checkActiveUse },
    );
    expect(report.fileCleanup).toMatchObject({
      reclaimableBytes: 0,
      candidateCount: 0,
      items: [],
    });
    expect(report.fileCleanup.skipped["in-use-by-process"]).toBe(1);
    expect(checkActiveUse).toHaveBeenCalledTimes(1);
    expect(existsSync(file)).toBe(true);
  });

  it.each([
    ["reports a failure", async () => "active-use-check-failed" as const],
    [
      "throws",
      async () => {
        throw new Error("unexpected");
      },
    ],
  ])("keeps files when the process check %s", async (_name, checkActiveUse) => {
    const dataDir = await makeTempDir("aa-closed-");
    const { file } = await makeStorage(dataDir, "thr_unknown");
    const { bb } = makeHarness([archived("thr_unknown")], { dataDir });
    const report = await runRetention(bb, cleanup, { now: NOW, checkActiveUse });
    expect(report.fileCleanup.skipped["active-use-check-failed"]).toBe(1);
    expect(report.fileCleanup.clearedCount).toBe(0);
    expect(existsSync(file)).toBe(true);
  });

  it("rechecks freshness after revalidation, right before removal", async () => {
    const dataDir = await makeTempDir("aa-toctou-mtime-");
    const { dir, file } = await makeStorage(dataDir, "thr_race");
    const { bb } = makeHarness([archived("thr_race")], {
      dataDir,
      onBeforeGet: () => {
        mkdirSync(path.join(dir, "run"));
        writeFileSync(path.join(dir, "run", "job.lock"), "");
      },
    });
    const report = await runRetention(bb, cleanup, { now: NOW, checkActiveUse: unused });
    expect(report.fileCleanup.skipped["recheck-recently-modified"]).toBe(1);
    expect(report.fileCleanup).toMatchObject({ clearedCount: 0, reclaimableBytes: 0 });
    expect(existsSync(file)).toBe(true);
  });

  it("notices files created while the final process check is running", async () => {
    const dataDir = await makeTempDir("aa-toctou-scan-");
    const { dir, file } = await makeStorage(dataDir, "thr_race");
    const { bb } = makeHarness([archived("thr_race")], { dataDir });
    let calls = 0;
    const report = await runRetention(bb, cleanup, {
      now: NOW,
      checkActiveUse: async () => {
        if (++calls === 2) writeFileSync(path.join(dir, "new.lock"), "");
        return "unused";
      },
    });
    expect(report.fileCleanup.skipped["recheck-recently-modified"]).toBe(1);
    expect(existsSync(file)).toBe(true);
  });

  it.each(["in-use-by-process", "active-use-check-failed"] as const)(
    "rechecks processes after revalidation, right before removal: %s",
    async (status) => {
      const dataDir = await makeTempDir("aa-toctou-proc-");
      const { file } = await makeStorage(dataDir, "thr_race");
      let opened = false;
      const { bb } = makeHarness([archived("thr_race")], {
        dataDir,
        onBeforeGet: () => {
          opened = true;
        },
      });
      const report = await runRetention(bb, cleanup, {
        now: NOW,
        checkActiveUse: async () => (opened ? status : "unused"),
      });
      expect(report.fileCleanup.skipped[`recheck-${status}`]).toBe(1);
      expect(report.fileCleanup.clearedCount).toBe(0);
      expect(existsSync(file)).toBe(true);
    },
  );

  it("does not export or delete threads whose local storage is active, nor their owners", async () => {
    const dataDir = await makeTempDir("aa-del-");
    const exportDir = await makeTempDir("aa-del-out-");
    const busy = await makeStorage(dataDir, "thr_busy");
    await makeStorage(dataDir, "thr_fresh", 10_000);
    await makeStorage(dataDir, "thr_cold");
    // A directory without files can still be in use.
    await mkdir(path.join(dataDir, "thread-storage", "thr_empty"));
    const { bb, deleteCalls } = makeHarness(
      [
        automated("thr_parent"),
        automated("thr_busy", { parentThreadId: "thr_parent" }),
        automated("thr_fresh"),
        automated("thr_empty"),
        automated("thr_cold"),
        automated("thr_nostorage"),
      ],
      { dataDir },
    );
    const report = await runRetention(
      bb,
      makeConfig({ enableAutomatedExportDelete: true, exportDir }),
      {
        now: NOW,
        checkActiveUse: async (target) =>
          path.basename(target) === "thr_busy" ? "in-use-by-process" : "unused",
      },
    );
    expect(report.errors).toEqual([]);
    expect(deleteCalls.map((c) => c.threadId).sort()).toEqual(["thr_cold", "thr_nostorage"]);
    expect(report.exportDelete.exportedCount).toBe(2);
    expect(report.exportDelete.skipped).toMatchObject({
      "in-use-by-process": 1,
      "recently-modified": 2,
      "descendant-failed": 1,
    });
    expect(existsSync(busy.file)).toBe(true);
  });

  it("does not let active storage use up the deletion limit", async () => {
    const dataDir = await makeTempDir("aa-del-limit-");
    const exportDir = await makeTempDir("aa-del-limit-out-");
    await makeStorage(dataDir, "thr_a", 10_000);
    const rows = [
      automated("thr_a", { parentThreadId: "thr_b" }),
      automated("thr_b"),
      automated("thr_c", { parentThreadId: "thr_d" }),
      automated("thr_d", { parentThreadId: "thr_e" }),
      automated("thr_e"),
    ];
    const { bb, deleteCalls } = makeHarness(rows, { dataDir });
    const run = () =>
      runRetention(bb, makeConfig({ enableAutomatedExportDelete: true, exportDir }), {
        now: NOW,
        limit: 1,
        checkActiveUse: unused,
      });
    for (const remaining of [["thr_c"], ["thr_c", "thr_d"], ["thr_c", "thr_d", "thr_e"]]) {
      const report = await run();
      expect(deleteCalls.map((c) => c.threadId)).toEqual(remaining);
      expect(report.exportDelete.skipped["recently-modified"]).toBe(1);
      expect(report.exportDelete.candidateCount).toBe(1);
    }
    const last = await run();
    expect(last.exportDelete.skipped).toMatchObject({
      "recently-modified": 1,
      "descendant-failed": 1,
    });
    expect(last.truncated).toBe(false);
    expect(deleteCalls).toHaveLength(3);
  });

  it("bounds how many active directories one pass inspects per action", async () => {
    const dataDir = await makeTempDir("aa-budget-");
    const exportDir = await makeTempDir("aa-budget-out-");
    const ids = Array.from({ length: 103 }, (_, index) => `thr_${index}`);
    await Promise.all(ids.map((id) => makeStorage(dataDir, id)));
    const { bb, deleteCalls } = makeHarness(ids.map((id) => automated(id)), { dataDir });
    const checkActiveUse = vi.fn(async () => "in-use-by-process" as const);
    const report = await runRetention(
      bb,
      makeConfig({
        enableArchivedFileCleanup: true,
        enableAutomatedExportDelete: true,
        exportDir,
      }),
      { now: NOW, limit: 1, checkActiveUse },
    );
    expect(report.fileCleanup.skipped["in-use-by-process"]).toBe(100);
    expect(report.exportDelete.skipped["in-use-by-process"]).toBe(100);
    expect(checkActiveUse).toHaveBeenCalledTimes(200);
    expect(report.truncated).toBe(true);
    expect(deleteCalls).toHaveLength(0);
  }, 30_000);

  it("keeps storage it cannot scan in time and counts it towards the active bound", async () => {
    const dataDir = await makeTempDir("aa-scan-budget-");
    const exportDir = await makeTempDir("aa-scan-budget-out-");
    const ids = Array.from({ length: 103 }, (_, index) => `thr_${index}`);
    const stored = await Promise.all(ids.map((id) => makeStorage(dataDir, id)));
    const { bb, deleteCalls } = makeHarness(ids.map((id) => automated(id)), { dataDir });
    const checkActiveUse = vi.fn(unused);
    const activeDeferrals = { files: new Set<string>(), deletes: new Set<string>() };
    const report = await runRetention(
      bb,
      makeConfig({
        enableArchivedFileCleanup: true,
        enableAutomatedExportDelete: true,
        exportDir,
      }),
      { now: NOW, checkActiveUse, activeDeferrals, scanLimits: { timeoutMs: 0 } },
    );
    expect(report.fileCleanup.skipped["storage-scan-limit"]).toBe(100);
    expect(report.exportDelete.skipped["storage-scan-limit"]).toBe(100);
    expect(activeDeferrals.files.size).toBe(100);
    expect(checkActiveUse).not.toHaveBeenCalled();
    expect(deleteCalls).toHaveLength(0);
    expect(stored.every(({ file }) => existsSync(file))).toBe(true);
  }, 30_000);

  it("continues behind active directories once they used up the inspection bound", async () => {
    const dataDir = await makeTempDir("aa-defer-");
    const exportDir = await makeTempDir("aa-defer-out-");
    const ids = Array.from(
      { length: 103 },
      (_, index) => `thr_${String(index).padStart(3, "0")}`,
    );
    const cold = ids.slice(100);
    await Promise.all(ids.map((id) => makeStorage(dataDir, id)));
    const { bb, deleteCalls } = makeHarness(
      [
        ...ids.map((id) =>
          automated(id, { parentThreadId: id === "thr_000" ? "thr_owner" : null }),
        ),
        automated("thr_owner"),
      ],
      { dataDir },
    );
    let jobsRunning = true;
    const activeDeferrals = { files: new Set<string>(), deletes: new Set<string>() };
    const run = (dryRun = false) =>
      runRetention(
        bb,
        makeConfig({
          enableArchivedFileCleanup: true,
          enableAutomatedExportDelete: true,
          exportDir,
        }),
        {
          now: NOW,
          dryRun,
          limit: 4,
          activeDeferrals,
          checkActiveUse: async (target) =>
            jobsRunning && !cold.includes(path.basename(target))
              ? "in-use-by-process"
              : "unused",
        },
      );

    await run(true);
    expect(activeDeferrals.files.size).toBe(0);
    expect((await run()).fileCleanup.clearedCount).toBe(0);
    expect(deleteCalls).toHaveLength(0);

    const second = await run();
    expect(second.fileCleanup.items.map((i) => i.id)).toEqual(cold);
    expect(second.fileCleanup.skipped["active-check-deferred"]).toBe(100);
    expect(second.exportDelete.skipped).toMatchObject({
      "active-check-deferred": 100,
      "descendant-failed": 1,
    });
    expect(deleteCalls.map((c) => c.threadId)).toEqual(cold);

    // The deferred directories are inspected again and cleared after their jobs end.
    jobsRunning = false;
    const third = await run();
    expect(third.fileCleanup.items.map((i) => i.id)).toEqual(ids.slice(0, 4));
    expect(third.fileCleanup.skipped["active-check-deferred"]).toBeUndefined();
  }, 30_000);

  it.each([
    ["process", "recheck-in-use-by-process"],
    ["mtime", "recheck-recently-modified"],
  ])("refuses deletion when storage becomes active during export: %s", async (kind, reason) => {
    const dataDir = await makeTempDir("aa-del-race-");
    const exportDir = await makeTempDir("aa-del-race-out-");
    const { file } = await makeStorage(dataDir, "thr_race");
    let opened = false;
    const { bb, deleteCalls } = makeHarness([automated("thr_race")], {
      dataDir,
      onBeforeGet: (_id, callIndex) => {
        if (callIndex !== 2) return;
        if (kind === "process") opened = true;
        else writeFileSync(file, "changed");
      },
    });
    const report = await runRetention(
      bb,
      makeConfig({ enableAutomatedExportDelete: true, exportDir }),
      {
        now: NOW,
        checkActiveUse: async () => (opened ? "in-use-by-process" : "unused"),
      },
    );
    expect(report.exportDelete.skipped[reason]).toBe(1);
    expect(report.exportDelete).toMatchObject({ exportedCount: 1, deletedCount: 0 });
    expect(deleteCalls).toHaveLength(0);
  });

  it("refuses deletion when the storage path is not a directory it can inspect", async () => {
    const dataDir = await makeTempDir("aa-del-link-");
    const exportDir = await makeTempDir("aa-del-link-out-");
    const outside = await makeTempDir("aa-del-link-target-");
    await mkdir(path.join(dataDir, "thread-storage"));
    await symlink(outside, path.join(dataDir, "thread-storage", "thr_link"));
    const { bb, deleteCalls } = makeHarness([automated("thr_link")], { dataDir });
    const report = await runRetention(
      bb,
      makeConfig({ enableAutomatedExportDelete: true, exportDir }),
      { now: NOW, checkActiveUse: unused },
    );
    expect(report.exportDelete.skipped["not-a-directory"]).toBe(1);
    expect(deleteCalls).toHaveLength(0);
  });
});

describe("storage with restricted directories", () => {
  const unused = async () => "unused" as const;
  const archived = (id: string) =>
    makeRow(id, { originPluginId: "workflows", archivedAt: NOW - 45 * DAY });
  const isRoot = process.geteuid?.() === 0;

  /** Restricts `dirs` while `run` works; `foreign` makes them look like another user's. */
  async function withMode(
    dirs: string[],
    { mode, foreign = false }: { mode: number; foreign?: boolean },
    run: () => Promise<void>,
  ): Promise<void> {
    const user = vi.spyOn(process, "geteuid");
    if (foreign) user.mockReturnValue(process.geteuid!() + 1);
    for (const dir of dirs) await chmod(dir, mode);
    try {
      await run();
    } finally {
      user.mockRestore();
      for (const dir of dirs) if (existsSync(dir)) await chmod(dir, 0o755);
    }
  }

  it("clears read-only directories of its own user", async () => {
    const dataDir = await makeTempDir("aa-readonly-");
    const { dir, file } = await makeStorage(dataDir, "thr_cache");
    const state = path.dirname(file);
    const nested = path.join(state, "module");
    await mkdir(nested);
    await writeFile(path.join(nested, "file"), "data");
    await ageTree(dir, 60 * MINUTE);
    const { bb } = makeHarness([archived("thr_cache")], { dataDir });
    await withMode([state, nested], { mode: 0o555 }, async () => {
      const report = await runRetention(
        bb,
        makeConfig({ enableArchivedFileCleanup: true }),
        { now: NOW, checkActiveUse: unused },
      );
      expect(report.errors).toEqual([]);
      expect(report.fileCleanup).toMatchObject({ clearedCount: 1, notRemovable: [] });
      expect(existsSync(dir)).toBe(false);
    });
  });

  it.skipIf(isRoot)("keeps all files of a thread if some belong to another user", async () => {
    const dataDir = await makeTempDir("aa-foreign-");
    const { dir, file } = await makeStorage(dataDir, "thr_foreign");
    const own = path.join(dir, "notes.txt");
    await writeFile(own, "data");
    await ageTree(dir, 60 * MINUTE);
    const { bb } = makeHarness([archived("thr_foreign")], { dataDir });
    await withMode([path.dirname(file)], { mode: 0o555, foreign: true }, async () => {
      for (const dryRun of [true, false]) {
        const report = await runRetention(
          bb,
          makeConfig({ enableArchivedFileCleanup: true }),
          { now: NOW, dryRun, checkActiveUse: unused },
        );
        expect(report.errors).toEqual([]);
        expect(report.fileCleanup).toMatchObject({
          candidateCount: 0,
          clearedCount: 0,
          reclaimableBytes: 0,
          skipped: { "not-removable": 1 },
          notRemovable: [{ id: "thr_foreign", path: "state" }],
        });
      }
      expect([existsSync(own), existsSync(file)]).toEqual([true, true]);
    });
  });

  it("clears an empty directory of another user", async () => {
    const dataDir = await makeTempDir("aa-foreign-empty-");
    const { dir } = await makeStorage(dataDir, "thr_empty");
    const empty = path.join(dir, "empty");
    await mkdir(empty);
    await ageTree(dir, 60 * MINUTE);
    const { bb } = makeHarness([archived("thr_empty")], { dataDir });
    await withMode([empty], { mode: 0o555, foreign: true }, async () => {
      const report = await runRetention(
        bb,
        makeConfig({ enableArchivedFileCleanup: true }),
        { now: NOW, checkActiveUse: unused },
      );
      expect(report.fileCleanup).toMatchObject({ clearedCount: 1, notRemovable: [] });
      expect(existsSync(dir)).toBe(false);
    });
  });

  it.skipIf(isRoot)("reports an unreadable directory even if nothing else is left", async () => {
    const dataDir = await makeTempDir("aa-unreadable-");
    const { file } = await makeStorage(dataDir, "thr_closed");
    const { bb } = makeHarness([archived("thr_closed")], { dataDir });
    await withMode([path.dirname(file)], { mode: 0 }, async () => {
      const report = await runRetention(
        bb,
        makeConfig({ enableArchivedFileCleanup: true }),
        { now: NOW, checkActiveUse: unused },
      );
      expect(report.errors).toEqual([]);
      expect(report.fileCleanup.skipped).toMatchObject({ "not-removable": 1 });
      expect(report.fileCleanup.notRemovable).toEqual([{ id: "thr_closed", path: "state" }]);
    });
    expect(existsSync(file)).toBe(true);
  });

  it.skipIf(isRoot)("does not delete a thread whose files cannot be removed", async () => {
    const dataDir = await makeTempDir("aa-foreign-del-");
    const exportDir = await makeTempDir("aa-foreign-del-out-");
    const { file } = await makeStorage(dataDir, "thr_foreign");
    const { bb, deleteCalls } = makeHarness([archived("thr_foreign")], { dataDir });
    await withMode([path.dirname(file)], { mode: 0o555, foreign: true }, async () => {
      const report = await runRetention(
        bb,
        makeConfig({ enableAutomatedExportDelete: true, exportDir }),
        { now: NOW, checkActiveUse: unused },
      );
      expect(report.exportDelete).toMatchObject({
        exportedCount: 0,
        deletedCount: 0,
        skipped: { "not-removable": 1 },
      });
      expect(deleteCalls).toHaveLength(0);
    });
  });
});
