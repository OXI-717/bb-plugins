import { atom, createStore, type Atom, type PrimitiveAtom } from "jotai";
import {
  parseRolesRecord,
  type AssignedThreadRole,
  type ThreadRole,
  type ThreadRoleMap,
} from "../../shared/thread-roles.js";

/**
 * Thread roles for the whole app window. The sidebar and every thread header
 * share this one store: the list loads with a single listRoles call and each
 * realtime signal replaces it, so rows never fetch per thread.
 */
export const rolesStore = createStore();

export interface RolesRpc {
  call(method: "listRoles", input: null): Promise<unknown>;
  call(
    method: "setRole",
    input: { threadId: string; role: ThreadRole; origin: string },
  ): Promise<unknown>;
}

const EMPTY: ThreadRoleMap = new Map();
const rolesAtom: PrimitiveAtom<ThreadRoleMap> = atom(EMPTY);
const readyAtom = atom(false);
const perThread = new Map<string, Atom<ThreadRole>>();
const EMPTY_SET: ReadonlySet<string> = new Set();
/** Threads with a role write still waiting on the server. */
const savingAtom: PrimitiveAtom<ReadonlySet<string>> = atom(EMPTY_SET);
const savingPerThread = new Map<string, Atom<boolean>>();
const savingCounts = new Map<string, number>();

function trackSaving(threadId: string, delta: 1 | -1): void {
  const count = (savingCounts.get(threadId) ?? 0) + delta;
  if (count > 0) savingCounts.set(threadId, count);
  else savingCounts.delete(threadId);
  rolesStore.set(savingAtom, new Set(savingCounts.keys()));
}

/** True while any role write for the thread is unconfirmed; the shown role is optimistic. */
export function isRoleSavePending(threadId: string): boolean {
  return savingCounts.has(threadId);
}

export function roleSavePendingAtom(threadId: string): Atom<boolean> {
  let existing = savingPerThread.get(threadId);
  if (existing === undefined) {
    existing = atom((get) => get(savingAtom).has(threadId));
    savingPerThread.set(threadId, existing);
  }
  return existing;
}

interface SyncState {
  /** Server truth from the latest list, response or signal. */
  confirmed: ThreadRoleMap;
  /** Optimistic roles for changes still waiting on the server. */
  pending: Map<string, ThreadRole>;
  /** Bumped by every newer source of truth so a slow list cannot win. */
  version: number;
  loading: Promise<void> | null;
  origin: string;
  /** Writes awaiting a response, by request origin; true once its signal arrived. */
  inFlight: Map<string, boolean>;
  requestSeq: number;
}

function createOrigin(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

const state: SyncState = {
  confirmed: EMPTY,
  pending: new Map(),
  version: 0,
  loading: null,
  origin: createOrigin(),
  inFlight: new Map(),
  requestSeq: 0,
};

export function threadRoleAtom(threadId: string): Atom<ThreadRole> {
  let existing = perThread.get(threadId);
  if (existing === undefined) {
    existing = atom((get) => get(rolesAtom).get(threadId) ?? "none");
    perThread.set(threadId, existing);
  }
  return existing;
}

export function rolesReadyAtom(): Atom<boolean> {
  return readyAtom;
}

function withRole(
  roles: ThreadRoleMap,
  threadId: string,
  role: ThreadRole,
): Map<string, AssignedThreadRole> {
  const next = new Map(roles);
  if (role === "none") next.delete(threadId);
  else next.set(threadId, role);
  return next;
}

function sameRoles(left: ThreadRoleMap, right: ThreadRoleMap): boolean {
  if (left.size !== right.size) return false;
  for (const [threadId, role] of left) {
    if (right.get(threadId) !== role) return false;
  }
  return true;
}

function publish(): void {
  let next: ThreadRoleMap = state.confirmed;
  for (const [threadId, role] of state.pending) {
    next = withRole(next, threadId, role);
  }
  if (sameRoles(rolesStore.get(rolesAtom), next)) return;
  rolesStore.set(rolesAtom, next);
}

function confirm(roles: ThreadRoleMap): void {
  state.version += 1;
  state.confirmed = roles;
  publish();
  rolesStore.set(readyAtom, true);
}

function readRoles(response: unknown): ThreadRoleMap | null {
  if (typeof response !== "object" || response === null) return null;
  return parseRolesRecord((response as { roles?: unknown }).roles);
}

/** Load once per window; later callers share the request. A failure can retry. */
export function hydrateRoles(rpc: RolesRpc): Promise<void> {
  if (rolesStore.get(readyAtom)) return Promise.resolve();
  if (state.loading !== null) return state.loading;
  const version = state.version;
  const loading = rpc
    .call("listRoles", null)
    .then((response) => {
      const roles = readRoles(response);
      if (roles === null) throw new Error("unexpected listRoles response");
      if (version === state.version) confirm(roles);
    })
    .finally(() => {
      if (state.loading === loading) state.loading = null;
    });
  state.loading = loading;
  return loading;
}

export function applyRolesSignal(payload: unknown): void {
  if (typeof payload !== "object" || payload === null) return;
  const { roles: rawRoles, origin } = payload as { roles?: unknown; origin?: unknown };
  if (origin !== null && typeof origin !== "string") return;
  const roles = parseRolesRecord(rawRoles);
  if (roles === null) return;
  if (origin !== null && state.inFlight.has(origin)) state.inFlight.set(origin, true);
  confirm(roles);
}

/**
 * Show the new role at once and send it. On failure the mark returns to the
 * last confirmed value and the error propagates to the caller.
 *
 * The server publishes every write, in order, tagged with the request's own
 * origin. Signals are therefore the source of truth: once this write's signal
 * has arrived, later signals are newer and the response is not replayed. A
 * signal seen before it can only be older, so the write is applied on top.
 */
export async function setThreadRole(
  rpc: RolesRpc,
  threadId: string,
  role: ThreadRole,
): Promise<void> {
  const origin = `${state.origin}.${++state.requestSeq}`;
  state.inFlight.set(origin, false);
  state.pending.set(threadId, role);
  trackSaving(threadId, 1);
  publish();
  const version = state.version;
  try {
    const response = await rpc.call("setRole", { threadId, role, origin });
    const roles = readRoles(response);
    const ownSignalSeen = state.inFlight.get(origin) === true;
    if (state.pending.get(threadId) === role) state.pending.delete(threadId);
    if (roles === null) throw new Error("unexpected setRole response");
    if (ownSignalSeen) {
      publish();
    } else if (version === state.version) {
      confirm(roles);
    } else {
      // Only older signals arrived meanwhile; apply this write on top of them.
      confirm(withRole(state.confirmed, threadId, role));
    }
  } catch (error) {
    if (state.pending.get(threadId) === role) state.pending.delete(threadId);
    publish();
    throw error;
  } finally {
    state.inFlight.delete(origin);
    trackSaving(threadId, -1);
  }
}

/** Test hook: set the confirmed roles directly. */
export function setRolesForTest(
  roles: Readonly<Record<string, AssignedThreadRole>>,
): void {
  confirm(new Map(Object.entries(roles)));
}

export function resetRolesSyncForTest(): void {
  state.confirmed = EMPTY;
  state.pending.clear();
  state.version += 1;
  state.loading = null;
  state.inFlight.clear();
  savingCounts.clear();
  rolesStore.set(savingAtom, EMPTY_SET);
  rolesStore.set(rolesAtom, EMPTY);
  rolesStore.set(readyAtom, false);
}
