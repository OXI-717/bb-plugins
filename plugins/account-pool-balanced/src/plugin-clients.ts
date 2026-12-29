import type { HubTokenStore } from "./store.js";
import { pluginIdOf } from "./plugin-principal.js";

const CHECK_TIMEOUT_MS = 5_000;

export class PluginCheckUnavailable extends Error {
  constructor() { super("BB did not say whether the plugin is on."); }
}

/** The keys of other plugins. BB reports neither the removal of a plugin nor its switch, so BB is asked. */
export class PluginClients {
  constructor(private readonly options: {
    tokens: Pick<HubTokenStore, "forHost" | "remove" | "pluginPrincipals">;
    installed: (signal: AbortSignal) => Promise<ReadonlyArray<{ id: string; enabled: boolean }>>;
    /** Frees what is saved for the conversations of a plugin that has lost its key. */
    forget: (principal: string) => Promise<void>;
  }) {}

  token(principal: string): Promise<string> { return this.options.tokens.forHost(principal); }

  /** Asked for every request of a plugin: the first one after the plugin is off or gone ends its key. */
  async admits(principal: string): Promise<boolean> {
    if ((await this.enabled()).has(pluginIdOf(principal))) return true;
    await this.revoke(principal);
    return false;
  }

  /** Ends the keys of all plugins that are off or gone. */
  async prune(): Promise<void> {
    const principals = this.options.tokens.pluginPrincipals();
    if (!principals.length) return;
    const enabled = await this.enabled();
    for (const principal of principals) if (!enabled.has(pluginIdOf(principal))) await this.revoke(principal);
  }

  private async revoke(principal: string): Promise<void> {
    await this.options.tokens.remove(principal);
    await this.options.forget(principal);
  }

  private async enabled(): Promise<Set<string>> {
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    let plugins;
    try { plugins = await this.options.installed(signal); }
    catch { throw new PluginCheckUnavailable(); }
    // This plugin is on the list itself, so an empty one is not an answer.
    if (!plugins.length) throw new PluginCheckUnavailable();
    return new Set(plugins.filter(plugin => plugin.enabled).map(plugin => plugin.id));
  }
}
