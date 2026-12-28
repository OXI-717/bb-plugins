import type { CatalogTask, CatalogList } from "../src/catalog-types";
import { copy, type Copy } from "../copy";
import { registryFinding } from "./presentation";
import { category, finishedOnce } from "./overview";
export type Source = CatalogList["sources"][number];
export type Health = {
  /** What the page decides on; the texts are only for reading. */
  mark: "reviewed" | "resolved" | "scheduled" | null;
  label: string;
  reason: string;
  attention: boolean;
  rank: number;
  tone: "danger" | "neutral";
  paused: boolean;
};
export function hasCurrentRun(task: CatalogTask) {
  return !task.missing && task.state !== 'unknown' && ['running', 'queued'].includes(task.lastRun?.status ?? '');
}
export function lastRunLabel(t: Copy, task: CatalogTask) {
  if (task.state === 'unknown' && ['running', 'queued'].includes(task.lastRun?.status ?? ''))
    return t.lastRunUnknown;
  return task.lastRun ? runLabel(t, task.lastRun.status) : t.noRunData;
}
function rawHealth(
  t: Copy,
  task: CatalogTask,
  source?: Source,
  now = Date.now(),
): Health {
  const text = t.health;
  const completedOnce = finishedOnce(task);
  const finding = registryFinding(t, task);
  const paused = task.state === "paused" && !completedOnce && !task.missing && !finding;
  // A verified one-off systemd execution is retained evidence, not a schedule
  // incident: its outcome and history stay visible in the one-off executions
  // view, so it must not flood the failures list. The classifier derives this
  // from systemd properties upstream; the name is never inspected here.
  const oneOffExecution = task.scheduler === "systemd" && task.scheduleKind === "once" && task.executionId != null;
  const result = (
    [label, reason]: readonly string[],
    rank: number,
    attention = true,
    tone: Health["tone"] = "neutral",
    mark: Health["mark"] = null,
  ): Health => ({
    mark,
    label,
    reason:
      reason +
      (rank < 4 && source?.error
        ? text.sourceErrorSuffix
        : rank < 4 &&
            source &&
            (source.lastSuccessAt === null ||
              now - source.lastSuccessAt > source.staleAfterMs)
          ? text.staleSuffix
          : ""),
    rank,
    attention,
    tone,
    paused,
  });
  if (source?.archivedAt !== undefined)
    return result(text.archived, 9, false);
  if (category(task) === "missing")
    return result(text.missing, 0, false, "danger");
  if (finding) {
    const mark = finding.kind === "resolved" ? "resolved" : null;
    return task.state === "blocked"
      ? result([finding.label, finding.hint], 1, true, finding.kind === "missing-required" ? "danger" : "neutral", mark)
      : result([finding.label, finding.hint], 7, false, "neutral", mark);
  }
  // Gone after its work was done: a stale source or an old state no longer matters.
  if (task.missing)
    return result(text.completed, 8, false);
  if (task.state === "blocked")
    return result(text.blocked, 1, true, "danger");
  if (oneOffExecution && (task.state === "failed" || task.lastRun?.status === "failed"))
    return result([task.state === "failed" ? text.failed[0] : text.lastRunFailed, text.oneOffReason], 2, false, "danger");
  if (task.state === "failed")
    return result(text.failed, 2, true, "danger");
  if (task.lastRun?.status === "failed")
    return result([
      text.lastRunFailed,
      paused
        ? text.lastRunFailedPaused
        : task.state === "active"
          ? text.lastRunFailedActive
          : text.lastRunFailedRecorded,
    ], 3, true, "danger");
  if (source?.error)
    return result(text.connection, 4, false);
  if (
    source &&
    (source.lastSuccessAt === null ||
      now - source.lastSuccessAt > source.staleAfterMs)
  )
    return result(text.stale, 5, false);
  if (
    !paused &&
    task.state !== "unknown" &&
    source &&
    task.nextRunAt != null &&
    now - task.nextRunAt > Math.max(source?.staleAfterMs ?? 60000, 60000) &&
    !["running", "queued"].includes(task.lastRun?.status ?? "")
  )
    return result(text.overdue, 6);
  if (hasCurrentRun(task) && task.lastRun?.status === "running")
    return result(text.running, 6, false);
  if (hasCurrentRun(task) && task.lastRun?.status === "queued")
    return result(text.queued, 7, false);
  if (completedOnce)
    return result(text.completed, 8, false);
  if (paused)
    return result(text.paused, 8, false);
  if (task.state === "unknown")
    return result(
      task.history !== "not-connected"
        ? text.unconfirmed
        : [text.descriptionOnly, task.declaredState
          ? text.declared(automationStateLabel(t, task.declaredState))
          : text.notConnected],
      9,
      false,
    );
  if (task.lastRun?.status === "succeeded" && task.lastRun.hasOutput)
    return result([text.active, text.outputUnchecked], 10, false);
  return task.lastRun
    ? result([text.active, text.scheduled], 10, false, "neutral", "scheduled")
    : result([text.active, text.scheduledNoRuns], 10, false);
}
// Bind review to one incident, never to an automation forever.
export function attentionFingerprint(task: CatalogTask): string {
  return JSON.stringify([task.state, task.missing, task.lastRun?.id ?? null,
    task.lastRun?.status ?? null, task.lastRun?.finishedAt ?? null,
    task.lastRun?.exitCode ?? null, task.nextRunAt ?? null]);
}
export function health(t: Copy, task: CatalogTask, source?: Source, now = Date.now()): Health {
  const state = rawHealth(t, task, source, now);
  if (state.attention && task.review?.fingerprint === attentionFingerprint(task)) {
    return { ...state, mark: "reviewed", attention: false, tone: "neutral", label: t.health.reviewed,
      reason: t.health.reviewedReason(task.review.note) };
  }
  return state;
}
export function runLabel(t: Copy, status: string) {
  return (t.runs as Record<string, string>)[status] ?? t.runs.unknown;
}
export function automationStateLabel(t: Copy, state: string) {
  return (t.states as Record<string, string>)[state] ?? state;
}
export function timestamp(t: Copy, value: number | null | undefined) {
  return value == null
    ? "—"
    : new Date(value).toLocaleString(t.locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}
export function duration(t: Copy, start: number | null, end: number | null) {
  if (start === null || end === null) return "—";
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  return seconds < 60
    ? t.duration.seconds(seconds)
    : seconds < 3600
      ? t.duration.minutes(Math.floor(seconds / 60), seconds % 60)
      : t.duration.hours(Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60));
}
export function scopeLabel(t: Copy, scope: string) {
  return scope === "personal" || scope === "team" ? t.scopes[scope] : t.scopes.none;
}
export function sourceLabel(t: Copy, name: string) {
  return (t.sources as Record<string, string>)[name] ?? name;
}
export const creationTypes = [
  { id: "bb", skill: "automations" },
  { id: "local", skill: "oxi-launchd" },
  { id: "server", skill: null },
] as const;
// The request goes to an agent: its text does not depend on the interface language.
export function creationPrompt(type: string, scope: string) {
  const route =
    creationTypes.find((item) => item.id === type) ?? creationTypes[0];
  return `Помоги создать ${scope === "team" ? "командную" : "личную"} автоматизацию. Где запускать: ${copy.ru.creation[route.id].label}.\n${route.skill ? `Используй установленный скилл ${route.skill}.` : "Найди установленный скилл или клиент для создания серверной автоматизации и проверь доступные варианты запуска."}\nСпроси, что автоматизация должна делать и когда запускаться. Проверь место запуска, владельца, часовой пояс и возможности планировщика. Если выбранный планировщик не поддерживает нужный тип владения, объясни это до создания. Для задачи без рассуждений предпочти скрипт. Не заменяй выбранный планировщик. После создания добавь автоматизацию в каталог и проверь её расписание и состояние.\nОписание задачи: `;
}
