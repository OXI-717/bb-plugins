import {
  adminJournalListInputSchema,
  adminJournalPageSchema,
  type AdminJournal,
  type AdminJournalAction,
  type CliJournalMutation,
} from "./admin-journal.js";
import { modelRulesSchema } from "./model-rules.js";
import { pluginPrincipal } from "./plugin-principal.js";
import { codexResetSource, codexResetStatusSchema, type CodexResetStatus } from "./codex-reset-wire.js";
import {type NativeProbeInput,type NativeProbeResult} from './native-probe-wire.js';
import {maintenanceStatusSchema, type PoolMaintenance} from './maintenance.js';
import { accountProxyInputSchema, egressProfileSchema, egressDisplayStateSchema, registerProxyInputSchema, type AccountEgress } from "./account-egress.js";
import {nativeProbeInputSchema,nativeProbeResultSchema,nativeAccountUpdateSchema, type NativeAccountUpdate, nativeProjectsSchema, nativeAccountsSchema, nativeAccountSummarySchema, nativeThreadAccountSchema, nativeThreadChoicesSchema, nativeMoveThreadInputSchema, type NativeMoveThreadInput, type NativeThreadChoices, type NativeAccounts} from "./native-accounts.js";
import { httpScopeAcceptInputSchema, httpScopeRevokeInputSchema } from './http-scope-acceptance.js';
import {nativeCallersUpdateInputSchema,nativeCallersUpdateResultSchema,nativeExecutorCallersInputSchema,nativeExecutorCallersSchema,
  nativeLeaseDetailSchema,nativePriorityReserveInputSchema,nativePriorityReserveSchema,nativePriorityReserveUpdateInputSchema,
  nativePriorityReserveUpdateResultSchema,nativePriorityThreadsSchema,nativeReleaseUncertainInputSchema,nativeReleaseUncertainResultSchema,
  type NativeCallersUpdateInput,type NativeCallersUpdateResult,type NativeExecutorCallers,type NativeLeaseDetail,
  type NativePriorityReserve,type NativePriorityReserveUpdateInput,type NativePriorityReserveUpdateResult,type NativePriorityThreads,
  type NativeReleaseUncertainInput,type NativeReleaseUncertainResult} from './native-management-wire.js';
import {googleUltraRpc} from "./google-ultra-wire.js";
import type {GoogleUltraPanel} from "./google-ultra-panel.js";
import {agyAccountRpc} from "./agy-account-wire.js";
import type {AgyAccounts} from "./agy-accounts.js";
import {nativeAddAccountInputSchema,nativeAddAccountResultSchema,nativeEgressInputSchema,nativeEgressViewSchema,nativeSetEgressInputSchema,
  nativeSetEgressResultSchema,type NativeAddAccountResult,type NativeEgressRef,type NativeEgressView,type NativeSetEgressResult} from './native-egress-wire.js';
import { defineRpcContract, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  accountPolicySchema,
  accountRefSchema,
  weeklyBudgetChangeSchema,
  accountProjectsSchema,
  accountAddInputSchema,
  accountCapInputSchema,
  accountDrainInputSchema,
  accountRoleInputSchema,
  accountPoolConfigSchema,
  accountPoolConfigSetInputSchema,
  accountIdInputSchema,
  accountPriorityInputSchema,
  accountReorderInputSchema,
  accountSchema,
  accountSummarySchema,
  bypassInputSchema,
  codexLoginCancelSchema,
  codexLoginPollInputSchema,
  codexLoginPollSchema,
  codexLoginStartSchema,
  hubTokenSummarySchema,
  loginCompleteInputSchema,
  loginStartSchema,
  providerSchema,
  routedThreadStatusListSchema,
  statusSchema,
  nativeCheckStoppedInputSchema, nativeCheckStoppedDetailSchema, type NativeCheckStoppedResult,
  tokenRotateInputSchema,
  routingSetInputSchema,
  type AccountPoolConfigController,
} from "./contracts.js";
import type { PoolOperations } from "./operations.js";
import type { ClaudeOAuthLogin } from "./oauth-login.js";
import {nativeAccountChatsInputSchema,nativeWaitingChatsSchema,nativeAccountChatsSchema,type NativeWaitingChats,type NativeAccountChats} from "./native-chats-wire.js";
import { modelAccessViewSchema, modelGrantInputSchema, modelPairSchema, openModelsInputSchema, type ModelAccessView, type ModelGrantInput, type ModelPair, type OpenModelsInput } from "./model-access-wire.js";
import type { CodexDeviceLogin } from "./codex-device-login.js";
import type { GrokDeviceLogin } from "./grok-device-login.js";
import { PINNED_SUBSCRIPTION, type RemoteSubscriptionClient } from "./remote-subscription.js";
import { remoteSubscriptionInputSchema, remoteSubscriptionStatusSchema } from "./subscription-wire.js";

export const threadAccountStatusSchema = z.object({
  state: z.enum(["observed", "unobserved", "bypassed", "unsupported"]),
  account: accountSummarySchema.nullable(),
  lastUsedAt: z.number().nullable(),
  // Managed Antigravity: the account comes from the thread's lease, because the
  // official client sends the requests. The state stays "unobserved" for older readers.
  native: nativeThreadAccountSchema.optional(),
});
export type ThreadAccountStatus = z.infer<typeof threadAccountStatusSchema>;

// Older servers omit the flag on local choices. Keep the legacy fields even
// when unavailable so an older reader can still decode the response.
const localChoicesSchema=z.object({
 available:z.literal(true).optional(),
 currentAccountId:z.string().uuid().nullable(),mode:z.enum(['auto','manual']),pinned:z.boolean(),
 accounts:z.array(z.object({id:z.string().uuid(),label:z.string(),state:z.enum(['ready','exhausted','held','disabled','error']),until:z.number().int().nonnegative().nullable(),selectable:z.boolean(),assigned:z.boolean()}))
});
export const threadAccountChoicesSchema=z.union([localChoicesSchema,z.object({
 available:z.literal(false),currentAccountId:z.null(),mode:z.literal('auto'),pinned:z.literal(false),accounts:z.tuple([]),
 // Managed Antigravity: another kind of account and of choice, see native.moveThread.
 native:nativeThreadChoicesSchema.optional(),
})]);
export type ThreadAccountChoices=z.infer<typeof threadAccountChoicesSchema>;
const browserOpenInputSchema = z.object({
  accountId: z.string().uuid(),
  url: z.string().max(8192).url().refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  }, "Use an HTTPS link without embedded credentials").optional(),
}).strict();
export type BrowserOpenInput = z.infer<typeof browserOpenInputSchema>;

const remotePin = z.object({ url: z.string(), projectId: z.string(), hostId: z.string() }).strict();
const remoteInput = remotePin.extend({ token: z.string().max(256) });
const remoteStatus = z.object({ pin: remotePin.nullable(), configured: z.boolean() }).strict();
export type RemoteCodexPin = z.infer<typeof remotePin>;
export type RemoteCodexInput = z.infer<typeof remoteInput>;
export type RemoteCodexStatus = z.infer<typeof remoteStatus>;

/** Every `account.*` method below takes an account of any provider, Antigravity included. */
const accountRowSchema = accountSchema.extend({ id: accountRefSchema });

export const accountPoolRpcContract = defineRpcContract({
  "codexResets.status": { input: z.null(), output: codexResetStatusSchema },
  "remoteCodex.set": { input: remoteInput, output: z.null() },
  "remoteSubscription.set": { input: remoteSubscriptionInputSchema, output: remoteSubscriptionStatusSchema },
  "remoteSubscription.refresh": { input: z.null(), output: remoteSubscriptionStatusSchema },
  "remoteSubscription.clear": { input: z.null(), output: remoteSubscriptionStatusSchema },
  "maintenance.status": {input:z.null(), output:maintenanceStatusSchema},
  "native.setProjects": {input:z.object({accountId:z.string().min(1).max(80),projects:nativeProjectsSchema,expectedRevision:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),output:z.null()},
  "native.probe": {input:nativeProbeInputSchema,output:nativeProbeResultSchema},
  "native.updateAccount": {input:nativeAccountUpdateSchema,output:z.null()},
  "native.accounts": {input: z.null(), output: nativeAccountsSchema},
  "native.checkStopped": {input: nativeCheckStoppedInputSchema, output: nativeCheckStoppedDetailSchema},
  // Owner actions behind plain buttons. The boundary admits a verified BB client only.
  "native.leaseDetail": {input: nativeCheckStoppedInputSchema, output: nativeLeaseDetailSchema.nullable()},
  "native.releaseUncertain": {input: nativeReleaseUncertainInputSchema, output: nativeReleaseUncertainResultSchema},
  "native.executorCallers": {input: nativeExecutorCallersInputSchema, output: nativeExecutorCallersSchema.nullable()},
  "native.updateCallers": {input: nativeCallersUpdateInputSchema, output: nativeCallersUpdateResultSchema},
  "native.priorityReserve": {input: nativePriorityReserveInputSchema, output: nativePriorityReserveSchema.nullable()},
  "native.priorityThreads": {input: nativePriorityReserveInputSchema, output: nativePriorityThreadsSchema.nullable()},
  "native.waitingChats": {input: z.null(), output: nativeWaitingChatsSchema},
  "native.accountChats": {input: nativeAccountChatsInputSchema, output: nativeAccountChatsSchema.nullable()},
  "native.updatePriorityReserve": {input: nativePriorityReserveUpdateInputSchema, output: nativePriorityReserveUpdateResultSchema},
  "native.addAccount": {input: nativeAddAccountInputSchema, output: nativeAddAccountResultSchema},
  "native.egress": {input: nativeEgressInputSchema, output: nativeEgressViewSchema.nullable()},
  "native.setEgress": {input: nativeSetEgressInputSchema, output: nativeSetEgressResultSchema},
  "native.prefer": {input:z.object({executorId:z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),expectedRevision:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),output:z.null()},
  "egress.proxy":{input:accountProxyInputSchema,output:z.null()},
  "egress.registerProxy":{input:registerProxyInputSchema,output:z.object({id:z.string(),version:z.number().int().positive()}).strict()},
  "egress.status":{input:z.null(),output:egressDisplayStateSchema},
  "egress.bind":{input:z.object({accountId:accountRefSchema,ref:z.object({id:z.string(),version:z.number().int().positive()}).strict().nullable()}).strict(),output:z.null()},
  "egress.configure":{input:egressProfileSchema,output:z.null()},
  "egress.retire":{input:z.object({id:z.string(),version:z.number().int().positive(),retired:z.boolean()}).strict(),output:z.null()},
  "egress.scopeAccept":{input:httpScopeAcceptInputSchema,output:z.object({acceptanceId:z.string().uuid(),active:z.boolean()}).strict()},
  "egress.scopeRevoke":{input:httpScopeRevokeInputSchema,output:z.null()},
  "browser.open": { input: browserOpenInputSchema, output: z.object({ opened: z.literal(true) }).strict() },
  "thread.accountChoices": {input:z.object({threadId:z.string().min(1)}).strict(),output:threadAccountChoicesSchema},
  "thread.switchAccount": {input:z.object({threadId:z.string().min(1),accountId:z.string().uuid().nullable()}).strict(),output:localChoicesSchema},
  "native.moveThread": {input:nativeMoveThreadInputSchema,output:nativeThreadChoicesSchema},
  "thread.account": { input: z.object({ threadId: z.string().min(1) }).strict(), output: threadAccountStatusSchema },
  "account.add": {
    input: accountAddInputSchema,
    output: accountRowSchema,
  },
  "account.list": {
    input: z.null(),
    output: z.array(accountSummarySchema),
  },
  "account.remove": {
    input: accountIdInputSchema,
    output: z.object({ removed: z.boolean() }).strict(),
  },
  "account.enable": {
    input: accountIdInputSchema,
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "account.disable": {
    input: accountIdInputSchema,
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "projects.list": { input: z.null(), output: z.array(z.object({ id: z.string(), name: z.string() }).strict()) },
  "account.setModelRules": {
    input: z.object({ accountId: accountRefSchema, modelRules: modelRulesSchema, expectedModelRules: modelRulesSchema.nullable().optional() }).strict(),
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "account.setProjects": {
    input: z.object({ accountId: accountRefSchema, projects: accountProjectsSchema, expectedProjects: accountProjectsSchema.nullable().optional() }).strict(),
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "account.setAutopilotAllowed": {
    input: z.object({accountId:accountRefSchema,allowed:z.boolean(),expectedAllowed:z.boolean()}).strict(),
    output: z.object({account:accountRowSchema.nullable()}).strict(),
  },
  "account.setPolicy": {
    input: z.object({ accountId: accountRefSchema, policy: accountPolicySchema }).strict(),
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "account.setWeeklyBudget": {
    input: weeklyBudgetChangeSchema,
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "account.setEmail": {
    input:z.object({accountId:accountRefSchema,email:z.string().trim().email().max(254).nullable(),expectedEmail:z.string().email().nullable().optional()}).strict(),
    output:z.object({account:accountRowSchema.nullable()}).strict(),
  },
  "account.setPriority": {
    input: accountPriorityInputSchema,
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "account.setRole": {
    input: accountRoleInputSchema,
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "account.setDrainOnce": {
    input: accountDrainInputSchema,
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "account.setCap": {
    input: accountCapInputSchema,
    output: z.object({ account: accountRowSchema.nullable() }).strict(),
  },
  "account.reorder": {
    input: accountReorderInputSchema,
    output: z.null(),
  },
  "account.refreshUsage": {
    input: z.object({ accountId: accountRefSchema }).strict(),
    output: z.object({ account: z.union([accountSummarySchema, nativeAccountSummarySchema]).nullable() }).strict(),
  },
  // The owner decides here which models are open. `bb pool` only shows them.
  "models.access": { input: z.null(), output: modelAccessViewSchema },
  "models.setOpen": { input: openModelsInputSchema, output: modelAccessViewSchema },
  "models.grant": { input: modelGrantInputSchema, output: modelAccessViewSchema },
  "models.revoke": { input: modelPairSchema, output: modelAccessViewSchema },
  "routing.set": {
    input: routingSetInputSchema,
    output: z
      .object({ provider: providerSchema, enabled: z.boolean() })
      .strict(),
  },
  "vpnPolicy.get": {
    input: z.null(),
    output: accountPoolConfigSchema.pick({ vpnGuardEnabled: true, vpnPolicyVersion: true, vpnOnlyProviders: true }).strict(),
  },
  "config.get": {
    input: z.null(),
    output: accountPoolConfigSchema,
  },
  "config.set": {
    input: accountPoolConfigSetInputSchema,
    output: accountPoolConfigSchema,
  },
  "login.start": {
    input: z.null(),
    output: loginStartSchema,
  },
  "login.reauthorize": {
    input: z.object({accountId:z.string().uuid()}).strict(),
    output: loginStartSchema,
  },
  "login.complete": {
    input: loginCompleteInputSchema,
    output: accountSchema,
  },
  "codexLogin.start": {
    input: z.object({accountId: z.string().uuid()}).strict().nullable(),
    output: codexLoginStartSchema,
  },
  "codexLogin.poll": {
    input: codexLoginPollInputSchema,
    output: codexLoginPollSchema,
  },
  "codexLogin.cancel": {
    input: codexLoginPollInputSchema,
    output: codexLoginCancelSchema,
  },
  "grokLogin.start": {
    input: z.object({accountId: z.string().uuid()}).strict().nullable(),
    output: codexLoginStartSchema,
  },
  "grokLogin.poll": {
    input: codexLoginPollInputSchema,
    output: codexLoginPollSchema,
  },
  "grokLogin.cancel": {
    input: codexLoginPollInputSchema,
    output: codexLoginCancelSchema,
  },
  "status.get": {
    input: z.null(),
    output: statusSchema.extend({ remoteCodex: remoteStatus.optional(), remoteSubscription: remoteSubscriptionStatusSchema.optional() }),
  },
  "status.routedThreads": {
    input: z.null(),
    output: routedThreadStatusListSchema,
  },
  "token.rotate": {
    input: tokenRotateInputSchema,
    output: hubTokenSummarySchema,
  },
  "bypass.set": {
    input: bypassInputSchema,
    output: bypassInputSchema,
  },
  "journal.list": {
    input: adminJournalListInputSchema,
    output: adminJournalPageSchema,
  },
  ...googleUltraRpc,
  ...agyAccountRpc,
});

/** Exhaustive classification of every RPC method in `accountPoolRpcContract`. */
export const RPC_JOURNAL_METHODS: Record<
  keyof typeof accountPoolRpcContract,
  "read" | "session" | AdminJournalAction | readonly AdminJournalAction[]
> = {
  "codexResets.status": "read", "maintenance.status": "read", "native.probe": "read", "native.accounts": "read",
  "native.checkStopped": "read", "native.leaseDetail": "read", "native.executorCallers": "read",
  "native.priorityReserve": "read", "native.priorityThreads": "read", "native.accountChats": "read", "native.waitingChats": "read", "native.egress": "read",
  "egress.status": "read", "browser.open": "read", "thread.accountChoices": "read", "thread.account": "read",
  "account.list": "read", "projects.list": "read", "account.refreshUsage": "read", "vpnPolicy.get": "read",
  "config.get": "read", "models.access": "read", "status.get": "read", "status.routedThreads": "read", "remoteSubscription.refresh": "read",
  "journal.list": "read", "googleUltra.status": "read", "googleUltra.loginProgress": "read",
  "agyAccounts.status": "read", "agyAccounts.check": "read", "agyAccounts.loginProgress": "read",
  "login.start": "session", "login.reauthorize": "session", "codexLogin.start": "session",
  "codexLogin.cancel": "session", "grokLogin.start": "session", "grokLogin.cancel": "session",
  // The panel writes one entry for a sign-in, whichever call learns its end.
  "googleUltra.loginStart": "session", "googleUltra.loginSubmit": "session", "googleUltra.loginCancel": "session",
  "agyAccounts.loginStart": "session", "agyAccounts.loginSubmit": "session", "agyAccounts.loginCancel": "session",
  "agyAccounts.connect": "native.connect-machine", "agyAccounts.repair": "native.repair",
  "googleUltra.setProject": "google-ultra.project", "googleUltra.logout": "google-ultra.logout",
  "account.add": "account.add", "account.remove": "account.remove", "account.enable": "account.enable",
  "account.disable": "account.disable", "account.setModelRules": "account.model-rules",
  "account.setProjects": "account.projects", "account.setAutopilotAllowed": "account.autopilot",
  "account.setPolicy": "account.policy", "account.setWeeklyBudget": "account.weekly-budget",
  "account.setEmail": "account.email", "account.setPriority": "account.priority", "account.setRole": "account.role",
  "account.setDrainOnce": "account.drain", "account.setCap": "account.cap", "account.reorder": "account.reorder",
  "routing.set": "routing.set", "config.set": ["config.set", "config.vpn-only", "config.weekly-rule"],
  "login.complete": "account.add", "codexLogin.poll": "account.add", "grokLogin.poll": "account.add",
  "models.setOpen": "models.open", "models.grant": "models.grant", "models.revoke": "models.revoke",
  "token.rotate": "token.rotate", "bypass.set": "bypass.set", "thread.switchAccount": "thread.switch-account",
  "egress.proxy": "egress.proxy", "egress.registerProxy": "egress.register-proxy", "egress.bind": "egress.bind",
  "egress.configure": "egress.configure", "egress.retire": "egress.retire",
  "egress.scopeAccept": "egress.scope-accept", "egress.scopeRevoke": "egress.scope-revoke",
  "remoteCodex.set": "remote.codex-set", "remoteSubscription.set": "remote.subscription-set", "remoteSubscription.clear": "remote.subscription-clear",
  "native.setProjects": "native.set-projects", "native.updateAccount": "native.update-account",
  "native.releaseUncertain": "native.release-uncertain", "native.updateCallers": "native.update-callers",
  "native.updatePriorityReserve": "native.update-priority-reserve", "native.addAccount": "native.add-account",
  "native.setEgress": "native.set-egress", "native.prefer": "native.prefer", "native.moveThread": "native.move-thread",
};

const cliJson = (s: string | undefined): unknown => { if (!s) return undefined; try { return JSON.parse(s); } catch { return undefined; } };
const cliFlag = (a: readonly string[], n: string): string | undefined => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
const cliProvider = (v: unknown) => providerSchema.safeParse(v).data ?? null;
const CLI_MAINT: Record<string, AdminJournalAction> = {
  acquire: "maintenance.acquire", "acquire-graceful": "maintenance.acquire-graceful", "acquire-upgrade": "maintenance.acquire-upgrade",
  "seal-upgrade": "maintenance.seal-upgrade", interrupt: "maintenance.interrupt", release: "maintenance.release",
};

/** Single table mapping mutating `bb pool` CLI commands to journal actions; returns null for read-only commands. */
const CLI_JOURNAL_ROUTES: Record<string, (argv: readonly string[]) => CliJournalMutation | null> = {
  account: a => {
    const [, s, x, y] = a;
    if (s === "add" && !a.includes("--login")) return { action: "account.add", provider: cliProvider(cliFlag(a, "--provider")), input: { sourceKind: a.includes("--draft") ? "draft" : a.includes("--import") ? "import" : "api-key", label: cliFlag(a, "--label"), priority: Number(cliFlag(a, "--priority") ?? 100) } };
    if (s === "login-complete") return { action: "account.add", provider: "claude", input: { sourceKind: "oauth" } };
    if (s === "login-poll") return { action: "account.add", provider: cliProvider(cliFlag(a, "--provider") ?? "codex"), input: { sourceKind: "oauth" } };
    if (s === "remove" && x) return { action: "account.remove", targetId: x, input: {} };
    if ((s === "enable" || s === "disable") && x) return { action: `account.${s}`, targetId: x, input: { enabled: s === "enable" } };
    if (s === "role" && x && y) return { action: "account.role", targetId: x, input: { role: y } };
    if (s === "priority" && x && y) return { action: "account.priority", targetId: x, input: { priority: Number(y) } };
    if (s === "projects" && x && y) return { action: "account.projects", targetId: x, input: { projects: y === "off" ? { onlySelected: false, rules: [] } : cliJson(y) } };
    if (s === "model-rules" && x && y) return { action: "account.model-rules", targetId: x, input: { modelRules: y === "off" ? [] : cliJson(y) } };
    if (s === "cap" && x && y) return { action: "account.cap", targetId: x, input: { cap: y === "off" ? null : { early: Number(y), late: Number(a[4]) } } };
    return s === "reorder" && x ? { action: "account.reorder", provider: cliProvider(x), input: { order: a.slice(3) } } : null;
  },
  routing: a => (a[1] ? { action: "routing.set", provider: cliProvider(a[1]), input: { routingEnabled: !a.includes("--off") } } : null),
  config: a => (a[1] === "set" && a[2] ? { action: a[2] === "vpnOnlyProviders" || a[2] === "vpnGuardEnabled" ? "config.vpn-only" : "config.set", input: { [a[2]]: a[3] } } : null),
  token: a => (a[1] === "rotate" ? { action: "token.rotate", targetId: cliFlag(a, "--machine") ?? null, input: {} } : null),
  bypass: a => (a[1] ? { action: "bypass.set", targetId: a[1], input: { threadId: a[1], bypassed: !a.includes("--off") } } : null),
  egress: a => {
    const [, s, x, y] = a;
    if (s === "configure" && x) { const p = cliJson(x) as Record<string, unknown> | undefined; return { action: "egress.configure", targetId: p?.id && p?.version ? `${p.id}:${p.version}` : null, input: p ?? {} }; }
    if (s === "bind" && x && y && a[4]) return { action: "egress.bind", targetId: x, input: { ref: { id: y, version: Number(a[4]) } } };
    if (s === "unbind" && x) return { action: "egress.bind", targetId: x, input: { ref: null } };
    if ((s === "retire" || s === "restore") && x && y) return { action: "egress.retire", targetId: `${x}:${y}`, input: { retired: s === "retire" } };
    if (s === "display-name" && x && y) return { action: "egress.display-name", targetId: `${x}:${y}`, input: { displayName: a[4] } };
    return s === "timezone" && x && y ? { action: "egress.timezone", targetId: `${x}:${y}`, input: { timezone: a[4] === "auto" ? null : a[4] } } : null;
  },
  client: a => {
    const [, s, x] = a;
    if (!x) return null;
    const targetId = `external_${x}`, raw = cliFlag(a, "--change-json"), p = cliJson(raw) as Record<string, unknown> | undefined;
    if (s === "add") return { action: "client.add", targetId, input: { projectId: cliFlag(a, "--project") ?? null, purpose: cliFlag(a, "--purpose") ?? null, accountScope: cliJson(cliFlag(a, "--account-scope-json")) ?? null } };
    if (s === "revoke") return { action: "client.revoke", targetId, input: {} };
    if (s === "project") {
      const projectId = a.includes("--off") ? null : cliFlag(a, "--project");
      return projectId === undefined ? null : { action: "client.project", targetId: pluginPrincipal(x), input: { projectId } };
    }
    if (raw === undefined) return null;
    if (s === "codex-quota") return { action: "client.quota-policy", provider: "codex", targetId, input: { quotaException: p?.enabled } };
    if (s === "scope") return { action: "client.scope-policy", targetId, input: { accountScope: p?.accountScope } };
    return s === "limits" ? { action: "client.limits-policy", targetId, input: { clientLimits: p?.limits } } : null;
  },
  // The owner's UUID ends the pause: the journal does not show it.
  maintenance: a => (a[1] && CLI_MAINT[a[1]] ? { action: CLI_MAINT[a[1]]!, targetId: null, input: {} } : null),
  native: a => {
    const [, s, x, y] = a;
    if (s === "configure" && x) { const e = cliJson(x) as Record<string, unknown> | undefined; return { action: "native.configure", provider: "agy", targetId: typeof e?.accountId === "string" ? e.accountId : null, input: { executorId: e?.id, hostId: e?.hostId, enabled: e?.enabled, autopilotAllowed: e?.autopilotAllowed } }; }
    if (s === "remove" && x) return { action: "account.remove", provider: "agy", targetId: x, input: {} };
    if (s === "prefer" && x) return { action: "native.prefer", provider: "agy", targetId: x, input: { executorId: x } };
    if (s === "mode" && x) return { action: "native.mode", provider: "agy", input: { managed: x === "managed" } };
    if (s === "reserve" && x && y) return { action: "native.update-priority-reserve", provider: "agy", targetId: x, input: y === "off" ? { reservedSlots: 0, priorityThreadIds: [] } : (cliJson(y) as Record<string, unknown> | undefined) ?? {} };
    if ((s === "pause" || s === "resume") && x) return { action: `native.${s}`, provider: "agy", targetId: x, input: { hostId: x, ...(s === "pause" ? { pauseMinutes: y === "--minutes" ? Number(a[4]) : 30 } : {}) } };
    if (s === "work-gateway" && x) return { action: "native.work-gateway", provider: "agy", input: { workGateway: x === "off" ? null : x } };
    return s === "attest-stopped" && x ? { action: "native.attest-stopped", provider: "agy", targetId: x, input: { leaseId: x, releaseMode: "attested-stopped" } } : null;
  },
};

export const parseCliMutation = (argv: readonly string[]): CliJournalMutation | null =>
  (argv[0] && Object.hasOwn(CLI_JOURNAL_ROUTES, argv[0]) ? CLI_JOURNAL_ROUTES[argv[0]]!(argv) : null);

export interface NativeOwnerActions {
  leaseDetail(leaseId:string):Promise<NativeLeaseDetail|null>;
  releaseUncertain(input:NativeReleaseUncertainInput):Promise<NativeReleaseUncertainResult>;
  executorCallers(accountId:string,executorId:string):Promise<NativeExecutorCallers|null>;
  updateCallers(input:NativeCallersUpdateInput):Promise<NativeCallersUpdateResult>;
  priorityReserve(accountId:string):Promise<NativePriorityReserve|null>;
  priorityThreads(accountId:string):Promise<NativePriorityThreads|null>;
  waitingChats():Promise<NativeWaitingChats>;
  accountChats(accountId:string):Promise<NativeAccountChats|null>;
  updatePriorityReserve(input:NativePriorityReserveUpdateInput):Promise<NativePriorityReserveUpdateResult>;
  addAccount(label:string):Promise<NativeAddAccountResult>;
  egress(accountId:string):Promise<NativeEgressView|null>;
  setEgress(input:{accountId:string;ref:NativeEgressRef|null}):Promise<NativeSetEgressResult>;
}

export interface ModelOwnerActions {
  view(): Promise<ModelAccessView>;
  setOpen(input: OpenModelsInput): Promise<ModelAccessView>;
  grant(input: ModelGrantInput): Promise<ModelAccessView>;
  revoke(pair: ModelPair): Promise<ModelAccessView>;
}

export function createRpcHandlers(
  operations: PoolOperations,
  login: ClaudeOAuthLogin,
  codexLogin: CodexDeviceLogin,
  config: AccountPoolConfigController,
  threadAccount: (threadId: string) => Promise<ThreadAccountStatus> = async () => ({ state: "unobserved", account: null, lastUsedAt: null }),
  projectsList: () => Promise<Array<{ id: string; name: string }>> = async () => [],
  openBrowser: (input: BrowserOpenInput) => Promise<{ opened: true }> = async () => { throw new Error("Account browser unavailable"); },
  egress?:AccountEgress,
  grokLogin?: GrokDeviceLogin,
  nativeAccounts: () => Promise<NativeAccounts> = async () => ({managed: false, accounts: []}),
  nativeSetProjects: (accountId:string,projects:import('./contracts.js').AccountProjects,revision:string)=>Promise<null> = async()=>{throw Error('Native project settings unavailable');},
  nativePrefer:(executorId:string,revision:string)=>Promise<null> = async()=>{throw Error('Native account selection unavailable');},
  maintenance?: Pick<PoolMaintenance,'shownStatus'>,
  nativeUpdateAccount:(input:NativeAccountUpdate)=>Promise<null> = async()=>{throw Error('Native settings unavailable');},
  nativeProbe:(input:NativeProbeInput)=>Promise<NativeProbeResult> = async input=>({...input,status:'runtime-unavailable',verified:false,observedAt:Date.now(),catalog:[]}),
  selection?: {choices:(threadId:string)=>Promise<ThreadAccountChoices>;switch:(threadId:string,accountId:string|null)=>Promise<z.infer<typeof localChoicesSchema>>;move:(input:NativeMoveThreadInput)=>Promise<NativeThreadChoices>},
  checkNativeStopped: (id:string)=>Promise<NativeCheckStoppedResult> = async()=>{throw Error("Native process check unavailable");},
  nativeOwner?: NativeOwnerActions,
  remote?: { status(): RemoteCodexStatus; save(input: RemoteCodexInput): Promise<null> } | null,
  codexResetStatus: () => CodexResetStatus = () => ({ source: codexResetSource, state: "disabled" }),
  subscription?: Pick<RemoteSubscriptionClient, "status" | "set" | "refresh" | "clear"> | null,
  adminJournal?: Pick<AdminJournal, "list">,
  googleUltra?: Pick<GoogleUltraPanel, "status" | "start" | "progress" | "submit" | "cancel" | "setProject" | "logout">,
  agyAccounts?: Pick<AgyAccounts, "status" | "connect" | "check" | "repair" | "loginStart" | "loginProgress" | "loginSubmit" | "loginCancel">,
  modelOwner?: ModelOwnerActions,
): PluginRpcHandlers<typeof accountPoolRpcContract> {
  const external = () => { if (!subscription) throw Error(PINNED_SUBSCRIPTION); return subscription; };
  const ultra = () => { if (!googleUltra) throw Error("Google AI Ultra sign-in unavailable"); return googleUltra; };
  const agy = () => { if (!agyAccounts) throw Error("Antigravity connections unavailable"); return agyAccounts; };
  const models = () => { if (!modelOwner) throw Error("Model access unavailable"); return modelOwner; };
  const owner=()=>{if(!nativeOwner)throw Error('Native owner actions unavailable');return nativeOwner;};
  return {
    "codexResets.status": () => codexResetStatus(),
    "remoteCodex.set": input => {
      if (!remote) throw Error("Remote mode disabled.");
      return remote.save(input);
    },
    "remoteSubscription.set": input => external().set(input),
    "remoteSubscription.refresh": () => external().refresh(),
    "remoteSubscription.clear": () => external().clear(),
    "maintenance.status":()=>{if(!maintenance)throw Error('Maintenance unavailable');return maintenance.shownStatus();},
    "native.accounts": () => nativeAccounts(),
    "native.checkStopped": ({leaseId}) => checkNativeStopped(leaseId),
    "native.leaseDetail": ({leaseId}) => owner().leaseDetail(leaseId),
    "native.releaseUncertain": input => owner().releaseUncertain(input),
    "native.executorCallers": ({accountId,executorId}) => owner().executorCallers(accountId,executorId),
    "native.updateCallers": input => owner().updateCallers(input),
    "native.priorityReserve": ({accountId}) => owner().priorityReserve(accountId),
    "native.priorityThreads": ({accountId}) => owner().priorityThreads(accountId),
    "native.waitingChats": () => owner().waitingChats(),
    "native.accountChats": ({accountId}) => owner().accountChats(accountId),
    "native.updatePriorityReserve": input => owner().updatePriorityReserve(input),
    "native.addAccount": ({label}) => owner().addAccount(label),
    "native.egress": ({accountId}) => owner().egress(accountId),
    "native.setEgress": input => owner().setEgress(input),
    "native.probe": input=>nativeProbe(input),
    "native.updateAccount": input => nativeUpdateAccount(input),
    "native.prefer": ({executorId,expectedRevision}) => nativePrefer(executorId,expectedRevision),
    "native.setProjects": ({accountId,projects,expectedRevision}) => nativeSetProjects(accountId,projects,expectedRevision),
    "egress.proxy":async input=>{if(!egress)throw Error("Egress unavailable");await egress.configureProxy(input);return null;},
    "egress.registerProxy": input => {
      if (!egress) throw new Error("Egress unavailable");
      return egress.registerProxy(input);
    },
    "egress.status":()=>{if(!egress)throw Error("Egress unavailable");return egress.displaySnapshot();},
    "egress.configure":async input=>{if(!egress)throw Error("Egress unavailable");await egress.configure(input);return null;},
    "egress.retire":async({id,version,retired})=>{if(!egress)throw Error("Egress unavailable");await egress.setRetired({id,version},retired);return null;},
    "egress.scopeAccept":async input=>{if(!egress)throw Error('Egress unavailable');return egress.acceptScope(input);},
    "egress.scopeRevoke":async input=>{if(!egress)throw Error('Egress unavailable');await egress.revokeScope(input);return null;},
    "egress.bind":async({accountId,ref})=>{if(!egress)throw Error("Egress unavailable");await egress.bind(accountId,ref);return null;},
    "browser.open": input => openBrowser(input),
    "projects.list": () => projectsList(),
    "account.setModelRules": async ({ accountId, modelRules, expectedModelRules }) => ({ account: await operations.setModelRules(accountId, modelRules, expectedModelRules) }),
    "account.setProjects": async ({ accountId, projects, expectedProjects }) => ({ account: await operations.setProjects(accountId, projects, expectedProjects) }),
    "thread.account": ({ threadId }) => threadAccount(threadId),
    "thread.accountChoices": ({threadId})=>{if(!selection)throw Error("Выбор аккаунта недоступен");return selection.choices(threadId);},
    "native.moveThread": input=>{if(!selection)throw Error("Выбор аккаунта недоступен");return selection.move(input);},
    "thread.switchAccount": ({threadId,accountId})=>{if(!selection)throw Error("Выбор аккаунта недоступен");return selection.switch(threadId,accountId);},
    "account.add": (input) => operations.add(input),
    "account.list": () => operations.list(),
    "account.remove": async ({ id }) => ({
      removed: await operations.remove(id),
    }),
    "account.enable": async ({ id }) => ({
      account: await operations.enable(id),
    }),
    "account.disable": async ({ id }) => ({
      account: await operations.disable(id),
    }),
    "account.setAutopilotAllowed": async ({accountId,allowed,expectedAllowed}) => ({account:await operations.setAutopilotAllowed(accountId,allowed,expectedAllowed)}),
    "account.setPolicy": async ({ accountId, policy }) => ({
      account: await operations.setPolicy(accountId, policy),
    }),
    "account.setWeeklyBudget": async input => ({ account: await operations.setWeeklyBudget(input) }),
    "account.setEmail":async({accountId,email,expectedEmail})=>({account:await operations.setEmail(accountId,email,expectedEmail)}),
    "account.setPriority": async ({ accountId, priority }) => ({
      account: await operations.setPriority(accountId, priority),
    }),
    "account.setRole": async ({ accountId, role }) => ({
      account: await operations.setRole(accountId, role),
    }),
    "account.setDrainOnce": async ({ accountId, enabled, allProjects }) => ({
      account: await operations.setDrainOnce(accountId, enabled, allProjects),
    }),
    "account.setCap": async ({ accountId, cap }) => ({
      account: await operations.setCap(accountId, cap),
    }),
    "account.refreshUsage": async ({ accountId }) => ({
      account: await operations.refreshUsage(accountId),
    }),
    "account.reorder": async ({ provider, accountIds }) => {
      await operations.reorder(provider, accountIds);
      return null;
    },
    "models.access": () => models().view(),
    "models.setOpen": input => models().setOpen(input),
    "models.grant": input => models().grant(input),
    "models.revoke": input => models().revoke(input),
    "routing.set": async ({ provider, enabled }) => {
      await operations.setRouting(provider, enabled);
      return { provider, enabled };
    },
    "vpnPolicy.get": async () => {
      const { vpnGuardEnabled, vpnPolicyVersion, vpnOnlyProviders } = await config.get();
      return { vpnGuardEnabled, vpnPolicyVersion, vpnOnlyProviders };
    },
    "config.get": () => config.get(),
    "config.set": (input) => config.set(input),
    "login.start": () => login.start(),
    "login.reauthorize": async ({accountId}) => {
      await operations.validateClaudeReauthorization(accountId);
      return login.start(accountId);
    },
    "login.complete": (input) => login.complete(input),
    "codexLogin.start": (input) => codexLogin.start(input?.accountId),
    "codexLogin.poll": (input) => codexLogin.poll(input),
    "codexLogin.cancel": (input) => ({
      cancelled: codexLogin.cancel(input),
    }),
    "grokLogin.start": (input) => {
      if (grokLogin === undefined) throw new Error("Grok sign-in is unavailable.");
      return grokLogin.start(input?.accountId);
    },
    "grokLogin.poll": (input) => {
      if (grokLogin === undefined) throw new Error("Grok sign-in is unavailable.");
      return grokLogin.poll(input);
    },
    "grokLogin.cancel": (input) => ({
      cancelled: grokLogin === undefined ? false : grokLogin.cancel(input),
    }),
    "status.get": async () => {
      const status = await operations.status();
      const connected = subscription?.status();
      // An ordinary pool answers as before: some readers accept no new fields.
      return { ...status, ...(remote ? { remoteCodex: remote.status() } : {}),
        ...(connected && connected.state !== "none" ? { remoteSubscription: connected } : {}) };
    },
    "status.routedThreads": () => operations.routedThreadsWithoutLocalLogin(),
    "token.rotate": ({ machine }) => operations.rotateToken(machine),
    "bypass.set": ({ threadId, bypassed }) =>
      operations.setBypass(threadId, bypassed),
    "journal.list": (input) => {
      if (!adminJournal) throw Error("Admin journal unavailable.");
      return adminJournal.list(input);
    },
    "googleUltra.status": () => ultra().status(),
    "googleUltra.loginStart": input => ultra().start(input),
    "googleUltra.loginProgress": input => ultra().progress(input),
    "googleUltra.loginSubmit": input => ultra().submit(input),
    "googleUltra.loginCancel": input => ultra().cancel(input),
    "googleUltra.setProject": input => ultra().setProject(input),
    "googleUltra.logout": input => ultra().logout(input),
    "agyAccounts.status": () => agy().status(),
    "agyAccounts.connect": input => agy().connect(input),
    "agyAccounts.check": input => agy().check(input),
    "agyAccounts.repair": input => agy().repair(input),
    "agyAccounts.loginStart": input => agy().loginStart(input),
    "agyAccounts.loginProgress": input => agy().loginProgress(input),
    "agyAccounts.loginSubmit": input => agy().loginSubmit(input),
    "agyAccounts.loginCancel": input => agy().loginCancel(input),
  };
}
