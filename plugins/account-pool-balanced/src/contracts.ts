import { z } from "zod";
import { nativeKeptReasonSchema, type NativeKeptReason } from "./native-probe-wire.js";

export const NATIVE_MAX_CONCURRENT_SESSIONS = 24;
export const POOL_TOKEN_HEADER = "x-bb-account-pool-token";

export const providerSchema = z.enum([
  "claude",
  "codex",
  "kimi",
  "zai",
  "opencode-go",
  "opendesign",
  "neuraldeep",
  "agy",
  "cursor",
  "devin",
  "grok",
]);
export type PoolProvider = z.infer<typeof providerSchema>;

export const DEFAULT_ACCOUNT_POOL_CONFIG = {
  anthropicUpstreamBaseUrl: "https://api.anthropic.com",
  codexUpstreamBaseUrl: "https://chatgpt.com/backend-api/codex",
  kimiUpstreamBaseUrl: "https://api.kimi.com/coding/v1",
  zaiUpstreamBaseUrl: "https://api.z.ai/api/coding/paas/v4",
  opencodeGoUpstreamBaseUrl: "https://opencode.ai/zen/go/v1",
  opencodeFreeUpstreamBaseUrl: "https://opencode.ai/inference/openai/v1",
  opendesignUpstreamBaseUrl: "https://amr-link.open-design.ai/v1",
  neuraldeepUpstreamBaseUrl: "https://api.neuraldeep.ru/v1",
  cursorUpstreamBaseUrl: "https://api2.cursor.sh",
  devinUpstreamBaseUrl: "https://server.codeium.com",
  grokUpstreamBaseUrl: "https://api.x.ai/v1",
  maxConcurrentRequestsPerAccount: 2,
  codexScopedReplayWindowMs: 0,
  codexScopedReplayProjectId: null,
  claudeRequestStartIntervalMs: 0,
  nativeQuotaRefreshSeconds: 210,
  busyOverflow: true,
  pinnedFailover: false,
  switchThreshold: 0.98,
  fiveHourSwitchThreshold: null,
  weeklySwitchThreshold: null,
  routingStrategy: "sequential" as const,
  reserveDrainHours: 24,
  restDays: [0, 6],
  vpnOnlyProviders: ["codex", "claude", "cursor", "devin"] as PoolProvider[],
  vpnStatusFile: null as string | null,
  browserHostId: null as string | null,
  vpnGuardEnabled: false,
  vpnPolicyVersion:2 as const,
};

const httpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  }, "Must be an HTTP or HTTPS URL.");

const switchThresholdSchema = z
  .number()
  .positive("Must be greater than 0.")
  .max(1, "Must be at most 1.");


export const routingStrategySchema = z.enum(["sequential", "balanced"]);

export const accountRoleSchema = z.enum(["primary", "reserve"]);

const capFractionSchema = z
  .number()
  .min(0, "Must be at least 0.")
  .max(1, "Must be at most 1.");

export const accountCapSchema = z
  .object({ early: capFractionSchema, late: capFractionSchema })
  .strict()
  .refine((cap) => cap.early <= cap.late, "early must not exceed late.")
  .nullable();

const reserveDrainHoursSchema = z
  .number()
  .positive("Must be greater than 0.")
  .max(168, "Must be at most 168.");

const restDaysSchema = z
  .array(z.number().int().min(0).max(6))
  .refine(
    (days) => new Set(days).size === days.length,
    "Weekdays must be unique.",
  );

const nativeQuotaRefreshSecondsSchema = z.number().int().min(180).max(240);

const spendPercent = z.number().min(0).max(100);
const weeklyStep = z.object({
  hoursBeforeReset: z.number().int().min(1).max(167),
  ceiling: spendPercent,
}).strict();
export const weeklyRuleSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("fixed"), ceiling: spendPercent }).strict(),
  z.object({ mode: z.literal("scheduled"), ceiling: spendPercent, steps: z.array(weeklyStep).min(1).max(14) })
    .strict().refine(({ ceiling, steps }) => steps.every((step, index) => {
      const previous = steps[index - 1];
      return step.ceiling >= (previous?.ceiling ?? ceiling) &&
        (previous === undefined || step.hoursBeforeReset < previous.hoursBeforeReset);
    }), "Steps must be ordered by decreasing hours and nondecreasing ceilings"),
]);
export type WeeklyRule = z.infer<typeof weeklyRuleSchema>;

/** `agy` rules live under a storage key of their own: 0.4.166 refuses the other record over an unknown provider. */
const weeklyProvider = z.enum(["codex", "claude", "agy"]);
export const weeklyRulesSchema = z.partialRecord(weeklyProvider, weeklyRuleSchema);
const weeklyRuleChangeSchema = z.object({
  provider: weeklyProvider,
  expected: weeklyRuleSchema.nullable(),
  rule: weeklyRuleSchema.nullable(),
}).strict();

const codexHostCatalogs = z.array(z.object({
  hostId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
  projectId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
}).strict()).max(64).refine(rows => new Set(rows.map(r => r.hostId)).size === rows.length,
  'Only one discovery project per host');

const vpnOnlyProvidersSchema = z.array(providerSchema).max(providerSchema.options.length).refine(v => new Set(v).size === v.length);

export const accountPoolConfigSchema = z
  .object({
    anthropicUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.anthropicUpstreamBaseUrl,
    ),
    codexUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.codexUpstreamBaseUrl,
    ),
    kimiUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.kimiUpstreamBaseUrl,
    ),
    zaiUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.zaiUpstreamBaseUrl,
    ),
    opencodeGoUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.opencodeGoUpstreamBaseUrl,
    ),
    opencodeFreeUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.opencodeFreeUpstreamBaseUrl,
    ),
    opendesignUpstreamBaseUrl: httpUrlSchema.default(DEFAULT_ACCOUNT_POOL_CONFIG.opendesignUpstreamBaseUrl),
    neuraldeepUpstreamBaseUrl: httpUrlSchema.default(DEFAULT_ACCOUNT_POOL_CONFIG.neuraldeepUpstreamBaseUrl),
    cursorUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.cursorUpstreamBaseUrl,
    ),
    devinUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.devinUpstreamBaseUrl,
    ),
    grokUpstreamBaseUrl: httpUrlSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.grokUpstreamBaseUrl,
    ),
    nativeQuotaRefreshSeconds: nativeQuotaRefreshSecondsSchema.default(DEFAULT_ACCOUNT_POOL_CONFIG.nativeQuotaRefreshSeconds),
    claudeRequestStartIntervalMs: z.number().int().min(0).max(60_000).default(DEFAULT_ACCOUNT_POOL_CONFIG.claudeRequestStartIntervalMs),
    maxConcurrentRequestsPerAccount: z.number().int().min(1).max(32).default(DEFAULT_ACCOUNT_POOL_CONFIG.maxConcurrentRequestsPerAccount),
    codexHostCatalogs: codexHostCatalogs.optional(),
    codexScopedReplayWindowMs: z.number().int().min(0).max(12_000).default(0),
    codexScopedReplayProjectId: z.string().min(1).max(200).nullable().default(null),
    pinnedFailover: z.boolean().default(false),
    busyOverflow: z.boolean().default(DEFAULT_ACCOUNT_POOL_CONFIG.busyOverflow),
    switchThreshold: switchThresholdSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.switchThreshold,
    ),
    fiveHourSwitchThreshold: switchThresholdSchema.nullable().default(null),
    weeklySwitchThreshold: switchThresholdSchema.nullable().default(null),
    weeklyRules: weeklyRulesSchema.optional(),
    routingStrategy: routingStrategySchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.routingStrategy,
    ),
    reserveDrainHours: reserveDrainHoursSchema.default(
      DEFAULT_ACCOUNT_POOL_CONFIG.reserveDrainHours,
    ),
    restDays: restDaysSchema.default(DEFAULT_ACCOUNT_POOL_CONFIG.restDays),
    vpnOnlyProviders: vpnOnlyProvidersSchema.default(DEFAULT_ACCOUNT_POOL_CONFIG.vpnOnlyProviders),
    vpnStatusFile: z.string().min(1).nullable().default(null),
    browserHostId: z.string().min(1).max(160).nullable().default(null),
    vpnGuardEnabled: z.boolean().default(false),
    vpnPolicyVersion:z.literal(2).default(2),
  })
  .strip();

export type AccountPoolConfig = z.infer<typeof accountPoolConfigSchema>;

export const accountPoolConfigSetInputSchema = z
  .object({
    anthropicUpstreamBaseUrl: httpUrlSchema.optional(),
    codexUpstreamBaseUrl: httpUrlSchema.optional(),
    kimiUpstreamBaseUrl: httpUrlSchema.optional(),
    zaiUpstreamBaseUrl: httpUrlSchema.optional(),
    opencodeGoUpstreamBaseUrl: httpUrlSchema.optional(),
    opencodeFreeUpstreamBaseUrl: httpUrlSchema.optional(),
    opendesignUpstreamBaseUrl: httpUrlSchema.optional(),
    neuraldeepUpstreamBaseUrl: httpUrlSchema.optional(),
    cursorUpstreamBaseUrl: httpUrlSchema.optional(),
    devinUpstreamBaseUrl: httpUrlSchema.optional(),
    grokUpstreamBaseUrl: httpUrlSchema.optional(),
    maxConcurrentRequestsPerAccount: z.number().int().min(1).max(32).optional(),
    codexHostCatalogs: codexHostCatalogs.optional(),
    codexScopedReplayWindowMs: z.number().int().min(0).max(12_000).optional(),
    codexScopedReplayProjectId: z.string().min(1).max(200).nullable().optional(),
    nativeQuotaRefreshSeconds: nativeQuotaRefreshSecondsSchema.optional(),
    claudeRequestStartIntervalMs: z.number().int().min(0).max(60_000).optional(),
    busyOverflow: z.boolean().optional(),
    pinnedFailover: z.boolean().optional(),
    switchThreshold: switchThresholdSchema.optional(),
    fiveHourSwitchThreshold: switchThresholdSchema.nullable().optional(),
    weeklySwitchThreshold: switchThresholdSchema.nullable().optional(),
    weeklyRuleChange: weeklyRuleChangeSchema.optional(),
    routingStrategy: routingStrategySchema.optional(),
    reserveDrainHours: reserveDrainHoursSchema.optional(),
    restDays: restDaysSchema.optional(),
    vpnOnlyProviders: vpnOnlyProvidersSchema.optional(),
    vpnStatusFile: z.string().min(1).nullable().optional(),
    browserHostId: z.string().min(1).max(160).nullable().optional(),
    vpnGuardEnabled: z.boolean().optional(),
  })
  .strict();

export type AccountPoolConfigSetInput = z.infer<
  typeof accountPoolConfigSetInputSchema
>;

export interface AccountPoolConfigController {
  get: () => AccountPoolConfig;
  set: (input: AccountPoolConfigSetInput) => Promise<AccountPoolConfig>;
}

export const accountKindSchema = z.enum(["oauth", "api-key"]);
export const modelFamilySchema = z.enum([
  "fable",
  "sonnet",
  "opus",
  "haiku",
  "other",
]);

export type ModelFamily = z.infer<typeof modelFamilySchema>;

export const familyQuotaSchema = z
  .object({
    utilization: z.number().nullable(),
    resetAt: z.number().int().nullable(),
    status: z.string().nullable(),
    observedAt: z.number().int(),
    source: z.enum(["header", "usage"]),
  })
  .strict();

export type FamilyQuota = z.infer<typeof familyQuotaSchema>;

export const familyWeeklySchema = z
  .object({
    fable: familyQuotaSchema.nullable(),
    sonnet: familyQuotaSchema.nullable(),
    opus: familyQuotaSchema.nullable(),
    haiku: familyQuotaSchema.nullable(),
    other: familyQuotaSchema.nullable(),
  })
  .strict();

export type FamilyWeekly = z.infer<typeof familyWeeklySchema>;

export const EMPTY_FAMILY_WEEKLY: FamilyWeekly = {
  fable: null,
  sonnet: null,
  opus: null,
  haiku: null,
  other: null,
};

export const limitWindowSlotSchema = z.enum(["primary", "secondary"]);

export type LimitWindowSlot = z.infer<typeof limitWindowSlotSchema>;

export const limitWindowSchema = z
  .object({
    slot: limitWindowSlotSchema,
    windowMinutes: z.number().int().positive().nullable(),
    ...familyQuotaSchema.shape,
  })
  .strict();

export type LimitWindow = z.infer<typeof limitWindowSchema>;

/** A usage response is distinct from partial inference headers. Missing is never absent. */
export const codexUsageEvidenceSchema = z.object({
  source: z.literal("usage"), observedAt: z.number().int().nonnegative(),
  allowed: z.boolean().nullable(), limitReached: z.boolean().nullable(),
  primary: z.enum(["present", "absent", "unknown"]),
  secondary: z.enum(["present", "absent", "unknown"]),
}).strict();

export const resetCreditsSchema = z.object({
  availableCount: z.number().int().nonnegative(),
  credits: z.array(z.object({
    expiresAt: z.number().int().nullable(),
    title: z.string().nullable(),
    remaining: z.number().int().positive().optional(),
    limitTypes: z.array(z.string()).optional(),
    usableNow: z.boolean().optional(),
    requiresLimit: z.boolean().optional(),
  }).strict()).nullable(),
  observedAt: z.number().int().nonnegative(),
}).strict();

export type ResetCredits = z.infer<typeof resetCreditsSchema>;

const clockTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const accountPolicySchema = z.object({
  enabled: z.boolean(),
  fiveHourKeep: z.number().min(0).max(100).nullable().default(null),
  weeklyKeep: z.number().min(0).max(100).nullable().default(null),
  reserveDrainHours: reserveDrainHoursSchema.nullable().default(null),
  schedule: z.object({
    timeZone: z.string().refine(value => {
      try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
    }, 'Unknown timezone'),
    intervals: z.array(z.object({
      days: restDaysSchema.refine(days => days.length > 0, 'Select weekdays'),
      start: clockTimeSchema,
      end: clockTimeSchema,
    }).strict().refine(value => value.start !== value.end, 'Start and end must differ')).max(28),
  }).strict().nullable().default(null),
}).strict();
export type AccountPolicy = z.infer<typeof accountPolicySchema>;

export const weeklyBudgetSchema = z.object({
  rule: weeklyRuleSchema,
  override: z.object({
    ceiling: spendPercent,
    until: z.number().int().positive(),
    resetAt: z.number().int().positive(),
  }).strict().refine(value => value.until <= value.resetAt).nullable(),
}).strict();

/** An account of the pool. An Antigravity account of the official client has a name-like identifier instead of a UUID. */
export const accountRefSchema = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);

export const weeklyBudgetChangeSchema = z.object({
  accountId: accountRefSchema,
  expected: weeklyBudgetSchema.nullable(),
  change: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("rule"), rule: weeklyRuleSchema.nullable() }).strict(),
    z.object({ kind: z.literal("override"), ceiling: spendPercent, until: z.enum(["next-step", "reset"]) }).strict(),
    z.object({ kind: z.literal("clear-override") }).strict(),
  ]),
}).strict();
export type WeeklyBudgetChange = z.infer<typeof weeklyBudgetChangeSchema>;

export const accountProjectsSchema = z.object({
  onlySelected: z.boolean(),
  rules: z.array(z.object({
    projectId: z.string().min(1).max(200),
    role: z.enum(["inherit", "primary", "reserve"]),
  }).strict()).max(200),
}).strict().refine(value => new Set(value.rules.map(rule => rule.projectId)).size === value.rules.length,
  "Include each project only once");
export type AccountProjects = z.infer<typeof accountProjectsSchema>;

/** Providers whose HTTP request adapter exposes the requested model to the hub selector. */
export const MODEL_RULE_PROVIDERS = [
  "claude",
  "codex",
  "zai",
  "opencode-go",
  "opendesign",
  "neuraldeep",
  "grok",
] as const satisfies readonly PoolProvider[];
const MODEL_RULE_PROVIDER_SET: ReadonlySet<string> = new Set(MODEL_RULE_PROVIDERS);
export function modelRulesApply(provider: string): boolean {
  return MODEL_RULE_PROVIDER_SET.has(provider);
}

/** Per-account rules for which models an account may serve: `pin` sends a model to this account first,
 * `allow` limits the account to the listed models, `deny` keeps a model off the account. A pattern is an
 * exact model id or an id ending in `*` (a prefix). */
const MODEL_ID_SOURCE = "[A-Za-z0-9][A-Za-z0-9._:/-]{0,126}";
export const MODEL_ID = new RegExp(`^${MODEL_ID_SOURCE}$`, "u");
export const MODEL_PATTERN = new RegExp(`^${MODEL_ID_SOURCE}\\*?$`, "u");
export const modelRulesSchema = z.array(z.object({
  pattern: z.string().regex(MODEL_PATTERN),
  mode: z.enum(["pin", "allow", "deny"]),
  /** `pin` only: when the pinned account cannot serve now, let other accounts take the request. */
  fallback: z.boolean().optional(),
}).strict().refine(rule => rule.mode === "pin" || rule.fallback === undefined,
  "Only pin rules accept fallback")).max(32)
  .refine(rules => new Set(rules.map(rule => rule.pattern + "\u0000" + rule.mode)).size === rules.length,
    "Repeat each pattern and mode only once")
  .refine(rules => {
    const denied = new Set(rules.filter(rule => rule.mode === "deny").map(rule => rule.pattern));
    return !rules.some(rule => rule.mode !== "deny" && denied.has(rule.pattern));
  }, "A pattern cannot be both denied and pinned or allowed on the same account");
export type ModelRules = z.infer<typeof modelRulesSchema>;

export const accountMetadataSchema = z
  .object({
    id: z.string().uuid(),
    provider: providerSchema,
    kind: accountKindSchema,
    label: z.string().min(1),
    email: z.string().email().nullable(),
    accountUuid: z.string().uuid().nullable().default(null),
    codexAccountId: z.string().min(1).optional(),
    subscriptionType: z.string().nullable(),
    rateLimitTier: z.string().nullable(),
    enabled: z.boolean(),
    draft: z.literal(true).optional(),
    autopilotAllowed: z.boolean().default(false),
    priority: z.number().int(),
    createdAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable().default(null),
    lastUsedHostId: z.string().min(1).nullable().default(null),
    role: accountRoleSchema.default("primary"),
    cap: accountCapSchema.default(null),
    policy: accountPolicySchema.optional(),
    projects: accountProjectsSchema.optional(),
    modelRules: modelRulesSchema.optional(),
    drainOnce: z.boolean().optional(),
    drainGeneration: z.string().uuid().nullable().optional(),
  })
  .strict();

export const accountSchema = accountMetadataSchema.extend({
  weeklyBudget: weeklyBudgetSchema.optional(),
  /** Present only while on: the armed drain also admits every project. Stored beside the account list. */
  drainAllProjects: z.boolean().optional(),
});
export type Account = z.infer<typeof accountSchema>;

export const oauthSecretSchema = z
  .object({
    kind: z.literal("oauth"),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number().int().positive().nullable(),
    idToken: z.string().min(1).optional(),
    clientId: z.string().min(1).max(256).optional(),
    agy: z.object({
      clientId:z.string().min(1).max(256),clientSecret:z.string().min(1).max(256),
      projectId:z.string().min(1).max(512),
      endpoint:z.literal("https://daily-cloudcode-pa.googleapis.com"),
    }).strict().optional(),
  })
  .strict();

export const apiKeySecretSchema = z
  .object({
    kind: z.literal("api-key"),
    apiKey: z.string().min(1),
  })
  .strict();

/** OpenDesign account connection obtained by device authorization. The runtime
 * key serves model calls on Link; the control key reads workspace plan quota. */
export const openDesignSecretSchema = z
  .object({
    kind: z.literal("opendesign"),
    runtimeKey: z.string().min(1).max(4096),
    controlKey: z.string().min(1).max(4096),
    controlKeyId: z.string().min(1).max(256).nullable(),
    workspaceId: z.string().min(1).max(256),
    workspaceName: z.string().min(1).max(256).nullable(),
    apiUrl: httpUrlSchema,
    linkUrl: httpUrlSchema,
    userId: z.string().min(1).max(256).nullable(),
  })
  .strict();

export const accountSecretSchema = z.discriminatedUnion("kind", [
  oauthSecretSchema,
  apiKeySecretSchema,
  openDesignSecretSchema,
]);

export type AccountSecret = z.infer<typeof accountSecretSchema>;

const zaiEvidenceWindowSchema = z.object({
  usedPercent: z.number().finite().min(0).max(100),
  resetAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();
export const zaiUsageEvidenceSchema = z.object({
  source: z.literal('usage'), observedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  fiveHour: zaiEvidenceWindowSchema, weekly: zaiEvidenceWindowSchema,
}).strict();
export type ZaiUsageEvidence = z.infer<typeof zaiUsageEvidenceSchema>;

// Two existing collection intervals. Shared by the API and quota display.
export const PROVIDER_BUDGET_MAX_AGE_MS = 600_000;
export const providerBudgetWindowSchema = z.object({
  id: z.string().regex(/^(fiveHour|weekly|monthly|billingCycle|session|rolling:[1-9][0-9]*|family:(fable|sonnet|opus|haiku|other)|group:[a-f0-9]{16}:[a-f0-9]{16})$/u),
  remainingPercent: z.number().finite().min(0).max(100),
  resetAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
  durationMinutes: z.number().int().positive().nullable(),
}).strict();
export const providerBudgetEvidenceSchema = z.object({
  provider: z.enum(['claude','kimi','opencode-go','cursor','agy','neuraldeep']),
  canRequest: z.boolean().optional(),
  // UI metadata. The budget endpoint still returns only its existing windows.
  chatRequests: z.object({
    session: z.object({remaining: z.number().nonnegative(), limit: z.number().positive()}).strict(),
    weekly: z.object({remaining: z.number().nonnegative(), limit: z.number().positive()}).strict(),
    cooldownSeconds: z.number().nonnegative(),
  }).strict().optional(),
  source: z.literal('usage'), observedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  windows: z.array(providerBudgetWindowSchema).min(1).max(16),
}).strict();
export type ProviderBudgetEvidence = z.infer<typeof providerBudgetEvidenceSchema>;

const quotaFieldsShape = {
  fiveHourUtilization: z.number().nullable(),
  fiveHourResetAt: z.number().int().nullable(),
  fiveHourStatus: z.string().nullable(),
  sevenDayUtilization: z.number().nullable(),
  sevenDayResetAt: z.number().int().nullable(),
  sevenDayStatus: z.string().nullable(),
  representativeClaim: z.string().nullable(),
  familyWeekly: familyWeeklySchema,
  limitWindows: z.array(limitWindowSchema),
  codexUsageEvidence: codexUsageEvidenceSchema.optional(),
  zaiUsageEvidence: zaiUsageEvidenceSchema.optional(),
  providerBudgetEvidence: providerBudgetEvidenceSchema.optional(),
  observedAt: z.number().int().nullable(),
  heldUntil: z.number().int().nullable(),
  error: z.string().nullable(),
};

export const quotaSchema = z
  .object({
    accountId: z.string().uuid(),
    ...quotaFieldsShape,
  })
  .strict();

export type AccountQuota = z.infer<typeof quotaSchema>;

/** Why the last quota check of an account failed. Fixed words only: provider texts can name accounts and secrets. */
export const quotaFailureSchema = z.object({
  reason: z.enum(["guard-unanswered", "guard-refused", "vpn-required", "egress-unavailable",
    "credential", "timeout", "network", "http", "invalid-response"]),
  httpStatus: z.number().int().min(100).max(599).optional(),
  /** What exactly was wrong with an unreadable response. */
  detail: z.enum(["content-type", "size", "fields", "format"]).optional(),
}).strict();
export type QuotaFailure = z.infer<typeof quotaFailureSchema>;

export type QuotaCheck = {
  quotaCollection: "error" | "no-data";
  quotaFailure?: QuotaFailure;
  /** When the failures began. Kept in memory: a restart of the pool starts the count again. */
  quotaFailedSince?: number;
};

const codexDayFigures = {
  responses: z.number().int().nonnegative(),
  /** Answers that reported their tokens. */
  withUsage: z.number().int().nonnegative(),
  /** Null: not measured, which is not zero. */
  cachedShare: z.number().min(0).max(1).nullable(),
  averageInputTokens: z.number().int().nonnegative().nullable(),
};

export const accountSummarySchema = accountSchema.extend({
  lastUsedHostName: z.string().min(1).nullable(),
  quotaCollection: z.enum(["error", "no-data"]).optional(),
  quotaFailure: quotaFailureSchema.optional(),
  ...quotaFieldsShape,
  successfulRequests: z.number().int().nonnegative(),
  resetCredits: resetCreditsSchema.nullable(),
  inFlight: z.number().int().nonnegative(),
  queuedRequests: z.number().int().nonnegative().default(0),
  concurrencyLimit: z.number().int().positive().default(2),
  capLimit: z.number().nullable(),
  weeklySpending: z.object({
    inherited: z.literal(true).optional(),
    mode: z.enum(["pool", "fixed", "scheduled", "override", "drain"]),
    ceiling: z.number(),
    utilization: z.number().nullable(),
    resetAt: z.number().int().nullable(),
    nextChangeAt: z.number().int().nullable(),
  }).strict().optional(),
  eligible: z.boolean(),
  capReached: z.boolean(),
  drainOpensAt: z.number().int().nullable(),
  status: z.enum(["disabled", "ready", "held", "exhausted", "error"]),
  /** Team keys that may use this account. Absent without such keys. */
  teamKeys: z.object({
    /** The pool's own thresholds do not stop these keys. */
    unaffected: z.number().int().nonnegative(),
    /** Those of them that stop earlier, at a remaining share of their own. */
    withReserve: z.number().int().nonnegative(),
    /** An operator keeps the thresholds in force for these. */
    limited: z.number().int().nonnegative(),
  }).strict().optional(),
  /** Codex only: how the last 24 hours used the prompt cache. */
  codexDay: z.object({
    total: z.object(codexDayFigures).strict(),
    bb: z.object(codexDayFigures).strict().nullable(),
    keys: z.array(z.object({ name: z.string().min(1), ...codexDayFigures }).strict()),
    moreKeys: z.number().int().nonnegative(),
  }).strict().optional(),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;

export const hubTokenSummarySchema = z
  .object({
    hostId: z.string().min(1),
    hostName: z.string().min(1).nullable(),
    mintedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type HubTokenSummary = z.infer<typeof hubTokenSummarySchema>;

export const routedThreadStatusSchema = z
  .object({
    threadId: z.string().min(1),
    hostId: z.string().min(1),
    hostName: z.string().min(1).nullable(),
    routedAt: z.number().int().nonnegative(),
    localClaudeStatus: z.enum(["unauthenticated", "expired", "proxied"]),
  })
  .strict();

export type RoutedThreadStatus = z.infer<typeof routedThreadStatusSchema>;

export const providerReadinessSchema = z.object({
  provider: providerSchema,
  projectId: z.string().min(1).max(200).nullable(),
  checkedAt: z.number().int().nonnegative(),
  ready: z.boolean(),
  reason: z.enum(["ready", "routing-disabled", "paused", "no-enabled-account", "no-selectable-account", "cooldown", "network-unavailable", "credential-unavailable"]),
}).strict();
export type ProviderReadiness = z.infer<typeof providerReadinessSchema>;

export const nativeLeaseKindSchema = z.enum(['task', 'catalog', 'diagnostic']);
export const uncertainNativeLeaseSchema = z.object({
  leaseId: z.uuid(),
  executorId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  kind: nativeLeaseKindSchema,
  ageMs: z.number().int().nonnegative(),
  reason: nativeKeptReasonSchema.optional(),
}).strict();
export const nativeCheckStoppedInputSchema = z.object({ leaseId: z.uuid() }).strict();
export const nativeCheckStoppedResultSchema = z.object({
  state: z.enum(['released', 'absent', 'kept']),
}).strict();
/** Operator view of the same check. The thread reply above stays as it is:
 * installed thread clients parse it strictly. */
export const nativeCheckStoppedDetailSchema = z.object({
  state: z.enum(['released', 'absent', 'kept']),
  reason: nativeKeptReasonSchema.optional(),
}).strict();
export type NativeCheckStoppedResult = z.infer<typeof nativeCheckStoppedDetailSchema>;
/** Operator wording for a kept lease. Every reason keeps the slot; none of them is an error to retry blindly. */
export const NATIVE_KEPT_REASON_TEXT: Record<NativeKeptReason, string> = {
  'lease-active': 'lease is still active',
  'lease-not-expired': 'lease has not expired yet',
  'no-binding': 'no verifiable process binding (legacy lease)',
  'unlock-unconfirmed': 'keyring unlock is not confirmed as finished',
  'stop-unconfirmed': 'the host did not confirm the stop',
  'host-unavailable': 'the executor host did not answer',
  'lease-changed': 'the lease changed during the check',
  'unsupported-host': 'the executor host cannot verify this launch',
  'receipt-missing': 'no launch receipt for this lease on the executor host',
  'receipt-unavailable': 'the launch receipt directory is not readable',
  'receipt-untrusted': 'the launch receipt has the wrong owner, mode or format',
  'receipt-mismatch': 'the launch receipt belongs to another lease or process',
  'namespace-mismatch': 'the launch ran in another PID namespace',
  'controller-alive': 'the launcher process is still running',
  'unit-active': 'the task unit is still running',
  'unit-substituted': 'the task unit was started again or moved',
  'cgroup-populated': 'the task unit still has processes',
  'host-check-failed': 'the host check could not be completed',
};
export const attestNativeLeaseCommand = (leaseId: string) => `bb pool native attest-stopped ${leaseId} --confirmed`;

export const statusSchema = z
  .object({
    route: z.string(),
    routeTracking:z.object({decisions:z.number(),maxDecisions:z.number(),bytes:z.number(),maxBytes:z.number(),retentionMs:z.number(),trackedKeys:z.number().optional(),cachedRoutes:z.number().optional(),archived:z.number().optional(),maxArchived:z.number().optional()}).optional(),
    historyCapacity:z.object({rows:z.number(),maxRows:z.number(),maxBytes:z.number()}).optional(),
    /** Providers whose saved address is not their own. `allowed`: requests go there. */
    customUpstreams: z.array(z.object({ provider: providerSchema, name: z.string(), host: z.string(), allowed: z.boolean() }).strict()).optional(),
    vpn: z.object({ state: z.enum(["connected", "disconnected", "unknown"]), blockedProviders: z.array(providerSchema), guardEnabled:z.boolean().default(false), assurance:z.enum(["verified_ipv4","unverified","invalid"]).optional(),reason:z.string().optional() }).strict().optional(),
    uncertainNativeLeases: z.array(uncertainNativeLeaseSchema).max(128).optional(),
    enabledAccountCount: z.number().int().nonnegative(),
    inFlight: z.number().int().nonnegative(),
    accepting: z.boolean(),
    hosts: z.array(hubTokenSummarySchema),
    accounts: z.array(accountSummarySchema),
    activeAccounts: z
      .object({
        claude: z.string().uuid().nullable(),
        codex: z.string().uuid().nullable(),
        kimi: z.string().uuid().nullable(),
        zai: z.string().uuid().nullable(),
        "opencode-go": z.string().uuid().nullable(),
        opendesign: z.string().uuid().nullable(),
        neuraldeep: z.string().uuid().nullable(),
        agy: z.string().uuid().nullable(),
        cursor: z.string().uuid().nullable(),
        devin: z.string().uuid().nullable(),
        grok: z.string().uuid().nullable(),
      })
      .strict(),
    routing: z
      .object({
        claude: z.boolean(),
        codex: z.boolean(),
        kimi: z.boolean(),
        zai: z.boolean(),
        "opencode-go": z.boolean(),
        opendesign: z.boolean(),
        neuraldeep: z.boolean(),
        agy: z.boolean(),
        cursor: z.boolean(),
        devin: z.boolean(),
        grok: z.boolean(),
      })
      .strict(),
  })
  .strict();

export type PoolStatus = z.infer<typeof statusSchema>;

export const routedThreadStatusListSchema = z.array(routedThreadStatusSchema);

export const statusReportSchema = statusSchema
  .extend({ routedThreadsWithoutLocalLogin: routedThreadStatusListSchema })
  .strict();

export type PoolStatusReport = z.infer<typeof statusReportSchema>;

export const accountAddInputSchema = z
  .object({
    provider: providerSchema,
    source: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("import") }).strict(),
      z.object({ kind: z.literal("draft"), email: z.string().trim().email().max(254) }).strict(),
      z
        .object({ kind: z.literal("api-key"), apiKey: z.string().min(1) })
        .strict(),
    ]),
    label: z.string().min(1).nullable(),
    priority: z.number().int(),
  })
  .strict();

export type AccountAddInput = z.infer<typeof accountAddInputSchema>;

export const loginStartSchema = z
  .object({
    sessionId: z.string().uuid(),
    authorizeUrl: z.string().url(),
  })
  .strict();

export const loginCompleteInputSchema = z
  .object({
    sessionId: z.string().uuid(),
    pasted: z.string().trim().min(1),
  })
  .strict();

export const codexLoginStartSchema = z
  .object({
    sessionId: z.string().uuid(),
    verificationUri: z.string().url(),
    userCode: z.string().min(1),
    expiresAt: z.number().int().positive(),
    intervalMs: z.number().int().positive(),
  })
  .strict();

export const codexLoginPollInputSchema = z
  .object({ sessionId: z.string().uuid() })
  .strict();

export const codexLoginCancelSchema = z
  .object({ cancelled: z.boolean() })
  .strict();

export const codexLoginPollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }).strict(),
  z
    .object({ status: z.literal("complete"), account: accountSummarySchema })
    .strict(),
  z.object({ status: z.literal("error"), message: z.string().min(1) }).strict(),
]);

export const accountIdInputSchema = z
  .object({ id: accountRefSchema })
  .strict();

export const accountPriorityInputSchema = z
  .object({ accountId: accountRefSchema, priority: z.number().int() })
  .strict();

export const accountRoleInputSchema = z
  .object({ accountId: accountRefSchema, role: accountRoleSchema })
  .strict();

export const accountDrainInputSchema = z
  .object({ accountId: accountRefSchema, enabled: z.boolean(), allProjects: z.boolean().optional() })
  .strict()
  .refine(input => input.enabled || input.allProjects !== true, "Access to all projects requires draining to be enabled");

export const accountCapInputSchema = z
  .object({ accountId: accountRefSchema, cap: accountCapSchema })
  .strict();

export const accountReorderInputSchema = z
  .object({
    provider: providerSchema,
    accountIds: z.array(accountRefSchema).min(1),
  })
  .strict();

export const routingSetInputSchema = z
  .object({ provider: providerSchema, enabled: z.boolean() })
  .strict();

export const tokenRotateInputSchema = z
  .object({ machine: z.string().min(1) })
  .strict();

export const bypassInputSchema = z
  .object({ threadId: z.string().min(1), bypassed: z.boolean() })
  .strict();
