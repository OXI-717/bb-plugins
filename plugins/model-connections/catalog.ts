import { copy, type DetailCode } from "./copy";

export interface CatalogProvider {
  id: string;
  name: string;
  available: boolean;
  logoUrl: string | null;
  icon: string;
  /** Set by BB for a provider that runs in its server and occupies no machine. */
  placement?: "server";
  /** Only for such a provider: how many models it offers now, null when the check failed. */
  modelCount?: number | null;
}
export interface PoolSnapshot {
  routing: Record<string, boolean>;
  accounts: { provider: string; enabled: boolean }[];
}
export interface Connection extends Omit<CatalogProvider, "modelCount"> {
  group: "local" | "pool";
  selectable: boolean;
  hidden: boolean;
  detail: string;
  detailCode: DetailCode;
  mark: string | null;
}
export const pooledRoutes: Readonly<Record<string, string>> = {
  codex: "codex",
  "claude-code": "claude",
  "acp-oxi-cursor": "cursor",
  "acp-oxi-devin-pool": "devin",
  "acp-opencode-kimi": "kimi",
  "acp-opencode-kimi-highspeed": "kimi",
  "acp-opencode-zai": "zai",
  "acp-opencode-go": "opencode-go",
  "acp-opencode-neuraldeep": "neuraldeep",
  "acp-agy": "agy",
};
// The pool keeps Antigravity accounts in a list of their own and does not show it to other
// plugins. For this route the sign-in state that BB reports stands in for the account check.
const accountsNotReported = "agy";
const signInProblems: Readonly<Record<string, DetailCode>> = {
  unauthenticated: "loginRequired",
  expired: "reloginRequired",
  unsupported_version: "updateRequired",
};
const marks: Readonly<Record<string, string>> = {
  kimi: "K",
  zai: "GLM",
  "opencode-go": "Go",
  devin: "D",
  cursor: "↗",
};
/** A short mark for a pooled connection that BB draws with its general tool icon. */
export function markOf(id: string, logoUrl: string | null, icon: string): string | null {
  const key = pooledRoutes[id];
  return !logoUrl && icon === "Toolbox" && key ? (marks[key] ?? null) : null;
}
export function classifyConnections(
  providers: CatalogProvider[],
  states: ReadonlyMap<string, string>,
  pool: PoolSnapshot | null,
  hidden: string[],
  bypassedProvider: string | null,
  /** Without a pool answer: it did not come in time, which says nothing about the pool itself. */
  poolTimedOut = false,
): Connection[] {
  const seen = new Set<string>();
  const rows: Connection[] = [];
  for (const { modelCount, ...p } of providers) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    const key = pooledRoutes[p.id];
    const dedicated =
      key !== undefined && p.id !== "codex" && p.id !== "claude-code";
    const local =
      key === undefined ||
      (!dedicated &&
        (pool?.routing[key] === false || bypassedProvider === p.id));
    const state = states.get(p.id) ?? "unknown";
    // Such a provider may report no health at all. BB calls it available before any
    // sign-in too, so only a model that can be chosen shows that it works.
    const onServer =
      local &&
      p.placement === "server" &&
      (state === "unknown" || state === "ready");
    const configured =
      key !== undefined &&
      pool?.routing[key] === true &&
      (key === accountsNotReported
        ? state === "ready"
        : pool.accounts.some((a) => a.provider === key && a.enabled));
    let detailCode: DetailCode = local
      ? "needsCheck"
      : pool === null
        ? poolTimedOut
          ? "poolTimeout"
          : "poolUnavailable"
        : pool.routing[key] !== true
          ? "routeDisabled"
          : !configured
            ? key === accountsNotReported
              ? (signInProblems[state] ?? "needsCheck")
              : "noEnabledAccounts"
            : "viaPool";
    if (onServer) {
      if (modelCount) detailCode = "onServer";
      else if (modelCount === 0) detailCode = "serverNoModels";
    } else if (local && state === "ready") detailCode = "localAuth";
    if (state === "not_installed") detailCode = "notInstalled";
    else if (local) detailCode = signInProblems[state] ?? detailCode;
    if (!p.available) detailCode = "connectionUnavailable";
    rows.push({
      ...p,
      group: local ? "local" : "pool",
      hidden: hidden.includes(p.id),
      selectable:
        p.available &&
        state !== "not_installed" &&
        (onServer ? !!modelCount : local ? state === "ready" : !!configured),
      detail: copy.ru.details[detailCode],
      detailCode,
      mark: markOf(p.id, p.logoUrl, p.icon),
    });
  }
  return rows;
}
