// Runs on the thread's machine: is anything of a quiet thread still alive or unsent?
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { LiveWorkInput, LiveWorkOutput } from "./live-work-contract.js";
import { detachedProcesses, readProcesses, type OwnProcess, type ProcessTable } from "./processes.js";
import { unsentCommits, type RemoteTips } from "./unsent.js";

const PARALLEL_CHECKOUTS = 4;

interface Options {
  signal: AbortSignal;
  /** BB starts plugin workers and agent sessions from one daemon process. */
  daemonPid?: number;
  processes?: (signal: AbortSignal) => Promise<ProcessTable>;
  platform?: NodeJS.Platform;
  /** Replaces the code hosts that may be asked. */
  origins?: readonly string[];
}

export async function checkLiveWork(input: LiveWorkInput, options: Options): Promise<LiveWorkOutput> {
  const { daemonPid = process.ppid, processes = readProcesses, platform = process.platform } = options;
  // Processes cannot be listed elsewhere, so nothing would be archived anyway.
  // On Windows even looking at a path can contact another machine.
  if (platform !== "linux" && platform !== "darwin") {
    const unknown = { processes: null, commits: null, reason: "git" as const };
    return { threads: null, worktrees: Object.fromEntries(input.worktrees.map(({ id }) => [id, unknown])) };
  }
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(input.budgetMs)]);
  // Without its daemon this worker cannot tell an agent session from a detached job.
  const detached: Promise<OwnProcess[] | null> = daemonPid > 1
    ? processes(signal).then((table) => detachedProcesses(table, daemonPid), () => null)
    : Promise.resolve(null);

  const worktrees: LiveWorkOutput["worktrees"] = {};
  const tips: RemoteTips = new Map();
  const queue = [...input.worktrees];
  await Promise.all(Array.from({ length: PARALLEL_CHECKOUTS }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { id, paths } = next;
      const git = await unsentCommits(paths, tips, signal, platform, options.origins);
      const running = await detached;
      const roots = await Promise.all(paths.map((p) => realpath(p).catch(() => p)));
      const inside = (cwd: string | null) => cwd !== null &&
        roots.some((root) => cwd === root || cwd.startsWith(root + path.sep));
      worktrees[id] = { processes: running && running.filter((p) => inside(p.cwd)).length, ...git };
    }
  }));

  const running = await detached;
  options.signal.throwIfAborted();
  if (!running) return { threads: null, worktrees };
  const threads: Record<string, number> = {};
  const wanted = new Set(input.threads);
  for (const { threadId } of running)
    if (threadId !== null && wanted.has(threadId)) threads[threadId] = (threads[threadId] ?? 0) + 1;
  return { threads, worktrees };
}
