import { copy } from "../copy.js";
import { attentionFingerprint, health } from "../lib/operations.js";
import { createDiscovery, readDefinition, definitionSchema, discoverySchema } from "./discovery";
import { composeRequestSchema, hostRequest } from "./compose";
import { readRunResult, runResultSchema } from "./run-result";
import { refreshBbCatalog } from "./bb-refresh.js";
import { manageBbCatalog } from "./bb-management.js";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { promisify } from "node:util";
import { z } from "zod";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { Db } from "./data.js";
import { createAuditJournal } from "./audit.js";
import { auditAppendSchema, auditListInputSchema, auditListSchema, auditRecordSchema } from "./audit-types.js";
import {
  catalogSnapshotSchema,
  catalogEntrySchema,
  catalogRunSchema,
  catalogSourceStatusSchema,
  catalogListSchema,
  catalogDetailInputSchema,
  catalogDetailSchema,
} from "./catalog-types.js";

export const MAX_RUNS_PER_TASK = 500;
const parentStatusSchema = z.enum(["ok", "missing", "archived", "unavailable"]);
export type ParentStatus = z.infer<typeof parentStatusSchema>;
export const catalogMigration = `
CREATE TABLE automation_catalog_sources (id TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE automation_catalog_tasks (key TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES automation_catalog_sources(id), missing INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
CREATE INDEX automation_catalog_tasks_source ON automation_catalog_tasks(source_id);
CREATE TABLE automation_catalog_runs (task_key TEXT NOT NULL REFERENCES automation_catalog_tasks(key), id TEXT NOT NULL, started_at INTEGER, evidence TEXT NOT NULL DEFAULT 'execution', sort_at INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, PRIMARY KEY(task_key, id));
CREATE INDEX automation_catalog_runs_sort ON automation_catalog_runs(task_key, sort_at DESC, id DESC);
CREATE INDEX automation_catalog_runs_evidence_sort ON automation_catalog_runs(task_key, evidence, sort_at DESC, id DESC);
`;
/** Lets a source find its task by the scheduler ID without reading every stored task. */
export const catalogTaskIdIndex =
  "CREATE INDEX IF NOT EXISTS automation_catalog_tasks_source_id ON automation_catalog_tasks(source_id, json_extract(data, '$.id'), missing)";
const LAST_RUN_SUBQUERY = `CASE
  WHEN json_extract(automation_catalog_tasks.data, '$.executionId') IS NOT NULL THEN (
    SELECT data FROM automation_catalog_runs
    WHERE task_key = automation_catalog_tasks.key
      AND id = json_extract(automation_catalog_tasks.data, '$.executionId')
      AND evidence = 'execution'
    LIMIT 1
  )
  ELSE (
    SELECT data FROM automation_catalog_runs
    WHERE task_key = automation_catalog_tasks.key
      AND evidence = 'execution'
    ORDER BY sort_at DESC, id DESC
    LIMIT 1
  )
END`;
/** Prepares the retention queries once; the result prunes one task per call. */
function createRunPruner(db: Db, maxRunsPerTask: number) {
  const overflow = db.prepare(
    "SELECT 1 FROM automation_catalog_runs WHERE task_key = ? ORDER BY sort_at DESC, id DESC LIMIT 1 OFFSET ?",
  );
  const latestExecution = db.prepare(
    "SELECT id FROM automation_catalog_runs WHERE task_key = ? AND evidence = 'execution' ORDER BY sort_at DESC, id DESC LIMIT 1",
  );
  const remove = db.prepare(
    `DELETE FROM automation_catalog_runs
     WHERE task_key = ?
       AND id NOT IN (
         SELECT id FROM automation_catalog_runs
         WHERE task_key = ?
         ORDER BY sort_at DESC, id DESC
         LIMIT ?
       )
       AND (? IS NULL OR id <> ?)
       AND (? IS NULL OR id <> ?)`,
  );
  return (key: string, executionId: string | null): number => {
    if (!overflow.get(key, maxRunsPerTask)) return 0;
    const latest = (latestExecution.get(key) as { id: string } | undefined)?.id ?? null;
    return remove.run(key, key, maxRunsPerTask, executionId, executionId, latest, latest).changes;
  };
}
export function migrateCatalogRunsIndex(
  db: Db,
  maxRunsPerTask = MAX_RUNS_PER_TASK,
): boolean {
  const columns = new Set(
    (
      db
        .prepare("PRAGMA table_info(automation_catalog_runs)")
        .all() as Array<{ name: string }>
    ).map((column) => column.name),
  );
  let altered = false;
  if (!columns.has("evidence")) {
    db.exec(
      "ALTER TABLE automation_catalog_runs ADD COLUMN evidence TEXT NOT NULL DEFAULT 'execution'",
    );
    altered = true;
  }
  if (!columns.has("sort_at")) {
    db.exec(
      "ALTER TABLE automation_catalog_runs ADD COLUMN sort_at INTEGER NOT NULL DEFAULT 0",
    );
    altered = true;
  }
  if (altered) {
    db.exec(
      "UPDATE automation_catalog_runs SET evidence = COALESCE(json_extract(data, '$.evidence'), 'execution'), sort_at = COALESCE(started_at, json_extract(data, '$.finishedAt'), json_extract(data, '$.observedAt'), 0)",
    );
  }
  db.exec("DROP INDEX IF EXISTS automation_catalog_runs_time");
  db.exec(
    "CREATE INDEX IF NOT EXISTS automation_catalog_runs_sort ON automation_catalog_runs(task_key, sort_at DESC, id DESC)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS automation_catalog_runs_evidence_sort ON automation_catalog_runs(task_key, evidence, sort_at DESC, id DESC)",
  );
  const overflowing = db
    .prepare(
      "SELECT task_key FROM automation_catalog_runs GROUP BY task_key HAVING count(*) > ?",
    )
    .all(maxRunsPerTask) as Array<{ task_key: string }>;
  const prune = createRunPruner(db, maxRunsPerTask);
  let pruned = false;
  for (const { task_key } of overflowing) {
    const row = db
      .prepare(
        "SELECT json_extract(data, '$.executionId') AS execution_id FROM automation_catalog_tasks WHERE key = ?",
      )
      .get(task_key) as { execution_id: string | null } | undefined;
    if (prune(task_key, row?.execution_id ?? null) > 0) {
      pruned = true;
    }
  }
  return altered || pruned;
}
const stored = z.object({ data: z.string() });
const storedMissing = z.object({ missing: z.number() });
const storedLastRun = z.object({ last_run: z.string().nullable() });
const FINISHED = new Set(["succeeded", "failed", "cancelled", "skipped"]);
const execFileAsync = promisify(execFile);
function envNodeEntrypoint(path: string) {
  try {
    const fd = openSync(path, "r");
    try {
      const head = Buffer.alloc(256);
      const length = readSync(fd, head, 0, head.length, 0);
      return /^#![^\n]*\bnode\b/.test(head.subarray(0, length).toString("latin1"));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}
function decode<T>(row: unknown, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(stored.parse(row).data));
}
function taskKey(source: string, host: string, id: string) {
  return (
    "ext_" +
    createHash("sha256")
      .update(JSON.stringify([source, host, id]))
      .digest("hex")
      .slice(0, 40)
  );
}
function sameLocalServer(configured?: string, actual?: string) {
  if (!configured || !actual) return false;
  try {
    const expected = new URL(actual);
    const selected = new URL(configured);
    const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
    return loopback.has(expected.hostname) && loopback.has(selected.hostname)
      && expected.protocol === selected.protocol && expected.port === selected.port
      && expected.pathname === selected.pathname && !selected.username && !selected.password
      && !selected.search && !selected.hash;
  } catch { return false; }
}
/** A source without taskIds shows all its tasks; an explicit list shows only its members. */
function taskSelection(taskIds: readonly string[] | null | undefined) {
  if (taskIds == null) return () => true;
  const selected = new Set(taskIds);
  return (id: string) => selected.has(id);
}
export function createCatalog(db: Db, options?: { maxRunsPerTask?: number }) {
  const maxRunsPerTask = options?.maxRunsPerTask ?? MAX_RUNS_PER_TASK;
  function decodeTaskRow(row: unknown) {
    return {
      ...decode(row, catalogEntrySchema),
      missing: storedMissing.parse(row).missing === 1,
      lastRun: (() => {
        const raw = storedLastRun.parse(row).last_run;
        return raw === null
          ? null
          : catalogRunSchema.parse(JSON.parse(raw));
      })(),
    };
  }
  function source(id: string) {
    return decode(
      db
        .prepare("SELECT data FROM automation_catalog_sources WHERE id = ?")
        .get(id),
      catalogSourceStatusSchema,
    );
  }
  function entry(key: string) {
    const row = db
      .prepare(
        "SELECT data, missing FROM automation_catalog_tasks WHERE key = ?",
      )
      .get(key);
    if (!row) throw new Error("External automation not found");
    return {
      ...decode(row, catalogEntrySchema),
      missing: storedMissing.parse(row).missing === 1,
    };
  }
  return {
    setSourceArchived(id: string, checkedAt: number, archived: boolean) {
      return db.transaction(() => {
        const current = source(id);
        if (current.checkedAt !== checkedAt) throw new Error("Catalog source changed; read its current status");
        if (archived === (current.archivedAt !== undefined)) return { ok: true as const };
        const now = Date.now();
        if (archived && current.managedHere) throw new Error("A managed BB source cannot be archived");
        if (archived && now - current.checkedAt <= current.staleAfterMs)
          throw new Error("A fresh catalog source cannot be archived");
        const status = { ...current, archivedAt: archived ? now : undefined };
        db.prepare("UPDATE automation_catalog_sources SET data = ? WHERE id = ?").run(JSON.stringify(status), id);
        return { ok: true as const };
      })();
    },
    review(key: string, fingerprint: string, note: string | null) {
      return db.transaction(() => {
        const detail = this.detail({ key });
        const task = detail.task;
        if (fingerprint !== attentionFingerprint(task)) throw new Error(copy.ru.server.stateChanged);
        if (note !== null && !health(copy.ru, { ...task, review: null }, detail.source).attention)
          throw new Error(copy.ru.server.nothingToReview);
        db.prepare("UPDATE automation_catalog_tasks SET data = ? WHERE key = ?").run(
          JSON.stringify({ ...entry(key), review: note === null ? null : { fingerprint, note, at: Date.now() } }), key);
        return { ok: true as const };
      })();
    },
    setBbState(key: string, state: "active" | "paused") {
      const task = entry(key);
      if (!source(task.sourceId).managedHere || task.scheduler !== "bb" || task.missing)
        throw new Error("Only current BB automations can be updated");
      db.prepare("UPDATE automation_catalog_tasks SET data = ? WHERE key = ?").run(
        JSON.stringify({ ...task, state, nextRunAt: state === "paused" ? null : task.nextRunAt, observedAt: Date.now() }), key,
      );
    },
    remove(key: string) {
      return db.transaction(() => {
        entry(key);
        db.prepare("DELETE FROM automation_catalog_runs WHERE task_key = ?").run(key);
        db.prepare("DELETE FROM automation_catalog_tasks WHERE key = ?").run(key);
        return { ok: true as const };
      })();
    },
    forgetMissing(key: string) {
      return db.transaction(() => {
        const task = entry(key);
        if (!task.missing) throw new Error("Only missing catalog entries can be removed");
        db.prepare("DELETE FROM automation_catalog_runs WHERE task_key = ?").run(key);
        db.prepare("DELETE FROM automation_catalog_tasks WHERE key = ? AND missing = 1").run(key);
        return { ok: true as const };
      })();
    },
    entry,
    recordedRun(key: string, runId: string) {
      const row = db.prepare("SELECT data FROM automation_catalog_runs WHERE task_key = ? AND id = ?").get(key, runId);
      if (!row) throw new Error(copy.ru.server.runNotFound);
      return decode(row, catalogRunSchema);
    },
    publish(input: unknown, localBbServerUrl?: string) {
      const snapshot = catalogSnapshotSchema.parse(input);
      const managedHere = sameLocalServer(snapshot.source.bbServerUrl, localBbServerUrl);
      if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > 4_000_000)
        throw new Error("Snapshot exceeds 4 MB");
      return db.transaction(() => {
        // A snapshot holds thousands of runs: prepare each query once.
        const taskById = db.prepare("SELECT key FROM automation_catalog_tasks WHERE source_id = ? AND json_extract(data, '$.id') = ? ORDER BY missing ASC LIMIT 1");
        const resolved = new Map<string, string>();
        const identityKey = (host: string, id: string) => {
          const identity = snapshot.source.bbServerUrl ? id : JSON.stringify([host, id]);
          const cached = resolved.get(identity);
          if (cached) return cached;
          if (snapshot.source.bbServerUrl) {
            const existing = taskById.get(snapshot.source.id, id) as { key: string } | undefined;
            if (existing) {
              resolved.set(identity, existing.key);
              return existing.key;
            }
          }
          const key = taskKey(snapshot.source.id, host, id);
          resolved.set(identity, key);
          return key;
        };
        const previous = db
          .prepare("SELECT data FROM automation_catalog_sources WHERE id = ?")
          .get(snapshot.source.id);
        const old = previous
          ? decode(previous, catalogSourceStatusSchema)
          : null;
        if (old && snapshot.observedAt < old.checkedAt)
          throw new Error("Snapshot is older than stored data");
        const keys = new Set(
          snapshot.tasks.map((task) =>
            identityKey(task.host, task.id),
          ),
        );
        if (keys.size !== snapshot.tasks.length)
          throw new Error("Duplicate task identity");
        for (const run of snapshot.runs) {
          if (!keys.has(identityKey(run.host, run.taskId)))
            throw new Error("Run references a missing task");
        }
        const { bbServerUrl: _bbServerUrl, ...publicSource } = snapshot.source;
        const status = {
          ...publicSource,
          archivedAt: old?.checkedAt === snapshot.observedAt ? old.archivedAt : undefined,
          managedHere: snapshot.error === null ? managedHere : (old?.managedHere ?? managedHere),
          taskIds:
            snapshot.error === null ? snapshot.source.taskIds : old?.taskIds,
          checkedAt: snapshot.observedAt,
          lastSuccessAt:
            snapshot.error === null
              ? snapshot.observedAt
              : (old?.lastSuccessAt ?? null),
          error: snapshot.error,
        };
        db.prepare(
          "INSERT INTO automation_catalog_sources VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at, data=excluded.data",
        ).run(status.id, status.checkedAt, JSON.stringify(status));
        if (snapshot.error !== null) return { ok: true as const };
        db.prepare(
          "UPDATE automation_catalog_tasks SET missing = 1 WHERE source_id = ? AND missing = 0",
        ).run(status.id);
        const storedTask = db.prepare("SELECT data FROM automation_catalog_tasks WHERE key = ?");
        const writeTask = db.prepare(
          "INSERT INTO automation_catalog_tasks VALUES (?, ?, 0, ?) ON CONFLICT(key) DO UPDATE SET missing=0, data=excluded.data",
        );
        const executionIdByKey = new Map<string, string | null>();
        const executionChanged = new Set<string>();
        for (const task of snapshot.tasks) {
          const key = identityKey(task.host, task.id);
          executionIdByKey.set(key, task.executionId ?? null);
          const previousRow = storedTask.get(key);
          const previousTask = previousRow ? decode(previousRow, catalogEntrySchema) : null;
          const review = previousTask ? previousTask.review : null;
          if ((previousTask?.executionId ?? null) !== (task.executionId ?? null)) executionChanged.add(key);
          const value = {
            ...task,
            review,
            key,
            sourceId: status.id,
            observedAt: snapshot.observedAt,
            missing: false,
          };
          writeTask.run(key, status.id, JSON.stringify(value));
        }
        const storedRun = db.prepare(
          "SELECT data FROM automation_catalog_runs WHERE task_key = ? AND id = ?",
        );
        const writeRun = db.prepare(
          "INSERT INTO automation_catalog_runs (task_key, id, started_at, evidence, sort_at, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(task_key,id) DO UPDATE SET started_at=excluded.started_at, evidence=excluded.evidence, sort_at=excluded.sort_at, data=excluded.data",
        );
        const pruneTasks = new Set<string>();
        for (const run of snapshot.runs) {
          const key = identityKey(run.host, run.taskId);
          const data = JSON.stringify(run);
          const previousRun = storedRun.get(key, run.id) as { data: string } | undefined;
          // The other columns derive from the data, so an equal text is an equal row.
          // Unwritten runs leave retention as it was, unless the protected execution changed.
          if (previousRun?.data === data) {
            if (executionChanged.has(key)) pruneTasks.add(key);
            continue;
          }
          if (previousRun && ["queued", "running"].includes(run.status) &&
            FINISHED.has((JSON.parse(previousRun.data) as { status: string }).status)) continue;
          const sortAt = run.startedAt ?? run.finishedAt ?? run.observedAt ?? 0;
          writeRun.run(key, run.id, run.startedAt, run.evidence, sortAt, data);
          pruneTasks.add(key);
        }
        if (pruneTasks.size) {
          const prune = createRunPruner(db, maxRunsPerTask);
          for (const key of pruneTasks) prune(key, executionIdByKey.get(key) ?? null);
        }
        // Once the observed incident changes, an old review must never revive.
        const reviewedRows = db
          .prepare(
            `SELECT json_extract(data, '$.id') AS task_id, data, missing, ${LAST_RUN_SUBQUERY} AS last_run
             FROM automation_catalog_tasks
             WHERE source_id = ?
               AND json_extract(data, '$.review') IS NOT NULL`,
          )
          .all(status.id) as Array<{ task_id: string }>;
        const isSelected = taskSelection(status.taskIds);
        for (const row of reviewedRows) {
          if (!isSelected(row.task_id)) continue;
          const task = decodeTaskRow(row);
          if (task.review && task.review.fingerprint !== attentionFingerprint(task)) {
            db.prepare("UPDATE automation_catalog_tasks SET data = ? WHERE key = ?").run(
              JSON.stringify({ ...entry(task.key), review: null }), task.key);
          }
        }
        return { ok: true as const };
      })();
    },
    list() {
      const sources = db
        .prepare("SELECT data FROM automation_catalog_sources ORDER BY id")
        .all()
        .map((row) => decode(row, catalogSourceStatusSchema));
      // Build each selection once: expanding taskIds in SQL repeats per task row.
      const selections = new Map(
        sources.map((item) => [item.id, taskSelection(item.taskIds)]),
      );
      const keys = (
        db
          .prepare("SELECT key, source_id, json_extract(data, '$.id') AS task_id FROM automation_catalog_tasks ORDER BY key")
          .all() as Array<{ key: string; source_id: string; task_id: string }>
      ).filter((row) => selections.get(row.source_id)?.(row.task_id) ?? false);
      // Look for the last run of the shown tasks only.
      const shown = db.prepare(
        `SELECT data, missing, ${LAST_RUN_SUBQUERY} AS last_run FROM automation_catalog_tasks WHERE key = ?`,
      );
      const tasks = keys.map(({ key }) => {
        const row = shown.get(key) as { data: string; missing: number; last_run: string | null };
        return {
          ...JSON.parse(row.data),
          missing: row.missing === 1,
          lastRun: row.last_run === null ? null : JSON.parse(row.last_run),
        };
      });
      // The schema checks every stored task and run here, once.
      return catalogListSchema.parse({ tasks, sources });
    },
    detail(input: z.input<typeof catalogDetailInputSchema>) {
      const { key, offset, limit } = catalogDetailInputSchema.parse(input);
      const task = entry(key);
      const runs = db
        .prepare(
          "SELECT data FROM automation_catalog_runs WHERE task_key = ? ORDER BY sort_at DESC, id DESC LIMIT ? OFFSET ?",
        )
        .all(key, limit, offset)
        .map((row) => decode(row, catalogRunSchema));
      const { total } = z
        .object({ total: z.number() })
        .parse(
          db
            .prepare(
              "SELECT count(*) AS total FROM automation_catalog_runs WHERE task_key = ?",
            )
            .get(key),
        );
      const latest = task.executionId
        ? db
            .prepare(
              "SELECT data FROM automation_catalog_runs WHERE task_key = ? AND id = ? AND evidence = 'execution' LIMIT 1",
            )
            .get(key, task.executionId)
        : db
            .prepare(
              "SELECT data FROM automation_catalog_runs WHERE task_key = ? AND evidence = 'execution' ORDER BY sort_at DESC, id DESC LIMIT 1",
            )
            .get(key);
      return catalogDetailSchema.parse({
        task: {
          ...task,
          lastRun: latest ? decode(latest, catalogRunSchema) : null,
        },
        source: source(task.sourceId),
        runs,
        total,
      });
    },
  };
}

export const catalogRpcContract = defineRpcContract({
  catalog_audit_append: { input: auditAppendSchema, output: auditRecordSchema },
  catalog_audit_list: { input: auditListInputSchema, output: auditListSchema },
  catalog_search: {
    input: z.object({ query: z.string().trim().min(2).max(2000) }).strict(),
    output: discoverySchema,
  },
  catalog_definition: {
    input: z.object({ key: z.string().min(1).max(300) }).strict(),
    output: definitionSchema,
  },
  catalog_review: {
    input: z.object({ key: z.string().min(1).max(300), fingerprint: z.string().max(2000), note: z.string().trim().min(1).max(1000).nullable() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  catalog_run_result: {
    input: z.object({ key: z.string().min(1).max(300), runId: z.string().min(1).max(300) }).strict(),
    output: runResultSchema,
  },
  catalog_refresh: {
    input: z.null(),
    output: z.object({ refreshed: z.array(z.string()), deferred: z.array(z.string()) }),
  },
  catalog_forget_missing: {
    input: z.object({ key: z.string().min(1) }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  catalog_set_source_archived: {
    input: z.object({ sourceId: z.string().trim().min(1).max(300), checkedAt: z.number().int().nonnegative(), archived: z.boolean() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  catalog_manage_bb: {
    input: z.object({ key: z.string().min(1), action: z.enum(["pause", "resume", "delete"]) }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  catalog_compose: {
    input: z.object({ request: composeRequestSchema, title: z.string().trim().min(1).max(200), parentThreadId: z.string().min(1), taskKey: z.string().min(1).optional() }).strict(),
    output: z.object({ threadId: z.string() }),
  },
  catalog_compose_context: {
    input: z.object({ taskKey: z.string().min(1).optional() }).strict(),
    output: z.object({ parentThreadId: z.string(), parentTitle: z.string(), projectId: z.string() }),
  },
  // The status alone: the answer never carries the thread's id or title.
  catalog_parent_status: {
    input: z.null(),
    output: z.object({ status: parentStatusSchema }),
  },
  catalog_display_names: {
    input: z.null(),
    output: z.object({ hosts: z.array(z.object({ id: z.string(), name: z.string() })),
      projects: z.array(z.object({ id: z.string(), name: z.string() })) }),
  },
  catalog_list: { input: z.null(), output: catalogListSchema },
  catalog_detail: {
    input: catalogDetailInputSchema,
    output: catalogDetailSchema,
  },
  catalog_publish: {
    input: catalogSnapshotSchema,
    output: z.object({ ok: z.literal(true) }),
  },
});
export function registerCatalog(bb: BbPluginApi, db: Db) {
  const catalog = createCatalog(db);
  const audits = createAuditJournal(db, key => catalog.entry(key));
  const settings = bb.settings.define({
    parentThreadId: { type: "string", label: "Родительский тред каталога", description: "Тред BB, под которым группируются обсуждения автоматизаций. Его проект используется по умолчанию для новых и внешних автоматизаций.", default: "" },
  });
  // One reading of the parent for both the advance warning and the launch check.
  async function inspectParent() {
    const { parentThreadId } = await settings.get();
    if (!parentThreadId.trim()) return { status: "missing", configured: false } as const;
    try {
      const parent = await bb.sdk.threads.get({ threadId: parentThreadId });
      if (parent.deletedAt != null) return { status: "missing", configured: true } as const;
      if (parent.archivedAt !== null) return { status: "archived" } as const;
      return { status: "ok", parent } as const;
    } catch (cause) {
      if ((cause as { status?: unknown } | null)?.status === 404) return { status: "missing", configured: true } as const;
      return { status: "unavailable", cause } as const;
    }
  }
  settings.onChange(() => bb.realtime.publish("automation-catalog", { parent: true }));
  for (const event of ["thread.archived", "thread.unarchived", "thread.deleted"] as const) {
    bb.events.on(event, async ({ thread }) => {
      if (thread.id === (await settings.get()).parentThreadId) bb.realtime.publish("automation-catalog", { parent: true });
    });
  }
  async function composeContext(taskKey?: string) {
    const state = await inspectParent();
    if (state.status === "unavailable") throw state.cause;
    if (state.status === "archived") throw new Error(copy.ru.server.parentArchived);
    if (state.status === "missing") throw new Error(state.configured
      ? copy.ru.server.parentNotFound
      : copy.ru.server.parentUnset);
    const { parent } = state;
    const detail = taskKey ? catalog.detail({ key: taskKey, offset: 0, limit: 1 }) : null;
    if (detail?.task.missing) throw new Error(copy.ru.server.automationRemoved);
    return { parentThreadId: parent.id, parentTitle: parent.title ?? "", projectId: detail?.source.managedHere && detail.task.projectId ? detail.task.projectId : parent.projectId };
  }
  async function bbCli(...args: string[]) {
    const serverUrl = bb.server.loopbackBaseUrl;
    const cli = process.env.BB_CLI?.trim()
      || (process.env.BB_CLI_DIR ? `${process.env.BB_CLI_DIR}/bb` : "bb");
    // The host may run plugins with a stripped PATH (no node): a
    // `#!/usr/bin/env node` entrypoint cannot resolve its interpreter,
    // so run it through the current runtime instead.
    const viaRuntime = cli !== "bb" && envNodeEntrypoint(cli);
    const { stdout } = await execFileAsync(
      viaRuntime ? process.execPath : cli,
      [...(viaRuntime ? [cli] : []), ...args, "--json"],
      {
        env: {
          ...process.env,
          ...(viaRuntime ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
          BB_SERVER_URL: serverUrl,
        },
        timeout: 15000,
        maxBuffer: args.includes("--output") ? 8 * 1024 * 1024 : 1024 * 1024,
      },
    );
    return JSON.parse(stdout) as Record<string, unknown>;
  }
  const discovery = createDiscovery(catalog, bbCli);
  bb.onDispose(() => discovery.clear());
  bb.rpc.register(catalogRpcContract, {
    catalog_audit_append: input => {
      const record = audits.append(input);
      bb.realtime.publish("automation-catalog", { key: input.key });
      return record;
    },
    catalog_audit_list: input => audits.list(input),
    catalog_set_source_archived: ({ sourceId, checkedAt, archived }) => {
      const result = catalog.setSourceArchived(sourceId, checkedAt, archived);
      bb.realtime.publish("automation-catalog", { sourceId });
      return result;
    },
    catalog_search: ({ query }) => discovery.search(query),
    catalog_definition: ({ key }) => readDefinition(catalog, bbCli, key),
    catalog_review: ({ key, fingerprint, note }) => {
      const result = db.transaction(() => {
        const result = catalog.review(key, fingerprint, note);
        audits.append({ key, idempotencyKey: randomUUID(), outcome: note === null ? "not-run" : "partial", decision: "undecided",
          summary: note === null ? copy.ru.journal.reviewUndone : copy.ru.journal.reviewDone,
          checks: note ?? copy.ru.journal.reviewUndoneChecks,
          changes: note === null ? copy.ru.journal.reviewUndoneChanges : copy.ru.journal.reviewDoneChanges,
          evidence: [fingerprint],
        }, note === null ? "action" : "audit");
        return result;
      })();
      bb.realtime.publish("automation-catalog", { key });
      return result;
    },
    catalog_run_result: ({ key, runId }) => readRunResult(catalog, bbCli, key, runId),
    catalog_refresh: async () => {
      const result = await refreshBbCatalog(catalog, bbCli, bb.server.loopbackBaseUrl);
      discovery.clear();
      for (const sourceId of result.refreshed) bb.realtime.publish("automation-catalog", { sourceId });
      return result;
    },
    catalog_forget_missing: ({ key }) => {
      const result = db.transaction(() => {
        audits.append({ key, idempotencyKey: randomUUID(), outcome: "not-run", decision: "delete",
          summary: copy.ru.journal.forgotten, checks: copy.ru.journal.forgottenChecks,
          changes: copy.ru.journal.forgottenChanges,
        }, "action");
        return catalog.forgetMissing(key);
      })();
      bb.realtime.publish("automation-catalog", { key });
      return result;
    },
    catalog_manage_bb: async ({ key, action }) => {
      const sourceId = catalog.entry(key).sourceId;
      const result = await manageBbCatalog(catalog, bbCli, key, action, () => {
        audits.append({ key, idempotencyKey: randomUUID(),
          outcome: "not-run", decision: action === "pause" ? "disable" : action === "delete" ? "delete" : "keep",
          summary: action === "pause" ? copy.ru.journal.paused : action === "delete" ? copy.ru.journal.deleted : copy.ru.journal.resumed,
          checks: copy.ru.journal.managedChecks,
          changes: copy.ru.journal[`${action}Change`], evidence: [`BB automation ${action}: ${key}`],
        }, "action");
      });
      bb.realtime.publish("automation-catalog", { sourceId });
      return result;
    },
    catalog_compose_context: ({ taskKey }) => composeContext(taskKey),
    catalog_parent_status: async () => ({ status: (await inspectParent()).status }),
    catalog_compose: async ({ request, title, parentThreadId, taskKey }) => {
      const context = await composeContext(taskKey);
      if (context.parentThreadId !== parentThreadId) throw new Error(copy.ru.server.parentChanged);
      const thread = await bb.sdk.threads.spawn({
        ...hostRequest(request),
        title,
        parentThreadId: context.parentThreadId,
        pluginMetadata: { kind: "automation-discussion", taskKey: taskKey ?? null },
      });
      return { threadId: thread.id };
    },
    catalog_display_names: async () => {
      const [hosts, projects] = await Promise.allSettled([
        bb.sdk.hosts.list({ signal: AbortSignal.timeout(5000) }),
        bb.sdk.projects.list({ includePersonal: true, signal: AbortSignal.timeout(5000) }),
      ]);
      return {
        hosts: hosts.status === "fulfilled" ? hosts.value.map(({id, name}) => ({id, name})) : [],
        projects: projects.status === "fulfilled" ? projects.value.map(({id, name}) => ({id, name})) : [],
      };
    },
    catalog_list: () => catalog.list(),
    catalog_detail: (input) => catalog.detail(input),
    catalog_publish: (input) => {
      const result = catalog.publish(input, bb.server.loopbackBaseUrl);
      discovery.clear();
      bb.realtime.publish("automation-catalog", { sourceId: input.source.id });
      return result;
    },
  });
  return catalog;
}
