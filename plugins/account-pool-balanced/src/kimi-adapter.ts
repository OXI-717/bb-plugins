import type { AccountQuota, LimitWindow } from "./contracts.js";
import { poolErrorResponse } from "./pool-errors.js";
import type { ProviderAdapter } from "./provider-adapter.js";
import { filterRequestHeaders, mountedUpstreamUrl } from "./provider-adapter.js";
import { kimiQuotaFromUsages } from "./kimi-usage.js";
import {
  isQuotaRejection,
  MONTHLY_WINDOW_MINUTES,
  quotaFromHeaders,
} from "./quota.js";
import { parseRequestBody } from "./request-body.js";

export const KIMI_MOUNT_PREFIX = "kimi/";

const USAGE_REQUEST_TIMEOUT_MS = 10_000;
const KIMI_MONTHLY_LIMIT_MESSAGE = /monthly usage limit|billing cycle/iu;

function kimiMonthlyQuotaRejection(
  accountId: string,
  status: number,
  body: Uint8Array,
  previous: AccountQuota,
  now: number,
): AccountQuota | null {
  if (status !== 429 || body.byteLength === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const error = (parsed as { error?: unknown }).error;
  if (error === null || typeof error !== "object" || Array.isArray(error)) {
    return null;
  }
  const { type, message } = error as { type?: unknown; message?: unknown };
  if (
    type !== "exceeded_current_quota_error" ||
    typeof message !== "string" ||
    !KIMI_MONTHLY_LIMIT_MESSAGE.test(message)
  ) {
    return null;
  }
  const monthlyWindow: LimitWindow = {
    slot: "secondary",
    windowMinutes: MONTHLY_WINDOW_MINUTES,
    utilization: 1,
    resetAt: null,
    status: "rejected",
    observedAt: now,
    source: "header",
  };
  return {
    ...previous,
    accountId,
    limitWindows: [
      ...previous.limitWindows.filter(
        (window) => window.windowMinutes !== MONTHLY_WINDOW_MINUTES,
      ),
      monthlyWindow,
    ],
    observedAt: now,
    providerBudgetEvidence: undefined,
  };
}

const ALLOWED_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  "user-agent",
]);
const ALLOWED_REQUEST_HEADER_PREFIXES = ["anthropic-", "x-stainless-"];

export function createKimiAdapter(options: { usagesUrl: string }): ProviderAdapter {
  return {
    provider: "kimi",
    upstreamName: "Kimi For Coding",
    inboundToken: (headers) => headers.get("x-api-key"),
    async importAccount() {
      throw new Error(
        "Kimi For Coding accounts carry no local login to import; add them with --api-key-stdin.",
      );
    },
    parseRequest(body) {
      const parsed = parseRequestBody(body);
      return {
        family: parsed.family,
        affinityId: parsed.affinityId,
        parentAffinityId: parsed.parentAffinityId,
        forAccount: (account) => parsed.forAccount(account.accountUuid),
      };
    },
    upstreamUrl: (request, settings) =>
      mountedUpstreamUrl(
        request,
        settings.kimiUpstreamBaseUrl,
        `${KIMI_MOUNT_PREFIX}v1/`,
      ),
    requestHeaders(inbound, _account, secret) {
      const headers = filterRequestHeaders(
        inbound,
        ALLOWED_REQUEST_HEADERS,
        ALLOWED_REQUEST_HEADER_PREFIXES,
      );
      if (secret.kind !== "api-key") {
        throw new Error("Kimi For Coding accounts require an API key secret.");
      }
      headers.set("x-api-key", secret.apiKey);
      return headers;
    },
    quotaFromHeaders,
    isQuotaRejection,
    quotaRejectionFromBody(accountId, status, _headers, body, previous, now) {
      return kimiMonthlyQuotaRejection(accountId, status, body, previous, now);
    },
    async refreshSecret(context) {
      return { secret: context.secret, refreshed: false };
    },
    refreshesApiKeyUsage: true,
    async refreshUsage(context) {
      context.quotas.put({...context.quotas.get(context.account.id),providerBudgetEvidence:undefined});
      const secret = await context.freshSecret();
      if (secret.kind !== "api-key") return;
      const response = await context.fetch(options.usagesUrl, {
        headers: {
          authorization: `Bearer ${secret.apiKey}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return "error";
      }
      const payload: unknown = await response.json().catch(() => undefined);
      if (payload === undefined) return "error";
      const quota = kimiQuotaFromUsages(
        context.account.id,
        payload,
        context.quotas.get(context.account.id),
        context.now(),
      );
      if (quota !== null) {
        context.quotas.put(quota);
        return "observed";
      }
    },
    errorResponse(status, message, headers, request) {
      return poolErrorResponse("kimi", status, message, headers, request);
    },
  };
}
