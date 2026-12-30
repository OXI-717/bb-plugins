// Tree-aware selection for the MIT Auto Archive fork (upstream: Shane Logsdon).
import { holdReasons, type Hold } from "./live-work.js";
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const MAX_UNARCHIVE_EXTENSIONS = 5;
export const MAX_RETENTION_DAYS = 36_500;
export const MAX_RETENTION_HOURS = MAX_RETENTION_DAYS * 24;
export const DEFAULT_CHILD_INACTIVITY_HOURS = 6;

export function effectiveRetentionDays(
  baseDays: number,
  unarchiveCount = 0,
  multiplier = 1,
): number {
  const safeBase = Number.isFinite(baseDays) && baseDays > 0 ? baseDays : 1;
  const safeCount =
    Number.isFinite(unarchiveCount) && unarchiveCount > 0
      ? Math.min(Math.floor(unarchiveCount), MAX_UNARCHIVE_EXTENSIONS)
      : 0;
  const safeMult =
    Number.isFinite(multiplier) && multiplier > 1 ? multiplier : 1;
  return Math.min(
    MAX_RETENTION_DAYS,
    safeBase * Math.pow(safeMult, safeCount),
  );
}

export function effectiveRetentionMs(
  baseMs: number,
  unarchiveCount = 0,
  multiplier = 1,
): number {
  const safeBase = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : DAY;
  const safeCount =
    Number.isFinite(unarchiveCount) && unarchiveCount > 0
      ? Math.min(Math.floor(unarchiveCount), MAX_UNARCHIVE_EXTENSIONS)
      : 0;
  const safeMult =
    Number.isFinite(multiplier) && multiplier > 1 ? multiplier : 1;
  return Math.min(
    MAX_RETENTION_DAYS * DAY,
    safeBase * Math.pow(safeMult, safeCount),
  );
}

export interface Snapshot {
  id: string;
  title: string | null;
  titleFallback?: string | null;
  parentThreadId: string | null;
  lifecycleOwnerThreadId: string | null;
  sourceThreadId: string | null;
  visibility: "visible" | "hidden";
  latestAttentionAt: number;
  status: string;
  pinnedAt: number | null;
  workspace: "clean" | "dirty" | "missing" | "unknown";
  permanent?: boolean;
  /** An enabled automation sends its prompt to this thread. */
  automation?: boolean;
  /** Why BB's automation list could not be used; any thread may then be a target. */
  automationsUnavailable?: string;
  /** Live or unsent work found on its machine. Only candidates are checked. */
  hold?: Hold;
  busy?: boolean;
  archived?: boolean;
  unarchiveCount?: number;
  lastUnarchivedAt?: number | null;
}
export interface Config {
  inactivityDays: number;
  childInactivityHours?: number;
  childInactivityDays?: number;
  /** Replaces `inactivityDays` as the longer wait of a failed thread in the child pass. */
  errorInactivityHours?: number;
  childMinDepth?: number;
  sinceInstallAt: number;
  keepThreadIds: string[];
  detachActiveDescendants: boolean;
  unarchiveGraceMultiplier?: number;
}

const validHours = (hours: number) =>
  Number.isFinite(hours) && hours >= 1 && hours <= MAX_RETENTION_HOURS;
/**
 * Effective child branch threshold in hours. Explicit `childInactivityHours`
 * takes precedence over legacy `childInactivityDays` (days * 24); if neither
 * is provided, the default is 6 hours. Invalid explicit values fail closed.
 */
export function resolveChildInactivityHours(
  config: Pick<Config, "childInactivityHours" | "childInactivityDays">,
): number | null {
  if (config.childInactivityHours !== undefined) {
    return validHours(config.childInactivityHours) ? config.childInactivityHours : null;
  }
  if (config.childInactivityDays !== undefined) {
    return Number.isFinite(config.childInactivityDays) &&
      config.childInactivityDays >= 1 &&
      config.childInactivityDays <= MAX_RETENTION_DAYS
      ? config.childInactivityDays * 24
      : null;
  }
  return DEFAULT_CHILD_INACTIVITY_HOURS;
}
export interface Action {
  scope?: "child";
  rootId: string;
  detachIds: string[];
  archiveIds: string[];
}
export interface Plan {
  actions: Action[];
  detachIds: string[];
  blocked: string[];
  backlogRoots: number;
  /** Original target ancestors: manual prune may clean their quiet side branches. */
  pruneAncestorIds?: string[];
}
const empty = (): Plan => ({
  actions: [],
  detachIds: [],
  blocked: [],
  backlogRoots: 0,
});

// Hidden source forks also follow source archive in BB; the source relation is
// immutable too. Ordinary visible source references do not imply ownership.
export function owners(t: Snapshot, cuts = new Set<string>()): string[] {
  return [
    ...new Set(
      [
        cuts.has(t.id) ? null : t.parentThreadId,
        t.lifecycleOwnerThreadId,
        t.visibility === "hidden" ? t.sourceThreadId : null,
      ].filter((id): id is string => id !== null),
    ),
  ];
}
/**
 * Positions in `threads` by thread ID and by owner ID. Planning runs inside the
 * BB server process, so following a cascade must cost its own size and never a
 * scan of the whole archived history.
 */
interface Graph {
  threads: readonly Snapshot[];
  entries: Map<string, number[]>;
  dependents: Map<string, number[]>;
}
function graphOf(threads: readonly Snapshot[]): Graph {
  const entries = new Map<string, number[]>();
  const dependents = new Map<string, number[]>();
  const add = (index: Map<string, number[]>, id: string, position: number) => {
    const positions = index.get(id);
    if (positions) positions.push(position);
    else index.set(id, [position]);
  };
  threads.forEach((t, position) => {
    add(entries, t.id, position);
    for (const id of owners(t)) add(dependents, id, position);
  });
  return { threads, entries, dependents };
}
/** The given threads and everything they own, in inventory order. */
function closure(
  roots: Iterable<string>,
  { threads, entries, dependents }: Graph,
  cuts = new Set<string>(),
): Snapshot[] {
  const selected = new Set(roots);
  const positions: number[] = [];
  // Iterating a Set also visits the IDs added along the way.
  for (const id of selected) {
    for (const position of entries.get(id) ?? []) positions.push(position);
    for (const position of dependents.get(id) ?? []) {
      const t = threads[position];
      if (!cuts.has(t.id) || owners(t, cuts).includes(id)) selected.add(t.id);
    }
  }
  return positions.sort((a, b) => a - b).map((position) => threads[position]);
}
/** Ignore non-letter characters; only Latin/Cyrillic letters define this convention. */
export function isUppercaseTitle(title: string | null): boolean {
  const letters =
    title
      ?.match(/[\p{Script=Latin}\p{Script=Cyrillic}]/gu)
      ?.filter((ch) => /\p{Letter}/u.test(ch)) ?? [];
  return (
    letters.length >= 2 &&
    letters.every((ch) => /\p{Uppercase_Letter}/u.test(ch))
  );
}
export function threadExclusions(
  t: Pick<
    Snapshot,
    "id" | "title" | "titleFallback" | "pinnedAt" | "permanent" | "automation" | "automationsUnavailable"
  >,
  c: Pick<Config, "keepThreadIds">,
) {
  return {
    pinned: t.pinnedAt !== null,
    pinPrefix: (t.title ?? t.titleFallback)?.startsWith("📌") === true,
    permanent: t.permanent === true,
    keepThreadIds: c.keepThreadIds.includes(t.id),
    automation: t.automation === true,
    automationsUnavailable: t.automationsUnavailable !== undefined,
  };
}
/** Independent reasons can overlap; counts cover live threads, not archive cascades. */
export function countThreadExclusions(
  threads: readonly Pick<
    Snapshot,
    | "id" | "title" | "titleFallback" | "pinnedAt" | "archived" | "permanent"
    | "automation" | "automationsUnavailable"
  >[],
  c: Pick<Config, "keepThreadIds">,
) {
  const counts = {
    pinned: 0, pinPrefix: 0, permanent: 0, keepThreadIds: 0, automation: 0, automationsUnavailable: 0,
  };
  for (const t of threads)
    if (!t.archived) {
      const reasons = threadExclusions(t, c);
      for (const key of Object.keys(counts) as (keyof typeof counts)[])
        if (reasons[key]) counts[key]++;
    }
  return counts;
}
/**
 * `asAncestor`: only a quiet child of this thread is to be archived. That
 * leaves a permanent thread, the target of an automation and held work untouched.
 */
function protectedThread(t: Snapshot, c: Config, asAncestor = false) {
  const { permanent, automation, ...other } = threadExclusions(t, c);
  return (
    ((permanent || automation || t.hold !== undefined) && !asAncestor) ||
    Object.values(other).some(Boolean) ||
    t.visibility === "hidden" ||
    (t.workspace !== "clean" && t.workspace !== "missing")
  );
}
const protectionReason = (t: Snapshot) =>
  t.automationsUnavailable !== undefined
    ? `automation list unavailable: ${t.automationsUnavailable}`
    : t.automation
      ? "target of an enabled automation"
      : t.hold
        ? holdReasons(t.hold).join(", ")
        : "pin, keep, hidden or workspace";
const effectiveActivityAt = (t: Snapshot) => {
  if (!Number.isFinite(t.latestAttentionAt)) return t.latestAttentionAt;
  if (
    typeof t.lastUnarchivedAt === "number" &&
    Number.isFinite(t.lastUnarchivedAt) &&
    t.lastUnarchivedAt > 0
  ) {
    return Math.max(t.latestAttentionAt, t.lastUnarchivedAt);
  }
  return t.latestAttentionAt;
};
const activeWithWindowMs = (t: Snapshot, now: number, windowMs: number) => {
  const cutoff = now - windowMs;
  const at = effectiveActivityAt(t);
  return (
    !Number.isFinite(at) ||
    at > cutoff ||
    !["idle", "error"].includes(t.status) ||
    t.busy === true
  );
};
const rootWindowMs = (t: Snapshot, c: Config) =>
  effectiveRetentionDays(
    c.inactivityDays,
    t.unarchiveCount ?? 0,
    c.unarchiveGraceMultiplier ?? 1,
  ) * DAY;
const active = (t: Snapshot, now: number, c: Config) =>
  activeWithWindowMs(t, now, rootWindowMs(t, c));
/** How long a thread has to be quiet for a pass; a failed one waits longer in the child pass. */
export function quietWindowMs(t: Snapshot, c: Config, childHours?: number): number {
  if (childHours === undefined) return rootWindowMs(t, c);
  const hoursMs = (hours: number) => effectiveRetentionMs(
    hours * HOUR,
    t.unarchiveCount ?? 0,
    c.unarchiveGraceMultiplier ?? 1,
  );
  const childMs = hoursMs(childHours);
  if (t.status !== "error") return childMs;
  return Math.max(
    childMs,
    c.errorInactivityHours === undefined ? rootWindowMs(t, c) : hoursMs(c.errorInactivityHours),
  );
}
const activeChild = (t: Snapshot, now: number, childHours: number, c: Config) =>
  activeWithWindowMs(t, now, quietWindowMs(t, c, childHours));

// Retention is global: a quiet leaf may be reached from an active branch in
// one root and an archive cascade in another. Every planner/revalidator must
// preserve the same subtree even when that active branch is outside its root.
function retainedAcrossGraph(
  graph: Graph,
  c: Config,
  now: number,
  exemptActiveAncestors = new Set<string>(),
  preserve = new Set<string>(),
): Set<string> {
  const sources = graph.threads.filter(
    (t) =>
      !t.archived &&
      (protectedThread(t, c) ||
        (!exemptActiveAncestors.has(t.id) && active(t, now, c))),
  );
  const retained = new Set(preserve);
  for (const t of closure(sources.map((t) => t.id), graph)) retained.add(t.id);
  return retained;
}

function actionFor(
  root: Snapshot,
  graph: Graph,
  c: Config,
  now: number,
  initialCuts = new Set<string>(),
  preserve = new Set<string>(),
): Action | string {
  const cuts = new Set(initialCuts);
  const tree = closure([root.id], graph, cuts);
  const exception = tree.find((t) => !t.archived && protectedThread(t, c));
  if (exception)
    return `${root.id}: protected ${exception.id} (${protectionReason(exception)})`;
  if (active(root, now, c)) return `${root.id}: root is active`;
  const retained = preserve;
  const needsCut = tree.filter((t) => retained.has(t.id));
  if (needsCut.length && !c.detachActiveDescendants)
    return `${root.id}: active descendant`;
  for (const t of needsCut) if (t.parentThreadId) cuts.add(t.id);
  const remaining = closure([root.id], graph, cuts);
  const immutable = remaining.find((t) => retained.has(t.id));
  if (immutable)
    return `${root.id}: cannot detach lifecycle owner or hidden source for ${immutable.id}`;
  const live = remaining.filter((t) => !t.archived);
  if (Math.max(...live.map((t) => effectiveActivityAt(t))) < c.sinceInstallAt)
    return `${root.id}: pre-install backlog`;
  return {
    rootId: root.id,
    detachIds: needsCut
      .filter(
        (t) =>
          t.parentThreadId &&
          !initialCuts.has(t.id) &&
          remaining.some((parent) => parent.id === t.parentThreadId),
      )
      .map((t) => t.id),
    archiveIds: live.map((t) => t.id),
  };
}

// A child cascade may cross an active or permanent ancestor, but it must have
// a unique ownership path to a root. Keep all cascade edges (even archived or
// ambiguous ones) so that an unsafe descendant also disqualifies its parent.
function childActions(
  threads: readonly Snapshot[],
  config: Config,
  now: number,
  excludedRoots: ReadonlySet<string>,
): Action[] {
  const minDepth = config.childMinDepth ?? 3;
  const hours = resolveChildInactivityHours(config);
  if (!Number.isSafeInteger(minDepth) || minDepth < 2 || hours === null) return [];
  if (config.errorInactivityHours !== undefined && !validHours(config.errorInactivityHours)) return [];
  const counts = new Map<string, number>();
  const children = new Map<string, Snapshot[]>();
  const queue: { thread: Snapshot; depth: number }[] = [];
  for (const t of threads) {
    counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
    const parents = owners(t);
    if (!parents.length) queue.push({ thread: t, depth: 1 });
    for (const id of parents) {
      const siblings = children.get(id);
      if (siblings) siblings.push(t);
      else children.set(id, [t]);
    }
  }

  // Traverse only unambiguous edges. Cycles and dangling chains cannot be
  // reached from a root without encountering a node with multiple owners.
  const order: { thread: Snapshot; depth: number }[] = [];
  for (let i = 0; i < queue.length; i++) {
    const { thread, depth } = queue[i];
    if (counts.get(thread.id) !== 1 || excludedRoots.has(thread.id)) continue;
    order.push(queue[i]);
    if (
      !thread.archived &&
      (protectedThread(thread, config, true) ||
        !Number.isFinite(effectiveActivityAt(thread)))
    ) continue;
    for (const child of children.get(thread.id) ?? []) {
      if (owners(child).length === 1) queue.push({ thread: child, depth: depth + 1 });
    }
  }

  // Validate whole cascades bottom-up so a protected descendant blocks every
  // candidate that would archive it, including through archived intermediaries.
  const safe = new Set<string>();
  for (let i = order.length - 1; i >= 0; i--) {
    const { thread } = order[i];
    if (
      !thread.archived &&
      (protectedThread(thread, config) ||
        activeChild(thread, now, hours, config) ||
        effectiveActivityAt(thread) < config.sinceInstallAt)
    ) continue;
    if ((children.get(thread.id) ?? []).every((child) => safe.has(child.id))) {
      safe.add(thread.id);
    }
  }

  const actions: Action[] = [];
  const cascades = new Map<string, Action>();
  for (const { thread, depth } of order) {
    const [parent] = owners(thread);
    let action = cascades.get(parent);
    if (
      !action && !thread.archived && depth >= minDepth && safe.has(thread.id)
    ) {
      action = { scope: "child", rootId: thread.id, detachIds: [], archiveIds: [] };
      actions.push(action);
    }
    if (action) {
      cascades.set(thread.id, action);
      if (!thread.archived) action.archiveIds.push(thread.id);
    }
  }
  return actions;
}

export function planSweep(
  threads: readonly Snapshot[],
  config: Config,
  now: number,
  includeChildren = true,
): Plan {
  const p = empty();
  const graph = graphOf(threads);
  const retained = retainedAcrossGraph(graph, config, now);
  for (const root of threads.filter(
    (t) => !t.archived && owners(t).length === 0,
  )) {
    const tree = closure([root.id], graph).filter((t) => !t.archived);
    const latest = Math.max(...tree.map((t) => effectiveActivityAt(t)));
    if (
      latest < config.sinceInstallAt &&
      tree.every((t) => !active(t, now, config))
    )
      p.backlogRoots++;
    const action = actionFor(root, graph, config, now, new Set(), retained);
    if (typeof action === "string") p.blocked.push(action);
    else p.actions.push(action);
  }
  if (includeChildren) {
    const excludedRoots = new Set(p.actions.map((a) => a.rootId));
    p.actions = p.actions.concat(childActions(threads, config, now, excludedRoots));
  }
  return p;
}

export function planPrune(
  threads: readonly Snapshot[],
  config: Config,
  now: number,
  targetId: string,
): Plan {
  const p = empty();
  const target = threads.find((t) => t.id === targetId && !t.archived);
  if (!target) {
    p.blocked.push("target must be a live thread");
    return p;
  }
  if (
    target.lifecycleOwnerThreadId ||
    (target.visibility === "hidden" && target.sourceThreadId)
  ) {
    p.blocked.push(
      `${targetId}: lifecycle owner / hidden source is immutable; cannot fully detach`,
    );
    return p;
  }
  // Explicit target is allowed to stay active; exceptions still prohibit edits.
  if (protectedThread(target, config)) {
    p.blocked.push(`${targetId}: protected target (${protectionReason(target)})`);
    return p;
  }
  const byId = new Map(threads.map((t) => [t.id, t]));
  const ancestors = new Set<string>();
  const pending = owners(target);
  while (pending.length) {
    const id = pending.pop()!;
    if (id === targetId) {
      p.blocked.push("cycle in ancestry");
      return p;
    }
    if (ancestors.has(id)) continue;
    ancestors.add(id);
    const t = byId.get(id);
    if (!t) {
      p.blocked.push(`missing ancestor ${id}`);
      return p;
    }
    pending.push(...owners(t));
  }
  if (target.parentThreadId) p.detachIds.push(targetId);
  const graph = graphOf(threads);
  const cuts = new Set(p.detachIds);
  const preserve = new Set(closure([targetId], graph).map((t) => t.id));
  p.pruneAncestorIds = [...ancestors];
  const retained = retainedAcrossGraph(
    graph,
    config,
    now,
    ancestors,
    preserve,
  );
  const scope = new Set(ancestors);
  for (const t of closure(ancestors, graph, cuts)) scope.add(t.id);
  // Quiet side branches may be cleaned even when a shared ancestor stays
  // active. Active branches outside the target's ancestry remain whole.
  const handled = new Set<string>();
  const sizes = new Map(
    threads
      .filter((t) => scope.has(t.id))
      .map((t) => [t.id, closure([t.id], graph, cuts).length]),
  );
  const sorted = threads
    .filter((t) => scope.has(t.id) && !preserve.has(t.id) && !t.archived)
    .sort((a, b) => sizes.get(b.id)! - sizes.get(a.id)!);
  for (const root of sorted) {
    if (handled.has(root.id)) continue;
    const action = actionFor(
      root,
      graph,
      { ...config, sinceInstallAt: 0, detachActiveDescendants: true },
      now,
      cuts,
      retained,
    );
    if (typeof action === "string") p.blocked.push(action);
    else {
      p.actions.push(action);
      action.archiveIds.forEach((id) => handled.add(id));
    }
  }
  return p;
}

export function planRoot(
  threads: readonly Snapshot[],
  config: Config,
  now: number,
  rootId: string,
  targetId?: string,
  pruneAncestorIds: string[] = [],
  scope?: Action["scope"],
): Action | string {
  if (scope === "child") {
    return planSweep(threads, config, now).actions.find(
      action => action.scope === "child" && action.rootId === rootId,
    ) ??
      `${rootId}: child cascade is no longer eligible`;
  }
  const root = threads.find((t) => t.id === rootId && !t.archived);
  if (!root) return "root is no longer live";
  if (!targetId && owners(root).length > 0) return "thread is no longer a sweep root";
  const graph = graphOf(threads);
  return actionFor(
    root,
    graph,
    targetId
      ? { ...config, sinceInstallAt: 0, detachActiveDescendants: true }
      : config,
    now,
    new Set(),
    retainedAcrossGraph(
      graph,
      config,
      now,
      new Set(pruneAncestorIds),
      targetId
        ? new Set(closure([targetId], graph).map((t) => t.id))
        : new Set(),
    ),
  );
}

/** Include new descendants during revalidation, but ignore unrelated trees. */
export function affectedSnapshots(
  threads: readonly Snapshot[],
  plan: Plan,
): Snapshot[] {
  return closure(
    [...plan.actions.map((a) => a.rootId), ...plan.detachIds],
    graphOf(threads),
  );
}
