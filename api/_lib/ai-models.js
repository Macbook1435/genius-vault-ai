// Which OpenAI models the scanner may use, and whether its two readers are independent.
// Settings: OPENAI_VISION_MODEL (the "fast" reader) and OPENAI_TIEBREAK_MODEL (the "strong" reader).
// Only allowlisted models are ever sent a request; anything else is refused before sending.
// New models (e.g. the gpt-4o replacements) are added here only after their request rules are
// verified and an accuracy test is approved.
export const ALLOWED_VISION_MODELS = Object.freeze(["gpt-4o-mini", "gpt-4o"]);
const DEFAULTS = { fast: "gpt-4o-mini", strong: "gpt-4o" };

export function visionModels(env = process.env) {
  const fast = String(env.OPENAI_VISION_MODEL || DEFAULTS.fast).trim();
  const strong = String(env.OPENAI_TIEBREAK_MODEL || DEFAULTS.strong).trim();
  return {
    fast,
    strong,
    allowed: ALLOWED_VISION_MODELS.includes(fast) && ALLOWED_VISION_MODELS.includes(strong),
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
