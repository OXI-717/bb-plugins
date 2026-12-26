// Asks each machine about the threads that a plan would archive.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { liveWorkContract, type LiveWorkOutput } from "./live-work-contract.js";

/** The machine stops looking after this long; what is left counts as unchecked. */
const HOST_BUDGET_MS = 60_000;
const CALL_TIMEOUT_MS = 90_000;

/** Why a quiet thread must stay. Nothing set means that nothing holds it. */
export interface Hold {
  processes?: number;
  commits?: number;
  unchecked?: string;
}
export interface Candidate {
  id: string;
  hostId: string | null;
  /** Its environment, if archiving takes the last live thread away from it. */
  abandonedEnvironmentId: string | null;
}

export function holdReasons(hold: Hold): string[] {
  return [
    ...(hold.processes ? [`live process (${hold.processes})`] : []),
    ...(hold.commits ? [`unsent commits (${hold.commits})`] : []),
    ...(hold.unchecked !== undefined ? [`could not check: ${hold.unchecked}`] : []),
  ];
}

const REASON = { git: "git", remote: "remote repository", timeout: "timeout" } as const;

async function doomedCheckout(bb: BbPluginApi, environmentId: string, signal?: AbortSignal) {
  const environment = await bb.sdk.environments.get({ environmentId, signal });
  // BB leaves every other checkout where it is, with its commits.
  if (!environment.managed || !environment.isGitRepo) return null;
  if (!environment.path) throw new Error("no path");
  const { additionalPaths } = environment as { additionalPaths?: { path: string }[] };
  return [environment.path, ...(additionalPaths ?? []).map((folder) => folder.path)];
}

export async function findHolds(
  bb: BbPluginApi, candidates: readonly Candidate[], signal?: AbortSignal,
): Promise<Map<string, Hold>> {
  const holds = new Map<string, Hold>();
  const machines = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    // A thread without a machine never ran anything.
    if (candidate.hostId === null) {
      if (candidate.abandonedEnvironmentId !== null) holds.set(candidate.id, { unchecked: "environment" });
      continue;
    }
    const threads = machines.get(candidate.hostId);
    if (threads) threads.push(candidate);
    else machines.set(candidate.hostId, [candidate]);
  }
  if (!machines.size) return holds;

  const client = bb.hosts.experimental_client({ contract: liveWorkContract });
  await Promise.all([...machines].map(async ([hostId, threads]) => {
    const checkouts = new Map<string, string[] | null | "unknown">();
    const ids = [...new Set(threads.flatMap((t) => t.abandonedEnvironmentId ?? []))];
    for (let i = 0; i < ids.length; i += 8)
      await Promise.all(ids.slice(i, i + 8).map(async (id) => {
        checkouts.set(id, await doomedCheckout(bb, id, signal).catch(() => "unknown" as const));
      }));
    signal?.throwIfAborted();
    let answer: LiveWorkOutput | undefined;
    try {
      answer = await client.call("check", {
        threads: threads.map((t) => t.id),
        worktrees: [...checkouts].flatMap(([id, paths]) => Array.isArray(paths) ? [{ id, paths }] : []),
        budgetMs: HOST_BUDGET_MS,
      }, { hostId, timeoutMs: CALL_TIMEOUT_MS, signal });
    } catch {
      // The error may quote paths. An offline machine and one without this
      // version look alike, and neither can vouch for its threads.
      signal?.throwIfAborted();
    }
    for (const { id, abandonedEnvironmentId } of threads) {
      if (!answer) {
        holds.set(id, { unchecked: "machine did not answer" });
        continue;
      }
      const checkout = abandonedEnvironmentId === null ? null : checkouts.get(abandonedEnvironmentId);
      const worktree = Array.isArray(checkout)
        ? answer.worktrees[abandonedEnvironmentId!] ?? { processes: null, commits: null }
        : undefined;
      const processes = Math.max(answer.threads?.[id] ?? 0, worktree?.processes ?? 0);
      const unchecked =
        answer.threads === null ? "process list"
          : checkout === "unknown" ? "environment"
            : worktree?.commits === null ? REASON[worktree.reason ?? "git"]
              : undefined;
      const hold: Hold = {
        ...(processes ? { processes } : {}),
        ...(worktree?.commits ? { commits: worktree.commits } : {}),
        ...(unchecked !== undefined ? { unchecked } : {}),
      };
      if (Object.keys(hold).length) holds.set(id, hold);
    }
  }));
  return holds;
}
