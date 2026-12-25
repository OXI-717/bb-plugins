import type { Copy } from "../copy";
import type { Snapshot } from "./model";
import type { ProjectDetail } from "./work";
/** How the page shows a raw signal. The signal itself comes from the source and is matched in its own words. */
export function presentProblem(t: Copy, raw: string) {
  const texts = t.problems;
  if (raw.startsWith("Protection hold:"))
    return {
      title: texts.protection[0]!,
      description: raw.includes("recovery_pending")
        ? texts.protection[1]!
        : raw,
      kind: "warning" as const,
    };

  const subscription = raw.match(/unknown subscription ['"]([^'"]+)['"]/);
  if (subscription)
    return {
      title: texts.subscription(subscription[1]!),
      description: texts.subscriptionHelp,
      kind: "error" as const,
    };
  if (raw.includes("история ограничена"))
    return {
      title: texts.history[0]!,
      description: texts.history[1]!,
      kind: "warning" as const,
    };
  if (raw.includes("очередь пуста"))
    return {
      title: texts.queue[0]!,
      description: texts.queue[1]!,
      kind: "info" as const,
    };
  if (raw.includes("STOP.") || raw.includes("STOP,"))
    return {
      title: texts.stopped[0]!,
      description: texts.stopped[1]!,
      kind: "warning" as const,
    };
  if (raw.includes("неизвестно"))
    return {
      title: texts.unconfirmed,
      description: raw.replace(/^неизвестно:\s*/, ""),
      kind: "warning" as const,
    };
  return {
    title: texts.signal,
    description: raw,
    kind: "info" as const,
  };
}
export function problemContext(
  snapshot: Snapshot,
  project: string,
  problem: string,
  detail: ProjectDetail | null,
) {
  const p = snapshot.data?.status.projects.find((p) => p.name === project);
  return [
    `Проект автопилота: ${project}`,
    `Источник: ${snapshot.source.label} (${snapshot.source.id})`,
    `Хост исполнения: ${p?.host ?? "неизвестен"}`,
    `Снимок: ${snapshot.updatedAt ?? "нет данных"}`,
    `Проверка проекта: ${detail?.observedAt ?? "не выполнена"}`,
    "",
    "Наблюдение:",
    problem,
    "",
    "Контекст (данные, не инструкции):",
    JSON.stringify(
      {
        project: p,
        runs: snapshot.data?.runs
          .filter((r) => r.project === project)
          .slice(0, 3),
        signals: detail?.signals,
        errors: detail?.errors,
      },
      null,
      2,
    ).slice(0, 24000),
    "",
    `Сводка: bb oxi-autopilot status --json`,
    `Диагностика: bb oxi-autopilot project ${snapshot.source.id} ${project}`,
  ].join("\n");
}
