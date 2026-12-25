import { EgressUnavailable } from "./account-egress.js";
import type { QuotaFailure } from "./contracts.js";
import { GuardRequiredError, VpnRequiredError } from "./network-errors.js";

/** A quota request that failed at the provider. The reason is safe to store, log and show. */
export class QuotaRequestError extends Error {
  constructor(message: string, readonly failure: QuotaFailure) { super(message); }
}

/** The network refused before the provider was asked. These errors are written by the pool itself. */
export function networkRefusal(error: unknown): QuotaFailure | undefined {
  if (error instanceof GuardRequiredError)
    return { reason: error.code === "VPN_GUARD_BLOCKED" ? "guard-refused" : "guard-unanswered" };
  if (error instanceof VpnRequiredError) return { reason: "vpn-required" };
  if (error instanceof EgressUnavailable) return { reason: "egress-unavailable" };
  return undefined;
}

export function quotaFailure(error: unknown): QuotaFailure | undefined {
  return error instanceof QuotaRequestError ? error.failure : networkRefusal(error);
}
