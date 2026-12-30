import { migratePermanentThreads, recordThreadUnarchived } from "./permanent.js";
// Fork of bb-plugin-auto-archive 0.1.0 by Shane Logsdon, MIT (see LICENSE).
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import {
  exclusionStatus,
  liveThreadProtection,
  runOperation,
  parseDays,
  parseHours,
  parseKeep,
  parseChildMinDepth,
  parseMultiplier,
  parseMaxPerRun,
  parseGraceMinutes,
  parseOriginPluginIds,
  resolveChildThreshold,
  summarize,
} from "./runtime.js";
import { FailureJournal, MAX_FAILURES, describeFailure, parseFailureLimit } from "./failures.js";
import { validateExportDir } from "./export.js";
import { DEFAULT_AUTOMATED_ORIGIN_PLUGINS } from "./retention-policy.js";
import { releasedService } from "./released-service.js";
import { runRetention, type ActiveDeferrals } from "./retention.js";
import { msUntilNextHour, sleep } from "./upstream-timing.js";

const DEFAULT_AUTOMATED_PLUGINS_JSON = JSON.stringify(
  DEFAULT_AUTOMATED_ORIGIN_PLUGINS,
);
/** Errors a background pass logs in full; the saved report holds more of them. */
const LOGGED_ERRORS = 5;

/** "fetch failed" alone does not say what went wrong, its cause does. */
function describeError(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
  const detail = cause?.code ?? cause?.message;
  return detail ? `${error} (${detail})` : String(error);
}

/** Extracts planned branch counts and their timestamp from the saved full plan. */
function extractPlannedBranches(
  last: unknown,
): { plannedBranches: { root: number; child: number }; at: number } | null {
  if (!last || typeof last !== "object") return null;
  const record = last as Record<string, unknown>;
  const at = record.at;
  const pb = record.plannedBranches;
  if (
    typeof at !== "number" ||
    !Number.isFinite(at) ||
    !pb ||
    typeof pb !== "object"
  ) {
    return null;
  }
  const { root, child } = pb as Record<string, unknown>;
  if (
    typeof root !== "number" ||
    !Number.isFinite(root) ||
    typeof child !== "number" ||
    !Number.isFinite(child)
  ) {
    return null;
  }
  return { plannedBranches: { root, child }, at };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    inactivityDays: {
      type: "string",
      label: "Inactivity threshold (days)",
      default: "14",
    },
    childMinDepth: {
      type: "string",
      label: "Minimum child branch depth (root is level 1)",
      default: "3",
    },
    childInactivityHours: {
      type: "string",
      label: "Child branch inactivity threshold (hours; empty uses legacy days or 6)",
      default: "",
    },
    childInactivityDays: {
      type: "string",
      label: "Legacy child branch inactivity threshold (days; used only when hours is empty)",
      default: "",
    },
    errorInactivityHours: {
      type: "string",
      label: "Failed child thread inactivity threshold (hours; empty uses the inactivity threshold in days)",
      default: "",
    },
    keepThreadIds: {
      type: "string",
      label: "Never archive these thread IDs (JSON array)",
      default: "[]",
    },
    detachActiveDescendants: {
      type: "boolean",
      label: "Detach active descendants when supported",
      default: false,
    },
    dryRun: {
      type: "boolean",
      label: "Preview only; never archive, detach, clear files or delete",
      default: true,
    },
    unarchiveGraceMultiplier: {
      type: "string",
      label: "Retention multiplier after unarchive (1-10)",
      default: "2",
    },
    enableArchivedFileCleanup: {
      type: "boolean",
      label: "Clear local thread-storage files of old archived threads",
      default: false,
    },
    clearArchivedFilesAfterDays: {
      type: "string",
      label: "Clear archived thread files after (days)",
      default: "14",
    },
    enableAutomatedExportDelete: {
      type: "boolean",
      label: "Export and delete old archived automated/child threads",
      default: false,
    },
    exportDeleteAfterDays: {
      type: "string",
      label: "Export & delete automated archived threads after (days)",
      default: "30",
    },
    exportDir: {
      type: "string",
      label: "Verified archive export directory (server host path)",
      default: "",
    },
    automatedOriginPluginIds: {
      type: "string",
      label: "Automated origin plugin IDs eligible for export & delete (JSON array)",
      default: DEFAULT_AUTOMATED_PLUGINS_JSON,
    },
    retentionMaxPerRun: {
      type: "string",
      label: "Max archived threads processed per retention pass (1-500)",
      default: "50",
    },
    activeStorageGraceMinutes: {
      type: "string",
      label: "Keep archived thread files modified within (minutes, 1-1440)",
      default: "15",
    },
  });
  let installedAt = await bb.storage.kv.get<number>("installed-at");
  if (
    typeof installedAt !== "number" ||
    !Number.isFinite(installedAt) ||
    installedAt <= 0
  ) {
    installedAt = Date.now();
    await bb.storage.kv.set("installed-at", installedAt);
  }
  const sinceInstallAt = installedAt;
  const resolve = async () => {
    const s = await settings.get();
    const { childInactivityHours, childInactivityDays } = resolveChildThreshold(
      s.childInactivityHours,
      s.childInactivityDays,
    );
    const errorHours = (s.errorInactivityHours ?? "").trim();
    return {
      inactivityDays: parseDays(s.inactivityDays, "inactivityDays"),
      childMinDepth: parseChildMinDepth(s.childMinDepth ?? "3"),
      childInactivityHours,
      ...(childInactivityDays !== undefined ? { childInactivityDays } : {}),
      ...(errorHours
        ? { errorInactivityHours: parseHours(errorHours, "errorInactivityHours") }
        : {}),
      keepThreadIds: parseKeep(s.keepThreadIds),
      sinceInstallAt,
      detachActiveDescendants: s.detachActiveDescendants,
      dryRun: s.dryRun,
      unarchiveGraceMultiplier: parseMultiplier(
        s.unarchiveGraceMultiplier ?? "2",
      ),
      enableArchivedFileCleanup: s.enableArchivedFileCleanup === true,
      clearArchivedFilesAfterDays: parseDays(
        s.clearArchivedFilesAfterDays ?? "14",
        "clearArchivedFilesAfterDays",
      ),
      enableAutomatedExportDelete: s.enableAutomatedExportDelete === true,
      exportDeleteAfterDays: parseDays(
        s.exportDeleteAfterDays ?? "30",
        "exportDeleteAfterDays",
      ),
      exportDir: validateExportDir(s.exportDir ?? ""),
      automatedOriginPluginIds: parseOriginPluginIds(
        s.automatedOriginPluginIds ?? DEFAULT_AUTOMATED_PLUGINS_JSON,
      ),
      retentionMaxPerRun: parseMaxPerRun(s.retentionMaxPerRun ?? "50"),
      activeStorageGraceMinutes: parseGraceMinutes(
        s.activeStorageGraceMinutes ?? "15",
      ),
    };
  };
  // No archive operation is registered until legacy protection is persisted.
  await migratePermanentThreads(bb, (await resolve()).keepThreadIds);

  // Track threads returned from archive so their inactivity and retention windows extend.
  bb.events?.on("thread.unarchived", async ({ thread }) => {
    try {
      const updated = await recordThreadUnarchived(bb, thread.id);
      bb.log?.info(
        `unarchive grace recorded for ${thread.id}: count=${updated.unarchiveCount}`,
      );
    } catch (error) {
      bb.log?.warn(
        `failed to record unarchive grace for ${thread.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  const failures = new FailureJournal(bb);
  bb.events?.on("thread.archived", async ({ thread }) => {
    try {
      await failures.archived(thread);
    } catch (error) {
      bb.log?.error(`archived failure ${thread.id} not recorded: ${describeError(error)}`);
    }
  });

  let running = false;
  const execute = async (options: {
    dryRun?: boolean;
    targetId?: string;
    includeChildren?: boolean;
    listIds?: boolean;
    signal?: AbortSignal;
  }) => {
    if (running)
      throw new Error("An auto-archive operation is already running");
    running = true;
    try {
      const operation = await runOperation(bb, await resolve(), {
        ...options, announce: (branch) => failures.announce(branch),
      });
      const report = summarize(operation);
      const at = Date.now();
      await bb.storage.kv.set("last-sweep", { at, ...report });
      // Prune and passes without children do not plan every branch: their zero
      // would mean "not checked".
      if (options.targetId === undefined && options.includeChildren !== false)
        await bb.storage.kv.set("last-full-plan", {
          at, plannedBranches: report.plannedBranches, held: report.held, heldReasons: report.heldReasons,
        });
      if (options.listIds) {
        const plannedBranchIds: { root: string[]; child: string[] } = { root: [], child: [] };
        for (const action of operation.actions) plannedBranchIds[action.scope ?? "root"].push(action.rootId);
        return { ...report, plannedBranchIds };
      }
      return report;
    } finally {
      running = false;
    }
  };

  const activeDeferrals: ActiveDeferrals = { files: new Set(), deletes: new Set() };
  const executeRetention = async (options: {
    dryRun?: boolean;
    limit?: number;
    signal?: AbortSignal;
  }) => {
    if (running)
      throw new Error("An auto-archive operation is already running");
    running = true;
    try {
      const config = await resolve();
      const report = await runRetention(bb, config, { ...options, activeDeferrals });
      await bb.storage.kv.set("last-retention", { at: Date.now(), ...report });
      return report;
    } finally {
      running = false;
    }
  };

  releasedService(bb, "sweeper", {
    async start(signal) {
      while (!signal.aborted) {
        try {
          const hour = new Date().toISOString().slice(0, 13);
          const includeChildren = await bb.storage.kv.get("last-child-sweep-hour") !== hour;
          const r = await execute({ signal, includeChildren });
          if (includeChildren) await bb.storage.kv.set("last-child-sweep-hour", hour);
          bb.log.info(
            `sweep: ${r.candidateCount} candidates, ${r.archivedRoots} roots and ${r.archivedChildren} child branches archived, dryRun=${r.dryRun}`,
          );
          if (r.heldReasons.threads)
            bb.log.info(
              `sweep: ${r.heldReasons.threads} quiet threads kept: ${r.heldReasons.liveProcess} with a live process, ${r.heldReasons.unsentCommits} with unsent commits, ${r.heldReasons.uncommittedChanges} with uncommitted changes, ${r.heldReasons.notChecked} not checked`,
            );
          if (r.automationsUnavailable !== undefined)
            bb.log.warn(`sweep: nothing archived, automation list unavailable: ${r.automationsUnavailable}`);
        } catch (e) {
          if (!signal.aborted) bb.log.error(describeError(e));
        }
        try {
          const config = await resolve();
          if (
            config.enableArchivedFileCleanup ||
            config.enableAutomatedExportDelete
          ) {
            const ret = await executeRetention({ signal });
            const { fileCleanup, exportDelete } = ret;
            const files = ret.enableArchivedFileCleanup
              ? `${fileCleanup.clearedCount}/${fileCleanup.candidateCount} (${fileCleanup.reclaimedBytes}B), not-removable=${fileCleanup.notRemovable.length}`
              : "off";
            const deleted = ret.enableAutomatedExportDelete
              ? `${exportDelete.deletedCount}/${exportDelete.candidateCount}`
              : "off";
            bb.log.info(
              `retention: files=${files}, deleted=${deleted}, errors=${ret.errors.length}, dryRun=${ret.dryRun}`,
            );
            for (const error of ret.errors.slice(0, LOGGED_ERRORS)) bb.log.warn(`retention: ${error}`);
          }
        } catch (e) {
          if (!signal.aborted) bb.log.error(describeError(e));
        }
        await sleep(msUntilNextHour(), signal);
      }
    },
  });
  const options = {
    "dry-run": {
      type: "boolean" as const,
      description: "Preview only; never change thread links, archive, clear files or delete",
    },
    json: { type: "boolean" as const, description: "Return JSON" },
  };
  /**
   * Runs a command that changes no thread or file. Its caller may give up
   * waiting, for example because of a timeout of its own. That is not a plugin
   * failure.
   */
  const readOnly = async (
    name: string,
    signal: AbortSignal | undefined,
    read: () => Promise<{ exitCode: number; stdout: string }>,
  ) => {
    const startedAt = performance.now();
    try {
      return await read();
    } catch (error) {
      if (!signal?.aborted) throw error;
      const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
      bb.log.info(`${name}: caller disconnected after ${seconds}s`);
      return { exitCode: 130, stderr: "Cancelled because the caller disconnected." };
    }
  };
  /**
   * Only the flag makes a command read-only here. Without it the caller has
   * asked for real actions, so an interruption stays an error even while the
   * dryRun setting turns the command into a preview.
   */
  const previewOrAct = (
    name: string,
    dryRun: boolean | undefined,
    signal: AbortSignal | undefined,
    operate: () => Promise<{ exitCode: number; stdout: string }>,
  ) => (dryRun ? readOnly(`${name} --dry-run`, signal, operate) : operate());
  const permanentCommand = (permanent: boolean) => cliCommand({
    summary: permanent ? "Mark threads as permanent" : "Clear permanent thread protection",
    options: { json: options.json },
    positionals: [{ name: "thread-id", required: true, variadic: true, description: "Thread IDs" }],
    async run(input, ctx) {
      if (running) throw new Error("An auto-archive operation is already running");
      running = true;
      const ids = [...new Set(input.positionals["thread-id"])];
      const updated: string[] = [];
      let current: string | undefined;
      try {
        for (const id of ids) {
          current = id;
          const thread = await bb.sdk.threads.get({ threadId: id, signal: ctx.signal });
          if (thread.id !== id || thread.deletedAt !== null) throw new Error("Thread unavailable");
        }
        for (const id of ids) {
          current = id;
          ctx.signal?.throwIfAborted();
          await bb.sdk.threads.updatePluginMetadata({ threadId: id, set: { permanent }, signal: ctx.signal });
          updated.push(id);
        }
        return { exitCode: 0, stdout: JSON.stringify({ permanent, updated }) };
      } catch {
        return { exitCode: 1, stdout: JSON.stringify({ permanent, updated, failed: current }),
          stderr: "Could not verify or update the requested thread." };
      } finally {
        running = false;
      }
    },
  });
  bb.cli.register(
    defineCli({
      name: "auto-archive",
      summary: "Preview or archive quiet thread trees, mark permanent threads and manage archived retention",
      commands: {
        "permanent set": permanentCommand(true),
        "permanent unset": permanentCommand(false),
        "permanent list": cliCommand({
          summary: "List IDs of unarchived permanent threads",
          options: { json: options.json },
          run: (_input, ctx) => readOnly("permanent list", ctx.signal, async () => {
            const { rows, permanent } = await liveThreadProtection(bb, ctx.signal);
            const ids = [...rows.keys()].filter(id => permanent.has(id)).sort();
            return { exitCode: 0, stdout: JSON.stringify(ids) };
          }),
        }),
        run: cliCommand({
          summary: "Sweep post-install inactive roots and child branches",
          options: {
            ...options,
            "list-ids": {
              type: "boolean",
              description: "Return every planned branch ID (requires --dry-run)",
            },
          },
          async run(input, ctx) {
            if (input.options["list-ids"] && !input.options["dry-run"])
              throw new Error("--list-ids requires --dry-run");
            const dryRun = input.options["dry-run"];
            return previewOrAct("run", dryRun, ctx.signal, async () => {
              const result = await execute({
                listIds: input.options["list-ids"],
                dryRun,
                signal: ctx.signal,
              });
              return { exitCode: 0, stdout: JSON.stringify(result, null, 2) };
            });
          },
        }),
        prune: cliCommand({
          summary:
            "Keep a live thread and prune quiet ancestors; immutable owner links block removal",
          positionals: [
            {
              name: "thread-id",
              description: "Live thread to preserve",
              required: true,
            },
          ],
          options,
          async run(input, ctx) {
            const dryRun = input.options["dry-run"];
            return previewOrAct("prune", dryRun, ctx.signal, async () => {
              const result = await execute({
                targetId: input.positionals["thread-id"],
                dryRun,
                signal: ctx.signal,
              });
              return {
                exitCode: result.blocked.length && !result.actions.length ? 1 : 0,
                stdout: JSON.stringify(result, null, 2),
              };
            });
          },
        }),
        retention: cliCommand({
          summary:
            "Preview or run archived thread-storage cleanup and verified automated export+delete",
          options: {
            ...options,
            limit: {
              type: "string" as const,
              description: "Maximum archived threads to process per category (1-500)",
            },
          },
          async run(input, ctx) {
            const rawLimit = input.options.limit;
            const limit =
              typeof rawLimit === "string" && rawLimit.length > 0
                ? parseMaxPerRun(rawLimit)
                : undefined;
            const dryRun = input.options["dry-run"];
            return previewOrAct("retention", dryRun, ctx.signal, async () => {
              const result = await executeRetention({ dryRun, limit, signal: ctx.signal });
              return {
                exitCode: result.errors.length > 0 ? 1 : 0,
                stdout: JSON.stringify(result, null, 2),
              };
            });
          },
        }),
        failures: cliCommand({
          summary: "List threads that were in error when they were archived, newest first",
          options: {
            limit: {
              type: "string" as const,
              description: `Maximum entries to show (1-${MAX_FAILURES}, default 50)`,
            },
            json: options.json,
          },
          async run(input) {
            const entries = failures.list(parseFailureLimit(input.options.limit));
            const total = failures.count();
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ total, failures: entries }, null, 2)
                : entries.length
                  ? entries.map(describeFailure).join("\n")
                  : "No thread was in error when it was archived.",
            };
          },
        }),
        status: cliCommand({
          summary: "Show settings, install boundary and last results",
          options: { json: options.json },
          run: (_input, ctx) => readOnly("status", ctx.signal, async () => {
            const config = await resolve();
            const exclusions = await exclusionStatus(bb, config, ctx.signal);
            const last = await bb.storage.kv.get("last-sweep");
            const lastRetention = await bb.storage.kv.get("last-retention");
            const lastFullPlan = await bb.storage.kv.get<{ held?: unknown; heldReasons?: unknown }>("last-full-plan");
            const lastPlan = extractPlannedBranches(lastFullPlan);
            let archivedFailures: number | null = null;
            try {
              archivedFailures = failures.count();
            } catch (error) {
              bb.log?.warn(`status: archived failures not read: ${describeError(error)}`);
            }
            const report = {
              config,
              exclusions,
              plannedBranches: lastPlan ? lastPlan.plannedBranches : null,
              plannedBranchesAt: lastPlan ? lastPlan.at : null,
              // Checked on the threads' machines by that sweep, not by this command.
              ...(lastPlan ? { held: lastFullPlan?.held, heldReasons: lastFullPlan?.heldReasons } : {}),
              ...(lastPlan
                ? {}
                : {
                    plannedBranchesNote:
                      "No completed full sweep yet; run `bb auto-archive run --dry-run` for a live plan.",
                  }),
              last,
              lastRetention,
              archivedFailures,
            };
            return { exitCode: 0, stdout: JSON.stringify(report, null, 2) };
          }),
        }),
      },
    }),
  );
}
