// Finds threads that BB automations wake: such a thread looks quiet between runs.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readWithRetry } from "./inventory.js";

const TIMEOUT_MS = 15_000;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const SCRIPTS_AT_ONCE = 8;
/** Anything may stand before an id, such as `\b` or `%2F`; a match too many only protects. */
const THREAD_ID = /thr_[A-Za-z0-9]+/g;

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

/**
 * One pass over the list and the scripts. `gone` holds the paths that were
 * missing in the previous pass, if there was one.
 */
async function readTargets(
  bb: BbPluginApi,
  signal: AbortSignal | undefined,
  gone?: ReadonlySet<string>,
): Promise<AutomationTargets & { missing: ReadonlySet<string> }> {
  const ids = new Set<string>();
  const missing = new Set<string>();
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
  if (!parsed.success) throw new Error("BB returned an unexpected automation list");
  const scripts: { id: string; path: string }[] = [];
  const addNamed = (text: string) => {
    for (const [id] of text.matchAll(THREAD_ID)) ids.add(id);
  };
  for (const { automation } of parsed.data.automations) {
    if ("problem" in automation)
      throw new Error(`automation ${automation.id} has damaged data; repair or delete it`);
    const { id, enabled, execution } = automation;
    if (!enabled) continue;
    if (execution.mode === "agent") {
      if (execution.targetThreadId) ids.add(execution.targetThreadId);
      continue;
    }
    for (const value of Object.values(execution.env ?? {})) addNamed(value);
    const path = execution.storedScriptPath;
    if (path == null) continue;
    if (!isAbsolute(path)) throw new Error(`BB returned an unexpected script path for automation ${id}`);
    scripts.push({ id, path });
  }
  for (let i = 0; i < scripts.length; i += SCRIPTS_AT_ONCE) {
    signal?.throwIfAborted();
    await Promise.all(scripts.slice(i, i + SCRIPTS_AT_ONCE).map(async ({ id, path }) => {
      try {
        const text = await readScript(path);
        if (text !== null) return addNamed(text);
        if (gone && !gone.has(path)) throw new Error("changed while it was read");
        missing.add(path);
      } catch (error) {
        throw new Error(`the script of automation ${id} ${(error as Error).message}`);
      }
    }));
  }
  return { ids, missing };
}

/** Reads the automations of all projects and their scripts. Only an abort rejects. */
export async function readAutomationTargets(
  bb: BbPluginApi,
  signal?: AbortSignal,
): Promise<AutomationTargets> {
  try {
    const first = await readTargets(bb, signal);
    // BB replaces a script by a new file and deletes the old one. The list tells
    // whether a missing script was replaced meanwhile or does not exist at all.
    const { ids } = first.missing.size ? await readTargets(bb, signal, first.missing) : first;
    return { ids };
  } catch (error) {
    signal?.throwIfAborted();
    const ids = new Set<string>();
    if (isPluginMissing(error)) return { ids };
    return { ids, unavailable: (error instanceof Error ? error.message : String(error)).slice(0, 200) };
  }
}
