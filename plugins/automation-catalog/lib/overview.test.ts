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
