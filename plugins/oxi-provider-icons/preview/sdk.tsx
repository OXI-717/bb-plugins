import type { ComponentType } from "react";

/**
 * Minimal preview shim for `@get-bb/plugin-sdk/app`. The real `app.tsx` is
 * imported against this module, so its actual registration runs here and
 * every `experimental_providerIcon` call is captured below. The host's
 * own resolver is intentionally not reproduced.
 */
export interface PreviewProviderIconRegistration {
  providerKind: "agent" | "environment" | "machine";
  providerId: string;
  icon: ComponentType<{ className?: string }>;
}

const registrations: PreviewProviderIconRegistration[] = [];

/** Two made-up providers, as an owner would name them in the setting. */
const EXTRA_ICONS = "acp-demo-direct DE\nacp-demo-pooled DE pool";

interface PreviewScript {
  id: string;
  mount(context: { pluginId: string; generation: number; signal: AbortSignal }): unknown;
}
const scripts: PreviewScript[] = [];

const previewApp = {
  slots: {
    experimental_providerIcon: (registration: PreviewProviderIconRegistration) => {
      registrations.push(registration);
    },
    settingsSection: (_registration: unknown) => {},
  },
  contentScripts: {
    register: (script: PreviewScript) => {
      scripts.push(script);
    },
  },
};

export function definePluginApp(factory: (app: typeof previewApp) => unknown) {
  factory(previewApp);
  return { registeredProviderIcons: registrations.length };
}

export function useSettings() {
  return { values: { extraIcons: EXTRA_ICONS }, isLoading: false };
}

/**
 * Like the host: mount the content scripts first, publish the icons after.
 * Only the setting request of the plugin is answered here.
 */
export async function publishedProviderIcons(): Promise<
  readonly PreviewProviderIconRegistration[]
> {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ extraIcons: EXTRA_ICONS });
  try {
    for (const script of scripts) {
      await script.mount({
        pluginId: "oxi-provider-icons",
        generation: 1,
        signal: new AbortController().signal,
      });
    }
  } finally {
    globalThis.fetch = original;
  }
  return [...registrations];
}
