import { createContext, useMemo } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export type ThreadIndex = ReadonlyMap<string, PluginSidebarThread>;
const emptyIndex: ThreadIndex = new Map();
export const SidebarThreadIndexContext = createContext<ThreadIndex>(emptyIndex);

export function useThreadIndex(
  threads: readonly PluginSidebarThread[],
  ready: boolean,
): ThreadIndex {
  return useMemo(() => {
    if (!ready) return emptyIndex;
    const index = new Map<string, PluginSidebarThread>();
    for (const thread of threads) {
      index.set(thread.id, thread);
    }
    return index;
  }, [threads, ready]);
}
