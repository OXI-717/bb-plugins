import type { Copy } from "../copy";
import type { CatalogTask } from "../src/catalog-types";

/** A one-off task that did its work. A disappeared one with a run still due is not finished. */
export function finishedOnce(task: CatalogTask) {
  return task.scheduleKind === "once" && task.lastRun?.status === "succeeded" &&
    (task.missing ? task.nextRunAt == null : task.state === "paused");
}

export function category(task: CatalogTask) {
  if (task.scheduler === "inventory-audit" && task.state === "paused") return "closed";
  if (task.missing) return finishedOnce(task) ? "completed" : "missing";
  if (task.scheduler === "inventory-audit") return "registry";
  if (task.scheduler === "systemd" && task.scheduleKind === "once" && task.executionId) return "executions";
  if (task.history === "not-connected" || task.state === "unknown") return "unmonitored";
  if (finishedOnce(task)) return "completed";
  if (task.state === "paused") return "paused";
  return "current";
}

export function nextStep(t: Copy, task: CatalogTask) {
  const text = t.nextStep;
  switch (category(task)) {
    case "missing": return text.missing;
    case "unmonitored": return text.unmonitored;
    case "executions": return text.executions;
    case "completed": return text.completed;
    case "paused": return task.lastRun?.status === "failed" ? text.pausedFailed : text.paused;
  }
  if (task.state === "unknown") return text.unknown;
  if (task.state === "failed" || task.state === "blocked" || task.lastRun?.status === "failed") return text.failed;
  return text.current;
}

export function resultText(t: Copy, summary: string) {
  if (Object.hasOwn(t.receipts, summary)) return t.receipts[summary as keyof Copy["receipts"]];
  if (/^launchd reported execution #\d+, exit code 0\./.test(summary)) return t.launchd.succeeded;
  const failed = /^launchd reported execution #\d+, exit code (-?\d+)\./.exec(summary);
  if (failed) return t.launchd.failed(failed[1]);
  if (/^launchd reports execution #\d+ running\./.test(summary)) return t.launchd.running;
  return summary;
}
