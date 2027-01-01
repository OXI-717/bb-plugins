import type Database from "better-sqlite3";
import { z } from "zod";
import {
  accountCapSchema, accountPolicySchema, accountProjectsSchema, accountRefSchema,
  accountRoleSchema, MODEL_ID, modelRulesSchema, providerSchema, routingStrategySchema,
  weeklyBudgetSchema, weeklyRuleSchema,
  type Account, type AccountPoolConfig, type PoolProvider,
} from "./contracts.js";
import { clientLimitsSchema } from "./client-limits.js";
import { clientAccountScopeSchema } from "./client-scope.js";
import { nativeMoveCauseSchema, nativePauseMinutesSchema } from "./native-accounts.js";
import { nativeManagementAuditSchema, type NativeManagementActor, type NativeManagementAudit } from "./native-management-wire.js";

/** Additive-only table so rollback to 0.4.171 leaves every existing table and migration intact. */
export const adminJournalMigration = `CREATE TABLE IF NOT EXISTS pool_admin_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, action TEXT NOT NULL, provider TEXT, target_id TEXT,
  outcome TEXT NOT NULL, reason_code TEXT, origin TEXT NOT NULL, thread_id TEXT, before_json TEXT, after_json TEXT, byte_size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pool_admin_journal_at ON pool_admin_journal (at DESC, id DESC);
CREATE INDEX IF NOT EXISTS pool_admin_journal_provider ON pool_admin_journal (provider, at DESC, id DESC) WHERE provider IS NOT NULL;
CREATE INDEX IF NOT EXISTS pool_admin_journal_target ON pool_admin_journal (target_id, at DESC, id DESC) WHERE target_id IS NOT NULL;`;

export const ADMIN_JOURNAL_MAX_ROWS = 2_000, ADMIN_JOURNAL_MAX_BYTES = 2 * 1024 * 1024, ADMIN_JOURNAL_MAX_ENTRY_BYTES = 16 * 1024;
export const NATIVE_MANAGEMENT_AUDIT_KEY = "native-agy-management-audit-v1";
/** `pooler`: the plugin itself, without anybody's order. */
export const adminJournalOriginSchema = z.enum(["bb-client", "operator-cli", "pooler"]);
export const adminJournalOutcomeSchema = z.enum(["ok", "refused"]);
export type AdminJournalActor = Omit<NativeManagementActor, "origin"> & { origin: z.infer<typeof adminJournalOriginSchema> };

export const adminJournalActionSchema = z.enum([
  "account.add", "account.remove", "account.enable", "account.disable", "account.role", "account.priority",
  "account.reorder", "account.projects", "account.cap", "account.weekly-budget", "account.policy", "account.model-rules",
  "account.drain", "account.autopilot", "account.email", "routing.set", "config.set", "config.vpn-only", "config.weekly-rule",
  "egress.configure", "egress.register-proxy", "egress.proxy", "egress.bind", "egress.retire", "egress.display-name",
  "egress.timezone", "egress.scope-accept", "egress.scope-revoke", "token.rotate", "bypass.set", "thread.switch-account",
  "client.add", "client.revoke", "client.quota-policy", "client.scope-policy", "client.limits-policy", "client.project",
  "maintenance.acquire", "maintenance.acquire-graceful", "maintenance.acquire-upgrade", "maintenance.seal-upgrade",
  "maintenance.interrupt", "maintenance.release", "remote.codex-set", "remote.subscription-set", "remote.subscription-clear",
  "native.add-account", "native.update-account", "native.set-projects", "native.prefer", "native.configure", "native.mode",
  "native.work-gateway", "native.attest-stopped", "native.release-uncertain", "native.update-callers",
  "native.update-priority-reserve", "native.set-egress", "native.move-thread", "native.executor-enabled", "native.executor-autopilot", "native.pause", "native.resume",
  "native.connect-machine", "native.login", "native.repair",
  "models.open", "models.grant", "models.revoke",
  "google-ultra.login", "google-ultra.logout", "google-ultra.project",
]);
export type AdminJournalAction = z.infer<typeof adminJournalActionSchema>;

const safeId = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
const safeReason = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const egressRef = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), version: z.number().int().positive() }).strict();

/** Keeps only scheme and host[:port] from any HTTP/HTTPS URL, stripping credentials, path, query and fragment. */
export function sanitizeUrl(value: string): string | undefined {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? `${u.protocol}//${u.host}`.slice(0, 256) : undefined;
  } catch { return undefined; }
}
/** Extracts only host[:port] from a proxy URL, dropping credentials, path and query. */
export function extractProxyHost(value: string): string | undefined {
  try { const u = new URL(value); return u.host ? u.host.slice(0, 160) : undefined; } catch { return undefined; }
}

const cleanUrl = z.string().refine(v => sanitizeUrl(v) !== undefined, "Invalid URL").transform(v => sanitizeUrl(v)!);
const cleanHost = z.string().refine(v => v.length > 0 && v.length <= 160 && !/[@/?#]/.test(v), "Unsafe host");
const UPSTREAM_URLS = [
  "anthropicUpstreamBaseUrl", "codexUpstreamBaseUrl", "kimiUpstreamBaseUrl", "zaiUpstreamBaseUrl",
  "opencodeGoUpstreamBaseUrl", "opencodeFreeUpstreamBaseUrl", "neuraldeepUpstreamBaseUrl",
  "cursorUpstreamBaseUrl", "devinUpstreamBaseUrl", "grokUpstreamBaseUrl",
] as const;

/** Closed allowlist of fields permitted inside journal snapshots. Unknown fields are dropped. */
const FIELD_SCHEMAS = {
  ...(Object.fromEntries(UPSTREAM_URLS.map(k => [k, cleanUrl])) as Record<(typeof UPSTREAM_URLS)[number], typeof cleanUrl>),
  kind: z.enum(["oauth", "api-key"]), sourceKind: z.enum(["import", "draft", "api-key", "oauth"]),
  label: z.string().min(1).max(120), email: z.string().email().max(254).nullable(),
  enabled: z.boolean(), role: accountRoleSchema, priority: z.number().int(),
  order: z.array(accountRefSchema).max(128), projects: accountProjectsSchema.nullable(),
  cap: accountCapSchema, weeklyBudget: weeklyBudgetSchema.nullable(), policy: accountPolicySchema.nullable(),
  modelRules: modelRulesSchema, openModels: z.array(z.string().regex(MODEL_ID)).max(64), model: z.string().regex(MODEL_ID),
  grantHours: z.number().int().min(1).max(24), drainOnce: z.boolean(), drainAllProjects: z.boolean(),
  autopilotAllowed: z.boolean(), routingEnabled: z.boolean(),
  vpnOnlyProviders: z.array(providerSchema).max(providerSchema.options.length),
  vpnGuardEnabled: z.boolean(), vpnStatusFile: z.string().min(1).max(256).nullable(),
  browserHostId: safeId.nullable(), routingStrategy: routingStrategySchema,
  switchThreshold: z.number().min(0).max(1), fiveHourSwitchThreshold: z.number().min(0).max(1).nullable(),
  weeklySwitchThreshold: z.number().min(0).max(1).nullable(), reserveDrainHours: z.number().positive().max(168),
  restDays: z.array(z.number().int().min(0).max(6)).max(7), maxConcurrentRequestsPerAccount: z.number().int().min(1).max(32),
  claudeRequestStartIntervalMs: z.number().int().min(0).max(60_000), nativeQuotaRefreshSeconds: z.number().int().min(180).max(240),
  busyOverflow: z.boolean(), pinnedFailover: z.boolean(),
  codexScopedReplayWindowMs: z.number().int().min(0).max(12_000), codexScopedReplayProjectId: safeId.nullable(),
  codexHostCatalogs: z.array(z.object({ hostId: safeId, projectId: safeId }).strict()).max(64), weeklyRule: weeklyRuleSchema.nullable(),
  egressRef: egressRef.nullable(), transport: z.enum(["ssh-connect", "http-connect"]), proxyHost: cleanHost,
  retired: z.boolean(), displayName: z.string().min(1).max(120).nullable(), timezone: z.string().min(1).max(80).nullable(),
  hostId: safeId, threadId: safeId, bypassed: z.boolean(), selectedAccountId: accountRefSchema.nullable(), moveReason: nativeMoveCauseSchema,
  projectId: safeId.nullable(), purpose: z.literal("autopilot").nullable(), quotaException: z.boolean(),
  accountScope: clientAccountScopeSchema.nullable(), clientLimits: clientLimitsSchema.nullable(),
  remoteUrl: cleanUrl.nullable(), executorId: accountRefSchema, maxConcurrentSessions: z.number().int().min(1).max(24),
  managed: z.boolean(), workGateway: cleanUrl.nullable(), leaseId: z.string().uuid(),
  releaseMode: z.enum(["verified", "emergency", "attested-stopped"]).nullable(),
  callerIds: z.array(accountRefSchema).max(32), catalogCallerIds: z.array(accountRefSchema).max(32),
  pauseMinutes: nativePauseMinutesSchema,
  reservedSlots: z.number().int().min(0).max(24), priorityThreadIds: z.array(accountRefSchema).max(32),
} as const;

export const ALLOWED_JOURNAL_FIELDS: ReadonlySet<string> = new Set(Object.keys(FIELD_SCHEMAS));
export const adminJournalStateSchema = z.object(FIELD_SCHEMAS).partial().strict();
export type AdminJournalState = z.infer<typeof adminJournalStateSchema>;

export const adminJournalEntrySchema = z.object({
  id: z.string().min(1).max(80), at: z.number().int().nonnegative(), action: adminJournalActionSchema,
  provider: providerSchema.nullable(), targetId: safeId.nullable(), outcome: adminJournalOutcomeSchema,
  reasonCode: safeReason.nullable(), origin: adminJournalOriginSchema, threadId: safeId.nullable(),
  before: adminJournalStateSchema.nullable(), after: adminJournalStateSchema.nullable(),
}).strict();
export type AdminJournalEntry = z.infer<typeof adminJournalEntrySchema>;

export const adminJournalListInputSchema = z.object({
  provider: providerSchema.optional(), accountId: accountRefSchema.optional(),
  limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).max(10_000).optional(),
}).strict();
export type AdminJournalListInput = z.infer<typeof adminJournalListInputSchema>;

export const adminJournalPageSchema = z.object({
  entries: z.array(adminJournalEntrySchema), total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(), limit: z.number().int().positive(), hasMore: z.boolean(),
}).strict();
export type AdminJournalPage = z.infer<typeof adminJournalPageSchema>;

export function sanitizeJournalState(raw: Record<string, unknown> | null | undefined): AdminJournalState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || !Object.hasOwn(FIELD_SCHEMAS, key)) continue;
    const parsed = FIELD_SCHEMAS[key as keyof typeof FIELD_SCHEMAS].safeParse(value);
    if (parsed.success) out[key] = parsed.data;
  }
  return Object.keys(out).length ? (out as AdminJournalState) : null;
}

const cleanId = (v: unknown): string | null => (typeof v === "string" && safeId.safeParse(v).success ? v : null);
const cleanReason = (v: unknown): string | null => {
  if (typeof v !== "string" || !v) return null;
  const norm = v.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return safeReason.safeParse(norm).success ? norm : "action-failed";
};
const parseProvider = (v: unknown): PoolProvider | null => providerSchema.safeParse(v).data ?? null;
const jsonParse = (s: string | undefined): unknown => { if (!s) return undefined; try { return JSON.parse(s); } catch { return undefined; } };
// The Russian words "изменил", "не найден", "недоступ", "только для", "не использует" as escapes: a letter beyond
// Latin-1 in a pattern reaches the built module, and the engine then keeps its whole text at twice the size.
const REFUSAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\u0438\u0437\u043c\u0435\u043d\u0438\u043b|changed|conflict|refresh the account list/, "conflict"], [/not found|does not exist|\u043d\u0435 \u043d\u0430\u0439\u0434\u0435\u043d|no longer exists/, "not-found"],
  [/already exists|exists already|immutable|duplicate/, "already-exists"], [/retired/, "profile-retired"],
  [/enrolled/, "host-not-enrolled"], [/maintenance|not drained|not owned|busy/, "busy"],
  [/unavailable|disabled|not supported|requires|only for|\u043d\u0435\u0434\u043e\u0441\u0442\u0443\u043f|\u0442\u043e\u043b\u044c\u043a\u043e \u0434\u043b\u044f|\u043d\u0435 \u0438\u0441\u043f\u043e\u043b\u044c\u0437\u0443\u0435\u0442/, "unsupported"],
];

/** Maps any thrown error to a safe fixed reason code without echoing arbitrary text. */
export function classifyRefusalCode(error: unknown): string {
  if (error instanceof z.ZodError) return "invalid-input";
  if (error && typeof error === "object") {
    const e = error as { code?: unknown; reason?: unknown; message?: unknown };
    if (typeof e.code === "string" && e.code) return cleanReason(e.code) ?? "action-failed";
    if (typeof e.reason === "string" && e.reason) return cleanReason(e.reason) ?? "action-failed";
    if (typeof e.message === "string") {
      const m = e.message.toLowerCase();
      for (const [re, code] of REFUSAL_PATTERNS) if (re.test(m)) return code;
    }
  }
  return "action-failed";
}

export const readLegacyNativeAudit = (raw: unknown): NativeManagementAudit[] =>
  z.object({ entries: z.array(nativeManagementAuditSchema) }).safeParse(raw).data?.entries ?? [];

export function convertLegacyNativeAudit(e: NativeManagementAudit, index: number): AdminJournalEntry {
  const base = { id: `legacy-agy-${e.at}-${index}`, at: e.at, provider: "agy" as const, targetId: e.accountId, outcome: "ok" as const, reasonCode: null, origin: e.origin, threadId: null as string | null };
  if (e.action === "lease-emergency-release") return { ...base, action: "native.release-uncertain", before: null, after: sanitizeJournalState({ leaseId: e.leaseId, executorId: e.executorId, releaseMode: "emergency" }) };
  if (e.action === "executor-callers-update") return { ...base, action: "native.update-callers", before: sanitizeJournalState({ executorId: e.executorId, callerIds: e.removed.callerIds, catalogCallerIds: e.removed.catalogCallerIds }), after: sanitizeJournalState({ executorId: e.executorId, callerIds: e.added.callerIds, catalogCallerIds: e.added.catalogCallerIds }) };
  if (e.action === "priority-reserve-update") return { ...base, action: "native.update-priority-reserve", before: sanitizeJournalState({ reservedSlots: e.reservedSlots.from, priorityThreadIds: e.removed }), after: sanitizeJournalState({ reservedSlots: e.reservedSlots.to, priorityThreadIds: e.added }) };
  if (e.action === "executor-enabled-update") return { ...base, action: "native.executor-enabled", threadId: cleanId(e.threadId), before: sanitizeJournalState({ executorId: e.executorId, hostId: e.hostId, enabled: e.enabled.from }), after: sanitizeJournalState({ executorId: e.executorId, hostId: e.hostId, enabled: e.enabled.to }) };
  return { ...base, action: "native.executor-autopilot", threadId: cleanId(e.threadId), before: sanitizeJournalState({ executorId: e.executorId, hostId: e.hostId, autopilotAllowed: e.allowed.from }), after: sanitizeJournalState({ executorId: e.executorId, hostId: e.hostId, autopilotAllowed: e.allowed.to }) };
}

const ACCOUNT_BEFORE: Partial<Record<AdminJournalAction, (a: Account) => Record<string, unknown>>> = {
  "account.remove": a => ({ label: a.label }), "account.enable": a => ({ enabled: a.enabled }), "account.disable": a => ({ enabled: a.enabled }),
  "account.role": a => ({ role: a.role }), "account.priority": a => ({ priority: a.priority }),
  "account.projects": a => ({ projects: a.projects ?? { onlySelected: false, rules: [] } }),
  "account.cap": a => ({ cap: a.cap ?? null }), "account.weekly-budget": a => ({ weeklyBudget: a.weeklyBudget ?? null }),
  "account.policy": a => ({ policy: a.policy ?? null }), "account.model-rules": a => ({ modelRules: a.modelRules ?? [] }),
  "account.drain": a => ({ drainOnce: a.drainOnce ?? false }), "account.autopilot": a => ({ autopilotAllowed: a.autopilotAllowed }),
  "account.email": a => ({ email: a.email }),
};
/** The end of `Added <label> (<id>).`; the label itself may have brackets. */
const ADDED_ACCOUNT = /\(([^()\s]+)\)\.\s*$/;
const LEGACY_NATIVE_OK = new Set<AdminJournalAction>(["native.release-uncertain", "native.update-callers", "native.update-priority-reserve"]);

function pickInputFields(action: AdminJournalAction, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (Object.hasOwn(FIELD_SCHEMAS, k)) out[k] = v;
  if (action === "egress.proxy" || action === "egress.register-proxy") out.proxyHost = typeof input.url === "string" ? extractProxyHost(input.url) : undefined;
  if (action === "egress.bind" || action === "native.set-egress") out.egressRef = input.ref ?? null;
  if (action === "account.enable" || action === "account.disable") out.enabled = action === "account.enable";
  if (action === "account.reorder" && Array.isArray(input.accountIds)) out.order = input.accountIds;
  if (action === "routing.set" && typeof input.enabled === "boolean") { delete out.enabled; out.routingEnabled = input.enabled; }
  if (action === "account.autopilot" && typeof input.allowed === "boolean") out.autopilotAllowed = input.allowed;
  if (action === "account.drain" && typeof input.enabled === "boolean") { delete out.enabled; out.drainOnce = input.enabled; if (typeof input.allProjects === "boolean") out.drainAllProjects = input.allProjects; }
  if (action === "account.add" && input.source && typeof input.source === "object") out.sourceKind = (input.source as { kind?: unknown }).kind;
  if (action === "thread.switch-account" || action === "native.move-thread") out.selectedAccountId = input.accountId ?? null;
  if ((action === "remote.codex-set" || action === "remote.subscription-set") && typeof input.url === "string") out.remoteUrl = input.url;
  if (action === "models.open") out.openModels = input.models;
  if (action === "models.grant") out.grantHours = input.hours;
  if (action === "native.update-account" && input.executor && typeof input.executor === "object") {
    const ex = input.executor as { id?: unknown; enabled?: unknown; autopilotAllowed?: unknown };
    out.executorId = ex.id;
    if (typeof ex.enabled === "boolean") out.enabled = ex.enabled;
    if (typeof ex.autopilotAllowed === "boolean") out.autopilotAllowed = ex.autopilotAllowed;
  }
  return out;
}

export interface CliJournalMutation {
  action: AdminJournalAction;
  provider?: PoolProvider | null;
  targetId?: string | null;
  input: Record<string, unknown>;
}

export interface AdminJournalDraft {
  at?: number; action: AdminJournalAction; provider?: PoolProvider | null; targetId?: string | null;
  outcome: "ok" | "refused"; reasonCode?: string | null; actor?: AdminJournalActor;
  before?: Record<string, unknown> | null; after?: Record<string, unknown> | null;
}
export interface AdminJournalOptions {
  now?: () => number; maxRows?: number; maxBytes?: number; onWarning?: (message: string) => void;
  readLegacyNativeAudit?: () => Promise<NativeManagementAudit[]> | NativeManagementAudit[];
  getAccount?: (id: string) => Promise<Account | null>; isNativeAccount?: (id: string) => boolean; getConfig?: () => AccountPoolConfig;
  getPluginProject?: (principal: string) => Promise<string | null>;
}
interface StoredRow {
  id: number; at: number; action: string; provider: string | null; target_id: string | null;
  outcome: string; reason_code: string | null; origin: string; thread_id: string | null; before_json: string | null; after_json: string | null;
}

export class AdminJournal {
  private readonly now: () => number;
  private readonly maxRows: number;
  private readonly maxBytes: number;
  private readonly onWarning: (message: string) => void;
  private warned = false;
  private ready = false;

  constructor(private readonly db: Database.Database, private readonly options: AdminJournalOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxRows = Math.max(1, options.maxRows ?? ADMIN_JOURNAL_MAX_ROWS);
    this.maxBytes = Math.max(512, options.maxBytes ?? ADMIN_JOURNAL_MAX_BYTES);
    this.onWarning = options.onWarning ?? (() => {});
    this.ensureSchema();
  }
  private warnOnce(msg: string): void {
    if (this.warned) return;
    this.warned = true;
    try { this.onWarning(msg); } catch { /* ignore */ }
  }
  private ensureSchema(): boolean {
    if (this.ready) return true;
    try { this.db.exec(adminJournalMigration); this.ready = true; return true; }
    catch { this.warnOnce("Account Pooler: admin change journal storage is unavailable."); return false; }
  }
  record(draft: AdminJournalDraft): void {
    try {
      if (!this.ensureSchema()) return;
      const at = Math.max(0, Math.floor(draft.at ?? this.now())), action = adminJournalActionSchema.parse(draft.action);
      const provider = draft.provider ? providerSchema.parse(draft.provider) : null, targetId = cleanId(draft.targetId);
      const outcome = adminJournalOutcomeSchema.parse(draft.outcome), origin = adminJournalOriginSchema.parse(draft.actor?.origin ?? "bb-client");
      const reasonCode = outcome === "refused" ? (cleanReason(draft.reasonCode) ?? "action-failed") : null, threadId = cleanId(draft.actor?.threadId);
      const enc = (v: Record<string, unknown> | null | undefined) => { const s = sanitizeJournalState(v); return s ? JSON.stringify(s) : null; };
      let beforeJson = enc(draft.before), afterJson = enc(draft.after);
      const size = (b: string | null, a: string | null) => 64 + Buffer.byteLength([action, provider ?? "", targetId ?? "", outcome, reasonCode ?? "", origin, threadId ?? "", b ?? "", a ?? ""].join(""));
      let byteSize = size(beforeJson, afterJson);
      if (byteSize > ADMIN_JOURNAL_MAX_ENTRY_BYTES) { beforeJson = null; afterJson = null; byteSize = size(null, null); }
      const insert = this.db.prepare("INSERT INTO pool_admin_journal (at, action, provider, target_id, outcome, reason_code, origin, thread_id, before_json, after_json, byte_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      this.db.transaction(() => {
        const keepId = Number(insert.run(at, action, provider, targetId, outcome, reasonCode, origin, threadId, beforeJson, afterJson, byteSize).lastInsertRowid);
        let { n, bytes } = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(byte_size), 0) AS bytes FROM pool_admin_journal").get() as { n: number; bytes: number };
        if (n <= this.maxRows && bytes <= this.maxBytes) return;
        const del = this.db.prepare("DELETE FROM pool_admin_journal WHERE id = ?");
        for (const row of this.db.prepare("SELECT id, byte_size FROM pool_admin_journal WHERE id != ? ORDER BY id ASC").all(keepId) as Array<{ id: number; byte_size: number }>) {
          if (n <= this.maxRows && bytes <= this.maxBytes) break;
          del.run(row.id); n -= 1; bytes -= row.byte_size;
        }
      })();
      this.warned = false;
    } catch { this.warnOnce("Account Pooler: failed to write an admin change journal entry."); }
  }
  private pickCfg(cfg: AccountPoolConfig | null, keys: readonly string[]): Record<string, unknown> | null {
    if (!cfg) return null;
    const raw = cfg as unknown as Record<string, unknown>, out: Record<string, unknown> = {};
    for (const k of keys) if (Object.hasOwn(FIELD_SCHEMAS, k)) out[k] = raw[k];
    return out;
  }
  private async readContext(action: AdminJournalAction, targetId: string | null, isConfig: boolean, configKeys: readonly string[], weeklyProvider?: PoolProvider | null) {
    const prevAccount = targetId && (ACCOUNT_BEFORE[action] || action.startsWith("account.") || action.startsWith("egress."))
      ? (await this.options.getAccount?.(targetId)) ?? null : null;
    const prevConfig = isConfig ? (this.options.getConfig?.() ?? null) : null;
    const before = isConfig
      ? (weeklyProvider ? { weeklyRule: prevConfig?.weeklyRules?.[weeklyProvider as "codex" | "claude" | "agy"] ?? null } : this.pickCfg(prevConfig, configKeys))
      : action === "client.project" && targetId && this.options.getPluginProject ? { projectId: await this.options.getPluginProject(targetId) }
      : prevAccount && ACCOUNT_BEFORE[action] ? ACCOUNT_BEFORE[action]!(prevAccount) : null;
    return { prevAccount, before, nativeTarget: targetId !== null && this.options.isNativeAccount?.(targetId) === true };
  }
  private async wrap<T, P extends { action: AdminJournalAction; provider: PoolProvider | null; targetId: string | null; before: Record<string, unknown> | null; actor?: AdminJournalActor }>(
    prepare: () => Promise<P | null>, run: () => Promise<T> | T, finish: (prep: P, result: T) => Promise<void> | void,
  ): Promise<T> {
    let prep: P | null = null;
    try { prep = await prepare(); } catch { this.warnOnce("Account Pooler: failed to prepare an admin change journal entry."); }
    if (!prep) return run();
    let result: T;
    try { result = await run(); }
    catch (error) {
      try { this.record({ action: prep.action, provider: prep.provider, targetId: prep.targetId, outcome: "refused", reasonCode: classifyRefusalCode(error), actor: prep.actor, before: prep.before, after: null }); }
      catch { this.warnOnce("Account Pooler: failed to write an admin change journal entry."); }
      throw error;
    }
    try { await finish(prep, result); } catch { this.warnOnce("Account Pooler: failed to write an admin change journal entry."); }
    return result;
  }
  recordRpc(method: string, declared: AdminJournalAction | readonly AdminJournalAction[], rawInput: unknown, run: () => unknown): Promise<unknown> {
    return this.wrap(async () => {
      const input = rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : {};
      const weekly = input.weeklyRuleChange as { provider?: PoolProvider } | undefined, configKeys = Object.keys(input).filter(k => k !== "weeklyRuleChange");
      const action: AdminJournalAction = method === "config.set"
        ? (weekly ? "config.weekly-rule" : configKeys.length > 0 && configKeys.every(k => k === "vpnOnlyProviders" || k === "vpnGuardEnabled") ? "config.vpn-only" : "config.set")
        : Array.isArray(declared) ? declared[0]! : declared;
      const targetId = cleanId(input.accountId ?? (input.id && input.version ? `${input.id}:${input.version}` : null) ?? input.id ?? input.threadId ?? input.client ?? input.machine ?? input.acceptanceId ?? input.executorId);
      const { prevAccount, before, nativeTarget } = await this.readContext(action, targetId, method === "config.set", configKeys, weekly?.provider ?? null);
      const provider: PoolProvider | null = weekly?.provider ?? parseProvider(input.provider) ?? prevAccount?.provider ??
        (action.startsWith("native.") ? "agy" : method.startsWith("codex") || method.startsWith("remote") ? "codex" : method.startsWith("grok") ? "grok" : method.startsWith("login") ? "claude" : null);
      const legacyOwned = LEGACY_NATIVE_OK.has(action) || (nativeTarget && (action === "account.enable" || action === "account.disable" || action === "account.autopilot")) ||
        (action === "native.update-account" && input.executor !== undefined && ["label", "role", "priority", "maxConcurrentSessions", "cap", "projects"].every(k => input[k] === undefined));
      return { input, weekly, configKeys, action, targetId, provider, before, legacyOwned };
    }, run, ({ input, weekly, configKeys, action, targetId, provider, before, legacyOwned }, result) => {
      const res = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
      if ((method === "codexLogin.poll" || method === "grokLogin.poll") && res?.status === "pending") return;
      const refusedCode = (method === "codexLogin.poll" || method === "grokLogin.poll") && res?.status === "error" ? classifyRefusalCode(new Error(String(res.message ?? "")))
        : res?.state === "refused" ? String(res.code ?? "action-failed")
        : res && ((method === "account.remove" && res.removed === false) || ("account" in res && res.account === null)) ? "not-found" : null;
      if (refusedCode) { this.record({ action, provider, targetId: res?.status === "error" ? null : targetId, outcome: "refused", reasonCode: refusedCode, before, after: null }); return; }
      if (legacyOwned && !(action === "native.release-uncertain" && res?.mode === "verified")) return;
      const acc = (res?.account && typeof res.account === "object" ? res.account : res && "provider" in res && "id" in res ? res : null) as unknown as Account | null;
      const finalTarget = cleanId(acc?.id ?? res?.accountId ?? res?.hostId ?? (res?.id && res?.version ? `${res.id}:${res.version}` : null) ?? targetId);
      const finalProvider = acc?.provider ?? provider;
      const after = method === "config.set"
        ? (weekly && finalProvider ? { weeklyRule: (res as unknown as AccountPoolConfig | null)?.weeklyRules?.[finalProvider as "codex" | "claude" | "agy"] ?? null } : this.pickCfg(res as unknown as AccountPoolConfig | null, configKeys))
        : action === "account.weekly-budget" && acc ? { weeklyBudget: acc.weeklyBudget ?? null }
        : { ...pickInputFields(action, input), ...(acc && action === "account.add" ? { kind: acc.kind, label: acc.label } : {}), ...(res?.mode ? { releaseMode: res.mode } : {}) };
      // A move succeeds only from the expected account, so that one is where the chat came from.
      const from = action === "native.move-thread" ? pickInputFields(action, { accountId: input.expectedAccountId })
        // The list is changed only from the expected one.
        : action === "models.open" ? pickInputFields(action, { models: input.expected }) : before;
      this.record({ action, provider: finalProvider, targetId: finalTarget, outcome: "ok", before: from, after });
    });
  }
  recordCli<T extends { exitCode: number; stdout?: string; stderr?: string }>(
    argv: readonly string[], parse: (argv: readonly string[]) => CliJournalMutation | null, ctx: { threadId?: string }, run: () => Promise<T> | T,
  ): Promise<T> {
    return this.wrap(async () => {
      const parsed = parse(argv);
      if (!parsed) return null;
      const actor: AdminJournalActor = { origin: "operator-cli", ...(ctx.threadId ? { threadId: ctx.threadId } : {}) };
      const { action, input } = parsed, targetId = cleanId(parsed.targetId), isCfg = action === "config.set" || action === "config.vpn-only", keys = Object.keys(input);
      const { prevAccount, before, nativeTarget } = await this.readContext(action, targetId, isCfg, keys);
      return { actor, action, input, targetId, isCfg, keys, before, nativeTarget, provider: parsed.provider ?? prevAccount?.provider ?? null };
    }, run, async ({ actor, action, input, targetId, isCfg, keys, before, nativeTarget, provider }, result) => {
      if (result.exitCode !== 0) {
        const out = jsonParse(result.stdout) as { state?: unknown; code?: unknown } | undefined;
        this.record({ action, provider, targetId, outcome: "refused", reasonCode: out?.state === "refused" && typeof out.code === "string" ? out.code : classifyRefusalCode(new Error(result.stderr ?? "")), actor, before, after: null });
        return;
      }
      if (LEGACY_NATIVE_OK.has(action) || (nativeTarget && (action === "account.enable" || action === "account.disable"))) return;
      const after = isCfg ? this.pickCfg(this.options.getConfig?.() ?? null, keys) : pickInputFields(action, input);
      // The command gets no account to name: which one was added stands only at the end of its answer.
      const addedId = action === "account.add" ? cleanId(ADDED_ACCOUNT.exec(result.stdout ?? "")?.[1]) : null;
      const added = addedId ? await Promise.resolve(this.options.getAccount?.(addedId)).catch(() => null) ?? null : null;
      this.record({ action, provider: added?.provider ?? provider, targetId: addedId ?? targetId, outcome: "ok", actor, before,
        after: added ? { ...after, kind: added.kind, label: added.label, priority: added.priority } : after });
    });
  }
  async list(input: AdminJournalListInput = {}): Promise<AdminJournalPage> {
    const q = adminJournalListInputSchema.parse(input), limit = q.limit ?? 50, offset = q.offset ?? 0;
    const items: Array<{ entry: AdminJournalEntry; seq: number }> = [];
    try {
      if (this.ensureSchema()) {
        for (const r of this.db.prepare("SELECT id, at, action, provider, target_id, outcome, reason_code, origin, thread_id, before_json, after_json FROM pool_admin_journal ORDER BY at DESC, id DESC").all() as StoredRow[]) {
          const action = adminJournalActionSchema.safeParse(r.action), outcome = adminJournalOutcomeSchema.safeParse(r.outcome), origin = adminJournalOriginSchema.safeParse(r.origin);
          if (!action.success || !outcome.success || !origin.success) continue;
          const parseState = (s: string | null) => { if (!s) return null; try { return sanitizeJournalState(JSON.parse(s) as Record<string, unknown>); } catch { return null; } };
          items.push({ seq: r.id, entry: { id: String(r.id), at: r.at, action: action.data, provider: parseProvider(r.provider), targetId: cleanId(r.target_id), outcome: outcome.data, reasonCode: cleanReason(r.reason_code), origin: origin.data, threadId: cleanId(r.thread_id), before: parseState(r.before_json), after: parseState(r.after_json) } });
        }
      }
    } catch { this.warnOnce("Account Pooler: failed to read the admin change journal."); }
    if (this.options.readLegacyNativeAudit) {
      try { (await this.options.readLegacyNativeAudit()).forEach((e, i) => items.push({ seq: -1 - i, entry: convertLegacyNativeAudit(e, i) })); } catch { /* keep primary */ }
    }
    const filtered = items
      .filter(({ entry }) => (q.provider === undefined || entry.provider === q.provider) && (q.accountId === undefined || entry.targetId === q.accountId || entry.before?.order?.includes(q.accountId) === true || entry.after?.order?.includes(q.accountId) === true))
      .sort((a, b) => (b.entry.at !== a.entry.at ? b.entry.at - a.entry.at : b.seq - a.seq)).map(i => i.entry);
    const entries = filtered.slice(offset, offset + limit);
    return { entries, total: filtered.length, offset, limit, hasMore: offset + entries.length < filtered.length };
  }
  stats(): { rows: number; bytes: number; maxRows: number; maxBytes: number } {
    try {
      if (!this.ensureSchema()) return { rows: 0, bytes: 0, maxRows: this.maxRows, maxBytes: this.maxBytes };
      const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(byte_size), 0) AS bytes FROM pool_admin_journal").get() as { n: number; bytes: number };
      return { rows: r.n, bytes: r.bytes, maxRows: this.maxRows, maxBytes: this.maxBytes };
    } catch { return { rows: 0, bytes: 0, maxRows: this.maxRows, maxBytes: this.maxBytes }; }
  }
}
