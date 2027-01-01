import type { ClientAccountScope } from "./client-scope.js";
import type { ClientLimits } from "./client-limits.js";
import type { ClientUsage } from "./client-usage.js";
import fs from "node:fs/promises";
import { z } from "zod";
import { HubTokenStore } from "./store.js";
import { isPluginPrincipal } from "./plugin-principal.js";

/** What can stop a key before the provider does, in words for the operator who reads the answer. */
function describeThresholds(policy: { enabled: boolean; source: "default" | "operator"; purpose: "autopilot" | null }, limits: ClientLimits | null) {
  const own = limits === null ? null : ([["5 ч", "5 h", limits.minAccountRemaining5hPercent], ["неделя", "week", limits.minAccountRemainingWeeklyPercent]] as const)
    .filter(row => row[2] !== null);
  const list = (language: 0 | 1) => own!.map(row => `${row[language]} — ${row[2]}%`).join(", ");
  const byDefault = policy.source === "default";
  // An exception granted to a purpose-bound key covers Codex alone.
  const where = policy.enabled && policy.purpose ? " (Codex)" : "";
  return {
    ru: `Внутренний порог Pooler ${policy.enabled ? "на ключ не действует" : "действует на ключ"}${where}: ${byDefault ? "так по умолчанию" : "так решил оператор"}. ` +
      (own === null ? "Собственные пределы ключа не читаются, его запросы отклоняются."
        : own.length ? `Свой предел остатка: ${list(0)}.` : "Своего предела остатка нет."),
    en: `Pooler's internal threshold ${policy.enabled ? "does not apply" : "applies"} to this key${where}: ${byDefault ? "this is the default" : "an operator decided so"}. ` +
      (own === null ? "The key's own limits cannot be read, so its requests are refused."
        : own.length ? `Own remaining limit: ${list(1)}.` : "It has no remaining limit of its own."),
  };
}

export class ExternalClients {
  readonly tokens: HubTokenStore;
  constructor(directory: string, private readonly options: {
    /** Without it a client cannot be pointed at other accounts. */
    validateScope?: (scope: ClientAccountScope) => Promise<void>;
    usage?: Pick<ClientUsage, "snapshot" | "forget">;
    /** Frees what is saved for the conversations of a revoked client. */
    forgetRoutes?: (clientId: string) => Promise<void>;
    /** Closes the models that the owner opened for it: the next key of this name is another client. */
    closeModels?: (clientId: string) => Promise<void>;
  } = {}) { this.tokens = new HubTokenStore(directory); }
  async add(name: string, outputFile: string, projectId: string | null = null, purpose?: "autopilot", accountScope?:ClientAccountScope) {
    const id = this.id(name);
    const file = await fs.open(outputFile, "wx", 0o600);
    try { await file.writeFile(`${await this.tokens.forIssuedClient(id, projectId, purpose, accountScope)}\n`); }
    finally { await file.close(); }
  }
  async quotaPolicy(name: string, change?: unknown) {
    const id = this.id(name);
    const policy = await this.tokens.clientQuotaPolicy(id, change);
    return { ...policy, summary: describeThresholds(policy, (await this.tokens.clientLimitsPolicy(id)).limits) };
  }
  scopePolicy(name: string, change?: unknown) {
    return this.tokens.clientScopePolicy(this.id(name), change, this.options.validateScope);
  }
  async limitsPolicy(name: string, change?: unknown) {
    const { revision, ...policy } = await this.tokens.clientLimitsPolicy(this.id(name), change);
    return { ...policy, usage: this.options.usage?.snapshot(policy.hostId), revision };
  }
  async revoke(name: string) {
    const id = this.id(name);
    await this.tokens.remove(id);
    await this.options.closeModels?.(id);
    this.options.usage?.forget(id);
    await this.options.forgetRoutes?.(id);
  }
  private id(name: string) { return `external_${z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).parse(name)}`; }
}

export function combinedTokens(hosts: HubTokenStore, clients: HubTokenStore): Pick<HubTokenStore, "authenticate" | "authenticateContext" | "inspectContext" | "catalogRevision" | "validatesCredential" | "validatesThread" | "validatesAccountScope" | "allowsQuotaException" | "teamKeyThresholds" | "clientPolicy" | "list" | "projectForToken"> {
  return {
    clientPolicy(token) { return clients.clientPolicy(token); },
    catalogRevision(token) { return hosts.catalogRevision(token) ?? clients.catalogRevision(token); },
    allowsQuotaException(token, scope) { return clients.allowsQuotaException(token, scope); },
    teamKeyThresholds() { return clients.teamKeyThresholds(); },
    validatesThread(token, host, project, thread) { return hosts.validatesThread(token, host, project, thread); },
    validatesCredential(token) { return hosts.validatesCredential(token) || clients.validatesCredential(token); },
    validatesAccountScope(token, scope) { return hosts.validatesAccountScope(token, scope) || clients.validatesAccountScope(token, scope); },
    // The key of a plugin is for model requests, where the hub also checks that the plugin is still on.
    async inspectContext(token) {
      const context = await hosts.inspectContext(token) ?? await clients.inspectContext(token);
      return context && isPluginPrincipal(context.hostId) ? null : context;
    },
    async authenticateContext(token) { return await hosts.authenticateContext(token) ?? await clients.authenticateContext(token); },
    async authenticate(token) {
      const hostId = await hosts.authenticate(token) ?? await clients.authenticate(token);
      return hostId !== null && isPluginPrincipal(hostId) ? null : hostId;
    },
    async projectForToken(token) { return await hosts.projectForToken(token) ?? await clients.projectForToken(token); },
    async list() { return [...await hosts.list(), ...await clients.list()]; },
  };
}
