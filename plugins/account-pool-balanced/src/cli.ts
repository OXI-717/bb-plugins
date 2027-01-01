import {
  adminJournalListInputSchema,
  type AdminJournal,
  type AdminJournalEntry,
} from "./admin-journal.js";
import type { ModelAccessReport, ModelPair } from "./model-access-wire.js";
import { modelRulesSchema } from "./model-rules.js";
import {nativeProbeInputSchema} from './native-probe-wire.js';
import { clientAccountScopeSchema } from "./client-scope.js";
import type { NativeAccountChat, NativeAccountChats } from "./native-chats-wire.js";
import type {MaintenanceStatus,PoolMaintenance} from './maintenance.js';
import {z} from 'zod';
import type {CursorStream} from './network-flights.js';
import {guardProbeSchema,type GuardProbeInput, type runGuardProbe} from './guard-server.js';
import type { AccountEgress } from "./account-egress.js";
import type { BbPluginApi, PluginCliResult } from "@get-bb/plugin-sdk";
import { setTimeout as wait } from "node:timers/promises";
import {
  accountAddInputSchema,
  providerReadinessSchema,
  accountProjectsSchema,
  accountCapInputSchema,
  accountIdInputSchema,
  accountRoleInputSchema,
  accountPriorityInputSchema,
  accountReorderInputSchema,
  accountPoolConfigSetInputSchema,
  bypassInputSchema,
  codexLoginPollInputSchema,
  loginCompleteInputSchema,
  modelFamilySchema,
  providerSchema,
  type PoolProvider,
  tokenRotateInputSchema,
  routingSetInputSchema,
  type AccountPoolConfig,
  type AccountPoolConfigController,
  type AccountPoolConfigSetInput,
  type AccountSummary,
  type FamilyQuota,
  type LimitWindow,
  type ModelFamily,
  type PoolStatusReport,
  attestNativeLeaseCommand,
  nativeCheckStoppedInputSchema, NATIVE_KEPT_REASON_TEXT, type NativeCheckStoppedResult,
} from "./contracts.js";
import type { PoolOperations } from "./operations.js";
import type { RefusalReport } from "./refusal-history.js";
import type {createBrowserRouter} from "./browser-host.js";
import { listBrowserProfiles, openAccountBrowser } from "./browser-profiles.js";
import type { ClaudeOAuthLogin } from "./oauth-login.js";
import type { CodexDeviceLogin } from "./codex-device-login.js";
import type { GrokDeviceLogin } from "./grok-device-login.js";
import type { ExternalClients } from "./external-clients.js";
import type { PluginClients } from "./plugin-clients.js";
import type {NativeEgress} from './native-egress.js';
import type {NativeSessions} from './native-sessions.js';
import {NATIVE_UNAVAILABLE_TEXT,nativePauseMinutesSchema,type NativeAccountSummary} from './native-accounts.js';

interface ParsedFlags {
  booleans: Set<string>;
  values: Map<string, string>;
}

const HELP = [
  "  bb pool maintenance status [--owner <uuid>] --json",
  "  bb pool maintenance <acquire-graceful|acquire-upgrade|seal-upgrade|acquire|interrupt|release> --owner <uuid> --json",
  "Usage:",
  "  bb pool egress status --json",
  "  bb pool egress display-name <profile-id> <version> <name>",
  "  bb pool egress timezone <profile-id> <version> <IANA-timezone|auto>",
  "  bb pool egress configure <profile-json>",
  "  bb pool egress bind <account-id> <profile-id> <version>",
  "  bb pool egress unbind <account-id>",
  "  bb pool egress <retire|restore> <profile-id> <version>",
  "  bb pool account add --provider claude --import [--label <text>] [--priority <n>]",
  "  bb pool account add --provider codex --import [--label <text>] [--priority <n>]",
  "  bb pool account add --provider <claude|codex|grok|agy> --draft --email <email> [--label <name>]",
  "  bb pool account add --provider claude --login",
  "  bb pool account add --provider codex --login [--account-id <id>]",
  "  bb pool account add --provider grok --login [--account-id <id>]",
  "  bb pool account login-poll --session <id> [--provider codex|grok]",
  "  printf '%s\\n' \"$CLAUDE_AUTH_CODE\" | bb pool account login-complete --session <id> --code-stdin",
  "  bb pool account add --provider claude --api-key-stdin [--label <text>] [--priority <n>]",
  "  bb pool account add --provider <kimi|zai|opencode-go|neuraldeep|cursor|devin|grok> --api-key-stdin [--label <text>] [--priority <n>]",
  "  bb pool account list [--json]",
  "  bb pool account remove <id>",
  "  bb pool account enable <id>",
  "  bb pool account disable <id>",
  "  bb pool account chats [<id>] [--json]",
  "  bb pool account priority <id> <n>",
  "  bb pool account role <id> <primary|reserve>",
  '  bb pool account projects <id> <JSON|off>',
  "  bb pool account cap <id> <early> <late>",
  "  bb pool account cap <id> off",
  "  bb pool account reorder <claude|codex|kimi|zai|opencode-go|neuraldeep|agy|cursor|devin|grok> <id>...",
  "  bb pool account refresh <id>",
  "  bb pool status [--json]",
  "  bb pool status --read-only [--project <id>] --json",
  "  bb pool status --read-only --monitor --json",
  "  bb pool status --read-only --all-projects --json",
  "  bb pool readiness --read-only [--project <id>] --json",
  "  bb pool readiness [--project <id>] [--json]",
  '  bb pool native status --json',
  '  bb pool native leases --json',
  '  bb pool native preflight <target-json>',
  '  bb pool native configure <executor-json>',
  '  bb pool native remove <account-id> --confirmed',
  '  bb pool native prefer <executor-id> (obsolete: use account priority)',
  '  bb pool native mode <managed|off>',
  '  bb pool native reserve <account-id> [JSON|off]',
  '  bb pool native pause <host-id> [--minutes <1-30>] --json',
  '  bb pool native resume <host-id> --json',
  '  bb pool native pauses --json',
  '  bb pool native work-gateway <http://127.0.0.1:port|off>',
  '  bb pool native check-stopped <lease-id>',
  '  bb pool native attest-stopped <lease-id> --confirmed',
  "  bb pool stream-probe --thread <id> [--interrupt-request <uuid> --confirm] [--json]",
  "  bb pool diagnostics --from <UTC-hour> --to <UTC-hour> [--compare-previous] [--json]",
  "  bb pool observations [--json]",
  "  bb pool guard-probe --provider cursor [--delay-stage guard-rpc] [--delay-ms 4100] [--delay-attempts first|all] [--json]",
  "  bb pool history [--offset <0..65536>] [--limit <1..200>] [--json]",
  "  bb pool journal [--provider <provider>] [--account <id>] [--limit <1..200>] [--offset <0..10000>] [--json]",
  "  bb pool models [--json]",
  "  bb pool refusals [--days <1..30>] [--provider <provider>] [--json]",
  "  bb pool routing <claude|codex|kimi|zai|opencode-go|neuraldeep|agy|cursor|devin|grok> [--off]",
  "  bb pool config",
  "  bb pool config set <anthropicUpstreamBaseUrl|codexUpstreamBaseUrl|kimiUpstreamBaseUrl|zaiUpstreamBaseUrl|opencodeGoUpstreamBaseUrl|opencodeFreeUpstreamBaseUrl|neuraldeepUpstreamBaseUrl|cursorUpstreamBaseUrl|devinUpstreamBaseUrl|grokUpstreamBaseUrl|maxConcurrentRequestsPerAccount|codexHostCatalogs|codexScopedReplayWindowMs|codexScopedReplayProjectId|claudeRequestStartIntervalMs|nativeQuotaRefreshSeconds|pinnedFailover|busyOverflow|switchThreshold|fiveHourSwitchThreshold|weeklySwitchThreshold|routingStrategy|reserveDrainHours|restDays|vpnOnlyProviders|vpnStatusFile|browserHostId|vpnGuardEnabled> <value>",
  "  bb pool token rotate --machine <id-or-name>",
  "  bb pool client add <name> --output <new-private-file-on-server> [--project <project-id>] [--purpose autopilot] [--account-scope-json <json>]",
  "  bb pool client revoke <name>",
  "  bb pool client codex-quota <name> [--change-json <json>]",
  "  bb pool client scope <name> [--change-json <json>]",
  "  bb pool client limits <name> [--change-json <json>]",
  "  bb pool client project <plugin-id> [--project <project-id>|--off]",
  "  bb pool bypass <thread-id> [--off]",
  "  bb pool browser open <id|email|label> [--url <url>]",
  "  bb pool browser list [--json]",
  "",
  "Accounts run sequentially by priority, then order added. The current fallback stays active until unavailable.",
  "Reorder includes every account for the provider and changes the next failover sequence; existing conversations stay pinned.",
].join("\n");

function parseFlags(
  argv: readonly string[],
  allowedBooleans: readonly string[],
  allowedValues: readonly string[],
): ParsedFlags {
  const booleans = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined || !arg.startsWith("--")) {
      throw new Error(`Unexpected argument ${JSON.stringify(arg)}.`);
    }
    const name = arg.slice(2);
    if (booleans.has(name) || values.has(name)) {
      throw new Error(`Duplicate flag --${name}.`);
    }
    if (allowedBooleans.includes(name)) {
      booleans.add(name);
      continue;
    }
    if (!allowedValues.includes(name))
      throw new Error(`Unknown flag --${name}.`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`--${name} requires a value.`);
    }
    values.set(name, value);
    index += 1;
  }
  return { booleans, values };
}

function formatReset(value: number | null): string {
  return value === null ? "-" : new Date(value).toISOString();
}

function formatUtilization(value: number | null): string {
  return value === null ? "-" : `${Math.round(value * 100)}%`;
}

function familyLabel(family: ModelFamily): string {
  return family[0]?.toUpperCase() + family.slice(1);
}

function formatWindowLabel(window: LimitWindow): string {
  if (window.windowMinutes === null) return window.slot;
  if (window.windowMinutes % 1_440 === 0)
    return `${window.windowMinutes / 1_440}d`;
  if (window.windowMinutes % 60 === 0) return `${window.windowMinutes / 60}h`;
  return `${window.windowMinutes}m`;
}

function formatLimitWindows(windows: readonly LimitWindow[]): string {
  if (windows.length === 0) return "-";
  return windows
    .map(
      (window) =>
        `${formatWindowLabel(window)}=${formatUtilization(window.utilization ?? (window.status?.toLowerCase() === "rejected" ? 1 : null))} ${window.resetAt === null ? "reset unknown" : formatReset(window.resetAt)}`,
    )
    .join("; ");
}

function formatFamilyQuota(quota: FamilyQuota | null): string {
  if (quota === null) return "-";
  return [
    formatUtilization(quota.utilization),
    quota.status ?? "-",
    formatReset(quota.resetAt),
    quota.source,
  ].join(" ");
}

function formatModelGroup(group: NonNullable<NativeAccountSummary["modelGroups"]>[number] | undefined): string {
  if (!group) return "-";
  const closed = group.state === undefined || group.state === "open" || group.state === "quota-unknown" ? []
    : [`${group.state}${group.opensAt == null ? "" : ` until ${formatReset(group.opensAt)}`}`];
  return [...([["5h", group.fiveHour], ["7d", group.weekly]] as const).flatMap(([label, scale]) => scale === null ? []
    : [`${label}=${formatUtilization(scale.utilization)} ${scale.resetAt === null ? "not started" : formatReset(scale.resetAt)}`]), ...closed].join("; ");
}

function formatAccounts(accounts: readonly (AccountSummary | NativeAccountSummary)[]): string {
  if (accounts.length === 0) return "No accounts configured.";
  const families = modelFamilySchema.options.filter((family) =>
    accounts.some((account) => account.familyWeekly[family] !== null),
  );
  // Accounts of the official Google client: two groups of models, each with windows of its own.
  const groupsOf = (account: AccountSummary | NativeAccountSummary) => "modelGroups" in account ? account.modelGroups ?? [] : [];
  const groups = [...new Set(accounts.flatMap(account => groupsOf(account).map(({ name }) => name)))];
  return [
    [
      "ID",
      "Label",
      "Email",
      "Provider",
      "Kind",
      "Enabled",
      "Priority",
      "Role",
      "Cap",
      "5h",
      "5h reset",
      "7d",
      "7d reset",
      "Windows",
      ...families.map(familyLabel),
      ...groups,
      "Status",
    ].join("\t"),
    ...accounts.map((account) =>
      [
        account.id,
        account.label,
        account.email ?? "-",
        account.provider,
        account.kind,
        String(account.enabled),
        String(account.priority),
        account.role,
        formatCap(account.cap),
        formatUtilization(account.fiveHourUtilization),
        formatReset(account.fiveHourResetAt),
        formatUtilization(account.sevenDayUtilization),
        formatReset(account.sevenDayResetAt),
        formatLimitWindows(account.limitWindows),
        ...families.map((family) =>
          formatFamilyQuota(account.familyWeekly[family]),
        ),
        ...groups.map(name => formatModelGroup(groupsOf(account).find(group => group.name === name))),
        account.status,
      ].join("\t"),
    ),
  ].join("\n");
}

function formatStatus(status: Omit<PoolStatusReport, "accounts"> & { accounts: readonly (AccountSummary | NativeAccountSummary)[] }): string {
  return [
    `Route: ${status.route}`,
    `Accepting: ${status.accepting}`,
    `Enabled accounts: ${status.enabledAccountCount}`,
    `In flight: ${status.inFlight}`,
    ...(status.customUpstreams ?? []).map(({ name, host, allowed }) =>
      `Custom address: ${name} uses ${host}, not the provider's own server${allowed ? "" : ". Requests are not sent there"}`),
    ...(status.uncertainNativeLeases ?? []).map(lease =>
      `Native stop unconfirmed: ${lease.executorId} (${lease.kind}), age ${Math.floor(lease.ageMs / 1000)} s.${lease.reason ? ` Kept: ${NATIVE_KEPT_REASON_TEXT[lease.reason]} (${lease.reason}).` : ''} Verify: bb pool native check-stopped ${lease.leaseId}. Manual confirmation: ${attestNativeLeaseCommand(lease.leaseId)}`),
    ...(status.routeTracking?[`Route tracking: ${status.routeTracking.decisions}/${status.routeTracking.maxDecisions} decisions; ${status.routeTracking.bytes}/${status.routeTracking.maxBytes} bytes${status.routeTracking.archived?`; ${status.routeTracking.archived}/${status.routeTracking.maxArchived} archived`:''}`]:[]),
    ...(status.historyCapacity?[`History: ${status.historyCapacity.rows}/${status.historyCapacity.maxRows} rows; byte limit ${status.historyCapacity.maxBytes}`]:[]),
    "",
    "Machine tokens:",
    ...(status.hosts.length === 0
      ? ["None minted."]
      : status.hosts.map(
          (host) =>
            `${host.hostName ?? host.hostId}\t${new Date(host.mintedAt).toISOString()}\t${host.lastUsedAt === null ? "never" : new Date(host.lastUsedAt).toISOString()}${
              host.project ? `\tproject ${host.project.name ?? `${host.project.id} (deleted)`}` : ""}`,
        )),
    "",
    "Recently routed threads without a local Claude login:",
    ...(status.routedThreadsWithoutLocalLogin.length === 0
      ? ["None."]
      : status.routedThreadsWithoutLocalLogin.map(
          (thread) =>
            `${thread.threadId}\t${thread.hostName ?? thread.hostId}\t${thread.localClaudeStatus}`,
        )),
    "",
    formatAccounts(status.accounts),
  ].join("\n");
}

function formatConfig(config: AccountPoolConfig): string {
  return [
    `anthropicUpstreamBaseUrl: ${config.anthropicUpstreamBaseUrl}`,
    `codexUpstreamBaseUrl: ${config.codexUpstreamBaseUrl}`,
    `kimiUpstreamBaseUrl: ${config.kimiUpstreamBaseUrl}`,
    `zaiUpstreamBaseUrl: ${config.zaiUpstreamBaseUrl}`,
    `opencodeGoUpstreamBaseUrl: ${config.opencodeGoUpstreamBaseUrl}`,
    `opencodeFreeUpstreamBaseUrl: ${config.opencodeFreeUpstreamBaseUrl}`,
    `neuraldeepUpstreamBaseUrl: ${config.neuraldeepUpstreamBaseUrl}`,
    `cursorUpstreamBaseUrl: ${config.cursorUpstreamBaseUrl}`,
    `devinUpstreamBaseUrl: ${config.devinUpstreamBaseUrl}`,
    `grokUpstreamBaseUrl: ${config.grokUpstreamBaseUrl}`,
    `vpnGuardEnabled: ${config.vpnGuardEnabled}`,
    `vpnOnlyProviders: ${config.vpnOnlyProviders.join(",") || "none"}`,
    `vpnStatusFile: ${config.vpnStatusFile ?? "default local guard file"}`,
    `nativeQuotaRefreshSeconds: ${config.nativeQuotaRefreshSeconds}`,
    `browserHostId: ${config.browserHostId ?? "local"}`,
    ...(config.codexHostCatalogs ? [`codexHostCatalogs: ${JSON.stringify(config.codexHostCatalogs)}`] : []),
    `codexScopedReplayProjectId: ${config.codexScopedReplayProjectId ?? "null"}`,
    `codexScopedReplayWindowMs: ${config.codexScopedReplayWindowMs}`,
    `maxConcurrentRequestsPerAccount: ${config.maxConcurrentRequestsPerAccount}`,
    `claudeRequestStartIntervalMs: ${config.claudeRequestStartIntervalMs}`,
    `pinnedFailover: ${config.pinnedFailover}`,
    `busyOverflow: ${config.busyOverflow}`,
    `switchThreshold: ${config.switchThreshold}`,
    `fiveHourSwitchThreshold: ${config.fiveHourSwitchThreshold ?? "inherit"}`,
    `weeklySwitchThreshold: ${config.weeklySwitchThreshold ?? "inherit"}`,
    ...(config.weeklyRules ? [`weeklyRules: ${JSON.stringify(config.weeklyRules)}`] : []),
    `routingStrategy: ${config.routingStrategy}`,
    `reserveDrainHours: ${config.reserveDrainHours}`,
    `restDays: ${config.restDays.length === 0 ? "none" : config.restDays.join(",")}`,
  ].join("\n");
}

/** An Antigravity account may have no name of its own, so its identifier is shown as well. */
function accountName({ id, label, provider }: Pick<AccountSummary, "id" | "label" | "provider">): string {
  return provider === "agy" ? `${label} (${id})` : label;
}

function formatCap(cap: AccountSummary["cap"]): string {
  return cap === null
    ? "-"
    : `${formatUtilization(cap.early)}->${formatUtilization(cap.late)}`;
}

function parseConfigUpdate(
  key: string | undefined,
  value: string | undefined,
): AccountPoolConfigSetInput {
  if (value === undefined) throw new Error(HELP);
  if (key === "anthropicUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({
      anthropicUpstreamBaseUrl: value,
    });
  }
  if (key === "codexUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({
      codexUpstreamBaseUrl: value,
    });
  }
  if (key === "kimiUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({
      kimiUpstreamBaseUrl: value,
    });
  }
  if (key === "zaiUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({
      zaiUpstreamBaseUrl: value,
    });
  }
  if (key === "neuraldeepUpstreamBaseUrl") return accountPoolConfigSetInputSchema.parse({ neuraldeepUpstreamBaseUrl: value });
  if (key === "opencodeFreeUpstreamBaseUrl") {
    return {
      opencodeFreeUpstreamBaseUrl: value,
    };
  }
  if (key === "opencodeGoUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({
      opencodeGoUpstreamBaseUrl: value,
    });
  }
  if (key === "cursorUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({
      cursorUpstreamBaseUrl: value,
    });
  }
  if (key === "devinUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({ devinUpstreamBaseUrl: value });
  }
  if (key === "grokUpstreamBaseUrl") {
    return accountPoolConfigSetInputSchema.parse({ grokUpstreamBaseUrl: value });
  }
  if (key === "claudeRequestStartIntervalMs") {
    if (!/^\d+$/.test(value)) throw new Error("Expected an integer interval in milliseconds.");
    return accountPoolConfigSetInputSchema.parse({claudeRequestStartIntervalMs:Number(value)});
  }
  if (key === "nativeQuotaRefreshSeconds") return accountPoolConfigSetInputSchema.parse({nativeQuotaRefreshSeconds:Number(value)});
  if (key === "codexHostCatalogs") {
    let rows: unknown;
    try { rows = JSON.parse(value); } catch { throw Error('Expected a discovery binding array.'); }
    return accountPoolConfigSetInputSchema.parse({codexHostCatalogs:rows});
  }
  if (key === "codexScopedReplayProjectId") return accountPoolConfigSetInputSchema.parse({codexScopedReplayProjectId:value==="null"?null:value});
  if (key === "codexScopedReplayWindowMs") return accountPoolConfigSetInputSchema.parse({codexScopedReplayWindowMs:Number(value)});
  if (key === "maxConcurrentRequestsPerAccount") return accountPoolConfigSetInputSchema.parse({maxConcurrentRequestsPerAccount:Number(value)});
  if (key === "switchThreshold") {
    return accountPoolConfigSetInputSchema.parse({
      switchThreshold: Number(value),
    });
  }
  if (key === "fiveHourSwitchThreshold" || key === "weeklySwitchThreshold") {
    return accountPoolConfigSetInputSchema.parse({ [key]: value === "inherit" ? null : Number(value) });
  }
  if (key === "routingStrategy") {
    return accountPoolConfigSetInputSchema.parse({ routingStrategy: value });
  }
  if (key === "reserveDrainHours") {
    return accountPoolConfigSetInputSchema.parse({
      reserveDrainHours: Number(value),
    });
  }
  if (key === "vpnGuardEnabled" && ["true","false"].includes(value)) return accountPoolConfigSetInputSchema.parse({vpnGuardEnabled:value==="true"});
  if (key === "pinnedFailover" && ["true","false"].includes(value)) return accountPoolConfigSetInputSchema.parse({pinnedFailover:value==="true"});
  if (key === "busyOverflow" && ["true","false"].includes(value)) return accountPoolConfigSetInputSchema.parse({busyOverflow:value==="true"});
  if (key === "vpnOnlyProviders") return accountPoolConfigSetInputSchema.parse({ vpnOnlyProviders: value === "none" ? [] : value.split(",") });
  if (key === "browserHostId") return accountPoolConfigSetInputSchema.parse({browserHostId:value === "local" ? null : value});
  if (key === "vpnStatusFile") return accountPoolConfigSetInputSchema.parse({ vpnStatusFile: value === "default" ? null : value });
  if (key === "restDays") {
    return accountPoolConfigSetInputSchema.parse({
      restDays:
        value === "none"
          ? []
          : value.split(",").map((day) => (day.trim() === "" ? NaN : Number(day))),
    });
  }
  throw new Error(
    "Config key must be anthropicUpstreamBaseUrl, codexUpstreamBaseUrl, codexHostCatalogs, kimiUpstreamBaseUrl, zaiUpstreamBaseUrl, opencodeGoUpstreamBaseUrl, opencodeFreeUpstreamBaseUrl, cursorUpstreamBaseUrl, devinUpstreamBaseUrl, grokUpstreamBaseUrl, nativeQuotaRefreshSeconds, switchThreshold, fiveHourSwitchThreshold, weeklySwitchThreshold, routingStrategy, reserveDrainHours, restDays, vpnOnlyProviders, vpnStatusFile, browserHostId, vpnGuardEnabled, pinnedFailover, or busyOverflow.",
  );
}

function json(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function formatJournal(entries: readonly AdminJournalEntry[]): string {
  if (entries.length === 0) return "No journal entries.\n";
  return [
    ["Time", "Outcome", "Action", "Provider", "Target", "Source", "Reason"].join("\t"),
    ...entries.map((entry) =>
      [
        new Date(entry.at).toISOString(),
        entry.outcome,
        entry.action,
        entry.provider ?? "-",
        entry.targetId ?? "-",
        entry.threadId ? `${entry.origin} (${entry.threadId})` : entry.origin,
        entry.reasonCode ?? (entry.after?.moveReason ? `${entry.after.moveReason}: ${entry.before?.selectedAccountId ?? "?"} -> ${entry.after.selectedAccountId ?? "?"}` : "-"),
      ].join("\t"),
    ),
  ].join("\n") + "\n";
}

function formatModels({ providers, grants, refusals }: ModelAccessReport): string {
  const who = ({ threadId, client, projectId }: ModelPair) => threadId ?? [client, projectId].filter(Boolean).join(" "), time = (at: number) => new Date(at).toISOString();
  return [
    "Models without approval:",
    ...providers.length ? providers.map(({ provider, models }) => `  ${provider}\t${models.join(", ")}`) : ["  No limits: all models are open."],
    "Opened by the owner:",
    ...grants.length ? grants.map(grant => `  ${grant.provider}\t${grant.model}\t${who(grant)}\tuntil ${time(grant.expiresAt)}`) : ["  Nothing."],
    "Refused:",
    ...refusals.length ? refusals.map(refusal => `  ${refusal.provider}\t${refusal.model}\t${who(refusal)}\t${refusal.count} times, last ${time(refusal.lastAt)}`) : ["  Nothing."],
    "Only the owner opens models, on the Account Pooler page.",
  ].join("\n") + "\n";
}

const SHOWN_CALLERS = 10;
function formatRefusals({ from, to, recordedSince, evictedRows, failuresSinceStart, omittedRows, providers, stops }: RefusalReport): string {
  const time = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " "), percent = (share: number) => `${Number((share * 100).toFixed(2))}%`;
  const wait = (ms: number) => { const minutes = Math.round(ms / 60_000); return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`; };
  const several = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
  const lines = [`Stops open between ${time(from)} and ${time(to)} UTC; each is counted whole, from its beginning`];
  for (const { provider, stops, refusals, chats, refusalsBy } of providers) {
    const by = (["chat", "autopilot", "key", "plugin"] as const).flatMap(who => refusalsBy[who] ? `${who} ${refusalsBy[who]}` : []).join(", ");
    lines.push(`${provider}: ${several(stops, "stop")}, ${several(refusals, "refusal")} (${by}), ${several(chats, "chat")}`);
  }
  if (providers.length === 0) lines.push("None.");
  stops.forEach(({ provider, code, supplierCode, window, used, limit, step, opensAt, from, to, refusals, callers }, index) => {
    const limits = [window, used === null || limit === null ? null : `used ${percent(used)}, threshold ${percent(limit)}${step === null ? "" : ` (step ${step})`}`].filter(Boolean).join(": ");
    lines.push("", `${index + 1}. ${provider}, ${time(from)} - ${time(to)}`,
      `   ${[`${code}${supplierCode === null ? "" : ` ${supplierCode}`}`, limits, opensAt === null ? "opening time unknown" : `opens ${time(opensAt)}`].filter(Boolean).join(" · ")}`);
    const models = new Map<string, Set<string>>();
    for (const { model, threadId, clientHash } of callers) models.set(model ?? "other model", (models.get(model ?? "other model") ?? new Set()).add(threadId ?? clientHash ?? ""));
    const waits = callers.flatMap(caller => caller.resumedAt === null ? [] : caller.resumedAt - caller.from), waiting = callers.length - waits.length;
    lines.push(`   ${several(refusals, "refusal")} · ${[...models].map(([model, who]) => `${model}: ${who.size}`).join(", ")} · ${[
      waits.length ? `longest wait ${wait(Math.max(...waits))}` : null, waiting ? `not answered again: ${waiting}` : null].filter(Boolean).join(", ")}`);
    const open = new Map<string, number>();
    for (const caller of callers) { const names = caller.open === null ? "not checked" : caller.open.join(", ") || "none"; open.set(names, (open.get(names) ?? 0) + 1); }
    lines.push(`   Other providers open then: ${[...open].map(([names, count]) => open.size === 1 ? names : `${names} (for ${count})`).join("; ")}`,
      `   ${callers.slice(0, SHOWN_CALLERS).map(({ threadId, who }) => threadId ?? who).join(", ")}${callers.length > SHOWN_CALLERS ? ` and ${callers.length - SHOWN_CALLERS} more` : ""}`);
  });
  lines.push("", `Recorded since ${time(recordedSince)}.` + (evictedRows ? ` Older rows dropped for space: ${evictedRows}.` : "") +
    (failuresSinceStart ? ` Failures of the record since the start: ${failuresSinceStart}.` : "") + (omittedRows ? ` Not shown: ${several(omittedRows, "older row")}; use fewer days or one provider.` : ""));
  return lines.join("\n") + "\n";
}

const CHAT_STATE = { running: "answering", failed: "last turn failed", idle: "idle" } as const;
const CHAT_STAYS = { "no-target": "no other account can take it now", launcher: "an old process of the chat is still open",
  unconfirmed: "the stop of its process is not confirmed yet", cooldown: "it was moved a short time ago" } as const;
/** Goes on by itself with its next message. */
const moves = (chat: NativeAccountChat) => chat.autoMove?.to !== undefined;
function waitingChatsText(chats: NativeAccountChat[]): string {
  const list = (rows: NativeAccountChat[]) => rows.map(chat => `  ${chat.id}  ${chat.title ?? "Untitled"} · ${CHAT_STATE[chat.state]}${chat.queued ? ` · queued messages: ${chat.queued}` : ""}` +
    `${chat.autoMove?.to ? ` · to ${chat.autoMove.to.label ?? chat.autoMove.to.accountId}` : chat.autoMove?.blocked ? ` · ${CHAT_STAYS[chat.autoMove.blocked]}` : ""}\n`).join("");
  const moving = chats.filter(moves), waiting = chats.filter(chat => !moves(chat));
  return (moving.length ? `Chats that move to another account with their next message: ${moving.length}. The agent does not remember the conversation there.\n${list(moving)}` : "") +
    (waiting.length ? `Chats waiting for a closed account: ${waiting.length}. They go on when the account is enabled, or after you move them on the Account Pooler page.\n${list(waiting)}`
      : moving.length ? "" : "No chats wait for a closed account.\n");
}

export function registerPoolCli(
  bb: Pick<BbPluginApi, "cli" | "server" | "pluginId">,
  operations: PoolOperations,
  login: ClaudeOAuthLogin,
  codexLogin: CodexDeviceLogin,
  config: AccountPoolConfigController,
  externalClients?: ExternalClients,
  browser?: ReturnType<typeof createBrowserRouter>,
  nativeSessions?: NativeSessions,
  egress?: AccountEgress,
  grokLogin?: GrokDeviceLogin,
  guardProbe?:(input:GuardProbeInput)=>ReturnType<typeof runGuardProbe>,
  streamProbe?:(threadId:string,requestId?:string)=>{streams:CursorStream[];interrupted?:boolean},
  maintenance?: Pick<PoolMaintenance,'shownStatus'|'acquire'|'release'> & Partial<Pick<PoolMaintenance,'acquireGraceful'|'acquireUpgrade'|'sealUpgrade'>> & {warmStatus?:(owner:string)=>Promise<object>;interrupt:(owner:string)=>Promise<MaintenanceStatus>},
  nativePreflight?:(input:import('./native-probe-wire.js').NativeProbeInput)=>Promise<object>,
  checkNativeStopped?:(id:string)=>Promise<NativeCheckStoppedResult>,
  nativeEgress?:Pick<NativeEgress,'setWorkGateway'>,
  adminJournal?: Pick<AdminJournal, "list">,
  accountChats: (accountId?: string) => Promise<NativeAccountChats> = async () => ({ chats: [] }),
  pluginClients?: Pick<PluginClients, "project">,
  modelAccess?: () => ModelAccessReport,
  refusals?: (options: { from: number; provider?: PoolProvider }) => RefusalReport,
): void {
  const waitingChats = async (accountId?: string) => (await accountChats(accountId)).chats.filter(chat => chat.closed);
  bb.cli.register({
    name: "pool",
    summary:
      "Manage provider accounts, quotas and routing in the Account Pooler hub",
    commands: [
      {name:"egress",summary:"Manage server-owned account egress profiles",usage:"bb pool egress <status|configure|bind|unbind|retire|restore|timezone>"},
      {
        name: "account-add",
        summary:
          "Sign in to Claude, Codex, or Grok; import supported credentials; or add an API key",
        usage:
          "bb pool account add --provider <claude|codex|grok> --login\nbb pool account add --provider <codex|grok> --login --account-id <id>\nbb pool account add --provider <claude|codex> --import [--label <text>] [--priority <n>]\nbb pool account add --provider <claude|codex|grok|agy> --draft --email <email> [--label <name>]\nbb pool account add --provider <claude|kimi|zai|opencode-go|cursor|devin|grok> --api-key-stdin [--label <text>] [--priority <n>]",
      },
      {
        name: "account-login-poll",
        summary: "Wait for a Codex or Grok device-code login to complete",
        usage: "bb pool account login-poll --session <id> [--provider codex|grok]",
      },
      {
        name: "account-login-complete",
        summary: "Complete a Claude browser login with its manual code",
        usage:
          "printf '%s\\n' \"$CLAUDE_AUTH_CODE\" | bb pool account login-complete --session <id> --code-stdin",
      },
      {
        name: "account-list",
        summary: "List pool accounts and observed quota",
        usage: "bb pool account list [--json]",
      },
      {
        name: "account-remove",
        summary: "Remove an account and its secret token file",
        usage: "bb pool account remove <id>",
      },
      {
        name: "account-enable",
        summary: "Enable an account",
        usage: "bb pool account enable <id>",
      },
      {
        name: "account-disable",
        summary: "Disable an account",
        usage: "bb pool account disable <id>",
      },
      {
        name: "account-chats",
        summary: "List the Antigravity chats that wait because their account is off or closed to them",
        usage: "bb pool account chats [<id>] [--json]",
      },
      {
        name: "account-priority",
        summary: "Set an account's position in the failover priority order",
        usage: "bb pool account priority <id> <n>",
      },
      {
        name: "account-model-rules",
        summary: "Pin, allow or deny models on one account",
        usage: "bb pool account model-rules <id> [JSON|off]",
      },
      {
        name: "account-projects",
        summary: "Set project scope and per-project account roles",
        usage: "bb pool account projects <id> <JSON|off>",
      },
      {
        name: "account-reorder",
        summary: "Set the complete failover order for one provider",
        usage: "bb pool account reorder <claude|codex|kimi|zai|opencode-go|neuraldeep|agy|cursor|devin|grok> <id>...",
      },
      {
        name: "account-refresh",
        summary: "Refresh one account's observed usage",
        usage: "bb pool account refresh <id>",
      },
      { name:"readiness", summary:"Inspect project-scoped pool admission without a model request", usage:"bb pool readiness --read-only [--project <id>] [--json]" },
      {name:"stream-probe",summary:"Inspect one thread or interrupt one exact observed Cursor body",usage:"bb pool stream-probe --thread <id> [--interrupt-request <uuid> --confirm] [--json]"},
      { name:"guard-probe", summary:"Rehearse read-only Guard admission, optionally delaying only this probe", usage:"bb pool guard-probe --provider cursor [--delay-stage server-host|guard-rpc|server-host-recheck] [--delay-ms 0..4500] [--delay-attempts first|all] [--json]" },
      { name:"diagnostics", summary:"Read bounded before/after queue and account diagnostics", usage:"bb pool diagnostics --from <UTC-hour> --to <UTC-hour> [--compare-previous] [--json]" },
      { name:"observations", summary:"Inspect bounded request metadata and retained-event minute counts", usage:"bb pool observations [--json]" },
      { name:"history", summary:"Inspect bounded fourteen-day hourly provider and account counters", usage:"bb pool history [--offset <0..65536>] [--limit <1..200>] [--json]" },
      { name:"journal", summary:"Read the manual pool change journal", usage:"bb pool journal [--provider <provider>] [--account <id>] [--limit <1..200>] [--offset <0..10000>] [--json]" },
      {
        name: "status",
        summary: "Show hub, machine token, routing, and account status",
        usage: "bb pool status --read-only [--project <id>] [--json]",
      },
      {
        name: "models",
        summary: "Show which models are open without approval, which the owner has opened for a chat, and recent refusals (read-only)",
        usage: "bb pool models [--json]",
      },
      {
        name: "refusals",
        summary: "Show why requests were refused, how long chats waited and which other providers were open (read-only). Lists the stops open in the period; each is counted whole, from its beginning",
        usage: "bb pool refusals [--days <1..30>] [--provider <provider>] [--json]",
      },
      {
        name: "routing",
        summary: "Enable or disable pooled routing for one provider",
        usage: "bb pool routing <claude|codex|kimi|zai|opencode-go|neuraldeep|agy|cursor|devin|grok> [--off]",
      },
      {
        name: "config",
        summary: "Show Account Pooler routing configuration",
        usage: "bb pool config",
      },
      {
        name: "config-set",
        summary: "Update one Account Pooler routing configuration value",
        usage:
          "bb pool config set <anthropicUpstreamBaseUrl|codexUpstreamBaseUrl|kimiUpstreamBaseUrl|zaiUpstreamBaseUrl|opencodeGoUpstreamBaseUrl|opencodeFreeUpstreamBaseUrl|neuraldeepUpstreamBaseUrl|cursorUpstreamBaseUrl|devinUpstreamBaseUrl|grokUpstreamBaseUrl|maxConcurrentRequestsPerAccount|codexHostCatalogs|codexScopedReplayWindowMs|codexScopedReplayProjectId|claudeRequestStartIntervalMs|nativeQuotaRefreshSeconds|pinnedFailover|busyOverflow|switchThreshold|fiveHourSwitchThreshold|weeklySwitchThreshold|routingStrategy|reserveDrainHours|restDays|vpnOnlyProviders|vpnStatusFile|browserHostId|vpnGuardEnabled> <value>",
      },
      {
        name: "token-rotate",
        summary: "Rotate one machine's Account Pooler bearer token",
        usage: "bb pool token rotate --machine <id-or-name>",
      },
      {
        name: "bypass",
        summary: "Bypass Account Pooler routing for one thread",
        usage: "bb pool bypass <thread-id> [--off]",
      },
      {
        name: "browser-open",
        summary:
          "Open a persistent per-account browser profile with the exit IP timezone",
        usage: "bb pool browser open <id|email|label> [--url <url>]",
      },
      {
        name: "browser-list",
        summary: "List pool accounts and the state of their browser profiles",
        usage: "bb pool browser list [--json]",
      },
    ],
    async run(argv, ctx): Promise<PluginCliResult> {
      try {
        if (argv[0] === "journal") {
          if (!adminJournal) throw Error("Admin journal unavailable.");
          const flags = parseFlags(argv.slice(1), ["json"], ["provider", "account", "limit", "offset"]);
          const parseIntFlag = (name: string, min: number, max: number) => {
            const raw = flags.values.get(name);
            if (raw === undefined) return undefined;
            if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min || Number(raw) > max)
              throw Error(`--${name} requires an integer ${min}..${max}.`);
            return Number(raw);
          };
          const page = await adminJournal.list(adminJournalListInputSchema.parse({
            ...(flags.values.has("provider") ? { provider: flags.values.get("provider") } : {}),
            ...(flags.values.has("account") ? { accountId: flags.values.get("account") } : {}),
            ...(flags.values.has("limit") ? { limit: parseIntFlag("limit", 1, 200) } : {}),
            ...(flags.values.has("offset") ? { offset: parseIntFlag("offset", 0, 10_000) } : {}),
          }));
          return { exitCode: 0, stdout: flags.booleans.has("json") ? json(page) : formatJournal(page.entries) };
        }
        if (argv[0] === "models") {
          if (!modelAccess) throw Error("Model access unavailable.");
          const flags = parseFlags(argv.slice(1), ["json"], []);
          return { exitCode: 0, stdout: flags.booleans.has("json") ? json(modelAccess()) : formatModels(modelAccess()) };
        }
        if (argv[0] === "refusals") {
          if (!refusals) throw Error("Refusal history unavailable.");
          const flags = parseFlags(argv.slice(1), ["json"], ["days", "provider"]), days = flags.values.get("days") ?? "14";
          if (!/^(?:[1-9]|[12]\d|30)$/.test(days)) throw Error("--days requires an integer 1..30.");
          const provider = flags.values.get("provider");
          const report = refusals({ from: Date.now() - Number(days) * 86_400_000, ...(provider === undefined ? {} : { provider: providerSchema.parse(provider) }) });
          return { exitCode: 0, stdout: flags.booleans.has("json") ? json(report) : formatRefusals(report) };
        }
        if(argv[0]==='maintenance'){
          if(!maintenance)throw Error('Model maintenance unavailable');
          let result:object;
          if(argv[1]==='status'&&argv.length===3&&argv[2]==='--json')result=maintenance.shownStatus();
          else if(argv[1]==='status'&&argv.length===5&&argv[2]==='--owner'&&argv[4]==='--json')result=maintenance.shownStatus(z.uuid().parse(argv[3]));
          else if (argv.length===5&&argv[2]==='--owner'&&argv[4]==='--json'&&
            (argv[1]==='acquire-graceful'||argv[1]==='acquire-upgrade'||argv[1]==='seal-upgrade')) {
            const method = argv[1]==='acquire-graceful' ? 'acquireGraceful' : argv[1]==='acquire-upgrade' ? 'acquireUpgrade' : 'sealUpgrade';
            if (!maintenance[method]) throw Error('Requested model admission operation unavailable');
            result = await maintenance[method](z.uuid().parse(argv[3]));
          }
          else if(['acquire','release','interrupt'].includes(argv[1]!)&&argv.length===5&&argv[2]==='--owner'&&argv[4]==='--json'){
            const owner=z.uuid().parse(argv[3]);
            result=await maintenance[argv[1] as 'acquire'|'release'|'interrupt'](owner);
          }else throw Error(HELP);
          return {exitCode:0,stdout:json(result)};
        }
        if(argv[0]==='egress'){
          if(!egress)throw Error('Egress management unavailable.');
          if(argv[1]==='status'&&argv.length===3&&argv[2]==='--json')return {exitCode:0,stdout:JSON.stringify(egress.displaySnapshot(),null,2)+'\n'};
          if(argv[1]==='display-name'&&argv.length===5){
            await egress.setDisplayName({id:argv[2]!,version:Number(argv[3])},argv[4]!);
            return {exitCode:0,stdout:'Egress profile display name saved.\n'};
          }
          if(argv[1]==='timezone'&&argv.length===5){
            const timezone=argv[4]==='auto'?null:argv[4]!;
            await egress.setTimezone({id:argv[2]!,version:Number(argv[3])},timezone);
            return {exitCode:0,stdout:timezone===null?'The browser timezone of this exit is detected again.\n':`Account browsers on this exit use ${timezone}.\n`};
          }
          if((argv[1]==='retire'||argv[1]==='restore')&&argv.length===4){
            const retire=argv[1]==='retire',{retiredDamaged}=egress;
            await egress.setRetired({id:argv[2]!,version:Number(argv[3])},retire);
            return {exitCode:0,stdout:(retire?'Egress profile hidden from new assignments; current bindings and existing sessions keep it.\n':'Egress profile can be assigned again.\n')+
              (retiredDamaged?'The damaged list was replaced. Every other version stays hidden until you restore it.\n':'')};
          }
          if(argv[1]==='configure'&&argv.length===3)await egress.configure(JSON.parse(argv[2]!));
          else if(argv[1]==='bind'&&argv.length===5)await egress.bind(argv[2]!,{id:argv[3]!,version:Number(argv[4])});
          else if(argv[1]==='unbind'&&argv.length===3)await egress.bind(argv[2]!,null);
          else throw Error('Invalid egress operation.');
          return {exitCode:0,stdout:'Account egress configured for new sessions; existing sessions stay pinned.\n'};
        }
        if(argv[0]==='native'){
          if(!nativeSessions)throw Error('Native executor management unavailable.');
          let result:object;
          if(argv[1]==='preflight'&&argv.length===3&&nativePreflight){result=await nativePreflight(nativeProbeInputSchema.parse(JSON.parse(argv[2]!)));return {exitCode:(result as {status:string}).status==='ready'?0:2,stdout:json(result)};}
          else if(argv[1]==='status'&&argv.length===3&&argv[2]==='--json')result=await nativeSessions.snapshot();
          else if(argv[1]==='drain-status'&&argv.length===3&&argv[2]==='--json')
            result=await nativeSessions.drainStatus();
          else if(argv[1]==='warm-status'&&argv.length===4&&argv[3]==='--json'&&maintenance?.warmStatus)
            result=await maintenance.warmStatus(z.uuid().parse(argv[2]));
          // Ordinary read-only bounded lease view on the trusted CLI path: the
          // accounts summary (counts, capacity, lease phases and ages), never
          // executor configuration, credentials or stored event history.
          else if(argv[1]==='leases'&&argv.length===3&&argv[2]==='--json')result=await nativeSessions.accounts();
          else if(argv[1]==='pauses'&&argv.length===3&&argv[2]==='--json')result={pauses:nativeSessions.pausedMachines()};
          else if(argv[1]==='pause'&&argv.at(-1)==='--json'&&(argv.length===4||(argv.length===6&&argv[3]==='--minutes'))){
            const minutes=nativePauseMinutesSchema.parse(argv.length===6?Number(argv[4]):30);
            result={state:'paused',...await nativeSessions.pauseMachine(argv[2]!,minutes)};
          }
          else if(argv[1]==='resume'&&argv.length===4&&argv[3]==='--json'){
            const ended=await nativeSessions.resumeMachine(argv[2]!);
            result=ended?{state:'resumed',...ended}:{state:'not-paused',hostId:argv[2]!};
          }
          else if(argv[1]==='configure'&&argv.length===3)result=await nativeSessions.configure(JSON.parse(argv[2]!),{origin:'operator-cli',threadId:ctx.threadId??undefined});
          else if(argv[1]==='remove'&&argv.length===4&&argv[3]==='--confirmed')result=await nativeSessions.removeAccount(argv[2]!);
          else if(argv[1]==='prefer'&&argv.length===3){await nativeSessions.prefer(argv[2]!, (await nativeSessions.accounts()).selectionRevision);result={executorId:argv[2]!};}
          else if(argv[1]==='mode'&&argv.length===3&&['managed','off'].includes(argv[2]!))result=await nativeSessions.setManaged(argv[2]==='managed');
          else if(argv[1]==='reserve'&&(argv.length===3||argv.length===4)){
            const accountId=argv[2]!,reserve=await nativeSessions.priorityReserve(accountId);
            if(!reserve)throw Error('Native account not found.');
            if(argv.length===3)result=reserve;
            else{
              const change=argv[3]==='off'?{reservedSlots:0,priorityThreadIds:[]}:JSON.parse(argv[3]!) as object;
              // A document that names expectedRevision insists on the version it was made from.
              const saved=await nativeSessions.updatePriorityReserve({expectedRevision:reserve.revision,...change,accountId},'operator-cli');
              return {exitCode:saved.state==='saved'?0:2,stdout:json(saved)};
            }
          }
          else if(argv[1]==='work-gateway'&&argv.length===3&&nativeEgress)
            result=await nativeEgress.setWorkGateway(argv[2]==='off'?null:argv[2]!);
          else if(argv[1]==='check-stopped'&&argv.length===3&&checkNativeStopped){
            const {leaseId}=nativeCheckStoppedInputSchema.parse({leaseId:argv[2]});
            const checked=await checkNativeStopped(leaseId);
            return {exitCode:checked.state==='kept'?2:0,stdout:json(checked)};
          }
          else if(argv[1]==='attest-stopped'&&argv.length===4&&argv[3]==='--confirmed')result=await nativeSessions.attestStopped(argv[2]!);
          else throw Error(HELP);
          return {exitCode:0,stdout:json(result)};
        }
        if (argv.includes("--help") || argv.includes("-h")) {
          return { exitCode: 0, stdout: `${HELP}\n` };
        }
        if (argv[0] === "account" && argv[1] === "priority") {
          if (argv.length !== 4 || argv[3]?.trim() === "")
            throw new Error(HELP);
          const input = accountPriorityInputSchema.parse({
            accountId: argv[2],
            priority: Number(argv[3]),
          });
          const account = await operations.setPriority(
            input.accountId,
            input.priority,
          );
          if (account === null) throw new Error("Account not found.");
          return {
            exitCode: 0,
            stdout: `Set ${accountName(account)} priority to ${account.priority}.\n`,
          };
        }
        if (argv[0] === "account" && argv[1] === "model-rules") {
          if (argv.length < 3 || argv.length > 4) throw new Error(HELP);
          const { id } = accountIdInputSchema.parse({ id: argv[2] });
          if (argv.length === 3) {
            if (operations.native?.hasAccount(id)) throw new Error(NATIVE_UNAVAILABLE_TEXT.modelRules);
            const account = (await operations.list()).find(item => item.id === id);
            if (account === undefined) throw new Error("Account not found.");
            return { exitCode: 0, stdout: JSON.stringify(account.modelRules ?? []) + "\n" };
          }
          const rules = modelRulesSchema.parse(argv[3] === "off" ? [] : JSON.parse(argv[3]!));
          const account = await operations.setModelRules(id, rules);
          if (account === null) throw new Error("Account not found.");
          return { exitCode: 0, stdout: "Account model rules updated.\n" };
        }
        if (argv[0] === "account" && argv[1] === "projects") {
          if (argv.length !== 4) throw new Error(HELP);
          const { id } = accountIdInputSchema.parse({ id: argv[2] });
          const projects = accountProjectsSchema.parse(argv[3] === "off" ? { onlySelected: false, rules: [] } : JSON.parse(argv[3]!));
          const account = await operations.setProjects(id, projects);
          if (account === null) throw new Error("Account not found.");
          return { exitCode: 0, stdout: "Account project routing updated.\n" };
        }
        if (argv[0] === "account" && argv[1] === "role") {
          if (argv.length !== 4) throw new Error(HELP);
          const input = accountRoleInputSchema.parse({
            accountId: argv[2],
            role: argv[3],
          });
          const account = await operations.setRole(input.accountId, input.role);
          if (account === null) throw new Error("Account not found.");
          return {
            exitCode: 0,
            stdout: `Set ${accountName(account)} role to ${account.role}.\n`,
          };
        }
        if (argv[0] === "account" && argv[1] === "cap") {
          const off = argv.length === 4 && argv[3] === "off";
          if (
            !off &&
            (argv.length !== 5 ||
              argv[3]?.trim() === "" ||
              argv[4]?.trim() === "")
          )
            throw new Error(HELP);
          const cap = off ? null : { early: Number(argv[3]), late: Number(argv[4]) };
          const input = accountCapInputSchema.parse({
            accountId: argv[2],
            cap,
          });
          const account = await operations.setCap(input.accountId, input.cap);
          if (account === null) throw new Error("Account not found.");
          return {
            exitCode: 0,
            stdout: `Set ${accountName(account)} cap to ${formatCap(account.cap)}.\n`,
          };
        }
        if (argv[0] === "account" && argv[1] === "reorder") {
          const input = accountReorderInputSchema.parse({
            provider: argv[2],
            accountIds: argv.slice(3),
          });
          await operations.reorder(input.provider, input.accountIds);
          return {
            exitCode: 0,
            stdout: `Updated ${input.provider} account order.\n`,
          };
        }
        if (argv[0] === "account" && argv[1] === "refresh") {
          if (argv.length !== 3) throw new Error(HELP);
          const { id } = accountIdInputSchema.parse({ id: argv[2] });
          if ((await operations.refreshUsage(id)) === null)
            throw new Error("Account not found.");
          return { exitCode: 0, stdout: `Refreshed usage for ${id}.\n` };
        }
        if (argv[0] === "account" && argv[1] === "add") {
          const flags = parseFlags(
            argv.slice(2),
            ["import", "api-key-stdin", "login", "draft"],
            ["provider", "api-key", "label", "priority", "email", "account-id"],
          );
          const draft=flags.booleans.has("draft");
          const imported = flags.booleans.has("import");
          const apiKeyStdin = flags.booleans.has("api-key-stdin");
          const loginRequested = flags.booleans.has("login");
          const apiKey = flags.values.get("api-key");
          const accountId = flags.values.get("account-id");
          if (accountId !== undefined && (!loginRequested || !["codex", "grok"].includes(flags.values.get("provider") ?? ""))) {
            throw new Error("--account-id requires --login with --provider codex or grok.");
          }
          const sourceCount =
            Number(draft) + Number(imported) +
            Number(apiKeyStdin) +
            Number(loginRequested) +
            Number(apiKey !== undefined);
          if (sourceCount !== 1)
            throw new Error(
              "Choose exactly one of --draft, --login, --import, or --api-key-stdin.",
            );
          if (flags.values.get("provider") === "agy" && !draft) {
            throw new Error("An Antigravity account is added with --draft; its sign-in happens in the official client.");
          }
          if (loginRequested) {
            const provider = flags.values.get("provider");
            if (provider !== "claude" && provider !== "codex" && provider !== "grok") {
              throw new Error(
                "--login requires --provider claude, codex, or grok.",
              );
            }
            if (flags.values.has("label") || flags.values.has("priority")) {
              throw new Error("--login does not accept --label or --priority.");
            }
            if (provider === "grok") {
              if (grokLogin === undefined) throw new Error("Grok sign-in is unavailable. Reload the Account Pool plugin and retry.");
              const started = await grokLogin.start(accountId === undefined ? undefined : accountIdInputSchema.parse({ id: accountId }).id);
              return {
                exitCode: 0,
                stdout: `${[
                  "Open this URL to sign in to Grok:",
                  started.verificationUri,
                  "",
                  `Enter this code: ${started.userCode}`,
                  `Session ID: ${started.sessionId}`,
                  "",
                  "After authorizing, wait for the account to be added with:",
                  `bb pool account login-poll --session ${started.sessionId} --provider grok`,
                ].join("\n")}\n`,
              };
            }
            if (provider === "codex") {
              const started = await codexLogin.start(accountId === undefined ? undefined : accountIdInputSchema.parse({ id: accountId }).id);
              return {
                exitCode: 0,
                stdout: `${[
                  "Open this URL to sign in to Codex:",
                  started.verificationUri,
                  "",
                  `Enter this code: ${started.userCode}`,
                  `Session ID: ${started.sessionId}`,
                  "",
                  "After authorizing, wait for the account to be added with:",
                  `bb pool account login-poll --session ${started.sessionId}`,
                ].join("\n")}\n`,
              };
            }
            const started = await login.start();
            return {
              exitCode: 0,
              stdout: `${[
                "Open this URL to sign in to Claude:",
                started.authorizeUrl,
                "",
                `Session ID: ${started.sessionId}`,
                "",
                "After signing in, pipe the code shown on the final page into:",
                `printf '%s\\n' \"$CLAUDE_AUTH_CODE\" | bb pool account login-complete --session ${started.sessionId} --code-stdin`,
              ].join("\n")}\n`,
            };
          }
          if (apiKeyStdin) {
            throw new Error(
              "--api-key-stdin must be invoked through the bb CLI so it can read stdin safely.",
            );
          }
          if (
            !imported && !draft &&
            flags.values.get("provider") === "codex"
          ) {
            throw new Error("Codex accounts can only be added with --login, --import or --draft.");
          }
          const priorityText = flags.values.get("priority") ?? "100";
          const input = accountAddInputSchema.parse({
            provider: flags.values.get("provider"),
            source: draft ? {kind:"draft",email:flags.values.get("email")} : imported ? { kind: "import" } : { kind: "api-key", apiKey },
            label: flags.values.get("label") ?? null,
            priority: Number(priorityText),
          });
          const account = await operations.add(input);
          return {
            exitCode: 0,
            stdout: `Added ${account.label} (${account.id}).\n`,
          };
        }
        if (argv[0] === "account" && argv[1] === "login-poll") {
          const flags = parseFlags(argv.slice(2), [], ["session", "provider"]);
          const provider = flags.values.get("provider") ?? "codex";
          if (provider !== "codex" && provider !== "grok") {
            throw new Error("--provider must be codex or grok.");
          }
          const input = codexLoginPollInputSchema.parse({
            sessionId: flags.values.get("session"),
          });
          const poller = provider === "grok" ? grokLogin : codexLogin;
          if (poller === undefined) throw new Error("Grok sign-in is unavailable. Reload the Account Pool plugin and retry.");
          const signal = ctx.signal;
          const cancel = () => poller.cancel(input);
          signal?.addEventListener("abort", cancel, { once: true });
          try {
            if (signal?.aborted) {
              cancel();
              throw signal.reason ?? new Error(`${provider === "grok" ? "Grok" : "Codex"} login was cancelled.`);
            }
            while (true) {
              const delayMs = provider === "grok"
                ? grokLogin!.nextPollDelayMs()
                : codexLogin.nextPollDelayMs(input.sessionId);
              await wait(delayMs, undefined, { signal });
              const result = await poller.poll(input);
              if (signal?.aborted) {
                throw signal.reason ?? new Error(`${provider === "grok" ? "Grok" : "Codex"} login was cancelled.`);
              }
              if (result.status === "complete") {
                return {
                  exitCode: 0,
                  stdout: `Added ${result.account.label} (${result.account.id}).\n`,
                };
              }
              if (result.status === "error") {
                throw new Error(result.message);
              }
            }
          } catch (error) {
            if (signal?.aborted) poller.cancel(input);
            throw error;
          } finally {
            signal?.removeEventListener("abort", cancel);
          }
        }
        if (argv[0] === "account" && argv[1] === "login-complete") {
          const flags = parseFlags(
            argv.slice(2),
            ["code-stdin"],
            ["session", "code"],
          );
          if (flags.booleans.has("code-stdin")) {
            throw new Error(
              "--code-stdin requires the current bb CLI so it can read stdin safely.",
            );
          }
          const input = loginCompleteInputSchema.parse({
            sessionId: flags.values.get("session"),
            pasted: flags.values.get("code"),
          });
          const account = await login.complete(input);
          return {
            exitCode: 0,
            stdout: `Added ${account.label} (${account.id}).\n`,
          };
        }
        if (argv[0] === "account" && argv[1] === "list") {
          const flags = parseFlags(argv.slice(2), ["json"], []);
          const accounts = [...await operations.list(), ...await operations.native?.list() ?? []];
          return {
            exitCode: 0,
            stdout: flags.booleans.has("json")
              ? json({ accounts })
              : `${formatAccounts(accounts)}\n`,
          };
        }
        if (argv[0] === "browser" && argv[1] === "list") {
          const flags = parseFlags(argv.slice(2), ["json"], []);
          if(config.get().browserHostId && !browser)throw Error('Remote browser host transport is unavailable.');
          const profiles = browser ? await browser.list() : await listBrowserProfiles({
            accounts: await operations.list(),
            dataDir: bb.server.experimental_dataDir,
            pluginId: bb.pluginId,
          });
          if (flags.booleans.has("json")) {
            return { exitCode: 0, stdout: json({ profiles }) };
          }
          const lines = profiles.map(
            (row) =>
              `${row.provider}\t${row.email ?? (row.profileName === "" ? row.label : row.profileName)}\t` +
              (row.exists
                ? `${row.profileDirectory} (updated ${new Date(row.updatedAt ?? 0).toISOString()})`
                : "no profile yet"),
          );
          return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
        }
        if (argv[0] === "browser" && argv[1] === "open") {
          const query = argv[2];
          if (query === undefined || query.startsWith("--")) throw new Error(HELP);
          if (operations.native?.hasAccount(query)) throw new Error(NATIVE_UNAVAILABLE_TEXT.browser);
          const flags = parseFlags(argv.slice(3), [], ["url"]);
          if(config.get().browserHostId){
            if(!browser)throw Error('Remote browser host transport is unavailable.');
            await browser.open(query,flags.values.get("url"));
            return {exitCode:0,stdout:'Opened account browser on the selected Mac.\n'};
          }
          // The router applies the account's exit. Without it the browser would connect directly.
          const result = browser ? (await browser.open(query, flags.values.get("url"))).local! : await openAccountBrowser({
            accounts: await operations.list(),
            query,
            url: flags.values.get("url"),
            dataDir: bb.server.experimental_dataDir,
            pluginId: bb.pluginId,
            vpnStatusFile: config.get().vpnStatusFile,
          });
          return {
            exitCode: 0,
            stdout:
              `Opened "${result.profileName}" in Helium.\n` +
              `  profile: ${result.profileDirectory}\n` +
              `  timezone: ${result.timezone ?? "system"}\n` +
              (result.url === "about:blank"
                ? "  startup: saved profile settings\n"
                : `  site: ${new URL(result.url).origin}\n`),
          };
        }
        if (argv[0] === "account" && argv[1] === "chats") {
          const json = argv.at(-1) === "--json", [raw, ...rest] = argv.slice(2, json ? -1 : undefined);
          if (rest.length || raw?.startsWith("-")) throw new Error(HELP);
          const id = raw === undefined ? undefined : accountIdInputSchema.parse({ id: raw }).id;
          if (id !== undefined && !nativeSessions?.hasAccount(id) && !(await operations.list()).some(account => account.id === id)) throw new Error(`Account ${id} does not exist.`);
          const chats = await waitingChats(id);
          return { exitCode: 0, stdout: json ? JSON.stringify({ waiting: chats.filter(chat => !moves(chat)).length, chats }, null, 2) + "\n" : waitingChatsText(chats) };
        }
        if (
          argv[0] === "account" &&
          ["remove", "enable", "disable"].includes(argv[1] ?? "")
        ) {
          if (argv.length !== 3) throw new Error(HELP);
          const { id } = accountIdInputSchema.parse({ id: argv[2] });
          if (argv[1] === "remove") {
            const removed = await operations.remove(id);
            if (!removed) throw new Error(`Account ${id} does not exist.`);
            return { exitCode: 0, stdout: `Removed ${id}.\n` };
          }
          const by = { origin: "operator-cli" as const, threadId: ctx.threadId ?? undefined };
          const account =
            argv[1] === "enable"
              ? await operations.enable(id, by)
              : await operations.disable(id, by);
          if (account === null)
            throw new Error(`Account ${id} does not exist.`);
          if (argv[1] === "enable") return { exitCode: 0, stdout: `Enabled ${id}.\n` };
          // The account is off already, whether or not BB can name its chats now.
          const left = account.provider !== "agy" ? "" : await waitingChats(id).then(
            chats => chats.length ? waitingChatsText(chats) : "",
            () => `Its chats could not be listed. Run bb pool account chats ${id} again.\n`);
          return { exitCode: 0, stdout: `Disabled ${id}.\n${left}` };
        }
        if (argv[0] === "readiness") {
          const flags = parseFlags(argv.slice(1), ["json"], ["project"]);
          const projectId = providerReadinessSchema.shape.projectId.parse(flags.values.get("project") ?? null);
          const entries = await operations.readiness(projectId);
          return {exitCode:0, stdout:flags.booleans.has("json") ? json(entries) : entries.map(entry => `${entry.provider}: ${entry.ready ? "ready" : entry.reason}`).join("\n")+"\n"};
        }
        if(argv[0]==='stream-probe'){
          const flags=parseFlags(argv.slice(1),['json','confirm'],['thread','interrupt-request']);
          const threadId=flags.values.get('thread')??'',requestId=flags.values.get('interrupt-request');
          if(!/^thr_[a-z0-9]+$/.test(threadId))throw Error('--thread requires a BB thread ID');
          if(requestId!==undefined&&!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId))throw Error('--interrupt-request requires an exact request UUID');
          if((requestId!==undefined)!==flags.booleans.has('confirm'))throw Error('Interrupting one stream requires both --interrupt-request and --confirm');
          if(!streamProbe)throw Error('Cursor stream probe unavailable');
          return {exitCode:0,stdout:json(streamProbe(threadId,requestId))};
        }
        if(argv[0]==='guard-probe'){
          const flags=parseFlags(argv.slice(1),['json'],['provider','delay-stage','delay-ms','delay-attempts']);
          if(!guardProbe)throw Error('Guard probe unavailable');
          const rawDelay=flags.values.get('delay-ms');
          if(rawDelay!==undefined&&!/^\d+$/.test(rawDelay))throw Error('--delay-ms requires an integer 0..4500');
          const input=guardProbeSchema.parse({provider:flags.values.get('provider'),delayStage:flags.values.get('delay-stage'),
            delayMs:rawDelay===undefined?undefined:Number(rawDelay),delayAttempts:flags.values.get('delay-attempts')});
          return {exitCode:0,stdout:json(await guardProbe(input))};
        }
        if(argv[0]==='diagnostics'){
          const flags=parseFlags(argv.slice(1),['json','compare-previous'],['from','to']);
          const parseHour=(name:string)=>{
            const raw=flags.values.get(name);
            if(!raw||!/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/.test(raw))throw Error(`--${name} requires a UTC hour (YYYY-MM-DDTHH:00:00Z)`);
            const value=Date.parse(raw);
            if(!Number.isFinite(value)||new Date(value).toISOString()!==raw.replace('Z','.000Z'))throw Error('Invalid UTC hour');
            return value;
          };
          const from=parseHour('from'),to=parseHour('to');
          if(from<0||from>=to||to-from>14*86400000||(flags.booleans.has('compare-previous')&&from-(to-from)<0))throw Error('Period must be positive and at most fourteen days');
          const report=await operations.diagnostics(from,to);
          const before=flags.booleans.has('compare-previous')?await operations.diagnostics(from-(to-from),from):null;
          const comparison=before?{
            before,after:report,
            delta:report.history.map(after=>{
              const prior=before.history.find(row=>row.provider===after.provider);
              return {provider:after.provider,queueWaits:prior?after.queueWaits-prior.queueWaits:null,
                queueFailures:prior?after.queueFailures-prior.queueFailures:null,
                meanQueueWaitMs:prior?.meanQueueWaitMs!=null&&after.meanQueueWaitMs!=null?after.meanQueueWaitMs-prior.meanQueueWaitMs:null};
            }),
          }:undefined;
          return {exitCode:0,stdout:json({...report,comparison})};
        }
        if (argv[0] === "observations") {
          parseFlags(argv.slice(1), ['json'], []);
          return {exitCode:0,stdout:json(operations.observations())};
        }
        if (argv[0] === "history") {
          const flags = parseFlags(argv.slice(1), ['json'], ['offset','limit']);
          const integer = (name: string, fallback: number, min: number, max: number) => {
            const raw = flags.values.get(name);
            if (raw === undefined) return fallback;
            if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw)<min || Number(raw)>max)
              throw Error(`--${name} requires an integer ${min}..${max}.`);
            return Number(raw);
          };
          return {exitCode:0,stdout:json(await operations.trafficHistory(integer('offset',0,0,65536),integer('limit',100,1,200)))};
        }
        if (argv[0] === "status") {
          const flags = parseFlags(argv.slice(1), ["json"], []);
          const [poolStatus, routedThreadsWithoutLocalLogin] =
            await Promise.all([
              operations.status(),
              operations.routedThreadsWithoutLocalLogin(),
            ]);
          const status = {
            ...poolStatus,
            accounts: [...poolStatus.accounts, ...await operations.native?.list() ?? []],
            routedThreadsWithoutLocalLogin,
          };
          return {
            exitCode: 0,
            stdout: flags.booleans.has("json")
              ? json(status)
              : `${formatStatus(status)}\n`,
          };
        }
        if (argv[0] === "routing") {
          const flags = parseFlags(argv.slice(2), ["off"], []);
          const input = routingSetInputSchema.parse({
            provider: argv[1],
            enabled: !flags.booleans.has("off"),
          });
          await operations.setRouting(input.provider, input.enabled);
          return {
            exitCode: 0,
            stdout: `${input.enabled ? "Enabled" : "Disabled"} ${input.provider} Account Pooler routing.\n`,
          };
        }
        if (argv[0] === "config" && argv.length === 1) {
          return { exitCode: 0, stdout: `${formatConfig(config.get())}\n` };
        }
        if (argv[0] === "config" && argv[1] === "set") {
          if (argv.length !== 4) throw new Error(HELP);
          const next = await config.set(parseConfigUpdate(argv[2], argv[3]));
          return { exitCode: 0, stdout: `${formatConfig(next)}\n` };
        }
        if (argv[0] === "token" && argv[1] === "rotate") {
          const flags = parseFlags(argv.slice(2), [], ["machine"]);
          const { machine } = tokenRotateInputSchema.parse({
            machine: flags.values.get("machine"),
          });
          const token = await operations.rotateToken(machine);
          return {
            exitCode: 0,
            stdout: `Rotated the Account Pooler token for ${token.hostName ?? token.hostId}.\n`,
          };
        }
        if (argv[0] === "client" && externalClients) {
          const policy = argv[1] === "codex-quota" ? "quotaPolicy" : argv[1] === "scope" ? "scopePolicy" : argv[1] === "limits" ? "limitsPolicy" : null;
          if (policy && argv[2] && (argv.length === 3 || (argv.length === 5 && argv[3] === "--change-json"))) {
            const change = argv.length === 5 ? JSON.parse(argv[4]!) : undefined;
            const result = await externalClients[policy](argv[2], change);
            // `expected` of a change accepts `usage` with any fields, so the answer can be sent back as it is.
            const shown = policy === "limitsPolicy" ? { ...result, usage: { ...("usage" in result ? result.usage : {}), codexLast24h: operations.codexClientDay(result.hostId) } } : result;
            return { exitCode: 0, stdout: JSON.stringify(shown) + "\n" };
          }
          if (argv[1] === "add" && argv[2]) {
            const flags = parseFlags(argv.slice(3), [], ["output", "project", "purpose", "account-scope-json"]);
            const output = flags.values.get("output");
            if (!output) throw new Error("--output is required (path on the BB server).");
            const projectId = flags.values.get("project") ?? null;
            const purpose = flags.values.get("purpose");
            if (purpose !== undefined && purpose !== "autopilot") throw Error("Unsupported client purpose.");
            const scopeInput=flags.values.get("account-scope-json");
            const scope=scopeInput===undefined?undefined:clientAccountScopeSchema.parse(JSON.parse(scopeInput));
            await externalClients.add(argv[2], output, projectId, purpose, scope);
            return { exitCode: 0, stdout: "External client token saved to private file on the BB server.\n" };
          }
          if (argv[1] === "project" && argv[2] && pluginClients) {
            const flags = parseFlags(argv.slice(3), ["off"], ["project"]);
            const project = flags.values.get("project"), off = flags.booleans.has("off");
            if (off && project !== undefined) throw new Error(HELP);
            return { exitCode: 0, stdout: JSON.stringify(await pluginClients.project(argv[2], off ? null : project)) + "\n" };
          }
          if (argv[1] === "revoke" && argv.length === 3) {
            await externalClients.revoke(argv[2]!);
            return { exitCode: 0, stdout: "External client revoked.\n" };
          }
          throw new Error(HELP);
        }
        if (argv[0] === "bypass") {
          const threadId = argv[1];
          if (threadId === undefined) throw new Error(HELP);
          const flags = parseFlags(argv.slice(2), ["off"], []);
          const input = bypassInputSchema.parse({
            threadId,
            bypassed: !flags.booleans.has("off"),
          });
          const result = await operations.setBypass(
            input.threadId,
            input.bypassed,
          );
          return {
            exitCode: 0,
            stdout: `${result.bypassed ? "Enabled" : "Disabled"} Account Pooler bypass for ${result.threadId}.\n`,
          };
        }
        throw new Error(HELP);
      } catch (error) {
        return {
          exitCode: 1,
          stderr: `${error instanceof Error ? error.message : String(error)}\n`,
        };
      }
    },
  });
}
