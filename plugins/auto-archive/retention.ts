// Retention execution: local archived thread-storage cleanup & verified automated export+delete.
import { constants } from "node:fs";
import { access, lstat, opendir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  checkActiveStorage,
  snapshotActiveStorage,
  type ActiveStorageCheck,
  type ActiveStorageOptions,
  type ActiveStorageSnapshot,
  type ActiveStorageStatus,
} from "./active-storage.js";
import { readInventory, type Inventory } from "./inventory.js";
import { DAY, effectiveRetentionDays } from "./policy.js";
import { loadThreadProtectionMeta, type ThreadProtectionMeta } from "./permanent.js";
import { exportAndVerifyThread, validateExportDir } from "./export.js";
import {
  classifyAutomatedDeletion,
  ownerIds,
  planArchivedFileCleanup,
  planAutomatedExportDelete,
  retentionProtectionReason,
  type AutomatedDeletionReason,
  type RetentionConfig,
  type RetentionSnapshot,
} from "./retention-policy.js";

const THREAD_ID_RE = /^thr_[a-zA-Z0-9_-]+$/;
const REPORT_LIST_LIMIT = 100;
/**
 * Active directories inspected per pass and action. They are not counted as
 * processed threads, so their inspection needs a bound of its own.
 */
const MAX_ACTIVE_SKIPS = 100;
export interface StorageScanLimits {
  timeoutMs: number;
  entries: number;
  /** Levels of subdirectories below the measured directory. */
  depth: number;
}
/** Work spent on measuring one directory; what exceeds a limit is kept. */
const SCAN_LIMITS: StorageScanLimits = {
  timeoutMs: 60_000,
  entries: 1_000_000,
  depth: 256,
};
const SCAN_BATCH_SIZE = 64;

/**
 * Threads whose active storage used up MAX_ACTIVE_SKIPS. Later passes leave
 * them out until one pass gets by without reaching the bound, so permanently
 * active directories cannot hide the candidates behind them.
 */
export interface ActiveDeferrals {
  files: Set<string>;
  deletes: Set<string>;
}

export interface LocalStorageMeasurement {
  exists: boolean;
  path: string | null;
  sizeBytes: number;
  fileCount: number;
  /**
   * Latest mtime of the directory and everything below it; null when there is
   * no such directory. Infinity when an entry vanished or could not be read
   * during the scan, so an incomplete scan never looks quiet.
   */
  newestMtimeMs: number | null;
  /**
   * First directory whose entries this server's user cannot inspect or may not
   * remove. Removing only the rest would leave a damaged directory behind.
   */
  blockedBy?: string;
  skippedReason?: string;
}

export interface FileCleanupItemReport {
  id: string;
  title: string;
  archivedAt: number;
  effectiveDays: number;
  sizeBytes: number;
  fileCount: number;
  cleared: boolean;
}

export interface ExportDeleteItemReport {
  id: string;
  title: string;
  reason: AutomatedDeletionReason;
  archivedAt: number;
  effectiveDays: number;
  deleted: boolean;
  archivePath?: string;
  sha256?: string;
  compressedBytes?: number;
  eventCount?: number;
}

export interface RetentionReport {
  dryRun: boolean;
  enableArchivedFileCleanup: boolean;
  enableAutomatedExportDelete: boolean;
  scannedArchived: number;
  limit: number;
  fileCleanup: {
    eligibleCount: number;
    candidateCount: number;
    clearedCount: number;
    reclaimableBytes: number;
    reclaimedBytes: number;
    skipped: Record<string, number>;
    /** What blocks each `not-removable` thread, relative to its directory. */
    notRemovable: { id: string; path: string }[];
    items: FileCleanupItemReport[];
  };
  exportDelete: {
    eligibleCount: number;
    candidateCount: number;
    exportedCount: number;
    deletedCount: number;
    skipped: Record<string, number>;
    items: ExportDeleteItemReport[];
  };
  errors: string[];
  truncated: boolean;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

/** Measure a thread's local storage directory without ever following symlinks. */
export async function measureLocalThreadStorage(
  storageRootDir: string,
  threadId: string,
  signal?: AbortSignal,
  scanLimits: Partial<StorageScanLimits> = {},
): Promise<LocalStorageMeasurement> {
  const limits = { ...SCAN_LIMITS, ...scanLimits };
  const deadline = performance.now() + limits.timeoutMs;
  if (!THREAD_ID_RE.test(threadId)) {
    return {
      exists: false,
      path: null,
      sizeBytes: 0,
      fileCount: 0,
      newestMtimeMs: null,
      skippedReason: "invalid-thread-id",
    };
  }
  let baseReal: string;
  try {
    baseReal = await realpath(storageRootDir);
  } catch (error) {
    return {
      exists: false,
      path: null,
      sizeBytes: 0,
      fileCount: 0,
      newestMtimeMs: null,
      skippedReason: isMissing(error) ? "storage-root-missing" : "storage-unreadable",
    };
  }
  const targetPath = path.join(baseReal, threadId);
  let targetStat;
  try {
    targetStat = await lstat(targetPath);
  } catch (error) {
    return {
      exists: false,
      path: targetPath,
      sizeBytes: 0,
      fileCount: 0,
      newestMtimeMs: null,
      ...(isMissing(error) ? {} : { skippedReason: "storage-unreadable" }),
    };
  }
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    return {
      exists: false,
      path: null,
      sizeBytes: 0,
      fileCount: 0,
      newestMtimeMs: null,
      skippedReason: "not-a-directory",
    };
  }
  const targetReal = await realpath(targetPath);
  if (
    targetReal !== path.join(baseReal, threadId) ||
    !targetReal.startsWith(baseReal + path.sep)
  ) {
    return {
      exists: false,
      path: null,
      sizeBytes: 0,
      fileCount: 0,
      newestMtimeMs: null,
      skippedReason: "path-escape",
    };
  }

  let sizeBytes = 0;
  let fileCount = 0;
  let newestMtimeMs = targetStat.mtimeMs;
  let scannedEntries = 0;
  let blockedBy: string | undefined;
  /** Missing permissions last until somebody grants them; other failures pass. */
  const noteFailure = (dir: string, error: unknown): void => {
    newestMtimeMs = Infinity;
    if (["EACCES", "EPERM", "EROFS"].includes(errorCode(error) ?? "")) blockedBy ??= dir;
  };
  const stack = [{ dir: targetReal, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    const scannedBefore = scannedEntries;
    let entries;
    try {
      entries = await opendir(dir);
    } catch (error) {
      noteFailure(dir, error);
      continue;
    }
    try {
      let batch: string[];
      do {
        signal?.throwIfAborted();
        batch = [];
        while (batch.length < SCAN_BATCH_SIZE) {
          const entry = await entries.read().catch(() => undefined);
          if (entry === undefined) newestMtimeMs = Infinity;
          if (!entry) break;
          batch.push(path.join(dir, entry.name));
        }
        scannedEntries += batch.length;
        if (
          performance.now() >= deadline ||
          scannedEntries > limits.entries ||
          depth > limits.depth
        ) {
          return {
            exists: false,
            path: null,
            sizeBytes: 0,
            fileCount: 0,
            newestMtimeMs: null,
            skippedReason: "storage-scan-limit",
          };
        }
        const stats = await Promise.all(
          batch.map((full) => lstat(full).catch((error) => noteFailure(dir, error))),
        );
        for (const [index, st] of stats.entries()) {
          if (!st) continue;
          newestMtimeMs = Math.max(newestMtimeMs, st.mtimeMs);
          if (st.isDirectory()) {
            stack.push({ dir: batch[index]!, depth: depth + 1 });
          } else {
            fileCount++;
            sizeBytes += st.size;
          }
        }
      } while (batch.length === SCAN_BATCH_SIZE);
    } finally {
      await entries.close();
    }
    // Only its parent decides whether an empty directory can be removed.
    if (scannedEntries === scannedBefore) continue;
    await access(dir, constants.W_OK | constants.X_OK).catch((error) => noteFailure(dir, error));
  }

  return {
    exists: fileCount > 0 || blockedBy !== undefined,
    path: targetReal,
    sizeBytes,
    fileCount,
    newestMtimeMs,
    blockedBy,
  };
}

function toRetentionSnapshots(
  rows: Inventory["rows"],
  meta: ReadonlyMap<string, ThreadProtectionMeta>,
): RetentionSnapshot[] {
  const out: RetentionSnapshot[] = [];
  for (const t of rows.values()) {
    const m = meta.get(t.id);
    out.push({
      id: t.id,
      title: t.title,
      titleFallback: t.titleFallback,
      parentThreadId: t.parentThreadId,
      lifecycleOwnerThreadId: t.lifecycleOwnerThreadId,
      sourceThreadId: t.sourceThreadId,
      visibility: t.visibility,
      originKind: t.originKind ?? null,
      originPluginId: t.originPluginId ?? null,
      archivedAt: t.archivedAt,
      deletedAt: t.deletedAt,
      pinnedAt: t.pinnedAt,
      status: t.status,
      busy:
        t.queuedWork !== "none" ||
        t.hasPendingInteraction ||
        Object.values(t.activity).some((count) => count > 0),
      permanent: m?.permanent === true,
      unarchiveCount: m?.unarchiveCount ?? 0,
      lastUnarchivedAt: m?.lastUnarchivedAt ?? null,
      environmentId: t.environmentId,
      environmentHostId: t.environmentHostId ?? null,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function parseFreshMeta(
  raw: Record<string, unknown>,
): ThreadProtectionMeta {
  const permanent = raw.permanent;
  if (permanent !== undefined && typeof permanent !== "boolean") {
    throw new Error("Invalid permanent metadata during revalidation");
  }
  const unarchiveCount = raw.unarchiveCount;
  if (
    unarchiveCount !== undefined &&
    (typeof unarchiveCount !== "number" ||
      !Number.isInteger(unarchiveCount) ||
      unarchiveCount < 0)
  ) {
    throw new Error("Invalid unarchiveCount metadata during revalidation");
  }
  const lastUnarchivedAt = raw.lastUnarchivedAt;
  if (
    lastUnarchivedAt !== undefined &&
    lastUnarchivedAt !== null &&
    (typeof lastUnarchivedAt !== "number" ||
      !Number.isFinite(lastUnarchivedAt) ||
      lastUnarchivedAt <= 0)
  ) {
    throw new Error("Invalid lastUnarchivedAt metadata during revalidation");
  }
  return {
    permanent: permanent === true,
    unarchiveCount: unarchiveCount ?? 0,
    lastUnarchivedAt: lastUnarchivedAt ?? null,
  };
}

async function revalidateArchivedThread(
  bb: BbPluginApi,
  threadId: string,
  config: RetentionConfig,
  baseDays: number,
  now: number,
  signal?: AbortSignal,
) {
  const [freshThread, freshRawMeta] = await Promise.all([
    bb.sdk.threads.get({ threadId, signal }),
    bb.sdk.threads.getPluginMetadata({ threadId, signal }),
  ]);
  const freshMeta = parseFreshMeta(freshRawMeta);
  const displayStatus = freshThread.runtime?.displayStatus ?? freshThread.status;
  const busy =
    freshThread.queuedMessageCount > 0 ||
    freshThread.activeBackgroundAgentCount > 0 ||
    !["idle", "error"].includes(displayStatus);
  const reason = retentionProtectionReason(
    {
      id: freshThread.id,
      title: freshThread.title,
      titleFallback: freshThread.titleFallback,
      archivedAt: freshThread.archivedAt,
      deletedAt: freshThread.deletedAt,
      pinnedAt: freshThread.pinnedAt,
      status: freshThread.status,
      busy,
      permanent: freshMeta.permanent,
    },
    config,
  );
  if (reason) {
    return { ok: false as const, reason };
  }
  const effectiveDays = effectiveRetentionDays(
    baseDays,
    freshMeta.unarchiveCount,
    config.unarchiveGraceMultiplier,
  );
  if (now - freshThread.archivedAt! < effectiveDays * DAY) {
    return { ok: false as const, reason: "within-retention-window" };
  }
  return { ok: true as const, thread: freshThread, meta: freshMeta };
}

/**
 * Re-checks, against fresh owner state, that a thread is still eligible for
 * automated deletion. Owners missing from the initial inventory stay "missing";
 * any owner that was known must be re-read, and a failed read fails closed.
 */
async function revalidateDeletionOwners(
  bb: BbPluginApi,
  thread: {
    parentThreadId: string | null;
    lifecycleOwnerThreadId: string | null;
    sourceThreadId: string | null;
    visibility: "visible" | "hidden";
    originPluginId?: string | null;
  },
  knownThreadIds: ReadonlySet<string>,
  config: RetentionConfig,
  signal?: AbortSignal,
): Promise<string | null> {
  const fresh = {
    parentThreadId: thread.parentThreadId ?? null,
    lifecycleOwnerThreadId: thread.lifecycleOwnerThreadId ?? null,
    sourceThreadId: thread.sourceThreadId ?? null,
    visibility: thread.visibility,
    originPluginId: thread.originPluginId ?? null,
  };
  const owners = new Map<string, { archivedAt: number | null; deletedAt: number | null }>();
  for (const ownerId of ownerIds(fresh)) {
    if (!knownThreadIds.has(ownerId)) continue;
    try {
      const owner = await bb.sdk.threads.get({ threadId: ownerId, signal });
      owners.set(ownerId, {
        archivedAt: owner.archivedAt,
        deletedAt: owner.deletedAt,
      });
    } catch {
      return "owner-recheck-failed";
    }
  }
  return classifyAutomatedDeletion(fresh, owners, config)
    ? null
    : "owner-live-or-reclassified";
}

export async function runRetention(
  bb: BbPluginApi,
  config: RetentionConfig & { dryRun: boolean },
  options: {
    dryRun?: boolean;
    limit?: number;
    now?: number;
    /** Wall clock compared with file mtimes; read again for every check by default. */
    fsNow?: number;
    checkActiveUse?: ActiveStorageCheck;
    /** Overrides forwarded to built-in active-storage checks (primarily for tests). */
    activeStorageOptions?: Omit<ActiveStorageOptions, "signal">;
    /** Overrides of the limits for measuring one directory. */
    scanLimits?: Partial<StorageScanLimits>;
    /** Kept by the caller between passes; previews neither read nor change it. */
    activeDeferrals?: ActiveDeferrals;
    dataDir?: string;
    signal?: AbortSignal;
  } = {},
): Promise<RetentionReport> {
  const now = options.now ?? Date.now();
  const dryRun = config.dryRun || options.dryRun === true;
  const limit = Math.max(
    1,
    Math.min(options.limit ?? config.retentionMaxPerRun, 500),
  );
  const { rows } = await readInventory(bb, {}, options.signal);
  const protection = await loadThreadProtectionMeta(
    bb,
    [...rows.keys()],
    options.signal,
  );
  const snapshots = toRetentionSnapshots(rows, protection);
  const scannedArchived = snapshots.filter(
    (t) => t.archivedAt !== null && t.deletedAt === null,
  ).length;

  const filePlan = planArchivedFileCleanup(snapshots, config, now);
  const deletePlan = planAutomatedExportDelete(snapshots, config, now);
  const knownThreadIds = new Set(snapshots.map((t) => t.id));
  const errors: string[] = [];

  // 1. Archived thread-storage cleanup (never touches conversation history in bb.db).
  const dataDir =
    options.dataDir ??
    (bb.server as { experimental_dataDir?: string } | undefined)
      ?.experimental_dataDir;
  const storageRootDir = dataDir ? path.join(dataDir, "thread-storage") : null;
  const deferrals: ActiveDeferrals =
    (dryRun ? undefined : options.activeDeferrals) ??
    { files: new Set(), deletes: new Set() };
  const freshCheckActiveUse: ActiveStorageCheck =
    options.checkActiveUse ??
    ((targetReal, opts) =>
      checkActiveStorage(targetReal, { ...options.activeStorageOptions, ...opts }));
  const effectivePlatform =
    options.activeStorageOptions?.platform ?? process.platform;
  // Dry-run previews on Linux walk /proc once and reuse the snapshot across
  // candidates. Real removal and deletion always run fresh per-directory checks.
  let previewSnapshotPromise: Promise<ActiveStorageSnapshot> | null = null;
  const previewCheckActiveUse: ActiveStorageCheck =
    !dryRun || options.checkActiveUse || effectivePlatform !== "linux"
      ? freshCheckActiveUse
      : async (targetReal, opts) => {
          opts?.signal?.throwIfAborted();
          if (!previewSnapshotPromise) {
            const scopeRoot = storageRootDir
              ? await realpath(storageRootDir).catch(() => undefined)
              : undefined;
            previewSnapshotPromise = snapshotActiveStorage({
              ...options.activeStorageOptions,
              scopeRoot,
              signal: opts?.signal,
            });
          }
          return (await previewSnapshotPromise).check(targetReal);
        };
  /** Why the measurement alone rules out removing the directory, or null. */
  const keepReason = (measured: LocalStorageMeasurement): string | null => {
    if (measured.skippedReason) return measured.skippedReason;
    if (measured.blockedBy) return "not-removable";
    const { newestMtimeMs } = measured;
    return newestMtimeMs !== null &&
      (options.fsNow ?? Date.now()) - newestMtimeMs <
        config.activeStorageGraceMinutes * 60_000
      ? "recently-modified"
      : null;
  };
  const processUse = async (
    targetReal: string,
    checker: ActiveStorageCheck = freshCheckActiveUse,
  ): Promise<Exclude<ActiveStorageStatus, "unused"> | null> => {
    try {
      const status = await checker(targetReal, { signal: options.signal });
      return status === "unused" ? null : status;
    } catch {
      options.signal?.throwIfAborted();
      return "active-use-check-failed";
    }
  };
  /**
   * Why a thread's local directory must not be removed right now, or null.
   * The directory is measured after the slower process check, so anything
   * created while processes were being inspected is noticed as well.
   * Always uses fresh per-directory checks, never a preview snapshot.
   */
  const activeStorageReason = async (threadId: string): Promise<string | null> => {
    if (!storageRootDir) return null;
    const measure = () =>
      measureLocalThreadStorage(
        storageRootDir,
        threadId,
        options.signal,
        options.scanLimits,
      );
    const before = await measure();
    if (before.skippedReason === "storage-root-missing") return null;
    const reason = keepReason(before);
    if (reason) return reason;
    if (before.newestMtimeMs === null || !before.path) return null;
    return (await processUse(before.path, freshCheckActiveUse)) ?? keepReason(await measure());
  };
  const fileItems: FileCleanupItemReport[] = [];
  const notRemovable: { id: string; path: string }[] = [];
  let reclaimableBytes = 0;
  let reclaimedBytes = 0;
  let clearedCount = 0;
  const fileSkipped = { ...filePlan.skipped };
  const bumpFileSkipped = (reason: string) => {
    fileSkipped[reason] = (fileSkipped[reason] ?? 0) + 1;
  };
  let fileLoopHitLimit = false;
  let activeFileSkips = 0;

  if (!storageRootDir) {
    bumpFileSkipped("server-data-dir-unavailable");
  } else {
    for (const candidate of filePlan.candidates) {
      if (fileItems.length >= limit || activeFileSkips >= MAX_ACTIVE_SKIPS) {
        fileLoopHitLimit = true;
        break;
      }
      options.signal?.throwIfAborted();
      if (deferrals.files.has(candidate.id)) {
        bumpFileSkipped("active-check-deferred");
        continue;
      }
      const measured = await measureLocalThreadStorage(
        storageRootDir,
        candidate.id,
        options.signal,
        options.scanLimits,
      );
      if (measured.skippedReason) {
        if (measured.skippedReason === "storage-scan-limit") {
          activeFileSkips++;
          deferrals.files.add(candidate.id);
        }
        bumpFileSkipped(measured.skippedReason);
        continue;
      }
      if (!measured.exists || !measured.path) {
        continue;
      }
      // If thread has an environment, verify its storage location resolves to this local dir.
      if (
        candidate.environmentId !== null &&
        typeof bb.sdk.threads.storageLocation === "function"
      ) {
        try {
          const loc = await bb.sdk.threads.storageLocation({
            threadId: candidate.id,
            signal: options.signal,
          });
          if (path.resolve(loc.storageRootPath) !== path.resolve(measured.path)) {
            bumpFileSkipped("remote-host-storage");
            continue;
          }
        } catch {
          bumpFileSkipped("storage-location-unavailable");
          continue;
        }
      }

      if (measured.blockedBy)
        notRemovable.push({
          id: candidate.id,
          path: (path.relative(measured.path, measured.blockedBy) || ".").slice(0, 200),
        });
      const active =
        keepReason(measured) ??
        (await processUse(measured.path, previewCheckActiveUse));
      if (active) {
        activeFileSkips++;
        deferrals.files.add(candidate.id);
        bumpFileSkipped(active);
        continue;
      }

      let cleared = false;
      if (!dryRun && config.enableArchivedFileCleanup) {
        try {
          const recheck = await revalidateArchivedThread(
            bb,
            candidate.id,
            config,
            config.clearArchivedFilesAfterDays,
            now,
            options.signal,
          );
          if (!recheck.ok) {
            bumpFileSkipped(`recheck-${recheck.reason}`);
            continue;
          }
          const st = await lstat(measured.path);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            bumpFileSkipped("not-a-directory");
            continue;
          }
          const activeNow = await activeStorageReason(candidate.id);
          if (activeNow) {
            activeFileSkips++;
            deferrals.files.add(candidate.id);
            bumpFileSkipped(`recheck-${activeNow}`);
            continue;
          }
          await rm(measured.path, { recursive: true, force: true });
          cleared = true;
          clearedCount++;
          reclaimedBytes += measured.sizeBytes;
        } catch (error) {
          errors.push(
            `file-cleanup ${candidate.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      reclaimableBytes += measured.sizeBytes;
      fileItems.push({
        id: candidate.id,
        title: candidate.title.slice(0, 200),
        archivedAt: candidate.archivedAt,
        effectiveDays: candidate.effectiveDays,
        sizeBytes: measured.sizeBytes,
        fileCount: measured.fileCount,
        cleared,
      });
    }
    if (activeFileSkips < MAX_ACTIVE_SKIPS) deferrals.files.clear();
  }

  // 2. Automated/child thread export + verified delete (bottom-up leaves first).
  const deleteSkipped = { ...deletePlan.skipped };
  const bumpDeleteSkipped = (reason: string) => {
    deleteSkipped[reason] = (deleteSkipped[reason] ?? 0) + 1;
  };
  let processedDeletes = 0;
  let activeDeleteSkips = 0;
  let deleteLoopHitLimit = false;
  const deleteItems: ExportDeleteItemReport[] = [];
  let exportedCount = 0;
  let deletedCount = 0;

  const snapshotById = new Map(snapshots.map((s) => [s.id, s]));
  const blockedOwnerIds = new Set<string>();
  /** A failed or skipped thread stays, so its owners must stay as well. */
  const blockOwnersOf = (threadId: string) => {
    const snapshot = snapshotById.get(threadId);
    if (snapshot) for (const id of ownerIds(snapshot)) blockedOwnerIds.add(id);
  };

  let validatedExportDir = "";
  if (!dryRun && config.enableAutomatedExportDelete) {
    try {
      validatedExportDir = validateExportDir(config.exportDir);
      if (!validatedExportDir) {
        errors.push(
          "export-delete: exportDir is empty; refusing to delete any thread without verified export",
        );
      }
    } catch (error) {
      errors.push(
        `export-delete: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  for (const candidate of deletePlan.candidates) {
    if (processedDeletes >= limit || activeDeleteSkips >= MAX_ACTIVE_SKIPS) {
      deleteLoopHitLimit = true;
      break;
    }
    options.signal?.throwIfAborted();
    if (dryRun || !config.enableAutomatedExportDelete || !validatedExportDir) {
      processedDeletes++;
      deleteItems.push({
        id: candidate.id,
        title: candidate.title.slice(0, 200),
        reason: candidate.reason,
        archivedAt: candidate.archivedAt,
        effectiveDays: candidate.effectiveDays,
        deleted: false,
      });
      continue;
    }

    if (deferrals.deletes.has(candidate.id)) {
      blockOwnersOf(candidate.id);
      bumpDeleteSkipped("active-check-deferred");
      continue;
    }

    if (blockedOwnerIds.has(candidate.id)) {
      blockOwnersOf(candidate.id);
      bumpDeleteSkipped("descendant-failed");
      continue;
    }

    try {
      // Active storage and the owners it blocks do not count towards the limit:
      // the order is stable, so they would hold back later candidates every pass.
      const active = await activeStorageReason(candidate.id);
      if (active) {
        blockOwnersOf(candidate.id);
        activeDeleteSkips++;
        deferrals.deletes.add(candidate.id);
        bumpDeleteSkipped(active);
        continue;
      }
      processedDeletes++;

      const preCheck = await revalidateArchivedThread(
        bb,
        candidate.id,
        config,
        config.exportDeleteAfterDays,
        now,
        options.signal,
      );
      if (!preCheck.ok) {
        blockOwnersOf(candidate.id);
        bumpDeleteSkipped(`recheck-${preCheck.reason}`);
        continue;
      }
      const preOwners = await revalidateDeletionOwners(
        bb,
        preCheck.thread,
        knownThreadIds,
        config,
        options.signal,
      );
      if (preOwners) {
        blockOwnersOf(candidate.id);
        bumpDeleteSkipped(`recheck-${preOwners}`);
        continue;
      }
      const preChildren = await bb.sdk.threads.childSummary({
        threadId: candidate.id,
        signal: options.signal,
      });
      if (preChildren.nonDeletedChildCount > 0) {
        blockOwnersOf(candidate.id);
        bumpDeleteSkipped("has-non-deleted-children");
        continue;
      }

      const exported = await exportAndVerifyThread(
        bb,
        preCheck.thread as unknown as Record<string, unknown> & {
          id: string;
          archivedAt: number | null;
        },
        preCheck.meta,
        validatedExportDir,
        options.signal,
        now,
      );
      exportedCount++;

      // Final revalidation right before destructive delete.
      const postCheck = await revalidateArchivedThread(
        bb,
        candidate.id,
        config,
        config.exportDeleteAfterDays,
        now,
        options.signal,
      );
      if (
        !postCheck.ok ||
        postCheck.meta.unarchiveCount !== preCheck.meta.unarchiveCount
      ) {
        blockOwnersOf(candidate.id);
        bumpDeleteSkipped("changed-during-export");
        continue;
      }
      const postOwners = await revalidateDeletionOwners(
        bb,
        postCheck.thread,
        knownThreadIds,
        config,
        options.signal,
      );
      if (postOwners) {
        blockOwnersOf(candidate.id);
        bumpDeleteSkipped(`owner-changed-during-export`);
        continue;
      }
      const postChildren = await bb.sdk.threads.childSummary({
        threadId: candidate.id,
        signal: options.signal,
      });
      if (postChildren.nonDeletedChildCount > 0) {
        blockOwnersOf(candidate.id);
        bumpDeleteSkipped("child-added-during-export");
        continue;
      }

      // Deleting a thread may take its local storage directory with it.
      const activeNow = await activeStorageReason(candidate.id);
      if (activeNow) {
        blockOwnersOf(candidate.id);
        bumpDeleteSkipped(`recheck-${activeNow}`);
        continue;
      }

      await bb.sdk.threads.delete({
        threadId: candidate.id,
        childThreadsConfirmed: false,
      });
      deletedCount++;
      deleteItems.push({
        id: candidate.id,
        title: candidate.title.slice(0, 200),
        reason: candidate.reason,
        archivedAt: candidate.archivedAt,
        effectiveDays: candidate.effectiveDays,
        deleted: true,
        archivePath: exported.archivePath,
        sha256: exported.sha256,
        compressedBytes: exported.compressedBytes,
        eventCount: exported.eventCount,
      });
    } catch (error) {
      blockOwnersOf(candidate.id);
      errors.push(
        `export-delete ${candidate.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (activeDeleteSkips < MAX_ACTIVE_SKIPS) deferrals.deletes.clear();

  return {
    dryRun,
    enableArchivedFileCleanup: config.enableArchivedFileCleanup,
    enableAutomatedExportDelete: config.enableAutomatedExportDelete,
    scannedArchived,
    limit,
    fileCleanup: {
      eligibleCount: filePlan.candidates.length,
      candidateCount: fileItems.length,
      clearedCount,
      reclaimableBytes,
      reclaimedBytes,
      skipped: fileSkipped,
      notRemovable,
      items: fileItems.slice(0, REPORT_LIST_LIMIT),
    },
    exportDelete: {
      eligibleCount: deletePlan.candidates.length,
      candidateCount: deleteItems.length,
      exportedCount,
      deletedCount,
      skipped: deleteSkipped,
      items: deleteItems.slice(0, REPORT_LIST_LIMIT),
    },
    errors: errors.slice(0, REPORT_LIST_LIMIT),
    truncated:
      fileLoopHitLimit ||
      fileItems.length > REPORT_LIST_LIMIT ||
      deleteItems.length > REPORT_LIST_LIMIT ||
      errors.length > REPORT_LIST_LIMIT ||
      deleteLoopHitLimit,
  };
}
