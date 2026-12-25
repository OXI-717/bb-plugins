import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { copy } from "../copy";
import { attentionFingerprint, health } from "../lib/operations";
import { afterEach, describe, expect, it } from "vitest";
import { catalogMigration } from "./catalog.js";
import { createCatalog } from "./catalog.js";

const databases: Database.Database[] = [];
describe("durable incident review", () => {
  it("retires review after recovery even when a later failure has the same fingerprint", () => {
    const { catalog } = setup();
    const bad = { ...snapshot(), runs: [] }; bad.tasks[0].state = "failed";
    catalog.publish(bad);
    const task = catalog.list().tasks[0];
    catalog.review(task.key, attentionFingerprint(task), "Checked");
    catalog.publish({ ...bad, observedAt: 2000, tasks: [{ ...bad.tasks[0], state: "active" }] });
    expect(catalog.list().tasks[0].review).toBeNull();
    catalog.publish({ ...bad, observedAt: 3000 });
    expect(health(copy.ru, catalog.list().tasks[0]).attention).toBe(true);
  });
  it("survives refresh, rejects stale clicks and exposes the next failure", () => {
    const { catalog } = setup();
    const first = snapshot(Date.now()); first.runs[0].status = "failed";
    catalog.publish(first);
    const task = catalog.list().tasks[0];
    catalog.review(task.key, attentionFingerprint(task), "Checked: no action needed");
    catalog.publish({ ...first, observedAt: first.observedAt + 1 });
    expect(health(copy.ru, catalog.list().tasks[0]).attention).toBe(false);
    expect(catalog.detail({ key: task.key }).task.review?.note).toBe("Checked: no action needed");
    catalog.publish({ ...first, observedAt: first.observedAt + 2, runs: [{ ...first.runs[0], id: "run-2", startedAt: 300, finishedAt: 400 }] });
    expect(health(copy.ru, catalog.list().tasks[0]).attention).toBe(true);
    expect(() => catalog.review(task.key, attentionFingerprint(task), "Stale click")).toThrow("Состояние изменилось");
    expect(catalog.detail({ key: task.key }).total).toBe(2);
  });
  it("can undo review and refuses to mark a healthy task", () => {
    const { catalog } = setup(); catalog.publish(snapshot());
    let task = catalog.list().tasks[0];
    expect(() => catalog.review(task.key, attentionFingerprint(task), "Not a failure")).toThrow();
    const bad = snapshot(2000); bad.runs[0].status = "failed"; catalog.publish(bad); task = catalog.list().tasks[0];
    catalog.review(task.key, attentionFingerprint(task), "Checked");
    catalog.review(task.key, attentionFingerprint(task), null);
    expect(health(copy.ru, catalog.list().tasks[0]).attention).toBe(true);
  });
});
function setup() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(catalogMigration);
  return { db, catalog: createCatalog(db) };
}
function snapshot(observedAt = 1000) {
  return {
    source: { id: "test", name: "Team server", staleAfterMs: 3600000 },
    observedAt,
    error: null,
    tasks: [
      {
        id: "daily",
        name: "Daily summary",
        host: "worker-example",
        scope: "team",
        owner: "operator",
        team: "Example Team",
        projectId: null,
        scheduler: "systemd",
        executor: "Python",
        schedule: "0 9 * * * Europe/Moscow",
        state: "active",
        description: "Summary",
        history: "available",
        url: null,
      },
    ],
    runs: [
      {
        taskId: "daily",
        host: "worker-example",
        id: "run-1",
        status: "succeeded",
        startedAt: 100,
        finishedAt: 200,
        summary: "Done",
        exitCode: 0,
      },
    ],
  };
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

describe("external catalog", () => {
  it("updates a display label without changing external identity or losing runs", () => {
    const { catalog } = setup();
    catalog.publish(snapshot());
    const key = catalog.list().tasks[0].key;
    const next = snapshot(2000);
    catalog.publish({ ...next, tasks: next.tasks.map(t => ({ ...t, hostLabel: "team-worker-example" })), runs: [] });
    expect(catalog.list().tasks).toHaveLength(1);
    expect(catalog.list().tasks[0]).toMatchObject({ key, host: "worker-example", hostLabel: "team-worker-example" });
    expect(catalog.detail({ key }).total).toBe(1);
  });
  it("keeps a BB task identity and history when its host label changes", () => {
    const { catalog } = setup();
    const first = { ...snapshot(), source: { ...snapshot().source, id: "bb-local", bbServerUrl: "http://127.0.0.1:38886" } };
    first.tasks[0].scheduler = "bb";
    catalog.publish(first, "http://127.0.0.1:38886");
    const key = catalog.list().tasks[0].key;
    const next = { ...snapshot(2000), source: first.source, tasks: [{ ...first.tasks[0], host: "renamed-host" }], runs: [{ ...first.runs[0], host: "renamed-host", id: "run-2" }] };
    catalog.publish(next, "http://127.0.0.1:38886");
    expect(catalog.list().tasks).toHaveLength(1);
    expect(catalog.list().tasks[0].key).toBe(key);
    expect(catalog.detail({ key }).total).toBe(2);
    expect(JSON.stringify(catalog.list())).not.toContain("38886");
  });
  it("removes only a missing projection and its history, without touching a live record with the same scheduler ID", () => {
    const { catalog } = setup();
    const old = snapshot();
    catalog.publish(old);
    const staleKey = catalog.list().tasks[0].key;
    const current = { ...snapshot(2000), tasks: [{ ...old.tasks[0], host: "new-host", name: "Current task" }], runs: [{ ...old.runs[0], host: "new-host", id: "new-run" }] };
    catalog.publish(current);
    const activeKey = catalog.list().tasks.find((task) => !task.missing)!.key;
    expect(() => catalog.forgetMissing(activeKey)).toThrow(/Only missing/);
    expect(catalog.forgetMissing(staleKey)).toEqual({ ok: true });
    expect(catalog.list().tasks.map((task) => task.key)).toEqual([activeKey]);
    expect(() => catalog.detail({ key: staleKey })).toThrow(/not found/);
    expect(catalog.detail({ key: activeKey }).total).toBe(1);
  });
  it("hides deselected imports while preserving history and selection during outages", () => {
    const { catalog } = setup();
    catalog.publish(snapshot());
    const key = catalog.list().tasks[0].key;
    catalog.publish({ ...snapshot(2000), source: { ...snapshot().source, taskIds: [] }, tasks: [], runs: [] });
    expect(catalog.list().tasks).toEqual([]);
    expect(catalog.detail({ key }).total).toBe(1);
    catalog.publish({ ...snapshot(3000), error: "Unavailable", tasks: [], runs: [] });
    expect(catalog.list().tasks).toEqual([]);
    catalog.publish({ ...snapshot(4000), source: { ...snapshot().source, taskIds: ["daily"] } });
    expect(catalog.list().tasks[0].key).toBe(key);
    expect(catalog.detail({ key }).total).toBe(1);
  });
  it("hides excluded inventory executions after publishing the next audit snapshot", () => {
    const { catalog } = setup();
    const [before, after] = JSON.parse(execFileSync("python3", ["-c", `
import json
from catalog_compliance import evaluate, snapshot
from test_catalog_transient import metadata

config = dict(host='worker-example', hosts=['worker-example'], registry=[], exclusions=[],
              staleAfterMs=60000, sourceId='inventory-audit', name='Inventory', owner='operator')
observations = [
    dict(scheduler='systemd', scope='system', unit='sample.service', systemd=metadata()),
    dict(scheduler='systemd', scope='system', unit='recurring.service'),
]
inventory = dict(observedAt=1000, observations=observations,
                 coverage=[dict(scheduler='systemd', scope='system', ok=True)])
inventories = {'worker-example': inventory}
before, state = snapshot(config, evaluate(config, inventories, {}, 1000), {}, 1000)
config['exclusions'] = [dict(host='worker-example', scheduler='systemd', scope='system',
                             prefixes=['sample.'], reason='Ephemeral test jobs', transientOnly=True)]
after, _ = snapshot(config, evaluate(config, inventories, {}, 1001), state, 1001)
print(json.dumps([before, after]))
`], { cwd: fileURLToPath(new URL("../scripts/", import.meta.url)), encoding: "utf8" }));
    // Start with a snapshot published before the audit source used task selection.
    delete before.source.taskIds;
    catalog.publish(before);
    const tasks = catalog.list().tasks;
    const excluded = tasks.find((task) => task.executor === "sample.service")!;
    expect(excluded.lastRun?.exitCode).toBe(70);
    expect(tasks).toHaveLength(2);

    catalog.publish(after);

    expect(catalog.list().tasks).toEqual([
      expect.objectContaining({ scheduler: "inventory-audit", missing: false }),
    ]);
    expect(catalog.detail({ key: excluded.key }).runs).toEqual([
      expect.objectContaining({ status: "failed", exitCode: 70 }),
    ]);
  });
  it("keeps lifecycle events separate from execution outcomes", () => {
    const { catalog } = setup();
    const input = snapshot();
    catalog.publish({
      ...input,
      runs: [
        ...input.runs,
        {
          ...input.runs[0],
          id: "event-1",
          evidence: "state-change",
          status: "unknown",
          startedAt: null,
          finishedAt: 3000,
          exitCode: null,
        },
      ],
    });
    const task = catalog.list().tasks[0];
    expect(task.lastRun?.status).toBe("succeeded");
    const history = catalog.detail({ key: task.key, offset: 0, limit: 25 });
    expect(history.runs[0].evidence).toBe("state-change");
    expect(history.total).toBe(2);
  });
  it("deduplicates source identities and never creates schedulable work", () => {
    const { db, catalog } = setup();
    catalog.publish(snapshot());
    catalog.publish(snapshot());
    const list = catalog.list();
    expect(list.tasks).toHaveLength(1);
    expect(
      catalog.detail({ key: list.tasks[0].key, offset: 0, limit: 25 }).task
        .lastRun,
    ).toEqual(list.tasks[0].lastRun);
    expect(
      catalog.detail({ key: list.tasks[0].key, offset: 0, limit: 25 }).runs,
    ).toHaveLength(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='automations'").get()).toBeUndefined();
  });
  it("retains last good data during outages and marks tasks missing only on complete snapshots", () => {
    const { catalog } = setup();
    catalog.publish(snapshot());
    catalog.publish({
      ...snapshot(2000),
      error: "Source unavailable",
      tasks: [],
      runs: [],
    });
    expect(catalog.list().tasks[0].missing).toBe(false);
    expect(catalog.list().sources[0].lastSuccessAt).toBe(1000);
    catalog.publish({ ...snapshot(3000), tasks: [], runs: [] });
    expect(catalog.list().tasks[0].missing).toBe(true);
    expect(
      catalog.detail({ key: catalog.list().tasks[0].key, offset: 0, limit: 25 })
        .runs,
    ).toHaveLength(1);
  });
  it("rejects stale or inconsistent snapshots atomically", () => {
    const { catalog } = setup();
    catalog.publish(snapshot());
    expect(() => catalog.publish(snapshot(999))).toThrow(/older/i);
    const invalid = snapshot(2000);
    invalid.runs[0].taskId = "missing";
    expect(() => catalog.publish(invalid)).toThrow(/task/i);
    expect(catalog.list().sources[0].checkedAt).toBe(1000);
  });
  it("keeps identical task IDs on different hosts separate", () => {
    const { catalog } = setup();
    const input = snapshot();
    input.tasks.push({ ...input.tasks[0], host: "other-host" });
    catalog.publish(input);
    expect(new Set(catalog.list().tasks.map((task) => task.key)).size).toBe(2);
  });
  it("validates unsafe links, unknown fields and invented completion times", () => {
    const { catalog } = setup();
    expect(() =>
      catalog.publish({ ...snapshot(), secret: "unexpected" }),
    ).toThrow();
    const input = snapshot();
    expect(() =>
      catalog.publish({
        ...input,
        tasks: [{ ...input.tasks[0], url: "javascript:alert(1)" }],
      }),
    ).toThrow();
    expect(() =>
      catalog.publish({
        ...input,
        runs: [{ ...input.runs[0], finishedAt: 50 }],
      }),
    ).toThrow();
  });
});

it("enforces snapshot size in UTF-8 bytes before writing", () => {
  const { catalog } = setup();
  const input = snapshot();
  input.tasks = Array.from({ length: 1100 }, (_, index) => ({ ...input.tasks[0], id: `task-${index}`, description: "я".repeat(1900) }));
  input.runs = [];
  expect(() => catalog.publish(input)).toThrow("Snapshot exceeds 4 MB");
  expect(catalog.list()).toEqual({ tasks: [], sources: [] });
});

describe("source archival", () => {
  it("preserves task history, allows restoration and treats a new publication as live", () => {
    const { catalog } = setup();
    const first = snapshot();
    catalog.publish(first);
    const key = catalog.list().tasks[0].key;
    const history = catalog.detail({ key }).runs;
    catalog.setSourceArchived("test", first.observedAt, true);
    expect(catalog.list().sources[0].archivedAt).toBeGreaterThan(0);
    expect(catalog.detail({ key }).runs).toEqual(history);
    expect(catalog.list().tasks[0].state).toBe("active");
    catalog.publish(first);
    expect(catalog.detail({ key }).source.archivedAt).toBeGreaterThan(0);
    catalog.setSourceArchived("test", first.observedAt, false);
    expect(catalog.list().sources[0].archivedAt).toBeUndefined();
    catalog.setSourceArchived("test", first.observedAt, true);
    catalog.publish({ ...first, observedAt: first.observedAt + 1 });
    expect(catalog.list().sources[0].archivedAt).toBeUndefined();
  });

  it("refuses an old receipt, a current source or a native BB source", () => {
    const { catalog } = setup();
    const first = snapshot(Date.now());
    catalog.publish(first);
    expect(() => catalog.setSourceArchived("test", first.observedAt - 1, true)).toThrow(/changed/);
    expect(() => catalog.setSourceArchived("test", first.observedAt, true)).toThrow(/fresh/);
    catalog.publish({ ...snapshot(), source: { ...first.source, id: "native", bbServerUrl: "http://127.0.0.1:38886" } }, "http://localhost:38886");
    expect(() => catalog.setSourceArchived("native", 1000, true)).toThrow(/BB/);
  });
});

describe("one-off execution classification", () => {
  it("preserves the card and old findings while binding the actual invocation", () => {
    const { catalog } = setup();
    const legacy = snapshot(3000);
    legacy.tasks[0].scheduler = "inventory-audit";
    legacy.runs[0] = { ...legacy.runs[0], id: "old-inventory-finding", startedAt: 3000, finishedAt: 3000, status: "succeeded" };
    catalog.publish(legacy);
    const key = catalog.list().tasks[0].key;
    const invocation = { ...snapshot(4000), tasks: [{ ...legacy.tasks[0], scheduler: "systemd", scheduleKind: "once" as const, state: "failed" as const, executionId: "systemd:invocation-one" }],
      runs: [{ ...legacy.runs[0], id: "systemd:invocation-one", startedAt: 1000, finishedAt: 2000, status: "failed" as const, exitCode: 70 }] };
    catalog.publish(invocation);
    expect(catalog.list().tasks[0]).toMatchObject({ key, state: "failed", lastRun: { id: "systemd:invocation-one", exitCode: 70 } });
    const detail = catalog.detail({ key });
    expect(detail.task.lastRun).toMatchObject({ id: "systemd:invocation-one", exitCode: 70 });
    expect(detail.total).toBe(2);
    expect(detail.runs.find(r => r.id === "old-inventory-finding")).toMatchObject({ startedAt: 3000, status: "succeeded" });
    catalog.publish({ ...invocation, observedAt: 5000, tasks: [{ ...invocation.tasks[0], executionId: "systemd:not-yet-published" }], runs: [] });
    expect(catalog.list().tasks[0].lastRun).toBeNull();
    expect(catalog.detail({ key }).task.lastRun).toBeNull();
    expect(catalog.detail({ key }).total).toBe(2);
  });
});

describe("bounded per-task run history and indexed queries", () => {
  it("prunes excess runs per task while preserving executionId and latest execution outcome", () => {
    const db = new Database(":memory:");
    databases.push(db);
    db.exec(catalogMigration);
    const catalog = createCatalog(db, { maxRunsPerTask: 5 });
    const base = snapshot(10_000);
    const runs = [
      { ...base.runs[0], id: "exec-pinned", evidence: "execution" as const, startedAt: 100, finishedAt: 110, observedAt: 110, status: "failed" as const, exitCode: 1 },
      { ...base.runs[0], id: "exec-latest", evidence: "execution" as const, startedAt: 200, finishedAt: 210, observedAt: 210, status: "succeeded" as const, exitCode: 0 },
      ...Array.from({ length: 12 }, (_, index) => ({
        ...base.runs[0],
        id: `state-${String(index).padStart(2, "0")}`,
        evidence: "state-change" as const,
        status: "unknown" as const,
        startedAt: null,
        finishedAt: null,
        observedAt: 1000 + index * 10,
        exitCode: null,
      })),
    ];
    catalog.publish({ ...base, tasks: [{ ...base.tasks[0], scheduleKind: "once" as const, executionId: "exec-pinned" }], runs });
    const list = catalog.list();
    expect(list.tasks).toHaveLength(1);
    const key = list.tasks[0].key;
    expect(list.tasks[0].lastRun?.id).toBe("exec-pinned");
    const detail = catalog.detail({ key, offset: 0, limit: 25 });
    expect(detail.total).toBe(7); // 5 newest state-changes + pinned executionId + latest execution
    const ids = detail.runs.map((run) => run.id);
    expect(ids).toContain("exec-pinned");
    expect(ids).toContain("exec-latest");
    expect(ids).toContain("state-11");
    expect(ids).not.toContain("state-00");
    // Dropping executionId still preserves latest execution outcome.
    catalog.publish({
      ...base,
      observedAt: 20_000,
      tasks: [{ ...base.tasks[0], scheduleKind: "recurring" as const }],
      runs: [{ ...runs[runs.length - 1], id: "state-12", observedAt: 2000 }],
    });
    expect(catalog.list().tasks[0].lastRun?.id).toBe("exec-latest");
    const after = catalog.detail({ key, offset: 0, limit: 25 });
    expect(after.total).toBe(6); // 5 newest state-changes + latest execution
    expect(after.runs.map((run) => run.id)).toContain("exec-latest");
  });

  it("avoids temporary B-tree sorting in detail and list run lookups", () => {
    const { db, catalog } = setup();
    catalog.publish(snapshot());
    const key = catalog.list().tasks[0].key;
    const detailPlan = db
      .prepare("EXPLAIN QUERY PLAN SELECT data FROM automation_catalog_runs WHERE task_key = ? ORDER BY sort_at DESC, id DESC LIMIT 25 OFFSET 0")
      .all(key) as Array<{ detail: string }>;
    const latestPlan = db
      .prepare("EXPLAIN QUERY PLAN SELECT data FROM automation_catalog_runs WHERE task_key = ? AND evidence = 'execution' ORDER BY sort_at DESC, id DESC LIMIT 1")
      .all(key) as Array<{ detail: string }>;
    expect(detailPlan.map((row) => row.detail).join("\n")).not.toContain("TEMP B-TREE");
    expect(latestPlan.map((row) => row.detail).join("\n")).not.toContain("TEMP B-TREE");
  });
});

describe("task visibility by source taskIds", () => {
  type Catalog = ReturnType<typeof createCatalog>;
  const ids = (catalog: Catalog) => catalog.list().tasks.map(row => row.id).sort();
  const task = (id: string, state = "active") => ({ ...snapshot().tasks[0], id, name: id, state });
  const inventory = (observedAt: number, tasks: ReturnType<typeof task>[], taskIds?: string[], source = "test") => ({
    source: { id: source, name: source, staleAfterMs: 3600000, ...(taskIds ? { taskIds } : {}) },
    observedAt, error: null, tasks, runs: [],
  });

  it("shows every task of a source without taskIds, including missing ones", () => {
    const { catalog } = setup();
    catalog.publish(inventory(1000, [task("a"), task("b")]));
    catalog.publish(inventory(2000, [task("a")]));
    expect(ids(catalog)).toEqual(["a", "b"]);
  });

  it("shows only listed tasks and none for an empty list", () => {
    const { catalog } = setup();
    catalog.publish(inventory(1000, [task("a"), task("b"), task("c")]));
    catalog.publish(inventory(2000, [task("a")], ["a", "c", "never-seen"]));
    expect(ids(catalog)).toEqual(["a", "c"]);
    catalog.publish(inventory(3000, [], []));
    expect(ids(catalog)).toEqual([]);
  });

  it("applies each source's list only to its own tasks", () => {
    const { catalog } = setup();
    catalog.publish(inventory(1000, [task("a"), task("b")], ["a"], "listed"));
    catalog.publish(inventory(1000, [task("a"), task("b")], undefined, "open"));
    catalog.publish(inventory(1000, [task("a"), task("b")], [], "empty"));
    expect(catalog.list().tasks.map(row => `${row.sourceId}:${row.id}`).sort())
      .toEqual(["listed:a", "open:a", "open:b"]);
  });

  it("hides a task whose source is absent", () => {
    const { db, catalog } = setup();
    catalog.publish(inventory(1000, [task("a")], undefined, "gone"));
    catalog.publish(inventory(1000, [task("b")], undefined, "kept"));
    db.pragma("foreign_keys = OFF");
    db.prepare("DELETE FROM automation_catalog_sources WHERE id = 'gone'").run();
    expect(ids(catalog)).toEqual(["b"]);
  });

  it("keeps the order by key across sources", () => {
    const { catalog } = setup();
    const names = Array.from({ length: 20 }, (_, i) => `task-${i}`);
    catalog.publish(inventory(1000, names.map(id => task(id)), names.slice(5), "listed"));
    catalog.publish(inventory(1000, names.map(id => task(id)), undefined, "open"));
    const keys = catalog.list().tasks.map(row => row.key);
    expect(keys).toHaveLength(35);
    expect(keys).toEqual([...keys].sort());
  });

  it.each([
    ["visible tasks only when taskIds is a list", ["listed"], { listed: null, unlisted: "Checked" }],
    ["no task when taskIds is empty", [], { listed: "Checked", unlisted: "Checked" }],
    ["every task when taskIds is absent", undefined, { listed: null, unlisted: null }],
  ] as const)("retires a stale review for %s", (_name, taskIds, expected) => {
    const { catalog } = setup();
    catalog.publish(inventory(1000, [task("listed", "failed"), task("unlisted", "failed")]));
    const rows = catalog.list().tasks;
    for (const row of rows) catalog.review(row.key, attentionFingerprint(row), "Checked");
    // Both tasks leave the inventory, so both saved fingerprints become stale.
    catalog.publish(inventory(2000, [], taskIds && [...taskIds]));
    expect(Object.fromEntries(rows.map(row => [row.id, catalog.entry(row.key).review?.note ?? null])))
      .toEqual(expected);
  });

  it("does not rescan taskIds for every task", () => {
    const names = Array.from({ length: 2000 }, (_, i) => `task-${i}`);
    function fastest(taskIds?: string[]) {
      const { catalog } = setup();
      catalog.publish(inventory(1000, names.map(id => task(id)), taskIds));
      return Math.min(...[1, 2, 3].map(() => {
        const start = performance.now();
        expect(catalog.list().tasks).toHaveLength(names.length);
        return performance.now() - start;
      }));
    }
    // Relative to the same list without taskIds, so the machine's speed cancels out.
    expect(fastest(names) / fastest()).toBeLessThan(4);
  }, 30_000);
});
