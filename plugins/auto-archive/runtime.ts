import { readAutomationTargets, type AutomationTargets } from "./automation-targets.js";
import type { Branch } from "./failures.js";
import { readInventory } from "./inventory.js";
import { findHolds, holdReasons, type Candidate, type Hold } from "./live-work.js";
import { MissingWorkspaces } from "./missing-workspaces.js";
import { loadThreadProtectionMeta, permanentIds } from "./permanent.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  DEFAULT_CHILD_INACTIVITY_HOURS,
  HOUR,
  MAX_RETENTION_HOURS,
  countThreadExclusions,
  affectedSnapshots,
  owners,
  planRoot,
  planPrune,
  planSweep,
  quietWindowMs,
  resolveChildInactivityHours,
  type Action,
  type Config,
  type Plan,
  type Snapshot,
} from "./policy.js";

export interface Report extends Plan {
  config: {
    childMinDepth: number;
    childInactivityHours: number;
    childInactivityDays?: number;
    errorInactivityHours?: number;
  };
  dryRun: boolean;
  /** Set when BB's automation list was unusable, so every thread was protected. */
  automationsUnavailable?: string;
  scanned: number;
  archivedRoots: number;
  archivedChildren: number;
  exclusions: {
    scanned: number;
    reasons: ReturnType<typeof countThreadExclusions>;
    overlapping: true;
  };
  detached: number;
  candidates: { id: string; title: string; scope: "root" | "child" }[];
  /** Quiet threads that stay because of live or unsent work on their machine. */
  held: { id: string; title: string; reasons: string[] }[];
  heldReasons: { threads: number; liveProcess: number; unsentCommits: number; uncommittedChanges: number; notChecked: number };
}
/** Where a live thread works. It is not part of a plan's fingerprint. */
type Places = Map<string, Omit<Candidate, "id" | "abandoned">>;
/** Newer than the oldest supported SDK, so its form is not taken for granted. */
function workEnvironments(thread: object): string[] | null {
  const { workEnvironmentIds: ids = [] } = thread as { workEnvironmentIds?: unknown };
  return Array.isArray(ids) && ids.every((id) => typeof id === "string" && id !== "") ? ids : null;
}
async function mapBatches<T>(items: T[], fn: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += 8)
    await Promise.all(items.slice(i, i + 8).map(fn));
}
// A child archive can affect its whole cascade. Its eligibility also depends
// on depth and protection along owner paths. Follow freshly listed edges.
function childProbeGroups(snapshots: Snapshot[], rootId: string) {
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const t of snapshots) {
    const ids = owners(t);
    parents.set(t.id, ids);
    for (const id of ids) {
      const siblings = children.get(id) ?? [];
      siblings.push(t.id);
      children.set(id, siblings);
    }
  }
  function reachable(start: Set<string>, edges: Map<string, string[]>) {
    const ids = new Set(start);
    for (const id of ids)
      for (const next of edges.get(id) ?? []) ids.add(next);
    return ids;
  }
  const narrow = reachable(reachable(new Set([rootId]), children), parents);
  // Other trees can influence root selection through a shared descendant.
  const component = new Set(narrow);
  for (const id of component) {
    for (const parent of parents.get(id) ?? []) component.add(parent);
    for (const child of children.get(id) ?? []) component.add(child);
  }
  return {
    narrow: snapshots.filter(t => narrow.has(t.id)),
    remaining: snapshots.filter(t => component.has(t.id) && !narrow.has(t.id)),
  };
}
const automationState = (id: string, { ids, unavailable }: AutomationTargets) => ({
  automation: ids.has(id),
  ...(unavailable !== undefined ? { automationsUnavailable: unavailable } : {}),
});
export async function collect(
  bb: BbPluginApi,
  config: Config,
  now: number,
  signal?: AbortSignal,
  childRootId?: string,
  absences?: MissingWorkspaces,
  places?: Places,
  /** Found earlier in this operation: a held thread is no candidate again. */
  holds?: ReadonlyMap<string, Hold>,
): Promise<Snapshot[]> {
  // Archived intermediaries still carry cascade edges to live descendants.
  const { rows, changed } = await readInventory(bb, {}, signal);
  const automations = await readAutomationTargets(bb, signal);
  for (const t of rows.values())
    if (t.archivedAt === null)
      places?.set(t.id, {
        hostId: t.environmentHostId ?? null,
        environmentId: t.environmentId ?? null,
        workEnvironmentIds: workEnvironments(t),
      });
  const snapshots: Snapshot[] = [...rows.values()].map((t) => ({
    id: t.id,
    title: t.title,
    titleFallback: t.titleFallback,
    parentThreadId: t.parentThreadId,
    lifecycleOwnerThreadId: t.lifecycleOwnerThreadId,
    sourceThreadId: t.sourceThreadId,
    visibility: t.visibility,
    latestAttentionAt: t.latestAttentionAt,
    status: t.status,
    pinnedAt: t.pinnedAt,
    workspace: "unknown",
    archived: t.archivedAt !== null,
    ...(t.archivedAt === null ? automationState(t.id, automations) : {}),
    hold: holds?.get(t.id),
    busy: changed.has(t.id) || t.queuedWork !== "none" || t.hasPendingInteraction ||
      Object.values(t.activity).some((count) => count > 0),
  }));
  const statuses = new Map<string, Promise<Snapshot["workspace"]>>();
  async function probe(probes: Snapshot[]) {
    // Archived threads only link live ones: no plan reads their state.
    const live = probes.filter(t => !t.archived);
    const protection = await loadThreadProtectionMeta(bb, live.map(t => t.id), signal);
    await mapBatches(live, async (snapshot) => {
      signal?.throwIfAborted();
      const t = rows.get(snapshot.id)!;
      let at = t.latestAttentionAt;
      let workspace: Snapshot["workspace"] = "clean";
      // Child completions may not advance latestAttentionAt. Read actual turn
      // events as well; reads and metadata edits are excluded from activity.
      try {
        const events = await bb.sdk.threads.events.list({
          threadId: t.id,
          order: "desc",
          limit: "1",
          types: ["turn/started", "turn/completed", "turn/input/accepted"],
          signal,
        });
        if (events.length) at = Math.max(at, events[0].createdAt);
      } catch {
        at = NaN;
      } // Unknown activity protects the tree.
      if (t.environmentId) {
        const environmentId = t.environmentId;
        let status = statuses.get(environmentId);
        if (!status) {
          status = bb.sdk.environments
            .status({ environmentId, signal })
            .then((result): Snapshot["workspace"] => {
              // A disk that is briefly offline looks the same, so a missing
              // directory protects its thread until earlier passes confirm it.
              if (result.outcome === "unavailable" && result.failure?.code === "path_not_found")
                return absences?.missing(
                  environmentId, t.environmentHostId ?? null, result.failure.workspacePath,
                ) ? "missing" : "unknown";
              absences?.notMissing(environmentId);
              if (result.outcome === "available")
                return result.workspace.workingTree.hasUncommittedChanges
                  ? "dirty"
                  : "clean";
              return result.outcome === "not_applicable" &&
                t.environmentIsWorktree === false
                ? "clean"
                : "unknown";
            })
            .catch(() => {
              absences?.notMissing(environmentId);
              return "unknown" as const;
            });
          statuses.set(environmentId, status);
        }
        workspace = await status;
      } else if (t.environmentIsWorktree) workspace = "unknown";
      const meta = protection.get(t.id);
      snapshot.latestAttentionAt = at;
      snapshot.workspace = workspace;
      snapshot.permanent = meta?.permanent === true;
      snapshot.unarchiveCount = meta?.unarchiveCount ?? 0;
      snapshot.lastUnarchivedAt = meta?.lastUnarchivedAt ?? null;
    });
  }
  if (childRootId) {
    const { narrow, remaining } = childProbeGroups(snapshots, childRootId);
    if (!config.detachActiveDescendants && remaining.length) {
      await probe(narrow);
      // Without detaches, adding siblings can only disqualify an enclosing
      // branch: this eligible child already satisfies its install boundary.
      // All of the child's descendants and their owners are in the narrow set.
      if (typeof planRoot(narrow, config, now, childRootId, undefined, [], "child") !== "string")
        return narrow.sort((a, b) => a.id.localeCompare(b.id));
      await probe(remaining);
    } else {
      await probe([...narrow, ...remaining]);
    }
    return [...narrow, ...remaining].sort((a, b) => a.id.localeCompare(b.id));
  }
  await probe(snapshots);
  // Completion order must not affect plans or revalidation fingerprints.
  return snapshots.sort((a, b) => a.id.localeCompare(b.id));
}
/**
 * Plans, looks for live and unsent work of every thread in the plan and plans
 * again without the threads that have some. Holding a root can turn its deeper
 * branches into candidates, so this repeats until every candidate was checked.
 */
async function planChecked<P extends { actions: Action[] }>(
  bb: BbPluginApi,
  snapshots: readonly Snapshot[],
  places: Places,
  build: () => P,
  signal?: AbortSignal,
  /** Threads that the same operation archives as well. */
  doomed = new Set<string>(),
): Promise<P> {
  const byId = new Map(snapshots.map((t) => [t.id, t]));
  const checked = new Set<string>();
  for (;;) {
    const plan = build();
    const planned = plan.actions.flatMap((a) => a.archiveIds);
    const unchecked = planned.filter((id) => !checked.has(id));
    if (!unchecked.length) return plan;
    const leaving = new Set([...doomed, ...planned]);
    const inUse = new Set<string>();
    for (const [id, { environmentId, workEnvironmentIds }] of places)
      if (!leaving.has(id))
        for (const used of [environmentId, ...(workEnvironmentIds ?? [])]) if (used !== null) inUse.add(used);
    const holds = await findHolds(bb, unchecked.map((id) => {
      const place = places.get(id)!;
      const own = byId.get(id)!.workspace === "missing" ? null : place.environmentId;
      const abandoned = new Set([own, ...(place.workEnvironmentIds ?? [])]
        .filter((used): used is string => used !== null && !inUse.has(used)));
      return { id, ...place, abandoned };
    }), signal);
    for (const id of unchecked) {
      checked.add(id);
      const hold = holds.get(id);
      if (hold) byId.get(id)!.hold = hold;
    }
  }
}
const describeHolds = (snapshots: readonly Snapshot[], ids: readonly string[]) =>
  snapshots.flatMap((t) => t.hold && ids.includes(t.id) ? [`${t.id}: ${holdReasons(t.hold).join(", ")}`] : []);
interface OperationOptions {
  dryRun?: boolean;
  targetId?: string;
  signal?: AbortSignal;
  now?: number;
  includeChildren?: boolean;
  /** Told about every branch right before it is archived; the result is called right after. */
  announce?: (branch: Branch) => () => void;
}
export async function runOperation(
  bb: BbPluginApi,
  config: Config & { dryRun: boolean },
  options: OperationOptions = {},
): Promise<Report> {
  const now = options.now ?? Date.now();
  const dryRun = config.dryRun || options.dryRun === true;
  const absences = await MissingWorkspaces.load(bb, now);
  try {
    return await operate(bb, config, { ...options, now, dryRun }, absences);
  } finally {
    // A directory seen again must be forgotten even if the pass then failed.
    if (!dryRun) await absences.save(bb);
  }
}
async function operate(
  bb: BbPluginApi,
  config: Config,
  options: OperationOptions & { now: number; dryRun: boolean },
  absences: MissingWorkspaces,
): Promise<Report> {
  const { now, dryRun } = options;
  const build = (rows: Snapshot[]) =>
    options.targetId
      ? planPrune(rows, config, now, options.targetId)
      : planSweep(rows, config, now, options.includeChildren);
  const places: Places = new Map();
  const snapshots = await collect(bb, config, now, options.signal, undefined, absences, places);
  absences.forgetUnobserved();
  const plan = await planChecked(bb, snapshots, places, () => build(snapshots), options.signal);
  const titleOf = (t?: Snapshot) => t?.title ?? t?.titleFallback ?? "untitled";
  const held = snapshots.filter((t) => t.hold);
  const holds = new Map(held.map((t) => [t.id, t.hold!]));
  const scanned = snapshots.filter(t => !t.archived).length;
  const byId = new Map(snapshots.map(t => [t.id, t]));
  const automationsUnavailable = snapshots.find(t => t.automationsUnavailable)?.automationsUnavailable;
  const childInactivityHours =
    resolveChildInactivityHours(config) ?? DEFAULT_CHILD_INACTIVITY_HOURS;
  const report: Report = {
    ...plan,
    config: {
      childMinDepth: config.childMinDepth ?? 3,
      childInactivityHours,
      ...(config.childInactivityDays !== undefined
        ? { childInactivityDays: config.childInactivityDays }
        : {}),
      ...(config.errorInactivityHours !== undefined
        ? { errorInactivityHours: config.errorInactivityHours }
        : {}),
    },
    dryRun,
    ...(automationsUnavailable !== undefined ? { automationsUnavailable } : {}),
    scanned,
    exclusions: { scanned, reasons: countThreadExclusions(snapshots, config), overlapping: true },
    archivedChildren: 0,
    archivedRoots: 0,
    detached: 0,
    candidates: plan.actions.map((a) => ({
      id: a.rootId,
      scope: a.scope ?? "root",
      title: titleOf(byId.get(a.rootId)),
    })),
    held: held.map((t) => ({ id: t.id, title: titleOf(t), reasons: holdReasons(t.hold!) })),
    heldReasons: {
      threads: held.length,
      liveProcess: held.filter((t) => t.hold!.processes).length,
      unsentCommits: held.filter((t) => t.hold!.commits).length,
      uncommittedChanges: held.filter((t) => t.hold!.uncommitted).length,
      notChecked: held.filter((t) => t.hold!.unchecked !== undefined).length,
    },
  };
  if (dryRun || (!plan.actions.length && !plan.detachIds.length)) return report;
  // Public APIs offer no atomic conditional archive. Re-read before changing
  // anything, and again after detaching, to narrow the unavoidable race.
  const current = await collect(bb, config, now, options.signal, undefined, absences, undefined, holds);
  if (
    JSON.stringify(affectedSnapshots(current, plan)) !==
    JSON.stringify(affectedSnapshots(snapshots, plan))
  )
    throw new Error("Thread/workspace inventory changed; retry preview");
  for (const id of plan.detachIds) {
    options.signal?.throwIfAborted();
    await bb.sdk.threads.update({ threadId: id, parentThreadId: null });
    report.detached++;
  }
  const doomed = new Set(plan.actions.flatMap((a) => a.archiveIds));
  for (const action of plan.actions) {
    options.signal?.throwIfAborted();
    // Compare to a fresh plan before each action. Any pin, activity, dirty
    // checkout, started process, new commit or newly attached descendant aborts
    // the remaining operation.
    const revalidate = async () => {
      const latest: Places = new Map();
      const rows = await collect(
        bb, config, now, options.signal, action.scope === "child" ? action.rootId : undefined, absences, latest, holds,
      );
      const { result } = await planChecked(bb, rows, latest, () => {
        const result = planRoot(rows, config, now, action.rootId, options.targetId, plan.pruneAncestorIds, action.scope);
        return { result, actions: typeof result === "string" ? [] : [result] };
      }, options.signal, doomed);
      // Work of any other thread was known to the plan and does not concern this action.
      const found = describeHolds(rows, action.archiveIds);
      if (found.length) throw new Error(`Archive plan changed (${found.join("; ")}); retry preview`);
      return result;
    };
    const valid = await revalidate();
    if (
      typeof valid === "string" ||
      JSON.stringify(valid) !== JSON.stringify(action)
    )
      throw new Error("Archive plan changed; retry preview");
    for (const id of action.detachIds) {
      options.signal?.throwIfAborted();
      await bb.sdk.threads.update({ threadId: id, parentThreadId: null });
      report.detached++;
    }
    if (action.detachIds.length) {
      const safe = await revalidate();
      if (
        typeof safe === "string" ||
        safe.detachIds.length ||
        JSON.stringify(safe.archiveIds) !== JSON.stringify(action.archiveIds)
      ) {
        throw new Error("Tree changed after detach; nothing further archived");
      }
    }
    options.signal?.throwIfAborted();
    const announced = options.announce?.({
      pass: options.targetId ? "prune" : action.scope ?? "root",
      thresholds: new Map(action.archiveIds.map((id) => [
        id, quietWindowMs(byId.get(id)!, config, action.scope && childInactivityHours) / HOUR,
      ])),
    });
    try {
      await bb.sdk.threads.archive({ threadId: action.rootId });
    } finally {
      announced?.();
    }
    if (action.scope === "child") report.archivedChildren++;
    else report.archivedRoots++;
  }
  return report;
}
export function parseDays(raw: string, fieldName = "inactivityDays"): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1 || value > 36500)
    throw new Error(`${fieldName} must be between 1 and 36500`);
  return value;
}
export function parseHours(
  raw: string,
  fieldName = "childInactivityHours",
): number {
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (!trimmed || !Number.isFinite(value) || value < 1 || value > MAX_RETENTION_HOURS)
    throw new Error(`${fieldName} must be between 1 and ${MAX_RETENTION_HOURS}`);
  return value;
}
/**
 * Priority for child branch inactivity:
 * 1. Explicit non-empty `childInactivityHours` wins.
 * 2. Otherwise explicit non-empty legacy `childInactivityDays` (days * 24).
 * 3. Otherwise default 6 hours.
 * Any non-empty setting is validated fail-closed even if overridden.
 */
export function resolveChildThreshold(
  rawHours: string | undefined,
  rawDays: string | undefined,
): { childInactivityHours: number; childInactivityDays?: number } {
  const hoursTrimmed = (rawHours ?? "").trim();
  const daysTrimmed = (rawDays ?? "").trim();
  const parsedHours = hoursTrimmed
    ? parseHours(hoursTrimmed, "childInactivityHours")
    : undefined;
  const parsedDays = daysTrimmed
    ? parseDays(daysTrimmed, "childInactivityDays")
    : undefined;
  if (parsedHours !== undefined) {
    return {
      childInactivityHours: parsedHours,
      ...(parsedDays !== undefined ? { childInactivityDays: parsedDays } : {}),
    };
  }
  if (parsedDays !== undefined) {
    return {
      childInactivityHours: parsedDays * 24,
      childInactivityDays: parsedDays,
    };
  }
  return { childInactivityHours: DEFAULT_CHILD_INACTIVITY_HOURS };
}
export function parseChildMinDepth(raw: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 2)
    throw new Error("childMinDepth must be an integer of at least 2");
  return value;
}
export function parseMultiplier(raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1 || value > 10)
    throw new Error("unarchiveGraceMultiplier must be between 1 and 10");
  return value;
}
export function parseMaxPerRun(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 500)
    throw new Error("retentionMaxPerRun must be an integer between 1 and 500");
  return value;
}
export function parseGraceMinutes(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 1440)
    throw new Error(
      "activeStorageGraceMinutes must be an integer between 1 and 1440",
    );
  return value;
}
export function parseOriginPluginIds(raw: string): string[] {
  if (raw.length > 65536)
    throw new Error("automatedOriginPluginIds exceeds 64 KiB");
  const value: unknown = JSON.parse(raw);
  if (
    !Array.isArray(value) ||
    value.length > 200 ||
    !value.every(
      (id) =>
        typeof id === "string" &&
        id.length >= 1 &&
        id.length <= 128 &&
        /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id),
    )
  ) {
    throw new Error(
      "automatedOriginPluginIds must be a JSON array of plugin IDs",
    );
  }
  return [...new Set(value)];
}
export function parseKeep(raw: string): string[] {
  if (raw.length > 262144) throw new Error("keepThreadIds exceeds 256 KiB");
  const value: unknown = JSON.parse(raw);
  if (
    !Array.isArray(value) ||
    value.length > 10000 ||
    !value.every(
      (id) =>
        typeof id === "string" &&
        id.length <= 128 &&
        /^thr_[a-zA-Z0-9_-]+$/.test(id),
    )
  ) {
    throw new Error("keepThreadIds must be a JSON array of thread IDs");
  }
  return [...new Set(value)];
}

/** Bound CLI and persisted diagnostics independently of inventory size. */
export function summarize(report: Report) {
  const limit = 100;
  const { pruneAncestorIds: _executionContext, ...publicReport } = report;
  const child = report.actions.filter(a => a.scope === "child").length;
  return {
    ...publicReport,
    plannedBranches: { root: report.actions.length - child, child },
    candidateCount: report.actions.length,
    blockedCount: report.blocked.length,
    detachCount:
      report.detachIds.length +
      report.actions.reduce((n, a) => n + a.detachIds.length, 0),
    affectedThreadCount: new Set(report.actions.flatMap((a) => a.archiveIds))
      .size,
    truncated:
      report.actions.length > limit ||
      report.blocked.length > limit ||
      report.detachIds.length > limit ||
      report.held.length > limit ||
      report.actions.some(
        (a) => a.archiveIds.length > limit || a.detachIds.length > limit,
      ),
    actions: report.actions.slice(0, limit).map((a) => ({
      ...a,
      archiveIds: a.archiveIds.slice(0, limit),
      detachIds: a.detachIds.slice(0, limit),
    })),
    detachIds: report.detachIds.slice(0, limit),
    blocked: report.blocked.slice(0, limit),
    candidates: report.candidates
      .slice(0, limit)
      .map((t) => ({ ...t, title: t.title.slice(0, 200) })),
    held: report.held.slice(0, limit).map((t) => ({ ...t, title: t.title.slice(0, 200) })),
  };
}

/** Read-only live counts need only list fields, no workspace/event probes. */
export async function liveThreadProtection(
  bb: BbPluginApi,
  signal?: AbortSignal,
) {
  const { rows } = await readInventory(bb, { archived: false }, signal);
  for (const t of rows.values())
    if (t.archivedAt !== null || t.deletedAt !== null) rows.delete(t.id);
  const permanent = await permanentIds(bb, [...rows.keys()], signal);
  return { rows, permanent };
}

export async function exclusionStatus(
  bb: BbPluginApi,
  config: Pick<Config, "keepThreadIds">,
  signal?: AbortSignal,
) {
  const [{ rows, permanent }, automations] = await Promise.all([
    liveThreadProtection(bb, signal),
    readAutomationTargets(bb, signal),
  ]);
  return {
    ...(automations.unavailable !== undefined ? { automationsUnavailable: automations.unavailable } : {}),
    scanned: rows.size,
    reasons: countThreadExclusions([...rows.values()].map(t => ({
      ...t, permanent: permanent.has(t.id), ...automationState(t.id, automations),
    })), config),
    overlapping: true,
  };
}
