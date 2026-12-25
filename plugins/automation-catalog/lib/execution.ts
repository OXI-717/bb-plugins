import type { Copy } from "../copy";
import type { CatalogTask } from "../src/catalog-types";

export const unlinkedProject = "__catalog_unlinked_project__";
export function projectLabel(t: Copy, task: CatalogTask): string {
  if (!task.projectId) return task.projectName ? t.project.notInBb(task.projectName) : t.project.none;
  return task.projectId === "proj_personal" ? t.project.personal : task.projectName || t.project.unnamed;
}
export function modelLabel(t: Copy, task: CatalogTask): string {
  const agent = task.agent;
  if (agent?.modelSource === "existing-thread") return t.model.fromThread(agent.model || t.model.unset);
  if (agent || task.executor === "agent") return `${t.model.label(agent?.model || t.model.notReported)}${agent?.provider ? ` · ${agent.provider}` : ""}`;
  return t.model.unchecked;
}
