import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isThreadNotFound, readSignal, type RebindEnds } from "./role-addresses.js";

/**
 * What a rebind would have to change outside the registry. Read-only: BB,
 * Account Pooler and Auto Archive share no transaction, so this only lists the
 * copies of the old thread id. Prompts, scripts and whole variable values are
 * never part of the result.
 */
export type StateCheck =
  /** The script's own state names the old thread: changing the address alone stops it. */
  | "stores-recipient-id"
  | "no-recipient-id-found"
  | "not-checked"
  | "not-applicable";

export interface RebindCopy {
  kind:
    | "automation-target"
    | "automation-variable"
    | "automation-state-path"
    | "automation-working-directory"
    | "automation-prompt"
    | "automation-script"
    | "automation-state-content"
    | "auto-archive-permanent"
    | "auto-archive-keep-list";
  automation?: { id: string; name: string; projectId: string; enabled: boolean };
  field: string;
  current: string;
  next: string;
  occurrences?: number;
  stateCheck: StateCheck;
  note?: string;
}
export interface RebindWarning {
  code: "recipient-id-in-state" | "provider-in-state";
  automationId: string;
  message: string;
}
export interface RebindUnchecked {
  what: string;
  reason: string;
  automationIds?: string[];
}
export interface RebindPlan {
  copies: RebindCopy[];
  warnings: RebindWarning[];
  notChecked: RebindUnchecked[];
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_STATE_BYTES = 16 * 1024 * 1024;
/** Files and folders together. */
const MAX_STATE_ENTRIES = 200;
const MAX_STATE_DEPTH = 3;
const STATE_NAME = /STATE|STORAGE|JOURNAL/i;
const SECRET_NAME = /TOKEN|SECRET|PASSW|CREDENTIAL|GRANT|KEY|AUTH|(^|\/)\.env/i;
const MOVE_NOTE =
  "Copy the data before changing the path: a new path starts without saved state. Prefer a folder without a thread id.";

const automationSchema = z.object({
  automation: z.object({
    id: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    execution: z.object({
      mode: z.string(),
      targetThreadId: z.string().nullish(),
      prompt: z.string().nullish(),
      env: z.record(z.string(), z.string()).nullish(),
      storedScriptPath: z.string().nullish(),
      workingDirectory: z.object({ path: z.string().nullish() }).nullish(),
    }),
  }),
  project: z.object({ id: z.string() }),
});
type AutomationRow = z.infer<typeof automationSchema>;

/** Occurrences of an id, not counting longer ids that merely start with it. */
function occurrences(text: string, id: string): number {
  const escaped = id.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  return text.match(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "g"))?.length ?? 0;
}

/** Read a small regular file without following a link or waiting on a pipe. */
async function readSmallFile(path: string): Promise<string | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

interface StateScan {
  hits: { field: string; provider: boolean }[];
  /** False when no variable names a state path. */
  declared: boolean;
  /** False when any part of the declared state was skipped or unreadable. */
  complete: boolean;
}

/** Look for the old id in the state a script declares through its variables. */
async function scanState(
  env: Record<string, string>,
  threadId: string,
  providerId: string | null,
): Promise<StateScan> {
  const scan: StateScan = { hits: [], declared: true, complete: true };
  let entries = 0;
  let bytes = 0;
  const visit = async (variable: string, root: string, path: string, depth: number): Promise<void> => {
    entries += 1;
    if (entries > MAX_STATE_ENTRIES || SECRET_NAME.test(`/${basename(path)}`)) {
      scan.complete = false;
      return;
    }
    try {
      const info = await lstat(path);
      if (info.isDirectory()) {
        if (depth >= MAX_STATE_DEPTH) {
          scan.complete = false;
          return;
        }
        for (const name of (await readdir(path)).sort()) {
          if (entries > MAX_STATE_ENTRIES) break;
          await visit(variable, root, join(path, name), depth + 1);
        }
        return;
      }
      bytes += info.size;
      const text = info.isFile() && bytes <= MAX_STATE_BYTES ? await readSmallFile(path) : null;
      if (text === null) {
        scan.complete = false;
      } else if (occurrences(text, threadId) > 0) {
        const name = path === root ? basename(path) : relative(root, path);
        scan.hits.push({
          field: `${variable}: ${name}`,
          provider: providerId !== null && text.includes(JSON.stringify(providerId)),
        });
      }
    } catch {
      scan.complete = false;
    }
  };
  const roots = Object.entries(env).filter(
    ([name, value]) => STATE_NAME.test(name) && !SECRET_NAME.test(name) && isAbsolute(value),
  );
  scan.declared = roots.length > 0;
  for (const [name, path] of roots) await visit(name, path, path, 0);
  return scan;
}

/** Text of a stored script, only from the folder where BB keeps them. */
async function readStoredScript(dataDir: string, path: string): Promise<string | null> {
  try {
    const root = await realpath(join(dataDir, "plugins", "automations", "scripts"));
    const file = await realpath(path);
    return file.startsWith(root + sep) ? await readSmallFile(file) : null;
  } catch {
    return null;
  }
}

interface AutomationPlan extends RebindPlan {
  scriptUnread: boolean;
  /** Null when the state was read in full, or an agent has none to read. */
  stateGap: "undeclared" | "partial" | null;
}

async function planAutomation(
  dataDir: string,
  { automation, project }: AutomationRow,
  { from, to }: RebindEnds,
): Promise<AutomationPlan> {
  const { execution } = automation;
  const old = from.threadId;
  const identity = {
    id: automation.id,
    name: automation.name.slice(0, 120),
    projectId: project.id,
    enabled: automation.enabled,
  };
  const copies: Omit<RebindCopy, "stateCheck">[] = [];
  const add = (kind: RebindCopy["kind"], field: string, text: string, note?: string) => {
    const count = occurrences(text, old);
    if (count === 0) return;
    // An exact value is the id itself; anything around it stays hidden.
    const show = (id: string) => (text === old ? id : `…${id}…`);
    copies.push({
      kind, automation: identity, field, current: show(old), next: show(to.threadId),
      ...(count > 1 ? { occurrences: count } : {}),
      ...(note === undefined ? {} : { note }),
    });
  };

  add("automation-target", "targetThreadId", execution.targetThreadId ?? "");
  const env = execution.env ?? {};
  for (const [name, value] of Object.entries(env)) {
    if (isAbsolute(value)) add("automation-state-path", `env.${name}`, value, MOVE_NOTE);
    else {
      add("automation-variable", `env.${name}`, value, name === "BB_THREAD_ID"
        ? "The script acts as this thread. Check that the new thread may do the same."
        : undefined);
    }
  }
  add("automation-working-directory", "workingDirectory", execution.workingDirectory?.path ?? "", MOVE_NOTE);
  add("automation-prompt", "prompt", execution.prompt ?? "");
  const isScript = execution.mode === "script";
  const script = isScript ? await readStoredScript(dataDir, execution.storedScriptPath ?? "") : "";
  add("automation-script", "script", script ?? "");

  const result: AutomationPlan = {
    copies: [], warnings: [], notChecked: [], scriptUnread: script === null, stateGap: null,
  };
  let stateCheck: StateCheck = "not-checked";
  if (isScript) {
    // Always: a script that resolves the address keeps the id only in its state.
    const scan = await scanState(env, old, from.providerId);
    result.stateGap = !scan.declared ? "undeclared" : scan.complete ? null : "partial";
    for (const { field } of scan.hits) {
      copies.push({
        kind: "automation-state-content", automation: identity, field,
        current: `…${old}…`, next: `…${to.threadId}…`,
        note: "Change it only while no delivery to the old thread is unfinished.",
      });
    }
    if (scan.hits.length > 0) {
      stateCheck = "stores-recipient-id";
      result.warnings.push({
        code: "recipient-id-in-state",
        automationId: automation.id,
        message: "The script keeps the recipient's id in its own state. If only the address changes, it can stop on the mismatch or send to the old thread.",
      });
      if (from.providerId === null) {
        result.notChecked.push({
          what: "provider in saved state",
          reason: "The old thread is gone, so its provider is unknown. Look for it in the script's state.",
          automationIds: [automation.id],
        });
      } else if (scan.hits.some((hit) => hit.provider)) {
        result.warnings.push({
          code: "provider-in-state",
          automationId: automation.id,
          message: from.providerId === to.providerId
            ? "The same state also names the provider. Both threads use the same one."
            : "The same state also names the old thread's provider, and the new thread uses another one.",
        });
      }
    } else if (result.stateGap === null) {
      stateCheck = "no-recipient-id-found";
    }
  }
  result.copies = copies.map((copy) => ({ ...copy, stateCheck }));
  return result;
}

async function planAutoArchive(
  bb: BbPluginApi,
  { from, to }: RebindEnds,
  signal?: AbortSignal,
): Promise<RebindPlan> {
  const plan: RebindPlan = { copies: [], warnings: [], notChecked: [] };
  const pluginId = "auto-archive";
  const permanent = async (threadId: string) => {
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId, pluginId, signal: readSignal(signal) });
    return metadata.permanent === true;
  };
  try {
    if (await permanent(from.threadId)) {
      plan.copies.push({
        kind: "auto-archive-permanent",
        field: "permanent",
        current: from.threadId,
        next: to.threadId,
        stateCheck: "not-applicable",
        ...((await permanent(to.threadId))
          ? { note: "The new thread is already permanent; only the old mark is left to clear." }
          : {}),
      });
    }
  } catch (error) {
    plan.notChecked.push({
      what: "auto-archive permanent threads",
      reason: isThreadNotFound(error)
        ? "BB no longer has the old thread's mark. Check that the new thread is permanent if it should be."
        : "BB did not return the marks.",
    });
  }
  try {
    const { values } = await bb.sdk.plugins.getSettings({ pluginId, signal: readSignal(signal) });
    const keep = z.array(z.string()).parse(JSON.parse(z.string().parse(values.keepThreadIds ?? "[]")));
    if (keep.includes(from.threadId)) {
      plan.copies.push({
        kind: "auto-archive-keep-list",
        field: "keepThreadIds",
        current: from.threadId,
        next: to.threadId,
        stateCheck: "not-applicable",
      });
    }
  } catch {
    plan.notChecked.push({
      what: "auto-archive keepThreadIds setting",
      reason: "Auto Archive is not installed or its setting could not be read.",
    });
  }
  return plan;
}

export async function planRebindCopies(
  bb: BbPluginApi,
  ends: RebindEnds,
  signal?: AbortSignal,
): Promise<RebindPlan> {
  const plan: RebindPlan = { copies: [], warnings: [], notChecked: [] };
  const merge = (part: RebindPlan) => {
    plan.copies.push(...part.copies);
    plan.warnings.push(...part.warnings);
    plan.notChecked.push(...part.notChecked);
  };

  let rows: unknown[] | null = null;
  try {
    const overview = await bb.sdk.plugins.callRpc({
      pluginId: "automations",
      method: "automations_overview",
      input: null,
      outputSchema: z.object({ automations: z.array(z.unknown()) }),
      signal: readSignal(signal),
    });
    rows = overview.automations;
  } catch {
    plan.notChecked.push({ what: "BB automations", reason: "BB did not return the automations." });
  }
  let unreadable = 0;
  const scriptsUnread: string[] = [];
  const stateUndeclared: string[] = [];
  const statePartial: string[] = [];
  for (const row of rows ?? []) {
    signal?.throwIfAborted();
    const parsed = automationSchema.safeParse(row);
    if (!parsed.success) {
      unreadable += 1;
      continue;
    }
    const part = await planAutomation(bb.server.experimental_dataDir, parsed.data, ends);
    if (part.scriptUnread) scriptsUnread.push(parsed.data.automation.id);
    if (part.stateGap === "undeclared") stateUndeclared.push(parsed.data.automation.id);
    if (part.stateGap === "partial") statePartial.push(parsed.data.automation.id);
    merge(part);
  }
  if (unreadable > 0) {
    plan.notChecked.push({
      what: "BB automations",
      reason: `${unreadable} automation(s) have an unknown format.`,
    });
  }
  if (scriptsUnread.length > 0) {
    plan.notChecked.push({
      what: "automation scripts",
      reason: "The stored script could not be read.",
      automationIds: scriptsUnread,
    });
  }

  if (statePartial.length > 0) {
    plan.notChecked.push({
      what: "part of the saved state",
      reason: "Some state files were skipped or could not be read. They may name the old thread too.",
      automationIds: statePartial,
    });
  }
  if (stateUndeclared.length > 0) {
    plan.notChecked.push({
      what: "scripts without a declared state path",
      reason: "No variable names their state, so it is unknown whether they save the recipient.",
      automationIds: stateUndeclared,
    });
  }

  merge(await planAutoArchive(bb, ends, signal));
  plan.notChecked.push(
    {
      what: "Account Pooler priorityThreadIds",
      reason: "Account Pooler does not show its reserve to other plugins. Check each account with `bb pool native reserve <account-id>`.",
    },
    {
      what: "other places",
      reason: "Repository code, configuration files, system timers, queued messages and other machines are outside this plugin's reach.",
    },
  );
  return plan;
}
