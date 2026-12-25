import { copy } from "../copy.js";
import { hostname } from "node:os";
import * as sdk from "@get-bb/plugin-sdk";
import { z } from "zod";
import { catalogRunSchema } from "./catalog-types.js";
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
  id: catalogRunSchema.shape.id,
  status: catalogRunSchema.shape.status,
  startedAt: catalogRunSchema.shape.startedAt.optional(),
  finishedAt: catalogRunSchema.shape.finishedAt.optional(),
  exitCode: catalogRunSchema.shape.exitCode.optional(),
  skipReason: z.string().nullable().optional(),
  output: z.string().nullable().optional(),
}).refine(run => run.startedAt == null || run.finishedAt == null || run.finishedAt >= run.startedAt)) });

export const DEFAULT_REFRESH_CONCURRENCY = 4;
const MAX_SNAPSHOT_RUNS = 5000;
const HISTORY_UNAVAILABLE_NOTE = " Run history temporarily unavailable for this poll.";
const DESCRIPTION_LIMIT = 2000;

// The snapshot only has room for the clipped description during an outage.
// Retain originals for those rows until the same catalog recovers.
const clippedDescriptions = new WeakMap<Catalog, Map<string, string>>();

function cleanDescription(description: string) {
  while (description.endsWith(HISTORY_UNAVAILABLE_NOTE)) {
    description = description.slice(0, -HISTORY_UNAVAILABLE_NOTE.length);
  }
  return description;
}

function withHistoryNote(description: string) {
  const prefix = description.slice(0, DESCRIPTION_LIMIT - HISTORY_UNAVAILABLE_NOTE.length);
  return prefix.replace(/[\uD800-\uDBFF]$/, "") + HISTORY_UNAVAILABLE_NOTE;
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let next = 0;
  async function consume() {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, consume));
  return results;
}

function budgetRuns<T>(runGroups: T[][], maxRuns = MAX_SNAPSHOT_RUNS): T[] {
  if (!Number.isInteger(maxRuns)) throw new RangeError("maxRuns must be an integer");
  if (maxRuns <= 0) return [];
  let remaining = Math.min(maxRuns, MAX_SNAPSHOT_RUNS);
  if (runGroups.reduce((total, group) => total + group.length, 0) <= remaining) return runGroups.flat();

  // BB returns newest first. Allocate by rank, then emit in inventory order.
  const kept = runGroups.map(() => 0);
  for (let rank = 0; remaining > 0; rank++) {
    for (const [index, group] of runGroups.entries()) {
      if (rank >= group.length) continue;
      kept[index]++;
      if (--remaining === 0) break;
    }
  }
  return runGroups.flatMap((group, index) => group.slice(0, kept[index]));
}

export async function refreshBbCatalog(
  catalog: Catalog, command: Command, localBbServerUrl: string,
  options: { concurrency?: number; maxRuns?: number } = {},
) {
  const { concurrency = DEFAULT_REFRESH_CONCURRENCY } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be a positive integer");
  const current = catalog.list();
  const source = current.sources.find((item) => item.managedHere);
  if (!source) {
    const message = copy.ru.server.sourceNotConnected;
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
  const hostNames = new Map(hosts.map(host => [host.id, host.name]));
  const previousTasks = new Map(current.tasks
    .filter(task => task.sourceId === source.id && !task.missing)
    .map(task => [task.id, task]));
  const originals = clippedDescriptions.get(catalog);
  const clipped = new Map<string, string>();
  const entries = overview.automations;
  const results = await mapWithConcurrency(entries, concurrency, async ({ automation: item, project }) => {
    let hostId = item.execution.environment?.hostId;
    if (item.execution.targetThreadId) {
      // A deleted/inaccessible target must not prevent refreshing other tasks.
      hostId = undefined;
      try {
        const target = z.object({ environment: z.object({ hostId: z.string() }).nullish() }).parse(await command("thread", "show", item.execution.targetThreadId));
        hostId = target.environment?.hostId;
      } catch { /* Keep the host explicitly unknown; never reuse stale routing. */ }
    }
    const targetHost = hostId === undefined ? undefined : hostNames.get(hostId);
    const executionHost = item.execution.mode === "script" ? hostname() : targetHost ?? copy.ru.collected.unknownHost;
    const previous = previousTasks.get(item.id);
    const schedule = item.trigger.triggerType === "schedule"
      ? `${item.trigger.cron ?? ""} ${item.trigger.timezone ?? ""}`.trim()
      : item.trigger.runAt != null ? new Date(item.trigger.runAt).toISOString() : null;
    let description = cleanDescription(previous?.description ?? `Managed by BB. Project: ${project.name}.`);
    const descriptionKey = JSON.stringify([source.id, item.id]);
    const original = originals?.get(descriptionKey);
    if (original && previous?.description === withHistoryNote(original)) description = original;

    let history: "available" | "not-connected" = "available";
    let runs: z.infer<typeof runsSchema>["runs"] = [];
    try {
      const response = await command("automation", "runs", item.id, "--project", project.id, "--limit", "100");
      runs = runsSchema.parse(response).runs;
    } catch {
      history = "not-connected";
      if (description.length + HISTORY_UNAVAILABLE_NOTE.length > DESCRIPTION_LIMIT) {
        clipped.set(descriptionKey, description);
      }
      description = withHistoryNote(description);
    }
    const task = {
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
      description,
      history,
      url: null,
    };
    const taskRuns = runs.map((run) => ({
      taskId: item.id,
      host: executionHost,
      id: run.id,
      status: run.status,
      startedAt: run.startedAt ?? null,
      finishedAt: run.finishedAt ?? null,
      exitCode: run.exitCode ?? null,
      summary: run.skipReason ? `Skipped: ${run.skipReason.slice(0, 2000)}` : null,
      hasOutput: Boolean(run.output),
    }));
    return { task, runs: taskRuns };
  });
  const failedHistory = results.filter(({ task }) => task.history === "not-connected").length;
  if (entries.length > 0 && failedHistory === entries.length) {
    throw new Error("Automation run history unavailable for all BB entries");
  }
  const tasks = results.map(result => result.task);
  const runGroups = results.map(result => result.runs);
  catalog.publish({
    source: { id: source.id, name: source.name, staleAfterMs: source.staleAfterMs, bbServerUrl: localBbServerUrl },
    observedAt: Date.now(),
    error: null,
    tasks,
    runs: budgetRuns(runGroups, options.maxRuns),
  }, localBbServerUrl);
  clippedDescriptions.set(catalog, clipped);
  return { refreshed: [source.id], deferred: current.sources.filter((item) => item.id !== source.id).map((item) => item.id) };
}
