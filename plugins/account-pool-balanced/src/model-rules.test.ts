import { describe, expect, it } from "vitest";
import { OPEN_MODEL_PROVIDERS } from "./model-access-wire.js";
import { createClaudeAdapter } from "./claude-adapter.js";
import { createCodexAdapter } from "./codex-adapter.js";
import { createCursorAdapter } from "./cursor-adapter.js";
import { createDevinAdapter } from "./devin-adapter.js";
import { createGrokAdapter } from "./grok-adapter.js";
import { createKimiAdapter } from "./kimi-adapter.js";
import { createOpenAiCompatibleAdapter } from "./openai-compatible-adapter.js";
import type { ProviderAdapter } from "./provider-adapter.js";
import { MODEL_RULE_PROVIDERS, modelRulesApply, providerSchema, type PoolProvider } from "./contracts.js";
import { modelRuleConflict, modelRulesSchema, resolveModelRules } from "./model-rules.js";

const accounts = (rules: Record<string, Array<{ pattern: string; mode: "pin" | "allow" | "deny"; fallback?: boolean }>>) =>
  Object.entries(rules).map(([id, modelRules]) => ({ id, modelRules }));

describe("model rules", () => {
  it("leaves accounts without rules alone", () => {
    expect(resolveModelRules("gemini-4-neon", [{ id: "a" }, { id: "b", modelRules: [] }])).toEqual({ excluded: new Map(), pinned: [], fallback: false });
  });

  it("lets an exact id beat a prefix and a longer prefix beat a shorter one", () => {
    const result = resolveModelRules("gemini-4-neon-high", accounts({
      a: [{ pattern: "gemini-4-*", mode: "deny" }, { pattern: "gemini-4-neon-high", mode: "pin" }],
      b: [{ pattern: "gemini-*", mode: "deny" }, { pattern: "gemini-4-neon*", mode: "pin" }],
    }));
    expect(result.pinned).toEqual(["a", "b"]);
    expect(result.excluded.size).toBe(0);
  });

  it("makes deny win over pin at the same specificity and keeps an allow list closed", () => {
    const result = resolveModelRules("m-1", accounts({
      a: [{ pattern: "m-1", mode: "pin" }, { pattern: "m-1", mode: "deny" }],
      b: [{ pattern: "other", mode: "allow" }],
      c: [{ pattern: "m-*", mode: "allow" }],
    }));
    expect(result.excluded.get("a")).toBe("model-rule-denied");
    expect(result.excluded.get("b")).toBe("model-rule-not-allowed");
    expect(result.excluded.has("c")).toBe(false);
  });

  it("keeps the other accounts off a pinned model and reports the fallback choice", () => {
    const strict = resolveModelRules("m-1", accounts({ a: [{ pattern: "m-1", mode: "pin" }], b: [] }));
    expect(strict).toMatchObject({ pinned: ["a"], fallback: false });
    expect(strict.excluded.get("b")).toBe("model-rule-pinned-elsewhere");
    expect(resolveModelRules("m-1", accounts({ a: [{ pattern: "m-1", mode: "pin", fallback: true }], b: [] })).fallback).toBe(true);
  });

  it("accepts only plain ids, one trailing star and distinct rules", () => {
    expect(modelRulesSchema.safeParse([{ pattern: "gemini-4-hydrogen*", mode: "pin" }]).success).toBe(true);
    for (const bad of ["*", "a*b", "a b", "../x", ""]) expect(modelRulesSchema.safeParse([{ pattern: bad, mode: "pin" }]).success).toBe(false);
    expect(modelRulesSchema.safeParse([{ pattern: "a", mode: "pin" }, { pattern: "a", mode: "pin" }]).success).toBe(false);
  });

  it("keeps an account off for good once denied, and lets one set aside by a pin serve only after that pin's fallback", () => {
    const loose = resolveModelRules("m-1", accounts({ a: [{ pattern: "m-1", mode: "pin", fallback: true }], b: [], c: [{ pattern: "m-*", mode: "deny" }] }));
    expect(modelRuleConflict(loose, "a", false)).toBeNull();
    expect(modelRuleConflict(loose, "b", false)).toBe("model-rule-pinned-elsewhere");
    expect(modelRuleConflict(loose, "b", true)).toBeNull();
    expect(modelRuleConflict(loose, "c", true)).toBe("model-rule-denied");
    expect(modelRuleConflict(resolveModelRules("m-1", accounts({ a: [{ pattern: "m-1", mode: "pin" }], b: [] })), "b", true)).toBe("model-rule-pinned-elsewhere");
    expect(modelRuleConflict(null, "b", false)).toBeNull();
  });

  it("accepts ids that name a provider and a tag", () => {
    for (const pattern of ["openai/gpt-5", "openai/gpt*", "qwen3-coder:30b", "models/x:free*"]) {
      expect(modelRulesSchema.safeParse([{ pattern, mode: "deny" }]).success, pattern).toBe(true);
    }
    for (const bad of ["/leading", ":tag", "openai //model", "a:b*c*"]) expect(modelRulesSchema.safeParse([{ pattern: bad, mode: "deny" }]).success, bad).toBe(false);
  });

  it("takes a fallback on a pin rule only", () => {
    expect(modelRulesSchema.safeParse([{ pattern: "a", mode: "pin", fallback: true }]).success).toBe(true);
    for (const mode of ["deny", "allow"] as const) expect(modelRulesSchema.safeParse([{ pattern: "a", mode, fallback: true }]).success).toBe(false);
  });

  it("rejects deny combined with pin or allow for the same pattern, while allowing pin with allow", () => {
    expect(modelRulesSchema.safeParse([{ pattern: "m-1", mode: "deny" }, { pattern: "m-1", mode: "pin" }]).success).toBe(false);
    expect(modelRulesSchema.safeParse([{ pattern: "m-1", mode: "deny" }, { pattern: "m-1", mode: "allow" }]).success).toBe(false);
    expect(modelRulesSchema.safeParse([{ pattern: "m-1", mode: "pin" }, { pattern: "m-1", mode: "allow" }]).success).toBe(true);
  });

  it("offers rules and a list of open models only for providers whose adapter reads the model of a request", () => {
    const compatible = (provider: PoolProvider, mountPrefix: string) => createOpenAiCompatibleAdapter({
      provider, upstreamName: provider, mountPrefix, upstreamBaseUrl: () => "https://upstream.invalid", usagesUrl: "https://upstream.invalid/usages", parseUsages: () => null,
    });
    const adapters: Record<Exclude<PoolProvider, "agy">, ProviderAdapter> = {
      claude: createClaudeAdapter({ refreshUrl: "https://upstream.invalid/token", usageUrl: "https://upstream.invalid/usage", profileUrl: "https://upstream.invalid/profile" }),
      codex: createCodexAdapter({ refreshUrl: "https://upstream.invalid/token", usageUrl: "https://upstream.invalid/usage" }),
      kimi: createKimiAdapter({ usagesUrl: "https://upstream.invalid/usages" }),
      zai: compatible("zai", "zai/"),
      "opencode-go": compatible("opencode-go", "opencode-go/"),
      neuraldeep: compatible("neuraldeep", "neuraldeep/"),
      cursor: createCursorAdapter({ exchangeUrl: "https://upstream.invalid/exchange", usageUrl: "https://upstream.invalid/usage" }),
      devin: createDevinAdapter(),
      grok: createGrokAdapter(),
    };
    const body = new TextEncoder().encode(JSON.stringify({ model: "probe-model" }));
    const seesModel = (adapter: ProviderAdapter) => { try { return typeof adapter.parseRequest(body, new Headers()).model === "string"; } catch { return false; } };
    for (const provider of providerSchema.options) expect(modelRulesApply(provider), provider).toBe(provider !== "kimi" && provider !== "agy" && seesModel(adapters[provider]));
    for (const provider of providerSchema.options) expect(OPEN_MODEL_PROVIDERS.includes(provider), provider).toBe(provider !== "agy" && seesModel(adapters[provider]));
    expect([...MODEL_RULE_PROVIDERS].sort()).toEqual(providerSchema.options.filter(modelRulesApply).sort());
  });
});
