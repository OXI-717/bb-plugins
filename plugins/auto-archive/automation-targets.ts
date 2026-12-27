// Finds threads that BB automations wake: such a thread looks quiet between runs.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readWithRetry } from "./inventory.js";

const TIMEOUT_MS = 15_000;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const SCRIPTS_AT_ONCE = 8;
/** Whole words. In `\nthr_…` and `%2Fthr_…` the letter before the id belongs to an escape. */
const THREAD_ID = /(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))thr_[A-Za-z0-9]+/g;

/** Only the fields used here. Anything else in their place makes the list unusable. */
const automationSchema = z.object({
  id: z.string(),
  enabled: z.boolean(),
  execution: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("agent"), targetThreadId: z.string().min(1).nullish() }),
    // An older BB may leave out both; only what it reports can be searched.
    z.object({
      mode: z.literal("script"),
      env: z.record(z.string(), z.string()).nullish(),
      storedScriptPath: z.string().nullish(),
    }),
  ]),
});
/** BB reports a damaged row without its target or state. */
const damagedSchema = z.object({ id: z.string(), problem: z.literal("invalid-stored-data") });
const overviewSchema = z.object({
  automations: z.array(z.object({ automation: z.union([automationSchema, damagedSchema]) })),
});

export interface AutomationTargets {
  /** Threads that an enabled automation of any project wakes or its script names. */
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

/**
 * Text of a script, or null if there is none: BB cannot run it then. Errors
 * name neither the path nor the text, because they end up in reports and logs.
 */
async function readScript(path: string): Promise<string | null> {
  try {
    // Opening a pipe would otherwise wait for its other end.
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new Error("is not a file");
      if (info.size > MAX_SCRIPT_BYTES) throw new Error("is too large");
      // One byte more than expected shows that the file has grown meanwhile.
      const buffer = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== info.size) throw new Error("changed while it was read");
      // Ids are ASCII, so the encoding of the rest does not matter.
      return buffer.toString("latin1", 0, length);
    } finally {
      await file.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw code === undefined ? error : new Error(`cannot be read (${code})`);
  }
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
    const scripts: { id: string; path: string }[] = [];
    const addNamed = (text: string) => {
      for (const [id] of text.matchAll(THREAD_ID)) ids.add(id);
    };
    for (const { automation } of parsed.data.automations) {
      if ("problem" in automation)
        return unavailable(`automation ${automation.id} has damaged data; repair or delete it`);
      const { id, enabled, execution } = automation;
      if (!enabled) continue;
      if (execution.mode === "agent") {
        if (execution.targetThreadId) ids.add(execution.targetThreadId);
        continue;
      }
      for (const value of Object.values(execution.env ?? {})) addNamed(value);
      if (execution.storedScriptPath) scripts.push({ id, path: execution.storedScriptPath });
    }
    for (let i = 0; i < scripts.length; i += SCRIPTS_AT_ONCE) {
      signal?.throwIfAborted();
      const failures = await Promise.all(scripts.slice(i, i + SCRIPTS_AT_ONCE).map(async ({ id, path }) => {
        try {
          addNamed((await readScript(path)) ?? "");
          return null;
        } catch (error) {
          return `the script of automation ${id} ${(error as Error).message}`;
        }
      }));
      const failure = failures.find((reason) => reason !== null);
      if (failure) return unavailable(failure);
    }
    return { ids };
  } catch (error) {
    signal?.throwIfAborted();
    if (isPluginMissing(error)) return { ids };
    return unavailable(error instanceof Error ? error.message : String(error));
  }
}
