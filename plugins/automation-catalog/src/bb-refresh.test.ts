import Database from "better-sqlite3";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { catalogMigration, createCatalog } from "./catalog.js";
import { refreshBbCatalog } from "./bb-refresh.js";
import { catalogSnapshotSchema } from "./catalog-types.js";

const sdkExtensions = vi.hoisted(() => ({ experimental_PluginRpcRefusal: undefined as
  (new (options: { code: "conflict"; message: string }) => Error) | undefined }));
vi.mock("@get-bb/plugin-sdk", async importOriginal => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk")>();
  return { ...sdk, get experimental_PluginRpcRefusal() { return sdkExtensions.experimental_PluginRpcRefusal; } };
});

describe("BB refresh", () => {
  it("refreshes model settings and clears them on an agent-to-script transition", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(catalogMigration);
      const catalog = createCatalog(db);
      const url = "http://127.0.0.1:38886";
      catalog.publish({ source: { id: "bb-local", name: "BB", staleAfterMs: 60000, bbServerUrl: url }, observedAt: 1, error: null, tasks: [], runs: [] }, url);
      let execution: Record<string, unknown> = { mode: "agent", environment: { hostId: "host-example" }, providerId: "example", model: "model-one", reasoningLevel: "high", serviceTier: "fast", prompt: "PRIVATE" };
      const command = async (...args: string[]) => args[0] === "host" ? [{ id: "host-example", name: "Example Mac" }] : args[0] === "thread" ? { environment: { hostId: "host-example" } } : args[0] === "plugin" ? { automations: [{ project: { id: "project-example", name: "Example" }, automation: { id: "job", name: "Job", enabled: true, execution, trigger: { triggerType: "schedule", cron: "0 9 * * 0", timezone: "UTC" } } }] } : { runs: [] };
      await refreshBbCatalog(catalog, command, url);
      expect(catalog.list().tasks[0].agent).toEqual({ targetThreadId: null, provider: "example", model: "model-one", reasoning: "high", serviceTier: "fast", modelSource: "automation" });
      expect(catalog.list().tasks[0].host).toBe("Example Mac");
      execution = { ...execution, environment: undefined, model: "model-two", targetThreadId: "thread-example" };
      await refreshBbCatalog(catalog, command, url);
      expect(catalog.list().tasks.find(t => !t.missing)?.agent).toMatchObject({ model: "model-two", modelSource: "existing-thread" });
      expect(catalog.list().tasks.find(t => !t.missing)?.host).toBe("Example Mac");
      expect(JSON.stringify(catalog.list())).not.toContain("PRIVATE");
      await refreshBbCatalog(catalog, async (...args) => {
        if (args[0] === "thread") throw new Error("Target unavailable");
        if (args[0] === "host") expect(args).toEqual(["host", "list", "--all"]);
        return command(...args);
      }, url);
      expect(catalog.list().tasks.find(t => !t.missing)?.host).toBe("Хост не определён");
      await refreshBbCatalog(catalog, async (...args) => {
        if (args[0] === "host") throw new Error("Hosts unavailable");
        return command(...args);
      }, url);
      expect(catalog.list().tasks.find(t => !t.missing)?.host).toBe("Хост не определён");
      execution = { mode: "script", interpreter: "bash" };
      await refreshBbCatalog(catalog, command, url);
      expect(catalog.list().tasks.find(t => !t.missing)?.agent).toBeNull();
    } finally { db.close(); }
  });
  it("does not query the local CLI for an unbound BB source", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(catalogMigration);
      const catalog = createCatalog(db);
      catalog.publish({ source: { id: "bb-remote", name: "Remote", staleAfterMs: 60000, bbServerUrl: "http://127.0.0.1:38887" }, observedAt: 1, error: null, tasks: [], runs: [] }, "http://127.0.0.1:38886");
      const command = vi.fn(async () => { throw new Error("Unexpected scheduler call"); });
      const localUrl = "http://127.0.0.1:38886";
      await expect(refreshBbCatalog(catalog, command, localUrl)).rejects.toThrow("Источник BB не подключён к каталогу");
      sdkExtensions.experimental_PluginRpcRefusal = class extends Error {
        readonly code;
        constructor(options: { code: "conflict"; message: string }) {
          super(options.message);
          this.code = options.code;
        }
      };
      await expect(refreshBbCatalog(catalog, command, localUrl))
        .rejects.toMatchObject({ code: "conflict", message: "Источник BB не подключён к каталогу" });
      expect(command).not.toHaveBeenCalled();
    } finally {
      sdkExtensions.experimental_PluginRpcRefusal = undefined;
      db.close();
    }
  });
  it("reads the scheduler, updates a deleted task as missing, and preserves history", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(catalogMigration);
      const catalog = createCatalog(db);
      catalog.publish({ source: { id: "bb-local", name: "BB", staleAfterMs: 60000, bbServerUrl: "http://127.0.0.1:38886" }, observedAt: 1, error: null, tasks: [], runs: [] }, "http://127.0.0.1:38886");
      let entries = [{ project: { id: "proj_test", name: "Test" }, automation: {
        id: "auto_test", name: "Daily", enabled: true,
        execution: { mode: "script", interpreter: "python3" },
        trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      } }];
      const command = async (...args: string[]) => args[0] === "host" ? [{ id: "host-example", name: "Example Mac" }] : args[0] === "thread" ? { environment: { hostId: "host-example" } } : args[0] === "plugin"
        ? { automations: entries }
        : { runs: [{ id: "run1", status: "failed", startedAt: 100, finishedAt: 200, exitCode: 1, output: "PRIVATE" }] };
      await refreshBbCatalog(catalog, command, "http://127.0.0.1:38886");
      const task = catalog.list().tasks[0];
      expect(task.state).toBe("active");
      expect(task.missing).toBe(false);
      expect(catalog.detail({ key: task.key }).total).toBe(1);
      expect(catalog.detail({ key: task.key }).runs[0].hasOutput).toBe(true);
      expect(JSON.stringify(catalog.detail({ key: task.key }))).not.toContain("PRIVATE");
      const { key, sourceId, observedAt, missing, lastRun, review, ...definition } = task;
      catalog.publish({ source: { id: "bb-local", name: "BB", staleAfterMs: 60000, bbServerUrl: "http://127.0.0.1:38886" }, observedAt: Date.now(), error: null, tasks: [{ ...definition, hostLabel: "team-worker" }], runs: [] }, "http://127.0.0.1:38886");
      await refreshBbCatalog(catalog, command, "http://127.0.0.1:38886");
      expect(catalog.list().tasks[0]).toMatchObject({ key, hostLabel: "team-worker", host: task.host });
      entries = [];
      await refreshBbCatalog(catalog, command, "http://127.0.0.1:38886");
      expect(catalog.list().tasks[0].missing).toBe(true);
      expect(catalog.detail({ key: task.key }).total).toBe(1);
      catalog.remove(task.key);
      expect(catalog.list().tasks).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});

const localUrl = "http://127.0.0.1:38886";
const note = " Run history temporarily unavailable for this poll.";

function fixture(count: number, runsPerTask = 1) {
  const db = new Database(":memory:");
  onTestFinished(() => { db.close(); });
  db.exec(catalogMigration);
  const catalog = createCatalog(db);
  const source = { id: "bb-local", name: "BB", staleAfterMs: 60000, bbServerUrl: localUrl };
  catalog.publish({ source, observedAt: 1, error: null, tasks: [], runs: [] }, localUrl);
  const publish = vi.spyOn(catalog, "publish");
  const snapshot = () => catalogSnapshotSchema.parse(publish.mock.lastCall?.[0]);
  const automations = Array.from({ length: count }, (_, index) => ({
    project: { id: "project", name: "Example" },
    automation: {
      id: `job-${index}`, name: `Job ${index}`, enabled: true,
      execution: index % 2 === 0
        ? { mode: "agent", targetThreadId: `thread-${index}` }
        : { mode: "script", interpreter: "bash" },
      trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
    },
  }));
  const command = async (group: string, action: string, id: string) => {
    if (group === "plugin") return { automations };
    if (group === "host") return [{ id: "worker", name: "Example" }];
    if (group === "thread") return { environment: { hostId: "worker" } };
    if (group !== "automation" || action !== "runs") throw new Error("Unexpected command");
    return { runs: Array.from({ length: runsPerTask }, (_, rank) => ({
      id: `${id}-run-${rank}`, status: "succeeded", startedAt: 1000 - rank,
    })) };
  };
  return { catalog, publish, snapshot, automations, command };
}

describe("BB inventory polling", () => {
  it.each([undefined, 2])("bounds concurrent CLI calls and keeps inventory order (limit %s)", async concurrency => {
    const { catalog, command, automations, snapshot } = fixture(104);
    let inFlight = 0;
    let peak = 0;
    let threads = 0;
    const delayed = async (...args: Parameters<typeof command>) => {
      if (args[0] === "thread") threads++;
      peak = Math.max(peak, ++inFlight);
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        return await command(...args);
      } finally { inFlight--; }
    };
    await refreshBbCatalog(catalog, delayed, localUrl, { concurrency });
    expect(peak).toBeLessThanOrEqual(concurrency ?? 4);
    expect(peak).toBeGreaterThan(1);
    expect(threads).toBe(52);
    const { tasks, runs } = snapshot();
    expect(tasks.map(task => task.id)).toEqual(automations.map(entry => entry.automation.id));
    expect(runs.map(run => run.taskId)).toEqual(tasks.map(task => task.id));
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects concurrency %s", async concurrency => {
    const { catalog, command, publish } = fixture(1);
    await expect(refreshBbCatalog(catalog, command, localUrl, { concurrency })).rejects.toThrow(RangeError);
    expect(publish).not.toHaveBeenCalled();
  });

  it("isolates failed and malformed histories without leaking diagnostics", async () => {
    const { catalog, command, snapshot } = fixture(4);
    await refreshBbCatalog(catalog, command, localUrl);
    const before = snapshot();
    before.tasks[0].description = "x".repeat(1995);
    catalog.publish(before, localUrl);
    await refreshBbCatalog(catalog, async (group, action, id) => {
      if (group === "automation" && id === "job-0") throw new Error("private diagnostic");
      if (group === "automation" && id === "job-1") return { bad: true };
      if (group === "automation" && id === "job-2") {
        return { runs: [{ id: "invalid", status: "failed", startedAt: 20, finishedAt: 10 }] };
      }
      return command(group, action, id);
    }, localUrl);
    const { tasks, runs } = snapshot();
    expect(tasks).toEqual(before.tasks.map((task, index) => index < 3 ? {
      ...task, history: "not-connected", description: task.description.slice(0, 2000 - note.length) + note,
    } : task));
    expect(runs).toEqual(before.runs.slice(3));
    expect(JSON.stringify(catalog.list())).not.toContain("private diagnostic");
  });

  it.each(["Custom description", "x".repeat(1995)])("removes repeated notes and restores the description on recovery %#", async original => {
    const { catalog, command, snapshot } = fixture(2);
    await refreshBbCatalog(catalog, command, localUrl);
    const before = snapshot();
    before.tasks[0].description = original;
    catalog.publish(before, localUrl);
    for (let poll = 0; poll < 2; poll++) {
      await refreshBbCatalog(catalog, async (group, action, id) =>
        group === "automation" && id === "job-0" ? { bad: true } : command(group, action, id), localUrl);
      expect(snapshot().tasks[0]).toMatchObject({
        history: "not-connected", description: original.slice(0, 2000 - note.length) + note,
      });
    }
    await refreshBbCatalog(catalog, command, localUrl);
    expect(snapshot().tasks[0]).toMatchObject({ history: "available", description: original });
  });

  it("cleans legacy duplicate notes and avoids splitting Unicode characters", async () => {
    const { catalog, command, snapshot } = fixture(2);
    await refreshBbCatalog(catalog, command, localUrl);
    const before = snapshot();
    const prefix = "x".repeat(2000 - note.length - 1);
    before.tasks[0].description = prefix + "🚀";
    before.tasks[1].description = "Custom" + note + note;
    catalog.publish(before, localUrl);
    await refreshBbCatalog(catalog, async (group, action, id) =>
      group === "automation" && id === "job-0" ? { bad: true } : command(group, action, id), localUrl);
    expect(snapshot().tasks.map(task => task.description)).toEqual([prefix + note, "Custom"]);
  });

  it("keeps the saved catalog when all histories fail", async () => {
    const { catalog, command, publish } = fixture(2);
    await refreshBbCatalog(catalog, command, localUrl);
    const before = catalog.list();
    publish.mockClear();
    await expect(refreshBbCatalog(catalog, async (group, action, id) => {
      if (group === "automation") throw new Error("private diagnostic");
      return command(group, action, id);
    }, localUrl)).rejects.toThrow("Automation run history unavailable for all BB entries");
    expect(publish).not.toHaveBeenCalled();
    expect(catalog.list()).toEqual(before);
  });

  it("does not publish when inventory is unavailable", async () => {
    const { catalog, publish } = fixture(1);
    await expect(refreshBbCatalog(catalog, async () => { throw new Error("overview failed"); }, localUrl))
      .rejects.toThrow("overview failed");
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([undefined, 6000])("publishes 5000 of 6000 runs with the newest runs of every task (limit %s)", async maxRuns => {
    const { catalog, command, snapshot } = fixture(60, 100);
    await refreshBbCatalog(catalog, command, localUrl, { maxRuns });
    const { runs } = snapshot();
    expect(runs).toHaveLength(5000);
    const tasks = catalog.list().tasks;
    expect(tasks).toHaveLength(60);
    for (const task of tasks) expect(task.lastRun?.id).toBe(`${task.id}-run-0`);
  });

  it.each([
    { maxRuns: 5, counts: [2, 2, 1] },
    { maxRuns: 12, counts: [4, 4, 4] },
    { maxRuns: 0, counts: [0, 0, 0] },
    { maxRuns: -1, counts: [0, 0, 0] },
  ])("shares a budget of $maxRuns in rounds and preserves group order", async ({ maxRuns, counts }) => {
    const { catalog, command, snapshot } = fixture(3, 4);
    await refreshBbCatalog(catalog, command, localUrl, { maxRuns });
    expect(snapshot().runs.map(run => run.id)).toEqual(counts.flatMap((count, index) =>
      Array.from({ length: count }, (_, rank) => `job-${index}-run-${rank}`)));
  });

  it.each([1.5, NaN, Infinity])("rejects maxRuns %s", async maxRuns => {
    const { catalog, command, publish } = fixture(1);
    await expect(refreshBbCatalog(catalog, command, localUrl, { maxRuns })).rejects.toThrow(RangeError);
    expect(publish).not.toHaveBeenCalled();
  });
});
