import { z } from 'zod';

const PUBLIC_MODEL_PATTERNS = [
  /^gpt-\d+(?:\.\d+)?(?:-(?:codex|mini|nano|pro|turbo|astra|sol|spark|preview|max|fast|high|low|\d{4}-\d{2}-\d{2}))*$/,
  /^o[1-9](?:-(?:mini|pro|preview|\d{4}-\d{2}-\d{2}))*$/,
  /^claude-(?:opus|sonnet|haiku|fable)-\d+(?:[.-]\d+)*(?:-(?:\d{8}|fast|preview|thinking|1m))?$/,
  /^gemini-\d+(?:\.\d+)?-(?:pro|flash|ultra)(?:-(?:lite|preview|exp|thinking|high|low|\d{3,8}))*$/,
  /^glm-\d+(?:\.\d+)?(?:-(?:air|flash|plus|pro|max|turbo|code|coding|thinking|x|v|preview))*$/,
  /^kimi-(?:k\d+(?:\.\d+)?|for-coding)(?:-(?:thinking|turbo|preview|fast|instruct|\d{4}))*$/,
  /^grok-(?:\d+(?:\.\d+)?|code)(?:-(?:mini|fast|code|beta|vision|reasoning|preview|\d+))*$/,
  /^(?:deepseek|qwen\d*|minimax|mimo)-(?:r\d+|v\d+|m\d+(?:\.\d+)?|\d+(?:\.\d+)?|chat|coder|reasoner)(?:-(?:r\d+|v\d+|m\d+|chat|coder|reasoner|pro|plus|max|turbo|flash|mini|fast|thinking|instruct|preview|\d+))*$/,
  /^swe-\d+(?:\.\d+)?(?:-(?:mini|pro|fast|preview))*$/,
] as const;
export const publicModelSchema = z.string().max(64).refine(value => PUBLIC_MODEL_PATTERNS.some(pattern => pattern.test(value))).nullable();
