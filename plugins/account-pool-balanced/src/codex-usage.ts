import { z } from "zod";
import type { PoolProvider } from "./contracts.js";

/** `models` reads the model list and is never inference. */
export const requestKindSchema = z.enum(["responses", "compact", "models", "other"]);
export type RequestKind = z.infer<typeof requestKindSchema>;

const count = z.number().int().nonnegative().max(1_000_000_000);
export const codexTokensSchema = z.object({ input: count, cached: count, output: count, reasoning: count })
  .refine(value => value.cached <= value.input && value.reasoning <= value.output);
export type CodexTokens = z.infer<typeof codexTokensSchema>;

// The caller names these values, so they are short identifiers and never free text.
const label = (max: number) => z.string().max(max).regex(/^[a-z0-9][a-z0-9._-]*$/).nullable();
export const codexLabelsSchema = z.object({ model: label(48), effort: label(16), tier: label(16) });
export type CodexLabels = z.infer<typeof codexLabelsSchema>;
export const codexUsageSchema = codexLabelsSchema.extend({ tokens: codexTokensSchema.nullable() });

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The token counts of a finished answer. An answer without a cache count is not measured, which is not zero. */
export function codexTokens(usage: unknown): CodexTokens | null {
  if (!record(usage) || !record(usage.input_tokens_details)) return null;
  const details = record(usage.output_tokens_details) ? usage.output_tokens_details : {};
  const parsed = codexTokensSchema.safeParse({ input: usage.input_tokens, cached: usage.input_tokens_details.cached_tokens,
    output: usage.output_tokens, reasoning: details.reasoning_tokens ?? 0 });
  return parsed.success ? parsed.data : null;
}

export function codexLabels(request: Record<string, unknown> | null): CodexLabels {
  const reasoning = request?.reasoning;
  const read = (key: keyof CodexLabels, value: unknown): string | null => {
    const parsed = codexLabelsSchema.shape[key].safeParse(value);
    return parsed.success ? parsed.data : null;
  };
  return { model: read("model", request?.model), effort: read("effort", record(reasoning) ? reasoning.effort : null),
    tier: read("tier", request?.service_tier) };
}

/** Only a read of the model list is told apart for every provider; the other kinds are Codex endpoints. */
export function requestKind(provider: PoolProvider, method: string, path: string): RequestKind | undefined {
  if (method === "GET" && /\/models\/?$/.test(path)) return "models";
  if (provider !== "codex") return undefined;
  if (method === "POST" && path.endsWith("/responses")) return "responses";
  return method === "POST" && path.endsWith("/responses/compact") ? "compact" : "other";
}

/** Self-reported by Codex, for comparison only. Other programs that name a version are not Codex. */
export function codexVersion(headers: Headers): string | null {
  const agent = headers.get("user-agent");
  if (agent === null || agent.length > 512) return null;
  const [, product, version] = /^([A-Za-z][\w. -]{0,63})\/(\d{1,5}\.\d{1,5}\.\d{1,5})(?=[\s(-]|$)/.exec(agent) ?? [];
  if (product === undefined || version === undefined) return null;
  return product.startsWith("codex") || product === headers.get("originator") ? version : null;
}
