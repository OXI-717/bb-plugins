import { forwardRequestHeaders } from "./forward-headers.js";
import { OpenDesignConnectionRejectedError } from "./api-key-errors.js";
import { poolErrorResponse } from "./pool-errors.js";
import type {
  AccountPoolConfig,
  AccountQuota,
  AccountSecret,
  LimitWindow,
} from "./contracts.js";
import { EMPTY_FAMILY_WEEKLY } from "./contracts.js";
import type { ProviderAdapter } from "./provider-adapter.js";
import { mountedUpstreamUrl } from "./provider-adapter.js";
import { isQuotaRejection, modelFamily, quotaFromHeaders, parseReset } from "./quota.js";
import { parseRequestBody } from "./request-body.js";
import { z } from "zod";

export const OPENDESIGN_MOUNT_PREFIX = "opendesign/";
export const OPENDESIGN_DEFAULT_API_URL = "https://amr-api.open-design.ai";
export const OPENDESIGN_DEFAULT_LINK_URL = "https://amr-link.open-design.ai";

const USAGE_REQUEST_TIMEOUT_MS = 10_000;

export function normalizeOpenDesignApiUrl(value: string): string {
  const trimmed = value.replace(/\/+$/u, "");
  return trimmed.endsWith("/api") ? trimmed.slice(0, -4) : trimmed;
}

export function openDesignLinkV1(value: string): string {
  const trimmed = value.replace(/\/+$/u, "");
  return /\/v1$/u.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

const creditCountSchema = z.string().regex(/^(0|[1-9]\d*)$/u);
const usageWindowSchema = z.object({
  durationSeconds: z.number().int().positive(),
  limitCredits: creditCountSchema,
  remainingCredits: creditCountSchema,
  usedCredits: creditCountSchema.optional(),
  resetsAt: z.string().nullable().optional(),
  windowStart: z.string().nullable().optional(),
  resetMode: z.enum(["activity_triggered", "anchored_recurring"]).optional(),
}).passthrough();
const codingPlanSchema = z.object({
  eligible: z.boolean().optional(),
  tier: z.string().nullable().optional(),
  windows: z.array(z.unknown()),
}).passthrough();
const usagePayloadSchema = z.object({
  codingPlan: codingPlanSchema,
}).passthrough();
const directPlanPayloadSchema = codingPlanSchema;

function utilizationOf(limit: bigint, remaining: bigint): number {
  const boundedRemaining = remaining < 0n ? 0n : remaining > limit ? limit : remaining;
  // Four decimal places are enough for the 0..1 pool thresholds without
  // overflowing Number on large credit balances.
  return Number(((limit - boundedRemaining) * 10_000n) / limit) / 10_000;
}

function parseOpenDesignWindow(raw: unknown, now: number): LimitWindow | null {
  const parsed = usageWindowSchema.safeParse(raw);
  if (!parsed.success) return null;
  const minutes = parsed.data.durationSeconds === 18_000 ? 300
    : parsed.data.durationSeconds === 604_800 ? 10_080 : null;
  if (minutes === null) return null;
  let limit: bigint;
  let remaining: bigint;
  try {
    limit = BigInt(parsed.data.limitCredits);
    remaining = BigInt(parsed.data.remainingCredits);
  } catch {
    return null;
  }
  if (limit <= 0n) return null;
  const resetAt = parseReset(parsed.data.resetsAt ?? null);
  return {
    slot: minutes === 300 ? "primary" : "secondary",
    windowMinutes: minutes,
    utilization: utilizationOf(limit, remaining),
    resetAt: typeof resetAt === "number" && resetAt > 0 ? resetAt : null,
    status: null,
    observedAt: now,
    source: "usage",
  };
}

/**
 * Reads Coding Plan quota from the control API funding-check payload (or the
 * direct coding-plan-usage payload). Only the two windows the pool routes on
 * are kept: the 5-hour (Go) and 7-day windows.
 */
export function openDesignQuotaFromUsage(
  payload: unknown,
  previous: AccountQuota,
  now: number,
): AccountQuota | null {
  const asRecord = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  if (asRecord === null) return null;
  const wrapped = usagePayloadSchema.safeParse(payload);
  const plan = wrapped.success ? wrapped.data.codingPlan : directPlanPayloadSchema.safeParse(payload).data;
  if (plan === undefined || plan === null) return null;
  const windows: LimitWindow[] = [];
  if (plan.eligible !== false) {
    const seen = new Set<number>();
    for (const raw of plan.windows) {
      const window = parseOpenDesignWindow(raw, now);
      if (window !== null && !seen.has(window.windowMinutes!)) {
        seen.add(window.windowMinutes!);
        windows.push(window);
      }
    }
    windows.sort((left, right) => (left.windowMinutes ?? 0) - (right.windowMinutes ?? 0));
  }
  const {
    providerBudgetEvidence: _providerBudgetEvidence,
    codexUsageEvidence: _codexUsageEvidence,
    zaiUsageEvidence: _zaiUsageEvidence,
    ...rest
  } = previous;
  return {
    ...rest,
    fiveHourUtilization: null,
    fiveHourResetAt: null,
    fiveHourStatus: null,
    sevenDayUtilization: null,
    sevenDayResetAt: null,
    sevenDayStatus: null,
    representativeClaim: null,
    familyWeekly: EMPTY_FAMILY_WEEKLY,
    limitWindows: windows,
    observedAt: now,
    error: null,
  };
}

export function createOpenDesignAdapter(): ProviderAdapter {
  return {
    provider: "opendesign",
    upstreamName: "OpenDesign",
    inboundToken: (headers) => headers.get("x-api-key"),
    async importAccount() {
      throw new Error(
        "OpenDesign accounts use an API key or account connection; there is no local login to import.",
      );
    },
    parseRequest(body) {
      const parsed = parseRequestBody(body);
      return {
        model: parsed.model,
        family: modelFamily(null),
        affinityId: parsed.affinityId,
        parentAffinityId: parsed.parentAffinityId,
        forAccount: () => body,
      };
    },
    upstreamUrl: (request, settings: AccountPoolConfig, _body?: Uint8Array, _account?: unknown, secret?: AccountSecret) => {
      const base = secret?.kind === "opendesign"
        ? openDesignLinkV1(secret.linkUrl)
        : settings.opendesignUpstreamBaseUrl;
      return mountedUpstreamUrl(request, base, `${OPENDESIGN_MOUNT_PREFIX}v1/`);
    },
    requestHeaders(inbound, _account, secret) {
      const headers = forwardRequestHeaders(inbound);
      if (secret.kind === "opendesign") {
        headers.set("authorization", `Bearer ${secret.runtimeKey}`);
        headers.set("x-api-key", secret.runtimeKey);
        headers.set("x-vela-workspace-id", secret.workspaceId);
        return headers;
      }
      if (secret.kind === "api-key") {
        headers.set("authorization", `Bearer ${secret.apiKey}`);
        headers.set("x-api-key", secret.apiKey);
        return headers;
      }
      // Internal catalog identity marker; no request is sent with this shape.
      return headers;
    },
    quotaFromHeaders,
    isQuotaRejection,
    async refreshSecret(context) {
      return { secret: context.secret, refreshed: false };
    },
    refreshesApiKeyUsage: false,
    async refreshUsage(context) {
      const secret = await context.freshSecret();
      if (secret.kind !== "opendesign") return;
      const apiBase = normalizeOpenDesignApiUrl(secret.apiUrl);
      const usageUrl = (suffix: string) =>
        `${apiBase}/api/v1/workspaces/${encodeURIComponent(secret.workspaceId)}/billing/${suffix}`;
      const requestUsage = (suffix: string) => context.fetch(usageUrl(suffix), {
        headers: {
          authorization: `Bearer ${secret.controlKey}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS),
      });
      let response = await requestUsage("funding-check");
      if (response.status === 404) {
        void response.body?.cancel().catch(() => undefined);
        response = await requestUsage("coding-plan-usage");
      }
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          void response.body?.cancel().catch(() => undefined);
          throw new OpenDesignConnectionRejectedError();
        }
        void response.body?.cancel().catch(() => undefined);
        return "error";
      }
      const payload: unknown = await response.json().catch(() => null);
      if (payload === null) return "error";
      const quota = openDesignQuotaFromUsage(payload, context.quotas.get(context.account.id), context.now());
      if (quota === null) return "error";
      context.quotas.put(quota);
      return quota.limitWindows.length > 0 ? "observed" : "no-data";
    },
    errorResponse(status, message, headers, request) {
      return poolErrorResponse("opendesign", status, message, headers, request);
    },
  };
}
