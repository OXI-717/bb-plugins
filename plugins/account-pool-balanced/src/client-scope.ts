import { createHash } from "node:crypto";
import { z } from "zod";
import type { AccountEgress, AccountRoute } from "./account-egress.js";
import type { AccountStore } from "./store.js";

// An operator-issued server authority. No request header/body can supply it.
const accountIds = z.array(z.string().uuid()).max(32).transform(ids => [...new Set(ids)].sort());
const egress = z.object({id:z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),version:z.number().int().positive()}).strict();
export const clientAccountScopeSchema = z.discriminatedUnion("schema", [z.object({
  schema: z.literal("bb-account-pool/client-account-scope/1"),
  accountIds, egress,
}).strict(), z.object({
  schema: z.literal("bb-account-pool/client-proxy-scope/1"),
  accountIds, egress,
}).strict()]);
export type ClientAccountScope = z.infer<typeof clientAccountScopeSchema>;
/** Whether this host stands for a client that the operator issued a key to, not for a machine of BB. */
/** How the request records name a machine or an issued key: from its id, never from a token. */
export const clientHash = (hostId: string): string => createHash("sha256").update(hostId).digest("hex").slice(0, 24);

export const isExternalClient = (hostId: string): boolean => hostId.startsWith("external_");
export function inClientScope(id:string, scope?:ClientAccountScope):boolean {
  return scope === undefined || scope.accountIds.includes(id);
}
/** Refuse a scope that could never be served. Requests stay subject to the checks below. */
export async function assertClientScopeRoutable(scope:ClientAccountScope, accounts:Pick<AccountStore,"list">, egress:Pick<AccountEgress,"snapshot"|"currentUsageRoute">):Promise<void> {
  const known = new Set((await accounts.list()).map(account => account.id));
  if (!scope.accountIds.every(id => known.has(id))) throw Error("The scope names an account that this pool does not have.");
  const profile = egress.snapshot().profiles.find(({id, version}) => id === scope.egress.id && version === scope.egress.version);
  if (!profile || (scope.schema === "bb-account-pool/client-proxy-scope/1" && profile.transport !== "http-connect"))
    throw Error("The egress profile is unknown or does not fit this scope mode.");
  for (const id of scope.accountIds) {
    if (await egress.currentUsageRoute(id) !== JSON.stringify([profile.id, profile.version]))
      throw Error("Every account of the scope must be bound to its egress profile on this server.");
  }
}
export function requiresClientVpn(scope?:ClientAccountScope):boolean {
  return scope?.schema === "bb-account-pool/client-account-scope/1";
}
/** Whether the account still has the exit that the scope names. Enough only where nothing leaves the server. */
export function clientRouteBound(route:AccountRoute, scope?:ClientAccountScope):boolean {
  return scope === undefined || route.assigned && route.profile !== null &&
    route.profile.id === scope.egress.id && route.profile.version === scope.egress.version &&
    route.profile.failure === "closed";
}
export function clientRouteAllowed(route:AccountRoute, scope?:ClientAccountScope,accountId?:string,now?:number):boolean {
  return scope === undefined || clientRouteBound(route,scope) && route.profile !== null &&
    (scope.schema === "bb-account-pool/client-proxy-scope/1" ? route.profile.transport === "http-connect" :
      route.profile.transport === "ssh-connect" ? route.profile.assurance === "proxy-enforced" :
      accountId!==undefined && now!==undefined && Number.isFinite(now) && inClientScope(accountId,scope) &&
      route.scopeAccepted?.(accountId,now)===true) &&
    route.fetch(true) !== undefined;
}
