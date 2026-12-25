import { modelRulesSchema } from "./model-rules.js";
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
import type {AgyOAuthLogin} from "./agy-oauth-login.js";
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
  "agyLogin.openBrowser": {input:z.object({sessionId:z.string().min(1).max(128)}).strict(),output:z.object({opened:z.literal(true)}).strict()},
  "agyLogin.start": {input:z.null(),output:z.object({sessionId:z.string().min(1).max(128),authorizeUrl:z.string().url(),expiresAt:z.number().int().positive()}).strict()},
  "agyLogin.complete": {input:z.object({sessionId:z.string().min(1).max(128),pasted:z.string().trim().min(1).max(16384)}).strict(),output:accountSchema},
  "agyLogin.cancel": {input:z.object({sessionId:z.string().min(1).max(128)}).strict(),output:z.object({cancelled:z.literal(true)}).strict()},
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
});

export interface NativeOwnerActions {
  leaseDetail(leaseId:string):Promise<NativeLeaseDetail|null>;
  releaseUncertain(input:NativeReleaseUncertainInput):Promise<NativeReleaseUncertainResult>;
  executorCallers(accountId:string,executorId:string):Promise<NativeExecutorCallers|null>;
  updateCallers(input:NativeCallersUpdateInput):Promise<NativeCallersUpdateResult>;
  priorityReserve(accountId:string):Promise<NativePriorityReserve|null>;
  priorityThreads(accountId:string):Promise<NativePriorityThreads|null>;
  updatePriorityReserve(input:NativePriorityReserveUpdateInput):Promise<NativePriorityReserveUpdateResult>;
  addAccount(label:string):Promise<NativeAddAccountResult>;
  egress(accountId:string):Promise<NativeEgressView|null>;
  setEgress(input:{accountId:string;ref:NativeEgressRef|null}):Promise<NativeSetEgressResult>;
}

export function createRpcHandlers(
  operations: PoolOperations,
  login: ClaudeOAuthLogin,
  codexLogin: CodexDeviceLogin,
  config: AccountPoolConfigController,
  threadAccount: (threadId: string) => Promise<ThreadAccountStatus> = async () => ({ state: "unobserved", account: null, lastUsedAt: null }),
  projectsList: () => Promise<Array<{ id: string; name: string }>> = async () => [],
  openBrowser: (input: BrowserOpenInput) => Promise<{ opened: true }> = async () => { throw new Error("Account browser unavailable"); },
  agyLogin?: AgyOAuthLogin,
  openAgyBrowser:(url:string)=>Promise<{opened:true}>=async()=>{throw Error("Sign-in browser unavailable");},
  egress?:AccountEgress,
  grokLogin?: GrokDeviceLogin,
  nativeAccounts: () => Promise<NativeAccounts> = async () => ({managed: false, accounts: []}),
  nativeSetProjects: (accountId:string,projects:import('./contracts.js').AccountProjects,revision:string)=>Promise<null> = async()=>{throw Error('Native project settings unavailable');},
  nativePrefer:(executorId:string,revision:string)=>Promise<null> = async()=>{throw Error('Native account selection unavailable');},
  maintenance?: Pick<PoolMaintenance,'status'>,
  nativeUpdateAccount:(input:NativeAccountUpdate)=>Promise<null> = async()=>{throw Error('Native settings unavailable');},
  nativeProbe:(input:NativeProbeInput)=>Promise<NativeProbeResult> = async input=>({...input,status:'runtime-unavailable',verified:false,observedAt:Date.now(),catalog:[]}),
  selection?: {choices:(threadId:string)=>Promise<ThreadAccountChoices>;switch:(threadId:string,accountId:string|null)=>Promise<z.infer<typeof localChoicesSchema>>;move:(input:NativeMoveThreadInput)=>Promise<NativeThreadChoices>},
  checkNativeStopped: (id:string)=>Promise<NativeCheckStoppedResult> = async()=>{throw Error("Native process check unavailable");},
  nativeOwner?: NativeOwnerActions,
  remote?: { status(): RemoteCodexStatus; save(input: RemoteCodexInput): Promise<null> } | null,
  codexResetStatus: () => CodexResetStatus = () => ({ source: codexResetSource, state: "disabled" }),
  subscription?: Pick<RemoteSubscriptionClient, "status" | "set" | "refresh" | "clear"> | null,
): PluginRpcHandlers<typeof accountPoolRpcContract> {
  const external = () => { if (!subscription) throw Error(PINNED_SUBSCRIPTION); return subscription; };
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
    "maintenance.status":()=>{if(!maintenance)throw Error('Maintenance unavailable');return maintenance.status();},
    "native.accounts": () => nativeAccounts(),
    "native.checkStopped": ({leaseId}) => checkNativeStopped(leaseId),
    "native.leaseDetail": ({leaseId}) => owner().leaseDetail(leaseId),
    "native.releaseUncertain": input => owner().releaseUncertain(input),
    "native.executorCallers": ({accountId,executorId}) => owner().executorCallers(accountId,executorId),
    "native.updateCallers": input => owner().updateCallers(input),
    "native.priorityReserve": ({accountId}) => owner().priorityReserve(accountId),
    "native.priorityThreads": ({accountId}) => owner().priorityThreads(accountId),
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
    "agyLogin.openBrowser":({sessionId})=>{if(!agyLogin)throw Error("Antigravity login unavailable");return openAgyBrowser(agyLogin.authorizationUrl(sessionId));},
    "agyLogin.start":()=>{if(!agyLogin)throw Error('Antigravity login unavailable');return agyLogin.start();},
    "agyLogin.complete":async({sessionId,pasted})=>{if(!agyLogin)throw Error('Antigravity login unavailable');return operations.addAgyOAuth(await agyLogin.complete(sessionId,pasted));},
    "agyLogin.cancel":({sessionId})=>{if(!agyLogin)throw Error('Antigravity login unavailable');agyLogin.cancel(sessionId);return {cancelled:true};},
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
  };
}
