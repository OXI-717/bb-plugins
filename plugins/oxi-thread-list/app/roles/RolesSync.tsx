import { useEffect } from "react";
import { useAtomValue } from "jotai";
import {
  experimental_usePluginId,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { threadListRpcContract } from "../../server.js";
import {
  THREAD_ROLES_CHANGED_CHANNEL,
  type ThreadRole,
} from "../../shared/thread-roles.js";
import {
  applyRolesSignal,
  hydrateRoles,
  rolesStore,
  threadRoleAtom,
} from "./roles-sync.js";

/** Load the role map once per window and follow its realtime signal. */
export function useRolesSync(): void {
  const rpc = useRpc<typeof threadListRpcContract>();
  const pluginId = experimental_usePluginId();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const load = () => {
      void hydrateRoles(rpc).catch((error: unknown) => {
        console.warn(
          `${pluginId}: loading thread roles failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        // Retry while mounted, backing off to one attempt a minute.
        attempt += 1;
        timer = setTimeout(load, Math.min(60_000, 2_000 * 2 ** attempt));
      });
    };
    load();
    return () => clearTimeout(timer);
  }, [pluginId, rpc]);
  useRealtime(THREAD_ROLES_CHANGED_CHANNEL, applyRolesSignal);
}

export function RolesSync() {
  useRolesSync();
  return null;
}

export function useThreadRole(threadId: string): ThreadRole {
  return useAtomValue(threadRoleAtom(threadId), { store: rolesStore });
}
