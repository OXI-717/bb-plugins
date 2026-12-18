import type { ClientAccountScope } from "./client-scope.js";
import fs from "node:fs/promises";
import { z } from "zod";
import { HubTokenStore } from "./store.js";

export class ExternalClients {
  readonly tokens: HubTokenStore;
  constructor(directory: string) { this.tokens = new HubTokenStore(directory); }
  async add(name: string, outputFile: string, projectId: string | null = null, purpose?: "autopilot", accountScope?:ClientAccountScope) {
    const id = this.id(name);
    const file = await fs.open(outputFile, "wx", 0o600);
    try { await file.writeFile(`${await this.tokens.forIssuedClient(id, projectId, purpose, accountScope)}\n`); }
    finally { await file.close(); }
  }
  quotaPolicy(name: string, change?: unknown) {
    return this.tokens.clientQuotaPolicy(this.id(name), change);
  }
  async revoke(name: string) {
    await this.tokens.remove(this.id(name));
  }
  private id(name: string) { return `external_${z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).parse(name)}`; }
}

export function combinedTokens(hosts: HubTokenStore, clients: HubTokenStore): Pick<HubTokenStore, "authenticate" | "authenticateContext" | "inspectContext" | "catalogRevision" | "validatesCredential" | "validatesThread" | "validatesAccountScope" | "allowsQuotaException" | "list" | "projectForToken"> {
  return {
    catalogRevision(token) { return hosts.catalogRevision(token) ?? clients.catalogRevision(token); },
    allowsQuotaException(token, scope) { return clients.allowsQuotaException(token, scope); },
    validatesThread(token, host, project, thread) { return hosts.validatesThread(token, host, project, thread); },
    validatesCredential(token) { return hosts.validatesCredential(token) || clients.validatesCredential(token); },
    validatesAccountScope(token, scope) { return hosts.validatesAccountScope(token, scope) || clients.validatesAccountScope(token, scope); },
    async inspectContext(token) { return await hosts.inspectContext(token) ?? await clients.inspectContext(token); },
    async authenticateContext(token) { return await hosts.authenticateContext(token) ?? await clients.authenticateContext(token); },
    async authenticate(token) { return await hosts.authenticate(token) ?? await clients.authenticate(token); },
    async projectForToken(token) { return await hosts.projectForToken(token) ?? await clients.projectForToken(token); },
    async list() { return [...await hosts.list(), ...await clients.list()]; },
  };
}
