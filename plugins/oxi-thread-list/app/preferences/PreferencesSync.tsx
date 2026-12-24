import { useEffect } from "react";
import { useAtomValue, useStore } from "jotai";
import {
  experimental_usePluginId,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { threadListRpcContract } from "../../server.js";
import { PREFERENCES_CHANGED_CHANNEL } from "../../shared/preferences.js";
import {
  applyRemotePreferenceSignal,
  attachPreferencesStore,
  endPreferencesSession,
  hydratePreferences,
  hydratePreferencesFromMirror,
  preferencesReadyAtom,
  preferenceReadFailedAtom,
} from "./preferences-sync.js";

export function usePreferencesReady(): boolean {
  return useAtomValue(preferencesReadyAtom());
}

let syncOwnerCount = 0;

export function usePreferencesSync(): void {
  const rpc = useRpc<typeof threadListRpcContract>();
  const store = useStore();
  const pluginId = experimental_usePluginId();
  useEffect(() => {
    attachPreferencesStore(store, pluginId);
    syncOwnerCount += 1;
    if (syncOwnerCount === 1) {
      hydratePreferencesFromMirror();
      void hydratePreferences(rpc).catch(() => {
        console.warn(`${pluginId}: loading preferences failed`);
      });
    }
    return () => {
      syncOwnerCount -= 1;
      if (syncOwnerCount === 0) endPreferencesSession();
    };
  }, [pluginId, rpc, store]);
  useRealtime(PREFERENCES_CHANGED_CHANNEL, applyRemotePreferenceSignal);
}

export function PreferencesSync() {
  usePreferencesSync();
  return null;
}

export function PreferenceReadStatus({ children }: { children: React.ReactNode }) {
  const failed = useAtomValue(preferenceReadFailedAtom);
  const rpc = useRpc<typeof threadListRpcContract>();
  if (!failed) return children;
  return (
    <div role="alert" className="space-y-1 px-2 py-1 text-xs">
      <div>Sidebar settings unavailable</div>
      <button
        type="button"
        className="underline"
        onClick={() => void hydratePreferences(rpc).catch(() => {
          // A failed attempt puts the retry action back.
        })}
      >
        Retry sidebar settings
      </button>
    </div>
  );
}
