import type { AccountProjects } from "./contracts.js";
type ProjectAccount = { role: "primary" | "reserve"; drainOnce?: boolean; drainAllProjects?: boolean; projects?: AccountProjects };
export function projectRule(account: ProjectAccount, projectId: string | null) {
  return projectId === null ? undefined : account.projects?.rules.find(rule => rule.projectId === projectId);
}
export function projectRole(account: ProjectAccount, projectId: string | null): "primary" | "reserve" {
  const role = projectRule(account, projectId)?.role;
  return role === undefined || role === "inherit" ? account.role : role;
}
/** The owner's temporary admission to every project. Needs both switches: the second one alone admits nothing. */
export function drainsAllProjects(account: Pick<ProjectAccount, "drainOnce" | "drainAllProjects">): boolean {
  return account.drainOnce === true && account.drainAllProjects === true;
}
export function projectTier(account: ProjectAccount, projectId: string | null): number | null {
  // Above every project and general group, and outside the reserve tiers (2 and 5)
  // that the selector moves up by one before a weekly reset.
  if (drainsAllProjects(account)) return -1;
  const rule = projectRule(account, projectId);
  if (account.projects?.onlySelected && account.projects.rules.length > 0 && !rule) return null;
  // Manual drain alone changes priority only inside its project/general group.
  // Project access is evaluated first and a plain drain flag cannot widen it.
  return (rule ? 0 : 3) + (account.drainOnce ? 0 : projectRole(account, projectId) === "reserve" ? 2 : 1);
}
/** The account's own rules admit the project, with or without the temporary admission. */
export function admittedByRules(account: ProjectAccount, projectId: string | null): boolean {
  return projectTier({ ...account, drainAllProjects: false }, projectId) !== null;
}
/** Only the temporary admission lets this project in, so nothing durable may be built on it. */
export function admittedByDrainOnly(account: ProjectAccount, projectId: string | null): boolean {
  return drainsAllProjects(account) && !admittedByRules(account, projectId);
}
