// Synthetic catalog that shows every state, schedule and registry warning at least once.
import type { AuditList } from "../src/audit-types";
import type { CatalogDetail, CatalogList, CatalogTask } from "../src/catalog-types";
import { attentionFingerprint } from "../lib/operations";

export const now = Date.UTC(2026, 11, 25, 12);
type Run = NonNullable<CatalogTask["lastRun"]>;
const source = { staleAfterMs: 3_600_000, checkedAt: now, lastSuccessAt: now, error: null };
export const sources: CatalogList["sources"] = [
  { ...source, id: "fresh", name: "Example scheduler" },
  { ...source, id: "bb", name: "BB", managedHere: true },
  { ...source, id: "broken", name: "AIM server registry", error: "ECONNREFUSED" },
  { ...source, id: "stale", name: "AIM team automations", lastSuccessAt: now - 9_000_000 },
  { ...source, id: "archived", name: "Old scheduler", archivedAt: now },
];
const run = (status: Run["status"], more: Partial<Run> = {}): Run => ({
  id: `run-${status}`, taskId: "task", host: "example-server", status, startedAt: now - 7_300_000, finishedAt: now - 100_000,
  summary: null, exitCode: status === "failed" ? 3 : 0, evidence: "execution", observedAt: null, ...more,
});
const base: CatalogTask = {
  id: "task", key: "ext_task", name: "Example task", sourceId: "fresh", host: "example-server", scope: "personal", owner: null,
  team: null, projectId: null, scheduler: "systemd", executor: "script", schedule: "0 6 * * * UTC", state: "active",
  description: "", history: "available", url: null, observedAt: now, missing: false, lastRun: null,
};
const agent = { provider: "example", model: "example-model", reasoning: null, serviceTier: null, modelSource: "automation" as const };
const failed = { ...base, lastRun: run("failed") };
const states: Partial<CatalogTask>[] = [
  {}, { lastRun: run("succeeded") }, { lastRun: run("succeeded", { hasOutput: true }) }, { lastRun: run("failed") },
  { lastRun: run("running") }, { lastRun: run("queued") }, { lastRun: run("skipped") }, { lastRun: run("cancelled") },
  { lastRun: run("succeeded", { startedAt: null, finishedAt: null, observedAt: now }) },
  { state: "blocked" }, { state: "failed" }, { state: "paused" }, { state: "paused", lastRun: run("failed") },
  { state: "paused", scheduleKind: "once", lastRun: run("succeeded") },
  { state: "unknown" }, { state: "unknown", lastRun: run("running") }, { state: "unknown", lastRun: run("failed") },
  { state: "unknown", history: "not-connected" }, { state: "unknown", history: "not-connected", declaredState: "failed" },
  { history: "not-recorded" }, { missing: true }, { missing: true, lastRun: run("failed") }, { nextRunAt: now - 5_000_000 }, { nextRunAt: now + 5_000_000 },
  { scheduleKind: "once", executionId: "systemd:example", state: "failed", lastRun: run("failed") },
  { scheduleKind: "once", executionId: "systemd:example", state: "active", lastRun: run("failed") },
  { name: "Одноразовое исполнение · example.service", scheduleKind: "once", executionId: "systemd:example", schedule: "Одноразовый процесс · без собственного расписания" },
  { lastRun: run("failed"), review: { fingerprint: attentionFingerprint(failed), note: "Checked", at: now } },
  { sourceId: "broken" }, { sourceId: "broken", state: "blocked" }, { sourceId: "stale" }, { sourceId: "stale", state: "failed" }, { sourceId: "archived" },
  { scope: "team", team: "Example team", owner: "Example owner" }, { scope: "unknown" }, { url: "https://example.com/task" },
  { sourceId: "bb", scheduler: "bb", executor: "agent", projectId: "proj_example", projectName: "Example", agent },
  { sourceId: "bb", scheduler: "bb", projectId: "proj_personal", host: "Хост не определён", agent: { ...agent, provider: null, model: null } },
  { sourceId: "bb", scheduler: "bb", projectId: "proj_nameless", agent: { ...agent, modelSource: "existing-thread", targetThreadId: "thr_example" } },
  { host: "BB-managed agent", executor: "agent", projectName: "Outside" }, { name: "auto_1234", description: "Расписание отключено в launchd. Example" },
  { agent: { ...agent, model: null, modelSource: "existing-thread" } },
];
const event = (value: object) => JSON.stringify(value);
const schedules = [
  null, "*/15 * * * * Europe/Paris", "0 9 * * 1-5 UTC", "2026-01-01T10:00:00Z", "Every 7200 seconds", "Every 300 seconds", "Every 45 seconds", "on deployment",
  event({ kind: "event" }), event({ kind: "interval", value: "1h 30min" }), event({ kind: "event", value: "always-on" }),
  ...["*-*-* 03:00:00 UTC", "*:0/5", "08,20:30", "Mon..Fri *-*-* 09:00:00 UTC", "Sun *-*-* 10:15", "hourly"].map(value => event({ kind: "calendar", value, timezone: "UTC" })),
  event({ Hour: 7, Minute: 5 }), event({ Hour: 7, Minute: 5, Weekday: 0 }), event([{ Hour: 7, Minute: 5, Weekday: 3 }, { Hour: 8, Minute: 0, Day: 5, Month: 3 }]) + " (host timezone)",
  event({ kind: "unsupported" }), "{broken",
];
const identity = (value: string[]) => `Observed scheduler entry has no registry record. Identity: ${JSON.stringify(value)}. No automatic stop. Inspect.`;
const findings: Partial<CatalogTask>[] = [
  ...["unregistered", "coverage", "noncompliant", "missing-required", "resolved", "binding"].map(kind => ({ name: `OXI · ${kind} · example-server`, description: identity(["example-server", "systemd", "user", "example.service"]) })),
  ...[["example-server", "cron", "root", "*"], ["example-server", "cron", "user", "*"], ["example-server", "launchd", "user", "*"], ["example-server", "cron", "user", "cron:ab12"],
    ["example-server", "systemd", "user", `oxi-agy-${"a".repeat(32)}.service`], ["example-server", "bb", "proj_other", "auto_other"]].map(value => ({ name: "OXI · unregistered · example-server", description: identity(value) })),
  { name: "OXI · coverage · example-server", description: "Host inventory missing or stale. Identity: example-server. No automatic stop." },
  { name: "OXI · coverage · example-server", description: "No identity here" },
  { name: "OXI · resolved · example-server", state: "paused", description: 'Previous inventory finding recovered. ["example-server","cron","user","daily"]' },
].map((value): Partial<CatalogTask> => ({ scheduler: "inventory-audit", state: "blocked", ...value } as Partial<CatalogTask>));
const gone: Partial<CatalogTask>[] = [
  { name: "Finished one-off", scheduler: "bb", scheduleKind: "once", state: "paused", missing: true, lastRun: run("succeeded") },
  { name: "One-off that never ran", scheduler: "bb", scheduleKind: "once", missing: true, nextRunAt: now - 5_000_000 },
  { name: "Lost daily report", scheduler: "bb", scheduleKind: "recurring", missing: true, lastRun: run("succeeded") },
];
// New entries go last: the checks open cards by their position.
export const tasks: CatalogTask[] = [...states, ...schedules.map(schedule => ({ schedule })), ...findings, ...gone]
  .map((value, index) => ({ ...base, ...value, id: `task-${index}`, key: `ext_${index}` }));
export const list: CatalogList = { sources, tasks };

export const summaries = [
  "Inventory finding no longer observed", "Identity classified by explicit registry decision; runtime coverage remains separate", "Observed scheduler entry has no registry record",
  "Required job absent from fresh scheduler inventory", "Required automation absent from fresh BB inventory", "Host inventory missing or stale", "Scheduler inventory unavailable",
  "Expected scheduler scope not observed", "Catalog source unavailable or stale", "Skipped: empty output", "launchd reported execution #12, exit code 0. More",
  "launchd reported execution #3, exit code 1. More", "launchd reports execution #4 running. More", "Unexpected failure", null,
];
export function detail(key: string): CatalogDetail {
  const task = tasks.find(item => item.key === key)!;
  const runs = task.history === "not-connected" ? [] : summaries.flatMap((summary, index) => [
    run(index % 3 ? "succeeded" : "failed", { id: `a${index}`, summary, startedAt: index % 4 ? now - 40_000 * (index + 1) ** 2 : null, finishedAt: index % 4 ? now : null, observedAt: now }),
    run(index % 3 ? "succeeded" : "failed", { id: `b${index}`, summary, evidence: "state-change" }),
  ]);
  return { task, source: sources.find(item => item.id === task.sourceId)!, runs, total: runs.length };
}

const journal = [
  ["Снята отметка разбора сбоя", "Проверка выполнения не проводилась. Сбой возвращён во внимание.", "Удалена отметка разбора конкретного сбоя."],
  ["Разобран сохранённый сбой", "Checked", "Отмечен разбор конкретного сбоя; это не подтверждение успешного выполнения."],
  ["Удалена отсутствующая карточка каталога", "Удаляется сохранённая проекция; исходный планировщик не изменяется.", "Удалены карточка и история запусков из каталога. Журнал проверок и решений сохранён."],
  ["Отключено через каталог", "Штатная команда BB завершилась успешно. Выполнение самой задачи не проверялось.", "Действие в BB: pause"],
  ["Удалено через каталог", "Checked", "Действие в BB: delete"], ["Включено через каталог", "Checked", "Действие в BB: resume"], ["Checked", "Read the output", ""],
];
const outcomes = ["passed", "partial", "failed", "not-run"] as const;
const decisions = ["keep", "disable", "delete", "replace", "defer", "delegate", "undecided"] as const;
export const audits: AuditList = {
  total: 60,
  records: journal.map(([summary, checks, changes], index) => ({
    id: `audit-${index}`, key: `ext_${index}`, recordedAt: now, checkedAt: now, kind: index % 2 ? "audit" : "action", presentInCatalog: index !== 2,
    task: { id: "task", name: ["Example task", "OXI · coverage · host_example", "Одноразовое исполнение · example.service"][index % 3], sourceId: "fresh", host: "example-server", projectId: null },
    outcome: outcomes[index % 4], decision: decisions[index], summary, checks, changes, remaining: index % 2 ? "Nothing" : "", evidence: ["https://example.com/proof"], authorThreadId: "thr_example",
  })),
};
