import { describe, expect, it } from "vitest";
import { createClaudeAdapter } from "./claude-adapter.js";

describe("claude-adapter /claude/v1/models route mapping", () => {
  const adapter = createClaudeAdapter({
    refreshUrl: "https://api.anthropic.example/oauth/token",
    usageUrl: "https://api.anthropic.example/api/oauth/usage",
    profileUrl: "https://api.anthropic.example/api/oauth/profile",
  });

  const settings = {
    anthropicUpstreamBaseUrl: "https://api.anthropic.example",
  } as Parameters<typeof adapter.upstreamUrl>[1];

  it("strips the claude/ prefix for GET /claude/v1/models?limit=1000", () => {
    const req = new Request(
      "http://127.0.0.1:38896/api/v1/plugins/account-pool-balanced/http/claude/v1/models?limit=1000",
      { method: "GET" },
    );
    expect(adapter.upstreamUrl(req, settings).toString()).toBe(
      "https://api.anthropic.example/v1/models?limit=1000",
    );
  });

  it("preserves POST /v1/messages unchanged", () => {
    const req = new Request(
      "http://127.0.0.1:38896/api/v1/plugins/account-pool-balanced/http/v1/messages",
      { method: "POST" },
    );
    expect(adapter.upstreamUrl(req, settings).toString()).toBe(
      "https://api.anthropic.example/v1/messages",
    );
  });
});
