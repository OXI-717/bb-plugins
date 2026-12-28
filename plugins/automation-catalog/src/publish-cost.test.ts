import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { auditMigration } from "./audit";
import { catalogMigration, createCatalog } from "./catalog";

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const LOCAL = "http://127.0.0.1:38886";
const task = (id: string) => ({
  id, name: `Task ${id}`, host: "example-server", scope: "personal", owner: null, team: null, projectId: null, scheduler: "bb",
  executor: "script", schedule: null, state: "active", description: "", history: "available", url: null,
});
const run = (taskId: string, n: number) => ({
  taskId, host: "example-server", id: `${taskId}-run-${n}`, status: "succeeded", startedAt: n * 100, finishedAt: n * 100 + 50, summary: null, exitCode: 0,
});
const snapshot = (observedAt: number, ids: string[], runsPerTask = 3) => ({
  source: { id: "example", name: "Example", staleAfterMs: 60000, bbServerUrl: LOCAL, taskIds: ids }, observedAt, error: null as string | null,
  tasks: ids.map(task) as (ReturnType<typeof task> & { executionId?: string })[],
  runs: ids.flatMap(id => Array.from({ length: runsPerTask }, (_, index) => run(id, index + 1))),
});
function setup(options?: { maxRunsPerTask?: number }) {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec(catalogMigration);
  db.exec(`CREATE TABLE writes (id TEXT);
    CREATE TRIGGER run_added AFTER INSERT ON automation_catalog_runs BEGIN INSERT INTO writes VALUES (new.id); END;
    CREATE TRIGGER run_changed AFTER UPDATE ON automation_catalog_runs BEGIN INSERT INTO writes VALUES (new.id); END;`);
  /** The runs written since the last call. */
  const writes = () => {
    const ids = db.prepare("SELECT id FROM writes ORDER BY id").pluck().all();
    db.exec("DELETE FROM writes");
    return ids;
  };
  return { db, writes, catalog: createCatalog(db, options) };
}
/** Records the text of every prepared query and the rows it returns. */
function watch(db: { prepare: unknown }) {
  const queries: string[] = [];
  const rows: unknown[] = [];
  const target = db as Database.Database;
  const prepare = target.prepare.bind(target);
  target.prepare = ((sql: string) => {
    queries.push(sql);
    const statement = prepare(sql);
    const { get, all } = statement;
    statement.get = (...values: unknown[]) => { const row = get.apply(statement, values); rows.push(row); return row; };
    statement.all = (...values: unknown[]) => { const found = all.apply(statement, values); rows.push(...found); return found; };
    return statement;
  }) as typeof target.prepare;
  return { queries, rows };
}

describe("the cost of a snapshot", () => {
  it("writes no run when nothing changed, and only the new and changed ones otherwise", () => {
    const { catalog, writes } = setup();
    catalog.publish(snapshot(1000, ["a", "b"]));
    expect(writes()).toHaveLength(6);
    catalog.publish(snapshot(2000, ["a", "b"]));
    expect(writes()).toEqual([]);
    const next = snapshot(3000, ["a", "b"]);
    next.runs[1] = { ...next.runs[1], status: "failed", exitCode: 3 };
    next.runs.push(run("b", 9));
    catalog.publish(next);
    expect(writes()).toEqual(["a-run-2", "b-run-9"]);
    const { key } = catalog.list().tasks.find(item => item.id === "a")!;
    expect(catalog.recordedRun(key, "a-run-2")).toMatchObject({ status: "failed", exitCode: 3 });
    expect(catalog.list().tasks.find(item => item.id === "b")!.lastRun?.id).toBe("b-run-9");
  });
  it("never returns a finished run to the queue, also within one snapshot", () => {
    const { catalog, writes } = setup();
    const first = snapshot(1000, ["a"], 1);
    first.runs.unshift({ ...first.runs[0], status: "running" });
    first.runs.push({ ...first.runs[1], status: "queued" });
    catalog.publish(first);
    writes();
    for (const status of ["queued", "running"]) {
      const late = snapshot(2000, ["a"], 1);
      late.runs[0].status = status;
      catalog.publish(late);
    }
    expect(writes()).toEqual([]);
    expect(catalog.list().tasks[0].lastRun?.status).toBe("succeeded");
  });
  it("prepares the same queries for one run and for many", () => {
    const prepared = (tasks: number, runs: number) => {
      const { db, catalog } = setup();
      const { queries } = watch(db);
      catalog.publish(snapshot(1000, Array.from({ length: tasks }, (_, index) => `task-${index}`), runs));
      return queries;
    };
    expect(prepared(5, 20)).toEqual(prepared(1, 1));
  });
  it("releases a run that is no longer protected although no run is written", () => {
    const { catalog, writes } = setup({ maxRunsPerTask: 2 });
    const publish = (observedAt: number, executionId: string) => {
      const value = snapshot(observedAt, ["a"], 4);
      value.tasks[0].executionId = executionId;
      if (observedAt > 1000) value.runs = value.runs.slice(-1);
      catalog.publish(value);
      const { key } = catalog.list().tasks[0];
      return catalog.detail({ key }).runs.map(item => item.id);
    };
    expect(publish(1000, "a-run-1")).toEqual(["a-run-4", "a-run-3", "a-run-1"]);
    writes();
    expect(publish(2000, "a-run-1")).toEqual(["a-run-4", "a-run-3", "a-run-1"]);
    expect(publish(3000, "a-run-4")).toEqual(["a-run-4", "a-run-3"]);
    expect(writes()).toEqual([]);
  });
});

describe("the cost of the list", () => {
  it("looks for the last run of the shown tasks only and answers as the cards do", () => {
    const { db, catalog } = setup();
    catalog.publish(snapshot(1000, ["a", "b", "c", "d", "e"]));
    catalog.publish(snapshot(2000, ["b", "d"]));
    const { rows } = watch(db);
    const { tasks } = catalog.list();
    expect(tasks.map(item => item.id).sort()).toEqual(["b", "d"]);
    expect(rows.filter(row => Object.hasOwn(row as object, "last_run"))).toHaveLength(2);
    const keys = tasks.map(item => item.key);
    expect(keys).toEqual([...keys].sort());
    expect(JSON.stringify(tasks)).toBe(JSON.stringify(keys.map(key => catalog.detail({ key }).task)));
  });
});

describe("the index of scheduler IDs", () => {
  it.each(["a new", "an existing"])("finds the task of a source without reading the others in %s database", async kind => {
    const host = createFakePluginHost({ pluginId: "automation-catalog" });
    try {
      const db = host.bb.storage.database();
      let stored: unknown;
      if (kind === "an existing") {
        // The state that the previous version leaves.
        db.exec("BEGIN");
        db.exec("CREATE TABLE catalog_migrations (version INTEGER PRIMARY KEY); INSERT INTO catalog_migrations VALUES (1), (2), (3)");
        db.exec(catalogMigration);
        db.exec(auditMigration);
        const catalog = createCatalog(db);
        catalog.publish(snapshot(1000, ["a", "b"]), LOCAL);
        db.exec("COMMIT");
        stored = catalog.list();
      }
      plugin(host.bb);
      if (stored) expect(await host.harness.behavior.callRpc("catalog_list", undefined)).toEqual(stored);
      const { queries } = watch(db);
      await host.harness.behavior.callRpc("catalog_publish", snapshot(2000, ["a", "b"]));
      const lookup = queries.find(sql => sql.startsWith("SELECT key") && sql.includes("ORDER BY missing"))!;
      const plan = db.prepare("EXPLAIN QUERY PLAN " + lookup).all("example", "a") as { detail: string }[];
      expect(plan.map(step => step.detail)).toEqual([
        "SEARCH automation_catalog_tasks USING INDEX automation_catalog_tasks_source_id (source_id=? AND <expr>=?)",
      ]);
      expect(db.prepare("SELECT version FROM catalog_migrations ORDER BY version").all()).toEqual([1, 2, 3, 4].map(version => ({ version })));
      expect((await host.harness.behavior.callRpc("catalog_list", undefined) as { tasks: unknown[] }).tasks).toHaveLength(2);
    } finally { await host.harness.lifecycle.dispose(); }
  });
});
