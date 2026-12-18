// Worst-case cost of ONE OpenAI request, reserved against a daily DOLLAR cap before the request is sent
// (2026-12-17, offline; inactive until GV_OPENAI_USD_CAP=on AND database/openai-usd-cap.sql is installed).
//
// Never under-estimates: every image is charged at the most tokens that model can bill for one image at
// detail "high", text is counted as one token per character (real tokenizers average about four characters per
// token), and output is charged at the full answer limit the request is sent with (requestParams, the same
// function that builds the request, so reasoning allowance included). Cached-input discounts are ignored.
import { requestParams, assertAllowedModel } from "./ai-models.js";

// USD per 1M tokens (OpenAI pricing and model pages, read 2026-12-17).
export const OPENAI_PRICES = Object.freeze({
  "gpt-4o": { input: 2.5, output: 10.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-6-luna": { input: 0.1, output: 0.5 },
  "gpt-6.1-terra": { input: 1.0, output: 5.0 },
});

// Most tokens one image can cost at detail "high". gpt-4o / gpt-4o-mini: an image is scaled to fit 2048 and then
// 768 on its short side, so at most 2 x 4 = 8 tiles (gpt-4o 85 + 170 per tile; gpt-4o-mini 2833 + 5667 per tile).
// gpt-6 models: image token counts are not published, so 30,000 per image (the general patch maximum, as in the
// benchmark). The Dec 17 benchmark measured about 1,000 per image, so this over-reserves by roughly 30x.
export const IMAGE_TOKENS_MAX = Object.freeze({
  "gpt-4o": 85 + 170 * 8,
  "gpt-4o-mini": 2833 + 5667 * 8,
  "gpt-6-luna": 30000,
  "gpt-6.1-terra": 30000,
});

// The database refuses any single reservation above this ($0.50), so a bad estimate can never take a whole day.
export const MAX_RESERVATION_MICRO_USD = 500000;

export function worstCaseMicroUsd({ model, imageCount, textChars, maxTokens, env = { OPENAI_REASONING_EFFORT: "low" } }) {
  assertAllowedModel(model);
  const price = OPENAI_PRICES[model], perImage = IMAGE_TOKENS_MAX[model];
  if (!price || !Number.isInteger(perImage)) { const e = new Error(`no price for ${model}`); e.code = "no_price"; throw e; }
  if (!Number.isInteger(imageCount) || imageCount < 0 || !Number.isInteger(textChars) || textChars < 0) {
    const e = new Error("bad cost inputs"); e.code = "bad_cost_inputs"; throw e;
  }
  const params = requestParams(model, maxTokens, env); // same limit the request is sent with (throws if not allowed)
  const outputTokens = params.max_completion_tokens ?? params.max_tokens;
  const inputTokens = imageCount * perImage + textChars;
  const usd = (inputTokens * price.input + outputTokens * price.output) / 1e6;
  return Math.ceil(usd * 1e6); // whole micro-dollars, rounded UP
}

// Actual cost from OpenAI's usage report (null when the report is missing or malformed; never guessed).
export function actualMicroUsd(model, usage) {
  const price = OPENAI_PRICES[model];
  const n = (x) => (Number.isFinite(x) && x >= 0 ? Math.floor(x) : null);
  const input = n(usage?.prompt_tokens), output = n(usage?.completion_tokens);
  if (!price || input === null || output === null) return null;
  return Math.ceil(((input * price.input) + (output * price.output)) / 1e6 * 1e6);
}
