import { z } from "zod";
import { EgressUnavailable } from "./account-egress.js";
import { GuardRequiredError, VpnRequiredError } from "./network-errors.js";
import { guardUnreadable } from "./network-flights.js";
import type { AdapterUsageContext } from "./provider-adapter.js";
import { describeTransportError } from "./transport-diagnostics.js";

export const cursorQuotaDiagnostic = z.object({
  stage: z.enum(["guard", "route", "exchange", "usage", "commit"]),
  reason: z.enum(["timeout", "rpc_failed", "blocked", "invalid_decision", "unavailable", "policy",
    "network", "egress", "busy", "stopped", "changed", "superseded", "http", "refused",
    "missing", "invalid", "expired", "unknown"]),
  retry: z.boolean(),
}).strict();
export type CursorQuotaDiagnostic = z.infer<typeof cursorQuotaDiagnostic>;

export class CursorExchangeRejected extends Error {}

type Stage = CursorQuotaDiagnostic["stage"];
type Reason = CursorQuotaDiagnostic["reason"];

export interface CursorBackground {
  signal: AbortSignal;
  check(): "busy" | "stopped" | "policy" | undefined;
  guard(): Promise<void>;
  route(beforeSend: (send: () => Promise<Response>) => Promise<Response>): Promise<void>;
  wait(): Promise<void>;
  report(event: CursorQuotaDiagnostic): void;
}

const temporary = new Set(["EAI_AGAIN", "ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "REQUEST_DEADLINE"]);

class Interrupted extends Error {
  constructor(readonly reason: Reason) { super(reason); }
}

function classify(error: unknown, stage: Stage): Reason {
  if (error instanceof CursorExchangeRejected) return "http";
  if (error instanceof Interrupted) return error.reason;
  if (error instanceof GuardRequiredError) {
    if (error.code === "VPN_GUARD_BLOCKED") return "blocked";
    if (guardUnreadable(error)) return error.failureReason === "timeout" ? "timeout" : "rpc_failed";
    return error.failureReason === "invalid_decision" ? "invalid_decision" : "unavailable";
  }
  if (error instanceof VpnRequiredError) return "policy";
  if (error instanceof EgressUnavailable) return "egress";
  if (stage === "exchange" || stage === "usage") {
    if (temporary.has(describeTransportError(error).code)) return "network";
    if (error instanceof SyntaxError || error instanceof z.ZodError) return "invalid";
  }
  return "unknown";
}

/** One budget across preflight, token exchange and usage. Never restart the adapter:
 * its pending owner and the original proof lifetime span both attempts. */
export function cursorQuotaRetry(context: AdapterUsageContext, background: CursorBackground,
  current: (retried: boolean) => boolean) {
  const { account, accounts } = context;
  let retried = false;
  let key: string | undefined;

  function report(stage: Stage, reason: Reason, retry = false) {
    try {
      const parsed = cursorQuotaDiagnostic.safeParse({ stage, reason, retry });
      if (parsed.success) background.report(parsed.data);
    } catch { /* Diagnostics cannot affect collection. */ }
  }

  function check() {
    const refusal = background.check();
    if (refusal) throw new Interrupted(refusal);
    if (!current(retried)) throw new Interrupted("superseded");
  }

  async function validate() {
    check();
    const latest = await accounts.get(account.id);
    if (!latest?.enabled || latest.id !== account.id || latest.provider !== "cursor" ||
        latest.kind !== account.kind || latest.createdAt !== account.createdAt ||
        latest.accountUuid !== account.accountUuid) throw new Interrupted("changed");
    const secret = await accounts.readSecret(account.id);
    if (secret.kind !== "api-key" || (key !== undefined && key !== secret.apiKey)) throw new Interrupted("changed");
    key = secret.apiKey;
    check();
  }

  async function beforeSend(send: () => Promise<Response>) {
    if (retried) await validate();
    check();
    return send();
  }

  async function run<T>(phase: "exchange" | "usage", read: () => Promise<T>): Promise<T> {
    let preflight = phase === "exchange";
    for (;;) {
      let stage: Stage = "guard";
      try {
        if (preflight) {
          await validate();
          await background.guard();
          stage = "route";
          await background.route(beforeSend);
          await validate();
        }
        stage = phase;
        return await read();
      } catch (error) {
        const reason = background.check() ?? classify(error, stage);
        const retry = !retried && (reason === "network" || reason === "timeout" || reason === "rpc_failed");
        report(stage, reason, retry);
        if (!retry) throw error;
        retried = true;
        preflight = true;
        await background.wait();
      }
    }
  }

  return { run, report };
}
