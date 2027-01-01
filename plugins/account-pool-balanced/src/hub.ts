import { isDeepStrictEqual } from "node:util";
import { CatalogTrace, gatewayLabel, type CatalogDiagnostic, type CatalogTimeline } from './catalog-diagnostics.js';
import { acceptsCatalogGzip, acceptsPlainCatalog, CATALOG_FILLS, CATALOG_READERS, CATALOG_TIMEOUT_MS, CatalogExpired, catalogKey, CodexModels, inTime, type CatalogRead } from './codex-models.js';
import { catalogKind, MEMORY_FRESH_MS, MEMORY_REFRESH_MS, MEMORY_WAIT_MS, type CatalogMemory } from './catalog-memory.js';
import { anonymousAnswer, profileRule } from './profile-answers.js';
import { releaseBody } from './sent-body.js';
import { outlinePacked, UnreadableBody } from './content-coding.js';
import { isPluginPrincipal, servesPlugins } from './plugin-principal.js';
import { PluginCheckUnavailable, type PluginAccess } from './plugin-clients.js';
import { LargeRequests, LargeRequestsBusy, MAX_REQUEST_BYTES, MAX_REQUEST_DEPTH, MAX_REQUEST_VALUES, readRequestBody, releaseAfter, RequestTooComplex, RequestTooLarge } from './request-limit.js';
import { createUpstreamHosts, keptOrigins, type UpstreamHosts } from './upstream-hosts.js';
import { returnedHeaders, sharedReadHeaders, type Audience } from './forward-headers.js';
import { accountDay, dayFigures } from './codex-usage-history.js';
import { codexVersion, requestKind, type CodexTokens } from './codex-usage.js';
import { CodexHealth, type HealthOutcome } from './codex-health.js';
import { inspectCodexSse, type CodexSseOverload } from "./codex-sse-prefix.js";
import { clientHash, inClientScope, clientRouteAllowed, clientRouteBound, isExternalClient, requiresClientVpn, type ClientAccountScope } from "./client-scope.js";
import {PoolMaintenanceError, type PoolMaintenance} from './maintenance.js';
import { followSignals, linkSignals, withSignals } from './linked-signal.js';
import {GuardRequiredError} from './network-errors.js';
import { headerReadings, reserveRefusal, savedReadings } from "./account-remaining.js";
import { isLimitedClient, type ClientLimitEvent, type ClientLimitReason } from "./client-limits.js";
import type { ClientLease, ClientLimitRefusal, ClientUsage } from "./client-usage.js";
import { cursorRpc, isCursorControl, isModelRequest, isTokenCount, requiresJson } from "./request-kind.js";
import type { EgressEvent } from "./egress-diagnostics.js";
import { EgressUnavailable, type AccountRoute, type AccountEgress } from "./account-egress.js";
import { providerBudgetQuota, providerEvidenceFromUsage, PROVIDER_BUDGET_MAX_AGE_MS, NUMERIC_BUDGET_PROVIDERS } from './provider-budget.js';
import {AccountStartPacing, RECOVERY_WINDOW_MS} from "./account-start-pacing.js";
import { AccountAdmission, AdmissionUnavailable, ACCOUNT_QUEUE_MAX_WAIT_MS } from "./account-admission.js";
import { observeCodexQuotaHeaders } from './codex-quota-observation.js';
import { zaiBudgetQuota, ZAI_BUDGET_MAX_AGE_MS } from './zai-budget.js';
import { upstreamContentType, RequestJournal, newTrace, observationSchema, type Trace, type Observation } from "./request-journal.js";
import { codexBudgetQuota, CODEX_BUDGET_MAX_AGE_MS } from './codex-budget.js';
import type { CodexResetSignals } from "./codex-reset-signals.js";
import type { CodexResetSignal, CodexResetStatus } from "./codex-reset-wire.js";
import { requiresGuardCheck, type GuardLink } from './guard-network.js';
import { NetworkFlights, type processOpenResponses, type StopRule } from "./network-flights.js";
import { observeUpstreamFetch } from "./transport-diagnostics.js";
import { AccountAuthorizationRequiredError, mountedPathSuffix, oauthSecretDueForRefresh } from "./provider-adapter.js";
import { createVpnPolicy, VpnRequiredError } from "./vpn-policy.js";
import { isRecoverableAccessError } from "./recoverable-access.js";
import { projectTier, projectRole, projectRule, admittedByDrainOnly } from "./project-policy.js";
import { MODEL_CLOSED_CODE, MODEL_CLOSED_STATUS, modelClosedText, type ModelAccess, type ModelCaller } from "./model-access.js";
import { MODEL_ID, modelRuleConflict, modelRulesApply, resolveModelRules, type ModelRuleReason } from "./model-rules.js";
import { CLIENT_VERSION, CODEX_CATALOG_CLIENT_VERSION, SUBSCRIPTION_PROVIDERS, SUBSCRIPTION_SCHEMA, codexCatalogModels, type SubscriptionManifest } from "./subscription-wire.js";
import { budgetAccount, currentWeeklyBudget, weeklyStep } from "./weekly-budget.js";
import { PROVIDER_LIMIT, supplierCode, type RefusalCaller, type RefusalFacts } from "./refusal-history.js";
import type { QuotaNeed } from "./quota-wake.js";
import { policyThresholds, reserveHours, scheduleAllows, scheduleOpenings, type QuotaThresholds } from "./account-policy.js";
import { freshCodexDenial } from "./codex-budget.js";
import type {
  Account,
  AccountPoolConfig,
  AccountQuota,
  AccountSecret,
  ModelFamily,
  PoolProvider,
  PoolStatus,
  ProviderReadiness,
  QuotaCheck,
  QuotaFailure,
} from "./contracts.js";
import { accountSecretSchema, POOL_TOKEN_HEADER, providerSchema } from "./contracts.js";
import { createClaudeAdapter } from "./claude-adapter.js";
import {
  createCodexAdapter,
  DEFAULT_CODEX_REFRESH_URL,
  DEFAULT_CODEX_USAGE_URL,
} from "./codex-adapter.js";
import { createCursorAdapter } from "./cursor-adapter.js";
import { createDevinAdapter, invalidateDevinUsage } from "./devin-adapter.js";
import { quotaFailure, QuotaRequestError } from "./quota-failure.js";
import { createGrokAdapter } from "./grok-adapter.js";
import { createKimiAdapter } from "./kimi-adapter.js";
import {
  createOpenAiCompatibleAdapter,
  opencodeGoUpstreamPathSuffix,
  OPENCODE_GO_FREE_MODELS,
  OPENCODE_GO_MOUNT_PREFIX,
  ZAI_MOUNT_PREFIX,
} from "./openai-compatible-adapter.js";
import {
  opencodeGoQuotaFromUsages,
  zaiQuotaFromUsages,
} from "./openai-compatible-usage.js";
import type { ProviderAdapter, RequestWire } from "./provider-adapter.js";
import type { ImportedProviderAccount } from "./provider-adapter.js";
import { TransientOAuthRefreshError } from "./provider-adapter.js";
import type {
  ImportedClaudeCredentials,
  ImportedCodexCredentials,
} from "./credentials.js";
import {
  capOpensAt,
  capStanding,
  drainOpensAt,
  gateMembership,
  rankByBalance,
} from "./balancer.js";
import {
  accountStatus,
  blockingResetAt,
  governingWeeklyResetAt,
  hasUnknownResetRejection,
  isMonthlyQuotaExhausted,
  MONTHLY_WINDOW_MINUTES,
  isQuotaExhausted,
  thresholdFor,
  isSharedQuotaExhausted,
  retryAfterMilliseconds,
  UNANSWERED_PROBE_INTERVAL_MS,
  UNKNOWN_RESET_PROBE_INTERVAL_MS,
  unknownResetProbeDue,
  withoutUnknownResetRejections,
} from "./quota.js";
import type {
  AccountBinding,
  AccountStore,
  HubTokenStore,
  PoolAffinityStore,
  QuotaStore,
} from "./store.js";

const DEFAULT_REFRESH_URL = "https://platform.claude.com/v1/oauth/token";
const DEFAULT_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const DEFAULT_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const DEFAULT_KIMI_USAGES_URL = "https://api.kimi.com/coding/v1/usages";
const DEFAULT_ZAI_USAGES_URL =
  "https://api.z.ai/api/monitor/usage/quota/limit";
const DEFAULT_OPENCODE_GO_USAGES_URL = "https://opencode.ai/zen/go/v1/usage";
const DEFAULT_CURSOR_EXCHANGE_URL =
  "https://api2.cursor.sh/auth/exchange_user_api_key";
const DEFAULT_CURSOR_USAGE_URL =
  "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
const DEFAULT_USAGE_REFRESH_INTERVAL_MS = 5 * 60 * 1_000;
const USAGE_SCHEDULER_TICK_MS = 60 * 1_000;
// The proofs of Codex and ZAI expire after five minutes, those of the others after ten. A check that is not yet
// due in one pass waits for the next: a tick and the slowest account of that pass. Then it takes its own time.
// So Codex is due two ticks before its proof ends, and ZAI three.
const CODEX_USAGE_REFRESH_INTERVAL_MS = CODEX_BUDGET_MAX_AGE_MS - 2 * USAGE_SCHEDULER_TICK_MS;
const ZAI_USAGE_REFRESH_INTERVAL_MS = 2 * 60 * 1_000;
const usageRefreshInterval = (provider: PoolProvider) => provider === "zai" ? ZAI_USAGE_REFRESH_INTERVAL_MS
  : provider === "codex" ? CODEX_USAGE_REFRESH_INTERVAL_MS : DEFAULT_USAGE_REFRESH_INTERVAL_MS;
const MAX_INLINE_HOLD_MS = 20_000;
const ASSIGNED_RATE_LIMIT_MS = 30_000;
const MAX_REFRESH_BACKOFF_MS = 60_000;
const MAX_REFRESH_BACKOFFS = 1_024;
const MAX_FAILURE_DETAIL_BYTES = 1_024;
const MAX_REFUSAL_BYTES = 4_096;
const MAX_QUOTA_REJECTION_BODY_BYTES = 16_384;
const QUOTA_REJECTION_PEEK_TIMEOUT_MS = 1_000;
const FAILURE_DISPOSAL_TIMEOUT_MS = 250;
const AFFINITY_IDLE_TTL_MS = 30 * 60 * 1_000;
const MAX_AFFINITY_BINDINGS = 4_096;
// While an account recovers from a provider hold it keeps the former default pressure.
const RECOVERY_CONCURRENCY = 2;
// A selected request counts toward its account before it reaches the admission lane.
const PLACEMENT_TTL_MS = 5_000;
// A subscriber waits five seconds for the manifest: answer before it gives up.
const SUBSCRIPTION_CATALOG_TIMEOUT_MS = 4_200;
/** This pool could not look now. It says nothing about what the credential may use. */
const TRANSIENT_CATALOG_ERRORS: ReadonlySet<string | null> = new Set(["POOL_QUEUE_TIMEOUT", "POOL_QUEUE_FULL",
  "POOL_CATALOG_EXPIRED", "POOL_SHUTTING_DOWN", "POOL_MAINTENANCE", "VPN_GUARD_UNAVAILABLE"]);

/** Providers whose accounts can have an assigned exit, which an account-scoped client requires. */
const scopedProvider = (provider: PoolProvider): boolean => provider === "codex" || provider === "claude";

interface HubOptions {
  maintenance?: PoolMaintenance;
  codexResetSignals?: CodexResetSignals;
  accountRoute?: (accountId:string,sessionKey?:string|null)=>Promise<AccountRoute>;
  allowsReserve?: (sessionKey:string)=>boolean;
  quotaRouteMatches?: AccountEgress["quotaRouteMatches"];
  manualRouteAccount?: (sessionKey:string)=>Promise<string|null>;
  pinnedRouteAccount?: (sessionKey:string)=>string|null;
  /** Placement preference only: load must not move an eligible home account. */
  routeCompatible?: (accountId:string,sessionKey:string|null)=>boolean;
  onCatalog?: (event: CatalogDiagnostic) => void;
  onCatalogTiming?: (read: CatalogTimeline) => void;
  onCursorQuota?: import("./cursor-quota-retry.js").CursorBackground["report"];
  journal?: RequestJournal;
  route: string;
  accounts: AccountStore;
  quotas: QuotaStore;
  affinity: PoolAffinityStore;
  maxAffinityBindings: number;
  /** The project of this plugin of BB, or null when the plugin is not on. Without it no plugin is served. */
  admitPlugin?: (principal: string, provider: PoolProvider) => Promise<PluginAccess | null>;
  isMachineToken?: (token: string | null) => boolean;
  isHostEnrolled?: (hostId: string, signal: AbortSignal) => Promise<boolean>;
  hubTokens: Pick<HubTokenStore, "authenticate" | "list"> & Partial<Pick<HubTokenStore, "projectForToken" | "authenticateContext" | "inspectContext" | "catalogRevision" | "validatesCredential" | "validatesThread" | "validatesAccountScope" | "allowsQuotaException" | "teamKeyThresholds" | "clientPolicy">>;
  /** Counts the requests of issued clients. Without it a client that has limits is refused. */
  clientUsage?: Pick<ClientUsage, "admit">;
  /** The last catalogs, for issued clients. Without it each of their reads goes to the provider. */
  catalogMemory?: CatalogMemory;
  onClientLimit?: (event: ClientLimitEvent) => void;
  /** The models that the owner has opened. Without it all of them are open. */
  modelAccess?: Pick<ModelAccess, "limited" | "closed">;
  getSettings: () => AccountPoolConfig;
  /** Where requests with the access of an account may go. */
  upstreamHosts: UpstreamHosts;
  vpnPayload?: (nowMs:number) => Promise<unknown>;
  guardCheck?: (provider:PoolProvider,waiter?:undefined,link?:(value:GuardLink)=>void)=>Promise<void|'direct'>;
  adapters: ReadonlyMap<PoolProvider, ProviderAdapter>;
  fetch: typeof fetch;
  fetchIpv4?:typeof fetch;
  now: () => number;
  /** How long a stop waits for a login refresh. */
  refreshStopMs: number;
  /** Open responses of all plugin versions in this process. */
  openResponses?: ReturnType<typeof processOpenResponses>;
  onAccountsChanged: () => void;
  onEgressUnavailable?: (event: EgressEvent) => void;
  /** A quota check failed at the provider for another reason than the time before. */
  onQuotaFailure?: (event: QuotaFailure & { provider: PoolProvider }) => void;
  onUpstreamError: (provider: PoolProvider, error: unknown, context: { elapsedMs: number; transport: "ipv4" | "default"; stage: "fetch_headers" | "response_body" | "egress_connect" | "egress_headers"; egressAttempt?: 1 | 2; requestId?: string; bytesRead?: number; guardReason?: "timeout" | "invalid_decision" | "rpc_failed"; operation: "model" | "auxiliary" }) => void;
}

interface SelectedAccount {
  checkQuotaRoute?: (route: AccountRoute) => void;
  account: Account;
  quota: AccountQuota;
  keepAffinity: boolean;
  unknownResetProbe: boolean;
  releaseProbe: () => void;
  accept: () => void;
  /** The request reached this account's admission lane (or gave up): drop its placement. */
  placed: () => void;
  /** Remembers the first choice for this caller group. Already done, except for a catalog. */
  commit: () => void;
}

interface ActiveAccount {
  accountId: string;
}

interface PacingFlight {
  heldUntil: number;
  result: Promise<void>;
}

interface RoutingAttempt {
  binding: AccountBinding | null;
  active: ActiveAccount | null;
  pinnedAccountId: string | null;
}
interface UpstreamResult {
  poolRequestId?: string;
  inspectedCodexResponses: boolean;
  inferredEventStream?: boolean;
  codexEarlyOverload: CodexSseOverload | null;
  response: Response;
  controller: AbortController;
  release: (outcome?: "complete"|"error"|"canceled") => void;
  /** Gets the beginning of a refusal of the provider once the client has received it. */
  refused?: (body: string) => void;
}

interface RefreshBackoff {
  kind: "proactive" | "rejected";
  accessToken: string;
  retryAt: number;
  delayMs: number;
  error: TransientOAuthRefreshError;
}

type SecretUse = { kind: "normal" } | { kind: "rejected"; accessToken: string };

type SecretFlight =
  | { kind: "refresh"; use: SecretUse; routeKey?: string; result: Promise<AccountSecret> }
  | { kind: "rejection-check"; result: Promise<void> };

interface FailureSummary {
  status: number;
  message: string;
  headers: Record<string, string>;
}

class UpstreamConnectionError extends Error {}

class ClientPolicyDenied extends Error {
  constructor(readonly quotaAccount?: Account) { super(); }
}

/** Why a client has to leave an account alone now, or null when it may use it. */
type ClientReserve = (account: Account, quota: AccountQuota, family: ModelFamily, now: number) => ClientLimitReason | null;

/** A model request of an issued client that its own limits let through. */
type ClientContext = NonNullable<Awaited<ReturnType<HubTokenStore["authenticateContext"]>>>;
/** Only shapes the headers that describe a catalog request. No request is sent with it. */
const KIND_SECRET: AccountSecret = { kind: "oauth", accessToken: "-", refreshToken: "-", expiresAt: null };
const memoryKey = (account: Account, kind: string, route: AccountRoute) =>
  catalogKey([account.id, kind, route.profile && [route.profile.id, route.profile.version]]);
/** The caller group whose choices of an account are kept together. */
function affinityHostOf(hostId: string, projectId: string | null, purpose?: "autopilot", accountScope?: ClientAccountScope): string {
  const legacy = projectId === null ? hostId : JSON.stringify([hostId, projectId]);
  const purposeHost = purpose ? JSON.stringify([legacy, "purpose", purpose]) : legacy;
  return accountScope ? JSON.stringify([purposeHost, "account-scope", accountScope]) : purposeHost;
}
interface ClientAdmission { hostId: string; lease?: ClientLease; reserve?: ClientReserve }

/** The caller may still use the account, but its quota has reached a threshold while the request waited. */
class QuotaReachedDenied extends ClientPolicyDenied {}

class UpstreamAddressDenied extends ClientPolicyDenied {}

/** What the request had when it began is gone: the access of its plugin, or its model is closed now. */
class AccessWithdrawn extends ClientPolicyDenied {
  constructor(readonly response: Response) { super(); }
}

class ClientReserveDenied extends ClientPolicyDenied {
  constructor(readonly reason: ClientLimitReason) { super(); }
}

const REQUEST_LIMIT = [429, "POOL_CLIENT_REQUEST_LIMIT", "Client request limit reached."] as const;
const QUOTA_RESERVE = [429, "POOL_CLIENT_QUOTA_RESERVE", "Client account quota reserve reached."] as const;
const CLIENT_REFUSALS: Readonly<Record<ClientLimitReason, readonly [status: number, code: string, message: string]>> = {
  concurrency: [429, "POOL_CLIENT_CONCURRENCY_LIMIT", "Client concurrency limit reached."],
  window_5h: REQUEST_LIMIT, window_24h: REQUEST_LIMIT,
  account_reserve_5h: QUOTA_RESERVE, account_reserve_weekly: QUOTA_RESERVE, account_quota_unavailable: QUOTA_RESERVE,
  policy_unreadable: [403, "POOL_CLIENT_POLICY_UNREADABLE", "Client limits could not be checked."],
};

class ModelRulesChanged extends Error {}

// The maximum configured window includes grace for a 15s terminal and
// framing. Shorter explicit settings remain strict. Every attempt shares
// the same absolute delivery deadline, including backoff and admission.
const MAX_CONFIGURED_PEEK_MS = 12_000;
const TERMINAL_GRACE_MS = 3_500;
const peekDuration = (ms:number) => ms===MAX_CONFIGURED_PEEK_MS ? ms+TERMINAL_GRACE_MS : ms;

/** Reads at most `maxBytes` of a response body while returning a replayable response with identical bytes. */
async function peekResponseBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ response: Response; body: Uint8Array | null }> {
  if (response.body === null) return { response, body: new Uint8Array(0) };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let done = false;
  let hasError = false;
  let streamError: unknown;
  let pending: ReturnType<typeof reader.read> | null = null;
  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopResolve!: () => void;
  const onStop = () => stopResolve();
  const abort = new Promise<"stop">((resolve) => {
    stopResolve = () => resolve("stop");
    timeout = setTimeout(onStop, QUOTA_REJECTION_PEEK_TIMEOUT_MS);
    if (signal.aborted) onStop();
    else signal.addEventListener("abort", onStop, { once: true });
  });
  try {
    while (!done && totalBytes <= maxBytes) {
      const next = reader.read();
      pending = next;
      const raced = await Promise.race([
        next.then(
          (part) => ({ kind: "part" as const, part }),
          (error: unknown) => ({ kind: "error" as const, error }),
        ),
        abort.then(() => ({ kind: "stop" as const })),
      ]);
      if (raced.kind === "stop") {
        timedOut = true;
        void next.catch(() => undefined);
        break;
      }
      pending = null;
      if (raced.kind === "error") {
        hasError = true;
        streamError = raced.error;
        break;
      }
      if (raced.part.done) {
        done = true;
        reader.releaseLock();
        break;
      }
      chunks.push(raced.part.value);
      totalBytes += raced.part.value.byteLength;
    }
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onStop);
  }
  let body: Uint8Array | null = null;
  if (done && !hasError && !timedOut && totalBytes <= maxBytes) {
    body = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  let index = 0;
  const replayBody = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]!);
        return;
      }
      if (hasError) {
        controller.error(streamError);
        return;
      }
      if (done) {
        controller.close();
        return;
      }
      try {
        const next = pending ?? reader.read();
        pending = null;
        const part = await next;
        if (part.done) {
          done = true;
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(part.value);
        }
      } catch (error) {
        done = true;
        controller.error(error);
      }
    },
    async cancel(reason) {
      if (done || hasError) return;
      done = true;
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return {
    response: new Response(replayBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    body,
  };
}

/** A client may repeat a refused request for some minutes before its turn fails. */
const QUOTA_REFUSAL_FRESH_MS = 10 * 60_000;
const QUOTA_SCAN_MS = 15 * 60_000;

export class AccountPoolHub {
  private readonly quotaRefusals = new Map<string, { need: QuotaNeed; at: number }>();
  private accepting = false;
  private stopped = new AbortController();
  private readonly codexHealth = new CodexHealth(()=>this.options.now());
  private readonly inFlightByAccount = new Map<string, number>();
  private readonly answersByThread = new Map<string, number>();
  private admittedModelRequests = 0;
  private readonly largeRequests = new LargeRequests();
  private readonly activeControllers = new Set<AbortController>();
  private readonly refreshes = new Map<string, SecretFlight>();
  // Internal binding only: rejected tokens must never become error properties
  // that RPC serializers or diagnostics could expose.
  private readonly authorizationFailures = new WeakMap<AccountAuthorizationRequiredError, AccountSecret>();
  private readonly refreshBackoffs = new Map<string, RefreshBackoff>();
  private readonly pacingByAccount = new Map<string, PacingFlight>();
  private affinityBindings = new Map<string, AccountBinding>();
  // A generic hold (e.g. 403) alone cannot authorize a switch.
  private readonly rateLimitedUntil = new Map<string, number>();
  // Direct 429s also pace inference when their retry delay exceeds the inline window.
  private readonly directCodexPacing = new Map<string, number>();
  private readonly unknownResetProbes = new Set<string>();
  private readonly unknownResetProbeCooldownUntil = new Map<string, number>();
  private activeAccounts = new Map<string, ActiveAccount>();
  private stopping: Promise<void> | null = null;
  private readonly usageRefreshes = new Map<string, Promise<void>>();
  private readonly lastUsageRefreshAt = new Map<string, number>();
  private readonly quotaCollection = new Map<string, "error" | "no-data">();
  private readonly quotaFailures = new Map<string, QuotaFailure>();
  private readonly quotaFailedSince = new Map<string, number>();
  /** Ends login refreshes that take longer than a stop may wait. */
  private refreshStop = new AbortController();

  private readonly vpn;
  private readonly networkFlights:NetworkFlights;
  private readonly admission: AccountAdmission;
  private readonly catalogAdmission: AccountAdmission;
  /** Upstream catalog downloads. Sharing one of them takes no slot here. */
  private readonly catalogFills: AccountAdmission;
  private readonly catalogs: CodexModels;
  private readonly cursorControlAdmission: AccountAdmission;
  private readonly claudeStarts: AccountStartPacing;
  private recoveryWake: ReturnType<typeof setTimeout> | null = null;
  private recoveryWakeAt = 0;
  private readonly placementsByAccount = new Map<string, number[]>();
  /** Requests actually sent upstream and not finished yet (a slot may be held before that). */
  private readonly dispatchedByAccount = new Map<string, number>();
  constructor(private readonly options: HubOptions) {
    // A burst no larger than the account's own concurrency may start together; the
    // interval then bounds the sustained start rate.
    this.claudeStarts = new AccountStartPacing(() => options.getSettings().claudeRequestStartIntervalMs, options.now,
      () => options.getSettings().maxConcurrentRequestsPerAccount);
    // Machine lists that BB refreshes on its own get at most half of either limit.
    this.catalogAdmission = new AccountAdmission(() => CATALOG_READERS, options.now, CATALOG_TIMEOUT_MS, 0, 0, CATALOG_READERS / 2);
    this.catalogFills = new AccountAdmission(() => CATALOG_FILLS, options.now, CATALOG_TIMEOUT_MS, 20, 64, CATALOG_FILLS / 2);
    this.catalogs = new CodexModels(options.now);
    this.admission = new AccountAdmission(id => this.accountLimit(id), options.now);
    this.cursorControlAdmission = new AccountAdmission(id => this.accountLimit(id), options.now);
    this.vpn = createVpnPolicy(options.getSettings, options.now, options.vpnPayload,options.guardCheck);
    this.networkFlights = new NetworkFlights(options.fetch, () => this.stopped.signal,
      provider => this.assertNetworkAllowed(provider), (provider, model) => {
        const ipv4 = this.requiresIpv4(provider);
        return observeUpstreamFetch(ipv4 ? options.fetchIpv4! : options.fetch,
          (error, elapsedMs) => options.onUpstreamError(provider, error, {
            elapsedMs, transport: ipv4 ? "ipv4" : "default", stage: "fetch_headers",
            operation: model ? "model" : "auxiliary",
          }));
      },options.maintenance,options.now,provider=>this.vpn.assertWithoutGuard(provider),options.openResponses);
  }

  private canClaimUnknownResetProbe(
    accountId: string,
    quota: AccountQuota,
    now: number,
  ): boolean {
    if (this.unknownResetProbes.has(accountId)) return false;
    const cooldownUntil = this.unknownResetProbeCooldownUntil.get(accountId);
    if (cooldownUntil !== undefined) {
      if (cooldownUntil > now) return false;
      this.unknownResetProbeCooldownUntil.delete(accountId);
    }
    return unknownResetProbeDue(quota, now, UNKNOWN_RESET_PROBE_INTERVAL_MS);
  }

  /**
   * Concurrent requests one account may carry now. For a minute after a provider hold the
   * account keeps the former conservative pressure, whatever the configured limit is.
   */
  private accountLimit(accountId: string): number {
    const limit = this.options.getSettings().maxConcurrentRequestsPerAccount;
    if (limit <= RECOVERY_CONCURRENCY) return limit;
    const heldUntil = this.options.quotas.get(accountId).heldUntil;
    if (heldUntil === null) return limit;
    const recoveredAt = heldUntil + RECOVERY_WINDOW_MS;
    if (this.options.now() >= recoveredAt) return limit;
    this.wakeAdmissionAt(recoveredAt);
    return RECOVERY_CONCURRENCY;
  }

  /** End of the account's recovery window, or null when it is not recovering. */
  private recoveryEndsAt(accountId: string): number | null {
    const heldUntil = this.options.quotas.get(accountId).heldUntil;
    if (heldUntil === null) return null;
    const recoveredAt = heldUntil + RECOVERY_WINDOW_MS;
    return this.options.now() < recoveredAt ? recoveredAt : null;
  }

  /**
   * The recovery cap also binds requests that took a slot before the hold arrived: they
   * may not start while the account already has that many requests upstream.
   */
  private recoveryFullUntil(accountId: string): number | null {
    if (this.options.getSettings().maxConcurrentRequestsPerAccount <= RECOVERY_CONCURRENCY) return null;
    const recoveredAt = this.recoveryEndsAt(accountId);
    if (recoveredAt === null || (this.dispatchedByAccount.get(accountId) ?? 0) < RECOVERY_CONCURRENCY) return null;
    this.wakeAdmissionAt(recoveredAt);
    return recoveredAt;
  }

  /** Waiting requests are re-evaluated when a recovery window ends, not only on the next release. */
  private wakeAdmissionAt(at: number): void {
    // Requests that end during or after the stop also come here. Nobody would clear their timer, and it would read a closed database.
    if (this.stopped.signal.aborted) return;
    if (this.recoveryWake !== null && this.recoveryWakeAt <= at) return;
    if (this.recoveryWake !== null) clearTimeout(this.recoveryWake);
    this.recoveryWakeAt = at;
    this.recoveryWake = setTimeout(() => {
      this.recoveryWake = null;
      this.admissionLimitsChanged();
    }, Math.min(Math.max(0, at - this.options.now()) + 1, 2_147_483_647));
    this.recoveryWake.unref?.();
  }

  /**
   * Requests holding or waiting for a slot on the ordinary lane of this account, plus
   * requests already placed on it that have not reached the lane yet. Without the latter
   * a simultaneous burst would see one free account and pile onto it.
   */
  private accountLoad(accountId: string): number {
    return this.admission.reserved(accountId) + this.admission.waiting(accountId) + this.placements(accountId).length;
  }

  private placements(accountId: string): number[] {
    const now = this.options.now();
    const live = (this.placementsByAccount.get(accountId) ?? []).filter(expiresAt => expiresAt > now);
    if (live.length === 0) this.placementsByAccount.delete(accountId);
    else this.placementsByAccount.set(accountId, live);
    return live;
  }

  /** Bounded by its expiry even if a caller never reports reaching the lane. */
  private place(accountId: string): () => void {
    const expiresAt = this.options.now() + PLACEMENT_TTL_MS;
    this.placementsByAccount.set(accountId, [...this.placements(accountId), expiresAt]);
    let settled = false;
    return () => {
      if (settled) return;
      settled = true;
      const live = this.placementsByAccount.get(accountId);
      const index = live?.indexOf(expiresAt) ?? -1;
      if (live === undefined || index < 0) return;
      live.splice(index, 1);
      if (live.length === 0) this.placementsByAccount.delete(accountId);
    };
  }

  private requiresIpv4(provider:PoolProvider):boolean {const settings=this.options.getSettings();return settings.vpnOnlyProviders.includes(provider)||(settings.vpnGuardEnabled&&requiresGuardCheck(provider,false));}
  async assertNetworkAllowed(provider: PoolProvider, observeGuard?: (result:import("./vpn-policy.js").GuardObservation)=>void, remember = true, link?: (value:GuardLink)=>void): Promise<void> { await this.vpn.assert(provider,observeGuard,remember,link);if(this.requiresIpv4(provider)&&!this.options.fetchIpv4)throw new VpnRequiredError(provider); }

  private admissionRefusal(): PoolMaintenanceError | Error | undefined {
    if (this.options.maintenance?.status().lease) return new PoolMaintenanceError();
    if (!this.accepting) return new Error("Account Pooler is not accepting requests.");
  }

  async assertLoginAllowed(provider: PoolProvider): Promise<void> {
    const refusal = this.admissionRefusal();
    if (refusal) throw refusal;
    await this.assertNetworkAllowed(provider);
    const current = this.admissionRefusal();
    if (current) throw current;
  }

  private async acquireRoute(account:Account,sessionKey?:string|null):Promise<AccountRoute>{
    return this.options.accountRoute?.(account.id,sessionKey) ?? {assigned:false,profile:null,fetch:()=>undefined};
  }

  private reportEgress(error: EgressUnavailable, provider: PoolProvider, operation: EgressEvent["operation"],
    request: Pick<EgressEvent, "requestId" | "requestMs"> = {}): void {
    try { this.options.onEgressUnavailable?.({provider, operation, ...request, ...error.diagnostic}); }
    catch { /* Diagnostics cannot change the refusal. */ }
  }

  private accountFetch(account: Account, route: AccountRoute, beforeSend?: (send: () => Promise<Response>) => Promise<Response>, onStop: StopRule = 'at-once'): typeof fetch {
    const admit = route.assigned ? undefined : beforeSend;
    const observe = (send: () => Promise<Response>) =>
      this.catalogs.observe(account.id, admit ? admit(send) : send());
    return (input, init) => {
      const transport = route.fetch(this.requiresIpv4(account.provider), beforeSend);
      if (account.provider === "devin" && route.assigned && !transport) throw new EgressUnavailable('transport_missing', { phase: 'dispatch' });
      return this.networkFlights.fetch(account.provider, input, init, onStop,
        account.provider === 'codex' ? observe : admit, undefined, transport);
    };
  }

  private assertClientCredential(credential: string | null, scope?: ClientAccountScope): void {
    const tokens = this.options.hubTokens;
    if (scope ? !tokens.validatesAccountScope?.(credential, scope) : tokens.validatesCredential?.(credential) === false) {
      throw new ClientPolicyDenied();
    }
  }

  outboundFetch(provider: PoolProvider, accountFetch?:typeof fetch): typeof fetch {
    return (input,init)=>this.networkFlights.fetch(provider,input,init,'at-once',undefined,undefined,accountFetch);
  }

  /** For model requests to an external pool: a response that has started survives a plugin update. */
  relayFetch(provider: PoolProvider): typeof fetch {
    return (input,init)=>this.networkFlights.fetch(provider,input,init,'before-response');
  }

  admissionLimitsChanged(): void { this.admission.limitsChanged(); this.cursorControlAdmission.limitsChanged(); this.catalogAdmission.limitsChanged(); }
  async enforceNetworkPolicy():Promise<void>{await this.networkFlights.enforce();}
  cursorStreamProbe(threadId:string,requestId?:string){
    const interrupted=requestId===undefined?undefined:this.networkFlights.interruptCursorStream(requestId,threadId);
    return {streams:this.networkFlights.cursorStreams(threadId),...(interrupted===undefined?{}:{interrupted})};
  }

  async start(signal: AbortSignal): Promise<void> {
    this.affinityBindings = this.options.affinity.loadBindings(
      this.options.now() - AFFINITY_IDLE_TTL_MS,
      MAX_AFFINITY_BINDINGS,
    );
    this.activeAccounts = new Map([...this.options.affinity.loadActiveAccounts(), ...this.options.affinity.loadProjectActiveAccounts()]);
    this.pacingByAccount.clear();
    this.claudeStarts.clear();
    this.unknownResetProbes.clear();
    this.unknownResetProbeCooldownUntil.clear();
    this.stopped = new AbortController();
    this.refreshStop = new AbortController();
    this.networkFlights.start();
    this.accepting = true;
    this.stopping = null;
    const stop = () => { void this.stop(); };
    signal.addEventListener("abort", stop, { once: true });
    try {
      if (signal.aborted) stop();
      while (!signal.aborted) {
        await this.refreshUsage();
        await waitForDelay(USAGE_SCHEDULER_TICK_MS, signal);
      }
    } finally {
      signal.removeEventListener("abort", stop);
      await this.stop();
    }
  }

  async authenticate(
    request: Request,
    adapter?: ProviderAdapter,
  ): Promise<string | null> {
    return this.options.hubTokens.authenticate(this.requestToken(request, adapter));
  }

  requestToken(request: Request, adapter?: ProviderAdapter): string | null {
    return request.headers.get(POOL_TOKEN_HEADER) ??
      readBearer(request.headers.get("authorization")) ?? adapter?.inboundToken?.(request.headers) ?? null;
  }

  async importAccount(
    provider: PoolProvider,
  ): Promise<ImportedProviderAccount> {
    return this.adapter(provider).importAccount();
  }

  observations(limit=100) { return this.options.journal?.snapshot(limit) ?? { unavailable:true }; }
  trafficDiagnostics(from:number,to:number){return this.options.journal?.historySummary(from,to)??{unavailable:true as const};}
  /** Token counts of Codex answers, with the machines and keys behind the hashes of this page. */
  async codexUsage(offset = 0, limit = 100) {
    const usage = this.options.journal?.codexUsage(offset,limit);
    if (!usage) return { unavailable:true as const };
    const shown = new Set([...usage.rows, ...usage.day.clients].map(row => row.clientHash));
    const clients = (await this.options.hubTokens.list()).map(({hostId}) => ({clientHash:clientHash(hostId),hostId})).filter(row => shown.has(row.clientHash));
    return { ...usage, clients };
  }
  codexClientDay(hostId: string) {
    const row = this.options.journal?.codexUsageDay().clients.find(row => row.clientHash === clientHash(hostId));
    return row ? dayFigures(row) : { responses:0, withUsage:0, cachedShare:null, averageInputTokens:null };
  }
  trafficHistory(offset = 0, limit = 100) { return this.options.journal?.historySnapshot(offset,limit) ?? { unavailable:true as const }; }
  private observe(trace: Trace, fields: Partial<Observation>): void {
    try {
      this.options.journal?.record({ ...trace, at:this.options.now(), attempt:0, event:'request', accountId:null,
        status:null,durationMs:null,inFlight:this.inFlightCount(),accountInFlight:fields.accountId?(this.inFlightByAccount.get(fields.accountId)??0):0,retryAfterMs:null,retryAfterSupplied:null,
        quotaEvidence:null,holdSource:null,heldUntil:null,outcome:null,failover:null,errorClass:null,...fields });
    } catch { /* Observability must not alter requests or streams. */ }
  }
  handle(request: Request, provider: PoolProvider): Promise<Response> { return this.serve(request, provider); }

  /** `refreshes` marks a catalog read without a caller, for the memory of this account only. */
  private async serve(request: Request, provider: PoolProvider, refreshes?: string): Promise<Response> {
    if (provider !== 'codex' || request.method !== 'GET' ||
        !['/v1/models', this.options.route + '/v1/models'].includes(new URL(request.url).pathname))
      return this.handleRequest(request, provider);
    const trace = new CatalogTrace(this.options.now(), gatewayLabel(request.headers), refreshes);
    const stopWatching = trace.watchLoop();
    // Bound the reader from HTTP entry, including credential lookup and the
    // first Guard read. Other readers may still own the shared transport.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), CATALOG_TIMEOUT_MS);
    const signal = AbortSignal.any([request.signal, deadline.signal]);
    let opening: Promise<Response> | undefined;
    let status = 500;
    try {
      signal.throwIfAborted();
      opening = this.handleRequest(new Request(request, {signal}), provider, trace);
      const response = await abortable(opening, signal);
      // A stalled event loop can resume a promise before its timer runs.
      if (this.options.now() >= trace.arrival + CATALOG_TIMEOUT_MS) deadline.abort();
      signal.throwIfAborted();
      status = response.status;
      if (status === 403) trace.refused(response.headers.get('x-bb-pool-error'));
      return response;
    } catch (error) {
      if (!signal.aborted) throw error;
      void opening?.then(r => r.body?.cancel(), () => {}).catch(() => {});
      if (!deadline.signal.aborted) {
        status = 499;
        return this.errorResponse(this.adapter(provider), request, status, 'Account Pooler request was canceled.',
          {'x-bb-pool-error': 'POOL_REQUEST_CANCELED'});
      }
      trace.failure = 'timeout';
      status = 503;
      return this.errorResponse(this.adapter(provider), request, status, 'Model catalog deadline exceeded.',
        {'x-bb-pool-error': 'POOL_QUEUE_TIMEOUT', 'retry-after': '1'});
    } finally {
      clearTimeout(timer);
      stopWatching();
      try {
        const event = trace.finish(status);
        try { this.options.onCatalog?.(event); }
        finally { this.options.onCatalogTiming?.(trace.timeline(status)); }
      } catch { /* Diagnostics are optional. */ }
    }
  }

  private async handleRequest(request: Request, provider: PoolProvider, catalogTrace?: CatalogTrace): Promise<Response> {
    const maintenanceSignal = this.options.maintenance?.signal;
    const adapter = this.adapter(provider);
    const token = this.requestToken(request, adapter);
    const context = this.options.hubTokens.authenticateContext
      ? await this.options.hubTokens.authenticateContext(token)
      : { hostId: await this.authenticate(request, adapter), projectId: await this.options.hubTokens.projectForToken?.(token) ?? null };
    if (context === null || context.hostId === null) {
      return this.errorResponse(adapter, request, 401, "Invalid Account Pooler bearer token.");
    }
    let { projectId } = context;
    let recheckPlugin: (() => Promise<void>) | undefined;
    if (isPluginPrincipal(context.hostId)) {
      const principal = context.hostId;
      const plugin = await this.admitPlugin(adapter, request, principal);
      if (plugin instanceof Response) return plugin;
      ({ projectId } = plugin);
      recheckPlugin = async () => {
        const now = await this.admitPlugin(adapter, request, principal);
        if (now instanceof Response) throw new AccessWithdrawn(now);
        if (now.projectId !== projectId) throw new AccessWithdrawn(this.errorResponse(adapter, request, 503,
          "Проект плагина изменился во время обработки запроса, повторите запрос / The project of the plugin changed while the request was being routed; retry the request.",
          {"x-bb-pool-error":"POOL_PLUGIN_PROJECT_CHANGED","retry-after":"1"}));
      };
    }
    const { signal: admissionSignal, release: admissionOver } = linkSignals(request.signal, this.stopped.signal, maintenanceSignal);
    const maintenanceRefusal = () => this.errorResponse(adapter, request, 503,
      "Account Pooler is paused for maintenance.", {"x-bb-pool-error":"POOL_MAINTENANCE","retry-after":"30"});
    try {
      for (let held = this.options.maintenance?.waitForUpgrade(admissionSignal); held; held = this.options.maintenance?.waitForUpgrade(admissionSignal)) {
        await held;
      }
    } catch (error) {
      if (error instanceof PoolMaintenanceError) return maintenanceRefusal();
      if (!admissionSignal.aborted) throw error;
    } finally { admissionOver(); }
    if (request.signal.aborted)
      return this.errorResponse(adapter, request, 499, "Account Pooler request was canceled.", {"x-bb-pool-error":"POOL_REQUEST_CANCELED"});
    if (maintenanceSignal?.aborted || this.options.maintenance?.status().lease) return maintenanceRefusal();
    if (!this.accepting)
      return this.errorResponse(adapter, request,
        503,
        "Account Pooler is not accepting requests.",
        {"x-bb-pool-error":"POOL_SHUTTING_DOWN","retry-after":"1"},
      );
    const client = this.admitClient(adapter, request, token);
    if (client instanceof Response) return client;
    this.admittedModelRequests++;
    const rule = isExternalClient(context.hostId) ? profileRule(provider, request) : null;
    const forward = async (body: Uint8Array, entry?: Promise<void>) => {
      if (rule === "refuse") return this.errorResponse(adapter, request, 404,
        "Этот метод относится к аккаунту провайдера и с ключом пула не работает / This method belongs to the account at the provider and does not work with a pool key.",
        {"x-bb-pool-error":"POOL_ACCOUNT_METHOD"});
      const response = await this.forward(request, body, adapter, context.hostId!, projectId, "threadId" in context ? context.threadId ?? null : null, "purpose" in context ? context.purpose : undefined, maintenanceSignal, "accountScope" in context ? context.accountScope : undefined, token, false, catalogTrace, client, entry, recheckPlugin);
      if (rule === null || response.headers.has("x-bb-pool-error")) return response;
      const retryAfter = response.headers.get("retry-after");
      return await anonymousAnswer(rule, response) ?? this.errorResponse(adapter, request, response.ok ? 502 : response.status,
        "Провайдер не дал сведений об аккаунте / The provider gave no account details.", {"x-bb-pool-error":"POOL_ACCOUNT_DETAILS",
          ...(retryAfter === null ? {} : {"retry-after":retryAfter})});
    };
    const place = this.largeRequests.open(context.hostId);
    let delivering = false;
    let large = false;
    const readBody = () => readRequestBody(request.body as AsyncIterable<Uint8Array> | null, request.headers.get("content-length"),
      bytes => { place.take(bytes); large = true; });
    try {
      try {
        if (catalogTrace) return await this.rememberedCatalog(request, adapter, context as ClientContext, token, catalogTrace) ??
          await this.serveCatalog(request, provider, catalogTrace, async entry => {
            return await forward(await readBody(), entry);
          });
        await this.assertNetworkAllowed(provider);
      }
      catch (error) {
        if (error instanceof VpnRequiredError) return this.errorResponse(adapter, request, 503, error.message, { 'x-bb-pool-error': error.code, 'retry-after': '10' });
        throw error;
      }
      const body = await readBody();
      // No attempt is left that could send the body again.
      const response = await forward(body).finally(() => releaseBody(body.buffer));
      if (!large) return response;
      // The place stays taken for as long as the answer is on its way.
      delivering = true;
      return releaseAfter(response, request.signal, place.release);
    } catch (error) {
      if (error instanceof LargeRequestsBusy) return this.errorResponse(adapter, request, 503,
        "Сейчас передаётся слишком много больших запросов, повторите чуть позже / Too many large requests are on their way, try again shortly.",
        {"x-bb-pool-error":"POOL_LARGE_REQUESTS_BUSY","retry-after":"10"});
      if (error instanceof UnreadableBody) return this.errorResponse(adapter, request, 415,
        "Pooler не может распаковать запрос и проверить правила для модели / Pooler cannot unpack the request to check the rules for its model.",
        {"x-bb-pool-error":"POOL_BODY_CODING"});
      if (error instanceof RequestTooComplex) return this.errorResponse(adapter, request, 413,
        `Запрос слишком сложный: в нём больше ${MAX_REQUEST_VALUES} значений JSON, больше ${MAX_REQUEST_DEPTH} уровней вложенности или имя поля от 16 КБ, либо его чтение заняло слишком много времени / The request is too complex: it has more than ${MAX_REQUEST_VALUES} JSON values, more than ${MAX_REQUEST_DEPTH} levels or a field name of 16 KB, or reading it took too long.`,
        {"x-bb-pool-error":"POOL_REQUEST_TOO_COMPLEX"});
      if (!(error instanceof RequestTooLarge)) throw error;
      const limit = MAX_REQUEST_BYTES / 1024 / 1024;
      return this.errorResponse(adapter, request, 413,
        `Запрос больше ${limit} МиБ, Pooler его не принимает / The request is larger than ${limit} MiB, the most that Pooler takes.`,
        {"x-bb-pool-error":"POOL_REQUEST_TOO_LARGE"});
    } finally {
      if (!delivering) place.release();
      this.admittedModelRequests--;
      // An answer that is still being delivered keeps its own hold on the slot.
      client?.lease?.release();
    }
  }

  /**
   * A plugin of BB has the providers it can ask a route for, and only while it is on and the provider is open.
   * Its project is the one the owner gave it. Asked when a request arrives and again when it leaves for the
   * provider: it may have waited for minutes in between.
   */
  private async admitPlugin(adapter: ProviderAdapter, request: Request, principal: string): Promise<{ projectId: string | null } | Response> {
    if (!servesPlugins(adapter.provider)) return this.errorResponse(adapter, request, 403,
      "Плагинам BB доступны только Claude и Codex / Plugins of BB can use only Claude and Codex.", {"x-bb-pool-error":"POOL_ACCESS_DENIED"});
    try {
      const plugin = await this.options.admitPlugin?.(principal, adapter.provider);
      if (plugin?.closed) return this.errorResponse(adapter, request, 503, plugin.closed === "external-pool"
        ? `${adapter.upstreamName} здесь обслуживает внешний пул, плагинам BB он недоступен / ${adapter.upstreamName} is served by an external pool here, which plugins of BB cannot use.`
        : `Маршрутизация ${adapter.upstreamName} через пул выключена / Routing of ${adapter.upstreamName} through the pool is off.`,
        {"x-bb-pool-error":"POOL_ROUTING_DISABLED"});
      if (plugin) return plugin;
    } catch (error) {
      if (!(error instanceof PluginCheckUnavailable)) throw error;
      return this.errorResponse(adapter, request, 503, "BB не ответил о плагине и его проекте, повторите чуть позже / BB did not answer about the plugin and its project, try again shortly.",
        {"x-bb-pool-error":"POOL_PLUGIN_CHECK","retry-after":"5"});
    }
    return this.errorResponse(adapter, request, 401, "Invalid Account Pooler bearer token.");
  }

  /**
   * Answers a client with an issued key from the catalog that the provider last gave the account it
   * would use now. Nothing leaves the server, so neither Guard nor the exit is asked. Every check of
   * the key and the account still holds. Null: the request takes the ordinary way, which also words
   * any refusal.
   */
  private async rememberedCatalog(request: Request, adapter: ProviderAdapter, context: ClientContext, credential: string | null, trace: CatalogTrace): Promise<Response | null> {
    const memory = this.options.catalogMemory;
    if (!memory || trace.refreshes !== undefined || !isExternalClient(context.hostId)) return null;
    try {
      const { hostId, projectId, purpose, accountScope } = context;
      const { signal } = request;
      const { family, affinityId } = adapter.parseRequest(new Uint8Array(), request.headers, request);
      // A conversation has its own account and exit. Only the ordinary way may look them up.
      if (affinityId !== null) return null;
      const kindFor = (account: Account) => catalogKind(this.upstreamUrl(adapter, request), request.headers,
        sharedReadHeaders(adapter.requestHeaders(request.headers, account, KIND_SECRET)));
      const tokens = this.options.hubTokens;
      const issuance = tokens.catalogRevision?.(credential);
      const quotaException = () => accountScope !== undefined && tokens.allowsQuotaException?.(credential, accountScope) === true;
      const accounts = (await this.options.accounts.list()).filter(account =>
        account.provider === adapter.provider && account.codexAccountId !== undefined && inClientScope(account.id, accountScope));
      if (!accounts.some(account => memory.knows(kindFor(account)))) return null;
      trace.mark('routing');
      trace.scope = projectId === null ? 'host' : 'project';
      const selected = await this.select(adapter.provider, new Set(accounts.map(account => account.id)), new Set(), family, null, null, null,
        { binding: null, active: null, pinnedAccountId: null }, projectId, signal, purpose, false, null,
        accountScope ? affinityHostOf(hostId, projectId, purpose, accountScope) : undefined, null, [], quotaException, false, true);
      if (selected === null) return null;
      const { account } = selected;
      const route = await this.acquireRoute(account);
      if (route.assigned !== (route.profile !== null) || (route.assigned && !route.assertCurrent)) return null;
      const kind = kindFor(account);
      const key = memoryKey(account, kind, route);
      let entry = memory.find(key);
      if (!entry) return null;
      if (memory.ageOf(entry) >= MEMORY_REFRESH_MS) {
        const refresh = () => memory.refresh(account.id, key, () => this.refreshCatalog(request, account.id));
        let flight = refresh();
        if (memory.ageOf(entry) >= MEMORY_FRESH_MS) {
          trace.mark('shared');
          while (flight) {
            const spare = trace.arrival + MEMORY_WAIT_MS - this.options.now();
            const ended = spare > 0 && await inTime(flight.done.then(() => true), spare, signal);
            // A refresh for another kind of request went first. Ours follows it if there is time.
            if (!ended || flight.key === key) break;
            flight = refresh();
          }
          signal.throwIfAborted();
          entry = memory.find(key);
          if (!entry) return null;
        }
      }
      const { value } = entry;
      trace.mark('delivery');
      const response = await this.catalogs.render(value,
        { gzip: acceptsCatalogGzip(request.headers), plain: acceptsPlainCatalog(request.headers), background: false }, signal, trace);
      const { value: current } = await this.options.accounts.withSnapshot(rows => {
        signal.throwIfAborted();
        this.assertClientCredential(credential, accountScope);
        const latest = rows.find(row => row.id === account.id);
        if (!this.modelAdmissionOpen() || this.stopped.signal.aborted || issuance === undefined || issuance !== tokens.catalogRevision?.(credential) ||
            !latest || !clientRouteBound(route, accountScope) || memoryKey(latest, kindFor(latest), route) !== key) return false;
        route.assertCurrent?.();
        return this.eligibleEntries(adapter.provider, projectId, rows.filter(row => inClientScope(row.id, accountScope)), family,
          this.options.now(), purpose, false, quotaException()).eligible.some(row => row.account.id === account.id) && memory.use(key, entry!);
      });
      if (!current) return null;
      trace.ageMs = memory.ageOf(entry);
      trace.cache = trace.ageMs < MEMORY_FRESH_MS ? 'memory' : 'stale';
      return this.catalogResponse(adapter, request, response, trace);
    } catch (error) {
      if (request.signal.aborted) throw error;
      return null;
    }
  }

  /** One read on behalf of the client that found the memory old, with all the checks of an ordinary one. */
  private async refreshCatalog(request: Request, accountId: string): Promise<void> {
    const headers = new Headers(request.headers);
    // Nobody reads this response, and the label belongs to the request of the client.
    headers.delete('accept-encoding');
    headers.delete('x-request-id');
    const response = await this.serve(new Request(request.url, { headers }), 'codex', accountId);
    void response.body?.cancel().catch(() => undefined);
    // A refusal of the provider has already erased it. An unanswered Guard check is not a refusal.
    const code = response.headers.get('x-bb-pool-error');
    if (code === 'VPN_REQUIRED' || code === 'VPN_GUARD_BLOCKED') this.options.catalogMemory?.forget(accountId);
  }

  /** The last step of a catalog: the coding that was chosen, or the refusal to encode it. */
  private catalogResponse(adapter: ProviderAdapter, request: Request, outgoing: Response, trace: CatalogTrace): Response {
    if (trace.gzip && outgoing.status === 200) outgoing.headers.set('content-encoding', 'gzip');
    // Only CodexModels sets this. It copies no such header from upstream.
    return outgoing.headers.has('x-bb-pool-error') ? this.errorResponse(adapter, request, outgoing.status,
      'The model catalog is not available in a content coding this request accepts.', outgoing.headers) : outgoing;
  }

  /**
   * Local preparation of a catalog runs while its entry Guard check is pending. Nothing leaves
   * the server meanwhile: every dispatch waits for this check and for one that finishes at the
   * dispatch itself. A refusal on entry also replaces any other local answer.
   */
  private async serveCatalog(request: Request, provider: PoolProvider, trace: CatalogTrace,
    prepare: (entry: Promise<void>) => Promise<Response>): Promise<Response> {
    const {link, observe} = trace.guard('entry');
    const entry = this.assertNetworkAllowed(provider, observe, true, link);
    entry.catch(() => undefined);
    let response: Response | undefined;
    try {
      response = await prepare(entry);
      // Guard reads can be shared with inference. Detach this reader only.
      await abortable(entry, request.signal);
      return response;
    } catch (error) {
      void response?.body?.cancel().catch(() => undefined);
      await abortable(entry, request.signal);
      throw error;
    }
  }

  /** Apply the limits of an issued client to its model requests. Its catalogs and control calls have none. */
  private admitClient(adapter: ProviderAdapter, request: Request, credential: string | null): ClientAdmission | Response | undefined {
    const policy = this.options.hubTokens.clientPolicy?.(credential);
    if (policy === undefined || !isModelRequest(request, adapter.provider)) return undefined;
    const { hostId, limits } = policy;
    const lease = limits !== null && this.options.clientUsage ? this.options.clientUsage.admit(hostId, limits)
      : isLimitedClient(policy) ? { reason: "policy_unreadable" as const } : undefined;
    if (lease && "reason" in lease) return this.clientLimitResponse(adapter, request, hostId, lease);
    const reserved = limits !== null && (limits.minAccountRemaining5hPercent !== null || limits.minAccountRemainingWeeklyPercent !== null);
    return { hostId, lease, reserve: reserved ? this.clientReserve(credential) : undefined };
  }

  /** Reads the limits and the quota anew on every call: both can change while a request waits. */
  private clientReserve(credential: string | null): ClientReserve {
    return (account, quota, family, now) => {
      const policy = this.options.hubTokens.clientPolicy?.(credential);
      // A key that was revoked meanwhile has no policy. The credential check refuses it.
      if (policy === undefined) return null;
      return policy.limits === null ? "policy_unreadable" : reserveRefusal(policy.limits,
        [...savedReadings(account.provider, quota), ...this.options.quotas.remaining(account.id)], quota, family, now);
    };
  }

  /** The reason goes to the log. The client learns only which kind of limit it has reached. */
  private clientLimitResponse(adapter: ProviderAdapter, request: Request, hostId: string, { reason, retryAfterSeconds }: ClientLimitRefusal): Response {
    try { this.options.onClientLimit?.({ hostId, provider: adapter.provider, reason }); }
    catch { /* Diagnostics cannot change the refusal. */ }
    const [status, code, message] = CLIENT_REFUSALS[reason];
    return this.errorResponse(adapter, request, status, message,
      { "x-bb-pool-error": code, ...(retryAfterSeconds === undefined ? {} : { "retry-after": String(retryAfterSeconds) }) });
  }

  threadObservation(provider:PoolProvider,hostId:string,threadId:string,projectId:string|null):AccountBinding|null {
    return this.options.affinity.observation(JSON.stringify(['thread',provider,hostId,projectId,threadId]));
  }

  sessionObservation(provider: PoolProvider, hostId: string, sessionId: string, projectId: string | null = null): AccountBinding | null {
    return this.options.affinity.observation(JSON.stringify([provider, projectId === null ? hostId : JSON.stringify([hostId, projectId]), `session:${sessionId}`]));
  }

  async assertUsageAllowed(account: Pick<Account, "provider" | "id">): Promise<void> {
    try {
      await this.assertNetworkAllowed(account.provider);
    } catch (error) {
      this.usagePreflightFailed(account, error);
      throw error;
    }
  }

  private usagePreflightFailed(account: Pick<Account, "provider" | "id">, error: unknown) {
    if (account.provider !== "devin") return;
    invalidateDevinUsage(this.options.quotas, account.id);
    this.quotaFailed(account, error);
  }

  /** How the last quota check of an account ended. Nothing is returned after a successful one. */
  quotaCheck(accountId: string): QuotaCheck | undefined {
    const quotaCollection = this.quotaCollection.get(accountId);
    if (quotaCollection === undefined) return undefined;
    const quotaFailure = this.quotaFailures.get(accountId);
    const quotaFailedSince = this.quotaFailedSince.get(accountId);
    return { quotaCollection, ...(quotaFailure && { quotaFailure }), ...(quotaFailedSince !== undefined && { quotaFailedSince }) };
  }

  /** A failure that follows a failure continues it, even when the reason is another one. */
  private setQuotaCollection(accountId: string, state: "observed" | "error" | "no-data") {
    if (state === "observed") this.quotaCollection.delete(accountId);
    else this.quotaCollection.set(accountId, state);
    if (state !== "error") this.quotaFailedSince.delete(accountId);
    else if (!this.quotaFailedSince.has(accountId)) this.quotaFailedSince.set(accountId, this.options.now());
  }

  private quotaFailed(account: Pick<Account, "provider" | "id">, error: unknown) {
    this.setQuotaCollection(account.id, "error");
    const failure = quotaFailure(error);
    const before = this.quotaFailures.get(account.id);
    if (failure) this.quotaFailures.set(account.id, failure);
    else this.quotaFailures.delete(account.id);
    // Guard and exit refusals have log lines of their own.
    if (!(error instanceof QuotaRequestError) || isDeepStrictEqual(before, failure)) return;
    try { this.options.onQuotaFailure?.({ provider: account.provider, ...error.failure }); }
    catch { /* Diagnostics cannot change the check. */ }
  }

  private quotaCollected(accountId: string, state: "observed" | "error" | "no-data") {
    this.quotaFailures.delete(accountId);
    this.setQuotaCollection(accountId, state);
  }

  async refreshUsage(accountId?: string, force = false, reportErrors = false): Promise<void> {
    if(this.options.maintenance?.status().lease){if(reportErrors)this.options.maintenance.assertAllowed();return;}
    const allAccounts = await this.options.accounts.list();
    const ids = new Set(allAccounts.map(account => account.id));
    for (const id of this.quotaCollection.keys()) {
      if (!ids.has(id)) this.quotaCollected(id, "observed");
    }
    const accounts = allAccounts.filter(
      (account) =>
        // Left by a sign-in of earlier versions: Pooler has no way to Google of its own any more.
        account.provider!=='agy'&&
        (account.enabled || (force && accountId !== undefined)) &&
        (account.kind === "oauth" ||
          this.adapter(account.provider).refreshesApiKeyUsage === true) &&
        (accountId === undefined || account.id === accountId),
    );
    const background = accountId === undefined && !force && !reportErrors;
    await Promise.all(
      accounts.map((account) => this.refreshAccountUsage(account, force, background && account.provider === "cursor")
        .catch((error: unknown) => {
          if (account.provider === "codex") this.options.codexResetSignals?.usage(account, "", null);
          if (reportErrors) throw error;
        })),
    );
  }

  async replaceAccountAuthorization<T>(
    accountId: string,
    write: () => Promise<T>,
  ): Promise<T> {
    // Finish quota checks using the old authorization before replacing it, so
    // their late refusal cannot mark the newly authorized account as broken.
    await this.usageRefreshes.get(accountId)?.catch(() => undefined);
    const previous = this.refreshes.get(accountId);
    let result: T;
    let failure: unknown;
    let failed = false;
    const flight: Extract<SecretFlight, { kind: "refresh" }> = {
      kind: "refresh",
      use: { kind: "normal" },
      result: Promise.resolve().then(async () => {
        if (previous) await previous.result.catch(() => undefined);
        try {
          result = await write();
        } catch (error) {
          failed = true;
          failure = error;
        }
        return this.options.accounts.readSecret(accountId).catch(error => {
          if (failed) throw failure;
          throw error;
        });
      }),
    };
    this.refreshes.set(accountId, flight);
    try {
      await flight.result;
      if (failed) throw failure;
      return result!;
    } finally {
      if (this.refreshes.get(accountId) === flight)
        this.refreshes.delete(accountId);
    }
  }

  private async refreshAccountUsage(
    account: Account,
    force: boolean,
    backgroundCursor: boolean,
  ): Promise<void> {
    const adapter = this.adapter(account.provider);
    const interval = usageRefreshInterval(account.provider);
    if (backgroundCursor && this.stopped.signal.aborted) return;
    if (!force) {
      if (!adapter.refreshesUsageWhileBusy && (this.inFlightByAccount.get(account.id) ?? 0) > 0) return;
      const last = this.lastUsageRefreshAt.get(account.id);
      if (last !== undefined && this.options.now() - last < interval) return;
      const running = this.usageRefreshes.get(account.id);
      if (running !== undefined) return running;
    }
    // Register the background flight before its first Guard read, including the retry delay.
    let route: AccountRoute;
    let beforeSend: Parameters<AccountRoute["fetch"]>[1];
    const stop = this.stopped.signal;
    const cursorPolicy = () => {
      const settings = this.options.getSettings();
      return JSON.stringify([settings.vpnGuardEnabled, settings.vpnOnlyProviders.includes("cursor"), settings.vpnStatusFile]);
    };
    const policy = backgroundCursor ? cursorPolicy() : undefined;
    if (!backgroundCursor) {
      await this.assertUsageAllowed(account);
      route = await this.acquireRoute(account).catch(error => {
        this.usagePreflightFailed(account, error);
        throw error;
      });
    }
    if (!adapter.refreshesUsageWhileBusy && (this.inFlightByAccount.get(account.id) ?? 0) > 0) {
      if (force) throw new Error("Аккаунт занят запросом. Повторите обновление квот после его завершения.");
      return;
    }
    const now = this.options.now();
    const last = this.lastUsageRefreshAt.get(account.id);
    if (!force && last !== undefined && now - last < interval) return;
    const running = this.usageRefreshes.get(account.id);
    if (running !== undefined) return running;
    this.lastUsageRefreshAt.set(account.id, now);
    let usageSecret: AccountSecret | undefined;
    const previousObservation = this.options.quotas.get(account.id).observedAt;
    const superseded = () => {
      if (!backgroundCursor) return false;
      const quota = this.options.quotas.get(account.id);
      return quota.providerBudgetEvidence !== undefined && quota.observedAt !== previousObservation;
    };
    const refresh = adapter
      .refreshUsage({
        ...(backgroundCursor && { cursorBackground: {
          signal: stop,
          check: () => stop.aborted || this.options.maintenance?.status().lease ? "stopped"
            : cursorPolicy() !== policy ? "policy" : undefined,
          guard: () => this.assertNetworkAllowed("cursor"),
          route: async admit => {
            const next = await this.acquireRoute(account);
            route?.assertCurrent?.();
            if (route && (route.assigned !== next.assigned || route.profile?.id !== next.profile?.id ||
                route.profile?.version !== next.profile?.version)) throw new EgressUnavailable('binding_changed', { phase: 'quota' });
            route = next;
            beforeSend = send => admit(() => {
              route.assertCurrent?.();
              return send();
            });
          },
          wait: () => waitForDelay(250, stop),
          report: event => this.options.onCursorQuota?.(event),
        } }),
        account,
        ...(account.provider === "codex" && this.options.codexResetSignals && { observeCodexUsage: (quota: AccountQuota | null) => {
          try {
            route.assertCurrent?.();
            const profile = route.profile;
            this.options.codexResetSignals?.usage(account, profile ? JSON.stringify([profile.id, profile.version]) : "", quota);
          } catch { this.options.codexResetSignals?.usage(account, "", null); }
        } }),
        freshSecret: async (rejectedAccessToken) => {
          const secret = await this.freshSecret(account, adapter, rejectedAccessToken === undefined
            ? { kind: "normal" }
            : { kind: "rejected", accessToken: rejectedAccessToken }, route, beforeSend);
          usageSecret = secret;
          return secret;
        },
        accounts: this.options.accounts,
        quotas: this.options.quotas,
        // A stop ends this request at once: see StopRule.
        fetch: (input, init) => this.accountFetch(account, route, beforeSend)(input, init),
        now: this.options.now,
      })
      .then(result => {
        const quota = this.options.quotas.get(account.id);
        const state = result ?? (quota.providerBudgetEvidence || quota.observedAt !== previousObservation ? "observed" : "no-data");
        if (state === "observed" || !superseded()) this.quotaCollected(account.id, state);
      })
      .catch(async error => {
        if (!superseded()) this.quotaFailed(account, error);
        if (error instanceof EgressUnavailable) this.reportEgress(error, account.provider, 'usage');
        if (error instanceof AccountAuthorizationRequiredError) {
          const rejected = this.authorizationFailures.get(error) ?? usageSecret;
          const marked = rejected === undefined ? false : await this.markAuthError(account, rejected, error.accountMessage, this.stopped.signal);
          if (!marked) throw new TransientOAuthRefreshError("Авторизация изменилась во время проверки квот. Повторите проверку / Authorization changed while checking quotas; retry.", 0);
          this.options.onAccountsChanged();
          throw new Error(error.accountMessage);
        }
        throw error;
      })
      .then(async () => { await this.settleDrain(account); })
      .finally(() => this.usageRefreshes.delete(account.id));
    this.usageRefreshes.set(account.id, refresh);
    return refresh;
  }

  stop(): Promise<void> {
    this.stopping ??= this.handOver();
    return this.stopping;
  }

  /**
   * BB starts the next version only after this one has stopped, so stop at once: requests without
   * a response get a 503 that clients repeat, and open responses finish on their own.
   */
  private async handOver(): Promise<void> {
    if (this.recoveryWake !== null) { clearTimeout(this.recoveryWake); this.recoveryWake = null; }
    this.accepting = false;
    this.stopped.abort(new Error("Account Pooler stopped accepting requests."));
    this.networkFlights.stop();
    // A provider may already have replaced the token. Its answer has to reach the disk first.
    const refreshes = [...this.refreshes.values()].map(flight => flight.result);
    if (refreshes.length === 0) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    // A refresh can also be waiting for the Guard, which this signal does not interrupt.
    const deadline = new Promise<void>(resolve => {
      timeout = setTimeout(() => { this.refreshStop.abort(new Error("Account Pooler stopped.")); resolve(); }, this.options.refreshStopMs);
    });
    await Promise.race([Promise.allSettled(refreshes), deadline]);
    clearTimeout(timeout);
  }

  private drainExhausted(account: Account): boolean {
    if (!account.drainOnce) return false;
    const quota = this.options.quotas.get(account.id);
    return (["fable", "sonnet", "opus", "haiku", "other"] as const)
      .some(family => isQuotaExhausted(quota, family, 1, this.options.now()));
  }

  private async settleDrain(account: Account, rejected = false): Promise<Account> {
    if (!account.drainOnce || (!rejected && !this.drainExhausted(account))) return account;
    const updated = await this.options.accounts.finishDrain(account);
    this.options.onAccountsChanged();
    return updated ?? account;
  }

  private async routingAccounts(): Promise<Account[]> {
    return Promise.all((await this.options.accounts.list()).map((account) => this.settleDrain(account)));
  }

  async providerReadiness(provider: PoolProvider, projectId: string | null): Promise<ProviderReadiness> {
    let now = this.options.now();
    const result = (reason: ProviderReadiness["reason"]): ProviderReadiness => ({provider, projectId, checkedAt: now, ready: reason === "ready", reason});
    if (!this.modelAdmissionOpen()) return result("paused");
    const accounts = await this.options.accounts.list();
    now = this.options.now();
    if (!accounts.some(account => account.provider === provider && account.enabled)) return result("no-enabled-account");
    const inspectable = accounts.filter(account => !this.drainExhausted(account));
    const eligible = this.eligibleEntries(provider, projectId, inspectable, "other", now).eligible;
    if (eligible.length === 0) return result("no-selectable-account");
    const ready = eligible.filter(({quota}) => quota.heldUntil === null || quota.heldUntil <= now);
    if (ready.length === 0) return result("cooldown");
    try { await this.assertNetworkAllowed(provider); } catch { return result("network-unavailable"); }
    for (const {account} of ready) {
      try { await this.options.accounts.readSecret(account.id); return result("ready"); } catch { continue; }
    }
    return result("credential-unavailable");
  }

  async status(): Promise<Omit<PoolStatus, "routing">> {
    const settings = this.options.getSettings();
    const vpnEvidence=await this.vpn.evidence();
    const vpnState=vpnEvidence.state;
    const providers = [...new Set<PoolProvider>(["codex","claude","cursor","devin","opencode-go",...providerSchema.options])];
    const decisions=await Promise.all(providers.map(async provider=>{
      try {await this.assertNetworkAllowed(provider);return null;} catch {return provider;}
    }));
    const blockedProviders=decisions.filter((provider):provider is Exclude<typeof provider,null>=>provider!==null);
    const accounts = (await this.routingAccounts()).sort(
      (left, right) => left.priority - right.priority,
    );
    const hosts = await this.options.hubTokens.list();
    const now = this.options.now();
    const workWeek = {
      restDays: settings.restDays,
      offsetMinutes: -new Date(now).getTimezoneOffset(),
    };
    const drainMs = settings.reserveDrainHours * 60 * 60 * 1_000;
    const eligibleIds = new Set<string>();
    for (const provider of providerSchema.options) {
      const entries = accounts
        .filter(
          (account) => account.provider === provider && account.enabled && !account.draft && (account.drainOnce || scheduleAllows(account.policy, now)),
        )
        .map((account) => ({
          account,
          quota: this.options.quotas.get(account.id),
        }))
        .filter(({ quota }) => quota.error === null)
        .filter(
          ({ account, quota }) =>
            !isSharedQuotaExhausted(quota, policyThresholds(account, settings, quota, now), now),
        );
      const members = entries.map(entry => ({ ...entry, account: budgetAccount(entry.account, settings) }));
      for (const entry of gateMembership(members, now, drainMs, workWeek))
        eligibleIds.add(entry.account.id);
    }
    const keys = this.options.hubTokens.teamKeyThresholds?.() ?? [];
    const teamKeys = (account: Account) => {
      const mine = scopedProvider(account.provider)
        ? keys.filter(key => key.accountIds.includes(account.id) && projectTier(account, key.projectId) !== null) : [];
      const unaffected = mine.filter(key => !key.limited);
      return mine.length === 0 ? undefined
        : { unaffected: unaffected.length, withReserve: unaffected.filter(key => key.ownReserve).length, limited: mine.length - unaffected.length };
    };
    const activeFor = (provider: PoolProvider) => this.activeAccounts.get(provider)?.accountId ??
      [...this.activeAccounts].filter(([key]) => key.startsWith(`${provider}:`)).at(-1)?.[1].accountId ?? null;
    const day = this.options.journal?.codexUsageDay();
    const customUpstreams = this.options.upstreamHosts.custom(settings);
    return {
      route: this.options.route,
      ...(customUpstreams.length ? { customUpstreams } : {}),
      vpn: { state: vpnState, blockedProviders,guardEnabled:settings.vpnGuardEnabled,assurance:vpnEvidence.assurance,reason:vpnEvidence.reason },
      enabledAccountCount: accounts.filter((account) => account.enabled).length,
      inFlight: this.inFlightCount(),
      accepting: this.accepting,
      hosts,
      activeAccounts: {
        claude: activeFor("claude"),
        codex: activeFor("codex"),
        kimi: activeFor("kimi"),
        zai: activeFor("zai"),
        "opencode-go":
          activeFor("opencode-go"),
        neuraldeep: activeFor("neuraldeep"),
        agy: activeFor("agy"),
        cursor: activeFor("cursor"),
        devin: activeFor("devin"),
        grok: activeFor("grok"),
      },
      accounts: accounts.map((account) => {
        const quota = this.options.quotas.get(account.id);
        const { accountId: _accountId, ...quotaFields } = quota;
        if (account.provider === "devin") {
          quotaFields.limitWindows = quota.observedAt === null ? [] :
            quota.limitWindows.filter(window => window.resetAt !== null && window.resetAt > now);
          quotaFields.observedAt = quotaFields.limitWindows[0]?.observedAt ?? null;
        }
        const quotaCollection = this.quotaCollection.get(account.id);
        const failure = this.quotaFailures.get(account.id);
        const limits = policyThresholds(account, settings, quota, now);
        const standing = capStanding(account, quota, settings,
          reserveHours(account, settings.reserveDrainHours) * 3600000, now, workWeek, quotaFields);
        const team = teamKeys(account);
        return {
          ...account,
          lastUsedHostName: null,
          ...quotaFields,
          ...(quotaCollection ? { quotaCollection } : {}),
          ...(failure ? { quotaFailure: failure } : {}),
          successfulRequests: this.options.quotas.successfulRequests(account.id),
          resetCredits: account.provider === "codex" || account.provider === "claude" ? this.options.quotas.resetCredits(account.id) : null,
          inFlight: this.inFlightByAccount.get(account.id) ?? 0,
          queuedRequests: this.admission.waiting(account.id) + this.cursorControlAdmission.waiting(account.id) +
            this.catalogAdmission.waiting(account.id) + Math.max(0, this.admission.reserved(account.id) +
              this.cursorControlAdmission.reserved(account.id) + this.catalogAdmission.reserved(account.id) -
              (this.inFlightByAccount.get(account.id) ?? 0)),
          concurrencyLimit: settings.maxConcurrentRequestsPerAccount,
          ...standing,
          eligible: eligibleIds.has(account.id),
          status: accountStatus(account, quota, limits, now),
          ...(team ? { teamKeys: team } : {}),
          ...(day && account.provider === "codex" ? { codexDay: accountDay(day, account.id, hosts.map(host => host.hostId)) } : {}),
        };
      }),
    };
  }

  maintenanceActivity():number { return this.admittedModelRequests + this.networkFlights.size + this.refreshes.size + this.usageRefreshes.size; }

  /**
   * Accounts of this provider that a request from this project could use now, by the same
   * project-scoped predicates as routing (project role, purpose, schedule, shared quota,
   * reserve gate). Family-specific quota is not applied: the caller's model is unknown here.
   */
  async projectAvailability(provider: PoolProvider, projectId: string | null): Promise<Set<string>> {
    const accounts = await this.options.accounts.list();
    return new Set(this.eligibleEntries(provider, projectId, accounts, "other", this.options.now()).available.map(({ account }) => account.id));
  }

  private modelAdmissionOpen(): boolean { return this.accepting && !this.options.maintenance?.status().lease; }

  interruptForMaintenance(owner: string): void {
    if (this.options.maintenance?.status().lease?.owner !== owner) throw Error('Maintenance pause is not owned');
    for (const controller of this.activeControllers) controller.abort(new PoolMaintenanceError());
    this.networkFlights.interruptInherited(new PoolMaintenanceError());
  }

  private async forward(
    request: Request,
    body: Uint8Array,
    adapter: ProviderAdapter,
    hostId: string,
    projectId: string | null,
    threadId: string | null = null,
    purpose?: "autopilot",
    maintenanceSignal?: AbortSignal,
    accountScope?:ClientAccountScope,
    credential?:string|null,
    ruleRetry = false,
    catalogTrace?: CatalogTrace,
    client?: ClientAdmission,
    entryCheck?: Promise<void>,
    recheckPlugin?: () => Promise<void>,
  ): Promise<Response> {
    const catalog = catalogTrace !== undefined;
    catalogTrace?.mark('routing');
    // BB reads the list it keeps per machine with the internal machine token: no session or
    // project. The stored binding decides this, never a header. Nobody waits for most of these
    // reads: BB answers from its saved list and refreshes it afterwards.
    const machine = catalog && projectId === null && threadId === null && !purpose && !accountScope &&
      this.options.isMachineToken?.(credential ?? null) === true;
    const refreshes = catalogTrace?.refreshes;
    const background = machine || refreshes !== undefined;
    // Only an explicit binding can delegate this exact metadata GET to a project.
    const discovery = machine &&
      /^\?client_version=[a-zA-Z0-9._-]{1,64}$/.test(new URL(request.url).search)
      ? this.options.getSettings().codexHostCatalogs?.find(row => row.hostId === hostId)
      : undefined;
    if (discovery) projectId = discovery.projectId;
    if (catalogTrace) catalogTrace.scope = discovery ? 'delegated' :
      threadId !== null ? 'thread' : projectId !== null ? 'project' : 'host';
    // Token pruning is asynchronous. Never use a retained token as proof
    // of enrollment; check the registry outside the account store lock.
    const checkEnrollment = discovery ? async () => {
      const lookup = this.options.isHostEnrolled;
      if (!lookup) throw new ClientPolicyDenied();
      try {
        if (await abortable(lookup(hostId, request.signal), request.signal)) return;
      } catch {
        request.signal.throwIfAborted();
      }
      throw new ClientPolicyDenied();
    } : recheckPlugin;
    const assertDiscovery = () => {
      if (discovery && (!this.options.isMachineToken?.(credential ?? null) ||
          !this.options.getSettings().codexHostCatalogs?.some(row => row.hostId === hostId && row.projectId === projectId)))
        throw new ClientPolicyDenied();
    };
    const deliveryDeadline = performance.now() + 30_000;
    const deliveryTimeout = new AbortController();
    let deliveryTimer: ReturnType<typeof setTimeout> | undefined;
    // A null profile denotes a one-request detour using the reserve's own current route.
    let replayTarget: { accountId: string; profile: { id: string; version: number } | null } | null = null;
    const assertReplayEnabled = () => {
      const config = this.options.getSettings();
      if (config.codexScopedReplayWindowMs === 0 || config.codexScopedReplayProjectId !== projectId)
        throw new ClientPolicyDenied();
    };
    const attempted = new Set<string>();
    const routing: RoutingAttempt = {
      binding: null,
      active: null,
      pinnedAccountId: null,
    };
    let previousAccountId: string | null = null;
    let lastDispatchedAccount: string | null = null;
    let failure: FailureSummary | null = null;
    let reserveDenied: ClientLimitReason | undefined;
    const accounts = (await this.options.accounts.list()).filter(
      (account) => account.provider === adapter.provider && inClientScope(account.id,accountScope) &&
        (refreshes === undefined || account.id === refreshes),
    );
    const candidateIds = new Set(accounts.map((account) => account.id));
    const affinityHost = affinityHostOf(hostId, projectId, purpose, accountScope);
    const audience: Audience = isExternalClient(hostId) || isPluginPrincipal(hostId) ? "key" : "bb";
    // What is unpacked here is gone once it has been read.
    const { signal: reading, release: readingOver } = linkSignals(request.signal, this.stopped.signal);
    const unpacking = this.largeRequests.unpacking(hostId, reading);
    let parsed;
    try {
      const outline = modelRulesApply(adapter.provider) || this.options.modelAccess?.limited(adapter.provider)
        ? await outlinePacked(body, request.headers.get("content-encoding"), { ...unpacking, signal: reading }) : undefined;
      parsed = adapter.parseRequest(body, request.headers, request, outline);
    } catch (error) {
      if (request.signal.aborted)
        return this.errorResponse(adapter, request, 499, "Account Pooler request was canceled.", {"x-bb-pool-error":"POOL_REQUEST_CANCELED"});
      if (!reading.aborted) throw error;
      return this.errorResponse(adapter, request, 503, "Account Pooler stopped accepting requests.", {"x-bb-pool-error":"POOL_SHUTTING_DOWN","retry-after":"1"});
    } finally { unpacking.release(); readingOver(); }
    if (parsed.model === undefined && modelRulesApply(adapter.provider) && requiresJson(request)) return this.errorResponse(adapter, request, 400,
      "Тело запроса не читается как объект JSON с названием модели, поэтому правила для модели проверить нельзя / The body is no JSON object with a readable model, so the rules for its model cannot be checked.",
      {"x-bb-pool-error":"POOL_BODY_JSON"});
    const refusal = adapter.guardRequest?.(request, parsed.wire);
    if (refusal) return refusal;
    const family = parsed.family;
    // Never cache this decision across selection, OAuth refresh or transport retries.
    // An exception granted to a purpose-bound client stays limited to Codex.
    const quotaException = () => accountScope !== undefined &&
      (adapter.provider === "codex" || (purpose === undefined && scopedProvider(adapter.provider))) &&
      this.options.hubTokens.allowsQuotaException?.(credential ?? null, accountScope) === true;
    const freeTier = parsed.wire?.free === true;
    const trace = newTrace(adapter.provider, hostId, projectId, threadId, parsed.model, family, request.headers.get("user-agent"), {
      kind: requestKind(adapter.provider, request.method, new URL(request.url).pathname),
      ...(adapter.provider === "codex" ? { version: codexVersion(request.headers), labels: parsed.codex } : {}) });
    const startedAt = this.options.now();
    const admissionDeadline = catalogTrace ? catalogTrace.arrival + CATALOG_TIMEOUT_MS : startedAt + ACCOUNT_QUEUE_MAX_WAIT_MS;
    let attempt = 0;

    const egressRetry = { used: false };
    let lastAccount: string|null = null;
    const distinctAccounts = new Set<string>();
    // Only for the history of refusals. Model lists, settings and token counts do not stop a chat.
    const journal = isModelRequest(request, adapter.provider) ? this.options.journal?.refusals : undefined;
    const caller = (): RefusalCaller => ({ provider: trace.provider, projectId: trace.projectId, threadId: trace.threadId, clientHash: trace.clientHash, model: trace.model, family,
      who: purpose === "autopilot" ? "autopilot" : isPluginPrincipal(hostId) ? "plugin" : isExternalClient(hostId) ? "key" : "chat" });
    const result = (response:Response) => {
      const code = response.headers.get("x-bb-pool-error");
      if (code === null) {
        // A free model is served whatever the limits are.
        if (response.ok && !freeTier) journal?.served(caller());
      } else if (code !== "POOL_REQUEST_CANCELED") journal?.refused(caller(), code, this.refusalFacts.get(response));
      this.observe(trace,{event:'result',attempt,accountId:lastAccount,status:response.status,durationMs:Math.max(0,this.options.now()-startedAt),
        outcome:distinctAccounts.size>1?'failed-over':'returned',failover:distinctAccounts.size>1?(response.ok?'succeeded':'failed'):'none'});
      return response;
    };
    this.observe(trace,{event:'request'});
    // Before an account is chosen: the refusal says nothing about the accounts, and nothing leaves the server.
    const closedModel = () => this.closedModelResponse(adapter, request, parsed.model, { threadId, client: hostId, projectId });
    const closed = closedModel();
    if (closed) return result(closed);
    /** And again when it is sent: the owner may have closed the model while the request waited. */
    const assertModelOpen = () => { const now = closedModel(); if (now) throw new AccessWithdrawn(now); };
    // BB falls back to its local catalog on 404. Only the machine's initial
    // catalog request qualifies, and only when project policy excludes every
    // enabled account. No account selection or upstream credential is needed.
    if (adapter.provider === "claude" && request.method === "GET" && body.length === 0 &&
        projectId === null && threadId === null && !purpose && !accountScope &&
        request.headers.has(POOL_TOKEN_HEADER) && request.headers.get("anthropic-version") === "2023-06-01" &&
        this.options.isMachineToken?.(credential ?? null)) {
      const url = new URL(request.url);
      const enabled = accounts.filter(account => account.enabled);
      if ((url.pathname === "/claude/v1/models" || url.pathname === this.options.route + "/claude/v1/models") &&
          url.search === "?limit=1000" && enabled.length && enabled.every(account => projectTier(account, null) === null)) {
        return result(new Response(null, {status:404, headers:{"cache-control":"no-store"}}));
      }
    }
    const affinityKey =
      discovery || parsed.affinityId === null
        ? null
        : JSON.stringify([adapter.provider, affinityHost, parsed.affinityId]);
    const parentAffinityKey =
      affinityKey === null || parsed.parentAffinityId === null
        ? null
        : JSON.stringify([adapter.provider, affinityHost, parsed.parentAffinityId]);
    const routeSessionKey=threadId===null?affinityKey:JSON.stringify([accountScope?affinityHost:hostId,projectId,threadId,adapter.provider]);
    // Per-account model rules: a denied or not-allowed account never serves the model, and a pinned model goes
    // to its account(s) alone unless the rule lets the others take over once those cannot serve. The rules are
    // read among the accounts this caller may use for the project and client purpose, so an out-of-scope rule
    // neither moves nor blocks the request and nothing about that account reaches the response.
    const model = modelRulesApply(adapter.provider) ? (parsed.model ?? null) : null;
    const ruleAccounts = (current: readonly Account[]) => current.filter(
      account => account.provider === adapter.provider && inClientScope(account.id, accountScope) &&
        projectTier(account, projectId) !== null && (purpose !== "autopilot" || account.autopilotAllowed),
    );
    const deferredByRule: string[] = [];
    const widenedByRule = new Set<string>();
    let rulePinned: Account[] = [];
    let ruleExcluded: ReadonlyMap<string, ModelRuleReason> | null = null;
    let ruleFallbackActive = false;
    if (model !== null) {
      const outcome = resolveModelRules(model, ruleAccounts(accounts));
      ruleExcluded = outcome.excluded;
      for (const [accountId, reason] of outcome.excluded) {
        candidateIds.delete(accountId);
        if (reason === "model-rule-pinned-elsewhere" && outcome.fallback) deferredByRule.push(accountId);
      }
      rulePinned = accounts.filter(account => outcome.pinned.includes(account.id));
    }
    // What ends an open response: the client, a pause, or the limit for its delivery. A stop of the pool ends only the search for one.
    const lifetimes = [request.signal, ...(maintenanceSignal ? [maintenanceSignal] : []), deliveryTimeout.signal];
    const { signal: requestLifetime, release: requestOver } = linkSignals(...lifetimes);
    const { signal, release: attemptsOver } = linkSignals(...lifetimes, this.stopped.signal);
    try {
      if (discovery) await checkEnrollment!();
      // A manual choice of an account this caller can no longer use (removed, other scope) is ignored.
      const manualAccountId=routeSessionKey===null?null:(await this.options.manualRouteAccount?.(routeSessionKey))??null;
      const ruleConflict=(accountId:string|null):ModelRuleReason|null=>accountId===null||ruleExcluded===null?null:ruleExcluded.get(accountId)??null;
      const manualConflict=ruleConflict(manualAccountId);
      if (manualConflict !== null) return result(this.modelRuleConflictResponse(adapter, request, model, manualConflict));
      const effectiveManualId=manualAccountId!==null&&candidateIds.has(manualAccountId)?manualAccountId:null;
      const persistedRouteAccountId=routeSessionKey===null||effectiveManualId!==null?null:this.options.pinnedRouteAccount?.(routeSessionKey)??null;
      const persistedConflict=this.options.getSettings().pinnedFailover?null:ruleConflict(persistedRouteAccountId);
      if (persistedConflict !== null) return result(this.modelRuleConflictResponse(adapter, request, model, persistedConflict));
      const pinnedRouteAccountId=effectiveManualId??persistedRouteAccountId;
      const noEligible = (candidates: Account[]) => {
        const exempt = quotaException();
        // Keep the caller's scope and the model rules even when the saved home has disappeared.
        const blockedByPin = pinnedRouteAccountId !== null && effectiveManualId === null &&
          !this.options.getSettings().pinnedFailover && this.eligibleEntries(adapter.provider, projectId,
            accounts.filter(a => a.id !== pinnedRouteAccountId && candidateIds.has(a.id)),
            family, this.options.now(), purpose, freeTier, exempt, client?.reserve).eligible.length > 0;
        return this.noEligibleResponse(candidates, family, adapter, projectId, request, threadId, purpose, exempt, isPluginPrincipal(hostId),
          blockedByPin ? (threadId !== null && accountScope === undefined ? "thread" : "external") : undefined);
      };
      if (pinnedRouteAccountId !== null && !this.options.getSettings().pinnedFailover && !candidateIds.has(pinnedRouteAccountId))
        return result(noEligible(accounts.filter(a => a.id === pinnedRouteAccountId)));
      const trustedThread = () => accountScope === undefined && projectId !== null && threadId !== null &&
        this.options.hubTokens.validatesThread?.(credential ?? null, hostId, projectId, threadId) === true;
      // Project replay is a single dispatch outside ordinary placement. It never
      // changes the automatic home, even with global pinned failover disabled.
      const reserveAllowed = (home: string) => {
        const config = this.options.getSettings();
        if (!trustedThread() || config.codexScopedReplayProjectId !== projectId || !config.codexScopedReplayWindowMs ||
            routeSessionKey === null || manualAccountId !== null || !this.options.allowsReserve?.(routeSessionKey)) return false;
        const pin = this.options.pinnedRouteAccount?.(routeSessionKey);
        return pin == null || pin === home;
      };
      const projectReserve = (account: Account) => projectRule(account, projectId) !== undefined &&
        projectRole(account, projectId) === 'reserve';
      const endpoint = new URL(request.url).pathname;
      const replayable = adapter.provider === 'codex' && model !== null && MODEL_ID.test(model) &&
        request.method === 'POST' && endpoint.endsWith('/v1/responses') && parsed.codexReplay?.sameRoute === true;
      const portable = replayable && !rulePinned.length && !request.headers.has('x-codex-turn-state') &&
        !parsed.parentAffinityId &&
        parsed.codexReplay?.otherAccount === true;
      const blocked = (id:string) => this.codexHealth.blocked(projectId!,id,model!);
      const reserveFor = (home:string) => {
        if (!portable || !reserveAllowed(home)) return;
        const now = this.options.now();
        return this.eligibleEntries(adapter.provider,projectId,
          accounts.filter(a=>candidateIds.has(a.id) && a.id!==home && !attempted.has(a.id) &&
            projectReserve(a) && !blocked(a.id)),family,now,purpose,freeTier)
          .eligible.find(entry=>(entry.quota.heldUntil ?? 0)<=now);
      };
      // Resolve an open home before select() can create affinity, advance a
      // project cursor or acquire the home egress. Detours remain one-shot.
      if (portable && trustedThread()) {
        const eligible = this.eligibleEntries(adapter.provider,projectId,
          accounts.filter(a=>candidateIds.has(a.id)),family,this.options.now(),purpose,freeTier).eligible;
        const primaries = eligible.filter(({account})=>!projectReserve(account));
        const binding = affinityKey && this.affinityBindings.get(affinityKey);
        const bound = binding && this.options.now()-binding.lastUsedAt<AFFINITY_IDLE_TTL_MS ? binding.accountId : null;
        const home = pinnedRouteAccountId ?? bound ?? primaries[0]?.account.id;
        if (home && reserveAllowed(home)) {
          const healthy = primaries.filter(({account})=>!blocked(account.id));
          if (blocked(home) && (pinnedRouteAccountId || bound || !healthy.length)) {
            const reserve = reserveFor(home);
            if (!reserve) throw new EgressUnavailable('reserve_unavailable', { phase: 'replay' });
            previousAccountId=home;
            replayTarget={accountId:reserve.account.id,profile:null};
          } else {
            for (const id of candidateIds) if (blocked(id)) candidateIds.delete(id);
          }
        }
      }
      // A session may gain a home or an egress while routing. That needs the permission first.
      if (entryCheck && routeSessionKey !== null) await abortable(entryCheck, signal);
      routeLoop: while (attempted.size < candidateIds.size || deferredByRule.length > 0) {
        signal.throwIfAborted();
        this.options.maintenance?.assertAllowed();
        const detour = replayTarget?.profile === null;
        const home: string | null = previousAccountId;
        const assertReserve = () => {
          if (home === null || !reserveAllowed(home)) throw new EgressUnavailable('reserve_denied', { phase: 'replay' });
        };
        if (replayTarget !== null) {
          this.assertClientCredential(credential ?? null, accountScope);
          assertReplayEnabled();
          if (detour) assertReserve();
          else if (routeSessionKey !== null) {
            const manual = this.options.manualRouteAccount?.(routeSessionKey);
            const pin = (manual ? await abortable(manual, signal) : null) ?? this.options.pinnedRouteAccount?.(routeSessionKey);
            if (pin != null && pin !== replayTarget.accountId) throw new EgressUnavailable('binding_changed', { phase: 'replay' });
          }
        }
        const selected = await this.select(
          adapter.provider,
          replayTarget === null ? candidateIds : new Set([replayTarget.accountId]),
          attempted,
          family,
          detour ? null : affinityKey,
          detour ? null : parentAffinityKey,
          previousAccountId,
          routing,
          projectId,
          signal,
          purpose,
          freeTier,
          detour ? null : pinnedRouteAccountId,
          // A client with a reserve keeps its own place in the rotation and never moves the owner's.
          discovery ? JSON.stringify(["catalog", hostId]) : accountScope || client?.reserve ? affinityHost : undefined,
          detour ? null : routeSessionKey,
          deferredByRule,
          quotaException,
          effectiveManualId !== null, catalog, client?.reserve,
          !catalog && !isTokenCount(request),
        );
        if (selected === null && replayTarget === null && deferredByRule.length > 0) {
          // The pinned account(s) cannot serve now and the rule allows a fallback: widen once.
          for (const accountId of deferredByRule.splice(0)) { candidateIds.add(accountId); widenedByRule.add(accountId); }
          continue;
        }
        if (selected === null) break;
        if (widenedByRule.has(selected.account.id)) ruleFallbackActive = true;
        const allowHeldProbe = selected.unknownResetProbe
          ? (accountId: string) =>
              accountId === selected.account.id && this.unknownResetProbes.has(accountId)
          : undefined;
        let probeUnanswered = false;
        try {
        let acquired: AccountRoute;
        try {
          // A temporary all-projects admission saves no new home for the conversation: it would stay
          // pinned to an account its project may no longer use once draining ends. A home saved on
          // this account before still decides the exit, so the route is looked up with the key.
          const savesNoHome = admittedByDrainOnly(selected.account, projectId) && (routeSessionKey === null ||
            this.options.pinnedRouteAccount?.(routeSessionKey) !== selected.account.id);
          const openingRoute = this.acquireRoute(selected.account, detour || savesNoHome ? null : routeSessionKey);
          acquired = replayTarget === null ? await openingRoute : await abortable(openingRoute, signal);
          if (detour) {
            assertReserve();
            if (!projectReserve(selected.account)) throw new EgressUnavailable('reserve_denied', { phase: 'replay' });
            if (acquired.assigned !== (acquired.profile !== null)) throw new EgressUnavailable('route_invalid', { phase: 'replay' });
          }
          selected.checkQuotaRoute?.(acquired);
          if (catalog && (acquired.assigned !== (acquired.profile !== null) ||
              (acquired.assigned && !acquired.assertCurrent))) throw new EgressUnavailable('route_invalid', { phase: 'acquire' });
          if ((catalog || replayTarget !== null || selected.checkQuotaRoute) && acquired.assigned && acquired.fetch(this.requiresIpv4(adapter.provider)) === undefined)
            throw new EgressUnavailable('transport_missing', { phase: 'acquire' });
          if (replayTarget?.profile && (!acquired.assigned || acquired.profile?.id !== replayTarget.profile.id ||
              acquired.profile.version !== replayTarget.profile.version)) throw new EgressUnavailable('binding_changed', { phase: 'replay' });
        } catch (error) {
          selected.placed();
          throw error;
        }
        const assertScope=()=>{
          if(!clientRouteAllowed(acquired,accountScope,selected.account.id,this.options.now()))throw new EgressUnavailable('scope_denied', { phase: 'admission' });
        };
        try {
          if (requiresClientVpn(accountScope)) await acquired.prepareScope?.();
          assertScope();
        } catch (error) {
          selected.placed();
          throw error;
        }
        const assertReplayPolicy = (current: readonly Account[]) => {
          if (replayTarget === null) return;
          signal.throwIfAborted();
          assertReplayEnabled();
          acquired.assertCurrent?.();
          if (performance.now() >= deliveryDeadline) throw new EgressUnavailable('deadline_expired', { phase: 'replay' });
          if (accountScope === undefined && !trustedThread()) throw new ClientPolicyDenied();
          if (detour) {
            assertReserve();
            const target = current.find(account => account.id === selected.account.id);
            if (!target || !projectReserve(target) || blocked(target.id)) throw new ClientPolicyDenied();
          }
        };
        const assertModelRule = model === null && replayTarget === null && !selected.checkQuotaRoute &&
          !discovery ? undefined : (current: readonly Account[]) => {
          assertDiscovery();
          selected.checkQuotaRoute?.(acquired);
          assertReplayPolicy(current);
          if (model === null) return;
          const rules = resolveModelRules(model, ruleAccounts(current));
          if ((detour && rules.pinned.length > 0) ||
              modelRuleConflict(rules, selected.account.id, ruleFallbackActive) !== null) throw new ModelRulesChanged();
        };
        // Root observation and host validation can both yield. Reacquire current
        // metadata after each boundary; the final callback starts transport without
        // yielding after credential, scope, account and project admission.
        const admitCredential=async(send:()=>Promise<Response>)=>{
          if (checkEnrollment) await checkEnrollment();
          const started=await this.options.accounts.withSnapshot(accounts=>{
            signal.throwIfAborted();
            this.options.maintenance?.assertAllowed();
            this.assertClientCredential(credential ?? null, accountScope);
            assertScope();
            if (catalog) acquired.assertCurrent?.();
            assertDiscovery();
            if (replayTarget !== null || selected.checkQuotaRoute) assertModelRule?.(accounts);
            const current=this.eligibleEntries(adapter.provider,projectId,
              accounts.filter(a=>inClientScope(a.id,accountScope)),family,this.options.now(),purpose,freeTier,quotaException(),undefined,allowHeldProbe).eligible;
            if (!current.some(entry => entry.account.id === selected.account.id))
              throw new ClientPolicyDenied(accountScope ? accounts.find(a => a.id === selected.account.id && scopedProvider(a.provider)) : undefined);
            if(this.options.now()>=admissionDeadline)throw new AdmissionUnavailable("POOL_QUEUE_TIMEOUT");
            return {response:send()};
          });
          return started.value.response;
        };
        const recheckCredential = async (send: () => Promise<Response>) => {
          this.assertClientCredential(credential ?? null, accountScope);
          return !catalog && replayTarget === null && !selected.checkQuotaRoute ? send() : admitCredential(send);
        };
        const route:AccountRoute = accountScope || catalog ? {
          ...acquired, prepareScope:requiresClientVpn(accountScope) ? acquired.prepareScope : undefined,
          assertScope, fetch:(ipv4,beforeSend,scoped)=>{
            const send = acquired.fetch(ipv4, beforeSend ?? admitCredential, scoped);
            if (catalog && acquired.assigned && !send) throw new EgressUnavailable('transport_missing', { phase: 'dispatch' });
            return send === undefined ? undefined : async (...args) => {
              if (requiresClientVpn(accountScope)) await acquired.prepareScope?.();
              return send(...args);
            };
          },
        } : acquired;
        lastAccount=selected.account.id;
        let pacing: PacingFlight | null = null;
        previousAccountId = selected.account.id;
        attempted.add(selected.account.id);
        const recordUse = async () => {
          if (await this.options.accounts.recordUsed(selected.account.id, this.options.now(), hostId)) this.options.onAccountsChanged();
        };
        // A catalog is still waiting for its permission here. It records the choice at dispatch.
        if (!catalog) await recordUse();
        let secret: AccountSecret;
        try {
          signal.throwIfAborted();
          secret = await abortable(
            this.freshSecret(selected.account, adapter, { kind: "normal" }, route, accountScope ? undefined : recheckCredential, entryCheck),
            signal,
          );
        } catch (error) {
          selected.placed();
          // Without a permission a failure must not change the account either.
          if (entryCheck) await abortable(entryCheck, signal);
          if (error instanceof EgressUnavailable || error instanceof VpnRequiredError || error instanceof ClientPolicyDenied || error instanceof AdmissionUnavailable) throw error;
          if(route.assigned || replayTarget !== null){
            // The caller left, or the pool is stopping, while the credential was read. The credential did not fail.
            signal.throwIfAborted();
            throw new EgressUnavailable('credential_failed', { phase: 'credential', cause: error });
          }
          if (pacing !== null) {
            this.releasePacing(selected.account.id, pacing);
            pacing = null;
          }
          signal.throwIfAborted();
          if (error instanceof TransientOAuthRefreshError) {
            failure = { status: 503, message: error.message, headers: {} };
          } else if (error instanceof AccountAuthorizationRequiredError) {
            const rejected = this.authorizationFailures.get(error);
            if (rejected !== undefined)
              await this.markAuthError(selected.account, rejected, error.accountMessage, signal);
          } else {
            this.markError(selected.account.id, errorMessage(error));
          }
          continue;
        }
        let authRetried = false;
        let paced = false;
        while (true) {
          signal.throwIfAborted();
          if (purpose === "autopilot") {
            const current = this.eligibleEntries(adapter.provider, projectId,
              (await this.options.accounts.list()).filter(a => inClientScope(a.id, accountScope)), family, this.options.now(), purpose, freeTier, quotaException(), undefined, allowHeldProbe).eligible;
            if (!current.some(entry => entry.account.id === selected.account.id)) { selected.placed(); break; }
          }
          let upstream: UpstreamResult;
          attempt++;
          let switched = false;
          const attemptStartedAt=this.options.now();
          const attemptStartedMonotonic = performance.now();
          const replayConfig = this.options.getSettings();
          const replayProfile = route.assigned ? route.profile : null;
          const threadReplay = trustedThread();
          const gate: Observation['retry_skip_reason'] =
            detour || attempt > 2 || (attempt > 1 && replayTarget === null) ? 'attempt_limit' :
            adapter.provider !== 'codex' || !replayConfig.codexScopedReplayWindowMs ? 'disabled' :
            projectId === null || projectId !== replayConfig.codexScopedReplayProjectId ? 'project' :
            replayProfile === null ? 'route' :
            !accountScope && !threadReplay ? 'identity' :
            pinnedRouteAccountId !== null && pinnedRouteAccountId !== selected.account.id ? 'affinity' :
            !replayable ? 'unsafe_request' : undefined;
          const replayWindow = gate === undefined ? replayConfig.codexScopedReplayWindowMs : 0;
          const retry: { reason?: Observation['retry_skip_reason'] } = { reason: gate };
          if ((replayWindow > 0 || detour) && deliveryTimer === undefined) {
            const remaining = deliveryDeadline - performance.now();
            if (remaining <= 0) deliveryTimeout.abort();
            else deliveryTimer = setTimeout(() => deliveryTimeout.abort(), remaining);
            signal.throwIfAborted();
          }
          try {
            const rewriting = this.largeRequests.unpacking(hostId, signal);
            let sent: Uint8Array;
            try {
              const made = parsed.forAccount(selected.account, secret, { turn: rewriting.turn, signal });
              sent = made instanceof Uint8Array ? made : await made;
            } catch (error) {
              selected.placed();
              throw error;
            } finally { rewriting.release(); }
            const opening = this.fetchUpstream(
              request,
              sent,
              selected.account,
              secret,
              adapter,
              trace, attempt, route,
              {catalog,background,catalogTrace,entryCheck,client,checkEnrollment,purpose,projectId,threadId,ownBody:sent!==body,wire:parsed.wire,family,freeTier,accountScope,credential,quotaException,egressRetry,assertModelRule,assertModelOpen,allowUnknownResetProbe:allowHeldProbe,retry,
                health: adapter.provider==='codex' && projectId && model && MODEL_ID.test(model) && (threadReplay || accountScope)
                  ? {projectId,model,breakerReserve:detour && attempt===1,enforce:threadReplay && portable && (detour || reserveAllowed(selected.account.id)) && attempt===1}
                  : undefined,
                requireAssignedRoute:(catalog || replayTarget !== null || !!selected.checkQuotaRoute) && route.assigned,
                deadline:admissionDeadline,onQueued:selected.placed,onDispatch:()=>{
                probeUnanswered = selected.unknownResetProbe;
                if (catalog) {
                  selected.commit();
                  // Bookkeeping must not fail a catalog that is already on its way.
                  void recordUse().catch(() => undefined);
                }
                switched = lastDispatchedAccount !== null && lastDispatchedAccount !== selected.account.id;
                if (switched) this.observe(trace,{event:'account-switch',attempt,accountId:selected.account.id,switchOutcome:'dispatched'});
                lastDispatchedAccount = selected.account.id;
                distinctAccounts.add(selected.account.id);
                client?.lease?.sent();
              }},
              signal, lifetimes,
              replayWindow > 0 ? { deadline: Math.min(deliveryDeadline, attemptStartedMonotonic + peekDuration(replayWindow)) } :
                replayTarget !== null ? { deadline: performance.now() } : undefined,
            );
            upstream = deliveryTimer === undefined ? await opening : await abortable(opening, signal).catch(error => {
              // A stop does not end the attempt itself, and nobody will read its response.
              if (this.stopped.signal.aborted) void opening.then(late => this.discardUpstream(late, false)).catch(() => undefined);
              throw error;
            });
          } catch (error) {
            if (pacing !== null) {
              this.releasePacing(selected.account.id, pacing);
              pacing = null;
            }
            signal.throwIfAborted();
            if (error instanceof ClientReserveDenied) {
              // The quota went down while this request waited. Another account may have enough left,
              // and an earlier answer such as an expired sign-in is no longer what stops the request.
              reserveDenied = error.reason;
              failure = null;
              break;
            }
            if (error instanceof QuotaReachedDenied) {
              // The same here: if no other account can serve, the answer below names the threshold and the reset.
              failure = null;
              break;
            }
            if (error instanceof ClientPolicyDenied) {
              if (error.quotaAccount || error instanceof UpstreamAddressDenied || error instanceof AccessWithdrawn) throw error;
              failure = {status:403,message:"No enabled account is allowed for this client purpose.",headers:{"x-bb-pool-error":"POOL_ACCOUNT_POLICY"}};
              break;
            }
            if (catalogTrace && error instanceof CatalogExpired) {
              catalogTrace.failure = 'expired';
              return result(this.errorResponse(adapter, request, 503, 'Cached model catalog expired.',
                {'x-bb-pool-error': 'POOL_CATALOG_EXPIRED', 'retry-after': '1'}));
            }
            if (!(error instanceof UpstreamConnectionError)) throw error;
            // Discovery is already retried by the client. Never fan a failed read out across accounts.
            if (catalogTrace) {
              catalogTrace.failure = 'transport';
              return result(this.errorResponse(adapter, request, 502, 'Model catalog unavailable.'));
            }
            failure = {
              status: 502,
              message:
                "Account Pooler could not reach " + adapter.upstreamName + ".",
              headers: {},
            };
            break;
          }
          // Any refusal is an answer, also when the client has left meanwhile.
          if (selected.unknownResetProbe && !upstream.response.ok) {
            probeUnanswered = false;
            this.unknownResetProbeCooldownUntil.set(
              selected.account.id, this.options.now() + UNKNOWN_RESET_PROBE_INTERVAL_MS);
          }
          if (request.signal.aborted) {
            await this.discardUpstream(upstream, false);
            signal.throwIfAborted();
          }
          const overload = upstream.codexEarlyOverload;
          // The hub stop signal prevents new attempts, not delivery of an in-flight response.
          if (upstream.inspectedCodexResponses && requestLifetime.aborted) {
            await this.discardUpstream(upstream, false);
            requestLifetime.throwIfAborted();
          }
          let { response } = upstream;
          // A catalog carries no inference usage. Never replay quota observations or
          // pace generations on a catalog 429. Keep normal OAuth rejection handling.
          if (catalog && response.status !== 401) {
            return result(this.catalogResponse(adapter, request, this.clientResponse(upstream, false, audience, true), catalogTrace));
          }
          if (response.status === 429 && journal) {
            const at = this.options.now();
            upstream.refused = body => journal.refused(caller(), PROVIDER_LIMIT, { supplierCode: supplierCode(body) }, at);
          }
          let peekedBody: Uint8Array | null = null;
          if (response.status === 429 && adapter.quotaRejectionFromBody !== undefined) {
            const peeked = await peekResponseBody(
              response,
              MAX_QUOTA_REJECTION_BODY_BYTES,
              requestLifetime,
            );
            response = upstream.response = peeked.response;
            peekedBody = peeked.body;
            if (request.signal.aborted) {
              await this.discardUpstream(upstream, false);
              signal.throwIfAborted();
            }
          }
          const previousQuota = this.options.quotas.get(selected.account.id);
          const quotaObservedAt = this.options.now();
          let observed = adapter.quotaFromHeaders(
            selected.account.id,
            response.headers,
            previousQuota,
            family,
            quotaObservedAt,
          );
          let bodyQuotaRejection = false;
          if (peekedBody !== null && adapter.quotaRejectionFromBody !== undefined) {
            const rejected = adapter.quotaRejectionFromBody(
              selected.account.id,
              response.status,
              response.headers,
              peekedBody,
              observed,
              quotaObservedAt,
            );
            if (rejected !== null) {
              observed = rejected;
              bodyQuotaRejection = true;
            }
          }
          const quotaRejection =
            adapter.isQuotaRejection(response.headers) || bodyQuotaRejection;
          this.options.quotas.put(observed);
          if (bodyQuotaRejection) {
            this.unknownResetProbeCooldownUntil.delete(selected.account.id);
          }
          // The merged row may replace a complete usage answer, so keep what that one proved.
          this.options.quotas.observeRemaining(selected.account.id, [...savedReadings(adapter.provider, previousQuota),
            ...headerReadings(adapter.provider, response.headers, quotaObservedAt)], quotaObservedAt);
          this.observe(trace,{event:'upstream',attempt,accountId:selected.account.id,status:response.status,durationMs:Math.max(0,this.options.now()-attemptStartedAt),
            retryAfterMs:response.status===429?retryAfterMilliseconds(response.headers.get('retry-after'),this.options.now()):null,
            retryAfterSupplied:response.status===429?response.headers.has('retry-after'):null,
            quotaEvidence:response.status===429?quotaRejection:null,errorClass:response.status===429?'upstream429':null,
            ...(adapter.provider === 'codex' ? {codexQuota:observeCodexQuotaHeaders(response.headers, previousQuota, observed, quotaObservedAt)} : {})});
          if (overload !== null && replayWindow > 0 && replayProfile !== null) {
            const backoffMs = 1_000 + Math.floor(Math.random() * 1_001);
            // Require enough time for backoff and another admission before committing to replay.
            if (signal.aborted || performance.now() + backoffMs + 1_000 >= deliveryDeadline) {
              retry.reason = signal.aborted ? 'canceled' : 'deadline';
              return result(this.clientResponse(upstream, true, audience));
            }
            const reserve = threadReplay && attempt===1 ? reserveFor(selected.account.id) : undefined;
            retry.reason = 'retry_scheduled';
            await this.discardUpstream(upstream, false);
            replayTarget = reserve ? { accountId: reserve.account.id, profile: null } :
              { accountId: selected.account.id, profile: { id: replayProfile.id, version: replayProfile.version } };
            attempted.delete(replayTarget.accountId);
            failure = { status: 503, message: 'The upstream service rejected the streamed response before output.', headers: {} };
            await waitForDelay(backoffMs, signal);
            signal.throwIfAborted();
            // The normal route loop reacquires the route, current credential and admission.
            continue routeLoop;
          }
          // Never replay an assigned 429. If the headers do not already
          // exhaust a window, retain the refusal for the next selection.
          if (route.assigned && response.status === 429 && !isQuotaExhausted(observed, family, 1, quotaObservedAt)) {
            const retryAfter = response.headers.get('retry-after');
            const delay = retryAfter === null ? ASSIGNED_RATE_LIMIT_MS : retryAfterMilliseconds(retryAfter, quotaObservedAt);
            const heldUntil = Math.max(observed.heldUntil ?? 0, quotaObservedAt + delay);
            this.options.quotas.put({ ...observed, heldUntil });
            for (const [id, until] of this.rateLimitedUntil) if (until <= quotaObservedAt) this.rateLimitedUntil.delete(id);
            this.rateLimitedUntil.set(selected.account.id, quotaObservedAt + delay);
            this.observe(trace,{event:'hold',attempt,accountId:selected.account.id,status:429,holdSource:'upstream429',
              heldUntil,retryAfterMs:delay,retryAfterSupplied:retryAfter!==null,quotaEvidence:quotaRejection});
          }
          if (replayTarget !== null && !response.ok) return result(this.clientResponse(upstream, true, audience));
          if (overload !== null) return result(this.clientResponse(upstream, true, audience));
          await this.settleDrain(selected.account, response.status === 429 && quotaRejection);
          if (pacing !== null && !response.ok) {
            this.releasePacing(selected.account.id, pacing);
            pacing = null;
          }
          const rejectedAuthorization =
            response.status === 401 && secret.kind === "oauth" && !authRetried ? secret : null;
          const retryAssignedCodex = adapter.provider === "codex" && rejectedAuthorization !== null;
          if (route.assigned && !response.ok && !retryAssignedCodex) {
            if (adapter.provider === "codex" && response.status === 401 && authRetried) {
              await this.markAuthError(selected.account, secret, "OpenAI returned HTTP 401 after OAuth refresh.", signal);
            }
            return result(this.clientResponse(upstream, adapter.provider !== 'cursor', audience));
          }
          if (response.status === 429) {
            if (quotaRejection) {
              await this.discardUpstream(upstream, false);
              break;
            }
            const waitMs = retryAfterMilliseconds(
              response.headers.get("retry-after"),
              this.options.now(),
            );
            const heldUntil = this.options.now() + waitMs;
            this.observe(trace,{event:'hold',attempt,accountId:selected.account.id,status:429,holdSource:'upstream429',heldUntil,retryAfterMs:waitMs,retryAfterSupplied:response.headers.has('retry-after'),quotaEvidence:false});
            if (!freeTier) this.options.quotas.put({
              ...observed,
              heldUntil,
            });
            if (adapter.provider === 'codex') {
              for (const [id, until] of this.directCodexPacing) if (until <= quotaObservedAt) this.directCodexPacing.delete(id);
              this.directCodexPacing.set(selected.account.id, heldUntil);
            }
            if (!freeTier && !paced && !selected.unknownResetProbe && waitMs <= MAX_INLINE_HOLD_MS) {
              paced = true;
              pacing = {
                heldUntil,
                result: waitForDelay(waitMs, this.stopped.signal),
              };
              this.pacingByAccount.set(selected.account.id, pacing);
              await this.discardUpstream(upstream, false);
              await abortable(pacing.result, signal);
              continue;
            }
            if (!selected.keepAffinity) {
              failure = {
                status: 429,
                message: await this.discardUpstream(upstream, true),
                headers: { "retry-after": String(Math.ceil(waitMs / 1_000)) },
              };
              break;
            }
          }
          if (
            response.status === 401 ||
            response.status === 403 ||
            response.status === 408 ||
            response.status === 500 ||
            response.status === 502 ||
            response.status === 503 ||
            response.status === 504 ||
            response.status === 529
          ) {
            const retryAfter = response.headers.get("retry-after");
            const detail = await this.discardUpstream(upstream, true);
            signal.throwIfAborted();
            failure = {
              status: response.status,
              message:
                detail ||
                adapter.upstreamName +
                  " returned HTTP " +
                  response.status +
                  ".",
              headers: retryAfter === null ? {} : { "retry-after": retryAfter },
            };
            // A temporary Claude service failure must not move a warm session to another account.
            // Return it to the client, whose existing retry remains subject to shared admission.
            if (adapter.provider === "claude" && response.status === 503)
              return result(this.errorResponse(adapter, request, failure.status, failure.message, failure.headers));
            if (rejectedAuthorization !== null) {
              authRetried = true;
              try {
                secret = await abortable(
                  this.freshSecret(selected.account, adapter, {
                    kind: "rejected",
                    accessToken: rejectedAuthorization.accessToken,
                  }, route, accountScope ? undefined : recheckCredential),
                  signal,
                );
              } catch (error) {
                if (error instanceof VpnRequiredError || error instanceof EgressUnavailable || error instanceof ClientPolicyDenied || error instanceof AdmissionUnavailable) throw error;
                signal.throwIfAborted();
                if (error instanceof TransientOAuthRefreshError) {
                  failure = {
                    status: 503,
                    message: error.message,
                    headers: {},
                  };
                } else {
                  await this.markAuthError(
                    selected.account,
                    secret,
                    errorMessage(error),
                    signal,
                  );
                }
                break;
              }
              continue;
            }
            if (response.status === 403 && (/text\/html/iu.test(response.headers.get('content-type') ?? '') || isRecoverableAccessError(detail))) {
              const quota = this.options.quotas.get(selected.account.id);
              const heldUntil=Math.max(quota.heldUntil ?? 0, this.options.now() + 60_000);
              this.observe(trace,{event:'hold',attempt,accountId:selected.account.id,status:403,holdSource:'upstream403',errorClass:'upstream403-hold',heldUntil});
              if (!freeTier) this.options.quotas.put({ ...quota, error: null, heldUntil });
            } else if (response.status === 401 || response.status === 403) {
              await this.markAuthError(
                selected.account,
                secret,
                failure.message,
                signal,
              );
            }
            break;
          }
          if (response.ok) {
            // Only the hourly check may clear the mark. Another request may have been accepted
            // before the limit ran out, and a refusal newer than this check still holds.
            if (selected.unknownResetProbe) {
              probeUnanswered = false;
              const latestQuota = this.options.quotas.get(selected.account.id);
              if (unknownResetProbeDue(latestQuota, attemptStartedAt)) {
                this.options.quotas.put(withoutUnknownResetRejections(latestQuota));
              }
              this.unknownResetProbeCooldownUntil.delete(selected.account.id);
            }
            if(!detour && threadId!==null)this.options.affinity.recordObservation(JSON.stringify(['thread',adapter.provider,hostId,projectId,threadId]),selected.account.id,this.options.now());
            if (!detour) selected.accept();
            if (switched) this.observe(trace,{event:'account-switch',attempt,accountId:selected.account.id,switchOutcome:'accepted'});
            if (!upstream.inspectedCodexResponses) this.options.quotas.recordSuccessfulRequest(selected.account.id);
          }
          return result(this.clientResponse(upstream, adapter.provider !== 'cursor', audience));
        }
        // OAuth recovery may retry only the selected account on its assigned route.
        if (replayTarget !== null || (route.assigned && authRetried) || deliveryTimer !== undefined) break;
        } finally {
          // A client that leaves must neither use up the hour nor let the next request try at once.
          if (probeUnanswered) this.unknownResetProbeCooldownUntil.set(
            selected.account.id, this.options.now() + UNANSWERED_PROBE_INTERVAL_MS);
          selected.releaseProbe();
        }
      }
      signal.throwIfAborted();
      const candidates = accounts.filter(account => (ruleExcluded === null || candidateIds.has(account.id)) &&
        (this.options.getSettings().pinnedFailover || !pinnedRouteAccountId || account.id === pinnedRouteAccountId));
      if (failure === null && client?.reserve) {
        // Before the answers below, which describe the accounts: this one must not.
        const reasons = [...this.eligibleEntries(adapter.provider, projectId, candidates, family, this.options.now(),
          purpose, freeTier, quotaException(), client.reserve).withheld.values()];
        // With several accounts name the missing reading first: unlike a reached reserve it needs a look.
        const reason = reserveDenied ?? reasons.find(item => item === "account_quota_unavailable") ?? reasons[0];
        if (reason !== undefined) return result(this.clientLimitResponse(adapter, request, client.hostId, { reason }));
      }
      if (failure === null && rulePinned.length > 0 && !ruleFallbackActive) {
        return result(this.pinnedUnavailableResponse(adapter, request, model, rulePinned, family, quotaException(), { threadId, projectId, purpose }, audience));
      }
      if (failure === null) return result(noEligible(candidates));
      const failed = this.errorResponse(adapter, request, failure.status, failure.message, failure.headers);
      if (failure.status === 429) this.refusalFacts.set(failed, { supplierCode: supplierCode(failure.message) });
      return result(failed);
    } catch (error) {
      if (maintenanceSignal?.aborted) return result(this.errorResponse(adapter,request,503,"Account Pooler is paused for maintenance.",{"x-bb-pool-error":"POOL_MAINTENANCE","retry-after":"30"}));
      if (error instanceof PoolMaintenanceError) return result(this.errorResponse(adapter,request,503,error.message,{"x-bb-pool-error":error.code,"retry-after":"30"}));
      if (deliveryTimeout.signal.aborted && !request.signal.aborted)
        return result(this.errorResponse(adapter, request, 504, 'Codex response delivery deadline expired.', {'x-bb-pool-error':'POOL_CODEX_DELIVERY_TIMEOUT'}));
      if (error instanceof ModelRulesChanged) {
        if (deliveryTimer === undefined && !ruleRetry && !signal.aborted) return this.forward(request, body, adapter, hostId, discovery ? null : projectId, threadId, purpose, maintenanceSignal, accountScope, credential, true, catalogTrace, client, entryCheck, recheckPlugin);
        return result(this.errorResponse(adapter, request, 503,
          "Правила моделей изменились во время обработки запроса; повторите запрос / Model rules changed while the request was being routed; retry the request.",
          {"x-bb-pool-error":"POOL_MODEL_RULES_CHANGED","retry-after":"1"}));
      }
      if (error instanceof EgressUnavailable) this.reportEgress(error, adapter.provider, catalog ? 'catalog' : 'model',
        {requestId:trace.requestId,requestMs:Math.max(0,this.options.now()-startedAt)});
      if (error instanceof EgressUnavailable)return result(this.errorResponse(adapter,request,503,error.message,{"x-bb-pool-error":error.code}));
      if (error instanceof ClientPolicyDenied && error.quotaAccount && accountScope &&
          this.options.hubTokens.validatesAccountScope?.(credential ?? null, accountScope) &&
          inClientScope(error.quotaAccount.id, accountScope) && error.quotaAccount.enabled &&
          !error.quotaAccount.draft && projectTier(error.quotaAccount, projectId) !== null &&
          (purpose !== "autopilot" || error.quotaAccount.autopilotAllowed)) {
        return result(this.noEligibleResponse([error.quotaAccount], family, adapter, projectId, request, threadId, purpose, quotaException(), isPluginPrincipal(hostId)));
      }
      if (error instanceof AccessWithdrawn) return result(error.response);
      if (error instanceof UpstreamAddressDenied) return result(this.errorResponse(adapter, request, 403,
        `Адрес ${adapter.upstreamName} в настройках пула не принят, запрос не отправлен / The address of ${adapter.upstreamName} in the pool settings is not accepted, the request was not sent.`,
        {"x-bb-pool-error":"POOL_UPSTREAM_ADDRESS"}));
      if (error instanceof ClientPolicyDenied)return result(this.errorResponse(adapter,request,403,"No enabled account is allowed for this client purpose.",{"x-bb-pool-error":"POOL_ACCOUNT_POLICY"}));
      if (error instanceof AdmissionUnavailable) {
        if (catalogTrace && error.code === 'POOL_QUEUE_TIMEOUT') catalogTrace.failure = 'timeout';
        this.observe(trace,{event:'queue-wait',attempt,accountId:lastAccount,status:503,errorClass:error.code==='POOL_QUEUE_FULL'?'queue-full':'queue-timeout',durationMs:Math.max(0,this.options.now()-startedAt)});
        return result(this.errorResponse(adapter, request, 503, error.message, {"x-bb-pool-error":error.code,"retry-after":"1"}));
      }
      if (error instanceof VpnRequiredError) return result(this.errorResponse(adapter, request, 503, error.message, { "x-bb-pool-error": error.code, "retry-after": "10" }));
      if (!signal.aborted) {
        this.observe(trace,{event:'result',attempt,accountId:lastAccount,outcome:'error',errorClass:'request-error',durationMs:Math.max(0,this.options.now()-startedAt)});
        throw error;
      }
      return result(this.errorResponse(adapter, request,
        request.signal.aborted ? 499 : 503,
        request.signal.aborted
          ? "Account Pooler request was canceled."
          : "Account Pooler stopped accepting requests.",
        request.signal.aborted?{"x-bb-pool-error":"POOL_REQUEST_CANCELED"}:{"x-bb-pool-error":"POOL_SHUTTING_DOWN","retry-after":"1"},
      ));
    } finally {
      clearTimeout(deliveryTimer);
      requestOver();
      attemptsOver();
    }
  }

  private async discardUpstream(
    upstream: UpstreamResult,
    readDetail: boolean,
  ): Promise<string> {
    const reader = upstream.response.body?.getReader();
    if (reader === undefined) {
      upstream.controller.abort();
      upstream.release();
      return "";
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<string>((resolve) => {
      timeout = setTimeout(() => resolve(""), FAILURE_DISPOSAL_TIMEOUT_MS);
    });
    let detail = "";
    try {
      if (!readDetail) return detail;
      return await Promise.race([
        (async () => {
          const decoder = new TextDecoder();
          let bytes = 0;
          while (bytes < MAX_FAILURE_DETAIL_BYTES) {
            const chunk = await reader.read();
            if (chunk.done) break;
            const part = chunk.value.subarray(
              0,
              MAX_FAILURE_DETAIL_BYTES - bytes,
            );
            bytes += part.byteLength;
            detail += decoder.decode(part, { stream: true });
          }
          return (detail + decoder.decode()).trim();
        })().catch(() => detail.trim()),
        deadline,
      ]);
    } finally {
      upstream.controller.abort();
      await Promise.race([reader.cancel().catch(() => undefined), deadline]);
      clearTimeout(timeout);
      upstream.release();
    }
  }

  private async markAuthError(
    account: Account,
    rejected: AccountSecret,
    message: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (rejected.kind !== "oauth") {
      this.markError(account.id, message);
      return true;
    }
    while (true) {
      signal.throwIfAborted();
      const existing = this.refreshes.get(account.id);
      if (existing !== undefined) {
        await abortable(
          existing.result.then(
            () => undefined,
            () => undefined,
          ),
          signal,
        );
        continue;
      }
      let marked = false;
      const flight: SecretFlight = {
        kind: "rejection-check",
        result: this.options.accounts
          .readSecret(account.id)
          .then((current) => {
            const backoff = this.refreshBackoffs.get(account.id);
            if (
              !signal.aborted &&
              current.kind === "oauth" &&
              current.accessToken === rejected.accessToken &&
              !(
                backoff?.kind === "rejected" &&
                backoff.accessToken === current.accessToken
              )
            ) {
              this.markError(account.id, message);
              marked = true;
            }
          })
          .finally(() => {
            if (this.refreshes.get(account.id) === flight)
              this.refreshes.delete(account.id);
          }),
      };
      this.refreshes.set(account.id, flight);
      await abortable(flight.result, signal);
      return marked;
    }
  }

  private eligibleEntries(provider: PoolProvider, projectId: string | null, accounts: Account[], family: ModelFamily, now: number, purpose?: "autopilot", freeTier?: boolean, exempt = false, reserve?: ClientReserve, allowUnknownResetProbe?: (accountId: string, quota: AccountQuota) => boolean) {
    const settings = this.options.getSettings();
    const workWeek = { restDays: settings.restDays, offsetMinutes: -new Date(now).getTimezoneOffset() };
    const admitted = (
      accounts
        .filter(account => purpose !== "autopilot" || account.autopilotAllowed)
        .filter(account => projectTier(account, projectId) !== null)
        .map(account => ({ ...account, role: projectRole(account, projectId) }))
        .filter((account) => account.provider === provider && account.enabled && !account.draft && (account.drainOnce || scheduleAllows(account.policy, now)))
        .map((account) => {
          const quota = this.options.quotas.get(account.id);
          const probe =
            allowUnknownResetProbe?.(account.id, quota) === true &&
            hasUnknownResetRejection(quota);
          return { account, quota, probe };
        })
        .filter(({ quota }) => quota.error === null)
    );
    const routingQuota = (entry: { quota: AccountQuota; probe: boolean }) =>
      entry.probe ? withoutUnknownResetRejections(entry.quota) : entry.quota;
    // Neither an exception from the pool thresholds nor a free model opens an account the client must leave alone.
    const withheld = new Map(admitted.flatMap(({ account, quota }) => {
      const reason = reserve?.(account, quota, family, now);
      return reason ? [[account.id, reason] as const] : [];
    }));
    const scopedEntries = admitted.filter((entry) => {
      const effective = routingQuota(entry);
      return !withheld.has(entry.account.id) &&
        (freeTier || !isSharedQuotaExhausted(effective, exempt ? 1 : policyThresholds(entry.account, settings, effective, now), now));
    });
    // Schedule and project admission still apply. Only the progressive cap is
    // optional here (each project candidate is assessed individually).
    const available = scopedEntries.filter(entry => {
      const effective = routingQuota(entry);
      return exempt || gateMembership(
        [{ account: budgetAccount(entry.account, settings), quota: effective }],
        now, settings.reserveDrainHours * 3600000, workWeek,
      ).length > 0;
    });
    const eligible = available.filter((entry) => {
      const effective = routingQuota(entry);
      return freeTier || !isQuotaExhausted(effective, family, exempt ? 1 : policyThresholds(entry.account, settings, effective, now), now);
    });
    return { admitted, available, eligible, withheld };
  }

  async codexResetSignal(request: Request, status: () => CodexResetStatus, routing: () => Promise<boolean>,
    bypassed: (threadId: string) => Promise<boolean>, route: (accountId: string) => Promise<string | null>): Promise<Response> {
    const reply = (body: CodexResetSignal | { error: string }, statusCode = 200) =>
      Response.json(body, { status: statusCode, headers: { "cache-control": "no-store" } });
    try {
      const token = this.requestToken(request);
      const inspect = () => this.options.hubTokens.inspectContext?.(token);
      const context = await inspect();
      if (!context) return reply({ error: "Invalid pool token." }, 401);
      const expected = new URL(request.url).searchParams.get("projectId");
      if (!context.projectId || context.purpose !== "autopilot" || context.accountScope || (expected !== null && expected !== context.projectId)) {
        return reply({ error: "A matching project-bound autopilot client is required." }, 403);
      }
      const projectId = context.projectId;
      const read = () => this.options.codexResetSignals?.read(status());
      const result = (ready: CodexResetSignal["ready"] = null) => reply({
        schema: "bb-account-pool/codex-reset-signal/1", preparation: read()?.preparation ?? null, ready,
      });
      const evidence = read()?.proof;
      if (!evidence || !this.modelAdmissionOpen() || !await routing() || (context.threadId && await bypassed(context.threadId))) return result();
      try { await this.assertNetworkAllowed("codex", undefined, false); } catch { return result(); }
      const eligible = (accounts: Account[]) => {
        const now = this.options.now();
        const limit = this.options.getSettings().maxConcurrentRequestsPerAccount;
        return this.eligibleEntries("codex", projectId, accounts, "other", now, "autopilot").eligible.filter(({ account, quota }) =>
          account.kind === "oauth" && !this.drainExhausted(account) && (quota.heldUntil === null || quota.heldUntil <= now) &&
          (this.inFlightByAccount.get(account.id) ?? 0) < limit && codexBudgetQuota(quota, now).budgetReady);
      };
      const currentAccounts = await this.options.accounts.list();
      const candidates = eligible(currentAccounts);
      for (const { account } of candidates) {
        const witness = evidence.accounts.find(candidate => candidate.id === account.id && candidate.codexAccountId === account.codexAccountId);
        if (!witness) continue;
        const secret = await this.options.accounts.readSecret(account.id).catch(() => null);
        if (secret?.kind !== "oauth" || !secret.accessToken || secret.expiresAt === null || secret.expiresAt <= this.options.now() ||
            await route(account.id) !== witness.route) continue;
        const currentAccount = await this.options.accounts.get(account.id);
        const currentContext = await inspect();
        if (!currentContext) return reply({ error: "Invalid pool token." }, 401);
        if (currentContext.projectId !== projectId || currentContext.purpose !== "autopilot" || currentContext.accountScope ||
            currentContext.threadId !== context.threadId) return reply({ error: "A matching project-bound autopilot client is required." }, 403);
        const current = read()?.proof;
        const verified = current?.accounts.find(candidate => candidate.id === witness.id && candidate.codexAccountId === witness.codexAccountId && candidate.route === witness.route);
        if (current?.key !== evidence.key || !verified || !this.modelAdmissionOpen() || currentAccount?.codexAccountId !== witness.codexAccountId ||
            !eligible([currentAccount]).length) continue;
        return result({ eventId: current.eventId, key: current.key, provedAt: new Date(verified.provedAt).toISOString(), validUntil: new Date(verified.validUntil).toISOString() });
      }
      return result();
    } catch { return reply({ error: "Pool reset evidence unavailable." }, 503); }
  }

  /** Read-only, project-bound evidence. No selection, quota refresh, credential read or model request. */
  async codexBudget(request: Request, routingEnabled: boolean, bypassed: (threadId: string) => Promise<boolean>): Promise<Response> {
    const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
    try {
      const token = this.requestToken(request);
      const context = await this.options.hubTokens.inspectContext?.(token);
      if (!context) return reply({ error: 'Invalid pool token.' }, 401);
      if (!context.projectId) return reply({ error: 'A project-bound pool client is required.' }, 403);
      const expected = new URL(request.url).searchParams.get('projectId');
      if (expected !== null && expected !== context.projectId) return reply({ error: 'Pool project binding mismatch.' }, 403);
      let networkAllowed = true;
      try { await this.assertNetworkAllowed('codex'); } catch { networkAllowed = false; }
      const threadBypassed = context.threadId ? await bypassed(context.threadId) : false;
      const routeReady = !context.accountScope && this.modelAdmissionOpen() && routingEnabled && networkAllowed && !threadBypassed;
      const accounts = (await this.options.accounts.list()).filter(a => a.provider === 'codex' && a.enabled && inClientScope(a.id,context.accountScope) && projectTier(a, context.projectId) !== null);
      // Read the clock after the last wait: an observation stored meanwhile must not look like one from the future.
      const now = this.options.now();
      const eligible = new Set(this.eligibleEntries('codex', context.projectId, accounts, 'other', now, context.purpose).eligible.map(({ account }) => account.id));
      return reply({
        schema: 'bb-account-pool/codex-budget/1', observedAt: now, maxAgeMs: CODEX_BUDGET_MAX_AGE_MS,
        projectId: context.projectId,
        ...(context.purpose ? {purpose:context.purpose} : {}),
        route: { provider: 'codex', path: '/v1/responses', accepting: this.modelAdmissionOpen(), routingEnabled, networkAllowed, threadBypassed, ready: routeReady },
        accounts: accounts.map(account => {
          const quota = this.options.quotas.get(account.id);
          const budget = codexBudgetQuota(quota, now);
          return { accountId: account.id, eligible: routeReady && eligible.has(account.id), ...budget, heldUntil: quota.heldUntil, budgetReady: budget.budgetReady && (quota.heldUntil === null || quota.heldUntil <= now) };
        }),
      });
    } catch {
      return reply({ error: 'Pool budget evidence unavailable.' }, 503);
    }
  }

  /** Cached ZAI proof using the same project/purpose admission as inference. */
  async zaiBudget(request: Request, routingEnabled: boolean, bypassed: (threadId: string) => Promise<boolean>): Promise<Response> {
    const reply = (body: unknown, status = 200) => Response.json(body, {status,headers:{'cache-control':'no-store'}});
    try {
    const context = await this.options.hubTokens.inspectContext?.(this.requestToken(request));
    if (!context) return reply({error:'Invalid pool token.'},401);
    if (!context.projectId) return reply({error:'A project-bound pool client is required.'},403);
    const expected = new URL(request.url).searchParams.get('projectId');
    if (expected !== null && expected !== context.projectId) return reply({error:'Pool project binding mismatch.'},403);
    let networkAllowed=true;
    try {await this.assertNetworkAllowed('zai');} catch {networkAllowed=false;}
    const threadBypassed=context.threadId?await bypassed(context.threadId):false;
    const routeReady=!context.accountScope && this.modelAdmissionOpen() && routingEnabled && networkAllowed && !threadBypassed;
    const accounts=(await this.options.accounts.list()).filter(a=>a.provider==='zai' && a.enabled && inClientScope(a.id,context.accountScope) && projectTier(a,context.projectId)!==null);
    // Read the clock after the last wait: an observation stored meanwhile must not look like one from the future.
    const now=this.options.now();
    const eligible=new Set(this.eligibleEntries('zai',context.projectId,accounts,'other',now,context.purpose).eligible.map(({account})=>account.id));
    return reply({schema:'bb-account-pool/zai-budget/1',observedAt:now,maxAgeMs:ZAI_BUDGET_MAX_AGE_MS,projectId:context.projectId,
      ...(context.purpose?{purpose:context.purpose}:{}),
      route:{provider:'zai',path:'/zai/v1/chat/completions',accepting:this.modelAdmissionOpen(),routingEnabled,networkAllowed,threadBypassed,ready:routeReady},
      accounts:accounts.map(account=>{
        const quota=this.options.quotas.get(account.id),budget=zaiBudgetQuota(quota,now);
        return {accountId:account.id,eligible:routeReady && eligible.has(account.id),heldUntil:quota.heldUntil,...budget,
          budgetReady:budget.budgetReady && (quota.heldUntil===null || quota.heldUntil<=now)};
      }),
    });
    } catch {return reply({error:'Pool budget evidence unavailable.'},503);}
  }

  /** Cached-only supplemental budget contract. Identity comes exclusively from the token. */
  async providerBudget(request:Request,provider:PoolProvider,routingEnabled:boolean,bypassed:(threadId:string)=>Promise<boolean>):Promise<Response> {
    const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store'}});
    try {
      const context=await this.options.hubTokens.inspectContext?.(this.requestToken(request));
      if(!context)return reply({error:'Invalid pool token.'},401);
      if(!context.projectId)return reply({error:'A project-bound pool client is required.'},403);
      const requested=new URL(request.url).searchParams.get('projectId');
      if(requested!==null&&requested!==context.projectId)return reply({error:'Pool project binding mismatch.'},403);
      let networkAllowed=true;try{await this.assertNetworkAllowed(provider);}catch{networkAllowed=false;}
      const threadBypassed=context.threadId?await bypassed(context.threadId):false;
      const ready=!context.accountScope&&this.modelAdmissionOpen()&&routingEnabled&&networkAllowed&&!threadBypassed;
      const accounts=(await this.options.accounts.list()).filter(a=>a.provider===provider&&a.enabled&&inClientScope(a.id,context.accountScope)&&projectTier(a,context.projectId)!==null);
      // Read the clock after the last wait: an observation stored meanwhile must not look like one from the future.
      const now=this.options.now();
      // Available applies shared project/purpose/policy gates before any family filter.
      // A blocked 'other' family must not hide an account selectable by Sonnet.
      const eligible=new Set(this.eligibleEntries(provider,context.projectId,accounts,'other',now,context.purpose).available.map(e=>e.account.id));
      return reply({schema:'bb-account-pool/provider-budget/1',eligibilityScope:'shared-policy-superset',provider,supported:NUMERIC_BUDGET_PROVIDERS.some(p=>p===provider),projectId:context.projectId,
        ...(context.purpose?{purpose:context.purpose}:{}),observedAt:now,maxAgeMs:PROVIDER_BUDGET_MAX_AGE_MS,
        route:{provider,accepting:this.modelAdmissionOpen(),routingEnabled,networkAllowed,threadBypassed,ready},
        accounts:accounts.map(a=>{const quota=this.options.quotas.get(a.id);return {accountId:a.id,eligible:ready&&eligible.has(a.id),heldUntil:quota.heldUntil,...providerBudgetQuota(provider,quota,now)};}),
      });
    }catch{return reply({error:'Pool budget evidence unavailable.'},503);}
  }

  /** What this exact credential may use through the gateway. Never names accounts, owners, quotas, exits or hosts. */
  async subscription(request: Request, routingEnabled: (provider: PoolProvider) => Promise<boolean>): Promise<Response> {
    const reply = (body: SubscriptionManifest | { error: string }, status = 200, headers: Record<string, string> = {}) =>
      Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
    try {
      const token = this.requestToken(request);
      const context = await this.options.hubTokens.inspectContext?.(token);
      if (!context) return reply({ error: "Invalid pool token." }, 401);
      // The same intersection that admits a model request from this credential.
      const permitted = async (provider: PoolProvider) => (await this.options.accounts.list()).filter(account =>
        account.provider === provider && inClientScope(account.id, context.accountScope) &&
        projectTier(account, context.projectId) !== null && (context.purpose !== "autopilot" || account.autopilotAllowed));
      const usable = (account: Account) => account.enabled && !account.draft;
      const providers: SubscriptionManifest["providers"] = [];
      for (const id of SUBSCRIPTION_PROVIDERS) {
        if (!await routingEnabled(id) || !(await permitted(id)).some(usable)) continue;
        const listed = await this.subscriptionCatalog(request, token);
        if (listed === null) {
          // A subscriber keeps its last description on 503. A revoked credential must still hear about it.
          try { this.assertClientCredential(token, context.accountScope); }
          catch { return reply({ error: "Invalid pool token." }, 401); }
          return reply({ error: "Pool subscription unavailable." }, 503, { "retry-after": "1" });
        }
        // The catalog read yields, so apply the accounts and rules that hold now.
        const accounts = await permitted(id);
        if (!accounts.some(usable)) continue;
        const models = listed.filter(model => {
          const rules = resolveModelRules(model, accounts);
          return accounts.some(account => usable(account) && modelRuleConflict(rules, account.id, true) === null);
        });
        providers.push({ id, available: models.length > 0, models });
      }
      // Nothing may yield between this check and the reply.
      try { this.assertClientCredential(token, context.accountScope); }
      catch { return reply({ error: "Invalid pool token." }, 401); }
      return reply({ schema: SUBSCRIPTION_SCHEMA, providers });
    } catch { return reply({ error: "Pool subscription unavailable." }, 503); }
  }

  /**
   * The Codex models this credential gets from the ordinary catalog route; empty when that route has none for it.
   * Null when the question itself could not be answered now, so nothing may be concluded from it.
   */
  private async subscriptionCatalog(request: Request, token: string | null): Promise<string[] | null> {
    if (token === null) return [];
    if (!this.modelAdmissionOpen()) return null;
    const url = new URL("models", request.url);
    const version = new URL(request.url).searchParams.get("client_version") ?? "";
    url.searchParams.set("client_version", CLIENT_VERSION.test(version) ? version : CODEX_CATALOG_CLIENT_VERSION);
    const headers = new Headers({ [POOL_TOKEN_HEADER]: token, accept: "application/json" });
    // The same client then shares one remembered catalog between this read and its own GET /v1/models.
    const agent = request.headers.get("user-agent");
    if (agent !== null) headers.set("user-agent", agent);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), SUBSCRIPTION_CATALOG_TIMEOUT_MS);
    const interrupted = () => request.signal.aborted || deadline.signal.aborted;
    try {
      const response = await this.handle(new Request(url, {
        headers,
        signal: AbortSignal.any([request.signal, deadline.signal]),
      }), "codex");
      if (response.ok) return codexCatalogModels(await response.json()) ?? [];
      void response.body?.cancel().catch(() => undefined);
      return interrupted() || (response.status === 503 && TRANSIENT_CATALOG_ERRORS.has(response.headers.get("x-bb-pool-error"))) ? null : [];
    } catch { return interrupted() ? null : []; }
    finally { clearTimeout(timer); }
  }

  private async select(
    provider: PoolProvider,
    candidateIds: ReadonlySet<string>,
    attempted: ReadonlySet<string>,
    family: ModelFamily,
    affinityKey: string | null,
    parentAffinityKey: string | null,
    previousAccountId: string | null,
    routing: RoutingAttempt,
    projectId: string | null,
    signal: AbortSignal,
    purpose?: "autopilot",
    freeTier?: boolean,
    pinnedRouteAccountId: string | null = null,
    scopeNamespace?: string,
    routeSessionKey: string | null = null,
    deferredByRule: readonly string[] = [],
    quotaException: () => boolean = () => false,
    manual = false,
    catalog = false,
    reserve?: ClientReserve,
    allowUnknownResetProbe = false,
  ): Promise<SelectedAccount | null> {
    const accounts = (await this.routingAccounts()).filter(account =>
      scopeNamespace === undefined || candidateIds.has(account.id) || deferredByRule.includes(account.id)).sort(
      (left, right) => left.priority - right.priority,
    );
    signal.throwIfAborted();
    const now = this.options.now();
    const settings = this.options.getSettings();
    const balanced = settings.routingStrategy === "balanced";
    const workWeek = {
      restDays: settings.restDays,
      offsetMinutes: -new Date(now).getTimezoneOffset(),
    };
    const exempt = quotaException();
    const probeFilter = allowUnknownResetProbe && !freeTier
      ? (accountId: string, quota: AccountQuota) =>
          this.canClaimUnknownResetProbe(accountId, quota, now)
      : undefined;
    const { admitted, available, eligible, withheld } = this.eligibleEntries(provider, projectId, accounts, family, now, purpose, freeTier, exempt, reserve, probeFilter);
    let binding =
      affinityKey === null ? undefined : this.affinityBindings.get(affinityKey);
    const boundAccountId =
      binding !== undefined && now - binding.lastUsedAt < AFFINITY_IDLE_TTL_MS
        ? binding.accountId
        : null;
    const home = pinnedRouteAccountId ?? boundAccountId;
    const availableTargets = eligible.filter(({account}) => candidateIds.has(account.id) && !attempted.has(account.id));
    let unattempted = availableTargets.filter(({account}) =>
      (!manual && settings.pinnedFailover) || pinnedRouteAccountId === null || account.id === pinnedRouteAccountId);
    let quotaRoute: ((target: string, route?: AccountRoute) => boolean) | undefined;
    const source = home && candidateIds.has(home) && admitted.find(entry => entry.account.id === home);
    if (source && !manual && !freeTier && routeSessionKey !== null &&
        this.options.quotaRouteMatches && (provider === "claude" || provider === "codex")) {
      const { account, quota } = source;
      const limited = quota.heldUntil !== null && quota.heldUntil > now && this.rateLimitedUntil.get(account.id) === quota.heldUntil;
      const broad = settings.pinnedFailover;
      // The broad opt-in already handles exhausted windows, but a temporary
      // 429 hold otherwise makes even that selector wait on the pinned lane.
      if (limited || (!broad && (withheld.has(account.id) || isQuotaExhausted(quota, family,
          exempt ? 1 : policyThresholds(account, settings, quota, now), now)))) {
        const matches = (id: string, route?: AccountRoute) =>
          this.options.allowsReserve?.(routeSessionKey) === true &&
          ((broad && this.options.getSettings().pinnedFailover) ||
            this.options.quotaRouteMatches?.(routeSessionKey, account.id, id, route) === true);
        const alternatives = availableTargets.filter(({account, quota}) =>
          account.id !== home && (quota.heldUntil ?? 0) <= now && matches(account.id));
        if (alternatives.length) {
          unattempted = alternatives;
          quotaRoute = matches;
        } else {
          unattempted = unattempted.filter(({account}) => account.id === home);
        }
      }
    }
    // The persisted route pin outlives ordinary affinity. Reuse the same policy
    // predicate, never an arbitrary account lookup or a different candidate.
    const pinned=pinnedRouteAccountId===null?undefined:unattempted.find(({account})=>account.id===pinnedRouteAccountId);
    const requestHold = (accountId: string) => freeTier ? null : unattempted.find(e => e.account.id === accountId)?.quota.heldUntil ?? null;
    const ready = unattempted.filter(({ account }) => { const hold = requestHold(account.id); return hold === null || hold <= now; });
    const candidates = ready.length ? ready : [...unattempted].sort((a,b) => (requestHold(a.account.id) ?? 0) - (requestHold(b.account.id) ?? 0)).slice(0,1);
    const bound =
      boundAccountId !== null
        ? eligible.find(({ account }) => account.id === boundAccountId)
        : undefined;
    let inherited: (typeof candidates)[number] | undefined;
    if (bound === undefined && parentAffinityKey !== null) {
      const parent = this.affinityBindings.get(parentAffinityKey);
      if (
        parent !== undefined &&
        now - parent.lastUsedAt < AFFINITY_IDLE_TTL_MS
      ) {
        inherited = unattempted.find(
          ({ account }) => account.id === parent.accountId,
        );
      }
    }
    const legacyActiveKey = projectId === null ? provider : `${provider}:${projectId}`;
    const purposeKey = purpose ? JSON.stringify([legacyActiveKey, "purpose", purpose]) : legacyActiveKey;
    const activeKey = scopeNamespace === undefined ? purposeKey : JSON.stringify([purposeKey, "client", scopeNamespace]);
    let active = this.activeAccounts.get(activeKey);
    const activeAccount = eligible.find(
      ({ account }) => account.id === active?.accountId,
    );
    const anchorId = previousAccountId ?? boundAccountId ?? active?.accountId;
    const anchorIndex = accounts.findIndex(
      (account) => account.id === anchorId,
    );
    const ordered = [
      ...accounts.slice(anchorIndex + 1),
      ...accounts.slice(0, anchorIndex + 1),
    ];
    const tier = (entry: (typeof eligible)[number]) => {
      const base = projectTier(entry.account, projectId)!;
      if ((base === 2 || base === 5) && (drainOpensAt(entry.quota, now, reserveHours(entry.account, settings.reserveDrainHours) * 3600000, workWeek) ?? Infinity) <= now) return base - 1;
      return base;
    };
    const bestTier = Math.min(...candidates.map(tier));
    const tierCandidates = candidates.filter(entry => tier(entry) === bestTier);
    const draining = tierCandidates.filter(({ account }) => account.drainOnce);
    // Load-aware placement (balanced strategy). A request should not wait behind a full
    // account while another account this caller may already use can start it now. Only
    // accounts the existing project, purpose, quota and schedule policy already admits
    // are considered; placement preferences keep eligible home accounts in place.
    const overflow = !catalog && balanced && settings.busyOverflow;
    const startsNow = (entry: (typeof eligible)[number]) =>
      this.accountLoad(entry.account.id) < this.accountLimit(entry.account.id);
    // When the pin is absent from unattempted, the failover policy above has already
    // screened the alternatives. Comparing them to the unavailable home rejects all of them.
    const selectingAlternative = pinnedRouteAccountId !== null && pinned === undefined;
    const placeable = (entry: (typeof eligible)[number]) =>
      startsNow(entry) && (selectingAlternative || (this.options.routeCompatible?.(entry.account.id, routeSessionKey) ?? true));
    let preferredCandidates = tierCandidates;
    if (overflow && !tierCandidates.some(placeable)) {
      // Every preferred account is busy: admit the nearest less preferred tier that can
      // start now. Their own caps and reserve rules were applied when they became eligible.
      for (const level of [...new Set(candidates.map(tier))].sort((left, right) => left - right)) {
        if (level <= bestTier) continue;
        const spare = candidates.filter(entry => tier(entry) === level && placeable(entry));
        if (spare.length > 0) { preferredCandidates = [...tierCandidates, ...spare]; break; }
      }
    }
    const ranked = balanced
      ? rankByBalance(
          preferredCandidates,
          (accountId) => catalog ? 0 : overflow ? this.accountLoad(accountId) :
            Math.max(0, (this.inFlightByAccount.get(accountId) ?? 0) - this.catalogAdmission.reserved(accountId)),
          now,
          workWeek,
        )
      : [];
    // With nothing free, prefer the shortest line among the preferred tier (stable on rank).
    const leastLoaded = (entries: typeof ranked) => entries
      .map((entry, index) => ({ entry, index, load: this.accountLoad(entry.account.id) / this.accountLimit(entry.account.id) }))
      .sort((left, right) => left.load - right.load || left.index - right.index)[0]?.entry;
    const next = balanced
      ? (overflow ? ranked.find(placeable) ?? leastLoaded(ranked.filter(entry => tierCandidates.includes(entry))) : ranked[0])
      : ordered
          .map((account) =>
            preferredCandidates.find((candidate) => candidate.account.id === account.id),
          )
          .find((candidate) => candidate !== undefined);
    // A warm conversation keeps its account unless that account cannot start the request
    // now and another one can. The binding is kept, so later requests return to it.
    // A provider hold is not "busy": a held home account is waited for in place, however
    // many requests are already waiting behind that hold.
    const held = (entry: (typeof eligible)[number]) => !freeTier && (entry.quota.heldUntil ?? 0) > now;
    const detour = (home: (typeof eligible)[number]) =>
      overflow && next !== undefined && next !== home && !held(home) && !startsNow(home) && placeable(next);
    const selected = pinned ?? (
      bound !== undefined && unattempted.includes(bound) && (candidates.length === 0 || tier(bound) <= bestTier) && !detour(bound)
        ? bound
        : ((inherited && (candidates.length === 0 || tier(inherited) <= bestTier) && !detour(inherited) ? inherited : undefined) ??
          (draining.length === 0 && !balanced &&
          boundAccountId === null &&
          previousAccountId === null &&
          activeAccount !== undefined &&
          candidates.includes(activeAccount) && tier(activeAccount) <= bestTier
            ? activeAccount
            : next) ??
          null));
    if (selected === null) return null;
    // A fresh conversation can use an allowed fallback before waiting on a provider hold.
    if (deferredByRule.length > 0 && held(selected) && pinnedRouteAccountId === null &&
        boundAccountId === null && inherited === undefined && eligible.some(entry =>
          deferredByRule.includes(entry.account.id) && !attempted.has(entry.account.id) && !held(entry) &&
          (this.options.routeCompatible?.(entry.account.id, routeSessionKey) ?? true))) return null;
    if (routing.active === null)
      routing.pinnedAccountId = pinnedRouteAccountId ?? boundAccountId ?? inherited?.account.id ?? null;
    if (affinityKey !== null && binding === undefined) {
      binding = { accountId: selected.account.id, lastUsedAt: now };
      this.affinityBindings.set(affinityKey, binding);
    }
    if (binding !== undefined && binding.accountId === selected.account.id) {
      binding.lastUsedAt = now;
      if (affinityKey !== null) {
        this.affinityBindings.delete(affinityKey);
        this.affinityBindings.set(affinityKey, binding);
      }
    }
    while (this.affinityBindings.size > this.options.maxAffinityBindings) {
      const oldest = this.affinityBindings.keys().next();
      if (!oldest.done) {
        this.affinityBindings.delete(oldest.value);
        this.options.affinity.removeBinding(oldest.value);
      }
    }
    let commit = () => {};
    if (active === undefined) {
      const first = active = { accountId: selected.account.id };
      commit = () => { if (!this.activeAccounts.has(activeKey)) this.activeAccounts.set(activeKey, first); };
      if (!catalog) commit();
    }
    routing.binding ??= binding ?? null;
    routing.active ??= active;
    const familyDetour = (accountId: string | null) =>
      available.some(({ account }) => account.id === accountId) &&
      !eligible.some(({ account }) => account.id === accountId);
    const rebind =
      affinityKey !== null &&
      !familyDetour(boundAccountId) &&
      (bound === undefined ||
        bound.account.id === selected.account.id ||
        tier(selected) < tier(bound) ||
        (binding === routing.binding && attempted.has(bound.account.id)));
    const advance =
      !familyDetour(active.accountId) &&
      (activeAccount === undefined ||
        // Skipping a cooling unbound cursor has the same effect as its former
        // local-held detour; established session bindings still wait in place.
        (boundAccountId === null && (activeAccount.quota.heldUntil ?? 0) > now && active.accountId !== selected.account.id) ||
        active.accountId === selected.account.id ||
        (activeAccount !== undefined && tier(selected) < tier(activeAccount)) ||
        (active === routing.active && attempted.has(active.accountId)));
    const unknownResetProbe = selected.probe;
    let probeReleased = !unknownResetProbe;
    if (unknownResetProbe) this.unknownResetProbes.add(selected.account.id);
    const releaseProbe = () => {
      if (probeReleased) return;
      probeReleased = true;
      this.unknownResetProbes.delete(selected.account.id);
    };
    return {
      account: selected.account,
      quota: selected.quota,
      unknownResetProbe,
      releaseProbe,
      checkQuotaRoute: quotaRoute && (route => {
        route.assertCurrent?.();
        if (!quotaRoute(selected.account.id, route)) throw new EgressUnavailable('quota_route_mismatch', { phase: 'quota' });
      }),
      keepAffinity: selected.account.id === routing.pinnedAccountId,
      placed: catalog ? () => {} : this.place(selected.account.id),
      commit,
      accept: () => {
        if (affinityKey !== null) this.options.affinity.recordObservation(affinityKey, selected.account.id, this.options.now());
        if (rebind && this.affinityBindings.get(affinityKey) === binding) {
          const accepted = {
            accountId: selected.account.id,
            lastUsedAt: this.options.now(),
          };
          this.options.affinity.putBinding(affinityKey, accepted);
          this.affinityBindings.delete(affinityKey);
          this.affinityBindings.set(affinityKey, accepted);
        }
        if (advance && this.activeAccounts.get(activeKey) === active) {
          if (purpose === undefined && scopeNamespace === undefined) {
            if (projectId === null) this.options.affinity.putActiveAccount(provider, selected.account.id);
            else this.options.affinity.putProjectActiveAccount(provider, projectId, selected.account.id);
          }
          this.activeAccounts.set(activeKey, { accountId: selected.account.id });
        }
      },
    };
  }

  private async freshSecret(
    account: Account,
    adapter: ProviderAdapter,
    use: SecretUse,
    route?:AccountRoute,
    beforeSend?: (send: () => Promise<Response>) => Promise<Response>,
    permission?: Promise<void>,
  ): Promise<AccountSecret> {
    route ??= await this.acquireRoute(account);
    while (true) {
      if(route.assertScope)await route.prepareScope?.();
      route.assertScope?.();
      const existing = this.refreshes.get(account.id);
      if (existing !== undefined) {
        if (existing.kind === "rejection-check") {
          await existing.result;
          continue;
        }
        // Never join credential refresh started through another egress (or an
        // operator authorization replacement). Refuse until that flight ends.
        if (route.assigned && existing.routeKey !== JSON.stringify(route.profile)) throw new EgressUnavailable('credential_busy', { phase: 'credential' });
        let secret: AccountSecret;
        try {
          secret = await existing.result;
        } catch (error) {
          const current = this.refreshes.get(account.id);
          if (current !== undefined && current !== existing) continue;
          throw error;
        }
        const current = this.refreshes.get(account.id);
        if (current !== undefined && current !== existing) continue;
        const backoff = this.refreshBackoffs.get(account.id);
        if (
          secret.kind === "oauth" &&
          backoff?.accessToken === secret.accessToken &&
          backoff.kind === "rejected"
        )
          continue;
        if (
          use.kind === "normal" ||
          secret.kind !== "oauth" ||
          secret.accessToken !== use.accessToken ||
          (existing.use.kind === "rejected" &&
            existing.use.accessToken === use.accessToken)
        ) {
          return secret;
        }
        continue;
      }
      const flight: Extract<SecretFlight, { kind: "refresh" }> = {
        kind: "refresh",
        use,
        routeKey: JSON.stringify(route.profile),
        result: this.options.accounts
          .readSecret(account.id)
          .then(async (secret) => {
            let backoff = this.refreshBackoffs.get(account.id);
            if (
              secret.kind !== "oauth" ||
              backoff?.accessToken !== secret.accessToken
            ) {
              this.refreshBackoffs.delete(account.id);
              backoff = undefined;
            }
            const explicitlyRejected =
              secret.kind === "oauth" &&
              use.kind === "rejected" &&
              secret.accessToken === use.accessToken;
            const forceRefresh =
              explicitlyRejected || backoff?.kind === "rejected";
            if (forceRefresh && secret.kind === "oauth") {
              flight.use = {
                kind: "rejected",
                accessToken: secret.accessToken,
              };
            }
            const error = this.options.quotas.get(account.id).error;
            if (error !== null && !isRecoverableAccessError(error)) throw new Error(error);
            if (
              backoff !== undefined &&
              this.options.now() < backoff.retryAt &&
              (!explicitlyRejected || backoff.kind === "rejected")
            ) {
              if (
                !forceRefresh &&
                secret.kind === "oauth" &&
                secret.expiresAt !== null &&
                secret.expiresAt > this.options.now()
              ) {
                return secret;
              }
              throw backoff.error;
            }
            let refreshStarted = false;
            let refreshStatus: number | null = null;
            const refreshLinks: (() => void)[] = [];
            const refreshStartedAt = this.options.now();
            const refreshTrace = {...newTrace(account.provider,"",null,null,null,"other"),clientHash:null};
            const refreshObserved = (authOutcome: Observation['authOutcome'], oauthCode: unknown = null) => {
              if (!refreshStarted) return;
              const parsed = observationSchema.shape.oauthCode.safeParse(oauthCode);
              this.observe(refreshTrace,{event:'auth-refresh',accountId:account.id,status:refreshStatus,
                durationMs:Math.max(0,this.options.now()-refreshStartedAt),authOutcome,oauthCode:parsed.success?parsed.data:null});
            };
            try {
              if (permission && oauthSecretDueForRefresh({secret, now: this.options.now, forceRefresh})) await permission;
              const result = await adapter.refreshSecret({
                account,
                secret,
                accounts: this.options.accounts,
                quotas: this.options.quotas,
                fetch: async (input, init) => {
                  // Do not spend the refresh token during a stop: the next version can do it in peace.
                  if (!refreshStarted) this.stopped.signal.throwIfAborted();
                  refreshStarted = true;
                  const { signal, release } = linkSignals(this.refreshStop.signal, init?.signal);
                  refreshLinks.push(release);
                  const response = await this.accountFetch(account, route, beforeSend, 'never')(input, { ...init, signal });
                  refreshStatus = response.status;
                  return response;
                },
                now: this.options.now,
                forceRefresh,
              });
              refreshObserved("succeeded");
              this.refreshBackoffs.delete(account.id);
              if (result.refreshed) {
                const quota = this.options.quotas.get(account.id);
                this.options.quotas.put({ ...quota, error: null });
              }
              return result.secret;
            } catch (error) {
              refreshObserved(error instanceof AccountAuthorizationRequiredError ? "reauth-required" : error instanceof TransientOAuthRefreshError ? "transient-failed" : "failed",
                error instanceof AccountAuthorizationRequiredError ? error.oauthCode : null);
              if (error instanceof AccountAuthorizationRequiredError)
                this.authorizationFailures.set(error, secret);
              if (
                !(error instanceof TransientOAuthRefreshError) ||
                secret.kind !== "oauth"
              ) {
                this.refreshBackoffs.delete(account.id);
                throw error;
              }
              const delayMs = Math.min(
                MAX_REFRESH_BACKOFF_MS,
                Math.max(
                  backoff === undefined ? 1_000 : backoff.delayMs * 2,
                  error.retryAfterMs,
                ),
              );
              this.refreshBackoffs.delete(account.id);
              this.refreshBackoffs.set(account.id, {
                kind: forceRefresh ? "rejected" : "proactive",
                accessToken: secret.accessToken,
                retryAt: this.options.now() + delayMs,
                delayMs,
                error,
              });
              while (this.refreshBackoffs.size > MAX_REFRESH_BACKOFFS) {
                const oldest = this.refreshBackoffs.keys().next();
                if (!oldest.done) this.refreshBackoffs.delete(oldest.value);
              }
              if (
                !forceRefresh &&
                secret.expiresAt !== null &&
                secret.expiresAt > this.options.now()
              ) {
                return secret;
              }
              throw error;
            } finally {
              for (const release of refreshLinks) release();
            }
          })
          .finally(() => {
            if (this.refreshes.get(account.id) === flight)
              this.refreshes.delete(account.id);
          }),
      };
      this.refreshes.set(account.id, flight);
      return flight.result;
    }
  }

  private async fetchUpstream(
    request: Request,
    body: Uint8Array,
    account: Account,
    secret: AccountSecret,
    adapter: ProviderAdapter,
    trace: Trace, attempt: number, route:AccountRoute,
    admission: {wire:RequestWire|undefined;catalog:boolean;background:boolean;catalogTrace?:CatalogTrace;entryCheck?:Promise<void>;client?:ClientAdmission;checkEnrollment?:()=>Promise<void>;quotaException: () => boolean;purpose?:"autopilot";projectId:string|null;threadId:string|null;ownBody:boolean;family:ModelFamily;freeTier?:boolean;accountScope?:ClientAccountScope;credential?:string|null;egressRetry:{used:boolean};assertModelRule?:(accounts:readonly Account[])=>void;assertModelOpen:()=>void;allowUnknownResetProbe?:(accountId:string,quota:AccountQuota)=>boolean;retry:{reason?:Observation['retry_skip_reason']};health?:{projectId:string;model:string;enforce:boolean;breakerReserve:boolean};requireAssignedRoute:boolean;deadline:number;onQueued?:()=>void;onDispatch?:()=>void},
    signal: AbortSignal, lifetimes: readonly AbortSignal[],
    replayPrelude?: { deadline: number },
  ): Promise<UpstreamResult> {
    const {catalog, background, catalogTrace} = admission;
    const admissionSignal = signal;
    const deadline = admission.deadline;
    const cooldown = () => {
      // Inference retry pacing is independent of discovery. Preserve other
      // provider holds and the quota eligibility check at each snapshot.
      const hold = admission.freeTier
        ? null
        : this.options.quotas.get(account.id).heldUntil;
      if (catalog && hold !== null && (this.directCodexPacing.get(account.id) === hold ||
          this.rateLimitedUntil.get(account.id) === hold)) return null;
      const spaced = account.provider === "claude" && !counting ? this.claudeStarts.readyAt(account.id, hold) : null;
      const ready = hold === null ? spaced : spaced === null ? hold : Math.max(hold, spaced);
      // Woken by the release of a running request or by the end of the recovery window.
      const full = admission.freeTier || auxiliary ? null : this.recoveryFullUntil(account.id);
      return full === null ? ready : Math.max(ready ?? 0, full);
    };
    // Cursor streams depend on append and startup RPCs. Sharing their capacity
    // lets two open streams prevent the requests needed to make either finish.
    // Only known control methods use the separate bounded lane; unknown RPCs
    // retain ordinary admission, and every lane shares policy/cooldown checks.
    const rpc = cursorRpc(request);
    const control = account.provider === 'cursor' && isCursorControl(request);
    // Token counting produces no inference. Claude clients send it in bursts of dozens when
    // a session starts; on the inference lane those bursts delayed real requests, were
    // paced like inference starts and timed out on the client. They share the auxiliary
    // lane with Cursor control calls: bounded by the same per-account limit, still subject
    // to provider holds and network policy, but outside start pacing and inference slots.
    const counting = isTokenCount(request);
    const auxiliary = control || counting || catalog;
    const gate = catalog ? this.catalogAdmission : auxiliary ? this.cursorControlAdmission : this.admission;
    const queuedAt = this.options.now();
    const waiting = gate.waiting(account.id)>0 || gate.reserved(account.id)>=(catalog ? CATALOG_READERS : this.accountLimit(account.id)) || (cooldown() ?? 0)>queuedAt;
    this.options.maintenance?.assertAllowed();
    // acquire() enters the lane synchronously: from here the lane itself carries the load.
    catalogTrace?.mark('queue');
    const entering = gate.acquire(account.id, admissionSignal, cooldown, deadline, background);
    admission.onQueued?.();
    const slotRelease = await entering;
    catalogTrace?.mark('guard');
    if (waiting) this.observe(trace,{event:'queue-wait',attempt,accountId:account.id,durationMs:Math.max(0,this.options.now()-queuedAt)});
    const controller = new AbortController();
    let requestOver = () => {};
    this.activeControllers.add(controller);
    this.increment(account.id);
    const { threadId } = admission;
    if (threadId !== null) this.answersByThread.set(threadId, (this.answersByThread.get(threadId) ?? 0) + 1);
    const releaseClient = admission.client?.lease?.hold();
    let released = false;
    let upstreamStarted = false;
    const openedAt=this.options.now();
    let upstreamStatus:number|null=null;
    const metrics: Partial<Observation> = {};
    let tokens: CodexTokens | null = null;
    let completed=false, early=false;
    let finishHealth: ((outcome:HealthOutcome)=>boolean|undefined) | null = null;
    let codexSseOverload: CodexSseOverload | null = null;
    const release = (outcome: "complete"|"error"|"canceled" = "complete") => {
      if (released) return;
      released = true;
      requestOver();
      controller.signal.removeEventListener("abort", abortRelease);
      this.activeControllers.delete(controller);
      this.decrement(account.id);
      if (threadId !== null) {
        const open = (this.answersByThread.get(threadId) ?? 1) - 1;
        if (open > 0) this.answersByThread.set(threadId, open); else this.answersByThread.delete(threadId);
      }
      releaseClient?.();
      try { settle(outcome); }
      // This response has outlived the plugin version that opened it, and the database is closed.
      catch (error) { if (!this.stopped.signal.aborted) throw error; }
    };
    const settle = (outcome: "complete"|"error"|"canceled") => {
      if (upstreamStarted && !auxiliary) {
        const running = (this.dispatchedByAccount.get(account.id) ?? 1) - 1;
        if (running <= 0) this.dispatchedByAccount.delete(account.id); else this.dispatchedByAccount.set(account.id, running);
      }
      slotRelease();
      // A request held back by the recovery cap can start now.
      if (upstreamStarted && this.recoveryEndsAt(account.id) !== null) this.admissionLimitsChanged();
      const canceled = (lifetimes.some(source => source.aborted) || controller.signal.aborted) && admission.retry.reason !== 'retry_scheduled';
      const successful = completed && !canceled && !metrics.codexFailureEvent && !codexSseOverload && outcome==='complete';
      if (successful) this.options.quotas.recordSuccessfulRequest(account.id);
      if (finishHealth?.(successful ? 'completed' : canceled || !codexSseOverload ? 'neutral' : early ? 'early' : 'late')) {
        metrics.breaker='open';
      }
      const finalOutcome = canceled ? 'canceled' : codexSseOverload !== null || metrics.codexFailureEvent ? 'error' : controller.signal.aborted ? 'canceled' : upstreamStatus === null ? 'error' : outcome;
      this.observe(trace,{...metrics,...(trace.codexLabels ? {codexUsage:{...trace.codexLabels,tokens}} : {}),event:'stream-end',attempt,accountId:account.id,status:upstreamStatus,durationMs:Math.max(0,this.options.now()-openedAt),
        outcome:finalOutcome,errorClass:finalOutcome==='canceled'?'canceled':finalOutcome==='error'?'stream-error':null,
        ...(codexSseOverload === null ? {} : {codexSseOverload,
          retry_skip_reason:controller.signal.aborted && outcome === 'canceled' && admission.retry.reason !== 'retry_scheduled'
            ? 'canceled' : admission.retry.reason ?? 'no_alternative'})});
    };
    // A queued downstream chunk can stop pull() indefinitely after disconnect.
    // Abort is terminal even when nobody reads or cancels the response body.
    const abortRelease=()=>release("canceled");
    controller.signal.addEventListener("abort", abortRelease, { once: true });
    // Until release(), so also while the client reads the body.
    requestOver = followSignals(controller, lifetimes);
    try {
      // Every attempt sends the same bytes: nothing on the way changes them, so none needs its own copy.
      const upstreamBody = body.buffer instanceof ArrayBuffer && body.byteLength === body.buffer.byteLength
        ? body.buffer : new Uint8Array(body).buffer;
      const requestBytes = body.byteLength;
      const url = this.upstreamUrl(adapter, request, admission.wire, account, secret);
      const allHeaders = adapter.requestHeaders(request.headers, account, secret);
      const headers = catalog ? sharedReadHeaders(allHeaders) : allHeaders;
      const method=adapter.upstreamMethod?.(request)??request.method;
      let phase:'before-dispatch'|'after-headers'|'cooldown'='before-dispatch';
      const check=async()=>{
        const waited=catalogTrace?.guard(phase==='after-headers'?'response':'dispatch');
        if(phase==='after-headers')catalogTrace?.step('guard');
        const current=this.assertNetworkAllowed(account.provider,result=>{
          waited?.observe(result);
          this.observe(trace,{event:'guard-check',attempt,accountId:account.id,durationMs:result.durationMs,guardOutcome:result.outcome,guardPhase:phase});
        },true,waited?.link);
        // Joins the entry check only while that one is still running. A finished one is read
        // again, and its refusal stands.
        await Promise.all([current,admission.entryCheck]);
      };
      // A shared transport belongs to all admitted readers, never to the first
      // request alone. NetworkFlights still owns Guard and maintenance cancellation.
      const transport = catalog ? new AbortController() : undefined;
      const lifetime = controller.signal;
      let catalogRead: CatalogRead | undefined;
      const memory = catalog ? this.options.catalogMemory : undefined;
      const kind = memory && catalogKind(url, request.headers, headers);
      let fillSlot: (() => void) | null = null;
      const revision = catalog ? this.options.accounts.catalogRevision(account.id) : 0;
      // Use the store's canonical field order for newly refreshed OAuth credentials too.
      const catalogSecret = catalog ? accountSecretSchema.parse(secret) : undefined;
      const catalogIdentity = (accounts: readonly Account[]) => {
        route.assertCurrent?.();
        const latest = accounts.find(row => row.id === account.id);
        const token = admission.credential ?? null;
        const clientRevision = this.options.hubTokens.catalogRevision?.(token);
        if (!latest || !clientRevision || latest.codexAccountId !== account.codexAccountId ||
            revision !== this.options.accounts.catalogRevision(account.id) ||
            secret.kind !== 'oauth' || (secret.expiresAt !== null && secret.expiresAt <= this.options.now()) ||
            String(this.upstreamUrl(adapter, request, admission.wire, account, secret)) !== String(url))
          throw new ClientPolicyDenied();
        return catalogKey([account.id, revision, catalogSecret, token, clientRevision, admission.projectId,
          admission.accountScope, admission.purpose, admission.quotaException(), route.profile,
          this.requiresIpv4('codex'), String(url), [...headers], request.headers.get('version')]);
      };
      // Scoped requests and assigned routes with model rules admit after host
      // preparation, immediately before starting the transport.
      const admitOnce = async (send:()=>Promise<Response>, delivery: boolean) => {
          let queuedForFill = false;
          while (true) {
            const waited = await withSignals([lifetime, this.stopped.signal], either => gate.waitCooldown(either, cooldown, deadline));
            if (waited) {const previous=phase;phase='cooldown';try{await check();}finally{phase=previous;}}
            if (catalog && !delivery) {
              const latest = await this.options.accounts.readSecret(account.id).catch(() => null);
              if (JSON.stringify(latest) !== JSON.stringify(catalogSecret)) throw new ClientPolicyDenied();
              if (route.assigned || queuedForFill) await check();
            }
            if (admission.checkEnrollment) await admission.checkEnrollment();
            let fillsBusy = false;
            const started = await this.options.accounts.withSnapshot(accounts => {
              lifetime.throwIfAborted();
              this.assertClientCredential(admission.credential ?? null, admission.accountScope);
              if (admission.accountScope) {
                if (!clientRouteAllowed(route, admission.accountScope,account.id,this.options.now())) throw new EgressUnavailable('scope_denied', { phase: 'admission' });
              }
              const {eligible:current, withheld, admitted} = this.eligibleEntries(adapter.provider, admission.projectId,
                accounts.filter(a=>inClientScope(a.id,admission.accountScope)), admission.family, this.options.now(), admission.purpose, admission.freeTier, admission.quotaException(), admission.client?.reserve, admission.allowUnknownResetProbe);
              const reserved = withheld.get(account.id);
              if (reserved) throw new ClientReserveDenied(reserved);
              // A client with an account scope has an answer of its own, by `quotaAccount`.
              if (!admission.accountScope && !current.some(entry => entry.account.id === account.id) &&
                  admitted.some(entry => entry.account.id === account.id)) throw new QuotaReachedDenied();
              if (!current.some(entry => entry.account.id === account.id))
                throw new ClientPolicyDenied(admission.accountScope ? accounts.find(a => a.id === account.id && scopedProvider(a.provider)) : undefined);
              admission.assertModelRule?.(accounts);
              if (!upstreamStarted) admission.assertModelOpen();
              // Metadata serialization can outlast admission: never start new work after its deadline.
              if (this.options.now() >= deadline) throw new AdmissionUnavailable("POOL_QUEUE_TIMEOUT");
              // Snapshot acquisition is asynchronous: another response may have set a hold.
              if ((cooldown() ?? 0) > this.options.now()) return null;
              this.stopped.signal.throwIfAborted();
              this.options.maintenance?.assertAllowed();
              if (!upstreamStarted) {
                if (admission.health) {
                  const {projectId,model,enforce}=admission.health;
                  finishHealth=this.codexHealth.begin(projectId,account.id,model,enforce);
                  if (!finishHealth) throw new EgressUnavailable('health_blocked', { phase: 'admission' });
                }
                admission.onDispatch?.();
                upstreamStarted = true;
                if (!auxiliary) this.dispatchedByAccount.set(account.id, (this.dispatchedByAccount.get(account.id) ?? 0) + 1);
                this.observe(trace,{event:'attempt',attempt,accountId:account.id,
                  ...(admission.health?.breakerReserve
                    ? {breaker:'reserve' as const} : {})});
              }
              if (account.provider === 'claude' && !counting) this.claudeStarts.dispatched(account.id, admission.freeTier ? null : this.options.quotas.get(account.id).heldUntil);
              phase='after-headers';
              if (transport) {
                const key = catalogIdentity(accounts);
                if (delivery) {
                  if (!catalogRead?.accept(key)) throw new ClientPolicyDenied();
                  const known = catalogRead.result();
                  if (known && memory) memory.remember(memoryKey(account, kind!, route), {...known, accountId: account.id, kind: kind!});
                  return {response: send()};
                }
                if (!catalogTrace) throw new ClientPolicyDenied();
                catalogTrace.remainingMs = Math.max(0, deadline - this.options.now());
                const read = this.catalogs.read(account.id, key, lifetime, transport, catalogTrace,
                  () => abortable(this.catalogs.observe(account.id, send().then(response => {
                    if (response.status === 401 || response.status === 403) memory?.forget(account.id);
                    return response;
                  })), transport.signal),
                  {gzip: acceptsCatalogGzip(request.headers), plain: acceptsPlainCatalog(request.headers), background}, () => {
                    // The download owns the slot from here on.
                    const slot = fillSlot ?? this.catalogFills.tryAcquire(account.id, background);
                    fillSlot = null;
                    return slot;
                  });
                if (!read) { fillsBusy = true; phase = 'before-dispatch'; return null; }
                catalogRead = read;
                // Waited for a slot, then found a download to share.
                fillSlot?.();
                fillSlot = null;
                return {response: read.response};
              }
              return {response: account.provider === 'codex' ? this.catalogs.observe(account.id, send()) : send()};
            });
            if (started.value !== null) return started.value.response;
            if (fillsBusy) {
              // Every access check above, Guard included, runs again after this wait.
              queuedForFill = true;
              catalogTrace?.mark('queue');
              fillSlot = await withSignals([lifetime, this.stopped.signal], either => this.catalogFills.acquire(account.id, either, () => null, deadline, background));
              catalogTrace?.mark('guard');
            }
          }
        };
      const admit = async (send:()=>Promise<Response>, delivery = false) => {
        try { return await admitOnce(send, delivery); }
        catch (error) {
          fillSlot?.();
          fillSlot = null;
          throw error;
        }
      };
      const admitOnRoute = admission.accountScope !== undefined ||
        (route.assigned && (catalog || admission.assertModelRule !== undefined || admission.client?.reserve !== undefined));
      const routeAdmission = admitOnRoute ? admit : async (send: () => Promise<Response>) => {
        this.assertClientCredential(admission.credential ?? null);
        return send();
      };
      const routeFetch = route.fetch(this.requiresIpv4(account.provider), routeAdmission, admission.accountScope && route.assigned ? {
        reserveRetry: () => {
          if (admission.egressRetry.used) return false;
          admission.egressRetry.used = true;
          return true;
        },
        recheck: async () => {
          phase = 'before-dispatch';
          await check();
          await route.prepareScope?.();
        },
        onFailure: (error, stage, egressAttempt, elapsedMs) => {
          this.options.onUpstreamError(account.provider, error, {
            stage, egressAttempt, elapsedMs: Math.round(elapsedMs), requestId: trace.requestId,
            transport: 'ipv4', operation: 'model',
          });
        },
      } : undefined);
      if (admission.requireAssignedRoute && routeFetch === undefined) throw new EgressUnavailable('transport_missing', { phase: 'dispatch' });
      // An assigned catalog route reads Guard in admit(), after its host is prepared and
      // right before the transport starts. A second read just before it proves nothing more.
      const flightCheck = catalog && route.assigned && admitOnRoute
        ? async () => { if (phase === 'after-headers') await check(); } : check;
      const opening = this.networkFlights.fetch(account.provider,url, {
          method,
          headers,
          ...(catalog ? { keepEncoding: true } : {}),
          ...(method === "GET" || method === "HEAD"
            ? {}
            : { body: upstreamBody }),
          signal: transport?.signal ?? controller.signal,
        },'before-response', admitOnRoute?undefined:admit,flightCheck,routeFetch,(error,bytesRead)=>{
          this.options.onUpstreamError(account.provider,error,{
            elapsedMs:Math.max(0,this.options.now()-openedAt),transport:this.requiresIpv4(account.provider)?"ipv4":"default",
            stage:"response_body",operation:"model",requestId:trace.requestId,bytesRead,
            ...(error instanceof GuardRequiredError && error.failureReason ? {guardReason:error.failureReason}:{}),
          });
        },account.provider==='cursor'&&/^agent\.v[0-9]+\.AgentService\/Run(?:SSE|Poll)?$/.test(rpc??'')?{requestId:trace.requestId,threadId:trace.threadId}:undefined)
        .catch((cause: unknown) => {
          if (cause instanceof ModelRulesChanged || cause instanceof PoolMaintenanceError || cause instanceof EgressUnavailable || cause instanceof VpnRequiredError || cause instanceof ClientPolicyDenied || cause instanceof AdmissionUnavailable) throw cause;
          throw new UpstreamConnectionError("Upstream connection failed.", {
            cause,
          });
        });
      const deliverCatalog = async (owner: AbortController) => {
        let delivered = false;
        try {
          const response = await abortable(opening, lifetime);
          catalogTrace?.step('policy');
          await abortable(admit(() => Promise.resolve(response), true), lifetime);
          lifetime.throwIfAborted();
          catalogTrace?.step('handover');
          delivered = true;
          return response;
        } finally {
          if (catalogRead) catalogRead.close();
          else owner.abort();
          // A disconnected leader may leave the shared transport running.
          if (!delivered) void opening.then(r => r.body?.cancel(), () => {}).catch(() => {});
        }
      };
      const response = transport ? await deliverCatalog(transport) : await opening.finally(() => {
        // Made for this account only: the next attempt gets its own.
        if (admission.ownBody || upstreamBody !== body.buffer) releaseBody(upstreamBody);
      });
      upstreamStatus=response.status;
      let forwarded=response;
      if(response.ok&&adapter.transformResponse){
        try{forwarded=adapter.transformResponse(request,response,controller.signal);}
        catch{controller.abort();void response.body?.cancel().catch(()=>undefined);throw new UpstreamConnectionError('Invalid provider response');}
      }
      const responses = account.provider === 'codex' && mountedPathSuffix(request, 'v1/') === 'responses';
      if (responses) {
        const mime=forwarded.headers.get('content-type');
        metrics.upstream_content_type=upstreamContentType(mime);
      }
      const inspected = responses
        ? await inspectCodexSse(forwarded, {
            inferEventStream: request.method==='POST' && mountedPathSuffix(request)==='v1/responses',
            maxWaitMs: replayPrelude ? Math.max(0, replayPrelude.deadline - performance.now()) : 0,
            onJsonCompleted: ()=>{ completed=true; },
            onUsage: counted=>{ tokens=counted; },
            requestBytes, signal:controller.signal,
            onEvent: event=>{
              const ms=Math.max(0,this.options.now()-openedAt);
              if (event==='output') metrics.firstOutputMs ??= ms;
              else if (event==='response.completed') completed=true;
              else {metrics.firstFailureMs ??= ms; metrics.codexFailureEvent=event;}
            },
            onFailure: (beforeOutput,type)=>{early ||= beforeOutput; metrics.codexErrorType ??= type;},
            onOverload: code => { codexSseOverload ??= code; },
          })
        : null;
      // Only read on the way: no wait, no retry and no health decision.
      const compact = trace.requestKind === 'compact' && account.provider === 'codex'
        ? await inspectCodexSse(forwarded, {maxWaitMs:0, requestBytes, signal:controller.signal, onUsage:counted=>{ tokens=counted; }})
        : null;
      admission.retry.reason ??= inspected?.reason;
      return {
        response: inspected?.response ?? compact?.response ?? forwarded, controller, release,
        inferredEventStream: inspected?.eventStream,
        inspectedCodexResponses: inspected !== null, codexEarlyOverload: inspected?.overload ?? null,
        ...(adapter.provider === 'cursor' && /^agent\.v[0-9]+\.AgentService\/Run(?:SSE|Poll)?$/.test(rpc ?? '') ? {poolRequestId:trace.requestId} : {}),
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** The one place where the address for the access of an account is made. */
  private upstreamUrl(adapter: ProviderAdapter, request: Request, wire?: RequestWire, account?: Account, secret?: AccountSecret): URL {
    const url = adapter.upstreamUrl(request, this.options.getSettings(), wire, account, secret);
    if (!this.options.upstreamHosts.allows(adapter.provider, url)) throw new UpstreamAddressDenied();
    return url;
  }

  private clientResponse(upstream: UpstreamResult, allowSseError: boolean, audience: Audience, own = false): Response {
    const headers = returnedHeaders(upstream.response.headers, audience, { own });
    // Repair only the outgoing header. Stream error handling and observations
    // must continue to use the original upstream MIME.
    if (upstream.inferredEventStream) headers.set('content-type','text/event-stream');
    if (upstream.poolRequestId) headers.set("x-bb-pool-request-id", upstream.poolRequestId);
    const seen: Uint8Array[] = [];
    let seenBytes = 0;
    const ended = () => {
      const tell = upstream.refused;
      upstream.refused = undefined;
      tell?.(Buffer.concat(seen).toString());
    };
    if (upstream.response.body === null) {
      upstream.release();
      ended();
      return new Response(null, {
        status: upstream.response.status,
        statusText: upstream.response.statusText,
        headers,
      });
    }
    const reader = upstream.response.body.getReader();
    const eventStream = allowSseError &&
      upstream.response.headers
        .get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase() === "text/event-stream";
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            upstream.release();
            ended();
            controller.close();
          } else {
            if (upstream.refused && seenBytes < MAX_REFUSAL_BYTES) {
              const part = chunk.value.slice(0, MAX_REFUSAL_BYTES - seenBytes);
              seen.push(part);
              seenBytes += part.byteLength;
            }
            controller.enqueue(chunk.value);
          }
        } catch (error) {
          upstream.release("error");
          ended();
          if (!eventStream) {
            controller.error(
              error instanceof Error ? error : new Error(String(error)),
            );
            return;
          }
          controller.enqueue(
            new TextEncoder().encode(
              `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: errorMessage(error) } })}\n\n`,
            ),
          );
          controller.close();
        }
      },
      async cancel() {
        upstream.controller.abort();
        await reader.cancel().catch(() => undefined);
        upstream.release();
        ended();
      },
    });
    return new Response(body, {
      status: upstream.response.status,
      statusText: upstream.response.statusText,
      headers,
    });
  }

  private errorResponse(adapter: ProviderAdapter, request: Request, status: number, message: string, headers?: HeadersInit): Response {
    return adapter.errorResponse(status, message, headers, request);
  }

  /** The owner has limited the models of this provider, and the one of this request is not among them. */
  private closedModelResponse(adapter: ProviderAdapter, request: Request, model: string | null | undefined, caller: ModelCaller): Response | null {
    // Catalogs and the settings of a client name no model and spend nothing.
    if (["GET", "HEAD"].includes(request.method) && !isModelRequest(request, adapter.provider)) return null;
    const open = this.options.modelAccess?.closed(adapter.provider, model, caller);
    return open ? this.errorResponse(adapter, request, MODEL_CLOSED_STATUS, modelClosedText(adapter.upstreamName, adapter.provider, model, open),
      { "x-bb-pool-error": MODEL_CLOSED_CODE }) : null;
  }

  /** The account a manual choice or an enforced session pin names is one the rules keep off this model. That is
   * a conflict to report, never an account to switch to silently; it names no account but the caller's choice. */
  private modelRuleConflictResponse(adapter: ProviderAdapter, request: Request, model: string | null, reason: ModelRuleReason): Response {
    const [ru, en] = typeof model === "string" && MODEL_ID.test(model) ? [`модель ${model}`, `model ${model}`] : ["эту модель", "this model"];
    const why: Record<ModelRuleReason, readonly [string, string]> = {
      "model-rule-denied": ["правило моделей запрещает её на этом аккаунте", "a model rule denies it on this account"],
      "model-rule-not-allowed": ["правило моделей ограничивает этот аккаунт списком моделей, где её нет", "a model rule limits this account to a list of models without it"],
      "model-rule-pinned-elsewhere": ["правило моделей закрепляет её за другим аккаунтом", "a model rule pins it to another account"],
    };
    const [whyRu, whyEn] = why[reason];
    return this.errorResponse(adapter, request, 409,
      `Выбранный для сессии аккаунт не может обслуживать ${ru}: ${whyRu}. Выберите другой аккаунт или «Автоматически». / The account chosen for this session cannot serve ${en}: ${whyEn}. Choose another account or Automatic.`,
      { "x-bb-pool-error": "POOL_MODEL_RULE_CONFLICT" });
  }

  /** The model is pinned by a rule and no pinned account can serve now: say so, with the reason and when it
   * clears, so the caller knows it was the pinned account's quota and can start something else. It describes
   * the caller's own pinned accounts only, and names the model only when it has the shape of a model id. */
  private pinnedUnavailableResponse(adapter: ProviderAdapter, request: Request, model: string | null, pinned: readonly Account[], family: ModelFamily, exempt: boolean,
    caller: { threadId: string | null; projectId: string | null; purpose?: "autopilot" }, audience: Audience): Response {
    const now = this.options.now();
    this.rememberQuotaRefusal(caller.threadId, { provider: adapter.provider, projectId: caller.projectId, family,
      purpose: caller.purpose, exempt, accountIds: pinned.map(account => account.id) });
    const settings = this.options.getSettings();
    const details = pinned.map(account => {
      const quota = this.options.quotas.get(account.id);
      const reset = quota.error !== null ? null : blockingResetAt(quota, family, exempt ? 1 : policyThresholds(account, settings, quota, now), now);
      const held = quota.heldUntil !== null && quota.heldUntil > now ? quota.heldUntil : null;
      const reason = !account.enabled ? "отключён / disabled" : quota.error !== null ? "ошибка аккаунта / account error" : held !== null ? "временно удерживается / temporarily held" : isMonthlyQuotaExhausted(quota, now) ? "месячный лимит / monthly limit" : "нет квоты / no quota";
      const until = reset ?? held;
      return { account, label: account.label, reason, until: until !== null && until > now ? until : null };
    });
    const soonest = Math.min(...details.map(item => item.until ?? Number.POSITIVE_INFINITY));
    // The holder of an issued key learns why and until when, not whose account it is.
    const unnamed = audience === "bb" ? [] : ["другим аккаунтом", "another account"];
    const [textRu, textEn] = [0, 1].map(language => details.map(item =>
      `${unnamed[language] ?? item.label} (${item.reason}${item.until === null ? "" : " до / until " + new Date(item.until).toISOString()})`).join(", "));
    const [ru, en] = typeof model === "string" && MODEL_ID.test(model) ? [`Модель ${model}`, `Model ${model}`] : ["Эта модель", "This model"];
    const first = details.find(item => item.until === soonest) ?? details[0], opensAt = first?.until ?? null;
    const limit = first && first.account.enabled ? this.closingLimit(first.account, family, now, opensAt, exempt) : null;
    const response = this.errorResponse(adapter, request, 429,
      `${ru} закреплена правилом моделей за ${textRu}; другие аккаунты её не обслуживают. Дождитесь этого аккаунта или выберите другую модель / ${en} is pinned by a model rule to ${textEn}; no other account may serve it. Wait for that account or choose another model.`,
      { "x-bb-pool-error": "POOL_MODEL_PINNED_UNAVAILABLE",
        ...(Number.isFinite(soonest) ? { "retry-after": String(Math.max(1, Math.ceil((soonest - now) / 1000))) } : {}) });
    this.refusalFacts.set(response, { opensAt, ...(limit && { window: limit.window, used: limit.used, limit: limit.limit, step: limit.step, readAt: limit.readAt }) });
    return response;
  }

  /** What a refusal says, for the history. */
  private readonly refusalFacts = new WeakMap<Response, RefusalFacts>();

  private rememberQuotaRefusal(threadId: string | null, need: QuotaNeed): void {
    if (threadId === null) return;
    this.quotaRefusals.delete(threadId);
    if (this.quotaRefusals.size >= 256) this.quotaRefusals.delete(this.quotaRefusals.keys().next().value!);
    this.quotaRefusals.set(threadId, { need, at: this.options.now() });
  }

  /** What the chat was refused for quota a moment ago. Older refusals belong to another turn. */
  quotaRefusal(threadId: string, provider: PoolProvider): QuotaNeed | null {
    const last = this.quotaRefusals.get(threadId);
    return last && last.need.provider === provider && this.options.now() - last.at < QUOTA_REFUSAL_FRESH_MS ? last.need : null;
  }

  /** The first moment from `from` (now) up to `until` when the ordinary selection rules leave one of the accounts
   * that the need names. Null: none is known. Nothing is read from a provider. */
  async quotaAvailableAt(need: QuotaNeed, until: number, from?: number): Promise<number | null> {
    return this.quotaOpening(need, await this.options.accounts.list(), from ?? this.options.now(), until)?.at ?? null;
  }

  /** The account that opens first, and when. Every account is judged by itself, as in the selection. */
  private quotaOpening(need: QuotaNeed, all: readonly Account[], now: number, until = Number.POSITIVE_INFINITY): { at: number; account: Account } | null {
    let first: { at: number; account: Account } | null = null;
    for (const account of all) {
      if (account.provider !== need.provider || !need.accountIds.includes(account.id)) continue;
      const at = this.openingMoments(need, account, now, until).find(at => this.eligibleEntries(need.provider, need.projectId, [account],
        need.family, at, need.purpose, false, need.exempt).eligible.some(({ quota }) => (quota.heldUntil ?? 0) <= at));
      if (at !== undefined && (first === null || at < first.at)) first = { at, account };
    }
    return first;
  }

  /** The moments at which an account may open, in order. */
  private openingMoments(need: QuotaNeed, account: Account, now: number, until: number): number[] {
    const settings = this.options.getSettings(), quota = this.options.quotas.get(account.id);
    const moments = new Set([now]);
    for (const at of [quota.heldUntil, quota.fiveHourResetAt, quota.sevenDayResetAt, quota.familyWeekly[need.family]?.resetAt,
      ...quota.limitWindows.map(window => window.resetAt)]) if (at && at > now) moments.add(at);
    const member = budgetAccount({ ...account, role: projectRole(account, need.projectId) }, settings);
    for (let at = now, step = 0; step < 12; step++) {
      const change = currentWeeklyBudget(member, quota, at)?.nextChangeAt;
      if (!change || change <= at) break;
      moments.add(at = change);
    }
    // A cap grows until the reset, and a window may reset while the schedule is closed.
    for (const from of [...moments]) {
      const grown = capOpensAt(member, quota, from, { restDays: settings.restDays, offsetMinutes: -new Date(from).getTimezoneOffset() });
      if (grown !== null) moments.add(grown);
    }
    for (const from of [...moments]) for (let day = 0; day < 8; day++) {
      // From just before the minute, or an interval that starts in it is passed over every day.
      const open = scheduleOpenings(account.policy, Math.floor(from / 60_000) * 60_000 - 1 + day * 86_400_000).filter(at => scheduleAllows(account.policy, at));
      if (open.length === 0) continue;
      moments.add(Math.min(...open));
      break;
    }
    // With a limit, look in between as well. A refusal has none: its reset may be years away.
    if (Number.isFinite(until)) for (let at = now + QUOTA_SCAN_MS; at <= until; at += QUOTA_SCAN_MS) moments.add(at);
    return [...moments].filter(at => at >= now && at <= until).sort((left, right) => left - right);
  }

  /** The limit that closes an account: of several, the one that keeps it closed the longest. */
  private closingLimit(account: Account, family: ModelFamily, now: number, opensAt: number | null, exempt: boolean) {
    const settings = this.options.getSettings(), q = this.options.quotas.get(account.id), member = budgetAccount(account, settings);
    const limitsAt = (at: number): QuotaThresholds => exempt ? { other: 1, fiveHour: 1, weekly: 1 } : policyThresholds(account, settings, q, at);
    type Name = NonNullable<RefusalFacts["window"]>;
    const windows: { name: Name; used: number | null; reset: number | null; readAt: number | null; limit: (limits: QuotaThresholds) => number; weekly?: boolean }[] = [
      { name: "5h", used: q.fiveHourUtilization, reset: q.fiveHourResetAt, readAt: q.observedAt, limit: l => l.fiveHour },
      { name: "week", used: q.sevenDayUtilization, reset: q.sevenDayResetAt, readAt: q.observedAt, limit: l => l.weekly, weekly: true },
      { name: "week", used: q.familyWeekly[family]?.utilization ?? null, reset: q.familyWeekly[family]?.resetAt ?? null, readAt: q.observedAt, limit: l => l.familyWeekly ?? l.weekly },
      ...q.limitWindows.map(w => ({ name: (w.windowMinutes === 300 ? "5h" : w.windowMinutes === 10_080 ? "week" : w.windowMinutes === MONTHLY_WINDOW_MINUTES ? "month" : "other") as Name,
        used: w.utilization, reset: w.resetAt, readAt: w.observedAt, limit: (l: QuotaThresholds) => thresholdFor(l, w.windowMinutes), weekly: w.windowMinutes === 10_080 })),
    ];
    const closedAt = (at: number) => windows.filter(w => w.used !== null && w.used >= w.limit(limitsAt(at)) && (w.reset === null || w.reset > at));
    const closed = closedAt(now), found = (opensAt !== null ? closedAt(opensAt - 1)[0] : closed.find(w => w.reset === null)) ?? closed[0];
    if (!found) return null;
    return { window: found.name, used: found.used!, limit: found.limit(limitsAt(now)), readAt: found.readAt, step: found.weekly ? weeklyStep(member, q, now) : null,
      providerRule: found.weekly === true && !account.weeklyBudget && currentWeeklyBudget(member, q, now) !== null };
  }

  private noEligibleResponse(
    accounts: readonly Account[],
    family: ModelFamily,
    adapter: ProviderAdapter,
    projectId: string | null,
    request: Request,
    threadId: string | null,
    purpose: "autopilot" | undefined,
    exempt: boolean,
    plugin: boolean,
    blockedByPin?: "thread" | "external",
  ): Response {
    const refusal = (status: number, code: string, message: string, pinnedReason: string, facts?: RefusalFacts) => {
      if (blockedByPin) {
        message = `${adapter.upstreamName}: Закреплённый за этим разговором аккаунт недоступен / The account pinned to this conversation is unavailable. ${pinnedReason}` +
          " Другие разрешённые аккаунты доступны, но автоматический переход между выходами выключен" +
          " / Other permitted accounts are available, but automatic switching between exits is disabled (pinnedFailover=false).";
        if (blockedByPin === "thread") {
          message += " Выберите другой аккаунт через «Пул» в шапке треда или включите «Переход между выходами» в настройках Pooler" +
            " / Choose another account via Pool in the thread header or enable switching between exits in Pooler settings.";
        }
      }
      const response = this.errorResponse(adapter, request, status, message, {"x-bb-pool-error": code});
      if (facts) this.refusalFacts.set(response, facts);
      return response;
    };
    accounts = accounts.filter(account => purpose !== "autopilot" || account.autopilotAllowed);
    if (purpose === "autopilot" && !accounts.some(account => account.enabled)) {
      return refusal(403, "POOL_ACCOUNT_POLICY", "No enabled account is allowed for this client purpose.",
        "Ограничение по назначению клиента / Client purpose restriction.");
    }
    const enabled = accounts.filter(account => account.enabled);
    accounts = accounts.filter(account => projectTier(account, projectId) !== null);
    if (enabled.length > 0 && !accounts.some(account => account.enabled)) {
      return refusal(403, "POOL_PROJECT_RESTRICTED", "No enabled account is allowed for this project context.",
        "Доступ для проекта закрыт / Project access denied.");
    }
    if (!accounts.some((account) => account.enabled)) {
      return refusal(503, "POOL_NO_ACCOUNTS", "Account Pooler has no enabled account",
        "Аккаунт выключен или недоступен этому клиенту / Account disabled or unavailable to this client.");
    }
    const now = this.options.now();
    if (!accounts.some(account => account.enabled && (account.drainOnce || scheduleAllows(account.policy, now)))) {
      return refusal(403, "POOL_SCHEDULE_RESTRICTED", "Every enabled account is outside its allowed schedule.",
        "Вне разрешённого расписания / Outside the allowed schedule.");
    }
    const allowed = accounts;
    accounts = accounts.filter(account => account.enabled && (account.drainOnce || scheduleAllows(account.policy, now)));
    if (accounts.every(account => this.options.quotas.get(account.id).error !== null)) {
      return refusal(403, "POOL_ACCOUNT_UNAVAILABLE",
        `${adapter.upstreamName}: accounts have stored credential or connection errors. Check their cards.`,
        "Ошибка входа или подключения / Credential or connection error.");
    }
    const need: QuotaNeed = { provider: adapter.provider, projectId, family, purpose, exempt,
      accountIds: allowed.map(account => account.id) };
    this.rememberQuotaRefusal(threadId, need);
    const settings = this.options.getSettings();
    // A provider-wide denial names no time, and the end of its evidence is not an opening.
    const found = this.quotaOpening(need, allowed.filter(account => !freshCodexDenial(this.options.quotas.get(account.id), now)), now);
    const opening = found !== null && found.at > now ? found : null;
    // A refusal, not a rate limit with a hint to wait: short pacing has already been sat
    // out by the selector, so anything reaching here needs a decision from the caller. A
    // 429 carrying `retry-after` was worse than useless — coding agents honour it in
    // silence, and an exhausted weekly quota looked like a hang with no error at all.
    const usable = accounts.filter(account => this.options.quotas.get(account.id).error === null);
    const quotaBlocked = usable.every(account => {
      const quota = this.options.quotas.get(account.id);
      return isQuotaExhausted(quota, family, exempt ? 1 : policyThresholds(account, settings, quota, now), now);
    });
    const providerSpent = quotaBlocked && usable.every(account => isQuotaExhausted(this.options.quotas.get(account.id), family, 1, now));
    const monthlySpent = providerSpent && usable.length > 0 && usable.every(account => isMonthlyQuotaExhausted(this.options.quotas.get(account.id), now));
    const upstreamHeld = !quotaBlocked && usable.length>0 && usable.every(account => (this.options.quotas.get(account.id).heldUntil??0)>now);
    const reason = providerSpent ? "POOL_QUOTA_EXHAUSTED" : quotaBlocked ? "POOL_QUOTA_THRESHOLD" : upstreamHeld ? "POOL_ACCOUNT_HELD" : "POOL_ACCOUNT_POLICY";
    const message = upstreamHeld
      ? `${adapter.upstreamName}: пул временно не использует аккаунты / Accounts temporarily held by Pooler.`
      : monthlySpent
      ? `${adapter.upstreamName}: месячный лимит провайдера исчерпан / Provider monthly limit exhausted.`
      : providerSpent
      ? `${adapter.upstreamName}: лимит провайдера исчерпан / Provider quota exhausted.`
      : quotaBlocked ? `${adapter.upstreamName}: достигнут порог квоты в настройках пула / Pool quota threshold reached.`
      : `${adapter.upstreamName}: нет доступных аккаунтов по настройкам пула / No eligible account under pool policy.`;
    const pinnedReason = upstreamHeld ? "Временная пауза / Account temporarily held."
      : monthlySpent ? "Месячный лимит аккаунта исчерпан / Account monthly limit exhausted."
      : providerSpent ? "Квота аккаунта исчерпана / Account quota exhausted."
      : quotaBlocked ? "Достигнут порог квоты / Pool quota threshold reached."
      : "Ограничение настроек пула / Pool policy restriction.";
    let details = "";
    const facts: RefusalFacts = { opensAt: opening?.at ?? null };
    if (quotaBlocked) {
      // The share, the threshold and the time belong to one account: the one that opens first.
      const account = opening?.account ?? usable.find(account => !isQuotaExhausted(this.options.quotas.get(account.id), family, 1, now)) ?? usable[0];
      const limit = account ? this.closingLimit(account, family, now, facts.opensAt!, exempt) : null;
      if (limit) {
        const { providerRule, ...shown } = limit;
        Object.assign(facts, shown);
        if (!providerSpent) {
          details += ` Использовано / used ${Number((limit.used * 100).toFixed(2))}%, порог / threshold ${Number((limit.limit * 100).toFixed(2))}%.`;
          if (providerRule) details += " Общее правило / Provider weekly rule.";
        }
      }
    }
    // OpenCode ACP treats 403 as an authentication failure. Only known quota
    // refusals for pooled OpenCode threads use a terminal, non-retryable 400.
    const openCodeQuota = threadId !== null && quotaBlocked &&
      (adapter.provider === "kimi" || adapter.provider === "zai" || adapter.provider === "opencode-go" || adapter.provider === "neuraldeep");
    if (opening) {
      const time = new Date(opening.at).toISOString();
      details += ` Откроется / Opens: ${openCodeQuota ? `${time.slice(0, 10)} ${time.slice(11, 16)} UTC` : time}.`;
    } else if (quotaBlocked || upstreamHeld) {
      details += " Когда откроется, неизвестно / Opening time unknown.";
    }
    // So does bb harness, which reaches the pool as a plugin.
    const status = openCodeQuota || (plugin && quotaBlocked) ? 400 : 403;
    return refusal(status, reason, message + details, pinnedReason + details, facts);
  }

  private markError(accountId: string, message: string): void {
    const quota = this.options.quotas.get(accountId);
    this.options.quotas.put({ ...quota, error: message.slice(0, 1_000) });
  }

  private releasePacing(accountId: string, pacing: PacingFlight): void {
    if (this.pacingByAccount.get(accountId) === pacing)
      this.pacingByAccount.delete(accountId);
  }

  private adapter(provider: PoolProvider): ProviderAdapter {
    const adapter = this.options.adapters.get(provider);
    if (adapter === undefined)
      throw new Error(`Missing ${provider} Account Pooler adapter.`);
    return adapter;
  }

  private increment(accountId: string): void {
    this.inFlightByAccount.set(
      accountId,
      (this.inFlightByAccount.get(accountId) ?? 0) + 1,
    );
  }

  private decrement(accountId: string): void {
    const next = Math.max(0, (this.inFlightByAccount.get(accountId) ?? 1) - 1);
    if (next === 0) this.inFlightByAccount.delete(accountId);
    else this.inFlightByAccount.set(accountId, next);
  }

  /** An answer for this BB thread is on its way. */
  answersThread(threadId: string): boolean {
    return this.answersByThread.has(threadId);
  }

  inFlightCount(): number {
    let total = 0;
    for (const count of this.inFlightByAccount.values()) total += count;
    return total;
  }
}

export function createHub(options: {
  maintenance?: PoolMaintenance;
  codexResetSignals?: CodexResetSignals;
  accountRoute?: (accountId:string,sessionKey?:string|null)=>Promise<AccountRoute>;
  allowsReserve?: (sessionKey:string)=>boolean;
  quotaRouteMatches?: AccountEgress["quotaRouteMatches"];
  manualRouteAccount?: (sessionKey:string)=>Promise<string|null>;
  pinnedRouteAccount?: (sessionKey:string)=>string|null;
  routeCompatible?: (accountId:string,sessionKey:string|null)=>boolean;
  route: string;
  accounts: AccountStore;
  quotas: QuotaStore;
  affinity: PoolAffinityStore;
  /** The project of this plugin of BB, or null when the plugin is not on. Without it no plugin is served. */
  admitPlugin?: (principal: string, provider: PoolProvider) => Promise<PluginAccess | null>;
  isMachineToken?: (token: string | null) => boolean;
  isHostEnrolled?: (hostId: string, signal: AbortSignal) => Promise<boolean>;
  hubTokens: HubOptions["hubTokens"];
  clientUsage?: HubOptions["clientUsage"];
  catalogMemory?: HubOptions["catalogMemory"];
  onClientLimit?: HubOptions["onClientLimit"];
  modelAccess?: HubOptions["modelAccess"];
  getSettings: () => AccountPoolConfig;
  /** By default the providers' own servers and what the settings name at the start. */
  upstreamHosts?: UpstreamHosts;
  vpnPayload?: (nowMs:number) => Promise<unknown>;
  guardCheck?: (provider:PoolProvider,waiter?:undefined,link?:(value:GuardLink)=>void)=>Promise<void|'direct'>;
  fetch?: typeof fetch;
  fetchIpv4?:typeof fetch;
  now?: () => number;
  refreshUrl?: string;
  codexRefreshUrl?: string;
  codexUsageUrl?: string;
  importClaudeCredentials?: () => Promise<ImportedClaudeCredentials>;
  importCodexCredentials?: () => Promise<ImportedCodexCredentials>;
  kimiUsagesUrl?: string;
  zaiUsagesUrl?: string;
  opencodeGoUsagesUrl?: string;
  cursorExchangeUrl?: string;
  cursorUsageUrl?: string;
  usageUrl?: string;
  profileUrl?: string;
  refreshStopMs?: number;
  openResponses?: ReturnType<typeof processOpenResponses>;
  maxAffinityBindings?: number;
  onAccountsChanged?: () => void;
  onUpstreamError?: HubOptions["onUpstreamError"];
  onCatalog?: HubOptions["onCatalog"];
  onCatalogTiming?: HubOptions["onCatalogTiming"];
  onEgressUnavailable?: HubOptions["onEgressUnavailable"];
  onQuotaFailure?: HubOptions["onQuotaFailure"];
  onCursorQuota?: HubOptions["onCursorQuota"];
  journal?: RequestJournal;
}): AccountPoolHub {
  const upstreamHosts = options.upstreamHosts ?? createUpstreamHosts("", keptOrigins(options.getSettings()));
  const adapters: ReadonlyMap<PoolProvider, ProviderAdapter> = new Map([
    [
      "claude",
      createClaudeAdapter({
        refreshUrl: options.refreshUrl ?? DEFAULT_REFRESH_URL,
        usageUrl: options.usageUrl ?? DEFAULT_USAGE_URL,
        profileUrl: options.profileUrl ?? DEFAULT_PROFILE_URL,
        importCredentials: options.importClaudeCredentials,
      }),
    ],
    [
      "codex",
      createCodexAdapter({
        refreshUrl: options.codexRefreshUrl ?? DEFAULT_CODEX_REFRESH_URL,
        usageUrl: options.codexUsageUrl ?? DEFAULT_CODEX_USAGE_URL,
        importCredentials: options.importCodexCredentials,
      }),
    ],
    [
      "kimi",
      createKimiAdapter({
        usagesUrl: options.kimiUsagesUrl ?? DEFAULT_KIMI_USAGES_URL,
      }),
    ],
    [
      "zai",
      createOpenAiCompatibleAdapter({
        provider: "zai",
        upstreamName: "Z.ai Coding Plan",
        mountPrefix: ZAI_MOUNT_PREFIX,
        upstreamBaseUrl: (settings) => settings.zaiUpstreamBaseUrl,
        usagesUrl: options.zaiUsagesUrl ?? DEFAULT_ZAI_USAGES_URL,
        parseUsages: zaiQuotaFromUsages,
      }),
    ],
    [
      "opencode-go",
      createOpenAiCompatibleAdapter({
        provider: "opencode-go",
        upstreamName: "OpenCode Go",
        mountPrefix: OPENCODE_GO_MOUNT_PREFIX,
        upstreamBaseUrl: (settings) => settings.opencodeGoUpstreamBaseUrl,
        freeUpstreamBaseUrl: (settings) => settings.opencodeFreeUpstreamBaseUrl,
        freeModels: OPENCODE_GO_FREE_MODELS,
        usagesUrl:
          options.opencodeGoUsagesUrl ?? DEFAULT_OPENCODE_GO_USAGES_URL,
        normalizeUpstreamPathSuffix: opencodeGoUpstreamPathSuffix,
        // Anthropic clients authenticate with x-api-key, not Bearer.
        inboundToken: (headers) => headers.get("x-api-key"),
        // The Go Messages wire authenticates upstream the Anthropic way too.
        upstreamApiKeyHeader: "x-api-key",
        parseUsages: opencodeGoQuotaFromUsages,
      }),
    ],
    [
      "neuraldeep",
      createOpenAiCompatibleAdapter({
        provider: "neuraldeep",
        upstreamName: "NeuralDeep",
        mountPrefix: "neuraldeep/",
        upstreamBaseUrl: (settings) => settings.neuraldeepUpstreamBaseUrl,
        usagesUrl: "https://api.neuraldeep.ru/v1/limits",
        // Strict chat session/week ratios and provider admission, not RPM totals
        // or a made-up weekly mapping for unrelated entitlements.
        parseUsages: (accountId,payload,previous,now) => ({...previous,accountId,providerBudgetEvidence:providerEvidenceFromUsage('neuraldeep',payload,now)}),
        guardWire: (suffix, wire) => suffix === "chat/completions" && !wire?.chat
          ? "NeuralDeep requires a Chat Completions messages array." : null,
      }),
    ],
    [
      "cursor",
      createCursorAdapter({
        exchangeUrl: options.cursorExchangeUrl ?? DEFAULT_CURSOR_EXCHANGE_URL,
        usageUrl: options.cursorUsageUrl ?? DEFAULT_CURSOR_USAGE_URL,
      }),
    ],
    ["devin", createDevinAdapter(() => {
      const base = options.getSettings().devinUpstreamBaseUrl;
      if (!upstreamHosts.allows("devin", new URL(base))) throw new Error("The address of Devin is not accepted.");
      return base;
    })],
    ["grok", createGrokAdapter()],
  ]);
  return new AccountPoolHub({
    maintenance: options.maintenance,
    codexResetSignals: options.codexResetSignals,
    route: options.route,
    accounts: options.accounts,
    quotas: options.quotas,
    journal:options.journal,
    onCatalog: options.onCatalog,
    onCatalogTiming: options.onCatalogTiming,
    onEgressUnavailable: options.onEgressUnavailable,
    onQuotaFailure: options.onQuotaFailure,
    onCursorQuota: options.onCursorQuota,
    affinity: options.affinity,
    maxAffinityBindings: options.maxAffinityBindings ?? MAX_AFFINITY_BINDINGS,
    hubTokens: options.hubTokens,
    clientUsage: options.clientUsage,
    catalogMemory: options.catalogMemory,
    onClientLimit: options.onClientLimit,
    modelAccess: options.modelAccess,
    isMachineToken: options.isMachineToken,
    isHostEnrolled: options.isHostEnrolled,
    admitPlugin: options.admitPlugin,
    getSettings: options.getSettings,
    upstreamHosts,
    vpnPayload: options.vpnPayload,
    guardCheck: options.guardCheck,
    adapters,
    quotaRouteMatches:options.quotaRouteMatches,
    fetch: options.fetch ?? fetch,fetchIpv4:options.fetchIpv4,accountRoute:options.accountRoute,manualRouteAccount:options.manualRouteAccount,allowsReserve:options.allowsReserve,pinnedRouteAccount:options.pinnedRouteAccount,routeCompatible:options.routeCompatible,
    now: options.now ?? Date.now,
    refreshStopMs: options.refreshStopMs ?? 3_000,
    openResponses: options.openResponses,
    onAccountsChanged: options.onAccountsChanged ?? (() => {}),
    onUpstreamError: options.onUpstreamError ?? (() => {}),
  });
}

function readBearer(value: string | null): string | null {
  if (value === null) return null;
  return /^Bearer\s+(.+)$/iu.exec(value)?.[1] ?? null;
}

function errorMessage(error: unknown): string {
  if (error instanceof AccountAuthorizationRequiredError) return error.accountMessage;
  return error instanceof Error ? error.message : String(error);
}

function waitForDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    timeout.unref();
    const abort = () => {
      clearTimeout(timeout);
      resolve();
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    operation.then(
      (result) => {
        signal.removeEventListener("abort", abort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
