import { useEffect } from "react";
import { useAtomValue } from "jotai";
import {
  experimental_usePluginId,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { threadListRpcContract } from "../../server.js";
import { CONDUCTORS_CHANGED_CHANNEL } from "../../shared/conductors.js";
import {
  applyConductorsSignal,
  conductorsStore,
  hydrateConductors,
  isConductorAtom,
} from "./conductors-sync.js";

/** Load the conductor list once per window and follow its realtime signal. */
export function useConductorsSync(): void {
  const rpc = useRpc<typeof threadListRpcContract>();
  const pluginId = experimental_usePluginId();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const load = () => {
      void hydrateConductors(rpc).catch((error: unknown) => {
        console.warn(
          `${pluginId}: loading conductor threads failed: ${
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
  useRealtime(CONDUCTORS_CHANGED_CHANNEL, applyConductorsSignal);
}

export function ConductorsSync() {
  useConductorsSync();
  return null;
}

export function useIsConductor(threadId: string): boolean {
  return useAtomValue(isConductorAtom(threadId), { store: conductorsStore });
}
