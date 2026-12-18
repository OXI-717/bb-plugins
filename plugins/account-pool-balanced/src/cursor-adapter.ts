import { CursorExchangeRejected, cursorQuotaRetry } from "./cursor-quota-retry.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { cursorUsageDetails, providerEvidenceFromUsage } from './provider-budget.js';
import { poolErrorResponse } from "./pool-errors.js";
import { z } from "zod";
import { PROVIDER_BUDGET_MAX_AGE_MS, type Account, type AccountQuota, type AccountSecret } from "./contracts.js";
import type { ProviderAdapter } from "./provider-adapter.js";
import { filterRequestHeaders, mountedUpstreamUrl } from "./provider-adapter.js";
import { isQuotaRejection, modelFamily, parseReset, quotaFromHeaders } from "./quota.js";
import { CURSOR_RPC_PATH_HEADER, isCursorRpcPath } from "./cursor-rpc.js";

export const CURSOR_MOUNT_PREFIX = "cursor/";
export const CURSOR_EXCHANGE_PATH = "auth/exchange_user_api_key";

/** Compatibility routes for older launchers. Current launchers use /cursor/rpc,
 * which accepts new methods in Cursor RPC namespaces without extending this list.
 */
export const CURSOR_PROXIED_PATHS: readonly string[] = [
  CURSOR_EXCHANGE_PATH,
  "aiserver.v1.AiService/AvailableModels",
  "aiserver.v1.AiService/GetUsableModels",
  "aiserver.v1.AiService/NameAgent",
  "aiserver.v1.AiService/GetDefaultModelForCli",
  "aiserver.v1.AnalyticsService/BootstrapStatsig",
  "aiserver.v1.AnalyticsService/TrackEvents",
  "aiserver.v1.AnalyticsService/SubmitLogs",
  "aiserver.v1.DashboardService/ListMarketplaces",
  "aiserver.v1.DashboardService/RegisterMarketplaceAndPlugins",
  "aiserver.v1.DashboardService/GetEffectiveUserPlugins",
  "aiserver.v1.DashboardService/GetCliDownloadUrl",
  "aiserver.v1.DashboardService/GetGlobalCommands",
  "aiserver.v1.DashboardService/GetManagedSkills",
  "aiserver.v1.DashboardService/GetMe",
  "aiserver.v1.DashboardService/GetTeamAdminSettingsOrEmptyIfNotInTeam",
  "aiserver.v1.DashboardService/GetTeamReposOrEmptyIfNotInTeam",
  "v1/traces",
  "aiserver.v1.BidiService/BidiAppend",
  "aiserver.v1.DashboardService/GetCurrentPeriodUsage",
  "aiserver.v1.DashboardService/GetPlanInfo",
  "aiserver.v1.DashboardService/GetUserPrivacyMode",
  "aiserver.v1.ServerConfigService/GetServerConfig",
  "agent.v1.AgentService/Run",
  "agent.v1.AgentService/RunSSE",
  "agent.v1.AgentService/RunPoll",
  "agent.v1.AgentService/GetUsableModels",
  "v1/bundle/archive",
  "settings",
];

const EXCHANGE_TIMEOUT_MS = 15_000;
const TOKEN_EXPIRY_SAFETY_MS = 60_000;
// `accept-encoding` is deliberately absent: the hub strips `content-encoding` from the
// response it relays, so asking upstream to compress leaves the client decoding gzip it
// was never told about — which surfaces as "[internal] Protocol error" mid-stream.
const ALLOWED_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  // The body is relayed byte for byte, so whatever describes its encoding has to travel
  // with it: dropping this header left Cursor parsing a gzipped Connect message as raw
  // protobuf and answering "parse binary: illegal tag".
  "content-encoding",
  "user-agent",
]);
const ALLOWED_REQUEST_HEADER_PREFIXES = ["connect-", "x-cursor-", "x-request-id"];

const exchangeResponseSchema = z
  .object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1).optional(),
  })
  .passthrough();

function credentialBinding(account: Account, apiKey: string) {
  return createHash("sha256").update(JSON.stringify([
    account.id, account.createdAt, account.accountUuid, account.provider, account.kind, apiKey,
  ])).digest("hex");
}

interface MintedToken {
  binding: string;
  accessToken: string;
  expiresAt: number | null;
}

/** `exp` of a JWT in epoch ms, or null when the token does not carry a readable one. */
function tokenExpiry(token: string): number | null {
  const payload = token.split(".")[1];
  if (payload === undefined) return null;
  try {
    const padded = payload.padEnd(
      payload.length + ((4 - (payload.length % 4)) % 4),
      "=",
    );
    const claims: unknown = JSON.parse(
      Buffer.from(padded, "base64url").toString("utf8"),
    );
    const exp =
      typeof claims === "object" && claims !== null
        ? (claims as { exp?: unknown }).exp
        : undefined;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1_000 : null;
  } catch {
    return null;
  }
}

const usageResponseSchema = z
  .object({
    billingCycleEnd: z.union([z.number(), z.string()]).nullish(),
    planUsage: z
      .object({ totalPercentUsed: z.union([z.number(), z.string()]).nullish() })
      .passthrough()
      .nullish(),
  })
  .passthrough();

export function createCursorAdapter(options: {
  exchangeUrl: string;
  usageUrl: string;
}): ProviderAdapter {
  const minted = new Map<string, MintedToken>();

  // Only the latest attempt may publish or revoke its own starting proof.
  const pending = new Map<string, { expected: AccountQuota; expectedToken: MintedToken | undefined }>();

  async function mint(
    accountId: string,
    binding: string,
    apiKey: string,
    fetchImpl: typeof fetch,
    now: number,
  ): Promise<string> {
    const cached = minted.get(accountId);
    if (
      cached?.binding === binding &&
      (cached.expiresAt === null || cached.expiresAt - TOKEN_EXPIRY_SAFETY_MS > now)
    ) {
      return cached.accessToken;
    }
    const response = await fetchImpl(options.exchangeUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new CursorExchangeRejected(
        `Cursor rejected the pooled API key while minting an access token (http ${response.status}).`,
      );
    }
    const parsed = exchangeResponseSchema.parse(await response.json());
    // The refresh token stays here deliberately: the API key can mint a new access token
    // at any time, so the hub never has to hand a renewable credential to a machine.
    const token: MintedToken = {
      binding,
      accessToken: parsed.accessToken,
      expiresAt: tokenExpiry(parsed.accessToken),
    };
    if (minted.get(accountId) !== cached) throw Error("Cursor authorization changed during exchange.");
    minted.set(accountId, token);
    return token.accessToken;
  }

  return {
    provider: "cursor",
    upstreamName: "Cursor",
    async importAccount() {
      throw new Error(
        "Cursor accounts carry no local login to import; add them with --api-key-stdin.",
      );
    },
    parseRequest(body) {
      // Cursor speaks Connect RPC with protobuf bodies. The hub routes by account, not by
      // model, so the body is forwarded untouched rather than parsed.
      return {
        family: modelFamily(null),
        affinityId: null,
        parentAffinityId: null,
        forAccount: () => body,
      };
    },
    upstreamUrl: (request, settings) => {
      const rpcPath = request.headers.get(CURSOR_RPC_PATH_HEADER);
      if (rpcPath !== null) {
        if (!isCursorRpcPath(rpcPath)) throw new Error("Invalid Cursor RPC path.");
        const url = new URL(request.url);
        url.pathname = `/${CURSOR_MOUNT_PREFIX}${rpcPath}`;
        url.search = "";
        return mountedUpstreamUrl(new Request(url), settings.cursorUpstreamBaseUrl, CURSOR_MOUNT_PREFIX);
      }
      return mountedUpstreamUrl(
        request,
        settings.cursorUpstreamBaseUrl,
        CURSOR_MOUNT_PREFIX,
      );
    },
    requestHeaders(inbound, _account, secret) {
      const headers = filterRequestHeaders(
        inbound,
        ALLOWED_REQUEST_HEADERS,
        ALLOWED_REQUEST_HEADER_PREFIXES,
      );
      if (secret.kind !== "oauth") {
        throw new Error(
          "Cursor requests require an access token minted from the pooled API key.",
        );
      }
      headers.set("authorization", `Bearer ${secret.accessToken}`);
      return headers;
    },
    quotaFromHeaders,
    isQuotaRejection,
    async refreshSecret(context) {
      if (context.secret.kind !== "api-key") {
        return { secret: context.secret, refreshed: false };
      }
      const { id } = context.account;
      const binding = credentialBinding(context.account, context.secret.apiKey);
      const cached = minted.get(id);
      if (cached && cached.binding !== binding) {
        minted.delete(id);
        // A rotation between cycles retires the captured token before exchange.
        // Match only that eviction. Retry still revalidates the cycle's API key.
        const attempt = pending.get(id);
        if (attempt?.expectedToken === cached) attempt.expectedToken = undefined;
        const quota = context.quotas.get(id);
        if (quota.providerBudgetEvidence) {
          context.quotas.put({ ...quota, providerBudgetEvidence: undefined });
          if (attempt && isDeepStrictEqual(attempt.expected, quota)) {
            attempt.expected = context.quotas.get(id);
          }
        }
      }
      const accessToken = await mint(
        id,
        binding,
        context.secret.apiKey,
        context.fetch,
        context.now(),
      );
      // Not persisted: the stored secret stays the API key, and this derived token lives
      // only for the life of this request.
      const secret: AccountSecret = {
        kind: "oauth",
        accessToken,
        refreshToken: "",
        expiresAt: null,
      };
      return { secret, refreshed: false };
    },
    refreshesApiKeyUsage: true,
    async refreshUsage(context) {
      const { id } = context.account;
      const startedAt = context.now();
      const attempt = { expected: context.quotas.get(id), expectedToken: minted.get(id) };
      pending.set(id, attempt);
      let committed = false;
      let committing = false;
      let token: MintedToken | undefined;
      const background = context.cursorBackground;
      const retry = background && cursorQuotaRetry(context, background, retried =>
        pending.get(id) === attempt && isDeepStrictEqual(context.quotas.get(id), attempt.expected) &&
        (token ? minted.get(id) === token && (token.expiresAt === null || token.expiresAt > context.now())
          : !retried || minted.get(id) === attempt.expectedToken));
      try {
        const secret = await (retry ? retry.run("exchange", context.freshSecret) : context.freshSecret());
        token = minted.get(id);
        if (secret.kind !== "oauth" || !token || token.accessToken !== secret.accessToken) {
          retry?.report("exchange", "changed");
          return "error";
        }
        const usageRequest: RequestInit = {
          redirect: "error",
          method: "POST",
          headers: {
            authorization: `Bearer ${secret.accessToken}`,
            "content-type": "application/json",
            "connect-protocol-version": "1",
            accept: "application/json",
          },
          body: "{}",
        };
        const read = async () => {
          const response = await context.fetch(options.usageUrl, {
            ...usageRequest, signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            retry?.report("usage", "http");
            return null;
          }
          return usageResponseSchema.safeParse(await (retry ? response.json() : response.json().catch(() => null)));
        };
        const parsed = await (retry ? retry.run("usage", read) : read());
        if (!parsed) return "error";
        if (!parsed.success || parsed.data.error != null || parsed.data.success === false) {
          retry?.report("usage", parsed.success ? "refused" : "invalid");
          return "error";
        }
        const rawUsed = parsed.data.planUsage?.totalPercentUsed;
        if (rawUsed == null) { retry?.report("usage", "missing"); return "no-data"; }
        const used = Number(rawUsed);
        if (String(rawUsed).trim() === "" || !Number.isFinite(used) || used < 0) { retry?.report("usage", "invalid"); return "error"; }
        const cycleEnd = parseReset(parsed.data.billingCycleEnd ?? null);
        const observedAt = context.now();
        const proof = providerEvidenceFromUsage('cursor', parsed.data, observedAt);
        let plan: unknown;
        // Best effort, on the same account route and origin as the usage refresh.
        if (proof && options.usageUrl.endsWith('/GetCurrentPeriodUsage')) {
          try {
            const info = await context.fetch(new URL('GetPlanInfo', options.usageUrl).href, {
              ...usageRequest, signal: AbortSignal.timeout(3000),
            });
            if (info.ok) plan = await info.json();
            else await info.body?.cancel();
          } catch { /* Missing plan metadata must not invalidate usage. */ }
        }
        // The account or its key can change during either fetch. Never publish
        // a result for a different identity or overwrite a concurrent rejection.
        committing = true;
        const account = await context.accounts.get(id);
        if (!account || account.provider !== "cursor" || account.enabled !== context.account.enabled) {
          retry?.report("commit", "changed");
          return "error";
        }
        const key = await context.accounts.readSecret(id);
        const now = context.now();
        if (key.kind !== "api-key" || credentialBinding(account, key.apiKey) !== token.binding ||
            minted.get(id) !== token || pending.get(id) !== attempt) {
          retry?.report("commit", "changed");
          return "error";
        }
        if ((token.expiresAt !== null && token.expiresAt <= now) ||
            observedAt < startedAt || now < observedAt || now - startedAt > PROVIDER_BUDGET_MAX_AGE_MS ||
            (proof && cycleEnd !== null && cycleEnd <= now)) {
          retry?.report("commit", "expired");
          return "error";
        }

        const previous = context.quotas.get(id);
        if (background?.signal.aborted || !isDeepStrictEqual(previous, attempt.expected)) {
          retry?.report("commit", background?.signal.aborted ? "stopped" : "superseded");
          return "error";
        }
        if (!proof) retry?.report("commit", "invalid");
        context.quotas.put({
          ...previous,
          providerBudgetEvidence: proof,
          // Cursor meters one billing cycle rather than a rolling week; it lands in the
          // long-window slot because that is the one the gate paces against.
          // Over-plan usage saturates pacing even when it cannot produce strict budget evidence.
          sevenDayUtilization: Math.min(used / 100, 1),
          sevenDayResetAt: cycleEnd !== null && cycleEnd > 0 && cycleEnd <= 8.64e15 ? cycleEnd : null,
          sevenDayStatus: null,
          observedAt,
          error: null,
        }, cursorUsageDetails(parsed.data, plan));
        committed = true;
        return "observed";
      } catch (error) {
        if (committing) retry?.report("commit", "unknown");
        throw error;
      } finally {
        if (pending.get(id) === attempt) {
          pending.delete(id);
          if (!committed) {
            const current = context.quotas.get(id);
            if (current.providerBudgetEvidence &&
                isDeepStrictEqual(current.providerBudgetEvidence, attempt.expected.providerBudgetEvidence)) {
              context.quotas.put({ ...current, providerBudgetEvidence: undefined });
            }
          }
        }
      }
    },
    errorResponse(status, message, headers, request) {
      return poolErrorResponse("cursor", status, message, headers, request);
    },
  };
}
