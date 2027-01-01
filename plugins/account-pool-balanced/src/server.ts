import { releasedService } from './released-service.js';
import { AdminJournal, NATIVE_MANAGEMENT_AUDIT_KEY, readLegacyNativeAudit } from "./admin-journal.js";
import { isDeepStrictEqual } from "node:util";
import {setTimeout as delay} from 'node:timers/promises';
import type {Telemetry} from './telemetry-cli.js';
import {readOperationalStatus,scopedReadiness} from './operational-status.js';
import { CodexResetMonitor } from "./codex-reset-monitor.js";
import { CodexResetSignals } from "./codex-reset-signals.js";
import {startLoopDelay} from './loop-delay.js';
import {startCatalogTiming} from './catalog-timing.js';
import type {NativeMoveThreadInput} from './native-accounts.js';
import {ThreadAccountSelection} from './thread-account-selection.js';
import {admittedByRules,projectTier} from './project-policy.js';
import {blockingResetAt} from './quota.js';
import {GROK_HOME_TIMEOUT_MS,grokHomeCache} from './grok-home-cache.js';
import {policyThresholds} from './account-policy.js';
import {createManagedConnectSource} from './managed-connect-source.js';
import {ProxySecrets} from './proxy-secrets.js';
import {managementCli,registerManagementRpc} from './management-boundary.js';
import {withSignals} from './linked-signal.js';
import {PoolMaintenance} from './maintenance.js';
import {guardDecision,serverGuardRead,runGuardProbe,type GuardServerAccess} from './guard-server.js';
import type { NativeTaskProcess } from './native-probe-wire.js';
import {listPriorityThreads} from "./native-priority-threads.js";
import type {ChatHomes,TurnRecovery} from "./closed-chats.js";
import {countWaitingChats,listAccountChats} from "./native-account-chats.js";
import {movedChatHint} from "./moved-chat-hint.js";
import {registerNativeThreadRecovery} from "./native-thread-recovery.js";
import {registerNativeUnlockRpc} from "./native-unlock-rpc.js";
import { AccountEgress, EgressUnavailable, type RouteHistory } from "./account-egress.js";
import { NativeEgress } from "./native-egress.js";
import type { NativeSetEgressResult } from "./native-egress-wire.js";
import { EgressDecisions, conversationScope } from "./egress-decisions.js";
import type { HttpScopeEnforcementSource } from './http-scope-acceptance.js';
import { ADDITIONAL_BUDGET_PROVIDERS } from './provider-budget.js';
import {nativeReadiness} from './native-readiness.js';
import {watchInterrupted} from './native-interrupted.js';
import {NativeSessions,NativeSessionError,NATIVE_POLL_MS,NATIVE_REQUEST_MS,nativeHttp} from './native-sessions.js';
import { RequestJournal } from "./request-journal.js";
import { configVpnOnly, parseVpnOnly, separateVpnOnly, VPN_ONLY_KEY } from "./vpn-only-store.js";
import {createGuardNetworkCheck,guardDecisionV5Schema,guardDecisionV6Schema,hostGuardDecisionSchema} from "./guard-network.js";
import {serverHostReader} from "./server-host.js";
import {quotaMachines} from "./quota-machines.js";
import {confirmsNativeHost,NATIVE_GUARD_V4_RETRY_MS,nativeGuardDecisionSchema,nativeGuardDecisionV4Schema,nativeDirectGuardRead,nativeGuardRead,type NativeGuardAccess} from "./native-guard.js";
import {NativeDirectHosts,NATIVE_DIRECT_CHECK_MS} from './native-direct-hosts.js';
import {sharedFlight} from "./shared-flight.js";
import {z} from "zod";
import { describeTransportError } from "./transport-diagnostics.js";
import type { EgressEvent } from "./egress-diagnostics.js";
import { NativePollLog } from "./native-poll-log.js";
import { readTurnState } from "./native-turn-state.js";
import { createUpstreamHosts, keptOrigins, UPSTREAM_ORIGINS_ENV, type KeptOrigins } from "./upstream-hosts.js";
import { envContributor, type Timed } from "./env-delivery.js";
import { MissedSettings } from "./lost-turns.js";
import { registerNetworkRetry } from "./network-retry.js";
import { registerNativeThreadRelease } from "./native-thread-release.js";
import { registerThreadKeyRetention } from "./thread-key-retention.js";
import { RELAY_PREFIX, RELAY_ROUTES } from "./codex-relay.js";
import { remoteCodexClient, remotePinFromEnv } from "./remote-codex.js";
import { remoteSubscriptionClient, type RemoteSubscriptionClient } from "./remote-subscription.js";
import type { RemoteSubscriptionStatus } from "./subscription-wire.js";
import {
  createUpstreamTransport,
  transportErrorCode,
} from "./upstream-transport.js";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerPoolCli } from "./cli.js";
import { CatalogMemory } from "./catalog-memory.js";
import { ExternalClients, combinedTokens } from "./external-clients.js";
import { isLimitedClient } from "./client-limits.js";
import { assertClientScopeRoutable } from "./client-scope.js";
import { ClientUsage } from "./client-usage.js";
import { processOpenResponses } from "./network-flights.js";
import {
  accountPoolConfigSchema,
  accountPoolConfigSetInputSchema,
  weeklyRuleSchema,
  weeklyRulesSchema,
  POOL_TOKEN_HEADER,
  type AccountPoolConfigController,
  type PoolProvider,
} from "./contracts.js";
import type {
  ImportedClaudeCredentials,
  ImportedCodexCredentials,
} from "./credentials.js";
import { createHub } from "./hub.js";
import { MODEL_CLOSED_CODE, MODEL_CLOSED_STATUS, ModelAccess } from "./model-access.js";
import { poolErrorResponse } from "./pool-errors.js";
import { CURSOR_RPC_PATH_HEADER, isCursorRpcPath } from "./cursor-rpc.js";
import {
  CURSOR_EXCHANGE_PATH,
  CURSOR_MOUNT_PREFIX,
  CURSOR_PROXIED_PATHS,
} from "./cursor-adapter.js";
import { KIMI_MOUNT_PREFIX } from "./kimi-adapter.js";
import { DEVIN_MOUNT_PREFIX, DEVIN_PROXIED_PATHS } from "./devin-adapter.js";
import { GROK_MOUNT_PREFIX } from "./grok-adapter.js";
import {
  OPENCODE_GO_MOUNT_PREFIX,
  ZAI_MOUNT_PREFIX,
} from "./openai-compatible-adapter.js";
import { PoolOperations } from "./operations.js";
import { NativeQuota } from './native-quota.js';
import { registerUsageSource } from "./usage-source.js";
import { closedByProjectsText, registerPluginRoute } from "./plugin-route.js";
import { PluginClients, type PluginAccess } from "./plugin-clients.js";
import { isPluginPrincipal } from "./plugin-principal.js";
import type { ModelAccessView } from "./model-access-wire.js";
import { accountPoolRpcContract, createRpcHandlers, type ModelOwnerActions, type NativeOwnerActions, type ThreadAccountChoices } from "./rpc.js";
import { BrowserExitHost } from "./browser-exit-host.js";
import { GoogleUltraPanel } from "./google-ultra-panel.js";
import { AgyAccounts } from "./agy-accounts.js";
import { BrowserExitTunnels, POOL_SERVER } from "./browser-exit-tunnels.js";
import { openAccountBrowser, listBrowserProfiles, checkBrowserExit, BrowserLaunchError } from "./browser-profiles.js";
import {createBrowserRouter,browserHostContract} from "./browser-host.js";
import { ClaudeOAuthLogin } from "./oauth-login.js";
import { CodexDeviceLogin } from "./codex-device-login.js";
import { GrokDeviceLogin } from "./grok-device-login.js";
import {
  ACCOUNT_POOL_ACCOUNTS_CHANGED,
  ACCOUNT_POOL_CONFIG_CHANGED,
  ACCOUNT_POOL_MODELS_CHANGED,
  ACCOUNT_POOL_NATIVE_CHANGED,
} from "./realtime.js";
import {
  AccountStore,
  HubTokenStore,
  PoolAffinityStore,
  QUOTA_MIGRATIONS,
  QuotaStore,
  RoutingStore,
  grokSignInEmail,
} from "./store.js";

export interface AccountPoolPluginOptions {
  remoteCodex?: unknown;
  // Internal override; production uses the root-owned host-side observer by default.
  // Never substitute Guard readiness, a receipt file or caller-supplied metadata.
  httpScopeEnforcement?:HttpScopeEnforcementSource;
  fetch?: typeof fetch;
  codexResetFetch?: typeof fetch;
  fetchIpv4?:typeof fetch;
  vpnPayload?: (nowMs:number) => Promise<unknown>;
  now?: () => number;
  refreshUrl?: string;
  codexRefreshUrl?: string;
  codexUsageUrl?: string;
  kimiUsagesUrl?: string;
  zaiUsagesUrl?: string;
  opencodeGoUsagesUrl?: string;
  cursorExchangeUrl?: string;
  cursorUsageUrl?: string;
  usageUrl?: string;
  refreshStopMs?: number;
  maxAffinityBindings?: number;
  disposeTimeoutMs?: number;
  importCredentials?: () => Promise<ImportedClaudeCredentials>;
  importCodexCredentials?: () => Promise<ImportedCodexCredentials>;
  oauthAuthorizeUrl?: string;
  oauthTokenUrl?: string;
  oauthProfileUrl?: string;
  codexAuthBaseUrl?: string;
  /** Instead of the environment variable of the server. */
  upstreamOrigins?: string;
  grokLoginCommand?: string;
  grokLoginArgs?: string[];
}

interface ProviderEnvScope {
  hostId: string;
  projectId: string | null;
  threadId: string | null;
}

const LEGACY_THREAD_FILES_KEPT_MS = 2 * 60_000;
const DISPOSE_INSPECTION_TIMEOUT_MS = 2_000;
const DISPOSE_INSPECTION_TIMEOUT = Symbol("dispose-inspection-timeout");
function hubBasePath(pluginId: string): string {
  return `/api/v1/plugins/${pluginId}/http`;
}

export function helloResponse(): Response {
  return new Response(null, { status: 200 });
}

/** The projects that the owner gave to plugins of BB. */
const PLUGIN_PROJECTS_KEY = "plugin-projects:v1";

export function createAccountPoolPlugin(
  options: AccountPoolPluginOptions = {},
) {
  return async function accountPoolPlugin(bb: BbPluginApi): Promise<void> {
    let currentSettings = accountPoolConfigSchema.parse(
      (await bb.storage.kv.get("config")) ?? {},
    );
    // Persist the sanitized configuration so retired switches are not retained.
    // Older versions sanitize config on startup. Keep provider rules in their own key.
    const rulesKey = "weekly-rules:v1";
    const { weeklyRules: _ignored, ...baseSettings } = currentSettings;
    const storedConfig = (value: typeof currentSettings) => ({ ...value, vpnOnlyProviders: configVpnOnly(value.vpnOnlyProviders) });
    await bb.storage.kv.set("config", storedConfig(baseSettings));
    const rules = weeklyRulesSchema.parse(await bb.storage.kv.get(rulesKey) ?? {});
    // 0.4.166 refuses to start over a provider it does not know in the record above.
    const agyRuleKey = "weekly-rule-agy:v1";
    const agyRule = weeklyRuleSchema.safeParse(await bb.storage.kv.get(agyRuleKey));
    if (agyRule.success) rules.agy = agyRule.data;
    currentSettings = {
      ...baseSettings, ...(Object.keys(rules).length ? { weeklyRules: rules } : {}),
      vpnOnlyProviders: [...configVpnOnly(baseSettings.vpnOnlyProviders), ...parseVpnOnly(await bb.storage.kv.get(VPN_ONLY_KEY))],
    };
    // Addresses saved before the list of provider servers existed go on working. They are written down
    // once, so an address that the environment has allowed since then ends together with that permission.
    const ownUpstreams = options.upstreamOrigins ?? process.env[UPSTREAM_ORIGINS_ENV];
    const keptUpstreams = await bb.storage.kv.get("upstream-kept:v1") as KeptOrigins | undefined ?? keptOrigins(currentSettings, ownUpstreams);
    await bb.storage.kv.set("upstream-kept:v1", keptUpstreams);
    const upstreamHosts = createUpstreamHosts(ownUpstreams, keptUpstreams);
    let nativePolicyGeneration=0;
    let onAdmissionLimitsChanged = () => {};
    let configWrite = Promise.resolve();
    const config: AccountPoolConfigController = {
      get: () => currentSettings,
      set: async (input) => {
        const update = accountPoolConfigSetInputSchema.parse(input);
        if (update.codexHostCatalogs?.length) {
          const enrolled = new Set((await bb.sdk.hosts.list()).map(h => h.id));
          if (update.codexHostCatalogs.some(row => !enrolled.has(row.hostId)))
            throw Error('Catalog host must be enrolled.');
        }
        if(update.browserHostId && !(await bb.sdk.hosts.list()).some(h=>h.id===update.browserHostId))throw Error('Account browser host must be enrolled.');
        const write = configWrite.then(async () => {
          const { weeklyRules, ...base } = currentSettings;
          const { weeklyRuleChange: change, ...patch } = update;
          const next = accountPoolConfigSchema.parse({ ...base, ...patch });
          const refusal = upstreamHosts.refusal(currentSettings, next);
          if (refusal) throw Error(refusal);
          const updated = { ...weeklyRules };
          if (change) {
            if (Object.keys(patch).length) throw Error("Save provider rules separately.");
            if (JSON.stringify(updated[change.provider] ?? null) !== JSON.stringify(change.expected))
              throw Error("Общее правило изменилось. Обновите настройки и повторите.");
            if (change.rule) updated[change.provider] = change.rule;
            else delete updated[change.provider];
            if (change.provider === "agy") await bb.storage.kv.set(agyRuleKey, change.rule);
            else {
              const { agy: _separate, ...stored } = updated;
              await bb.storage.kv.set(rulesKey, stored);
            }
          } else {
            // The separate record comes first: if the second write fails, a new requirement is kept.
            const separate = separateVpnOnly(next.vpnOnlyProviders);
            if (patch.vpnOnlyProviders && !isDeepStrictEqual(separate, separateVpnOnly(currentSettings.vpnOnlyProviders)))
              await bb.storage.kv.set(VPN_ONLY_KEY, separate);
            await bb.storage.kv.set("config", storedConfig(next));
          }
          if (Object.keys(updated).length) next.weeklyRules = updated;
          const limitChanged = next.maxConcurrentRequestsPerAccount !== currentSettings.maxConcurrentRequestsPerAccount || next.claudeRequestStartIntervalMs !== currentSettings.claudeRequestStartIntervalMs;
          if(next.vpnGuardEnabled!==currentSettings.vpnGuardEnabled||next.vpnOnlyProviders.includes('agy')!==currentSettings.vpnOnlyProviders.includes('agy'))nativePolicyGeneration++;
          currentSettings = next;
          if (limitChanged) onAdmissionLimitsChanged();
          bb.realtime.publish(ACCOUNT_POOL_CONFIG_CHANGED, {});
          return next;
        });
        configWrite = write.then(() => {}, () => {});
        return write;
      },
    };
    const secretDir = path.join(
      bb.server.experimental_dataDir,
      "plugins",
      bb.pluginId,
      "secrets",
      "accounts",
    );
    let subscription: RemoteSubscriptionClient | null = null;
    const accounts = new AccountStore(bb.storage.kv, secretDir, provider => subscription?.assertAccountAllowed(provider));
    await accounts.initialize();
    const now = options.now ?? Date.now;
    const monitorCodexResets = process.env.BB_POOL_CODEX_RESET_MONITOR === "1";
    let maintenanceActivity=()=>0;
    const maintenance = new PoolMaintenance(value=>bb.storage.kv.set('model-maintenance-v1',value),now,()=>maintenanceActivity());
    await maintenance.initialize(await bb.storage.kv.get('model-maintenance-v1'));
    const nativeGuardChecks=new Map<string,ReturnType<typeof createGuardNetworkCheck>>();
    const lifetime=new AbortController();
    bb.onDispose(()=>lifetime.abort());
    const hostCatalog=sharedFlight<string,unknown>((hostId,signal)=>bb.sdk.hosts.get({hostId,signal}),
      {lifetime:lifetime.signal,extendDeadline:true});
    const getHost=async(hostId:string,signal?:AbortSignal)=>(await hostCatalog.run(hostId,{generation:nativePolicyGeneration,signal,timeoutMs:1500})).value;
    const rpcAvailability=()=>{
      let missingUntil=-Infinity;
      return {available:()=>performance.now()>=missingUntil,markMissing:()=>{missingUntil=performance.now()+NATIVE_GUARD_V4_RETRY_MS;}};
    };
    const nativeGuardAccess:NativeGuardAccess={
      getHost,
      callGuard:async(method,input,signal)=>method==='networkDecisionV4'||method==='networkDecisionV4Poll'
        ? bb.sdk.plugins.callRpc({pluginId:'vpn-guard',method,input,outputSchema:nativeGuardDecisionV4Schema,signal})
        : method==='networkDecisionV5'
          ? bb.sdk.plugins.callRpc({pluginId:'vpn-guard',method,input,outputSchema:guardDecisionV5Schema,signal})
        : method==='networkDecisionV3'
          ? bb.sdk.plugins.callRpc({pluginId:'vpn-guard',method,input,outputSchema:nativeGuardDecisionSchema,signal})
          : bb.sdk.plugins.callRpc({pluginId:'vpn-guard',method,input,outputSchema:hostGuardDecisionSchema,signal}),
      v4:rpcAvailability(),poll:rpcAvailability(),v5:rpcAvailability(),
    };
    const nativePollLog=new NativePollLog((level,line)=>bb.log[level](line));
    bb.onDispose(()=>nativePollLog.close());
    const nativeGuardCheckFor=(hostId:string,active:boolean|'direct',generation:number)=>{
      const key=JSON.stringify([hostId,active,generation]);
      let check=nativeGuardChecks.get(key);
      if(!check){
        if(nativeGuardChecks.size>=64)nativeGuardChecks.clear();
        const read=active==='direct'?nativeDirectGuardRead:nativeGuardRead;
        check=createGuardNetworkCheck(read(hostId,nativeGuardAccess),active==='direct'?NATIVE_DIRECT_CHECK_MS:active?NATIVE_POLL_MS-250:NATIVE_REQUEST_MS,event=>{
          nativeDirectHosts.observe(hostId,generation,event);
          // Successful checks stay quiet unless slow or changed; stage timings explain the delay.
          nativePollLog.guard(hostId,event);
        },active?'active-poll':'native');
        nativeGuardChecks.set(key,check);
      }
      return check;
    };
    // A late Guard must not end sessions that already run on a direct machine.
    const nativeDirectHosts=new NativeDirectHosts((hostId,generation)=>waiter=>nativeGuardCheckFor(hostId,'direct',generation)('agy',waiter),
      ()=>nativeGuardAccess.v5.available(),lifetime.signal,
      event=>bb.log.warn('Account Pooler renews Antigravity sessions of a direct machine without a new Guard answer '+JSON.stringify(event)));
    const notifyNative = () => {
      try {
        bb.realtime.publish(ACCOUNT_POOL_NATIVE_CHANGED, {});
      } catch {
        bb.log.warn('Account Pooler native realtime notification unavailable.');
      }
    };
    const nativeSessions=new NativeSessions(bb.storage.kv,now,async(hostId,caller,budget)=>{
      if(!(await routing.isProviderEnabled('agy')))throw new NativeSessionError(403,'native-routing-disabled');
      budget?.check();
      let generation=nativePolicyGeneration;
      if(!currentSettings.vpnGuardEnabled){
        if(currentSettings.vpnOnlyProviders.includes('agy'))throw new NativeSessionError(503,'native-guard-required');
        const lookup=await getHost(hostId,budget?.signal).then(value=>({value}),error=>{
          const status=z.object({status:z.number()}).safeParse(error).data?.status;
          return status===404||status===410?{value:null}:null;
        });
        budget?.check();
        if(currentSettings.vpnGuardEnabled)generation=nativePolicyGeneration;
        else if(generation!==nativePolicyGeneration)throw new NativeSessionError(503,'native-network-policy-changed');
        else if(!lookup)throw new NativeSessionError(503,'native-host-unavailable');
        else if(!confirmsNativeHost(lookup.value,hostId))throw new NativeSessionError(403,'native-host-not-enrolled');
      }
      let direct:(()=>void)|undefined;
      if(currentSettings.vpnGuardEnabled){
        if(budget?.renews)direct=await nativeDirectHosts.renew(hostId,generation,budget);
        if(direct&&budget)budget.direct=true;
        else await nativeGuardCheckFor(hostId,budget?.active===true,generation)('agy',budget);
      }
      budget?.check();
      if(caller.threadId&&await routing.isBypassed(caller.threadId))throw new NativeSessionError(403,'native-thread-bypassed');
      if(!(await routing.isProviderEnabled('agy')))throw new NativeSessionError(403,'native-routing-disabled');
      const recheck=()=>{
        if(generation!==nativePolicyGeneration)throw new NativeSessionError(503,'native-network-policy-changed');
        // Guard can refuse the machine while the renewal waits for its turn.
        direct?.();
      };
      recheck();
      if(budget)budget.recheckPolicy=recheck;
    },executor=>{if(executor.execution){try{egress.validateNativeProfile(executor.execution.profile,executor.hostId);}
      catch{throw new NativeSessionError(503,'native-execution-unprepared');}}},async(requestId,signal)=>{
      await bb.sdk.plugins.callRpc({pluginId:'oxi-op',method:'runPreparedTask',input:{requestId},
        outputSchema:z.object({completed:z.literal(true)}).strict(),signal});
    },notifyNative);
    nativeSessions.admissionCheck=activePoll=>{
      const admission=maintenance.nativeAdmission;
      if(admission==='open'||(admission==='draining'&&activePoll?.()))return;
      throw new NativeSessionError(503,'POOL_MAINTENANCE');
    };
    const threadRelease=registerNativeThreadRelease(bb);
    nativeSessions.autoMoves=()=>currentSettings.pinnedFailover;
    nativeSessions.unload=threadRelease.unload;
    nativeSessions.onStaleLaunch=threadId=>{void threadRelease.request(threadId);};
    nativeSessions.onSlotsUnreadable=()=>bb.log.warn('Account Pooler native slot settings cannot be read. Accounts run with at most 16 sessions and no priority reserve until these are set again.');
    nativeSessions.onCapsUnreadable=()=>bb.log.warn('Account Pooler native spending caps cannot be read. Accounts run without a cap until it is set again.');
    nativeSessions.onSettingsUnreadable=()=>bb.log.warn('Account Pooler native account settings cannot be read. Accounts run without weekly rules, personal limits and schedules until these are set again.');
    nativeSessions.onPausesUnreadable=()=>bb.log.warn('Account Pooler native pauses cannot be read. No machine is paused until the next pause is set.');
    nativeSessions.onIdleStopAsked=entry=>bb.log.info('Account Pooler asked an idle Antigravity session to stop '+JSON.stringify(entry));
    nativeSessions.onLinkPauseEnded=entry=>bb.log.info('Account Pooler pause of an Antigravity session without connection '+JSON.stringify(entry));
    nativeSessions.turnState=(scope,signal)=>readTurnState(bb.sdk,scope,signal,now);
    nativeSessions.onQueueLeft=entry=>bb.log.info('Account Pooler Antigravity session got no place '+JSON.stringify(entry));
    nativeSessions.onQueueTraceUnstored=()=>bb.log.warn('Account Pooler cannot store what it notes about the Antigravity queue; it is kept in memory and written with the next change.');
    // What the next turn of a chat runs with: its last request, which BB records before it starts the agent.
    nativeSessions.readModel=async(threadId,signal)=>(await bb.sdk.threads.defaultExecutionOptions({threadId,signal}))?.model??null;
    nativeSessions.onModelUnknown=entry=>bb.log.info('Account Pooler could not tell which Antigravity quota this chat spends, both count for it '+JSON.stringify(entry));
    await nativeSessions.initialize();
    // The plugin may have ended between the move of a chat and the stop of its process.
    for(const threadId of nativeSessions.movedChatIds())threadRelease.note(threadId);
    registerNativeUnlockRpc(bb,nativeSessions);
    const verifyNativeStopped=async(hostId:string,binding:NativeTaskProcess)=>
      ('unit' in binding
        ? await browserHost.call('linuxTaskProcessStatus',binding,{hostId,timeoutMs:5000})
        : await browserHost.call('catalogProcessStatus',binding,{hostId,timeoutMs:5000})).stopped;
    nativeSessions.processStopped=verifyNativeStopped;
    // External launch claims are checked on the executor host from the server
    // record. An older host without this method fails the call and keeps the lease.
    nativeSessions.verifyExternalTask=(hostId,check)=>browserHost.call('externalTaskStatus',check,{hostId,timeoutMs:5000});
    nativeSessions.onExternalAudit=entry=>bb.log.info('Account Pooler external task lease '+JSON.stringify(entry));
    registerNativeThreadRecovery(bb,nativeSessions,verifyNativeStopped);
    const checkNativeStopped=(leaseId:string)=>nativeSessions.checkStopped(leaseId,verifyNativeStopped);
    // Every outcome of an owner action leaves a line: success with its bounded
    // metadata, refusal with its code. No credential or process detail is logged.
    nativeSessions.onManagementAudit=entry=>bb.log.info('Account Pooler native owner action '+JSON.stringify(entry));
    nativeSessions.onManagementAuditUnstored=()=>bb.log.warn('Account Pooler native owner action trail is not stored yet; it is retried with the next write.');
    const addNativeAccount=async(label:string,extra?:{email:string;priority:number})=>{
      const hostId=await serverHost.identity();
      if(!hostId)throw Error('Pool server machine unknown');
      const project=(await bb.sdk.projects.list({includePersonal:true}))[0];
      if(!project)throw Error('Create a project in BB first');
      const result=await nativeSessions.addAccount(label,hostId,project.id,extra);
      bb.log.info('Account Pooler native owner action '+JSON.stringify({action:'account-add',...result}));
      return result;
    };
    /** Set below, before any of the calls that use it can come. */
    let recovery:TurnRecovery|null=null;
    const accountChats=async(accountId?:string)=>nativeSessions.managed()&&await routing.isProviderEnabled('agy')
      ? listAccountChats(bb.sdk,(scopes,id)=>nativeSessions.homeChats(scopes,id),threadId=>routing.isBypassed(threadId),recovery!.repeats,accountId):{chats:[]};
    const nativeOwner:NativeOwnerActions={
      waitingChats:async()=>nativeSessions.managed()&&await routing.isProviderEnabled('agy')
        ? countWaitingChats(bb.sdk,scopes=>nativeSessions.closedHomes(scopes),threadId=>routing.isBypassed(threadId)):{waiting:{}},
      accountChats:async accountId=>nativeSessions.hasAccount(accountId)?accountChats(accountId):null,
      leaseDetail:leaseId=>nativeSessions.leaseDetail(leaseId),
      executorCallers:(accountId,executorId)=>nativeSessions.executorCallers(accountId,executorId),
      releaseUncertain:async input=>{
        const result=await nativeSessions.releaseUncertain(input,verifyNativeStopped);
        if(result.state==='refused')bb.log.warn('Account Pooler native owner action refused '+JSON.stringify({
          action:'lease-emergency-release',leaseId:input.leaseId,code:result.code,...(result.live?{live:result.live}:{})}));
        return result;
      },
      updateCallers:async input=>{
        const result=await nativeSessions.updateCallers(input);
        if(result.state==='refused')bb.log.warn('Account Pooler native owner action refused '+JSON.stringify({
          action:'executor-callers-update',accountId:input.accountId,executorId:input.executorId,code:result.code}));
        return result;
      },
      priorityReserve:accountId=>nativeSessions.priorityReserve(accountId),
      priorityThreads:async accountId=>{
        const reserve=await nativeSessions.priorityReserve(accountId);
        return reserve&&listPriorityThreads(bb.sdk,reserve.priorityThreadIds,await nativeSessions.threadRule(accountId));
      },
      updatePriorityReserve:async input=>{
        const result=await nativeSessions.updatePriorityReserve(input,'bb-client');
        if(result.state==='refused')bb.log.warn('Account Pooler native owner action refused '+JSON.stringify({
          action:'priority-reserve-update',accountId:input.accountId,code:result.code}));
        return result;
      },
      addAccount:label=>addNativeAccount(label),
      egress:accountId=>nativeEgress.view(accountId),
      setEgress:async input=>{
        const result=await nativeEgress.set(input);
        bb.log.info('Account Pooler native owner action '+JSON.stringify({action:'egress-update',accountId:input.accountId,ref:input.ref,
          state:result.state,...(result.state==='refused'?{code:result.code}:{})}));
        return result;
      },
    };
    const db = bb.storage.database();
    bb.storage.migrate(db, QUOTA_MIGRATIONS);
    const resetSignals = monitorCodexResets ? new CodexResetSignals(db, now) : undefined;
    const codexResetMonitor = new CodexResetMonitor(monitorCodexResets, options.codexResetFetch, now, data => resetSignals?.publicStatus(data));
    const readNativeQuota=db.prepare<[],{state_json:string}>(
      'SELECT state_json FROM pool_native_quota_state WHERE id = 1',
    );
    const writeNativeQuota=db.prepare<[string]>(`
      INSERT INTO pool_native_quota_state (id, state_json) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json
    `);
    const browserHost=bb.hosts.experimental_client({contract:browserHostContract});
    const quotaMachinesNow=quotaMachines({server:signal=>serverHost.identity(signal),hosts:signal=>bb.sdk.hosts.list({signal})},now);
    const nativeQuota=new NativeQuota(
      async()=>{
        const {server,unsupported}=await quotaMachinesNow();
        return (await nativeSessions.quotaTargets(server)).map(target=>unsupported.has(target.hostId)?{...target,unsupported:true}:target);
      },
      (target,signal)=>nativeSessions.readQuota(target,
        reading=>browserHost.call('nativeQuota',{...target,reading},{hostId:target.hostId,timeoutMs:80_000,signal})),
      now,()=>{
        notifyNative();
        void nativeSessions.settleDrains().catch(()=>bb.log.warn('Account Pooler could not end the use of a native account until exhaustion; it is retried after the next measurement.'));
      },{
        storage:{
          load:async()=>{
            const row=readNativeQuota.get();
            return row ? JSON.parse(row.state_json) : undefined;
          },
          save:async state=>{writeNativeQuota.run(JSON.stringify(state));},
        },
        canCollect:()=>maintenance.nativeAdmission==='open',
        onFailure:event=>bb.log.warn('Account Pooler native quota check failed '+JSON.stringify(event)),
        onThresholds:(events,signal)=>{
          // Keep the full set in read-only status. Coalesce levels crossed in
          // a single observation into one push and send only fixed fields.
          const strongest=new Map(events.map(event=>[
            JSON.stringify([event.groupId,event.window,event.resetAt]),event,
          ]));
          const lines=[...strongest.values()].slice(0,8).map(event=>
            `${event.accountId} · ${event.window==='fiveHour'?'5 h':'7 d'} · ${event.threshold}% used · reset ${new Date(event.resetAt).toISOString()}`);
          if (strongest.size>lines.length) lines.push('More quota windows in Pooler status.');
          void withSignals([signal,AbortSignal.timeout(10_000)],own=>bb.sdk.plugins.callRpc({
            pluginId:'push-notifications',
            method:'notifications.send',
            input:{title:'Antigravity quota threshold',body:lines.join('\n')},
            outputSchema:z.object({ok:z.literal(true),channels:z.array(z.string())}),
            signal:own,
          })).then(result=>{
            if(!result.channels.length)bb.log.debug('Account Pooler: no configured channel for a native quota alert.');
          }).catch(()=>{
            if(!signal.aborted)bb.log.debug('Account Pooler: native quota push unavailable. See read-only quota alerts.');
          });
        },
      },
    );
    await nativeQuota.initialize();
    const dropRemovedQuota=()=>nativeQuota.retain(()=>nativeSessions.accountIds());
    await dropRemovedQuota().catch(()=>bb.log.warn('Account Pooler: quota data of removed native accounts could not be cleared; it is retried at the next start.'));
    nativeSessions.onAccountRemoved=async accountId=>{
      bb.log.info('Account Pooler native owner action '+JSON.stringify({action:'account-remove',accountId}));
      await dropRemovedExits();
      await dropRemovedQuota();
    };
    nativeSessions.setQuotaSource(accountId=>nativeQuota.latest(accountId),at=>({
      restDays:config.get().restDays,offsetMinutes:-new Date(at).getTimezoneOffset()}),()=>({weeklyRule:config.get().weeklyRules?.agy,reserveDrainHours:config.get().reserveDrainHours}));
    bb.onDispose(()=>nativeQuota.close());
    releasedService(bb,'native-quota',{
      start:signal=>nativeQuota.run(
        ()=>config.get().nativeQuotaRefreshSeconds*1000,
        signal,
        ()=>bb.log.warn('Account Pooler: could not refresh native quota state.'),
      ),
    });
    const nativeAccountsWithQuota=async()=>{
      const accounts=await nativeSessions.accounts(true);
      const targets=await nativeQuota.inventory();
      return {...accounts,accounts:accounts.accounts.map(account=>{
        const candidates=targets.filter(candidate=>candidate.accountId===account.accountId);
        if(!candidates.length)return account;
        void nativeQuota.refreshAccount(candidates).catch(()=>{});
        const {quota,status}=nativeQuota.statusAccount(candidates);
        const {summary}=account;
        // A failed first reading is told apart from one that has not been tried yet.
        if(summary&&status.error&&summary.observedAt===null)summary.quotaCollection='error';
        return {...account,...(quota?{quota}:{}),quotaStatus:status};
      })};
    };
    const nativeSummaries=async()=>(await nativeAccountsWithQuota()).accounts.flatMap(({summary})=>summary?[summary]:[]);
    const reconciled=(count:number)=>bb.log.info('Account Pooler reconciled stopped native leases '+JSON.stringify({count}));
    const reconcileFailed=()=>bb.log.warn('Account Pooler native reconciliation unavailable.');
    // Sessions that the last restart cut off do not wait for the timer below.
    bb.onDispose(watchInterrupted(()=>nativeSessions.checkInterrupted(verifyNativeStopped),reconciled,reconcileFailed));
    let nativeReconcileInFlight:Promise<void>|null=null;
    const nativeReconcileTimer=setInterval(()=>{
      if(nativeReconcileInFlight)return;
      nativeReconcileInFlight=nativeSessions.reconcileNativeProcesses(verifyNativeStopped).then(count=>{
        if(count)reconciled(count);
      }).catch(reconcileFailed)
        .finally(()=>{nativeReconcileInFlight=null;});
    },15_000);
    nativeReconcileTimer.unref();
    bb.onDispose(()=>{
      clearInterval(nativeReconcileTimer);
      return nativeSessions.close();
    });
    const hubTokens = new HubTokenStore(secretDir, now);
    await hubTokens.initialize();
    const enrolledHosts = await bb.sdk.hosts.list();
    await hubTokens.prune(enrolledHosts.map((host) => host.id));
    // BB can return to the previous version for 30 seconds after the start, so the files that
    // version needs go only later. Disposal waits for the open step, because BB copies the
    // directory right after it.
    const legacyCleanup=new AbortController();
    let legacyRemoval=Promise.resolve();
    const legacyTimer=setTimeout(()=>{
      legacyRemoval=hubTokens.removeLegacyThreadFiles(legacyCleanup.signal)
        .catch(()=>bb.log.warn('Account Pooler: replaced thread key files could not be removed. The next start tries again.'));
    },LEGACY_THREAD_FILES_KEPT_MS);
    legacyTimer.unref();
    bb.onDispose(()=>{clearTimeout(legacyTimer);legacyCleanup.abort();return legacyRemoval;});
    const clientUsage = new ClientUsage(db, now);
    const externalClients = new ExternalClients(path.join(secretDir, "external-clients"),
      { usage: clientUsage, validateScope: scope => assertClientScopeRoutable(scope, accounts, egress), forgetRoutes: id => egress.forgetClient(id), closeModels: id => modelAccess.forgetClient(id) });
    await externalClients.tokens.initialize();
    bb.onDispose(()=>Promise.all([hubTokens.settled(),externalClients.tokens.settled()]).then(()=>undefined));
    const manualSelection=new ThreadAccountSelection(bb.storage.kv,async id=>(await accounts.list()).some(a=>a.id===id));
    const routing = new RoutingStore(bb.storage.kv, now);
    const modelAccess = new ModelAccess(bb.storage.kv, now, {
      changed: () => bb.realtime.publish(ACCOUNT_POOL_MODELS_CHANGED, {}),
      unstored: () => bb.log.warn("Account Pooler cannot store the list of refused models; it is kept in memory and written with the next refusal."),
    });
    await modelAccess.initialize();
    bb.onDispose(() => modelAccess.close());
    // bb resolves provider env with a null thread and project when it lists models.
    const isThreadBypassed = async (context: ProviderEnvScope) =>
      context.threadId !== null && (await routing.isBypassed(context.threadId));
    const scopedHubToken = (context: ProviderEnvScope, timed: Timed) =>
      context.threadId === null
        ? timed("key", hubTokens.forProject(context.hostId, context.projectId))
        : hubTokens.forThread(context.hostId, context.projectId, context.threadId, timed);
    bb.onDispose(() => routing.saveRoutes());
    const missedSettings = new MissedSettings(bb.storage.kv, now);
    const contributeEnv = envContributor(bb, missedSettings, now);
    // On a busy server BB lets every read of its storage wait for a quiet moment, so both wait for the same one.
    const isPooled = async (provider: PoolProvider, context: ProviderEnvScope, timed: Timed) => {
      const [enabled, bypassed] = await timed("routing", Promise.all([operations.isRoutingEnabled(provider), isThreadBypassed(context)]));
      return enabled && !bypassed;
    };
    const quotas = new QuotaStore(db, now);
    const journal=new RequestJournal(path.join(bb.server.experimental_dataDir,'plugins',bb.pluginId,'request-metadata','recent.json'),now);
    await journal.initialize();
    bb.onDispose(()=>journal.close());
    const hostLifetime=new AbortController();
    bb.onDispose(()=>hostLifetime.abort());
    const serverHost=serverHostReader({
      config:async signal=>(await bb.sdk.system.config({signal})).primaryHostId,
      host:(hostId,signal)=>bb.sdk.hosts.get({hostId,signal}),
      dataDir:()=>bb.server.experimental_dataDir,
      lifetime:hostLifetime.signal,
    });
    void serverHost.warm();
    void serverHost.identity().then(hostId=>{nativeSessions.poolHost=hostId;},()=>{});
    const routeHistory:RouteHistory={
      decisions:new EgressDecisions(db),
      homes:async()=>{
        const known=new Map((await accounts.list()).map(account=>[account.id,account]));
        return (key,accountId)=>{
          const account=known.get(accountId);
          return (account?.provider==='claude'||account?.provider==='codex')&&
            admittedByRules(account,conversationScope(key)?.projectId??null);
        };
      },
      threadGone:async key=>{
        const threadId=conversationScope(key)?.threadId;
        if(!threadId)return null;
        // A manual account choice outlives the thread's absence.
        await manualSelection.get(key);
        if(!manualSelection.allowsReserve(key))return null;
        try{await bb.sdk.threads.get({threadId,signal:AbortSignal.timeout(5_000)});return false;}
        catch(error){
          const missing=z.object({status:z.literal(404),code:z.literal('thread_not_found')});
          return missing.safeParse(error).success?true:null;
        }
      },
      onFailure:error=>{
        // Fixed codes and the name of a client only: the message could name a conversation.
        const known=z.object({code:z.string().regex(/^[A-Z_]{1,40}$/),clientId:z.string().regex(/^(?:external_[\w-]{1,80}|plugin-[\w-]{1,120})$/).optional()});
        const {code='UNKNOWN',clientId}=known.safeParse(error).data??{};
        bb.log.warn(`Account Pooler: saved route decisions could not be updated (${code}${clientId?`, ${clientId}`:''}).`);
      },
    };
    const egress=new AccountEgress(bb.storage.kv,async()=>{const id=await serverHost.identity();if(!id)throw Error("Pool server machine unknown");return id;},async id=>{const account=await accounts.get(id);return account?.provider==='claude'||account?.provider==='codex';},new ProxySecrets(path.join(secretDir,'account-proxies')),now,options.httpScopeEnforcement??createManagedConnectSource(now),routeHistory);
    await egress.initialize();
    if(egress.retiredDamaged)bb.log.error('Account Pooler: the saved list of retired egress profiles is damaged. Every version counts as retired until one is restored; current assignments are unchanged.');
    bb.onDispose(()=>{void egress.close().catch(()=>undefined);});
    const nativeEgress=new NativeEgress(bb.storage.kv,{hostId:()=>serverHost.identity(),accounts:()=>nativeSessions.accounts(),
      holdAdmission:run=>nativeSessions.holdAdmission(run),assignable:(ref,hostId)=>egress.assignableOn(ref,hostId),target:ref=>egress.proxyTarget(ref),
      ownExit:accountId=>nativeSessions.hasOwnExit(accountId),onError:event=>bb.log.warn('Account Pooler native egress '+JSON.stringify(event))},now);
    bb.onDispose(()=>nativeEgress.close());
    // Other providers keep working if this optional record is damaged; these accounts then have no exit and stop.
    await nativeEgress.initialize().catch(()=>bb.log.error('Account Pooler: the saved Antigravity exits cannot be read. Accounts that use them stay offline until an exit is chosen again.'));
    const dropRemovedExits=()=>nativeEgress.dropRemoved().catch(()=>
      bb.log.warn('Account Pooler: the exit of a removed native account could not be cleared; it is retried at the next start.'));
    await dropRemovedExits();
    const applied=(result:NativeSetEgressResult)=>{if(result.state==='refused')throw Error('native-egress-'+result.code);};
    egress.native={
      has:accountId=>nativeSessions.hasAccount(accountId),bindings:()=>nativeEgress.bindings(),
      bind:async(accountId,ref)=>applied(await nativeEgress.set({accountId,ref})),
      proxy:async(accountId,url)=>applied(await nativeEgress.setProxy(accountId,current=>egress.privateProxy(url,current))),
    };
    const pluginClients=new PluginClients({tokens:hubTokens,plugins:async signal=>(await bb.sdk.plugins.list({signal})).plugins,
      projects:signal=>bb.sdk.projects.list({includePersonal:true,signal}),forget:principal=>egress.forgetClient(principal),
      storage:{read:()=>bb.storage.kv.get(PLUGIN_PROJECTS_KEY),write:projects=>bb.storage.kv.set(PLUGIN_PROJECTS_KEY,projects)}});
    // BB may not answer now. Every request of a plugin is checked again.
    await pluginClients.prune().catch(()=>bb.log.debug('Account Pooler: the keys of plugins could not be checked at the start.'));
    // Only this event proves that a thread ended: BB answers 404 for a deleted thread and
    // for one it cannot find, and an archived or idle conversation may still resume.
    bb.events.on('thread.deleted',async({thread})=>{
      if(!thread.deletedAt)return;
      try{await egress.endThread(thread.id,thread.deletedAt);}
      catch(error){routeHistory.onFailure!(error);}
    });
    releasedService(bb,'egress-retention',{async start(signal){
      while(!signal.aborted){
        await egress.expire(signal).catch(error=>{if(!signal.aborted)routeHistory.onFailure!(error);});
        await delay(3_600_000,undefined,{signal,ref:false}).catch(()=>undefined);
      }
    }});
    const transport =
      options.fetch === undefined ? createUpstreamTransport() : null;
    const upstreamFetch = options.fetch ?? transport?.fetch;
    const guardAccess:GuardServerAccess={
      serverHost:(signal,note)=>serverHost.connected(signal,note),
      decision:guardDecision(
        (hostId,provider,signal)=>bb.sdk.plugins.callRpc({pluginId:'vpn-guard',method:'networkDecisionV6',input:{hostId,provider},outputSchema:guardDecisionV6Schema,signal}),
        (hostId,provider,signal)=>bb.sdk.plugins.callRpc({pluginId:'vpn-guard',method:'networkDecisionV5',input:{hostId,provider},outputSchema:guardDecisionV5Schema,signal}),
        (hostId,provider,signal)=>bb.sdk.plugins.callRpc({pluginId:'vpn-guard',method:'networkDecisionV2',input:{hostId,provider},outputSchema:hostGuardDecisionSchema,signal})),
    };
    const logEgress = (event: EgressEvent) =>
      bb.log[event.reason === 'canceled' ? 'debug' : 'warn']('Account Pooler egress unavailable ' + JSON.stringify(event));
    const catalogTiming = startCatalogTiming(line => bb.log.debug(line));
    bb.onDispose(() => catalogTiming.stop());
    const hub = createHub({
      maintenance,
      codexResetSignals: resetSignals,
      accountRoute:(accountId,sessionKey)=>egress.acquire(accountId,sessionKey),
      manualRouteAccount:sessionKey=>manualSelection.get(sessionKey),
      allowsReserve:sessionKey=>manualSelection.allowsReserve(sessionKey),
      pinnedRouteAccount:sessionKey=>egress.pinnedAccount(sessionKey),
      quotaRouteMatches:(key,home,target,route)=>egress.quotaRouteMatches(key,home,target,route),
      routeCompatible:(accountId,sessionKey)=>egress.compatible(accountId,sessionKey),
      route: hubBasePath(bb.pluginId),
      accounts,
      quotas,
      journal,
      affinity: new PoolAffinityStore(db),
      hubTokens: combinedTokens(hubTokens, externalClients.tokens),
      clientUsage,
      catalogMemory: new CatalogMemory(now),
      onClientLimit: event => bb.log.info('Account Pooler client limit ' + JSON.stringify(event)),
      isMachineToken: token => hubTokens.isMachineCredential(token),
      admitPlugin: (principal, provider) => pluginAccess(principal, provider),
      isHostEnrolled: async (id, signal) => (await bb.sdk.hosts.list({signal})).some(host => host.id === id),
      modelAccess,
      getSettings: () => currentSettings,
      upstreamHosts,
      fetch: upstreamFetch,fetchIpv4:options.fetchIpv4??transport?.fetchIpv4,
      vpnPayload: options.vpnPayload,
      guardCheck:createGuardNetworkCheck(serverGuardRead(guardAccess),undefined,event=>{
        const answered=event.outcome==='allowed'||event.outcome==='direct';
        // A slow answer is kept too: catalog reads name the check they waited for.
        if(event.attempt===1&&answered&&event.durationMs<1000)return;
        const level=answered||event.outcome==='superseded'||(event.attempt===1&&(event.outcome==='timeout'||event.reason==='check_failed'))?'debug':'warn';
        bb.log[level]('Account Pooler Guard permission '+JSON.stringify(event));
      }),
      now,
      refreshUrl: options.refreshUrl,
      codexRefreshUrl: options.codexRefreshUrl,
      codexUsageUrl: options.codexUsageUrl,
      kimiUsagesUrl: options.kimiUsagesUrl,
      zaiUsagesUrl: options.zaiUsagesUrl,
      opencodeGoUsagesUrl: options.opencodeGoUsagesUrl,
      cursorExchangeUrl: options.cursorExchangeUrl,
      cursorUsageUrl: options.cursorUsageUrl,
      usageUrl: options.usageUrl,
      profileUrl: options.oauthProfileUrl,
      importClaudeCredentials: options.importCredentials,
      importCodexCredentials: options.importCodexCredentials,
      refreshStopMs: options.refreshStopMs,
      openResponses: transport === null ? undefined : processOpenResponses(),
      maxAffinityBindings: options.maxAffinityBindings,
      onCatalog: event => {
        // The project has no allowed account: a setting to review, not an outage.
        if (event.failure === 'project-restricted') {
          bb.log.info('Account Pooler model catalog: project restricted ' + JSON.stringify(event));
          return;
        }
        const line = 'Account Pooler model catalog ' + JSON.stringify(event);
        if (event.failure) bb.log.warn(line);
        else if (event.durationMs >= 1000) bb.log.info(line);
        else bb.log.debug(line);
      },
      onCatalogTiming: read => catalogTiming.record(read),
      onCursorQuota: event => bb.log.warn("Account Pooler cursor quota refresh " + JSON.stringify(event)),
      onEgressUnavailable: logEgress,
      onQuotaFailure: event => bb.log.warn("Account Pooler quota check failed " + JSON.stringify(event)),
      onUpstreamError: (provider, error, context) => {
        const diagnostic = describeTransportError(error);
        const code = context.egressAttempt || diagnostic.category === 'policy' ? diagnostic.code : transportErrorCode(error);
        bb.log.warn(
          `Account Pooler ${provider} transport failed: ${code}. ` +
          JSON.stringify({ ...diagnostic, ...context }),
        );
      },
      onAccountsChanged: () =>
        bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {}),
    });
    onAdmissionLimitsChanged = () => hub.admissionLimitsChanged();
    registerThreadKeyRetention(bb, {
      tokens: hubTokens,
      busy: threadId => hub.answersThread(threadId) || nativeSessions.holdsThread(threadId),
      // The ACP bridge can repeat a failed launch with the key it was given before.
      returned: ({ id, providerId }) => { if (providerId.startsWith("acp-")) threadRelease.note(id); },
    });
    if (transport !== null) {
      contributeEnv("acp-oxi-devin-pool", async (context, timed) => {
        if (!await isPooled("devin", context, timed)) return [];
        return [
          { name: "OXI_DEVIN_POOL_TOKEN", value: await scopedHubToken(context, timed), reason: "Project-bound Account Pooler token" },
          { name: "OXI_DEVIN_POOL_URL", value: { serverPath: hubBasePath(bb.pluginId) }, reason: "Account Pooler route" },
        ];
      });
      bb.onDispose(async () => {
        await hub.stop();
        void transport.close().catch(() => undefined);
      });
    }
    releasedService(bb,"network-policy",{async start(signal){
      while(!signal.aborted){await hub.enforceNetworkPolicy();await new Promise<void>(resolve=>{
        const done=()=>{clearTimeout(timer);signal.removeEventListener("abort",done);resolve();};
        const timer=setTimeout(done,1000);signal.addEventListener("abort",done,{once:true});if(signal.aborted)done();
      });}
    }});
    const operations = new PoolOperations(
      accounts,
      quotas,
      hub,
      hubTokens,
      routing,
      () => bb.sdk.hosts.list(),
      async (hostId) =>
        (await bb.sdk.system.providerStates({ hostId })).providers,
      now,
      () => bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {}),
      (accountId) => hub.refreshUsage(accountId, true),
    );
    const remote = await remoteCodexClient(options.remoteCodex ?? remotePinFromEnv(), secretDir,
      hubBasePath(bb.pluginId), hub.relayFetch("codex"), now, maintenance);
    const reportSubscription = (state: RemoteSubscriptionStatus["state"]) => {
      const healthy = state === "active" || state === "none";
      bb.log[healthy ? "info" : "warn"](`Account Pooler external pool subscription: ${state}.`);
      try { bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {}); }
      catch { bb.log.warn("Account Pooler realtime notification unavailable."); }
    };
    // The administrator's pin decides alone. The page's own subscription does not even start next to it.
    if (!remote) {
      subscription = await remoteSubscriptionClient({ directory: secretDir, base: hubBasePath(bb.pluginId),
        send: hub.relayFetch("codex"), now, maintenance, accounts, changed: reportSubscription });
      if (subscription.status().state !== "none") reportSubscription(subscription.status().state);
    }
    const relayClient = remote ?? subscription!;
    bb.onDispose(() => relayClient.dispose());
    for (const route of RELAY_ROUTES) {
      bb.http.route(route === "/models" ? "GET" : "POST", RELAY_PREFIX + route,
        // The other pool gets the request unread, so a list of models cannot be kept to here.
        context => route !== "/models" && modelAccess.limited("codex")
          ? poolErrorResponse("codex", MODEL_CLOSED_STATUS, "Модели Codex ограничены списком «Модели без подтверждения», а через внешний пул Pooler модель не проверяет. Снять ограничение может только владелец на странице Account Pooler" +
            ' / The models of Codex are limited by the list "Models without approval", and Pooler does not check the model of a request to an external pool. Only the owner can lift the limit on the Account Pooler page.', { "x-bb-pool-error": MODEL_CLOSED_CODE })
          : relayClient.relay(context.req.raw, route), { auth: "none" });
    }
    /** The external pool that serves Codex here now: pinned, or connected on the settings page. */
    const externalCodex = () => remote ?? (subscription?.engaged() ? subscription : null);
    // Decides for a route and for every request with the key of a plugin. The other reasons for which a route
    // is unavailable (no account, limits, network, a pause) the hub checks itself, for a plugin as for a chat.
    const pluginAccess = async (principal: string, provider: PoolProvider): Promise<PluginAccess | null> => {
      const [plugin, routed] = await Promise.all([pluginClients.admit(principal), operations.isRoutingEnabled(provider)]);
      // With an external pool the local Codex accounts serve nobody, and a plugin has no way to the other pool.
      return plugin && { ...plugin, closed: provider === "codex" && externalCodex() ? "external-pool" : routed ? null : "routing-disabled" };
    };
    const retryProviders:Readonly<Record<string,PoolProvider>>={
      codex:'codex','claude-code':'claude','acp-oxi-cursor':'cursor',
      'acp-oxi-devin-pool':'devin','acp-opencode-zai':'zai',
      'acp-agy':'agy','acp-opencode-neuraldeep':'neuraldeep','acp-opencode-go':'opencode-go','acp-opencode-kimi':'kimi',
      'acp-opencode-kimi-highspeed':'kimi',
      'acp-grok':'grok',
    };
    const homes: ChatHomes = {
      place: async scope => nativeSessions.managed() && !await routing.isBypassed(scope.threadId) &&
        await operations.isRoutingEnabled("agy") ? nativeSessions.chatHome(scope) : null,
      find: async threadId => {
        const scope = await nativeScope(threadId), place = scope && await nativeSessions.chatHome(scope);
        return scope && place && {...place, scope};
      },
      moves: () => currentSettings.pinnedFailover,
      move: async scope => {
        const moved = await nativeSessions.autoMove(scope);
        if (!moved) return false;
        try {
          adminJournal.record({action: "native.move-thread", provider: "agy", targetId: moved.to, outcome: "ok", actor: {origin: "pooler", threadId: scope.threadId},
            before: {selectedAccountId: moved.from}, after: {selectedAccountId: moved.to, moveReason: moved.because}});
        } catch { bb.log.warn("Account Pooler could not write the move of an Antigravity chat to its journal."); }
        await threadRelease.request(scope.threadId);
        return true;
      },
      pause: async (scope, sentAt) => nativeSessions.managed() && !await routing.isBypassed(scope.threadId) &&
        await operations.isRoutingEnabled("agy") ? nativeSessions.pauseHold(scope, sentAt) : null,
      refusedByPause: threadId => nativeSessions.refusedByPause(threadId),
      readmits: async threadId => {
        const scope = await nativeScope(threadId);
        return scope ? nativeSessions.readmits(scope) : "never";
      },
      heldUntil: threadId => nativeSessions.heldUntil(threadId),
      keyReady: async threadId => {
        try {
          const scope = await nativeScope(threadId);
          return !scope || (await browserHost.call("agyKeyReady", {}, {hostId: scope.hostId, timeoutMs: 8000})).ready;
        } catch { return false; }
      },
      attach: value => { recovery = value; },
    };
    await registerNetworkRetry(bb,async(threadId,providerId,lost)=>{
      const provider=retryProviders[providerId];
      if (lost && provider === "codex" && externalCodex()) return !await routing.isBypassed(threadId);
      if (remote && provider === "codex") return false;
      if (!provider || await routing.isBypassed(threadId) || !await operations.isRoutingEnabled(provider)) return false;
      // The repeated turn of a chat whose only account is off waits in the queue, like any other message to it.
      return await operations.hasUsableEnabledAccount(provider) || (lost === true && provider === "agy" &&
        // A new chat that met a pause has no account yet. The queue holds its turn as long as it must.
        (homes.refusedByPause(threadId) !== undefined || await homes.find(threadId) !== null));
    },now, Math.random, externalCodex, threadRelease.settled, {
      refusal: (threadId, providerId) => {
        const provider = retryProviders[providerId];
        return provider ? hub.quotaRefusal(threadId, provider) : null;
      },
      availableAt: (need, until, from) => hub.quotaAvailableAt(need, until, from),
    }, homes, missedSettings);
    // BB gives it to a new agent session only; a running one keeps what it began with.
    bb.agents.contributeInstructions(({threadId}) => {
      const by = nativeSessions.startsWithoutMemory(threadId);
      return by && movedChatHint(by);
    });
    nativeSessions.onAccessChanged = accountIds => recovery?.reopened({ accountIds });
    nativeSessions.onPauseEnded = accountIds => recovery?.reopened({ accountIds });
    const login = new ClaudeOAuthLogin({
      beforeStart: () => hub.assertNetworkAllowed("claude"),
      accountFetch:async id=>{
        const account=await accounts.get(id);
        if(!account||account.provider!=='claude')throw Error('Аккаунт Claude не найден.');
        const route=await egress.acquire(id);
        const send=hub.outboundFetch('claude',route.fetch(true));
        return async(input,init)=>{if(!await accounts.get(id))throw Error('Claude OAuth account no longer exists.');return send(input,init);};
      },
      fetch: hub.outboundFetch("claude"),
      now,
      authorizeUrl: options.oauthAuthorizeUrl,
      tokenUrl: options.oauthTokenUrl,
      profileUrl: options.oauthProfileUrl,
      addAccount: (authenticated, targetAccountId) => operations.addOAuth(authenticated, targetAccountId),
    });
    const codexLogin = new CodexDeviceLogin({
      fetch: hub.outboundFetch("codex"),
      accountFetch: async accountId => {
        const account = await accounts.get(accountId);
        if (account?.provider !== "codex" || account.kind !== "oauth") {
          throw Error("Codex OAuth account no longer exists.");
        }
        const original = await egress.acquire(accountId);
        return async (input, init) => {
          const current = await accounts.get(accountId);
          if (current?.provider !== "codex" || current.kind !== "oauth") throw new EgressUnavailable("account_changed", { phase: "login" });
          const route = await egress.acquire(accountId);
          if (JSON.stringify(route.profile) !== JSON.stringify(original.profile)) throw new EgressUnavailable("binding_changed", { phase: "login" });
          const send = route.fetch(true);
          if (route.assigned && !send) throw new EgressUnavailable("transport_missing", { phase: "login" });
          return hub.outboundFetch("codex", send)(input, init);
        };
      },
      onEgressUnavailable: diagnostic => logEgress({provider: "codex", operation: "login", ...diagnostic}),
      now,
      authBaseUrl: options.codexAuthBaseUrl,
      draftEmail: async accountId => {
        const account = await accounts.get(accountId);
        return account?.provider === "codex" && account.draft ? account.email ?? undefined : undefined;
      },
      addAccount: (authenticated, accountId, draftEmail) => operations.addCodexOAuth(authenticated, accountId, draftEmail),
    });
    const grokLogin = new GrokDeviceLogin({
      beforeSpawn: () => hub.assertLoginAllowed("grok"),
      now,
      command: options.grokLoginCommand,
      args: options.grokLoginArgs,
      assertTarget: async accountId => { grokSignInEmail(await accounts.get(accountId)); },
      addAccount: (credentials, accountId) => operations.addGrokOAuth(credentials, accountId),
    });
    if (!subscription?.engaged() && (await accounts.list()).every((account) => !account.enabled)) {
      bb.status.needsConfiguration(
        "Add and enable a Claude, Codex, or Grok account in the Account Pooler settings.",
      );
    }
    // Its own name keeps it apart from the host worker of the same machine.
    const localExits=new BrowserExitHost(undefined,undefined,'bb-pool-exit-s-');
    const exitTunnels=new BrowserExitTunnels({
      call:(method,input,call)=>(call.hostId===POOL_SERVER?localExits.handlers[method](input as never,call):browserHost.call(method,input as never,call)) as never,
      endpoint:(accountId,key)=>egress.serverExit(accountId,key),
      assigned:async(accountId,key)=>(await egress.browserExit(accountId))?.serverKey===key,
      kv:bb.storage.kv,
      onEvent:event=>bb.log[event==='restored'?'info':'warn'](`Account Pooler: the exit tunnel of an account browser was ${event}.`),
    });
    bb.onDispose(()=>{exitTunnels.dispose();localExits.dispose();});
    releasedService(bb,'browser-exit',{async start(signal){
      await exitTunnels.resume();
      if(!signal.aborted)await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
    }});
    const browser=createBrowserRouter({
      getHostId:()=>config.get().browserHostId,
      exitForAccount:id=>egress.browserExit(id),
      exitTimezone:(account,exit)=>checkBrowserExit({provider:account.provider,proxyUrl:exit.proxyUrl,timezone:exit.timezone,
        logGeo:line=>bb.log.warn(line)}),
      tunnels:exitTunnels,
      routedAccountIds:()=>Object.keys(egress.snapshot().bindings),
      listHosts:()=>bb.sdk.hosts.list(),accounts:()=>operations.list(),
      callHost:(method,input,hostId)=>method==='open'
        ? browserHost.call('open',browserHostContract.open.input.parse(input),{hostId,timeoutMs:60000})
        : browserHost.call('list',browserHostContract.list.input.parse(input),{hostId,timeoutMs:10000}),
      localOpen:async(query,url,{proxyUrl,timezone,exitKey:key})=>{
        const socketPath=key&&localExits.socketPath(key);
        if(key&&(!socketPath||!timezone))throw new BrowserLaunchError('exit_tunnel_unavailable','The tunnel to the exit is not up.');
        return openAccountBrowser({accounts:await operations.list(),routedAccountIds:Object.keys(egress.snapshot().bindings),query,url,...(key&&socketPath&&timezone?{exit:{key,socketPath,timezone}}:{proxyUrl,timezone}),dataDir:bb.server.experimental_dataDir,pluginId:bb.pluginId,vpnStatusFile:config.get().vpnStatusFile});
      },
      localList:async()=>listBrowserProfiles({accounts:await operations.list(),routedAccountIds:Object.keys(egress.snapshot().bindings),dataDir:bb.server.experimental_dataDir,pluginId:bb.pluginId}),
    });
    maintenanceActivity=()=>hub.maintenanceActivity()+nativeSessions.upgradeBlockers()+relayClient.admitting();
    bb.onDispose(startLoopDelay((level,message)=>bb.log[level](message),()=>hub.inFlightCount()));
    const maintenanceApi = {
      warmStatus:async(owner:string)=>{
        const assertOwner=()=>{
          const lease=maintenance.status().lease;
          if (lease?.owner!==owner || lease.upgrade!=='draining') throw Error('Upgrade hold changed');
        };
        assertOwner();
        const status=await nativeSessions.warmStatus(owner,verifyNativeStopped);
        const leases=await Promise.all(status.leases.map(async row=>{
          const thread=await bb.sdk.threads.get({threadId:row.threadId,include:'environment'});
          if (thread.id!==row.threadId || thread.projectId!==row.projectId || thread.providerId!=='acp-agy' ||
              !('environment' in thread) || thread.environment?.hostId!==row.hostId ||
              !thread.environmentId || thread.environment.id!==thread.environmentId)
            throw Error('Native thread binding changed');
          return {...row,environmentId:thread.environmentId};
        }));
        assertOwner();
        return {...status,leases};
      },
      shownStatus:maintenance.shownStatus.bind(maintenance),
      acquire:async(owner:string)=>{
        const status=await maintenance.acquire(owner);
        // Responses of the previous plugin version do not follow this version's pause signal.
        if(maintenance.signal.aborted)hub.interruptForMaintenance(owner);
        return status;
      },
      acquireGraceful:(owner:string)=>maintenance.acquireGraceful(owner),
      acquireUpgrade:(owner:string)=>maintenance.acquireUpgrade(owner),
      sealUpgrade:(owner:string)=>nativeSessions.withUpgradeSeal(()=>maintenance.sealUpgrade(owner)),
      release:(owner:string)=>maintenance.release(owner),
      interrupt:async(owner:string)=>{hub.interruptForMaintenance(owner);return maintenance.status();},
    };
    // Only the existing local HTTP routes support manual selection.
    const pickerProviders:Readonly<Record<string,PoolProvider>>={
      codex:'codex','claude-code':'claude','acp-oxi-cursor':'cursor','acp-oxi-devin-pool':'devin',
      'acp-opencode-zai':'zai','acp-opencode-neuraldeep':'neuraldeep','acp-opencode-go':'opencode-go',
      'acp-opencode-kimi':'kimi','acp-opencode-kimi-highspeed':'kimi',
    };
    const observedProviders:Readonly<Record<string,PoolProvider>>={...pickerProviders,'acp-agy':'agy','acp-grok':'grok'};
    const selectionContext=async(threadId:string)=>{
      const thread=await bb.sdk.threads.get({threadId,include:'environment'});
      if(!Object.hasOwn(pickerProviders,thread.providerId))return null;
      const provider=pickerProviders[thread.providerId]!;
      if((provider==='codex' && externalCodex()) || await routing.isBypassed(threadId) ||
         !await operations.isRoutingEnabled(provider))return null;
      const hostId='environment' in thread?thread.environment?.hostId:undefined;
      if(!hostId)throw Error('Окружение треда недоступно');
      return {provider,key:JSON.stringify([hostId,thread.projectId,threadId,provider]),projectId:thread.projectId};
    };
    const localChoices=async(context:NonNullable<Awaited<ReturnType<typeof selectionContext>>>)=>{
      const manual=await manualSelection.get(context.key);
      // Disabled accounts are managed only in settings; the thread picker never offers them.
      const rows=(await operations.list()).filter(a=>a.provider===context.provider && a.enabled && projectTier(a,context.projectId)!==null);
      const routes=egress.snapshot(),pinned=egress.pinnedAccount(context.key);
      // Global status applies global roles; this thread is admitted by its project's rules.
      const available=await hub.projectAvailability(context.provider,context.projectId);
      return {available:true as const,currentAccountId:manual??pinned,mode:manual?'manual' as const:'auto' as const,pinned:(manual??pinned)!==null,
        accounts:rows.map(a=>{
          const q=quotas.get(a.id),at=now();
          // The same reset the pool reports when it refuses a request for this account.
          const reset=blockingResetAt(q,'other',policyThresholds(a,currentSettings,q,at),at);
          const state=!a.enabled?'disabled' as const:q.error?'error' as const:(q.heldUntil??0)>at?'held' as const:!available.has(a.id)?'exhausted' as const:'ready' as const;
          return {id:a.id,label:a.email??a.label,state,until:state==='held'?q.heldUntil:state==='exhausted'&&reset!==null&&reset>at?Math.round(reset):null,
            selectable:a.enabled&&!q.error,assigned:routes.bindings[a.id]!==undefined || pinned===a.id};
        })};
    };
    const unavailable=():Extract<ThreadAccountChoices,{available:false}>=>({
      available:false,currentAccountId:null,mode:'auto',pinned:false,accounts:[],
    });
    const nativeScope=async(threadId:string)=>{
      const thread=await bb.sdk.threads.get({threadId,include:'environment'});
      const hostId='environment' in thread?thread.environment?.hostId:undefined;
      if(thread.providerId!=='acp-agy'||!hostId||!nativeSessions.managed()||await routing.isBypassed(threadId)||
        !await operations.isRoutingEnabled('agy'))return null;
      return {hostId,projectId:thread.projectId,threadId,idle:thread.status==='idle'||thread.status==='error'};
    };
    const selection={
      async move({threadId,accountId,expectedAccountId,repeatFailedTurn}:NativeMoveThreadInput){
        const scope=await nativeScope(threadId);
        if(!scope)throw Error('Тред не использует аккаунты Antigravity пула');
        const move=()=>nativeSessions.moveThread(scope,accountId,expectedAccountId);
        await (repeatFailedTurn===false?recovery!.withoutRepeat(threadId,move):move());
        if(accountId!==expectedAccountId){
          await threadRelease.request(threadId);
          recovery?.reopened({threadId});
        }
        return nativeSessions.threadChoices(scope);
      },
      async choices(threadId:string){
        const context=await selectionContext(threadId);
        if(!context){
          const scope=await nativeScope(threadId);
          return {...unavailable(),...(scope?{native:{...await nativeSessions.threadChoices(scope),
            ...(await recovery!.repeats(await bb.sdk.threads.get({threadId}))?{refusedTurn:true as const}:{})}}:{})};
        }
        const result=await localChoices(context);
        return (await selectionContext(threadId))?.key===context.key ? result : unavailable();
      },
      async switch(threadId:string,accountId:string|null){
        const context=await selectionContext(threadId);
        if(!context)throw Error('Тред не использует пул аккаунтов');
        if(accountId!==null && !(await localChoices(context)).accounts.some(a=>a.id===accountId && a.selectable))
          throw Error('Аккаунт недоступен для этого треда');
        if((await selectionContext(threadId))?.key!==context.key)throw Error('Маршрут треда изменился');
        await manualSelection.set(context.key,accountId);
        const result=await localChoices(context);
        if((await selectionContext(threadId))?.key!==context.key)throw Error('Маршрут треда изменился');
        return result;
      },
    };
    const telemetry:Telemetry={
      threadProject:async(threadId,signal)=>{
        const thread=await bb.sdk.threads.get({threadId,signal});
        return thread.id===threadId&&!thread.deletedAt?thread.projectId:null;
      },
      snapshot:projectId=>readOperationalStatus({
        accounts,quotas,nativeSessions,nativeQuota,now,httpInFlight:()=>hub.inFlightCount(),
        quotaCheck:accountId=>hub.quotaCheck(accountId),
        nativeAdmission:()=>maintenance.nativeAdmission,
      },projectId===null?undefined:{id:projectId,enabled:p=>operations.isRoutingEnabled(p)}),
      readiness:async projectId=>{
        const rows=await operations.readiness(projectId);
        return scopedReadiness(rows,await telemetry.snapshot(projectId));
      },
    };
    const adminJournal = new AdminJournal(db, {
      now,
      onWarning: message => bb.log.warn(message),
      readLegacyNativeAudit: async () => readLegacyNativeAudit(await bb.storage.kv.get(NATIVE_MANAGEMENT_AUDIT_KEY)),
      getAccount: async id => (await accounts.get(id)) ?? (nativeSessions.hasAccount(id) ? await nativeSessions.account(id) : null),
      isNativeAccount: id => nativeSessions.hasAccount(id),
      getConfig: () => config.get(),
      getPluginProject: async principal => (await pluginClients.bound()).get(principal)?.id ?? null,
    });
    const googleUltra = new GoogleUltraPanel({
      hosts: () => bb.sdk.hosts.list(),
      server: () => serverHost.identity(),
      projects: () => bb.sdk.projects.list({ includePersonal: true }),
      call: (method, input, call) => browserHost.call(method, input as never, call),
      record: (hostId, refusal) => adminJournal.record({ action: "google-ultra.login", outcome: refusal === null ? "ok" : "refused", reasonCode: refusal, after: { hostId } }),
    });
    const agyAccounts = new AgyAccounts({
      kv: bb.storage.kv,
      hosts: () => bb.sdk.hosts.list(),
      call: (method, input, call) => browserHost.call(method, input as never, call),
      accounts: async () => (await nativeSessions.accounts()).accounts.map(({ accountId, executors, summary }) =>
        ({ accountId, hostIds: executors.flatMap(({ hostId }) => hostId ?? []), email: summary?.email ?? null,
          enabled: executors.flatMap(({ hostId, enabled }) => enabled && hostId ? [hostId] : []) })),
      register: async ({ accountId, hostIds, name }) => {
        const project = (await bb.sdk.projects.list({ includePersonal: true }))[0];
        if (!project) throw Error("Create a project in BB first");
        const result = await nativeSessions.addMachines(accountId, hostIds, name, project.id);
        bb.log.info("Account Pooler native owner action " + JSON.stringify({ action: "machines-add", accountId, hostIds, result }));
        return result;
      },
      accept: async ({ accountId, hostId, name, email }) => { await nativeSessions.acceptMachine(accountId, hostId, name, email); },
      renew: async ({ accountId, was, email }) => { await nativeSessions.renewEmail(accountId, was, email); },
      record: ({ accountId, hostId }, refusal) => adminJournal.record({ action: "native.login", provider: "agy", targetId: accountId,
        outcome: refusal === null ? "ok" : "refused", reasonCode: refusal, after: { hostId } }),
      now,
    });
    nativeSessions.setConnections(agyAccounts);
    // A damaged record leaves the accounts as they are. Their machines are then neither shown nor changed.
    await agyAccounts.initialize().catch(() => bb.log.error("Account Pooler: the saved Antigravity connections cannot be read."));
    const titles = new Map<string, { title: string | null; until: number }>();
    /** A chat that is deleted or that BB cannot name now is shown by its id. */
    const chatTitle = async (threadId: string) => {
      const known = titles.get(threadId);
      if (known && known.until > now()) return known.title;
      const title = await bb.sdk.threads.get({ threadId, signal: AbortSignal.timeout(3_000) }).then(thread => thread.title || null, () => null);
      if (titles.size >= 200) titles.clear();
      titles.set(threadId, { title, until: now() + 60_000 });
      return title;
    };
    const modelView = async (): Promise<ModelAccessView> => {
      const report = modelAccess.report();
      const ids = [...new Set([...report.grants, ...report.refusals].flatMap(({ threadId }) => threadId ?? []))];
      const named = await Promise.all(ids.map(async id => [id, await chatTitle(id)] as const));
      const keyed = [...report.grants, ...report.refusals].some(({ projectId }) => projectId !== null);
      const projects = keyed ? await bb.sdk.projects.list({ includePersonal: true, signal: AbortSignal.timeout(3_000) }).catch(() => []) : [];
      return { ...report, titles: Object.fromEntries([...named.flatMap(([id, title]) => title === null ? [] : [[id, title]]), ...projects.map(({ id, name }) => [id, name])]) };
    };
    const modelOwner: ModelOwnerActions = {
      view: modelView,
      setOpen: async input => { await modelAccess.setOpen(input); return modelView(); },
      grant: async input => { await modelAccess.grant(input); return modelView(); },
      revoke: async pair => { await modelAccess.revoke(pair); return modelView(); },
    };
    registerManagementRpc(bb,
      createRpcHandlers(operations, login, codexLogin, config, async (threadId) => {
        const thread = await bb.sdk.threads.get({ threadId, include: "environment" });
        const empty = { account: null, lastUsedAt: null };
        if (!Object.hasOwn(observedProviders,thread.providerId)) return { state: "unsupported", ...empty };
        const provider = observedProviders[thread.providerId]!;
        // The external pool picks the account and does not name it. No local switch or bypass applies.
        if (provider === "codex" && externalCodex()) return { state: "unobserved", ...empty };
        if (await routing.isBypassed(threadId) || !(await operations.isRoutingEnabled(provider)))
          return { state: "bypassed", ...empty };
        const hostId = "environment" in thread ? thread.environment?.hostId : undefined;
        if (!hostId) return { state: "unobserved", ...empty };
        if (provider === "agy" && nativeSessions.managed()) {
          // Google's own client sends the requests, so only the lease names the account.
          const found = await nativeSessions.threadAccount({ hostId, projectId: thread.projectId, threadId });
          if (!found) return { state: "unobserved", ...empty };
          const { accountId, view } = found;
          // A header polls this method: read the stored quota, never start a collection.
          const targets = (await nativeQuota.inventory()).filter(target => target.accountId === accountId);
          if (view.account && targets.length) {
            const { quota, status } = nativeQuota.statusAccount(targets);
            Object.assign(view.account, { ...(quota ? { quota } : {}), quotaStatus: status });
          }
          return { state: "unobserved", ...empty, native: view };
        }
        const direct=hub.threadObservation(provider,hostId,threadId,thread.projectId);
        if(direct!==null){const account=(await operations.list()).find(item=>item.id===direct.accountId)??null;return {state:'observed',account,lastUsedAt:direct.lastUsedAt};}
        if(provider!=='codex'&&provider!=='claude')return {state:'unobserved',...empty};
        const events = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "5", types: ["thread/started", "thread/identity", "turn/started"] });
        let sessionId: string | null = null;
        for (const event of events) {
          const data = event.data;
          if (typeof data === "object" && data !== null && "providerThreadId" in data && typeof data.providerThreadId === "string") {
            sessionId = data.providerThreadId;
            break;
          }
        }
        const observation = sessionId === null ? null : hub.sessionObservation(provider, hostId, sessionId, thread.projectId);
        if (observation === null) return { state: "unobserved", ...empty };
        const account = (await operations.list()).find((item) => item.id === observation.accountId) ?? null;
        return { state: "observed", account, lastUsedAt: observation.lastUsedAt };
      }, async () => (await bb.sdk.projects.list({ includePersonal: true })).map(project => ({ id: project.id, name: project.name })), async ({ accountId, url }) => {
        const inventory = await operations.list();
        if (!inventory.some(account => account.id === accountId)) throw new Error("Account no longer exists");
        await browser.open(accountId,url);
        return { opened: true };
      }, egress,grokLogin,nativeAccountsWithQuota,(accountId,projects,revision)=>nativeSessions.setProjects(accountId,projects,revision),(executorId,revision)=>nativeSessions.prefer(executorId,revision),maintenanceApi,input=>nativeSessions.updateAccount(input),input=>nativeSessions.probe(input,async()=>{try{return (await browserHost.call('nativeProbeCapabilities',{executorId:input.executorId},{hostId:input.hostId,timeoutMs:5000})).protocol===1;}catch{return false;}},request=>browserHost.call('nativeProbe',request,{hostId:input.hostId,timeoutMs:125000})),selection,checkNativeStopped,nativeOwner,remote,()=>codexResetMonitor.snapshot(),subscription,adminJournal,googleUltra,agyAccounts,modelOwner),
      adminJournal,
    );
    operations.uncertainNativeLeases=()=>nativeSessions.uncertainLeases();
    journal.refusals.openProviders=async projectId=>(await operations.readiness(projectId)).filter(({ready})=>ready).map(({provider})=>provider);
    operations.nativeReadiness=async projectId=>{
      const found=await nativeSessions.newChats(projectId);
      return found&&nativeReadiness(found,projectId,now(),maintenance.nativeAdmission!=='open');
    };
    operations.nativeLinkPauses=(from,to)=>nativeSessions.linkPauseCounts(from,to);
    operations.nativeQueue=(from,to)=>nativeSessions.queueTraceReport(from,to);
    operations.native={
      add:async({label,...extra})=>{
        const added=await addNativeAccount(label,extra);
        if(added.state==='refused')throw Error(added.code==='label-exists'?'An account with this name exists already.':'No more Google accounts can be added.');
        return (await nativeSessions.account(added.accountId))!;
      },
      hasAccount:id=>nativeSessions.hasAccount(id),
      list:nativeSummaries,
      refreshUsage:async id=>{
        const candidates=(await nativeQuota.inventory()).filter(({accountId})=>accountId===id);
        await nativeQuota.refreshAccount(candidates,true);
        return (await nativeSummaries()).find(account=>account.id===id)??null;
      },
      remove:async id=>{
        await nativeSessions.removeAccount(id);
        await agyAccounts.removed(id).catch(()=>bb.log.warn('Account Pooler: the connection record of a removed Antigravity account could not be cleared.'));
        return true;
      },
      setEnabled:(id,enabled,by)=>nativeSessions.setEnabled(id,enabled,by),
      setAccountProjects:(id,projects,expected)=>nativeSessions.setAccountProjects(id,projects,expected),
      setAutopilotAllowed:(id,allowed,expected)=>nativeSessions.setAutopilotAllowed(id,allowed,expected),
      setPolicy:(id,policy)=>nativeSessions.setPolicy(id,policy),
      setEmail:(id,email,expected)=>nativeSessions.setEmail(id,email,expected),
      setWeeklyBudget:input=>nativeSessions.setWeeklyBudget(input),
      setPriority:(id,priority)=>nativeSessions.setPriority(id,priority),
      setRole:(id,role)=>nativeSessions.setRole(id,role),
      setDrainOnce:(id,enabled,allProjects)=>nativeSessions.setDrainOnce(id,enabled,allProjects),
      setCap:(id,cap)=>nativeSessions.setCap(id,cap),
      reorder:async ids=>{await nativeSessions.reorder(ids);},
    };
    operations.routeTracking=async()=>{await egress.cleanup();return egress.capacity();};
    registerPoolCli(managementCli(bb,telemetry,adminJournal), operations, login, codexLogin, config, externalClients,browser,nativeSessions,egress,grokLogin,input=>runGuardProbe(guardAccess,input),(threadId,requestId)=>hub.cursorStreamProbe(threadId,requestId),maintenanceApi,input=>nativeSessions.preflight(input,()=>browserHost.call('nativeProbeCapabilities',{executorId:input.executorId},{hostId:input.hostId,timeoutMs:5000})),checkNativeStopped,nativeEgress,adminJournal,accountChats,pluginClients,()=>modelAccess.report(),options=>journal.refusals.report(options));
    registerUsageSource(bb, hub, false, nativeQuota);
    operations.prunePluginKeys = () => pluginClients.prune();
    operations.pluginProjects = () => pluginClients.bound();
    // One line for as long as the reason stays the same: a plugin asks again and again.
    const closedByProjects = new Map<string, string | null>();
    registerPluginRoute(bb, {
      canServe: async (provider, principal) => {
        const access = await pluginAccess(principal, provider);
        if (!access || access.closed) return false;
        const { projectId } = access;
        const closed = await operations.closedByProjects(provider, projectId), key = `${principal} ${provider}`;
        if (!closed) closedByProjects.delete(key);
        else if (closedByProjects.get(key) !== projectId) {
          closedByProjects.set(key, projectId);
          bb.log.warn(closedByProjectsText(principal, provider, projectId));
        }
        return !closed && (await operations.providerReadiness(provider, projectId)).ready;
      },
      baseUrl: provider => `${bb.server.loopbackBaseUrl}${hubBasePath(bb.pluginId)}${provider === "codex" ? "/v1" : ""}`,
      tokenFor: principal => pluginClients.token(principal),
    });
    const proxiedHealth = async (provider: PoolProvider, context: {hostId: string; projectId?: string | null}) => {
      const readiness = await operations.providerReadiness(provider, context.projectId ?? null);
      if (readiness.reason === "routing-disabled") return null;
      if (readiness.ready) return {label: "Ready", statusMessage: "Provider access is ready."};
      if (!("projectId" in context)) return null;
      return {status: "unavailable" as const, label: "Unavailable", statusMessage: "Provider access is unavailable."};
    };
    if (transport !== null) bb.providers.experimental_contributeEnvHealth("acp-oxi-devin-pool", context => proxiedHealth("devin", context));
    contributeEnv("claude-code", async (context, timed) => {
      if (!await isPooled("claude", context, timed)) return [];
      const token = await scopedHubToken(context, timed);
      if (context.threadId !== null) {
        routing.noteRouted(context.threadId, context.hostId);
      }
      return [
        {
          name: "ANTHROPIC_BASE_URL",
          value: { serverPath: hubBasePath(bb.pluginId) },
          reason: "Routed through the Account Pooler hub",
        },
        {
          name: "ANTHROPIC_AUTH_TOKEN",
          value: token,
          reason: "Account Pooler hub token for this machine",
        },
        {
          name: "ANTHROPIC_CUSTOM_HEADERS",
          value: `${POOL_TOKEN_HEADER}: ${token}`,
          reason: "Preserve pool authentication through the machine proxy",
        },
        {
          name: "ENABLE_TOOL_SEARCH",
          value: "true",
          reason:
            "Claude Code turns tool search off behind a custom base URL; the hub forwards tool_reference blocks",
        },
        {
          name: "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
          value: "1",
          reason:
            "Preserve the native Opus context window through the Account Pooler hub",
        },
        {
          name: "BB_CLAUDE_MODELS_URL",
          value: { serverPath: `${hubBasePath(bb.pluginId)}/claude/v1/models` },
          reason:
            "Claude Code lists only its cached models behind a custom base URL; bb lists the pooled accounts' models from the hub",
        },
      ];
    });
    bb.providers.experimental_contributeEnvHealth("claude-code", context =>
      proxiedHealth("claude", context),
    );
    contributeEnv("codex", async (context, timed) => {
      const external = externalCodex();
      if (external) return timed("external", Promise.resolve(external.env(context)));
      if (!await isPooled("codex", context, timed)) return [];
      const token = await scopedHubToken(context, timed);
      return [
        {
          name: "CODEX_OPENAI_BASE_URL",
          value: { serverPath: `${hubBasePath(bb.pluginId)}/v1` },
          reason: "Routed through the Account Pooler hub",
        },
        {
          name: "CODEX_POOL_AUTH_TOKEN",
          value: token,
          reason: "Account Pooler hub token for this machine",
        },
      ];
    });
    bb.providers.experimental_contributeEnvHealth("codex", async context => {
      const external = externalCodex();
      if (!external) return proxiedHealth("codex", context);
      if (await external.ready(context)) return { label: "Ready", statusMessage: "Remote Codex catalog available." };
      // An older BB treats any non-null health contribution as ready. A newer one passes the project and reads the status.
      return remote || !("projectId" in context) ? null
        : { status: "unavailable" as const, label: "Unavailable", statusMessage: "External Codex pool is unavailable." };
    });
    bb.http.route('POST','/native/agy',context=>nativeHttp(context.req.raw,nativeSessions,
      async token=>{
        const tokens=combinedTokens(hubTokens,externalClients.tokens);
        const caller=await tokens.authenticateContext(token);
        // A native executor works outside the hub, where neither an account scope nor limits would hold.
        return caller?.accountScope||(caller&&isPluginPrincipal(caller.hostId))||isLimitedClient(tokens.clientPolicy(token))?null:caller;
      },
      event=>nativePollLog.poll(event)),{auth:'none'});
    contributeEnv('acp-agy',async (context, timed) => {
      if(nativeSessions.managed()){
        const catalog=context.threadId===null;
        const [launch,token]=await Promise.all([isPooled('agy',context,timed).then(pooled=>!pooled?null:
          timed('executor',catalog?nativeSessions.catalogLaunchFor(context.hostId,context.projectId):nativeSessions.launchFor(context))),
          catalog?'':scopedHubToken(context,timed)]);
        // Missing admission never restores local fallback or old gateway auth.
        return [{name:'OXI_AGY_NATIVE_REQUIRED',value:'1',reason:'Official native AGY managed by Pooler'},
          {name:'OXI_AGY_NATIVE_EXECUTOR',value:launch?.executorId??'',reason:'Explicit host and project executor'},
          {name:'OXI_AGY_NATIVE_ACCOUNT',value:launch?.accountId??'',reason:'Account of that executor: its profile and its exit'},
          {name:'OXI_AGY_NATIVE_URL',value:{serverPath:`${hubBasePath(bb.pluginId)}/native/agy`},reason:'Session admission only; no Google tokens'},
          {name:'OXI_AGY_NATIVE_CATALOG_ONLY',value:catalog?'1':'0',reason:'Catalog admission never grants task access'},
          {name:'OXI_AGY_NATIVE_TOKEN',value:token,reason:'Task credential or explicit private catalog pointer; never sent to AGY'}];
      }
      // Without managed accounts the official client keeps to its own sign-in.
      return [];
    });
    bb.providers.experimental_contributeEnvHealth('acp-agy',async context=>{
      if(!nativeSessions.managed())return null;
      const projectId='projectId' in context&&typeof context.projectId==='string'?context.projectId:null;
      const executor=projectId?await nativeSessions.executorFor({hostId:context.hostId,projectId}):await nativeSessions.catalogExecutorFor(context.hostId);
      return executor?null:
        {status:'unavailable' as const,label:'Account Pooler',statusMessage:'No unique enabled native executor for this host and project.'};
    });
    for (const method of ["GET", "POST"] as const) {
      for (const suffix of ["chat/completions", "responses", "models", "settings", "feedback/config", "user"]) {
        bb.http.route(
          method,
          `/${GROK_MOUNT_PREFIX}v1/${suffix}`,
          (context) => hub.handle(context.req.raw, "grok"),
          { auth: "none" },
        );
      }
    }
    // Isolation still applies without a Grok account, so the path is cached
    // per machine instead of being skipped.
    const grokHomes = grokHomeCache((hostId, signal) =>
      browserHost.call("grokHome", {}, { hostId, timeoutMs: GROK_HOME_TIMEOUT_MS, signal })
        .then(value => browserHostContract.grokHome.output.parse(value).path));
    contributeEnv("acp-grok", async (context, timed) => {
      if (!await isPooled("grok", context, timed)) return [];
      const [token, grokHome] = await Promise.all([scopedHubToken(context, timed), timed("home", grokHomes.get(context.hostId))]);
      return [
        {
          name: "GROK_HOME",
          value: grokHome,
          reason: "Isolated Grok CLI config so machine sign-ins cannot override Pool routing",
        },
        {
          name: "GROK_CLI_CHAT_PROXY_BASE_URL",
          value: { serverPath: `${hubBasePath(bb.pluginId)}/${GROK_MOUNT_PREFIX}v1` },
          reason: "Grok CLI traffic routed through the Account Pooler hub",
        },
        {
          // With XAI_API_KEY newer versions take this address and not the one above.
          name: "GROK_XAI_API_BASE_URL",
          value: { serverPath: `${hubBasePath(bb.pluginId)}/${GROK_MOUNT_PREFIX}v1` },
          reason: "Grok CLI traffic with an API key routed through the Account Pooler hub",
        },
        {
          name: "XAI_API_KEY",
          value: token,
          reason: "Scoped Account Pooler token; xAI account credentials stay on the server",
        },
      ];
    });
    bb.providers.experimental_contributeEnvHealth("acp-grok", context =>
      proxiedHealth("grok", context),
    );
    const openAiCompatibleRoutes: ReadonlyArray<{
      provider: PoolProvider;
      mountPrefix: string;
      providerId: string;
      keyEnv: string;
      baseUrlEnv: string;
    }> = [
      {
        provider: "zai",
        mountPrefix: ZAI_MOUNT_PREFIX,
        providerId: "acp-opencode-zai",
        keyEnv: "ZAI_API_KEY",
        baseUrlEnv: "OXI_ZAI_BASE_URL",
      },
      {
        provider: "neuraldeep",
        mountPrefix: "neuraldeep/",
        providerId: "acp-opencode-neuraldeep",
        keyEnv: "NEURALDEEP_API_KEY",
        baseUrlEnv: "OXI_NEURALDEEP_BASE_URL",
      },
      {
        provider: "opencode-go",
        mountPrefix: OPENCODE_GO_MOUNT_PREFIX,
        providerId: "acp-opencode-go",
        keyEnv: "OPENCODE_API_KEY",
        baseUrlEnv: "OXI_OPENCODE_GO_BASE_URL",
      },
    ];
    // Cursor's CLI exchanges its configured key for tokens before anything else. The hub
    // answers that itself instead of forwarding: it hands the machine back its own pool
    // token, so the real subscription credential never leaves this host, and every later
    // request arrives bearing a token the hub can recognise and swap for a minted one.
    bb.http.route(
      "POST",
      `/${CURSOR_MOUNT_PREFIX}${CURSOR_EXCHANGE_PATH}`,
      async (context) => {
        const hostId = await hub.authenticate(context.req.raw);
        if (hostId === null) {
          return Response.json(
            { error: { message: "Invalid Account Pooler bearer token.", code: 401 } },
            { status: 401 },
          );
        }
        const token = hub.requestToken(context.req.raw)!;
        return Response.json({ accessToken: token, refreshToken: token });
      },
      { auth: "none" },
    );
    for (const method of ["POST", "GET"] as const) {
      bb.http.route(method, "/cursor/rpc", (context) => {
        if (!isCursorRpcPath(context.req.raw.headers.get(CURSOR_RPC_PATH_HEADER) ?? "")) {
          return Response.json({ error: "Invalid Cursor RPC path." }, { status: 400 });
        }
        return hub.handle(context.req.raw, "cursor");
      }, { auth: "none" });
    }
    for (const path of CURSOR_PROXIED_PATHS) {
      if (path === CURSOR_EXCHANGE_PATH) continue;
      for (const method of ["POST", "GET"] as const) {
        bb.http.route(
          method,
          `/${CURSOR_MOUNT_PREFIX}${path}`,
          (context) => hub.handle(context.req.raw, "cursor"),
          { auth: "none" },
        );
      }
    }
    for (const rpcPath of DEVIN_PROXIED_PATHS) {
      bb.http.route(
        "POST",
        `/${DEVIN_MOUNT_PREFIX}${rpcPath}`,
        async (context) =>
          (await operations.isRoutingEnabled("devin"))
            ? hub.handle(context.req.raw, "devin")
            : Response.json({ error: { message: "Devin pool routing is disabled.", code: 503 } }, { status: 503 }),
        { auth: "none" },
      );
    }
    for (const cursorProviderId of ["acp-oxi-cursor"]) {
      contributeEnv(cursorProviderId, async (context, timed) => {
      if (!await isPooled("cursor", context, timed)) return [];
      const token = await scopedHubToken(context, timed);
      return [
        {
          name: "CURSOR_API_ENDPOINT",
          value: {
            serverPath: `${hubBasePath(bb.pluginId)}/${CURSOR_MOUNT_PREFIX}`.replace(
              /\/$/u,
              "",
            ),
          },
          reason: "Routed through the Account Pooler hub",
        },
        {
          name: "CURSOR_API_KEY",
          value: token,
          reason: "Account Pooler hub token for this machine",
        },
        {
          name: "CURSOR_POOL_RPC_GATEWAY",
          value: "1",
          reason: "Use the generic Cursor RPC gateway",
        },
        {
          // Without this the CLI prefers a credential it already stored on the machine —
          // on a developer's own Mac that is a real Cursor login, which the hub cannot
          // authenticate, and the session dies at "Failed to initialize session services".
          // A pooled session must neither read nor write the machine's credential store.
          name: "AGENT_CLI_CREDENTIAL_STORE",
          value: "memory",
          reason: "Pooled session must ignore any credential stored on the machine",
        },
      ];
    });
      bb.providers.experimental_contributeEnvHealth(cursorProviderId, context =>
        proxiedHealth("cursor", context),
      );
    }
    for (const entry of openAiCompatibleRoutes) {
      // Catalog clients use GET. Keep the existing POST aliases for older
      // Go and Z.ai clients under the same token and project admission.
      bb.http.route("GET", `/${entry.mountPrefix}v1/models`,
        context => hub.handle(context.req.raw, entry.provider), { auth: "none" });
      // OpenCode Go multiplexes Anthropic Messages next to Chat Completions
      // and Responses on the same base URL — route all three wires through.
      for (const route of (entry.provider === "neuraldeep" ? ["chat/completions"] : entry.provider === "opencode-go" ? ["chat/completions", "responses", "messages", "models"] : ["chat/completions", "responses", "models"])) {
        bb.http.route(
          "POST",
          `/${entry.mountPrefix}v1/${route}`,
          (context) => hub.handle(context.req.raw, entry.provider),
          { auth: "none" },
        );
      }
      contributeEnv(
        entry.providerId,
        async (context, timed) => {
          if (!await isPooled(entry.provider, context, timed)) return [];
          const token = await scopedHubToken(context, timed);
          return [
            {
              name: entry.baseUrlEnv,
              value: {
                serverPath: `${hubBasePath(bb.pluginId)}/${entry.mountPrefix}v1`,
              },
              reason: "Routed through the Account Pooler hub",
            },
            {
              name: entry.keyEnv,
              value: token,
              reason: "Account Pooler hub token for this machine",
            },
          ];
        },
      );
      bb.providers.experimental_contributeEnvHealth(entry.providerId, context =>
        proxiedHealth(entry.provider, context),
      );
    }
    for (const providerId of [
      "acp-opencode-kimi",
      "acp-opencode-kimi-highspeed",
    ]) {
      contributeEnv(providerId, async (context, timed) => {
        if (!await isPooled("kimi", context, timed)) return [];
        const token = await scopedHubToken(context, timed);
        return [
          {
            name: "OXI_KIMI_BASE_URL",
            value: {
              serverPath: `${hubBasePath(bb.pluginId)}/${KIMI_MOUNT_PREFIX}v1`,
            },
            reason: "Routed through the Account Pooler hub",
          },
          {
            name: "KIMI_API_KEY",
            value: token,
            reason: "Account Pooler hub token for this machine",
          },
        ];
      });
      bb.providers.experimental_contributeEnvHealth(providerId, context =>
        proxiedHealth("kimi", context),
      );
    }
    bb.onDispose(async () => {
      codexLogin.dispose();
      grokLogin.dispose();
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const inspection = inspectDisableState(bb, operations);
        const timeout = new Promise<typeof DISPOSE_INSPECTION_TIMEOUT>(
          (resolve) => {
            timer = setTimeout(
              () => resolve(DISPOSE_INSPECTION_TIMEOUT),
              options.disposeTimeoutMs ?? DISPOSE_INSPECTION_TIMEOUT_MS,
            );
            timer.unref();
          },
        );
        const result = await Promise.race([inspection, timeout]);
        if (result === DISPOSE_INSPECTION_TIMEOUT) {
          bb.log.debug("Account Pooler disable inspection timed out.");
          return;
        }
        if (result !== null) bb.log.warn(result);
      } catch (error) {
        bb.log.debug(
          `Account Pooler disable inspection skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    });
    // BB runs these hooks last to first, so this one marks the stop before any check is cut off.
    bb.onDispose(()=>{nativeSessions.stopping=true;});
    const budgetUnavailable = () => Response.json({error:'Pool budget evidence unavailable.'},{status:503,headers:{'cache-control':'no-store'}});
    for(const provider of ADDITIONAL_BUDGET_PROVIDERS)bb.http.route('GET',`/budget/${provider}`,async context=>{
      try {return await hub.providerBudget(context.req.raw,provider,await routing.isProviderEnabled(provider),threadId=>routing.isBypassed(threadId));}
      catch {return budgetUnavailable();}
    },{auth:'none'});
    bb.http.route("GET", "/budget/codex", async context => {
      try {return await hub.codexBudget(context.req.raw, await routing.isProviderEnabled("codex"), threadId => routing.isBypassed(threadId));}
      catch {return budgetUnavailable();}
    }, { auth: "none" });
    bb.http.route("GET", "/codex/reset-signal", context => hub.codexResetSignal(context.req.raw,
      () => codexResetMonitor.snapshot(), () => remote === null ? routing.isProviderEnabled("codex") : Promise.resolve(false),
      threadId => routing.isBypassed(threadId), accountId => egress.currentUsageRoute(accountId)), { auth: "none" });
    bb.http.route("GET", "/budget/zai", async context => {
      try {return await hub.zaiBudget(context.req.raw,await routing.isProviderEnabled('zai'),threadId=>routing.isBypassed(threadId));}
      catch {return budgetUnavailable();}
    }, {auth:'none'});
    bb.http.route(
      "POST",
      "/v1/messages",
      (context) => hub.handle(context.req.raw, "claude"),
      { auth: "none" },
    );
    bb.http.route(
      "POST",
      "/v1/messages/count_tokens",
      (context) => hub.handle(context.req.raw, "claude"),
      { auth: "none" },
    );
    bb.http.route(
      "GET",
      "/claude/v1/models",
      (context) => hub.handle(context.req.raw, "claude"),
      { auth: "none" },
    );
    for (const route of [
      "/v1/responses",
      "/v1/responses/compact",
      "/v1/images/generations",
      "/v1/images/edits",
      "/v1/alpha/search",
    ]) {
      bb.http.route(
        "POST",
        route,
        (context) => hub.handle(context.req.raw, "codex"),
        { auth: "none" },
      );
    }
    bb.http.route(
      "GET",
      "/v1/models",
      (context) => hub.handle(context.req.raw, "codex"),
      { auth: "none" },
    );
    bb.http.route(
      "GET",
      "/v1/subscription",
      (context) => hub.subscription(context.req.raw, provider => routing.isProviderEnabled(provider)),
      { auth: "none" },
    );
    for (const route of [
      `/${KIMI_MOUNT_PREFIX}v1/messages`,
      `/${KIMI_MOUNT_PREFIX}v1/messages/count_tokens`,
    ]) {
      bb.http.route(
        "POST",
        route,
        (context) => hub.handle(context.req.raw, "kimi"),
        { auth: "none" },
      );
    }
    bb.http.route("HEAD", "/api/hello", () => helloResponse(), {
      auth: "none",
    });
    releasedService(bb,"hub", {
      start: (signal) => hub.start(signal),
    });
    if (monitorCodexResets) {
      releasedService(bb,"codex-reset-monitor", {
        start: (signal) => codexResetMonitor.start(AbortSignal.any([signal, lifetime.signal])),
      });
    }
  };
}

async function inspectDisableState(
  bb: BbPluginApi,
  operations: PoolOperations,
): Promise<string | null> {
  const installed = await bb.sdk.plugins.list();
  const disabled =
    installed.plugins.find((plugin) => plugin.id === bb.pluginId)?.enabled ===
    false;
  if (!disabled) return null;
  const warnings = await operations.routedThreadsWithoutLocalLogin();
  if (warnings.length === 0) return null;
  return `Account Pooler disabled with ${warnings.length} recently routed thread${warnings.length === 1 ? "" : "s"} on machines without a local Claude login. Run bb pool status before disabling to inspect them.`;
}

export default createAccountPoolPlugin();
