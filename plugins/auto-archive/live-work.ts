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
  /** In a worktree the thread made or attached; its own one is guarded separately. */
  uncommitted?: boolean;
  unchecked?: string;
}
export interface Candidate {
  id: string;
  /** Machine of its own environment; none if the agent runs on the BB server. */
  hostId: string | null;
  environmentId: string | null;
  /** Further environments that the thread made or attached; null if unreadable. */
  workEnvironmentIds: readonly string[] | null;
  /** Those of its environments that no other live thread keeps after the archive. */
  abandoned: ReadonlySet<string>;
}

export function holdReasons(hold: Hold): string[] {
  return [
    ...(hold.processes ? [`live process (${hold.processes})`] : []),
    ...(hold.commits ? [`unsent commits (${hold.commits})`] : []),
    ...(hold.uncommitted ? ["uncommitted changes"] : []),
    ...(hold.unchecked !== undefined ? [`could not check: ${hold.unchecked}`] : []),
  ];
}

const REASON = { git: "git", remote: "remote repository", timeout: "timeout" } as const;

interface Place {
  hostId: string;
  /** Folders of a checkout that BB removes; null if it stays or is gone. */
  paths: string[] | null;
  dirty: boolean;
}
async function locate(bb: BbPluginApi, environmentId: string, own: boolean, abandoned: boolean, signal?: AbortSignal): Promise<Place> {
  const environment = await bb.sdk.environments.get({ environmentId, signal });
  const place = { hostId: environment.hostId, paths: null, dirty: false };
  // BB leaves every other checkout where it is, with its commits.
  if (!abandoned || environment.status === "destroyed" || !environment.managed || !environment.isGitRepo) return place;
  if (!environment.path) throw new Error("no path");
  const { additionalPaths } = environment as { additionalPaths?: { path: string }[] };
  const paths = [environment.path, ...(additionalPaths ?? []).map((folder) => folder.path)];
  if (own) return { ...place, paths };
  const status = await bb.sdk.environments.status({ environmentId, signal });
  if (status.outcome !== "available") throw new Error("unknown state");
  return { ...place, paths, dirty: status.workspace.workingTree.hasUncommittedChanges };
}

export async function findHolds(
  bb: BbPluginApi, candidates: readonly Candidate[], signal?: AbortSignal,
): Promise<Map<string, Hold>> {
  const places = new Map<string, Place | null>();
  const wanted = new Map<string, { own: boolean; abandoned: boolean }>();
  for (const c of candidates) {
    for (const id of c.workEnvironmentIds ?? [])
      wanted.set(id, { own: wanted.get(id)?.own ?? false, abandoned: c.abandoned.has(id) });
    if (c.environmentId !== null && c.abandoned.has(c.environmentId))
      wanted.set(c.environmentId, { own: true, abandoned: true });
  }
  const lookups = [...wanted];
  for (let i = 0; i < lookups.length; i += 8)
    await Promise.all(lookups.slice(i, i + 8).map(async ([id, { own, abandoned }]) => {
      places.set(id, await locate(bb, id, own, abandoned, signal).catch(() => null));
    }));
  signal?.throwIfAborted();

  const machines = new Map<string, { threads: Set<string>; worktrees: Map<string, string[]> }>();
  const machine = (hostId: string) => {
    let entry = machines.get(hostId);
    if (!entry) machines.set(hostId, entry = { threads: new Set(), worktrees: new Map() });
    return entry;
  };
  const visits = candidates.map((c) => {
    const hosts = new Set<string>();
    const checkouts: { id: string; hostId: string }[] = [];
    let unknown = c.workEnvironmentIds === null;
    let dirty = false;
    if (c.hostId !== null) hosts.add(c.hostId);
    const ids = new Set(c.workEnvironmentIds ?? []);
    if (c.environmentId !== null && c.abandoned.has(c.environmentId)) ids.add(c.environmentId);
    for (const id of ids) {
      const place = places.get(id);
      const hostId = id === c.environmentId ? c.hostId : place?.hostId;
      if (!place || !hostId) {
        unknown = true;
        continue;
      }
      hosts.add(hostId);
      dirty ||= place.dirty;
      if (!place.paths) continue;
      checkouts.push({ id, hostId });
      machine(hostId).worktrees.set(id, place.paths);
    }
    for (const hostId of hosts) machine(hostId).threads.add(c.id);
    return { id: c.id, hosts, checkouts, unknown, dirty };
  });

  const answers = new Map<string, LiveWorkOutput>();
  if (machines.size) {
    const client = bb.hosts.experimental_client({ contract: liveWorkContract });
    await Promise.all([...machines].map(async ([hostId, { threads, worktrees }]) => {
      try {
        answers.set(hostId, await client.call("check", {
          threads: [...threads],
          worktrees: [...worktrees].map(([id, paths]) => ({ id, paths })),
          budgetMs: HOST_BUDGET_MS,
        }, { hostId, timeoutMs: CALL_TIMEOUT_MS, signal }));
      } catch {
        // The error may quote paths. An offline machine and one without this
        // version look alike, and neither can vouch for its threads.
        signal?.throwIfAborted();
      }
    }));
  }

  const holds = new Map<string, Hold>();
  for (const { id, hosts, checkouts, unknown, dirty } of visits) {
    let started = 0;
    let inside = 0;
    let commits = 0;
    let unchecked = unknown ? "environment" : undefined;
    for (const hostId of hosts) {
      const answer = answers.get(hostId);
      if (!answer) unchecked ??= "machine did not answer";
      else if (answer.threads === null) unchecked ??= "process list";
      else started += answer.threads[id] ?? 0;
    }
    for (const { id: environmentId, hostId } of checkouts) {
      const answer = answers.get(hostId);
      if (!answer) continue;
      const worktree = answer.worktrees[environmentId];
      inside += worktree?.processes ?? 0;
      commits += worktree?.commits ?? 0;
      if (!worktree || worktree.commits === null) unchecked ??= REASON[worktree?.reason ?? "git"];
    }
    // One process can be counted both by its thread and by its directory.
    const processes = Math.max(started, inside);
    const hold: Hold = {
      ...(processes ? { processes } : {}),
      ...(commits ? { commits } : {}),
      ...(dirty ? { uncommitted: true } : {}),
      ...(unchecked !== undefined ? { unchecked } : {}),
    };
    if (Object.keys(hold).length) holds.set(id, hold);
  }
  return holds;
}
