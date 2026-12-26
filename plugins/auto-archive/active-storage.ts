// Detects whether a live process of this host still uses a thread-storage directory.
import { execFile as nodeExecFile } from "node:child_process";
import { opendir, readdir, readlink } from "node:fs/promises";
import path from "node:path";

export type ActiveStorageStatus =
  | "unused"
  | "in-use-by-process"
  | "active-use-check-failed";

export type ActiveStorageCheck = (
  targetReal: string,
  options?: { signal?: AbortSignal },
) => Promise<ActiveStorageStatus>;

export interface ActiveStorageOptions {
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  procRoot?: string;
  procTimeoutMs?: number;
  execFile?: ExecFileRunner;
}

export interface ActiveStorageSnapshot {
  check(targetReal: string): ActiveStorageStatus;
}

/** Resolves with the exit result; `code` is null for a killed or timed out process. */
export type ExecFileRunner = (
  file: string,
  args: string[],
  options: { timeout: number; signal?: AbortSignal },
) => Promise<{ code: number | string | null; stdout: string; stderr: string }>;

const LSOF_TIMEOUT_MS = 5000;
const PROC_TIMEOUT_MS = 10_000;
/** Descriptor links read at once; one process can hold a great many of them. */
const FD_BATCH_SIZE = 64;
const DELETED_SUFFIX = " (deleted)";
/** The process exited meanwhile, or belongs to a user this server cannot inspect. */
const SKIPPED_PROC_ERRORS = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM"]);

const runExecFile: ExecFileRunner = (file, args, options) =>
  new Promise((resolve) => {
    nodeExecFile(
      file,
      args,
      {
        ...options,
        // lsof lives in /usr/sbin, which a service environment may omit from PATH.
        env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/usr/bin` },
      },
      (error, stdout, stderr) =>
        resolve({ code: error ? (error.code ?? null) : 0, stdout, stderr }),
    );
  });

async function skipVanished<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && SKIPPED_PROC_ERRORS.has(code)) return null;
    throw error;
  }
}

function normalizeProcLink(link: string): string {
  return link.endsWith(DELETED_SUFFIX)
    ? link.slice(0, -DELETED_SUFFIX.length)
    : link;
}

function stripTrailingSep(target: string): string {
  let end = target.length;
  while (end > 1 && target[end - 1] === path.sep) end--;
  return end === target.length ? target : target.slice(0, end);
}

function recordPrefixes(
  used: Set<string>,
  target: string,
  scopeRoot?: string,
): void {
  if (!target.startsWith(path.sep)) return;
  const normalized = stripTrailingSep(target);
  if (scopeRoot !== undefined) {
    const scopePrefix = scopeRoot.endsWith(path.sep)
      ? scopeRoot
      : scopeRoot + path.sep;
    if (!normalized.startsWith(scopePrefix)) return;
  }
  let current = normalized;
  while (current.length > 0 && current !== scopeRoot) {
    if (used.has(current)) break;
    used.add(current);
    const sep = current.lastIndexOf(path.sep);
    if (sep <= 0) break;
    current = current.slice(0, sep);
  }
}

async function scanProcLinks(
  procRoot: string,
  timeoutMs: number,
  onLink: (target: string) => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  const checkBudget = () => {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw new Error("procfs scan timed out");
  };
  const pids = (await readdir(procRoot)).filter((name) => /^\d+$/.test(name));
  if (pids.length === 0) throw new Error("No processes visible in procfs");
  for (const pid of pids) {
    checkBudget();
    const cwd = await skipVanished(readlink(path.join(procRoot, pid, "cwd")));
    if (cwd !== null && onLink(normalizeProcLink(cwd))) return true;
    const fdDir = path.join(procRoot, pid, "fd");
    const fds = await skipVanished(opendir(fdDir));
    if (fds === null) continue;
    try {
      let batch: string[];
      do {
        checkBudget();
        batch = [];
        while (batch.length < FD_BATCH_SIZE) {
          const entry = await skipVanished(fds.read());
          if (entry === null) break;
          batch.push(entry.name);
        }
        const links = await Promise.all(
          batch.map((fd) => skipVanished(readlink(path.join(fdDir, fd)))),
        );
        for (const link of links) {
          if (link !== null && onLink(normalizeProcLink(link))) return true;
        }
      } while (batch.length === FD_BATCH_SIZE);
    } finally {
      await fds.close();
    }
  }
  return false;
}

async function usedOnLinux(
  targetReal: string,
  procRoot: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return scanProcLinks(
    procRoot,
    timeoutMs,
    (target) => target === targetReal || target.startsWith(targetReal + path.sep),
    signal,
  );
}

async function usedOnMac(
  targetReal: string,
  execFile: ExecFileRunner,
  signal?: AbortSignal,
): Promise<boolean> {
  const { code, stdout, stderr } = await execFile(
    "lsof",
    ["-F", "pn", "+D", targetReal],
    { timeout: LSOF_TIMEOUT_MS, signal },
  );
  // Exit 1 covers both "nothing found" and "some files below +D are not open".
  if ((code === 0 || code === 1) && stdout.trim() !== "") return true;
  if (code === 1 && stderr.trim() === "") return false;
  throw new Error("lsof did not give a definite answer");
}

/**
 * Looks for a process whose working directory or open file is `targetReal` or
 * lies below it. Any doubt is reported as "active-use-check-failed", which
 * callers must treat as active. Only an abort rejects.
 */
export async function checkActiveStorage(
  targetReal: string,
  options: ActiveStorageOptions = {},
): Promise<ActiveStorageStatus> {
  const { signal, platform = process.platform } = options;
  signal?.throwIfAborted();
  try {
    let used: boolean;
    if (platform === "linux")
      used = await usedOnLinux(
        targetReal,
        options.procRoot ?? "/proc",
        options.procTimeoutMs ?? PROC_TIMEOUT_MS,
        signal,
      );
    else if (platform === "darwin")
      used = await usedOnMac(targetReal, options.execFile ?? runExecFile, signal);
    else return "active-use-check-failed";
    return used ? "in-use-by-process" : "unused";
  } catch {
    signal?.throwIfAborted();
    return "active-use-check-failed";
  }
}

/**
 * Walks Linux `/proc` once and returns a read-only matcher for preview passes.
 * Any failure, timeout, empty procfs or out-of-scope lookup fails closed as
 * `"active-use-check-failed"`. Never use this snapshot for real deletion.
 */
export async function snapshotActiveStorage(
  options: ActiveStorageOptions & { scopeRoot?: string } = {},
): Promise<ActiveStorageSnapshot> {
  const { signal, platform = process.platform, scopeRoot } = options;
  signal?.throwIfAborted();
  if (platform !== "linux") {
    return { check: () => "active-use-check-failed" };
  }
  const normalizedScope =
    scopeRoot !== undefined ? stripTrailingSep(scopeRoot) : undefined;
  const used = new Set<string>();
  try {
    await scanProcLinks(
      options.procRoot ?? "/proc",
      options.procTimeoutMs ?? PROC_TIMEOUT_MS,
      (target) => {
        recordPrefixes(used, target, normalizedScope);
        return false;
      },
      signal,
    );
  } catch {
    signal?.throwIfAborted();
    return { check: () => "active-use-check-failed" };
  }
  const scopePrefix =
    normalizedScope !== undefined
      ? normalizedScope.endsWith(path.sep)
        ? normalizedScope
        : normalizedScope + path.sep
      : undefined;
  return {
    check(targetReal: string): ActiveStorageStatus {
      const normalized = stripTrailingSep(targetReal);
      if (scopePrefix !== undefined && !normalized.startsWith(scopePrefix)) {
        return "active-use-check-failed";
      }
      return used.has(normalized) ? "in-use-by-process" : "unused";
    },
  };
}
