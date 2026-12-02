import { hostname } from "node:os";
import * as sdk from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { createCatalog } from "./catalog.js";

type Catalog = ReturnType<typeof createCatalog>;
type Command = (...args: string[]) => Promise<unknown>;
type RpcRefusal = new (options: { code: "conflict"; message: string }) => Error;

const automation = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  execution: z.object({
    mode: z.string(), interpreter: z.string().optional(),
    providerId: z.string().nullish(), model: z.string().nullish(),
    reasoningLevel: z.string().nullish(), serviceTier: z.string().nullish(),
    targetThreadId: z.string().nullish(),
    environment: z.object({ hostId: z.string().optional() }).nullish(),
  }),
  trigger: z.object({
    triggerType: z.string(),
    cron: z.string().optional(),
    timezone: z.string().optional(),
    runAt: z.number().optional(),
  }),
  nextRunAt: z.number().nullable().optional(),
});
const overviewSchema = z.object({ automations: z.array(z.object({
  automation,
  project: z.object({ id: z.string(), name: z.string() }),
})) });
const runsSchema = z.object({ runs: z.array(z.object({
  id: z.string(),
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled", "skipped", "unknown"]),
  startedAt: z.number().nullable().optional(),
  finishedAt: z.number().nullable().optional(),
  exitCode: z.number().nullable().optional(),
  skipReason: z.string().nullable().optional(),
  output: z.string().nullable().optional(),
})) });

export async function refreshBbCatalog(catalog: Catalog, command: Command, localBbServerUrl: string) {
  const current = catalog.list();
  const source = current.sources.find((item) => item.managedHere);
  if (!source) {
    const message = "Источник BB не подключён к каталогу";
    // Older supported BB hosts do not expose structured refusals.
    const RpcRefusal: unknown = Reflect.get(sdk, "experimental_PluginRpcRefusal");
    if (typeof RpcRefusal === "function") {
      throw new (RpcRefusal as RpcRefusal)({ code: "conflict", message });
    }
    throw new Error(message);
  }
  const overview = overviewSchema.parse(await command("plugin", "rpc", "call", "automations", "automations_overview"));
  let hosts: { id: string; name: string }[] = [];
  try {
    hosts = z.array(z.object({ id: z.string(), name: z.string() })).parse(await command("host", "list", "--all"));
  } catch { /* Host metadata is optional; task and run collection must continue. */ }
  const tasks = await Promise.all(overview.automations.map(async ({ automation: item, project }) => {
    let hostId = item.execution.environment?.hostId;
    if (item.execution.targetThreadId) {
      // A deleted/inaccessible target must not prevent refreshing other tasks.
      hostId = undefined;
      try {
        const target = z.object({ environment: z.object({ hostId: z.string() }).nullish() }).parse(await command("thread", "show", item.execution.targetThreadId));
        hostId = target.environment?.hostId;
      } catch { /* Keep the host explicitly unknown; never reuse stale routing. */ }
    }
    const executionHost = item.execution.mode === "script" ? hostname() : hosts.find(h => h.id === hostId)?.name ?? "Хост не определён";
    const previous = current.tasks.find((task) => task.sourceId === source.id && task.id === item.id && !task.missing);
    const schedule = item.trigger.triggerType === "schedule"
      ? `${item.trigger.cron ?? ""} ${item.trigger.timezone ?? ""}`.trim()
      : item.trigger.runAt != null ? new Date(item.trigger.runAt).toISOString() : null;
    return {
      id: item.id,
      name: item.name,
      host: executionHost,
      ...(previous?.hostLabel && previous.host === executionHost ? { hostLabel: previous.hostLabel } : {}),
      scope: project.id === "proj_personal" ? "personal" as const : "unknown" as const,
      owner: null,
      team: null,
      projectId: project.id,
      projectName: project.name,
      scheduler: "bb",
      executor: item.execution.interpreter ?? item.execution.mode,
      agent: item.execution.mode === "agent" ? {
        targetThreadId: item.execution.targetThreadId ?? null,
        provider: item.execution.providerId ?? null,
        model: item.execution.model ?? null,
        reasoning: item.execution.reasoningLevel ?? null,
        serviceTier: item.execution.serviceTier ?? null,
        modelSource: item.execution.targetThreadId ? "existing-thread" as const : "automation" as const,
      } : null,
      schedule,
      scheduleKind: item.trigger.triggerType === "once" ? "once" as const : "recurring" as const,
      nextRunAt: item.nextRunAt ?? null,
      state: item.enabled ? "active" as const : "paused" as const,
      description: previous?.description ?? `Managed by BB. Project: ${project.name}.`,
      history: "available" as const,
      url: null,
    };
  }));
  const runGroups = await Promise.all(overview.automations.map(async ({ automation: item, project }) => {
    const response = runsSchema.parse(await command("automation", "runs", item.id, "--project", project.id, "--limit", "100"));
    const host = tasks.find((task) => task.id === item.id)!.host;
    return response.runs.map((run) => ({
      taskId: item.id,
      host,
      id: run.id,
      status: run.status,
      startedAt: run.startedAt ?? null,
      finishedAt: run.finishedAt ?? null,
      exitCode: run.exitCode ?? null,
      summary: run.skipReason ? `Skipped: ${run.skipReason.slice(0, 2000)}` : null,
      hasOutput: Boolean(run.output),
    }));
  }));
  catalog.publish({
    source: { id: source.id, name: source.name, staleAfterMs: source.staleAfterMs, bbServerUrl: localBbServerUrl },
    observedAt: Date.now(),
    error: null,
    tasks,
    runs: runGroups.flat(),
  }, localBbServerUrl);
  return { refreshed: [source.id], deferred: current.sources.filter((item) => item.id !== source.id).map((item) => item.id) };
}
