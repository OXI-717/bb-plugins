// Finds threads that BB automations wake: such a thread looks quiet between runs.
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readWithRetry } from "./inventory.js";

const TIMEOUT_MS = 15_000;

/** Only the fields used here. Anything else in their place makes the list unusable. */
const automationSchema = z.object({
  enabled: z.boolean(),
  execution: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("agent"), targetThreadId: z.string().min(1).nullish() }),
    z.object({ mode: z.literal("script") }),
  ]),
});
/** BB reports a damaged row without its target or state. */
const damagedSchema = z.object({ id: z.string(), problem: z.literal("invalid-stored-data") });
const overviewSchema = z.object({
  automations: z.array(z.object({ automation: z.union([automationSchema, damagedSchema]) })),
});

export interface AutomationTargets {
  /** Threads woken by an enabled automation of any project. */
  ids: ReadonlySet<string>;
  /** Why the list cannot be trusted. Every thread must then count as a target. */
  unavailable?: string;
}

/** Without its automations plugin BB runs none; every other error stays unknown. */
function isPluginMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { status, code } = error as { status?: unknown; code?: unknown };
  return status === 404 && code === "plugin_not_found";
}

/** Reads the automations of all projects with one request. Only an abort rejects. */
export async function readAutomationTargets(
  bb: BbPluginApi,
  signal?: AbortSignal,
): Promise<AutomationTargets> {
  const ids = new Set<string>();
  const unavailable = (reason: string) => ({ ids: new Set<string>(), unavailable: reason.slice(0, 200) });
  try {
    const answer = await readWithRetry(() => {
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      return bb.sdk.plugins.callRpc({
        pluginId: "automations",
        method: "automations_overview",
        input: null,
        outputSchema: z.unknown(),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    }, signal);
    const parsed = overviewSchema.safeParse(answer);
    if (!parsed.success) return unavailable("BB returned an unexpected automation list");
    for (const { automation } of parsed.data.automations) {
      if ("problem" in automation)
        return unavailable(`automation ${automation.id} has damaged data; repair or delete it`);
      const { enabled, execution } = automation;
      if (enabled && execution.mode === "agent" && execution.targetThreadId)
        ids.add(execution.targetThreadId);
    }
    return { ids };
  } catch (error) {
    signal?.throwIfAborted();
    if (isPluginMissing(error)) return { ids };
    return unavailable(error instanceof Error ? error.message : String(error));
  }
}
