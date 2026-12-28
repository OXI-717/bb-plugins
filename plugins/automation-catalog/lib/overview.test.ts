import { describe, it, expect } from "vitest";
import { copy } from "../copy";
import { category, nextStep as nextStepIn, resultText as resultTextIn } from "./overview";
import type { CatalogTask } from "../src/catalog-types";
const nextStep = (task: CatalogTask) => nextStepIn(copy.ru, task);
const resultText = (summary: string) => resultTextIn(copy.ru, summary);
const task = { state: "active", history: "available", missing: false, lastRun: null } as CatalogTask;
describe("operational overview", () => {
  it("keeps current tasks separate from inventory, history and pauses", () => {
    expect(category(task)).toBe("current");
    expect(category({ ...task, state: "unknown", history: "not-recorded" })).toBe("unmonitored");
    expect(category({ ...task, history: "not-connected" })).toBe("unmonitored");
    expect(category({ ...task, state: "paused" })).toBe("paused");
    expect(category({ ...task, state: "paused", scheduleKind: "once", lastRun: { status: "succeeded" } as CatalogTask["lastRun"] })).toBe("completed");
    expect(category({ ...task, missing: true })).toBe("missing");
  });
  it("counts a one-off as deleted only when its work is not known to be done", () => {
    const gone = { ...task, missing: true, scheduleKind: "once", state: "paused", lastRun: { status: "succeeded" } } as CatalogTask;
    expect(category(gone)).toBe("completed");
    expect(category({ ...gone, state: "active" })).toBe("completed");
    expect(nextStep(gone)).toBe(copy.ru.nextStep.completed);
    // A run was still due when the task was last seen.
    for (const state of ["active", "paused"] as const)
      expect(category({ ...gone, state, nextRunAt: 1 })).toBe("missing");
    expect(category({ ...gone, missing: false, nextRunAt: 1 })).toBe("completed");
    expect(category({ ...gone, lastRun: null })).toBe("missing");
    for (const status of ["failed", "running", "queued", "skipped", "cancelled", "unknown"])
      expect(category({ ...gone, lastRun: { status } as CatalogTask["lastRun"] })).toBe("missing");
    expect(category({ ...gone, scheduleKind: "recurring" })).toBe("missing");
    expect(category({ ...gone, scheduleKind: undefined })).toBe("missing");
    expect(category({ ...task, scheduleKind: "once", lastRun: gone.lastRun })).toBe("current");
  });
  it("separates closed findings from open and lost ones", () => {
    const finding = { ...task, scheduler: "inventory-audit", state: "paused" } as CatalogTask;
    expect(category(finding)).toBe("closed");
    expect(category({ ...finding, missing: true })).toBe("closed");
    expect(category({ ...finding, state: "blocked" })).toBe("registry");
    expect(category({ ...finding, state: "blocked", missing: true })).toBe("missing");
  });
  it("explains what to check without claiming a healthy outcome", () => {
    expect(nextStep({ ...task, state: "unknown" })).toContain("подключить состояние");
    expect(nextStep({ ...task, history: "not-connected" })).toContain("подключить состояние");
    expect(nextStep({ ...task, state: "paused", lastRun: { status: "failed" } as CatalogTask["lastRun"] })).toContain("разберите причину перед включением");
  });
  it("translates known collector receipts without discarding other evidence", () => {
    expect(resultText("Skipped: empty output")).toContain("Тихая проверка");
    expect(resultText("launchd reported execution #12, exit code 0. More text")).not.toContain("#12");
    expect(resultText("Unexpected failure")).toBe("Unexpected failure");
    expect(resultText("launchd reported execution #3, exit code 1. Exact start and finish times are unavailable.")).toContain("ошибка, код выхода 1");
  });
});
