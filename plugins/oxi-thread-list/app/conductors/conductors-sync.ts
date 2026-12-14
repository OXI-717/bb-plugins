import { atom, createStore, type Atom, type PrimitiveAtom } from "jotai";
import {
  conductorsChangedSignalSchema,
  isValidThreadId,
  normalizeConductorIds,
} from "../../shared/conductors.js";

/**
 * Conductor marks for the whole app window. The sidebar and every thread
 * header share this one store: the list loads with a single listConductors
 * call and each realtime signal replaces it, so rows never fetch per thread.
 */
export const conductorsStore = createStore();

export interface ConductorsRpc {
  call(method: "listConductors", input: null): Promise<unknown>;
  call(
    method: "setConductor",
    input: { threadId: string; conductor: boolean; origin: string },
  ): Promise<unknown>;
}

const EMPTY: ReadonlySet<string> = new Set();
const conductorIdsAtom: PrimitiveAtom<ReadonlySet<string>> = atom(EMPTY);
const readyAtom = atom(false);
const perThread = new Map<string, Atom<boolean>>();

interface SyncState {
  /** Server truth from the latest list, response or signal. */
  confirmed: ReadonlySet<string>;
  /** Optimistic values for toggles still waiting on the server. */
  pending: Map<string, boolean>;
  /** Bumped by every newer source of truth so a slow list cannot win. */
  version: number;
  loading: Promise<void> | null;
  origin: string;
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
};

export function isConductorAtom(threadId: string): Atom<boolean> {
  let existing = perThread.get(threadId);
  if (existing === undefined) {
    existing = atom((get) => get(conductorIdsAtom).has(threadId));
    perThread.set(threadId, existing);
  }
  return existing;
}

export function conductorsReadyAtom(): Atom<boolean> {
  return readyAtom;
}

function publish(): void {
  const next = new Set(state.confirmed);
  for (const [threadId, conductor] of state.pending) {
    if (conductor) next.add(threadId);
    else next.delete(threadId);
  }
  const current = conductorsStore.get(conductorIdsAtom);
  if (
    current.size === next.size &&
    [...next].every((threadId) => current.has(threadId))
  ) {
    return;
  }
  conductorsStore.set(conductorIdsAtom, next);
}

function confirm(threadIds: readonly unknown[]): void {
  state.version += 1;
  state.confirmed = new Set(
    normalizeConductorIds(threadIds.filter(isValidThreadId)),
  );
  publish();
  conductorsStore.set(readyAtom, true);
}

function readThreadIds(response: unknown): unknown[] | null {
  if (typeof response !== "object" || response === null) return null;
  const threadIds = (response as { threadIds?: unknown }).threadIds;
  return Array.isArray(threadIds) ? threadIds : null;
}

/** Load once per window; later callers share the request. A failure can retry. */
export function hydrateConductors(rpc: ConductorsRpc): Promise<void> {
  if (conductorsStore.get(readyAtom)) return Promise.resolve();
  if (state.loading !== null) return state.loading;
  const version = state.version;
  const loading = rpc
    .call("listConductors", null)
    .then((response) => {
      const threadIds = readThreadIds(response);
      if (threadIds === null) throw new Error("unexpected listConductors response");
      if (version === state.version) confirm(threadIds);
    })
    .finally(() => {
      if (state.loading === loading) state.loading = null;
    });
  state.loading = loading;
  return loading;
}

export function applyConductorsSignal(payload: unknown): void {
  const parsed = conductorsChangedSignalSchema.safeParse(payload);
  if (!parsed.success) return;
  confirm(parsed.data.threadIds);
}

/**
 * Show the new value at once and send it. On failure the mark returns to the
 * last confirmed value and the error propagates to the caller.
 */
export async function setConductor(
  rpc: ConductorsRpc,
  threadId: string,
  conductor: boolean,
): Promise<void> {
  state.pending.set(threadId, conductor);
  publish();
  const version = state.version;
  try {
    const response = await rpc.call("setConductor", {
      threadId,
      conductor,
      origin: state.origin,
    });
    const threadIds = readThreadIds(response);
    if (state.pending.get(threadId) === conductor) state.pending.delete(threadId);
    if (threadIds === null) throw new Error("unexpected setConductor response");
    if (version === state.version) {
      confirm(threadIds);
    } else {
      // A newer list arrived meanwhile; keep it and apply only this write.
      const next = new Set(state.confirmed);
      if (conductor) next.add(threadId);
      else next.delete(threadId);
      confirm([...next]);
    }
  } catch (error) {
    if (state.pending.get(threadId) === conductor) state.pending.delete(threadId);
    publish();
    throw error;
  }
}

/** Test hook: set the confirmed list directly. */
export function setConductorsForTest(threadIds: readonly string[]): void {
  confirm(threadIds);
}

export function resetConductorsSyncForTest(): void {
  state.confirmed = EMPTY;
  state.pending.clear();
  state.version += 1;
  state.loading = null;
  conductorsStore.set(conductorIdsAtom, EMPTY);
  conductorsStore.set(readyAtom, false);
}
