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

async function usedOnLinux(
  targetReal: string,
  procRoot: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  const checkBudget = () => {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw new Error("procfs scan timed out");
  };
  const isInside = (link: string | null) => {
    if (link === null) return false;
    const target = link.endsWith(DELETED_SUFFIX)
      ? link.slice(0, -DELETED_SUFFIX.length)
      : link;
    return target === targetReal || target.startsWith(targetReal + path.sep);
  };
  const pids = (await readdir(procRoot)).filter((name) => /^\d+$/.test(name));
  if (pids.length === 0) throw new Error("No processes visible in procfs");
  for (const pid of pids) {
    checkBudget();
    if (isInside(await skipVanished(readlink(path.join(procRoot, pid, "cwd")))))
      return true;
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
        if (links.some(isInside)) return true;
      } while (batch.length === FD_BATCH_SIZE);
    } finally {
      await fds.close();
    }
  }
  return false;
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
  options: {
    signal?: AbortSignal;
    platform?: NodeJS.Platform;
    procRoot?: string;
    procTimeoutMs?: number;
    execFile?: ExecFileRunner;
  } = {},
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
