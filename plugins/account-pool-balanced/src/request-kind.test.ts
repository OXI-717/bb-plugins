import { expect, it } from "vitest";
import type { PoolProvider } from "./contracts.js";
import { isModelRequest } from "./request-kind.js";

const request = (path: string, headers?: HeadersInit) =>
  new Request(`https://pool.example/api/v1/plugins/fixture/http${path}`, { method: "POST", headers });

it.each<[PoolProvider, string]>([
  ["codex", "/v1/responses"], ["codex", "/v1/responses/compact"], ["codex", "/v1/images/generations"], ["codex", "/v1/alpha/search"],
  ["claude", "/v1/messages"], ["kimi", "/kimi/v1/messages"], ["zai", "/zai/v1/chat/completions"], ["opencode-go", "/opencode-go/v1/messages"],
  ["opendesign", "/opendesign/v1/chat/completions"], ["opendesign", "/opendesign/v1/responses"], ["opendesign", "/opendesign/v1/messages"],
  ["neuraldeep", "/neuraldeep/v1/chat/completions"], ["grok", "/grok/v1/chat/completions"], ["agy", "/agy/v1beta/models/fixture:generateContent"],
  ["devin", "/devin/exa.api_server_pb.ApiServerService/GetChatMessage"],
  ["cursor", "/cursor/agent.v1.AgentService/Run"], ["cursor", "/cursor/agent.v1.AgentService/RunSSE"], ["cursor", "/cursor/agent.v1.AgentService/RunPoll"],
  // What this release does not know can spend quota as well.
  ["codex", "/v1/unknown"], ["devin", "/devin/exa.new_pb.Service/Unknown"], ["cursor", "/cursor/agent.v2.AgentService/Run"], ["cursor", "/cursor/rpc"],
])("treats %s %s as a model request", (provider, path) => { expect(isModelRequest(request(path), provider)).toBe(true); });

it.each<[PoolProvider, string]>([
  ["codex", "/v1/models"], ["claude", "/claude/v1/models"], ["zai", "/zai/v1/models"], ["opendesign", "/opendesign/v1/models"], ["agy", "/agy/v1beta/models"],
  ["claude", "/v1/messages/count_tokens"], ["kimi", "/kimi/v1/messages/count_tokens"],
  ["grok", "/grok/v1/settings"], ["grok", "/grok/v1/feedback/config"], ["grok", "/grok/v1/user"],
  ["devin", "/devin/exa.auth_pb.AuthService/GetUserJwt"], ["devin", "/devin/exa.api_server_pb.ApiServerService/GetCliModelConfigs"],
  ["cursor", "/cursor/aiserver.v1.AiService/AvailableModels"], ["cursor", "/cursor/aiserver.v1.BidiService/BidiAppend"], ["cursor", "/cursor/settings"],
])("leaves %s %s alone", (provider, path) => { expect(isModelRequest(request(path), provider)).toBe(false); });

it("takes the Cursor method from where the adapter takes it, so a header cannot disguise a run", () => {
  const named = (path: string, method: string, provider: PoolProvider = "cursor") =>
    isModelRequest(request(path, { "x-bb-cursor-rpc-path": method }), provider);
  expect(named("/cursor/rpc", "agent.v1.AgentService/Run")).toBe(true);
  expect(named("/cursor/settings", "agent.v1.AgentService/Run")).toBe(true);
  expect(named("/cursor/rpc", "aiserver.v1.AiService/AvailableModels")).toBe(false);
  expect(named("/v1/responses", "settings", "codex")).toBe(true);
});
