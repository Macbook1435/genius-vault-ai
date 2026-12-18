// Which OpenAI models the scanner may use, and whether its two readers are independent.
// Settings: OPENAI_VISION_MODEL (the "fast" reader) and OPENAI_TIEBREAK_MODEL (the "strong" reader).
// Only allowlisted models are ever sent a request; anything else is refused before sending.
// gpt-4o and gpt-4o-mini shut down Jan 14, 2027; OpenAI's named replacement is gpt-6-luna (deprecations page,
// re-read 2026-12-08). gpt-6-luna is PREPARED here (Gary-approved, TEST only, 2026-12-08) but is NOT the default
// and is usable only with an explicit OPENAI_REASONING_EFFORT; its real-card accuracy is NOT yet tested.
// gpt-6.1-terra added 2026-12-17 (offline, NOT deployed): candidate second, independent reader to replace gpt-4o.
// OpenAI model page (read 2026-12-17): text+image input, Chat Completions supported, reasoning effort none..max.
export const ALLOWED_VISION_MODELS = Object.freeze(["gpt-4o-mini", "gpt-4o", "gpt-6-luna", "gpt-6.1-terra"]);

// How each allowed model must be asked (OpenAI Chat Completions reference, read 2026-12-08):
//  - gpt-4o / gpt-4o-mini: max_tokens, exactly as today (no change to the current scanner's requests).
//  - gpt-6-luna: a reasoning model. max_tokens is deprecated in favour of max_completion_tokens, which counts
//    reasoning tokens too; its reasoning effort defaults to medium, which could use up the scanner's small token
//    limits and return empty answers. So it needs an explicit, allow-listed effort setting, or nothing is sent.
const REQUEST_RULES = Object.freeze({
  "gpt-4o-mini": { tokenParam: "max_tokens", reasoning: false },
  "gpt-4o": { tokenParam: "max_tokens", reasoning: false },
  "gpt-6-luna": { tokenParam: "max_completion_tokens", reasoning: true },
  "gpt-6.1-terra": { tokenParam: "max_completion_tokens", reasoning: true },
});
export const ALLOWED_REASONING_EFFORTS = Object.freeze(["none", "low"]); // small, fixed token limits: no higher effort
const DEFAULTS = { fast: "gpt-4o-mini", strong: "gpt-4o" };

export function visionModels(env = process.env) {
  const fast = String(env.OPENAI_VISION_MODEL || DEFAULTS.fast).trim();
  const strong = String(env.OPENAI_TIEBREAK_MODEL || DEFAULTS.strong).trim();
  const effort = env.OPENAI_REASONING_EFFORT == null ? null : String(env.OPENAI_REASONING_EFFORT).trim();
  const listed = ALLOWED_VISION_MODELS.includes(fast) && ALLOWED_VISION_MODELS.includes(strong);
  const needsEffort = listed && [fast, strong].some((m) => REQUEST_RULES[m].reasoning);
  const effortOk = !needsEffort || ALLOWED_REASONING_EFFORTS.includes(effort);
  return {
    fast,
    strong,
    allowed: listed && effortOk,
    // Two looks from the same model are not independent; their agreement must not count as two confirmations.
    independent: fast !== strong,
  };
}

export function assertAllowedModel(model) {
  if (!ALLOWED_VISION_MODELS.includes(model)) {
    const e = new Error(`OpenAI model not allowed: ${model}`);
    e.code = "model_not_allowed";
    throw e;
  }
  return model;
}

// Every reason the current settings are refused (empty = allowed). Used to refuse BEFORE any request is sent.
export function refusalReason(env = process.env) {
  const v = visionModels(env);
  if (v.allowed) return null;
  return [v.fast, v.strong].every((m) => ALLOWED_VISION_MODELS.includes(m)) ? "reasoning_effort_not_set" : "model_not_allowed";
}

// The model-specific request fields for one call (token limit + reasoning effort). Throws, so nothing is sent, if
// the model or its required effort is not allowed.
// Reasoning models (gpt-6-luna, gpt-6.1-terra) count their hidden reasoning inside max_completion_tokens. Each call's
// answer limit is therefore raised by this fixed allowance, so a low-effort reasoning pass cannot eat the room the
// JSON answer needs (2026-12-17, offline). The benchmark imports this same function, so both always send the same.
export const REASONING_TOKEN_ALLOWANCE = 1200;

export function requestParams(model, maxTokens, env = process.env) {
  assertAllowedModel(model);
  if (!Number.isInteger(maxTokens) || maxTokens < 1) { const e = new Error("bad token limit"); e.code = "bad_token_limit"; throw e; }
  const rule = REQUEST_RULES[model];
  if (!rule.reasoning) return { [rule.tokenParam]: maxTokens };
  const effort = env.OPENAI_REASONING_EFFORT == null ? null : String(env.OPENAI_REASONING_EFFORT).trim();
  if (!ALLOWED_REASONING_EFFORTS.includes(effort)) { const e = new Error("reasoning effort not set"); e.code = "reasoning_effort_not_set"; throw e; }
  return { [rule.tokenParam]: maxTokens + REASONING_TOKEN_ALLOWANCE, reasoning_effort: effort };
}
