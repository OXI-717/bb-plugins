import type { CatalogList, CatalogTask } from "../src/catalog-types";
import type { Copy } from "../copy";
import { projectLabel } from "./execution";
import { taskName } from "./server-text";

export type DisplayNames = {
  hosts: { id: string; name: string }[];
  projects: { id: string; name: string }[];
};

const opaqueId = /^(host|proj|auto|ext)_[\w-]+$/;

export function registryFinding(t: Copy, task: CatalogTask) {
  if (task.scheduler !== "inventory-audit") return null;
  const match = /^OXI · (unregistered|coverage|noncompliant|missing-required|resolved) · /.exec(task.name);
  const kind = (match?.[1] ?? null) as Exclude<keyof Copy["findings"], "other"> | null;
  const raw = task.description.split(/\. Identity: |^Previous inventory finding recovered\. /)[1]?.split(". No automatic stop.")[0];
  let identity: { host: string; scheduler: string; scope: string; unit: string } | null = null;
  if (raw?.startsWith("[")) {
    try {
      const value: unknown = JSON.parse(raw);
      if (Array.isArray(value) && value.length === 4 && value.every(part => typeof part === "string"))
        identity = { host: value[0], scheduler: value[1], scope: value[2], unit: value[3] };
    } catch {}
  }
  const [label, hint] = t.findings[kind ?? "other"];
  return { kind, identity, source: raw?.startsWith("[") ? undefined : raw, label, hint };
}

function readable(value: string | null | undefined) {
  return value && !opaqueId.test(value) ? value : null;
}

function unitName(t: Copy, unit: string) {
  if (opaqueId.test(unit)) return t.findingTitles.bbTask;
  if (/^oxi-agy-[\da-f]{32}\.service$/.test(unit)) return t.findingTitles.agyService;
  if (/^cron:[\da-f]+$/.test(unit)) return t.findingTitles.cronJob;
  return unit.replace(/^com\.oxi\./, "").replace(/\.(service|timer)$/, "");
}

export function createPresentation(data?: CatalogList | null, names?: DisplayNames | null) {
  const hosts = new Map(names?.hosts.map(h => [h.id, h.name]));
  const projects = new Map(names?.projects.map(p => [p.id, p.name]));
  const localSources = new Set(data?.sources.filter(s => s.managedHere).map(s => s.id));
  const native = data?.tasks.filter(t => t.scheduler === "bb" && !t.missing && localSources.has(t.sourceId));
  const nativeTasks = new Map(native?.map(t => [JSON.stringify([t.projectId, t.id]), t]));
  const knownProjects = new Map(native?.filter(t => t.projectId && readable(t.projectName))
    .map(t => [t.projectId, t.projectName]));
  const sourceLabels = new Map(data?.sources.map(s => [s.id, s.name]));
  return (copy: Copy, t: CatalogTask) => {
    const finding = registryFinding(copy, t);
    const target = finding?.identity;
    const task = target?.scheduler === "bb" ? nativeTasks.get(JSON.stringify([target.scope, target.unit])) : undefined;
    const local = finding || localSources.has(t.sourceId);
    const projectId = t.projectId ?? (target?.scheduler === "bb" ? target.scope : null);
    const projectName = (local && projectId ? readable(projects.get(projectId)) : null) ??
      readable(t.projectName) ?? readable(task?.projectName) ??
      (local && projectId ? readable(knownProjects.get(projectId)) : null);
    const host = t.host === "BB-managed agent" ? null :
      readable(t.hostLabel) ?? readable(hosts.get(t.host)) ?? readable(t.host);
    let title = readable(taskName(copy, t.name)) ?? copy.automation;
    if (finding) {
      title = readable(task?.name) ??
        (target?.unit && target.unit !== "*" ? unitName(copy, target.unit) : undefined) ??
        (target?.scheduler === "cron" ? (target.scope === "root" ? copy.findingTitles.systemCron : copy.findingTitles.userCron) : undefined) ??
        (target?.scheduler ? copy.findingTitles.schedulerData(target.scheduler) : undefined) ??
        (finding.source ? readable(sourceLabels.get(finding.source))
          ?? (finding.source !== t.host && readable(finding.source) ? finding.source.replaceAll("-", " ") : undefined)
          : undefined) ??
        (finding.source === t.host ? copy.findingTitles.machineInventory : copy.findingTitles.inventorySource);
    }
    return { title, host, projectId, project: projectLabel(copy, { ...t, projectId, projectName }), finding };
  };
}
