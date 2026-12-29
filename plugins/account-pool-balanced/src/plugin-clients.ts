import { z } from "zod";
import type { HubTokenStore } from "./store.js";
import { pluginIdOf, pluginPrincipal } from "./plugin-principal.js";

const CHECK_TIMEOUT_MS = 5_000;

export class PluginCheckUnavailable extends Error {
  constructor() { super("BB не ответил, повторите чуть позже / BB did not answer, try again shortly."); }
}

/** What a plugin may have of one provider now. */
export interface PluginAccess {
  projectId: string | null;
  /** The owner has closed the provider to the pool here, or null. */
  closed: "routing-disabled" | "external-pool" | null;
}

/** The project of a plugin by its principal. */
const savedProjectsSchema = z.record(z.string(), z.string().min(1).max(200));
type SavedProjects = z.infer<typeof savedProjectsSchema>;
interface Named { id: string; name: string }

/**
 * The keys of other plugins, and the project that the owner gave each of them. BB reports neither the
 * removal of a plugin nor its switch, so BB is asked. A plugin that is off loses its key and keeps its
 * project; a plugin that is gone loses both.
 */
export class PluginClients {
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: {
    tokens: Pick<HubTokenStore, "forHost" | "remove" | "pluginPrincipals">;
    plugins: (signal: AbortSignal) => Promise<ReadonlyArray<{ id: string; enabled: boolean }>>;
    projects: (signal: AbortSignal) => Promise<ReadonlyArray<Named>>;
    /** Frees what is saved for the conversations of a plugin that has lost its key. */
    forget: (principal: string) => Promise<void>;
    storage: { read(): Promise<unknown>; write(projects: SavedProjects): Promise<void> };
  }) {}

  token(principal: string): Promise<string> { return this.options.tokens.forHost(principal); }

  /** Asked for every request of a plugin: the first one after the plugin is off or gone ends its key. */
  async admit(principal: string): Promise<{ projectId: string | null } | null> {
    const project = this.projectOf(principal);
    // Only a plugin that is on needs it.
    project.catch(() => undefined);
    const plugins = await this.plugins();
    if (plugins.get(pluginIdOf(principal))) return { projectId: await project };
    await this.revoke(principal);
    if (!plugins.has(pluginIdOf(principal))) await this.unbind([principal]);
    return null;
  }

  /** Ends the keys of all plugins that are off or gone, and forgets the projects of those that are gone. */
  async prune(): Promise<void> {
    const principals = this.options.tokens.pluginPrincipals(), bound = Object.keys(await this.saved());
    if (!principals.length && !bound.length) return;
    const plugins = await this.plugins();
    for (const principal of principals) if (!plugins.get(pluginIdOf(principal))) await this.revoke(principal);
    await this.unbind(bound.filter(principal => !plugins.has(pluginIdOf(principal))));
  }

  /** The project whose rules hold for this plugin now. A project that is deleted counts as none. */
  async projectOf(principal: string): Promise<string | null> {
    const id = (await this.saved())[principal];
    return id !== undefined && (await this.projects()).has(id) ? id : null;
  }

  /** What the owner has set, by principal. The name is null when the project is deleted. */
  async bound(): Promise<Map<string, { id: string; name: string | null }>> {
    const saved = Object.entries(await this.saved());
    if (!saved.length) return new Map();
    const projects = await this.projects();
    return new Map(saved.map(([principal, id]) => [principal, { id, name: projects.get(id) ?? null }]));
  }

  /** For the owner only: shows the project of a plugin, sets it or, with null, takes it away. */
  async project(pluginId: string, change?: string | null) {
    const principal = pluginPrincipal(pluginId);
    if (principal === null || (!Object.hasOwn(await this.saved(), principal) || change) && !(await this.plugins()).has(pluginId))
      throw Error(`Плагина «${pluginId}» нет в этом BB, имя указывается как в bb plugin list / Plugin "${pluginId}" does not exist in this BB; use its id from bb plugin list.`);
    if (change) {
      if (!(await this.projects()).has(change))
        throw Error(`Проекта «${change}» нет в этом BB, id есть в bb project list / Project "${change}" does not exist in this BB; bb project list shows the ids.`);
      await this.change(saved => ({ ...saved, [principal]: change }));
    } else if (change === null) await this.unbind([principal]);
    const project = (await this.bound()).get(principal);
    const name = project?.name ?? project?.id;
    return {
      pluginId, projectId: project?.id ?? null, projectName: project?.name ?? null,
      state: !project ? "none" as const : project.name === null ? "project-deleted" as const : "set" as const,
      summary: !project ? {
        ru: `Проект плагина ${pluginId} не задан: аккаунты, открытые только выбранным проектам, он не получает.`,
        en: `Plugin ${pluginId} has no project: it does not get accounts that are limited to selected projects.`,
      } : project.name === null ? {
        ru: `Проект ${name} удалён, и плагин ${pluginId} работает как без проекта.`,
        en: `Project ${name} is deleted, so plugin ${pluginId} works as one without a project.`,
      } : {
        ru: `Запросы плагина ${pluginId} считаются запросами проекта «${name}».`,
        en: `Requests of plugin ${pluginId} count as requests of project "${name}".`,
      },
    };
  }

  private async revoke(principal: string): Promise<void> {
    await this.options.tokens.remove(principal);
    await this.options.forget(principal);
  }

  private async saved(): Promise<SavedProjects> {
    // An unreadable record gives no access: it counts as no project.
    return savedProjectsSchema.safeParse(await this.options.storage.read()).data ?? {};
  }

  private async unbind(principals: readonly string[]): Promise<void> {
    if (principals.length) await this.change(saved => Object.fromEntries(Object.entries(saved).filter(([key]) => !principals.includes(key))));
  }

  /** One change after another, each on what the former one has saved. */
  private change(next: (saved: SavedProjects) => SavedProjects): Promise<void> {
    const write = this.writing.then(async () => this.options.storage.write(next(await this.saved())));
    this.writing = write.catch(() => undefined);
    return write;
  }

  private async plugins(): Promise<Map<string, boolean>> {
    return new Map((await this.ask(this.options.plugins)).map(plugin => [plugin.id, plugin.enabled]));
  }

  private async projects(): Promise<Map<string, string>> {
    return new Map((await this.ask(this.options.projects)).map(project => [project.id, project.name]));
  }

  /** This plugin and the personal project are always on their lists, so an empty one is not an answer. */
  private async ask<T>(list: (signal: AbortSignal) => Promise<readonly T[]>): Promise<readonly T[]> {
    let rows;
    try { rows = await list(AbortSignal.timeout(CHECK_TIMEOUT_MS)); }
    catch { throw new PluginCheckUnavailable(); }
    if (!rows.length) throw new PluginCheckUnavailable();
    return rows;
  }
}
