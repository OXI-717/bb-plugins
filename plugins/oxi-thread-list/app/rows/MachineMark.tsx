import { useSyncExternalStore } from "react";
import { z } from "zod";
import {
  useSdk,
  type PluginBrowserBbSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import "../roles/roles.css";
import {
  CONDUCTOR_GLYPH_PATH,
  ORCHESTRATOR_GLYPH_PATH,
} from "../roles/glyphs.js";
import {
  THREAD_ROLE_LABELS,
  type ThreadRole,
} from "../../shared/thread-roles.js";
import type { ThreadHealthReason } from "./threadHealth.js";

const roleSchema = z.object({
  kind: z.enum(["local", "primary", "other"]),
  icon: z
    .enum([
      "laptop",
      "server",
      "cloud",
      "desktop",
      "terminal",
      "globe",
      "chip",
      "database",
    ])
    .optional(),
});
const configSchema = z.object({
  enabled: z.boolean(),
  hosts: z.record(z.string(), roleSchema),
});
const responseSchema = z.object({ config: configSchema.nullable() });
type Config = z.infer<typeof configSchema>;
/** The BB client copies the HTTP status and the RPC error code onto its error. */
const missingMethodSchema = z.object({
  status: z.literal(404),
  code: z.literal("unknown_method"),
});

function createConfigStore(sdk: PluginBrowserBbSdk) {
  let config: Config | null = null;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setInterval>;
  const listeners = new Set<() => void>();
  async function refresh() {
    if (controller) return;
    const request = new AbortController();
    controller = request;
    const timeout = setTimeout(() => {
      // Allow the next tick even if the transport ignores cancellation.
      if (controller === request) controller = null;
      request.abort();
    }, 8000);
    const read = (method: string) =>
      sdk.plugins.callRpc({
        pluginId: "oxi-projects",
        method,
        input: {},
        outputSchema: responseSchema,
        signal: request.signal,
      });
    let next: Config | null;
    try {
      const result = await read("machineMarksConfig").catch((error: unknown) => {
        // Only Projects versions without the method may use the older read,
        // which also depends on the machine roster.
        if (controller !== request || !missingMethodSchema.safeParse(error).success)
          throw error;
        return read("machineMarksRead");
      });
      if (controller !== request) return;
      next = result.config;
    } catch {
      // Only a successful response can clear the last known configuration.
      return;
    } finally {
      clearTimeout(timeout);
      if (controller === request) controller = null;
    }
    if (JSON.stringify(config) !== JSON.stringify(next)) {
      config = next;
      for (const listener of listeners) listener();
    }
  }
  return {
    snapshot: () => config,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        void refresh();
        timer = setInterval(refresh, 60_000);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          clearInterval(timer);
          controller?.abort();
          controller = null;
          config = null;
        }
      };
    },
  };
}

const stores = new WeakMap<
  PluginBrowserBbSdk,
  ReturnType<typeof createConfigStore>
>();
const defaultIcons = {
  local: "laptop",
  primary: "server",
  other: "cloud",
} as const;
const kinds = {
  local: "Локальный компьютер",
  primary: "Основной сервер",
  other: "Другая машина",
};
const paths = {
  laptop: "M5 4h14v11H5z M5 15l-3 4h20l-3-4",
  server: "M4 3h16v18H4z M4 9h16M4 15h16M7 6h1m-1 6h1m-1 6h1",
  cloud: "M7 18h11a4 4 0 0 0 .4-8A6.5 6.5 0 0 0 6 8.4 4.8 4.8 0 0 0 7 18Z",
  desktop: "M3 4h18v13H3z M12 17v4M8 21h8",
  terminal: "M3 4h18v16H3z M6 8l4 4-4 4m7 0h4",
  globe:
    "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0 M3 12h18 M12 3c5 5 5 13 0 18-5-5-5-13 0-18Z",
  chip: "M6 6h12v12H6z M9 3v3m6-3v3m-6 12v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3",
  database:
    "M4 6c0-4 16-4 16 0v12c0 4-16 4-16 0ZM4 6c0 4 16 4 16 0M4 12c0 4 16 4 16 0",
  error: "M12 3L2 20h20z M12 9v5m0 2v1",
  "manual-stop": "M5 5h14v14H5z",
  conductor: CONDUCTOR_GLYPH_PATH,
  orchestrator: ORCHESTRATOR_GLYPH_PATH,
};

export function MachineMark({
  host,
  ownReason,
  descendantReason,
  role = "none",
}: {
  host: PluginSidebarThread["host"];
  ownReason: ThreadHealthReason;
  descendantReason: ThreadHealthReason;
  /** Accent the mark in the role colour; a failure keeps its red so it is never masked. */
  role?: ThreadRole;
}) {
  const sdk = useSdk();
  let store = stores.get(sdk);
  if (!store) {
    store = createConfigStore(sdk);
    stores.set(sdk, store);
  }
  const config = useSyncExternalStore(
    store.subscribe,
    store.snapshot,
    store.snapshot,
  );
  const reason = ownReason ?? descendantReason;
  let icon: keyof typeof paths | null = reason;
  let machineLabel: string | null = null;
  let color: string | undefined = "var(--destructive)";
  if (host && config?.enabled) {
    const role = Object.hasOwn(config.hosts, host.id)
      ? config.hosts[host.id]
      : undefined;
    const kind = role?.kind ?? "other";
    icon = role?.icon ?? defaultIcons[kind];
    machineLabel = `${kinds[kind]} · ${host.name}`;
    if (!reason) color = "var(--muted-foreground)";
  }
  const hasRole = role !== "none";
  const conductor = role === "conductor";
  if (hasRole && !reason) {
    icon ??= role;
    // The accent colour comes from the stylesheet so it follows the theme.
    color = undefined;
  }
  if (!icon) return null;
  const labels = { error: "Ошибка", "manual-stop": "Остановлена вручную" };
  const label = [
    hasRole && THREAD_ROLE_LABELS[role],
    machineLabel,
    ownReason && labels[ownReason],
    descendantReason && "Есть упавшие или остановленные дочерние сессии",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-thread-health={reason ?? undefined}
      data-thread-role={hasRole ? role : undefined}
      data-role-state={hasRole ? (reason ? "alert" : "accent") : undefined}
      data-conductor={conductor ? "true" : undefined}
      data-conductor-state={conductor ? (reason ? "alert" : "accent") : undefined}
      className={
        "pointer-events-auto relative mr-1.5 inline-flex size-4 shrink-0" +
        (hasRole ? " session-tree-role-mark" : "") +
        (conductor ? " session-tree-conductor-mark" : "")
      }
      style={color === undefined ? undefined : { color }}
    >
      <svg
        data-machine-glyph={icon}
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={paths[icon]} />
      </svg>
      {hasRole && reason ? (
        <span
          data-role-dot={role}
          data-conductor-dot={conductor ? "" : undefined}
          className="session-tree-role-dot"
        />
      ) : null}
    </span>
  );
}
