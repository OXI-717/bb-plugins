import { changeWeeklyBudget } from "./weekly-budget.js";
import type { AccountProjects, WeeklyBudgetChange } from "./contracts.js";
import { NATIVE_UNAVAILABLE_TEXT, type NativeAccountSummary } from "./native-accounts.js";
import type { NativeManagementActor } from "./native-management-wire.js";
import { summarizeDiagnostics } from './diagnostics.js';
import type {AgyAuthorization} from "./agy-oauth-login.js";
import { createHash } from 'node:crypto';
import type {
  Account,
  AccountSummary,
  AccountSecret,
  HubTokenSummary,
  PoolProvider,
  PoolStatus,
  ProviderReadiness,
  RoutedThreadStatus,
} from "./contracts.js";
import { providerSchema } from "./contracts.js";
import type { AccountAddInput } from "./contracts.js";
import type { AccountPoolHub } from "./hub.js";
import type {
  AccountStore,
  HubTokenStore,
  QuotaStore,
  RoutingStore,
} from "./store.js";
import type { ClaudeOAuthAccount } from "./oauth-login.js";
import type { CodexDeviceAccount } from "./codex-device-login.js";
import type { GrokSubscriptionCredentials } from "./grok-credentials.js";
import type { OpenDesignConnectionCredentials } from "./opendesign-login.js";

interface PoolHost {
  id: string;
  name: string;
}

interface PoolProviderState {
  providerId: string;
  status: string;
  planLabel: string | null;
}

const ROUTED_WINDOW_MS = 24 * 60 * 60 * 1_000;

export interface NativeAccountActions {
  add(input: { label: string; email: string; priority: number }): Promise<Account>;
  hasAccount(id: string): boolean;
  list(): Promise<NativeAccountSummary[]>;
  refreshUsage(id: string): Promise<NativeAccountSummary | null>;
  remove(id: string): Promise<boolean>;
  setEnabled(id: string, enabled: boolean, by?: NativeManagementActor): Promise<Account | null>;
  setAccountProjects(id: string, projects: AccountProjects, expected?: AccountProjects | null): Promise<Account | null>;
  setAutopilotAllowed(id: string, allowed: boolean, expected: boolean): Promise<Account | null>;
  setPolicy(id: string, policy: Account["policy"]): Promise<Account | null>;
  setEmail(id: string, email: string | null, expected?: string | null): Promise<Account | null>;
  setWeeklyBudget(input: WeeklyBudgetChange): Promise<Account | null>;
  setPriority(id: string, priority: number): Promise<Account | null>;
  setRole(id: string, role: Account["role"]): Promise<Account | null>;
  setDrainOnce(id: string, enabled: boolean, allProjects?: boolean): Promise<Account | null>;
  setCap(id: string, cap: Account["cap"]): Promise<Account | null>;
  reorder(ids: string[]): Promise<void>;
}

export class PoolOperations {
  uncertainNativeLeases?: () => Promise<NonNullable<PoolStatus['uncertainNativeLeases']>>;
  routeTracking?:()=>Promise<NonNullable<PoolStatus["routeTracking"]>>;
  /** Accounts of the official Antigravity client. They live in a registry of their own and take the same calls. */
  native?: NativeAccountActions;
  private nativeFor(id: string): NativeAccountActions | undefined {
    return this.native?.hasAccount(id) ? this.native : undefined;
  }
  constructor(
    private readonly accounts: AccountStore,
    private readonly quotas: QuotaStore,
    private readonly hub: AccountPoolHub,
    private readonly hubTokens: HubTokenStore,
    private readonly routing: RoutingStore,
    private readonly listHosts: () => Promise<PoolHost[]>,
    private readonly providerStates: (
      hostId: string,
    ) => Promise<PoolProviderState[]>,
    private readonly now: () => number = Date.now,
    private readonly onAccountsChanged: () => void = () => {},
    private readonly onAccountEnabled: (
      accountId: string,
    ) => Promise<void> = async () => {},
  ) {}

  async add(input: AccountAddInput): Promise<Account> {
    if (input.provider === "agy") {
      if (input.source.kind === "draft" && this.native) {
        const { email } = input.source;
        return this.native.add({ label: input.label ?? email, email, priority: input.priority });
      }
      throw new Error("Use Antigravity login in the Pooler UI; local credentials are not imported.");
    }
    if(input.source.kind==='draft'){
      if(input.provider!=='claude'&&input.provider!=='codex'&&input.provider!=='grok')throw Error('Предварительное добавление доступно только для Claude, Codex и Grok.');
      const account=await this.accounts.addDraft({provider:input.provider,email:input.source.email,label:input.label??input.source.email,priority:input.priority});
      this.onAccountsChanged();return account;
    }
    if (input.source.kind === "api-key") {
      if (input.provider === "codex") {
        throw new Error("This provider requires its supported OAuth login.");
      }
      const account = await this.accounts.add(
        {
          provider: input.provider,
          kind: "api-key",
          label:
            input.label ??
            (input.provider === "claude"
              ? "Claude API key"
              : `${input.provider} API key`),
          email: null,
          accountUuid: null,
          subscriptionType: null,
          rateLimitTier: null,
          enabled: true,
          priority: input.priority,
        },
        { kind: "api-key", apiKey: input.source.apiKey },
      );
      this.onAccountsChanged();
      await this.onAccountEnabled(account.id);
      return account;
    }
    if (input.provider !== "claude" && input.provider !== "codex") {
      throw new Error(
        `${input.provider} accounts can only be added with --api-key-stdin.`,
      );
    }
    const imported = await this.hub.importAccount(input.provider);
    const account = await this.accounts.add(
      {
        provider: input.provider,
        kind: "oauth",
        label: input.label ?? imported.label,
        email: imported.email,
        accountUuid: imported.accountUuid ?? null,
        ...(imported.codexAccountId === undefined
          ? {}
          : { codexAccountId: imported.codexAccountId }),
        subscriptionType: imported.subscriptionType,
        rateLimitTier: imported.rateLimitTier,
        enabled: true,
        priority: input.priority,
      },
      imported.secret,
    );
    this.onAccountsChanged();
    await this.onAccountEnabled(account.id);
    return account;
  }

  async addOAuth(
    authenticated: ClaudeOAuthAccount,
    targetAccountId?: string,
  ): Promise<Account> {
    if (targetAccountId !== undefined) {
      const account = await this.hub.replaceAccountAuthorization(targetAccountId,
        () => this.accounts.replaceClaudeAuthorization(targetAccountId, authenticated, {
          kind: "oauth",
          accessToken: authenticated.accessToken,
          refreshToken: authenticated.refreshToken,
          expiresAt: authenticated.expiresAt,
        }),
      );
      const quota = this.quotas.get(account.id);
      this.quotas.put({ ...quota, error: null, heldUntil: null });
      this.onAccountsChanged();
      if (account.enabled) await this.onAccountEnabled(account.id);
      return account;
    }
    const account = await this.accounts.add(
      {
        provider: "claude",
        kind: "oauth",
        label: authenticated.label,
        email: authenticated.email,
        accountUuid: authenticated.accountUuid,
        subscriptionType: authenticated.subscriptionType,
        rateLimitTier: authenticated.rateLimitTier,
        enabled: true,
        priority: 100,
      },
      {
        kind: "oauth",
        accessToken: authenticated.accessToken,
        refreshToken: authenticated.refreshToken,
        expiresAt: authenticated.expiresAt,
      },
    );
    this.onAccountsChanged();
    await this.onAccountEnabled(account.id);
    return account;
  }

  async addCodexOAuth(
    authenticated: CodexDeviceAccount,
    targetAccountId?: string,
    draftEmail?: string,
  ): Promise<AccountSummary> {
    const secret: AccountSecret = {
      kind: "oauth",
      accessToken: authenticated.accessToken,
      refreshToken: authenticated.refreshToken,
      idToken: authenticated.idToken,
      expiresAt: authenticated.expiresAt,
    };
    const account = targetAccountId === undefined
      ? await this.accounts.add({
          provider: "codex", kind: "oauth", label: authenticated.label,
          email: authenticated.email, accountUuid: null, codexAccountId: authenticated.accountId,
          subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100,
        }, secret)
      : await this.hub.replaceAccountAuthorization(targetAccountId,
          () => this.accounts.replaceCodexAuthorization(targetAccountId, authenticated.accountId, secret,
            {email: authenticated.email, ...(draftEmail === undefined ? {} : {draftEmail})}));
    if (targetAccountId !== undefined) {
      const quota = this.quotas.get(account.id);
      this.quotas.put({ ...quota, error: null, heldUntil: null });
    }
    this.onAccountsChanged();
    if (account.enabled) await this.onAccountEnabled(account.id);
    const summary = (await this.list()).find(item => item.id === account.id);
    if (summary === undefined) throw new Error("Codex account could not be read back.");
    return summary;
  }

  async addGrokOAuth(
    authenticated: GrokSubscriptionCredentials,
    targetAccountId?: string,
  ): Promise<AccountSummary> {
    const secret: AccountSecret = {
      kind: "oauth",
      accessToken: authenticated.accessToken,
      refreshToken: authenticated.refreshToken,
      expiresAt: authenticated.expiresAt,
      clientId: authenticated.clientId,
    };
    const account = targetAccountId === undefined
      ? await this.accounts.add({
          provider: "grok", kind: "oauth", label: authenticated.label,
          email: authenticated.email, accountUuid: null,
          subscriptionType: null, rateLimitTier: null, enabled: true, priority: 100,
        }, secret)
      : await this.hub.replaceAccountAuthorization(targetAccountId,
          () => this.accounts.replaceGrokAuthorization(targetAccountId, authenticated.email, secret));
    if (targetAccountId !== undefined) {
      const quota = this.quotas.get(account.id);
      this.quotas.put({ ...quota, error: null, heldUntil: null });
    }
    this.onAccountsChanged();
    if (account.enabled) await this.onAccountEnabled(account.id);
    const summary = (await this.list()).find((item) => item.id === account.id);
    if (summary === undefined) throw new Error("Grok account could not be read back.");
    return summary;
  }

  async addOpenDesignConnection(
    credentials: OpenDesignConnectionCredentials,
    targetAccountId?: string,
  ): Promise<AccountSummary> {
    const email = credentials.email;
    const label = (credentials.name?.trim() || email || "OpenDesign").slice(0, 120);
    const secret: AccountSecret = {
      kind: "opendesign",
      runtimeKey: credentials.runtimeKey,
      controlKey: credentials.controlKey,
      controlKeyId: credentials.controlKeyId,
      workspaceId: credentials.workspaceId,
      workspaceName: credentials.workspaceName,
      apiUrl: credentials.apiUrl,
      linkUrl: credentials.linkUrl,
      userId: credentials.userId,
    };
    const account = targetAccountId === undefined
      ? await this.accounts.add({
          provider: "opendesign", kind: "oauth", label, email,
          accountUuid: null, subscriptionType: null, rateLimitTier: null,
          enabled: true, priority: 100,
        }, secret)
      : await this.hub.replaceAccountAuthorization(targetAccountId,
          () => this.accounts.replaceOpenDesignAuthorization(targetAccountId, email, secret));
    if (targetAccountId !== undefined) {
      const quota = this.quotas.get(account.id);
      this.quotas.put({ ...quota, error: null, heldUntil: null });
    }
    this.onAccountsChanged();
    if (account.enabled) await this.onAccountEnabled(account.id);
    const summary = (await this.list()).find(item => item.id === account.id);
    if (summary === undefined) throw new Error("OpenDesign account could not be read back.");
    return summary;
  }

  async addAgyOAuth(authenticated:AgyAuthorization):Promise<Account> {
    const account=await this.accounts.add({provider:'agy',kind:'oauth',label:authenticated.label,
      email:authenticated.email,accountUuid:null,subscriptionType:authenticated.subscriptionType,
      rateLimitTier:null,enabled:true,priority:100},authenticated.secret);
    this.onAccountsChanged();
    return account;
  }

  async list(): Promise<AccountSummary[]> {
    return (await this.status()).accounts;
  }

  async validateClaudeReauthorization(id: string): Promise<void> {
    const account = await this.accounts.get(id);
    if (!account || account.provider !== "claude" || account.kind !== "oauth")
      throw new Error("Claude OAuth account not found.");
    if (!account.accountUuid && !account.email)
      throw new Error("Account identity is unknown; refresh the profile before reauthorizing.");
  }

  async remove(id: string): Promise<boolean> {
    const native = this.nativeFor(id);
    if (native) return native.remove(id);
    const removed = await this.accounts.remove(id);
    if (removed) {
      this.quotas.remove(id);
      this.onAccountsChanged();
    }
    return removed;
  }

  async enable(id: string, by?: NativeManagementActor): Promise<Account | null> {
    const native = this.nativeFor(id);
    if (native) return native.setEnabled(id, true, by);
    const account = await this.accounts.setEnabled(id, true);
    if (account === null) return null;
    const quota = this.quotas.get(id);
    this.quotas.put({ ...quota, error: null, heldUntil: null });
    this.onAccountsChanged();
    await this.onAccountEnabled(account.id);
    return account;
  }

  async disable(id: string, by?: NativeManagementActor): Promise<Account | null> {
    const native = this.nativeFor(id);
    if (native) return native.setEnabled(id, false, by);
    const account = await this.accounts.setEnabled(id, false);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setModelRules(id: string, modelRules: Account["modelRules"], expected?: Account["modelRules"] | null): Promise<Account | null> {
    if (this.nativeFor(id)) throw new Error(NATIVE_UNAVAILABLE_TEXT.modelRules);
    const account = await this.accounts.setModelRules(id, modelRules, expected);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setProjects(id: string, projects: Account["projects"], expected?: Account["projects"] | null): Promise<Account | null> {
    const native = this.nativeFor(id);
    if (native) return native.setAccountProjects(id, projects ?? { onlySelected: false, rules: [] }, expected);
    const account = await this.accounts.setProjects(id, projects, expected);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setAutopilotAllowed(id: string, allowed: boolean, expectedAllowed: boolean): Promise<Account | null> {
    const native = this.nativeFor(id);
    if (native) return native.setAutopilotAllowed(id, allowed, expectedAllowed);
    const account = await this.accounts.setAutopilotAllowed(id, allowed, expectedAllowed);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setPolicy(id: string, policy: Account["policy"]): Promise<Account | null> {
    const native = this.nativeFor(id);
    if (native) return native.setPolicy(id, policy);
    const account = await this.accounts.setPolicy(id, policy);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setEmail(id:string,email:string|null,expectedEmail?:string|null):Promise<Account|null>{
    const native=this.nativeFor(id);
    if(native)return native.setEmail(id,email,expectedEmail);
    const account=await this.accounts.setEmail(id,email,expectedEmail);this.onAccountsChanged();return account;
  }

  async setWeeklyBudget(input: WeeklyBudgetChange): Promise<Account | null> {
    const native = this.nativeFor(input.accountId);
    if (native) return native.setWeeklyBudget(input);
    const account = await this.accounts.updateWeeklyBudget(input.accountId, current =>
      changeWeeklyBudget(current, this.quotas.get(current.id), input, this.now()),
    );
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setPriority(id: string, priority: number): Promise<Account | null> {
    const native = this.nativeFor(id);
    if (native) return native.setPriority(id, priority);
    const account = await this.accounts.setPriority(id, priority);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setRole(id: string, role: Account["role"]): Promise<Account | null> {
    const native = this.nativeFor(id);
    if (native) return native.setRole(id, role);
    const account = await this.accounts.setRole(id, role);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setDrainOnce(id: string, enabled: boolean, allProjects = false): Promise<Account | null> {
    const native = this.nativeFor(id);
    if (native) return native.setDrainOnce(id, enabled, allProjects);
    const account = await this.accounts.setDrainOnce(id, enabled, allProjects);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async setCap(id: string, cap: Account["cap"]): Promise<Account | null> {
    const native = this.nativeFor(id);
    if (native) return native.setCap(id, cap);
    const account = await this.accounts.setCap(id, cap);
    if (account !== null) this.onAccountsChanged();
    return account;
  }

  async reorder(provider: PoolProvider, accountIds: string[]): Promise<void> {
    if (provider === "agy" && this.native && accountIds.some(id => this.native!.hasAccount(id))) return this.native.reorder(accountIds);
    await this.accounts.reorder(provider, accountIds);
    this.onAccountsChanged();
  }

  async refreshUsage(id: string): Promise<AccountSummary | NativeAccountSummary | null> {
    const native = this.nativeFor(id);
    if (native) return native.refreshUsage(id);
    const account = await this.accounts.get(id);
    if (account === null) return null;
    await this.hub.refreshUsage(id, true, true);
    this.onAccountsChanged();
    return (
      (await this.status()).accounts.find((account) => account.id === id) ??
      null
    );
  }

  async setRouting(provider: PoolProvider, enabled: boolean): Promise<void> {
    await this.routing.setProviderEnabled(provider, enabled);
    this.onAccountsChanged();
  }

  async isRoutingEnabled(provider: PoolProvider): Promise<boolean> {
    // Grok has no implicit default: without an explicit switch it routes only
    // while the pool has an enabled Grok account, so idle machines are not probed.
    if (provider === "grok") {
      const setting = await this.routing.providerSetting("grok");
      if (setting !== null) return setting;
      return (await this.accounts.list()).some(account => account.provider === "grok" && account.enabled && !account.draft);
    }
    return this.routing.isProviderEnabled(provider);
  }

  async diagnostics(from:number,to:number) {
    const first=this.hub.trafficDiagnostics(from,to);
    const observations=this.hub.observations(2048);
    const status=await this.hub.status();
    const {fresh,limitations}=summarizeDiagnostics({from,to},[],'rows' in observations?observations.rows:[]);
    return {
      schema:'bb-account-pool/diagnostics/1',period:{from,to},
      collectedAt:Date.now(),
      historyCoverage:'history' in first?{
        observedAt:first.observedAt,startedAt:first.startedAt,extendedCountersStartedAt:first.extendedCountersStartedAt,
        retentionMs:first.retentionMs,maxRows:first.maxRows,maxBytes:first.maxBytes,totalRows:first.totalRows,
        rowsRead:first.totalRows,truncated:first.truncated,capacityDroppedEvents:first.capacityDroppedEvents,
        capacityEvictedBuckets:first.capacityEvictedBuckets,storageFailuresSinceStart:first.storageFailuresSinceStart,
      }:{unavailable:true},
      freshCoverage:'rows' in observations?{
        observedAt:observations.observedAt,oldestAt:observations.oldestAt,
        newestAt:observations.rows.at(-1)?.at??null,rowsRead:observations.rows.length,
        totalRetainedRows:observations.totalRetainedRows,rowsTruncated:observations.rowsTruncated,
        truncated:observations.truncated,evictedSinceStart:observations.evictedSinceStart,
        retentionMs:observations.retentionMs,storageFailuresSinceStart:observations.storageFailuresSinceStart,
      }:{unavailable:true},
      accounts:status.accounts.filter(a=>a.enabled).map(a=>({id:a.id,provider:a.provider,enabled:a.enabled,status:a.status,
        eligible:a.eligible,inFlight:a.inFlight,queuedRequests:a.queuedRequests,concurrencyLimit:a.concurrencyLimit})),
      fresh,limitations,
      codexOverloads:'history' in first?first.codexOverloads:[],
      codexOverloadCoverage:'history' in first?first.codexOverloadCoverage:{unavailable:true},
      history:'history' in first?first.history:[],
    };
  }

  observations() { return this.hub.observations(); }
  codexClientDay(hostId: string) { return this.hub.codexClientDay(hostId); }
  async trafficHistory(offset = 0, limit = 100) {
    const history = this.hub.trafficHistory(offset,limit);
    if ('unavailable' in history) return history;
    const codexUsage = await this.hub.codexUsage(offset,limit);
    // Resolve current machine labels only on authorized local inspection, never persist labels in telemetry.
    const clientHashes = new Set(history.rows.map(r => r.clientHash));
    let hosts: PoolHost[] = [], identitiesAvailable = true;
    try { hosts = await this.listHosts(); } catch { identitiesAvailable = false; }
    const clients = hosts.flatMap(h => {
      const clientHash = createHash('sha256').update(h.id).digest('hex').slice(0,24);
      if (!clientHashes.has(clientHash)) return [];
      // Names are display-only. Never let external host metadata defeat the bounded CLI page.
      if (h.id.length > 128) { identitiesAvailable = false; return []; }
      clientHashes.delete(clientHash);
      return [{clientHash,hostId:h.id,hostName:h.name.length<=256?h.name:null}];
    });
    return {...history,identitiesAvailable,clients,codexUsage};
  }

  async status(): Promise<PoolStatus> {
    const hosts = await this.listHosts();
    await this.hubTokens.prune(hosts.map((host) => host.id));
    const status = await this.hub.status();
    const [routeTracking, uncertainNativeLeases] = await Promise.all([
      this.routeTracking?.(), this.uncertainNativeLeases?.(),
    ]);
    const history=this.hub.trafficHistory(0,1);
    const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
    const [claude, codex, kimi, zai, opencodeGo, opendesign, neuraldeep, agy, cursor, devin, grok] = await Promise.all([
      this.routing.isProviderEnabled("claude"),
      this.routing.isProviderEnabled("codex"),
      this.routing.isProviderEnabled("kimi"),
      this.routing.isProviderEnabled("zai"),
      this.routing.isProviderEnabled("opencode-go"),
      this.routing.isProviderEnabled("opendesign"),
      this.routing.isProviderEnabled("neuraldeep"),
      this.routing.isProviderEnabled("agy"),
      this.routing.isProviderEnabled("cursor"),
      this.routing.isProviderEnabled("devin"),
      this.isRoutingEnabled("grok"),
    ]);
    return {
      ...status,
      routeTracking,
      uncertainNativeLeases,
      historyCapacity:"totalRows" in history?{rows:history.totalRows,maxRows:history.maxRows,maxBytes:history.maxBytes}:undefined,
      hosts: status.hosts.map((token) => ({
        ...token,
        hostName: hostNames.get(token.hostId) ?? null,
      })),
      accounts: status.accounts.map((account) => ({
        ...account,
        lastUsedHostName:
          account.lastUsedHostId === null
            ? null
            : (hostNames.get(account.lastUsedHostId) ?? null),
      })),
      routing: {
        claude,
        codex,
        kimi,
        zai,
        "opencode-go": opencodeGo,
        opendesign,
        neuraldeep,
        agy,
        cursor,
        devin,
        grok,
      },
    };
  }

  async rotateToken(machine: string): Promise<HubTokenSummary> {
    const hosts = await this.listHosts();
    const matches = hosts.filter(
      (host) => host.id === machine || host.name === machine,
    );
    if (matches.length === 0)
      throw new Error(`Machine ${machine} does not exist.`);
    if (matches.length > 1)
      throw new Error(`Machine name ${machine} matches more than one host.`);
    const host = matches[0];
    if (host === undefined)
      throw new Error(`Machine ${machine} does not exist.`);
    const token = await this.hubTokens.rotate(host.id);
    return { ...token, hostName: host.name };
  }

  async setBypass(
    threadId: string,
    bypassed: boolean,
  ): Promise<{
    threadId: string;
    bypassed: boolean;
  }> {
    await this.routing.setBypassed(threadId, bypassed);
    return { threadId, bypassed };
  }

  async providerReadiness(provider: PoolProvider, projectId: string | null): Promise<ProviderReadiness> {
    if (!(await this.isRoutingEnabled(provider))) return {provider, projectId, checkedAt: this.now(), ready: false, reason: "routing-disabled"};
    return this.hub.providerReadiness(provider, projectId);
  }

  async readiness(projectId: string | null): Promise<ProviderReadiness[]> {
    return Promise.all(providerSchema.options.map(provider => this.providerReadiness(provider, projectId)));
  }

  async hasUsableEnabledAccount(provider: PoolProvider): Promise<boolean> {
    for (const account of await this.accounts.list()) {
      if (!account.enabled || account.provider !== provider) continue;
      try {
        await this.accounts.readSecret(account.id);
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  async routedThreadsWithoutLocalLogin(): Promise<RoutedThreadStatus[]> {
    const routed = await this.routing.listRoutedSince(
      this.now() - ROUTED_WINDOW_MS,
    );
    const [hosts, statesByHost] = await Promise.all([
      this.listHosts(),
      Promise.all(
        [...new Set(routed.map((entry) => entry.hostId))].map(
          async (hostId) => ({
            hostId,
            states: await this.providerStates(hostId).catch(() => []),
          }),
        ),
      ),
    ]);
    const hostNames = new Map(hosts.map((host) => [host.id, host.name]));
    const localStateByHost = new Map(
      statesByHost.map(({ hostId, states }) => [
        hostId,
        states.find((state) => state.providerId === "claude-code") ?? null,
      ]),
    );
    return routed.flatMap((entry) => {
      const state = localStateByHost.get(entry.hostId);
      const status =
        state?.status === "ready" && state.planLabel === "Proxied"
          ? "proxied"
          : state?.status;
      if (
        status !== "unauthenticated" &&
        status !== "expired" &&
        status !== "proxied"
      )
        return [];
      return [
        {
          ...entry,
          hostName: hostNames.get(entry.hostId) ?? null,
          localClaudeStatus: status,
        },
      ];
    });
  }
}
