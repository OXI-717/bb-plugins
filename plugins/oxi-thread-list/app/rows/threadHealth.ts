import { useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import { SidebarThreadIndexContext, useThreadIndex, type ThreadIndex } from "../model/sidebar-thread-index.js";
import {
  experimental_useSidebarThreads,
  useSdk,
  type PluginBrowserBbSdk,
} from "@get-bb/plugin-sdk/app";

export type ThreadHealthReason = "error" | "manual-stop" | null;
type Boundary = { type: string; data: unknown };

export function classifyThreadHealth(
  status: string,
  runtimeStatus: string,
  boundary?: Boundary,
): ThreadHealthReason {
  if (
    ![status, runtimeStatus].every(
      (value) => value === "idle" || value === "error",
    )
  )
    return null;
  if (status === "error" || runtimeStatus === "error") return "error";
  if (boundary?.type !== "system/thread/interrupted") return null;
  const data = boundary.data;
  return data &&
    typeof data === "object" &&
    "reason" in data &&
    data.reason === "manual-stop"
    ? "manual-stop"
    : null;
}

export async function readThreadBoundary(
  sdk: PluginBrowserBbSdk,
  threadId: string,
  signal: AbortSignal,
): Promise<Boundary | undefined> {
  const events = await sdk.threads.events.list({
    threadId,
    signal,
    order: "desc",
    limit: "1",
    types: ["turn/started", "system/thread/interrupted"],
  });
  return events[0];
}

type ReadBoundary = (
  id: string,
  signal: AbortSignal,
) => Promise<Boundary | undefined>;
type Entry = {
  id: string;
  key: string;
  readers: number;
  resolved: boolean;
  marked: boolean;
  listeners: Set<() => void>;
  controller?: AbortController;
  retry?: ReturnType<typeof setTimeout>;
  attempts: number;
};

// Keep requests only while a row, ancestor, or action needs that snapshot.
// Obsolete responses cannot mark a newer turn, even if cancellation races it.
export function createBoundaryStore(read: ReadBoundary) {
  const entries = new Map<string, Entry>();
  const pending = new Set<Entry>();
  // Keep recent reads across viewport changes and unmount/collapse. Revisioned
  // keys prevent a previous turn from leaking into the current row.
  const completed = new Map<string, boolean>();
  let running = 0;
  function drain() {
    while (running < 4 && pending.size) {
      const entry = pending.values().next().value!;
      pending.delete(entry);
      const controller = new AbortController();
      entry.controller = controller;
      running++;
      entry.attempts++;
      const timeout = setTimeout(() => controller.abort(), 8000);
      void Promise.resolve()
        .then(() => read(entry.id, controller.signal))
        .then((boundary) => {
          if (controller.signal.aborted || entries.get(entry.key) !== entry)
            return;
          entry.resolved = true;
          entry.marked =
            classifyThreadHealth("idle", "idle", boundary) === "manual-stop";
          completed.set(entry.key, entry.marked);
          if (completed.size > 512)
            completed.delete(completed.keys().next().value!);
          if (entry.marked) for (const listener of entry.listeners) listener();
        })
        .catch(() => {
          if (entry.readers && entry.attempts < 3) {
            entry.retry = setTimeout(() => {
              entry.retry = undefined;
              pending.add(entry);
              drain();
            }, 20_000);
          }
        })
        .finally(() => {
          clearTimeout(timeout);
          entry.controller = undefined;
          running--;
          drain();
        });
    }
  }
  return {
    stopped(key: string) {
      return entries.get(key)?.marked ?? completed.get(key) ?? false;
    },
    subscribe(key: string, id: string, listener: () => void, readable = true) {
      let entry = entries.get(key);
      if (!entry) {
        entry = {
          id,
          key,
          marked: completed.get(key) ?? false,
          resolved: completed.has(key),
          readers: 0,
          listeners: new Set(),
          attempts: 0,
        };
        entries.set(key, entry);
      }
      if (readable) {
        entry.readers++;
        if (
          !entry.resolved &&
          !entry.controller &&
          !entry.retry &&
          entry.attempts < 3
        )
          pending.add(entry);
      }
      entry.listeners.add(listener);
      drain();
      return () => {
        entry.listeners.delete(listener);
        if (readable) entry.readers--;
        if (!entry.readers) {
          clearTimeout(entry.retry);
          entry.retry = undefined;
          pending.delete(entry);
        }
        if (!entry.listeners.size) {
          entry.controller?.abort();
          entries.delete(key);
        }
      };
    },
  };
}

const stores = new WeakMap<
  PluginBrowserBbSdk,
  ReturnType<typeof createBoundaryStore>
>();
function boundaryStore(sdk: PluginBrowserBbSdk) {
  let store = stores.get(sdk);
  if (!store) {
    store = createBoundaryStore((id, signal) =>
      readThreadBoundary(sdk, id, signal),
    );
    stores.set(sdk, store);
  }
  return store;
}

const lifecycles = { experimental_lifecycles: ["active", "archived"] as const };

// Native action slots receive one batch of IDs and can mount outside the list.
export function useThreadHealthReasons(threadIds: readonly string[]): ReadonlyMap<string, ThreadHealthReason> {
  const { status, threads } = experimental_useSidebarThreads(lifecycles);
  const index = useThreadIndex(threads, status === "ready");
  return useIndexedHealthReasons(index, threadIds);
}

export function useSidebarRowHealth(threadIds: readonly string[], projectId: string, readableId: string) {
  return useIndexedHealthReasons(useContext(SidebarThreadIndexContext), threadIds, projectId, readableId);
}

function useIndexedHealthReasons(
  index: ThreadIndex,
  threadIds: readonly string[],
  projectId?: string,
  readableId?: string,
): ReadonlyMap<string, ThreadHealthReason> {
  const store = boundaryStore(useSdk());
  const errors: string[] = [];
  const idle: [string, string][] = [];
  for (const id of new Set(threadIds)) {
    const thread = index.get(id);
    if (
      !thread || thread.isHidden ||
      (projectId !== undefined && thread.projectId !== projectId)
    )
      continue;
    if (classifyThreadHealth(thread.status, thread.runtimeStatus) === "error")
      errors.push(id);
    if (thread.status === "idle" && thread.runtimeStatus === "idle") {
      idle.push([
        id,
        JSON.stringify([id, thread.updatedAt, thread.latestAttentionAt]),
      ]);
    }
  }
  // Action slots can pass a fresh array on every render. Subscribe by value.
  const signature = JSON.stringify(idle);
  const targets = useMemo(
    () => JSON.parse(signature) as [string, string][],
    [signature],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const cleanups = targets.map(([id, key]) =>
        store.subscribe(
          key,
          id,
          listener,
          readableId === undefined || readableId === id,
        ),
      );
      return () => cleanups.forEach((cleanup) => cleanup());
    },
    [store, targets, readableId],
  );
  const snapshot = useCallback(
    () => targets.map(([, key]) => (store.stopped(key) ? "1" : "0")).join(""),
    [store, targets],
  );
  const stops = useSyncExternalStore(subscribe, snapshot, snapshot);
  const errorSignature = JSON.stringify(errors);
  return useMemo(() => {
    const reasons = new Map<string, ThreadHealthReason>();
    for (const id of JSON.parse(errorSignature) as string[])
      reasons.set(id, "error");
    targets.forEach(([id], i) => {
      if (stops[i] === "1") reasons.set(id, "manual-stop");
    });
    return reasons;
  }, [errorSignature, targets, stops]);
}

export function useThreadHealth(threadId: string): {
  reason: ThreadHealthReason;
} {
  return { reason: useThreadHealthReasons([threadId]).get(threadId) ?? null };
}
