import {neuralDeepWindows,type cursorUsageDetails} from './provider-budget.js';
import type { RemainingReading } from "./account-remaining.js";
import { clientAccountScopeSchema, isExternalClient, type ClientAccountScope } from "./client-scope.js";
import { isPluginPrincipal } from "./plugin-principal.js";
import { changeClientLimits, clientLimitsSchema, NO_CLIENT_LIMITS, savedClientLimitsSchema, type ClientLimits, type ClientPolicy } from "./client-limits.js";
import { clientUsageMigration } from "./client-usage.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { PoolKvStorage } from "./core-storage.js";
import { untimed, type Timed } from "./env-delivery.js";
import { codexResetSignalsMigration } from "./codex-reset-signals.js";
import { egressDecisionsMigration } from "./egress-decisions.js";
import {
  accountMetadataSchema,
  weeklyBudgetSchema,
  accountSecretSchema,
  EMPTY_FAMILY_WEEKLY,
  hubTokenSummarySchema,
  limitWindowSchema,
  modelRulesApply,
  providerSchema,
  PROVIDER_BUDGET_MAX_AGE_MS,
  quotaSchema,
  resetCreditsSchema,
  type Account,
  type AccountQuota,
  type AccountSecret,
  type HubTokenSummary,
  type LimitWindow,
  type PoolProvider,
  type ResetCredits,
} from "./contracts.js";

const ACCOUNTS_KEY = "accounts:v1";
const ACCOUNT_LAST_USED_PERSIST_MS = 60 * 1_000;
const accountsSchema = z.array(accountMetadataSchema);
// Keep weekly rules out of the strict v1 account array so older builds can read it after rollback.
const WEEKLY_BUDGETS_KEY = "weekly-budgets:v1";
const weeklyBudgetsSchema = z.record(z.string().uuid(), weeklyBudgetSchema);
// The temporary all-projects admission: account id -> the drainGeneration it was given for. Kept out of
// the strict v1 array for the same rollback reason (an older build simply restores the restriction), and
// honoured only while the account still carries that generation, so any disarm ends both in one write.
const DRAIN_ALL_PROJECTS_KEY = "drain-all-projects:v1";
const drainAllProjectsSchema = z.record(z.string().uuid(), z.string().uuid());
type SideSettings = { budgets: z.infer<typeof weeklyBudgetsSchema>; drainAll: z.infer<typeof drainAllProjectsSchema> };

function withSideSettings(account: Account, { budgets, drainAll }: SideSettings): Account {
  const weeklyBudget = budgets[account.id];
  const drainAllProjects = account.drainOnce === true && !!account.drainGeneration &&
    drainAll[account.id] === account.drainGeneration;
  return { ...account, ...(weeklyBudget === undefined ? {} : { weeklyBudget }), ...(drainAllProjects ? { drainAllProjects } : {}) };
}

const HUB_TOKEN_PREFIX = "hub-token-";
/** One file per thread, as written before 0.4.158. Still read, then replaced by the shared files. */
const LEGACY_THREAD_TOKEN_PREFIX = "hub-thread-token-";
/** Thread keys share 16 files. BB copies this directory file by file while Pooler is down for an
 * update, so a file per thread made every update longer with every thread. */
const THREAD_TOKENS_FILE = /^thread-tokens-[0-9a-f]\.json$/u;
const THREAD_KEY_PREFIX = "thread_scope_";
/** The longest time between the request of BB for a key and the first use of it by the process. */
const THREAD_START_MS = 60_000;
const LEGACY_READ_BATCH = 64;
const HUB_TOKEN_GRACE_MS = 10 * 60 * 1_000;
const HUB_TOKEN_LAST_USED_PERSIST_MS = 60 * 1_000;
/** The settings of a turn wait this long for the file of a new thread key. BB waits five seconds for all of them. */
const KEY_FILE_WAIT_MS = 1_000;

const tokenValueSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const priorHubTokenSchema = z
  .object({
    value: tokenValueSchema,
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
const storedHubTokenSchema = z
  .object({
    hostId: z.string().min(1),
    value: tokenValueSchema,
    machineHostId: z.string().min(1).optional(),
    projectId: z.string().min(1).max(200).optional(),
    threadId: z.string().min(1).max(200).optional(),
    purpose: z.literal("autopilot").optional(),
    accountScope: clientAccountScopeSchema.optional(),
    mintedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
    previous: z.array(priorHubTokenSchema),
  })
  .strict().refine(value => value.purpose === undefined || value.projectId !== undefined, "Purpose requires a project binding").refine(value => value.accountScope === undefined ||
    value.hostId.startsWith("external_") && value.machineHostId === undefined && value.projectId !== undefined,
    "Account scope requires an external project-bound identity");
type StoredHubToken = z.infer<typeof storedHubTokenSchema>;

const routedThreadSchema = z
  .object({
    hostId: z.string().min(1),
    routedAt: z.number().int().nonnegative(),
  })
  .strict();
export type RoutedThread = z.infer<typeof routedThreadSchema> & {
  threadId: string;
};

/** The email a repeat or first Grok sign-in must return. Throws if the account cannot be signed in. */
export function grokSignInEmail(account: Account | null | undefined): string {
  if (account?.provider !== "grok" || account.kind !== "oauth") {
    throw new Error("Grok — аккаунт с входом уже удалён / Grok OAuth account no longer exists.");
  }
  if (account.email === null) {
    throw new Error("Grok — почта аккаунта неизвестна, проверить вход нельзя. Добавьте аккаунт заново / Account email is unknown; add the account again.");
  }
  return account.email;
}

/**
 * One record of the storage, read once and then kept in memory. On a busy server BB lets every read wait
 * for a quiet moment, so a request must not repeat them. Only for records that nobody but this plugin
 * writes, and only through here: BB refuses the storage to a version that it has stopped.
 */
class KeptRecord<T> {
  private kept: { value: T } | null = null;
  /** Changes when a write starts and when it ends. A read that overlaps either is not kept. */
  private revision = 0;
  private writing = 0;
  private constructor(private readonly kv: PoolKvStorage, private readonly key: string, private readonly parse: (raw: unknown) => T) {}

  private static readonly opened = new WeakMap<PoolKvStorage, Map<string, KeptRecord<unknown>>>();
  /** One memory for each record of a storage, so that two stores on it cannot disagree. A key has one `parse`. */
  static of<T>(kv: PoolKvStorage, key: string, parse: (raw: unknown) => T): KeptRecord<T> {
    let records = KeptRecord.opened.get(kv);
    if (!records) KeptRecord.opened.set(kv, records = new Map());
    let record = records.get(key);
    if (!record) records.set(key, record = new KeptRecord<unknown>(kv, key, parse));
    return record as KeptRecord<T>;
  }

  /** The caller gets its own copy. A record that cannot be read or parsed is not kept. */
  async read(): Promise<T> {
    if (this.kept) return structuredClone(this.kept.value);
    const { revision } = this;
    const value = this.parse(await this.kv.get(this.key));
    if (this.writing === 0 && revision === this.revision) this.kept = { value: structuredClone(value) };
    return value;
  }

  /** Until the write has succeeded, and after a failed one, the storage alone tells what is saved. The same
   * holds after writes that overlapped: only the storage knows which of them it applied last. */
  async write(value: T): Promise<void> {
    // Exactly what a later read would find.
    const saved: unknown = JSON.parse(JSON.stringify(value));
    const revision = ++this.revision;
    this.writing++;
    this.kept = null;
    let written = false;
    try {
      await this.kv.set(this.key, value);
      written = true;
    } finally {
      const alone = --this.writing === 0 && revision === this.revision;
      this.revision++;
      // A value that does not fit the record is reported by the next read, as before.
      if (written && alone) try { this.kept = { value: this.parse(saved) }; } catch { /* Not kept. */ }
    }
  }
}

export class AccountStore {
  // Process-local fences include disable/re-enable and same-value credential replacement.
  private readonly revisions = new Map<string, number>();
  catalogRevision(id: string): number { return this.revisions.get(id) ?? 0; }
  private changed(id: string) { this.revisions.set(id, this.catalogRevision(id) + 1); }

  private mutationLock: Promise<void> | null = null;
  private readonly metadata: KeptRecord<z.infer<typeof accountsSchema>>;
  private readonly budgets: KeptRecord<SideSettings["budgets"]>;
  private readonly drainAll: KeptRecord<SideSettings["drainAll"]>;

  constructor(
    kv: PoolKvStorage,
    private readonly secretsDir: string,
    /** Throws while a new account of this provider may not appear. Called under the mutation lock. */
    private readonly assertNewAccount: (provider: PoolProvider) => void = () => {},
  ) {
    this.metadata = KeptRecord.of(kv, ACCOUNTS_KEY, raw => accountsSchema.parse(raw ?? []));
    this.budgets = KeptRecord.of(kv, WEEKLY_BUDGETS_KEY, raw => weeklyBudgetsSchema.parse(raw ?? {}));
    // A damaged record admits nobody; it must not hide the accounts themselves.
    this.drainAll = KeptRecord.of(kv, DRAIN_ALL_PROJECTS_KEY, raw => drainAllProjectsSchema.safeParse(raw ?? {}).data ?? {});
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.secretsDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.secretsDir, 0o700);
  }

  private async sideSettings(): Promise<SideSettings> {
    const [budgets, drainAll] = await Promise.all([this.budgets.read(), this.drainAll.read()]);
    return { budgets, drainAll };
  }

  async list(): Promise<Account[]> {
    const [accounts, settings] = await Promise.all([this.metadata.read(), this.sideSettings()]);
    // A draft has no credential: report it disabled even if persisted state says otherwise.
    return accounts.map(stored => withSideSettings(stored.draft ? { ...stored, enabled: false } : stored, settings));
  }

  async get(id: string): Promise<Account | null> {
    return (await this.list()).find((account) => account.id === id) ?? null;
  }

  async add(
    input: Omit<
      Account,
      "id" | "createdAt" | "lastUsedAt" | "lastUsedHostId" | "role" | "cap" | "autopilotAllowed" | "weeklyBudget" | "drainAllProjects"
    > & {autopilotAllowed?: boolean},
    secret: AccountSecret,
  ): Promise<Account> {
    return this.serialized(async () => {
      this.assertNewAccount(input.provider);
      const account = accountMetadataSchema.parse({
        ...input,
        id: randomUUID(),
        createdAt: Date.now(),
        lastUsedAt: null,
        lastUsedHostId: null,
      });
      await this.writeSecret(account.id, secret);
      try {
        const accounts = await this.metadata.read();
        accounts.push(account);
        await this.metadata.write(accounts);
      } catch (error) {
        await fs.rm(this.accountSecretPath(account.id), { force: true });
        throw error;
      }
      return account;
    });
  }

  async addDraft(input: {provider:'claude'|'codex'|'grok';label:string;email:string;priority:number}):Promise<Account> {
    return this.serialized(async()=>{
      this.assertNewAccount(input.provider);
      const accounts=await this.metadata.read();
      const title={claude:'Claude',codex:'Codex',grok:'Grok'}[input.provider];
      if(accounts.some(a=>a.provider===input.provider&&a.email?.toLowerCase()===input.email.toLowerCase()))throw Error(`Этот аккаунт ${title} уже добавлен.`);
      const account=accountMetadataSchema.parse({...input,id:randomUUID(),kind:'oauth',draft:true,
        accountUuid:null,subscriptionType:null,rateLimitTier:null,enabled:false,createdAt:Date.now()});
      accounts.push(account);await this.metadata.write(accounts);return account;
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.serialized(async () => {
      const accounts = await this.metadata.read();
      const next = accounts.filter((account) => account.id !== id);
      if (next.length === accounts.length) return false;
      await this.metadata.write(next);
      this.revisions.delete(id);
      await fs.rm(this.accountSecretPath(id), { force: true });
      const budgets = await this.budgets.read();
      if (budgets[id] !== undefined) {
        delete budgets[id];
        await this.budgets.write(budgets);
      }
      const drainAll = await this.drainAll.read();
      if (drainAll[id] !== undefined) {
        delete drainAll[id];
        await this.drainAll.write(drainAll);
      }
      return true;
    });
  }

  async setEnabled(id: string, enabled: boolean): Promise<Account | null> {
    return this.update(id, account => {if(enabled&&account.draft)throw Error('Сначала выполните вход в аккаунт.');return {...account,enabled};});
  }

  async setModelRules(id: string, modelRules: Account["modelRules"], expected?: Account["modelRules"] | null): Promise<Account | null> {
    const normalized = modelRules && modelRules.length > 0 ? modelRules : undefined;
    const expectedNormalized = expected && expected.length > 0 ? expected : null;
    return this.update(id, account => {
      if (normalized !== undefined && !modelRulesApply(account.provider)) {
        throw new Error(`Model rules are not supported for provider ${account.provider}.`);
      }
      const currentNormalized = account.modelRules && account.modelRules.length > 0 ? account.modelRules : null;
      if (expected !== undefined && JSON.stringify(currentNormalized) !== JSON.stringify(expectedNormalized)) {
        throw new Error("Model rules changed; refresh before saving.");
      }
      if (normalized === undefined) {
        const { modelRules: _removed, ...rest } = account;
        return rest;
      }
      return { ...account, modelRules: normalized };
    });
  }

  async setProjects(id: string, projects: Account["projects"], expected?: Account["projects"] | null): Promise<Account | null> {
    return this.update(id, account => {
      if (expected !== undefined && JSON.stringify(account.projects ?? null) !== JSON.stringify(expected)) {
        throw new Error("Project settings changed; refresh before saving.");
      }
      return { ...account, projects };
    });
  }

  async setPolicy(id: string, policy: Account["policy"]): Promise<Account | null> {
    return this.update(id, account => ({ ...account, policy }));
  }

  async updateWeeklyBudget(id: string, change: (account: Account) => Account["weeklyBudget"]): Promise<Account | null> {
    return this.serialized(async () => {
      const accounts = await this.metadata.read();
      const account = accounts.find(candidate => candidate.id === id);
      if (!account) return null;
      const budgets = await this.budgets.read();
      const weeklyBudget = change({ ...account, weeklyBudget: budgets[id] });
      if (weeklyBudget === undefined) delete budgets[id];
      else budgets[id] = weeklyBudget;
      await this.budgets.write(budgets);
      this.changed(id);
      return withSideSettings(account, { budgets, drainAll: await this.drainAll.read() });
    });
  }

  async setPriority(id: string, priority: number): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, priority }));
  }

  async setRole(id: string, role: Account["role"]): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, role }));
  }

  async setDrainOnce(id: string, enabled: boolean, allProjects = false): Promise<Account | null> {
    const drainGeneration = enabled ? randomUUID() : null;
    // Recorded first: until the account carries this generation the record admits nothing.
    const admit = drainGeneration && allProjects
      ? async () => this.drainAll.write({ ...await this.drainAll.read(), [id]: drainGeneration })
      : undefined;
    return this.update(id, (account) => ({ ...account, drainOnce: enabled, drainGeneration }), admit);
  }

  async finishDrain(account: Account): Promise<Account | null> {
    return this.update(account.id, (current) =>
      current.drainOnce && current.drainGeneration === account.drainGeneration
        ? { ...current, drainOnce: false, drainGeneration: null }
        : current,
    );
  }

  async setCap(id: string, cap: Account["cap"]): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, cap }));
  }

  /** Run synchronous admission/dispatch against a snapshot protected from metadata writes.
   * Wrap the result so a returned network promise does not retain the mutation lock.
   */
  async withSnapshot<T>(action: (accounts: Account[]) => T): Promise<{value:T}> {
    return this.serialized(async () => ({value: action(await this.list())}));
  }

  async setAutopilotAllowed(id: string, allowed: boolean, expectedAllowed: boolean): Promise<Account | null> {
    z.boolean().parse(allowed);
    z.boolean().parse(expectedAllowed);
    return this.update(id, account => {
      if (account.autopilotAllowed !== expectedAllowed) throw Error('Account permission changed; refresh before saving.');
      return { ...account, autopilotAllowed: allowed };
    });
  }

  async setEmail(id: string, email: string | null, expectedEmail?:string|null): Promise<Account | null> {
    const parsed=z.string().trim().email().max(254).nullable().parse(email);
    return this.update(id, account => {
      if(account.kind==='oauth')throw Error('OAuth email is supplied by the provider.');
      if(expectedEmail!==undefined&&account.email!==expectedEmail)throw Error('Account email changed; refresh before saving.');
      return {...account,email:parsed};
    });
  }

  async reorder(provider: PoolProvider, accountIds: string[]): Promise<void> {
    return this.serialized(async () => {
      const accounts = await this.metadata.read();
      const current = accounts.filter(
        (account) => account.provider === provider,
      );
      const positions = new Map(accountIds.map((id, index) => [id, index]));
      if (
        positions.size !== accountIds.length ||
        current.length !== positions.size ||
        current.some((account) => !positions.has(account.id))
      ) {
        throw new Error(
          "Include every account for this provider exactly once. Refresh the account list and try again.",
        );
      }
      await this.metadata.write(
        accounts.map((account) => {
          const position = positions.get(account.id);
          return position === undefined
            ? account
            : { ...account, priority: position + 1 };
        }),
      );
    });
  }

  async recordUsed(
    id: string,
    lastUsedAt: number,
    lastUsedHostId: string,
  ): Promise<boolean> {
    return this.serialized(async () => {
      const accounts = await this.metadata.read();
      const index = accounts.findIndex((account) => account.id === id);
      const current = accounts[index];
      if (index < 0 || current === undefined) return false;
      if (
        current.lastUsedAt !== null &&
        current.lastUsedHostId === lastUsedHostId &&
        lastUsedAt - current.lastUsedAt < ACCOUNT_LAST_USED_PERSIST_MS
      ) {
        return false;
      }
      accounts[index] = accountMetadataSchema.parse({
        ...current,
        lastUsedAt,
        lastUsedHostId,
      });
      await this.metadata.write(accounts);
      return true;
    });
  }

  async setAccountUuid(
    id: string,
    accountUuid: string,
  ): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, accountUuid }));
  }

  private async update(
    id: string,
    change: (account: Account) => Account,
    beforeSave?: () => Promise<void>,
  ): Promise<Account | null> {
    return this.serialized(async () => {
      const accounts = await this.metadata.read();
      const index = accounts.findIndex((account) => account.id === id);
      const current = accounts[index];
      if (index < 0 || current === undefined) return null;
      const updated = accountMetadataSchema.parse(change(current));
      await beforeSave?.();
      const settings = await this.sideSettings();
      accounts[index] = updated;
      await this.metadata.write(accounts);
      this.changed(id);
      return withSideSettings(updated, settings);
    });
  }

  async readSecret(id: string): Promise<AccountSecret> {
    const parsed = JSON.parse(
      await fs.readFile(this.accountSecretPath(id), "utf8"),
    );
    return accountSecretSchema.parse(parsed);
  }

  async replaceClaudeAuthorization(
    id: string,
    identity: { email: string | null; accountUuid: string | null; subscriptionType: string | null; rateLimitTier: string | null },
    secret: AccountSecret,
  ): Promise<Account> {
    return this.serialized(async () => {
      const accounts = await this.metadata.read();
      const index = accounts.findIndex(account => account.id === id);
      const account = accounts[index];
      if (!account || account.provider !== "claude" || account.kind !== "oauth")
        throw new Error("Аккаунт Claude OAuth уже удалён / Claude OAuth account no longer exists.");
      const matches = account.accountUuid !== null
        ? account.accountUuid === identity.accountUuid
        : account.email !== null && identity.email !== null && account.email.toLowerCase() === identity.email.toLowerCase();
      if (!matches)
        throw new Error("Вы вошли в другой аккаунт. Авторизуйтесь под выбранной подпиской / Signed in to a different account.");
      const {draft:_draft,...authorizedAccount}=account;
      const updated = accountMetadataSchema.parse({
        ...authorizedAccount,
        email: identity.email,
        accountUuid: identity.accountUuid,
        subscriptionType: identity.subscriptionType,
        rateLimitTier: identity.rateLimitTier,
      });
      const previousSecret = account.draft ? null : await this.readSecret(id);
      try {
        await this.writeSecret(id, secret);
        accounts[index] = updated;
        await this.metadata.write(accounts);
      } catch (error) {
        try {
          if(previousSecret)await this.writeSecret(id, previousSecret);
          else await fs.rm(this.accountSecretPath(id),{force:true});
        } catch {
          throw new Error("Не удалось сохранить или восстановить авторизацию. Проверьте хранилище и повторите вход / Authorization persistence and rollback failed; repair storage and sign in again.");
        }
        throw error;
      }
      return updated;
    });
  }

  /** `identity.draftEmail` is the draft email captured when the sign-in started; it stays binding
   * even if a parallel sign-in has already completed the draft. */
  async replaceCodexAuthorization(id: string, codexAccountId: string, secret: AccountSecret, identity?: {email: string | null; draftEmail?: string}): Promise<Account> {
    return this.serialized(async () => {
      const accounts = await this.metadata.read();
      const index = accounts.findIndex(candidate => candidate.id === id);
      const account = accounts[index];
      if (account?.provider !== "codex" || account.kind !== "oauth") {
        throw new Error("Codex OAuth account no longer exists.");
      }
      const email = identity?.email ?? null;
      const sameEmail = (expected: string | null) => email !== null && expected !== null && email.toLowerCase() === expected.toLowerCase();
      const differentAccount = () => new Error("Codex — вы вошли в другой аккаунт. Войдите под почтой, указанной при добавлении / Signed in to a different account.");
      if (identity?.draftEmail !== undefined && !sameEmail(identity.draftEmail)) throw differentAccount();
      if (!account.draft) {
        if (account.codexAccountId !== codexAccountId) {
          throw new Error("Codex sign-in selected a different ChatGPT account.");
        }
        await this.writeSecret(id, secret);
        return account;
      }
      // First sign-in of a prepared account: bind only the identity it was created for.
      if (email === null || !sameEmail(account.email)) throw differentAccount();
      if (accounts.some(other => other.id !== id && other.provider === "codex" && other.codexAccountId === codexAccountId &&
          other.email?.toLowerCase() === email.toLowerCase())) {
        throw new Error("Codex — этот аккаунт уже добавлен в пул / This Codex account is already in the pool.");
      }
      const {draft: _draft, ...prepared} = account;
      const updated = accountMetadataSchema.parse({...prepared, email, codexAccountId, enabled: false});
      try {
        await this.writeSecret(id, secret);
        accounts[index] = updated;
        await this.metadata.write(accounts);
      } catch (error) {
        try {
          await fs.rm(this.accountSecretPath(id), {force: true});
        } catch {
          throw new Error("Не удалось сохранить или откатить авторизацию Codex. Проверьте хранилище и повторите вход / Codex authorization persistence and rollback failed.");
        }
        throw error;
      }
      return updated;
    });
  }

  /** Grok reports no account id, so the email is the only identity a sign-in can be checked against. */
  async replaceGrokAuthorization(id: string, email: string | null, secret: AccountSecret): Promise<Account> {
    return this.serialized(async () => {
      const accounts = await this.metadata.read();
      const index = accounts.findIndex(candidate => candidate.id === id);
      const account = accounts[index];
      const expected = grokSignInEmail(account);
      if (account === undefined || email?.toLowerCase() !== expected.toLowerCase()) {
        throw new Error("Grok — вы вошли в другой аккаунт. Войдите под почтой выбранного аккаунта / Signed in to a different account.");
      }
      if (!account.draft) {
        await this.writeSecret(id, secret);
        return account;
      }
      if (accounts.some(other => other.id !== id && other.provider === "grok" && other.kind === "oauth" &&
          other.email?.toLowerCase() === expected.toLowerCase())) {
        throw new Error("Grok — этот аккаунт уже добавлен в пул / This Grok account is already in the pool.");
      }
      const {draft: _draft, ...prepared} = account;
      const updated = accountMetadataSchema.parse({...prepared, enabled: false});
      try {
        await this.writeSecret(id, secret);
        accounts[index] = updated;
        await this.metadata.write(accounts);
      } catch (error) {
        try {
          await fs.rm(this.accountSecretPath(id), {force: true});
        } catch {
          throw new Error("Grok — не удалось сохранить или откатить авторизацию. Проверьте хранилище и повторите вход / Authorization persistence and rollback failed.");
        }
        throw error;
      }
      return updated;
    });
  }

  async writeSecret(id: string, secret: AccountSecret): Promise<void> {
    await this.initialize();
    const value = `${JSON.stringify(accountSecretSchema.parse(secret))}\n`;
    const destination = this.accountSecretPath(id);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, value, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, destination);
    this.changed(id);
    await fs.chmod(destination, 0o600);
  }

  private accountSecretPath(id: string): string {
    z.string().uuid().parse(id);
    return path.join(this.secretsDir, `account-${id}.json`);
  }

  private async serialized<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.mutationLock ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.mutationLock = tail;
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.mutationLock === tail) this.mutationLock = null;
    }
  }
}

// Keep the strict token format readable on downgrade. The binding stays
// local. Only a random revision is returned for compare-and-swap.
const quotaRecordSchema = z.object({
  binding: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.uuid(),
  enabled: z.boolean(),
}).strict();
const quotaChangeSchema = z.object({
  expected: z.object({
    hostId: z.string(), projectId: z.string(), purpose: z.literal("autopilot").nullable(),
    accountScope: clientAccountScopeSchema, revision: z.uuid(), enabled: z.boolean(),
    source: z.enum(["default", "operator"]), summary: z.unknown().optional(),
  }).strict(),
  enabled: z.boolean(),
}).strict();

function quotaBinding(token: StoredHubToken) {
  return createHash("sha256").update(JSON.stringify([
    token.hostId, token.projectId, token.purpose, token.accountScope, token.mintedAt, token.value,
  ])).digest("hex");
}

/** A key issued to people outside BB for named accounts. The pool's own thresholds guard BB's work, not theirs. */
function isTeamKey(token: StoredHubToken): boolean {
  return isExternalClient(token.hostId) && !!token.projectId && !token.threadId && token.purpose === undefined &&
    !!token.accountScope?.accountIds.length;
}

/** What the pool's own thresholds mean for one team key. It does not name the key. */
export interface TeamKeyThresholds {
  projectId: string;
  accountIds: readonly string[];
  /** The thresholds stop this key too, because an operator said so. */
  limited: boolean;
  /** The key leaves a part of the account's quota unused by its own limits. */
  ownReserve: boolean;
}

const scopeChangeSchema = z.object({
  expected: z.object({
    hostId: z.string(), projectId: z.string(), purpose: z.literal("autopilot").nullable(),
    accountScope: clientAccountScopeSchema, revision: z.uuid(),
  }).strict(),
  accountScope: clientAccountScopeSchema,
}).strict();

// Limits belong to the credential and not to its accounts, so a rebind keeps them.
const limitsRecordSchema = z.object({
  binding: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.uuid(),
  limits: savedClientLimitsSchema,
}).strict();
const limitsChangeSchema = z.object({
  expected: z.object({
    hostId: z.string(), projectId: z.string().nullable(), purpose: z.literal("autopilot").nullable(),
    limits: savedClientLimitsSchema.nullable(), usage: z.unknown().optional(), revision: z.uuid(),
  }).strict(),
  limits: clientLimitsSchema,
}).strict();

function limitsBinding(token: StoredHubToken) {
  return createHash("sha256").update(JSON.stringify([token.hostId, token.value])).digest("hex");
}

export class HubTokenStore {
  // Only decisions an operator saved. Without one the default of the key applies.
  private readonly quotaRecords = new Map<string, z.infer<typeof quotaRecordSchema>>();
  // Compare-and-swap revisions of keys that have no saved decision.
  private readonly quotaRevisions = new Map<string, string>();
  // Null limits mean a saved policy this process could not read.
  private readonly limitRecords = new Map<string, { revision: string; limits: ClientLimits | null }>();
  private readonly scopeRevisions = new Map<string, string>();
  private readonly hostLocks = new Map<string, Promise<void>>();
  private readonly groupLocks = new Map<string, Promise<void>>();
  private readonly tokens = new Map<string, StoredHubToken>();
  private readonly persistedLastUsedAt = new Map<string, number | null>();
  private readonly tokenIndex = new Map<string, string>();
  /** Taken last, right before a file changes: a thread file by its shard, any other record by its key. */
  private readonly fileLocks = new Map<string, Promise<void>>();
  /** Files whose last use is being written behind the answers. */
  private readonly lastUseWrites = new Map<string, Promise<void>>();
  /** Thread files whose write has not begun: it will hold every key that exists by then. */
  private readonly threadWrites = new Map<string, Promise<void>>();
  /** Those and the writes that have begun. */
  private readonly openWrites = new Set<Promise<void>>();
  private readonly legacyThreadKeys = new Set<string>();
  /** When a thread key was last given to BB for a start: its place in the order of all, and the time. */
  private readonly threadKeysGiven = new Map<string, { order: number; at: number }>();
  private threadKeyOrder = 0;
  private initialization: Promise<void> | null = null;

  constructor(
    private readonly secretsDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  async initialize(): Promise<void> {
    this.initialization ??= this.load();
    await this.initialization;
  }

  private async load(): Promise<void> {
    await fs.mkdir(this.secretsDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.secretsDir, 0o700);
    await fs.rm(path.join(this.secretsDir, "hub-key"), { force: true });
    const names = await fs.readdir(this.secretsDir);
    await this.loadThreads(names);
    for (const name of names) {
      if (!name.startsWith(HUB_TOKEN_PREFIX) || !name.endsWith(".json"))
        continue;
      const token = storedHubTokenSchema.parse(
        JSON.parse(await fs.readFile(path.join(this.secretsDir, name), "utf8")),
      );
      this.cacheToken(token);
      if (token.accountScope) {
        if (names.includes(path.basename(this.quotaPath(token.hostId)))) {
          const record = await this.readQuotaRecord(token.hostId);
          if (record && (!record.enabled || record.binding === quotaBinding(token))) this.quotaRecords.set(token.hostId, record);
        }
      }
      if (isExternalClient(token.hostId) && names.includes(path.basename(this.limitsPath(token.hostId))))
        this.limitRecords.set(token.hostId, await this.readLimits(token));
      this.persistedLastUsedAt.set(token.hostId, token.lastUsedAt);
    }
  }

  private async loadThreads(names: readonly string[]): Promise<void> {
    const keep = (token: StoredHubToken) => {
      this.cacheToken(token);
      this.persistedLastUsedAt.set(token.hostId, token.lastUsedAt);
    };
    const read = async (name: string) => JSON.parse(await fs.readFile(path.join(this.secretsDir, name), "utf8")) as unknown;
    for (const name of names.filter(name => THREAD_TOKENS_FILE.test(name)))
      for (const token of z.array(storedHubTokenSchema).parse(await read(name))) keep(token);
    const legacy = names.filter(name => name.startsWith(LEGACY_THREAD_TOKEN_PREFIX) && name.endsWith(".json"));
    for (let start = 0; start < legacy.length; start += LEGACY_READ_BATCH) {
      for (const value of await Promise.all(legacy.slice(start, start + LEGACY_READ_BATCH).map(read))) {
        const token = storedHubTokenSchema.parse(value);
        this.legacyThreadKeys.add(token.hostId);
        // An older version that ran in between may have issued a newer key.
        if ((this.tokens.get(token.hostId)?.mintedAt ?? -1) < token.mintedAt) keep(token);
      }
    }
    if (legacy.length) await this.saveThreads(new Map([...this.legacyThreadKeys].map(key => [key, this.tokens.get(key)!])));
  }

  /** Deletes the replaced one-per-thread files. Call it only after BB can no longer return to the
   * version that needs them: a rollback restores the directory that BB copied before the update. */
  async removeLegacyThreadFiles(signal: AbortSignal): Promise<void> {
    await this.initialize();
    for (const key of [...this.legacyThreadKeys]) {
      if (signal.aborted) return;
      await this.removeLegacyThreadFile(key);
    }
  }

  private async removeLegacyThreadFile(key: string): Promise<void> {
    if (!this.legacyThreadKeys.has(key)) return;
    await fs.rm(path.join(this.secretsDir, `${LEGACY_THREAD_TOKEN_PREFIX}${key}.json`), { force: true });
    this.legacyThreadKeys.delete(key);
  }

  /** Stores thread keys, or removes those given as null. The caller holds the lock of every key. */
  private async saveThreads(changes: ReadonlyMap<string, StoredHubToken | null>): Promise<void> {
    const shards = new Set([...changes.keys()].map(threadShard));
    await Promise.all([...shards].map(shard => this.serialized(shard, async () => {
      const mine = [...changes].filter(([key]) => threadShard(key) === shard);
      const kept = [...this.tokens].filter(([key]) => key.startsWith(THREAD_KEY_PREFIX) && threadShard(key) === shard && !changes.has(key));
      // The replaced file goes first: left behind, it would bring a removed key back.
      for (const [key, token] of mine) if (token === null) await this.removeLegacyThreadFile(key);
      await this.replaceFile(this.threadsPath(shard),
        [...kept.map(([, token]) => token), ...mine.flatMap(([, token]) => token ?? [])]);
      for (const [key, token] of mine) {
        if (token === null) this.forget(key);
        else {
          this.cacheToken(token);
          this.persistedLastUsedAt.set(key, token.lastUsedAt);
        }
      }
    }, this.fileLocks)));
  }

  /** Runs while nobody else can use or change these records. The caller holds the group lock. */
  private async holding<T>(keys: readonly string[], action: () => Promise<T>): Promise<T> {
    let release = () => {};
    const done = new Promise<void>(resolve => { release = resolve; });
    await Promise.all(keys.map(key => new Promise<void>(ready => {
      void this.serialized(key, async () => { ready(); await done; });
    })));
    try { return await action(); } finally { release(); }
  }

  /** The records of one machine, thread keys apart: those change together, file by file. */
  private scopedKeys(hostId: string): { threads: string[]; others: string[] } {
    const keys = this.readAll().filter(token => token.machineHostId === hostId).map(token => token.hostId);
    return { threads: keys.filter(key => key.startsWith(THREAD_KEY_PREFIX)), others: keys.filter(key => !key.startsWith(THREAD_KEY_PREFIX)) };
  }

  async forHost(hostId: string): Promise<string> {
    await this.initialize();
    return this.serialized(hostId, () => this.forHostRecord(hostId), this.groupLocks);
  }

  private async forHostRecord(hostId: string): Promise<string> {
    return this.serialized(hostId, async () => {
      const existing = this.read(hostId);
      if (existing !== null) return existing.value;
      const created = this.create(hostId);
      await this.write(hostId, created);
      return created.value;
    });
  }

  async forProject(hostId: string, projectId: string | null): Promise<string> {
    if (projectId === null) return this.forHost(hostId);
    const key = `scope_${createHash("sha256").update(JSON.stringify([hostId, projectId])).digest("hex")}`;
    await this.initialize();
    return this.serialized(hostId, async () => {
      await this.forHostRecord(hostId);
      return this.serialized(key, async () => {
        const existing = this.read(key);
        if (existing !== null) return existing.value;
        const token = storedHubTokenSchema.parse({ ...this.create(key), machineHostId: hostId, projectId });
        await this.write(key, token);
        return token.value;
      });
    }, this.groupLocks);
  }

  /** Operator-issued identity; neither the name nor request fields grant purpose. */
  async forIssuedClient(hostId: string, projectId: string | null, purpose?: "autopilot", accountScope?:ClientAccountScope): Promise<string> {
    if (accountScope !== undefined) {
      accountScope=clientAccountScopeSchema.parse(accountScope);
      if (!hostId.startsWith("external_") || projectId === null) throw Error("Account scope requires an external project binding.");
    }
    if (purpose !== undefined) z.literal("autopilot").parse(purpose);
    if (purpose === "autopilot" && projectId === null) throw Error('Autopilot clients require a project binding.');
    if (projectId !== null) z.string().min(1).max(200).parse(projectId);
    await this.initialize();
    return this.serialized(hostId, () => this.serialized(hostId, async () => {
      const all = this.readAll().filter(token => token.hostId === hostId || token.machineHostId === hostId);
      // Older project credentials also have a base host record. That record is not their authority.
      const scoped = all.filter(token => token.machineHostId === hostId);
      const issued = scoped.length ? scoped : all;
      if (issued.some(token => (token.projectId ?? null) !== projectId || token.purpose !== purpose || JSON.stringify(token.accountScope) !== JSON.stringify(accountScope))) {
        throw Error('Client binding differs; revoke before issuing a new identity.');
      }
      if (issued.length) return issued[0]!.value;
      const value = storedHubTokenSchema.parse({ ...this.create(hostId), ...(projectId === null ? {} : {projectId}), ...(purpose ? {purpose} : {}), ...(accountScope ? {accountScope} : {}) });
      // A file left by an earlier client of this name must not make the new one unreadable.
      if (isExternalClient(hostId)) await this.removeLimits(hostId);
      if (accountScope) {
        // A refusal outlives the revoked key: issuing the same name again must not lift it.
        const record = await this.readQuotaRecord(hostId);
        if (record?.enabled === false) this.quotaRecords.set(hostId, record);
      }
      await this.write(hostId, value);
      return value.value;
    }), this.groupLocks);
  }

  private quotaPath(hostId: string) {
    return path.join(this.secretsDir, "quota-" + this.tokenDigest(hostId) + ".json");
  }

  private async readQuotaRecord(hostId: string) {
    try {
      return quotaRecordSchema.parse(JSON.parse(await fs.readFile(this.quotaPath(hostId), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** The saved decision in force: a refusal always, a permission only for the issuance and accounts it was given for. */
  private quotaDecision(token: StoredHubToken) {
    const record = this.quotaRecords.get(token.hostId);
    return record && (!record.enabled || record.binding === quotaBinding(token)) ? record : undefined;
  }

  private refusesQuotaException(hostId: string): boolean {
    return this.quotaRecords.get(hostId)?.enabled === false;
  }

  async clientQuotaPolicy(hostId: string, input?: unknown) {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const token = this.read(hostId);
      if (!token?.accountScope || !token.projectId || token.threadId || !token.accountScope.accountIds.length)
        throw Error("A scoped external client is required.");
      const binding = quotaBinding(token);
      const record = this.quotaDecision(token);
      const revision = record?.revision ?? this.quotaRevisions.get(hostId) ?? randomUUID();
      const snapshot = {
        hostId, projectId: token.projectId, purpose: token.purpose ?? null,
        accountScope: structuredClone(token.accountScope), revision, enabled: record?.enabled ?? isTeamKey(token),
        source: record ? "operator" as const : "default" as const,
      };
      if (input === undefined) {
        if (!record) this.quotaRevisions.set(hostId, revision);
        return snapshot;
      }
      const { expected: { summary: _summary, ...expected }, enabled } = quotaChangeSchema.parse(input);
      if (JSON.stringify(expected) !== JSON.stringify(snapshot)) throw Error("Client policy changed. Read it again.");
      const next = { binding, enabled, revision: randomUUID() };
      await this.replaceSidecar(this.quotaPath(hostId), next);
      this.quotaRecords.set(hostId, next);
      return { ...snapshot, enabled, revision: next.revision, source: "operator" as const };
    });
  }

  /** Point an issued client at other accounts. Its secret, project, limits and a refused quota exception stay; a granted one does not. */
  async clientScopePolicy(hostId: string, input?: unknown, validate?: (scope: ClientAccountScope) => Promise<void>) {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const token = this.read(hostId);
      if (!token?.accountScope || !token.projectId || token.threadId) throw Error("A scoped external client is required.");
      const snapshot = {
        hostId, projectId: token.projectId, purpose: token.purpose ?? null,
        accountScope: structuredClone(token.accountScope), revision: this.scopeRevision(hostId),
      };
      if (input === undefined) return snapshot;
      const { expected, accountScope } = scopeChangeSchema.parse(input);
      if (JSON.stringify(expected) !== JSON.stringify(snapshot)) throw Error("Client scope changed. Read it again.");
      if (!accountScope.accountIds.length) throw Error("Name at least one account. Revoke the client to stop it.");
      if (accountScope.schema !== snapshot.accountScope.schema) throw Error("Switching the scope mode requires revoke and new issuance.");
      if (!validate) throw Error("The account scope cannot be verified here.");
      await validate(accountScope);
      if (JSON.stringify(accountScope) === JSON.stringify(snapshot.accountScope)) return snapshot;
      if (this.refusesQuotaException(hostId)) {
        // The refusal belongs to the client and follows it. A new revision outdates earlier snapshots.
        const refusal = { binding: quotaBinding({ ...token, accountScope }), enabled: false, revision: randomUUID() };
        await this.replaceSidecar(this.quotaPath(hostId), refusal);
        this.quotaRecords.set(hostId, refusal);
      } else {
        // Approval to pass the quota thresholds was given for the old accounts. Drop it before
        // the new ones apply, so it neither reaches them nor returns with a later rebind.
        // The default of the key applies again.
        this.quotaRecords.delete(hostId);
        await fs.rm(this.quotaPath(hostId), { force: true });
      }
      this.quotaRevisions.delete(hostId);
      await this.write(hostId, { ...token, accountScope });
      this.scopeRevisions.delete(hostId);
      return { ...snapshot, accountScope: structuredClone(accountScope), revision: this.scopeRevision(hostId) };
    });
  }

  /** Spending limits of an issued client. Reading writes nothing; a client without a file has none. */
  async clientLimitsPolicy(hostId: string, input?: unknown) {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const token = this.read(hostId);
      if (!token || !isExternalClient(hostId)) throw Error("An issued external client is required.");
      // Older project clients keep the project in linked records, beside the one that names the client.
      const linked = this.readAll().filter(item => item.machineHostId === hostId);
      const projects = new Set((linked.length ? linked : [token]).map(item => item.projectId ?? null));
      const record = this.limitRecords.get(hostId) ?? { revision: randomUUID(), limits: NO_CLIENT_LIMITS };
      const snapshot = {
        hostId, projectId: projects.size === 1 ? [...projects][0]! : null, purpose: token.purpose ?? null,
        limits: record.limits, revision: record.revision,
      };
      if (input === undefined) {
        this.limitRecords.set(hostId, record);
        return snapshot;
      }
      const { expected: { usage: _usage, ...expected }, limits: change } = limitsChangeSchema.parse(input);
      if (JSON.stringify(expected) !== JSON.stringify(snapshot)) throw Error("Client limits changed. Read them again.");
      const next = { revision: randomUUID(), limits: changeClientLimits(record.limits, change) };
      await this.replaceSidecar(this.limitsPath(hostId), { binding: limitsBinding(token), ...next });
      this.limitRecords.set(hostId, next);
      return { ...snapshot, ...next };
    });
  }

  /** Synchronous, so admission and the last check before dispatch both see the limits that hold now. */
  clientPolicy(presented: string | null): ClientPolicy | undefined {
    const token = this.dispatchCredential(presented);
    const hostId = token && (token.machineHostId ?? token.hostId);
    if (!hostId || !isExternalClient(hostId)) return undefined;
    const record = this.limitRecords.get(hostId);
    return { hostId, limits: record ? record.limits : NO_CLIENT_LIMITS };
  }

  private limitsPath(hostId: string) {
    return path.join(this.secretsDir, "limits-" + this.tokenDigest(hostId) + ".json");
  }

  private async readLimits(token: StoredHubToken) {
    try {
      const { binding, ...record } = limitsRecordSchema.parse(JSON.parse(await fs.readFile(this.limitsPath(token.hostId), "utf8")));
      if (binding === limitsBinding(token)) return record;
    } catch { /* Damaged limits stop this one client. They never lift its limits or stop the pool. */ }
    return { revision: randomUUID(), limits: null };
  }

  private async removeLimits(hostId: string) {
    this.limitRecords.delete(hostId);
    await fs.rm(this.limitsPath(hostId), { force: true });
  }

  /** Random and process-local: an operator's earlier copy never matches after a restart or a rebind. */
  private scopeRevision(hostId: string) {
    const revision = this.scopeRevisions.get(hostId) ?? randomUUID();
    this.scopeRevisions.set(hostId, revision);
    return revision;
  }

  private async replaceSidecar(destination: string, record: object) {
    const temporary = destination + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, destination);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Whether the pool's own thresholds are lifted: for a team key unless refused, for any other scoped key only when granted. */
  allowsQuotaException(presented: string | null, scope: ClientAccountScope): boolean {
    const token = this.dispatchCredential(presented);
    if (!token?.accountScope || token.threadId || JSON.stringify(token.accountScope) !== JSON.stringify(scope)) return false;
    // The default also holds for a rotated value in its grace period. A granted exception does not.
    if (isTeamKey(token)) return !this.refusesQuotaException(token.hostId);
    return presented === token.value && this.quotaDecision(token)?.enabled === true;
  }

  /** For the account cards. A key with unreadable limits is refused everywhere and therefore left out. */
  teamKeyThresholds(): TeamKeyThresholds[] {
    return this.readAll().filter(isTeamKey).flatMap(token => {
      const limits = this.limitRecords.get(token.hostId)?.limits;
      return limits === null ? [] : [{
        projectId: token.projectId!, accountIds: token.accountScope!.accountIds, limited: this.refusesQuotaException(token.hostId),
        ownReserve: limits !== undefined && (limits.minAccountRemaining5hPercent !== null || limits.minAccountRemainingWeeklyPercent !== null),
      }];
    });
  }

  /** A new key holds at once. Its file is waited for only briefly, and not by other chats: BB starts the agent
   * without any settings when the disk is slow. A key that is not in its file yet is written again at its first use. */
  async forThread(hostId: string, projectId: string | null, threadId: string, timed: Timed = untimed): Promise<string> {
    const thread=z.string().min(1).max(200).parse(threadId);
    const key=`${THREAD_KEY_PREFIX}${createHash('sha256').update(JSON.stringify([hostId,projectId,thread])).digest('hex')}`;
    await this.initialize();
    const {value,written}=await timed('key',this.serialized(hostId,async()=>{
      await this.forHostRecord(hostId);
      return this.serialized(key,async()=>{
        this.threadKeysGiven.set(key,{order:++this.threadKeyOrder,at:this.now()});
        const existing=this.read(key);
        if(existing!==null)return {value:existing.value,written:null};
        const token=storedHubTokenSchema.parse({...this.create(key),machineHostId:hostId,...(projectId===null?{}:{projectId}),threadId:thread});
        this.cacheToken(token);
        return {value:token.value,written:this.storeThreads(threadShard(key))};
      });
    },this.groupLocks));
    if(written){
      let timer:ReturnType<typeof setTimeout>|undefined;
      const enough=new Promise<void>(resolve=>{timer=setTimeout(resolve,KEY_FILE_WAIT_MS);});
      await timed('key-file',Promise.race([written,enough]).finally(()=>clearTimeout(timer)));
    }
    return value;
  }

  private threadKeys(threadId?: string): StoredHubToken[] {
    return [...this.tokens.values()].filter(token => token.hostId.startsWith(THREAD_KEY_PREFIX) &&
      token.threadId !== undefined && (threadId === undefined || token.threadId === threadId));
  }

  /** The threads that have a key. */
  threadIds(): string[] {
    return [...new Set(this.threadKeys().map(token => token.threadId!))];
  }

  hasThreadKey(threadId: string): boolean {
    return this.threadKeys(threadId).length > 0;
  }

  /** The present moment for `removeThreads`: a key given out later is not removed. */
  threadKeyMark(): number {
    return this.threadKeyOrder;
  }

  /** BB has just asked for the key and nobody has used it yet, so a start may be on its way. */
  threadKeyAwaitsUse(threadId: string): boolean {
    return this.threadKeys(threadId).some(({ hostId, lastUsedAt }) => {
      const given = this.threadKeysGiven.get(hostId);
      return given !== undefined && this.now() - given.at < THREAD_START_MS && (lastUsedAt ?? -1) < given.at;
    });
  }

  /** Ends the keys of these threads, except those given out after the mark. The next start of such a thread gets a new one. */
  async removeThreads(threadIds: readonly string[], mark: number): Promise<void> {
    await this.initialize();
    const ended = new Set(threadIds);
    const machines = new Set(this.threadKeys().filter(token => ended.has(token.threadId!)).map(token => token.machineHostId!));
    for (const machine of machines) {
      await this.serialized(machine, async () => {
        const keys = this.threadKeys().filter(token => token.machineHostId === machine && ended.has(token.threadId!)).map(token => token.hostId);
        await this.holding(keys, async () => {
          const old = keys.filter(key => this.tokens.has(key) && (this.threadKeysGiven.get(key)?.order ?? 0) <= mark);
          if (old.length) await this.saveThreads(new Map(old.map(key => [key, null])));
        });
      }, this.groupLocks);
    }
  }

  async projectForToken(presented: string | null): Promise<string | null> {
    if (presented === null) return null;
    await this.initialize();
    const key=this.tokenIndex.get(this.tokenDigest(presented));
    const token=key?this.read(key):null;
    return token&&matchesStoredToken(token,presented,this.now())?token.projectId??null:null;
  }

  async rotate(hostId: string): Promise<HubTokenSummary> {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const { threads, others } = this.scopedKeys(hostId);
      await this.holding(threads, () => this.saveThreads(new Map(threads.map(key => [key, this.rotated(key)]))));
      for (const key of others) await this.rotateOne(key);
      return this.rotateOne(hostId);
    }, this.groupLocks);
  }

  private async rotateOne(hostId: string): Promise<HubTokenSummary> {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const next = this.rotated(hostId);
      await this.write(hostId, next);
      const limits = this.limitRecords.get(hostId);
      if (limits?.limits) await this.replaceSidecar(this.limitsPath(hostId), { binding: limitsBinding(next), ...limits });
      return this.summary(next);
    });
  }

  private rotated(hostId: string): StoredHubToken {
    const current = this.read(hostId);
    const now = this.now();
    const next: StoredHubToken = { ...this.create(hostId), ...(current ? {projectId:current.projectId,purpose:current.purpose,accountScope:current.accountScope} : {}), ...(current?.machineHostId ? { machineHostId: current.machineHostId, projectId: current.projectId,threadId:current.threadId } : {}) };
    if (current !== null) {
      next.previous = [
        { value: current.value, expiresAt: now + HUB_TOKEN_GRACE_MS },
        ...current.previous.filter((token) => token.expiresAt > now),
      ];
    }
    return next;
  }

  async authenticate(presented: string | null): Promise<string | null> {
    return (await this.authenticateContext(presented))?.hostId ?? null;
  }

  /** Bind grace credentials to the current issuance, quota authority and account scope. */
  catalogRevision(presented: string | null): string | undefined {
    const token = this.dispatchCredential(presented);
    if (!token) return undefined;
    return this.tokenDigest(JSON.stringify([token.value, this.quotaRecords.get(token.hostId)?.revision,
      ...(token.accountScope ? [this.scopeRevision(token.hostId)] : [])]));
  }

  /** Synchronous dispatch fence, with no await between validation and transport. */
  validatesCredential(presented: string | null): boolean {
    return this.dispatchCredential(presented) !== undefined;
  }

  /** The key of a machine, also one of its projects or threads, and not of a plugin. */
  isMachineCredential(presented: string | null): boolean {
    const token = this.dispatchCredential(presented);
    return token !== undefined && !isPluginPrincipal(token.hostId);
  }

  validatesThread(presented: string | null, hostId: string, projectId: string, threadId: string): boolean {
    const token = this.dispatchCredential(presented);
    return token?.machineHostId === hostId && token.projectId === projectId && token.threadId === threadId &&
      token.accountScope === undefined && token.purpose === undefined;
  }

  validatesAccountScope(presented: string | null, scope: ClientAccountScope): boolean {
    const token = this.dispatchCredential(presented);
    return token !== undefined && JSON.stringify(token.accountScope) === JSON.stringify(scope);
  }

  private dispatchCredential(presented: string | null): StoredHubToken | undefined {
    if (presented === null) return undefined;
    const key = this.tokenIndex.get(this.tokenDigest(presented));
    const token = key === undefined ? undefined : this.tokens.get(key);
    return token !== undefined && matchesStoredToken(token, presented, this.now()) ? token : undefined;
  }

  /** Inspect only already-initialized state; never load, prune or update usage. */
  async inspectContext(presented: string | null): Promise<{ hostId: string; projectId: string | null; threadId?:string; purpose?:"autopilot"; accountScope?:ClientAccountScope } | null> {
    if (presented === null || this.initialization === null) return null;
    await this.initialization;
    const key = this.tokenIndex.get(this.tokenDigest(presented));
    const token = key === undefined ? null : this.tokens.get(key) ?? null;
    if (token === null || !matchesStoredToken(token, presented, this.now())) return null;
    return { hostId: token.machineHostId ?? token.hostId, projectId: token.projectId ?? null, ...(token.threadId ? { threadId: token.threadId } : {}), ...(token.purpose ? {purpose:token.purpose} : {}), ...(token.accountScope ? {accountScope:structuredClone(token.accountScope)} : {}) };
  }

  async authenticateContext(presented: string | null): Promise<{ hostId: string; projectId: string | null; threadId?:string; purpose?:"autopilot"; accountScope?:ClientAccountScope } | null> {
    if (presented === null) return null;
    await this.initialize();
    const matchedHostId=this.tokenIndex.get(this.tokenDigest(presented));
    if (matchedHostId === undefined) return null;
    return this.serialized(matchedHostId, async () => {
      const matched = this.read(matchedHostId);
      if (
        matched === null ||
        !matchesStoredToken(matched, presented, this.now())
      )
        return null;
      const usedAt = this.now();
      const next = storedHubTokenSchema.parse({
        ...matched,
        lastUsedAt: usedAt,
        previous: matched.previous.filter((token) => token.expiresAt > usedAt),
      });
      const persistedAt = this.persistedLastUsedAt.get(matched.hostId) ?? null;
      this.cacheToken(next);
      if (
        persistedAt === null ||
        usedAt - persistedAt >= HUB_TOKEN_LAST_USED_PERSIST_MS
      )
        this.storeLastUse(matched.hostId);
      return { hostId: matched.machineHostId ?? matched.hostId, projectId: matched.projectId ?? null,...(matched.threadId?{threadId:matched.threadId}:{}),...(matched.purpose?{purpose:matched.purpose}:{}),...(matched.accountScope?{accountScope:structuredClone(matched.accountScope)}:{}) };
    });
  }

  /**
   * Stores when a key was last used, without making its request wait for the disk. The file lock
   * orders it with rotation and removal, and it writes only what is held at that moment, so a
   * removed key does not return. A failed write changes no answer; the next use tries again.
   */
  private storeLastUse(hostId: string): void {
    const file = this.fileOf(hostId);
    if (this.lastUseWrites.has(file)) return;
    const write = this.serialized(file, async () => {
      if (!this.tokens.has(hostId)) return;
      // One file holds many thread keys: this write counts for all of them.
      if (hostId.startsWith(THREAD_KEY_PREFIX)) return this.saveHeldThreads(file);
      const token = storedHubTokenSchema.parse(this.tokens.get(hostId));
      await this.replaceFile(this.tokenPath(hostId), token);
      this.persistedLastUsedAt.set(hostId, token.lastUsedAt);
    }, this.fileLocks).catch(() => undefined).finally(() => { this.lastUseWrites.delete(file); });
    this.lastUseWrites.set(file, write);
  }

  /** Writes the thread keys of one file as they are held when its turn comes, so a removed key does not return.
   * Whoever asks before that shares the write. It never fails: what is missing in the file is written again at its next use. */
  private storeThreads(shard: string): Promise<void> {
    const waiting = this.threadWrites.get(shard);
    if (waiting) return waiting;
    const write = this.serialized(shard, async () => {
      this.threadWrites.delete(shard);
      await this.saveHeldThreads(shard);
    }, this.fileLocks).catch(() => undefined).finally(() => { this.openWrites.delete(write); });
    this.threadWrites.set(shard, write);
    this.openWrites.add(write);
    return write;
  }

  /** The caller holds the lock of the file. */
  private async saveHeldThreads(shard: string): Promise<void> {
    const held = [...this.tokens.values()].filter(token => token.hostId.startsWith(THREAD_KEY_PREFIX) && threadShard(token.hostId) === shard);
    await this.replaceFile(this.threadsPath(shard), held);
    for (const token of held) this.persistedLastUsedAt.set(token.hostId, token.lastUsedAt);
  }

  /** Resolves once no key and no last use is being written. BB copies the directory right after disposal. */
  async settled(): Promise<void> {
    while (this.lastUseWrites.size || this.openWrites.size) await Promise.all([...this.lastUseWrites.values(), ...this.openWrites]);
  }

  async list(): Promise<HubTokenSummary[]> {
    await this.initialize();
    return this.readAll()
      .filter(token => !token.machineHostId)
      .map(token => this.summary({ ...token, lastUsedAt: this.readAll()
        .filter(scoped => scoped.machineHostId === token.hostId)
        .reduce<number | null>((last, scoped) => scoped.lastUsedAt === null ? last : Math.max(last ?? 0, scoped.lastUsedAt), token.lastUsedAt) }))
      .sort((left, right) => left.hostId.localeCompare(right.hostId));
  }

  /** The plugins of BB that have a key here. */
  pluginPrincipals(): string[] {
    return [...this.tokens.keys()].filter(isPluginPrincipal);
  }

  /** Ends the keys of machines that are gone. Plugins are no machines: `PluginClients` ends theirs. */
  async prune(hostIds: readonly string[]): Promise<void> {
    await this.initialize();
    const enrolled = new Set(hostIds);
    const stale = new Set(this.readAll().map(token => token.machineHostId ?? token.hostId)
      .filter(hostId => !enrolled.has(hostId) && !isPluginPrincipal(hostId)));
    await Promise.all([...stale].map(hostId => this.remove(hostId)));
  }

  async remove(hostId: string): Promise<void> {
    await this.initialize();
    await this.serialized(hostId, async () => {
      const { threads, others } = this.scopedKeys(hostId);
      await this.holding(threads, () => this.saveThreads(new Map(threads.map(key => [key, null]))));
      for (const key of others) await this.removeRecord(key);
      await this.removeRecord(hostId);
    }, this.groupLocks);
  }

  private async removeRecord(hostId: string): Promise<void> {
    await this.serialized(hostId, async () => {
      const { refused, old } = await this.serialized(this.fileOf(hostId), async () => {
        await fs.rm(this.tokenPath(hostId), { force: true });
        return { refused: this.refusesQuotaException(hostId), old: this.forget(hostId) };
      }, this.fileLocks);
      if (isExternalClient(hostId)) await this.removeLimits(hostId);
      // A refusal stays on disk for a key issued later under the same name. It holds no secret.
      if (old?.accountScope && !refused) await fs.rm(this.quotaPath(hostId), { force: true });
    });
  }

  private forget(hostId: string): StoredHubToken | undefined {
    const old=this.tokens.get(hostId);
    if(old)for(const value of [old.value,...old.previous.map(item=>item.value)])this.tokenIndex.delete(this.tokenDigest(value));
    this.tokens.delete(hostId);
    this.quotaRecords.delete(hostId);
    this.quotaRevisions.delete(hostId);
    this.scopeRevisions.delete(hostId);
    this.persistedLastUsedAt.delete(hostId);
    this.threadKeysGiven.delete(hostId);
    return old;
  }

  private create(hostId: string): StoredHubToken {
    return storedHubTokenSchema.parse({
      hostId,
      value: randomBytes(32).toString("base64url"),
      mintedAt: this.now(),
      lastUsedAt: null,
      previous: [],
    });
  }

  private summary(token: StoredHubToken): HubTokenSummary {
    return hubTokenSummarySchema.parse({
      hostId: token.hostId,
      hostName: null,
      mintedAt: token.mintedAt,
      lastUsedAt: token.lastUsedAt,
    });
  }

  private read(hostId: string): StoredHubToken | null {
    const token = this.tokens.get(hostId);
    if (token === undefined) return null;
    const previous = token.previous.filter(
      (candidate) => candidate.expiresAt > this.now(),
    );
    if (previous.length === token.previous.length) return token;
    const pruned = storedHubTokenSchema.parse({ ...token, previous });
    this.cacheToken(pruned);
    return pruned;
  }

  private readAll(): StoredHubToken[] {
    return [...this.tokens.keys()].flatMap((hostId) => {
      const token = this.read(hostId);
      return token === null ? [] : [token];
    });
  }

  private tokenDigest(value:string):string{return createHash('sha256').update(value).digest('hex');}

  // Request authentication is independent of the number of historical threads.
  // Keep rotation grace values indexed; matching still checks their expiry and
  // compares the stored secret inside the per-record serialization lock.
  private cacheToken(token:StoredHubToken):void{
    const old=this.tokens.get(token.hostId);
    if(old)for(const value of [old.value,...old.previous.map(item=>item.value)])this.tokenIndex.delete(this.tokenDigest(value));
    if (old?.value !== token.value) {
      if (!this.refusesQuotaException(token.hostId)) this.quotaRecords.delete(token.hostId);
      this.quotaRevisions.delete(token.hostId);
    }
    this.tokens.set(token.hostId,token);
    for(const value of [token.value,...token.previous.map(item=>item.value)])this.tokenIndex.set(this.tokenDigest(value),token.hostId);
  }

  private async write(hostId: string, token: StoredHubToken): Promise<void> {
    await this.initialize();
    if (hostId.startsWith(THREAD_KEY_PREFIX)) return this.saveThreads(new Map([[hostId, token]]));
    await this.serialized(this.fileOf(hostId), async () => {
      await this.replaceFile(this.tokenPath(hostId), storedHubTokenSchema.parse(token));
      this.cacheToken(token);
      this.persistedLastUsedAt.set(hostId, token.lastUsedAt);
    }, this.fileLocks);
  }

  /** Names the lock of the file that holds this record. A shard is one hex digit, so the names never meet. */
  private fileOf(hostId: string): string {
    return hostId.startsWith(THREAD_KEY_PREFIX) ? threadShard(hostId) : `record:${hostId}`;
  }

  private threadsPath(shard: string): string {
    return path.join(this.secretsDir, `thread-tokens-${shard}.json`);
  }

  private async replaceFile(destination: string, value: unknown): Promise<void> {
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, destination);
    await fs.chmod(destination, 0o600);
  }

  private tokenPath(hostId: string): string {
    const safeHostId = z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/u)
      .parse(hostId);
    return path.join(this.secretsDir, `${HUB_TOKEN_PREFIX}${safeHostId}.json`);
  }

  private async serialized<T>(
    hostId: string,
    action: () => Promise<T>,
    locks = this.hostLocks,
  ): Promise<T> {
    const previous = locks.get(hostId) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    locks.set(hostId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (locks.get(hostId) === tail) locks.delete(hostId);
    }
  }
}

// Built once: every write of a thread file asks for the shard of all thread keys.
const threadHashSchema = z.string().regex(/^[0-9a-f]{64}$/u);

/** Keys end in a SHA-256, so its first digit spreads them evenly. */
function threadShard(key: string): string {
  return threadHashSchema.parse(key.slice(THREAD_KEY_PREFIX.length))[0]!;
}

function matchesStoredToken(
  token: StoredHubToken,
  presented: string,
  now: number,
): boolean {
  const currentMatches = safeTokenEqual(presented, token.value);
  let previousMatches = false;
  for (const previous of token.previous) {
    const equal = safeTokenEqual(presented, previous.value);
    if (previous.expiresAt > now && equal) previousMatches = true;
  }
  return currentMatches || previousMatches;
}

export class RoutingStore {
  private readonly unsavedRoutes = new Map<string, Omit<RoutedThread, "threadId">>();
  constructor(
    private readonly kv: PoolKvStorage,
    private readonly now: () => number = Date.now,
  ) {}

  async isBypassed(threadId: string): Promise<boolean> {
    return (await this.kv.get(this.bypassKey(threadId))) === true;
  }

  private switchOf(provider: PoolProvider): KeptRecord<unknown> {
    return KeptRecord.of(this.kv, `routing.${provider}`, raw => raw);
  }

  async isProviderEnabled(provider: PoolProvider): Promise<boolean> {
    return (await this.switchOf(provider).read()) !== false;
  }

  /** The saved routing switch, or null when the owner never set it. */
  async providerSetting(provider: PoolProvider): Promise<boolean | null> {
    const value = await this.switchOf(provider).read();
    return typeof value === "boolean" ? value : null;
  }

  async setProviderEnabled(
    provider: PoolProvider,
    enabled: boolean,
  ): Promise<void> {
    await this.switchOf(provider).write(enabled);
  }

  async setBypassed(threadId: string, bypassed: boolean): Promise<void> {
    if (bypassed) await this.kv.set(this.bypassKey(threadId), true);
    else await this.kv.delete(this.bypassKey(threadId));
  }

  /** Nobody waits for this record. One that could not be written counts all the same and is written with the next. */
  noteRouted(threadId: string, hostId: string): void {
    this.unsavedRoutes.set(threadId, { hostId, routedAt: this.now() });
    void this.saveRoutes();
  }

  async saveRoutes(): Promise<void> {
    await Promise.all([...this.unsavedRoutes].map(async ([threadId, route]) => {
      try {
        await this.kv.set(this.routedKey(threadId), route);
        if (this.unsavedRoutes.get(threadId) === route) this.unsavedRoutes.delete(threadId);
      } catch { /* It stays in the list. */ }
    }));
  }

  async listRoutedSince(cutoff: number): Promise<RoutedThread[]> {
    await this.saveRoutes();
    const unsaved = new Map(this.unsavedRoutes);
    const routed: RoutedThread[] = [...unsaved].map(([threadId, route]) => ({ threadId, ...route }));
    for (const key of await this.kv.list("routed:")) {
      if (unsaved.has(key.slice("routed:".length))) continue;
      const value = routedThreadSchema.parse(await this.kv.get(key));
      if (value.routedAt < cutoff) {
        await this.kv.delete(key);
        continue;
      }
      routed.push({ threadId: key.slice("routed:".length), ...value });
    }
    return routed;
  }

  private bypassKey(threadId: string): string {
    return `bypass:${z.string().min(1).parse(threadId)}`;
  }

  private routedKey(threadId: string): string {
    return `routed:${z.string().min(1).parse(threadId)}`;
  }
}

function safeTokenEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}

const quotaRowSchema = z
  .object({
    account_id: z.string().uuid(),
    five_hour_utilization: z.number().nullable(),
    five_hour_reset_at: z.number().int().nullable(),
    five_hour_status: z.string().nullable(),
    seven_day_utilization: z.number().nullable(),
    seven_day_reset_at: z.number().int().nullable(),
    seven_day_status: z.string().nullable(),
    representative_claim: z.string().nullable(),
    bucket_exhaustion_json: z.string(),
    family_weekly_json: z.string(),
    limit_windows_json: z.string(),
    codex_usage_evidence_json: z.string().nullable().optional(),
    zai_usage_evidence_json: z.string().nullable().optional(),
    provider_budget_evidence_json: z.string().nullable().optional(),
    observed_at: z.number().int().nullable(),
    held_until: z.number().int().nullable(),
    error: z.string().nullable(),
  })
  .strict();

const EMPTY_QUOTA = {
  fiveHourUtilization: null,
  fiveHourResetAt: null,
  fiveHourStatus: null,
  sevenDayUtilization: null,
  sevenDayResetAt: null,
  sevenDayStatus: null,
  representativeClaim: null,
  familyWeekly: EMPTY_FAMILY_WEEKLY,
  limitWindows: [],
  observedAt: null,
  heldUntil: null,
  error: null,
};

export class QuotaStore {
  constructor(private readonly db: Database.Database, private readonly now = Date.now) {}

  resetCredits(accountId: string): ResetCredits | null {
    const row = this.db.prepare("SELECT credits_json FROM pool_reset_credits WHERE account_id = ?")
      .get(accountId) as { credits_json: string } | undefined;
    return row === undefined ? null : resetCreditsSchema.parse(JSON.parse(row.credits_json));
  }

  putResetCredits(accountId: string, credits: ResetCredits): void {
    this.db.prepare(`INSERT INTO pool_reset_credits (account_id, credits_json)
      VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET credits_json = excluded.credits_json`)
      .run(accountId, JSON.stringify(resetCreditsSchema.parse(credits)));
  }

  clearResetCredits(accountId: string): void {
    this.db.prepare("DELETE FROM pool_reset_credits WHERE account_id = ?").run(accountId);
  }

  successfulRequests(accountId: string): number {
    const row = this.db
      .prepare("SELECT successful_requests FROM pool_account_requests WHERE account_id = ?")
      .get(accountId) as { successful_requests: number } | undefined;
    return row?.successful_requests ?? 0;
  }

  recordSuccessfulRequest(accountId: string): void {
    this.db.prepare(`INSERT INTO pool_account_requests (account_id, successful_requests)
      VALUES (?, 1) ON CONFLICT(account_id) DO UPDATE
      SET successful_requests = successful_requests + 1`).run(accountId);
  }

  get(accountId: string): AccountQuota {
    const row = quotaRowSchema
      .optional()
      .parse(
        this.db
          .prepare("SELECT * FROM account_quota WHERE account_id = ?")
          .get(accountId),
      );
    if (row === undefined) {
      return quotaSchema.parse({ accountId, ...EMPTY_QUOTA });
    }
    return quotaSchema.parse({
      accountId: row.account_id,
      fiveHourUtilization: row.five_hour_utilization,
      fiveHourResetAt: row.five_hour_reset_at,
      fiveHourStatus: row.five_hour_status,
      sevenDayUtilization: row.seven_day_utilization,
      sevenDayResetAt: row.seven_day_reset_at,
      sevenDayStatus: row.seven_day_status,
      representativeClaim: row.representative_claim,
      familyWeekly: JSON.parse(row.family_weekly_json),
      limitWindows: this.neuralDeep().get(accountId)?.filter(window => this.now() - window.observedAt <= PROVIDER_BUDGET_MAX_AGE_MS)
        ?? JSON.parse(row.limit_windows_json),
      ...(row.codex_usage_evidence_json == null ? {} : { codexUsageEvidence: JSON.parse(row.codex_usage_evidence_json) }),
      ...(row.zai_usage_evidence_json == null ? {} : { zaiUsageEvidence: JSON.parse(row.zai_usage_evidence_json) }),
      ...(row.provider_budget_evidence_json == null ? {} : { providerBudgetEvidence: JSON.parse(row.provider_budget_evidence_json) }),
      observedAt: row.observed_at,
      heldUntil: row.held_until,
      error: row.error,
    });
  }

  // The persisted evidence and row schemas are strict on previous releases.
  // Keep optional display data local to the observation and out of both schemas.
  private readonly cursorDetails = new Map<string, {observedAt:number, details:ReturnType<typeof cursorUsageDetails>}>();

  cursorUsage(accountId:string, observedAt:number) {
    const cached=this.cursorDetails.get(accountId);
    return cached?.observedAt===observedAt ? cached.details : undefined;
  }

  // The windows of the last NeuralDeep answer. They outlive the evidence, which every check clears first,
  // so the ceilings hold during a check and after a failed one. NeuralDeep reports no reset, so only their
  // age ends them. They have a table of their own: an older version would never renew or end them.
  private neuralDeepRows?: Map<string, LimitWindow[]>;

  private neuralDeep(): Map<string, LimitWindow[]> {
    return this.neuralDeepRows ??= new Map((this.db.prepare("SELECT account_id, windows_json FROM pool_neuraldeep_windows").all() as
      { account_id: string; windows_json: string }[]).map(row => [row.account_id, z.array(limitWindowSchema).parse(JSON.parse(row.windows_json))]));
  }

  private keepNeuralDeep(accountId: string, windows: LimitWindow[]): void {
    if (isDeepStrictEqual(this.neuralDeep().get(accountId), windows)) return;
    this.db.prepare(`INSERT INTO pool_neuraldeep_windows (account_id, windows_json)
      VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET windows_json = excluded.windows_json`).run(accountId, JSON.stringify(windows));
    this.neuralDeep().set(accountId, windows);
  }

  // The latest complete reading of each window, for clients that must leave part of the quota.
  // The saved row cannot hold them, and the first usage check after a restart brings new ones.
  private readonly readings = new Map<string, readonly RemainingReading[]>();

  remaining(accountId: string): readonly RemainingReading[] { return this.readings.get(accountId) ?? []; }

  observeRemaining(accountId: string, readings: readonly RemainingReading[], now: number): void {
    let latest = this.remaining(accountId);
    for (const reading of readings) {
      const previous = latest.find(item => item.window === reading.window);
      // A reading dated ahead comes from before the clock was moved back and must not hide a new one.
      if (previous && previous.observedAt <= now && (previous.observedAt > reading.observedAt ||
          previous.observedAt === reading.observedAt && previous.remainingPercent <= reading.remainingPercent)) continue;
      latest = previous ? latest.map(item => item === previous ? reading : item) : [...latest, reading];
    }
    if (latest.length) this.readings.set(accountId, latest);
  }

  put(quota: AccountQuota, cursorDetails?:ReturnType<typeof cursorUsageDetails>): void {
    const value = quotaSchema.parse(quota);
    if (value.providerBudgetEvidence?.provider === "neuraldeep")
      this.keepNeuralDeep(value.accountId, neuralDeepWindows(value.providerBudgetEvidence));
    this.db
      .prepare(
        `INSERT INTO account_quota (
          account_id, five_hour_utilization, five_hour_reset_at,
          five_hour_status, seven_day_utilization, seven_day_reset_at,
          seven_day_status, representative_claim, bucket_exhaustion_json,
          family_weekly_json, limit_windows_json, observed_at, held_until, error, codex_usage_evidence_json, zai_usage_evidence_json, provider_budget_evidence_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          five_hour_utilization = excluded.five_hour_utilization,
          five_hour_reset_at = excluded.five_hour_reset_at,
          five_hour_status = excluded.five_hour_status,
          seven_day_utilization = excluded.seven_day_utilization,
          seven_day_reset_at = excluded.seven_day_reset_at,
          seven_day_status = excluded.seven_day_status,
          representative_claim = excluded.representative_claim,
          family_weekly_json = excluded.family_weekly_json,
          limit_windows_json = excluded.limit_windows_json,
          observed_at = excluded.observed_at,
          held_until = CASE WHEN account_quota.held_until > ?
            THEN MAX(account_quota.held_until, COALESCE(excluded.held_until, 0))
            ELSE excluded.held_until END,
          error = excluded.error,
          codex_usage_evidence_json = excluded.codex_usage_evidence_json,
          zai_usage_evidence_json = excluded.zai_usage_evidence_json,
          provider_budget_evidence_json = excluded.provider_budget_evidence_json`,
      )
      .run(
        value.accountId,
        value.fiveHourUtilization,
        value.fiveHourResetAt,
        value.fiveHourStatus,
        value.sevenDayUtilization,
        value.sevenDayResetAt,
        value.sevenDayStatus,
        value.representativeClaim,
        JSON.stringify(value.familyWeekly),
        JSON.stringify(this.neuralDeep().has(value.accountId) ? [] : value.limitWindows),
        value.observedAt,
        value.heldUntil,
        value.error,
        value.codexUsageEvidence === undefined ? null : JSON.stringify(value.codexUsageEvidence),
        value.zaiUsageEvidence === undefined ? null : JSON.stringify(value.zaiUsageEvidence),
        value.providerBudgetEvidence === undefined ? null : JSON.stringify(value.providerBudgetEvidence),
        this.now(),
      );
    const proof=value.providerBudgetEvidence;
    if(proof?.provider!=='cursor')this.cursorDetails.delete(value.accountId);
    else if(cursorDetails)this.cursorDetails.set(value.accountId,{observedAt:proof.observedAt,details:cursorDetails});
  }

  remove(accountId: string): void {
    this.cursorDetails.delete(accountId);
    this.readings.delete(accountId);
    this.neuralDeep().delete(accountId);
    this.db.prepare("DELETE FROM pool_neuraldeep_windows WHERE account_id = ?").run(accountId);
    this.db
      .prepare("DELETE FROM account_quota WHERE account_id = ?")
      .run(accountId);
    this.db.prepare("DELETE FROM pool_account_requests WHERE account_id = ?").run(accountId);
    this.clearResetCredits(accountId);
  }
}

const affinityRowSchema = z.object({
  affinity_key: z.string(),
  account_id: z.string().uuid(),
  last_used_at: z.number().int(),
});

const activeAccountRowSchema = z.object({
  provider: providerSchema,
  account_id: z.string().uuid(),
});

export interface AccountBinding {
  accountId: string;
  lastUsedAt: number;
}

/** The last use of an unchanged observation is only shown and sorts cold conversations. */
const OBSERVATION_REFRESH_MS = 60_000;

export class PoolAffinityStore {
  private observations?: Record<"read" | "write" | "trim", Database.Statement>;

  constructor(private readonly db: Database.Database) {}

  /** Prepared once: every answer of the pool records up to two observations. */
  private observationStatements() {
    return this.observations ??= {
      read: this.db.prepare("SELECT * FROM pool_observation WHERE affinity_key = ?"),
      write: this.db.prepare(`INSERT INTO pool_observation (affinity_key, account_id, last_used_at) VALUES (?, ?, ?)
        ON CONFLICT(affinity_key) DO UPDATE SET account_id = excluded.account_id, last_used_at = excluded.last_used_at`),
      trim: this.db.prepare(`DELETE FROM pool_observation WHERE affinity_key NOT IN (
        SELECT affinity_key FROM pool_observation ORDER BY last_used_at DESC LIMIT 4096)`),
    };
  }

  recordObservation(key: string, accountId: string, now: number): void {
    const { read, write, trim } = this.observationStatements();
    // Asked from the table, not from memory: other code removes observations too, and then this one is new again.
    const saved = read.get(key) as { account_id: string; last_used_at: number } | undefined;
    const age = saved === undefined ? -1 : now - saved.last_used_at;
    if (saved?.account_id === accountId && age >= 0 && age < OBSERVATION_REFRESH_MS) return;
    write.run(key, accountId, now);
    // Only a new conversation makes the table longer.
    if (saved === undefined) trim.run();
  }

  observation(key: string): AccountBinding | null {
    const row = this.observationStatements().read.get(key);
    if (row === undefined) return null;
    const parsed = affinityRowSchema.parse(row);
    return { accountId: parsed.account_id, lastUsedAt: parsed.last_used_at };
  }

  loadBindings(since: number, limit: number): Map<string, AccountBinding> {
    this.db
      .prepare("DELETE FROM pool_affinity WHERE last_used_at <= ?")
      .run(since);
    this.db
      .prepare(
        `DELETE FROM pool_affinity WHERE affinity_key NOT IN (
        SELECT affinity_key FROM pool_affinity ORDER BY last_used_at DESC, rowid DESC LIMIT ?
      )`,
      )
      .run(limit);
    return new Map(
      z
        .array(affinityRowSchema)
        .parse(
          this.db
            .prepare("SELECT * FROM pool_affinity ORDER BY last_used_at, rowid")
            .all(),
        )
        .map((row) => [
          row.affinity_key,
          { accountId: row.account_id, lastUsedAt: row.last_used_at },
        ]),
    );
  }

  loadActiveAccounts(): Map<PoolProvider, { accountId: string }> {
    return new Map(
      z
        .array(activeAccountRowSchema)
        .parse(this.db.prepare("SELECT * FROM pool_active_account").all())
        .map((row) => [row.provider, { accountId: row.account_id }]),
    );
  }

  loadProjectActiveAccounts(): Map<string, { accountId: string }> {
    const rows = z.array(z.object({ provider: providerSchema, project_id: z.string(), account_id: z.string().uuid() }))
      .parse(this.db.prepare("SELECT * FROM pool_project_active_account").all());
    return new Map(rows.map(row => [`${row.provider}:${row.project_id}`, { accountId: row.account_id }]));
  }

  putProjectActiveAccount(provider: PoolProvider, projectId: string, accountId: string): void {
    this.db.prepare(`INSERT INTO pool_project_active_account (provider, project_id, account_id) VALUES (?, ?, ?)
      ON CONFLICT(provider, project_id) DO UPDATE SET account_id = excluded.account_id`).run(provider, projectId, accountId);
  }

  putBinding(key: string, binding: AccountBinding): void {
    this.db
      .prepare(
        `INSERT INTO pool_affinity (affinity_key, account_id, last_used_at) VALUES (?, ?, ?)
       ON CONFLICT(affinity_key) DO UPDATE SET account_id = excluded.account_id, last_used_at = excluded.last_used_at`,
      )
      .run(key, binding.accountId, binding.lastUsedAt);
  }

  removeBinding(key: string): void {
    this.db
      .prepare("DELETE FROM pool_affinity WHERE affinity_key = ?")
      .run(key);
  }

  putActiveAccount(provider: PoolProvider, accountId: string): void {
    this.db
      .prepare(
        `INSERT INTO pool_active_account (provider, account_id) VALUES (?, ?)
       ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id`,
      )
      .run(provider, accountId);
  }
}

export const QUOTA_MIGRATIONS = [
  `CREATE TABLE account_quota (
    account_id TEXT PRIMARY KEY,
    five_hour_utilization REAL,
    five_hour_reset_at INTEGER,
    five_hour_status TEXT,
    seven_day_utilization REAL,
    seven_day_reset_at INTEGER,
    seven_day_status TEXT,
    representative_claim TEXT,
    bucket_exhaustion_json TEXT NOT NULL DEFAULT '{}',
    observed_at INTEGER,
    held_until INTEGER,
    error TEXT
  )`,
  `ALTER TABLE account_quota ADD COLUMN family_weekly_json TEXT NOT NULL DEFAULT '{"fable":null,"sonnet":null,"opus":null,"haiku":null,"other":null}'`,
  `ALTER TABLE account_quota ADD COLUMN limit_windows_json TEXT NOT NULL DEFAULT '[]'`,
  `CREATE TABLE pool_affinity (
    affinity_key TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    last_used_at INTEGER NOT NULL
  );
  CREATE TABLE pool_active_account (
    provider TEXT PRIMARY KEY,
    account_id TEXT NOT NULL
  )`,
  `CREATE TABLE pool_observation (
    affinity_key TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    last_used_at INTEGER NOT NULL
  ); INSERT INTO pool_observation SELECT * FROM pool_affinity;`,
  `CREATE TABLE pool_account_requests (
    account_id TEXT PRIMARY KEY,
    successful_requests INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE pool_reset_credits (
    account_id TEXT PRIMARY KEY,
    credits_json TEXT NOT NULL
  )`,
  `CREATE TABLE pool_project_active_account (
    provider TEXT NOT NULL, project_id TEXT NOT NULL, account_id TEXT NOT NULL,
    PRIMARY KEY(provider, project_id)
  )`,
  `ALTER TABLE account_quota ADD COLUMN codex_usage_evidence_json TEXT`,
  `ALTER TABLE account_quota ADD COLUMN zai_usage_evidence_json TEXT`,
  `ALTER TABLE account_quota ADD COLUMN provider_budget_evidence_json TEXT`,
  `CREATE TABLE pool_native_quota_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    state_json TEXT NOT NULL
  )`,
  codexResetSignalsMigration,
  clientUsageMigration,
  egressDecisionsMigration,
  `CREATE TABLE pool_neuraldeep_windows (
    account_id TEXT PRIMARY KEY,
    windows_json TEXT NOT NULL
  )`,
];
