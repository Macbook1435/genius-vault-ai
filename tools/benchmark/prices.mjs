// Benchmark price and image-token table (read from the providers' official pages on 2026-11-30).
// Used ONLY to reserve the worst-case cost of a request before it is sent. Prices are USD per 1M tokens,
// so tokens x price = micro-USD. Re-check every figure on the day of any paid run.
export const MODELS = Object.freeze({
  // provider, price schedule (newest last), max image tokens per photo used for the worst case, and the basis
  "gpt-4o-mini":       { provider: "openai",    prices: [{ from: "2000-01-01", in: 0.15, out: 0.60 }], imageMax: 48169, imageBasis: "documented tile rule, 768x2048 = 8 tiles x 5667 + 2833" },
  "gpt-4o":            { provider: "openai",    prices: [{ from: "2000-01-01", in: 2.50, out: 10.00 }], imageMax: 1445,  imageBasis: "documented tile rule, 8 tiles x 170 + 85" },
  "gpt-6-luna":        { provider: "openai",    prices: [{ from: "2000-01-01", in: 0.10, out: 0.50 }], imageMax: 30000, imageBasis: "NOT published for this model; 30,000 = documented general patch maximum per image (assumes <=1 token per patch)" },
  "gpt-6.1-terra":     { provider: "openai",    prices: [{ from: "2000-01-01", in: 1.00, out: 5.00 }], imageMax: 30000, imageBasis: "NOT published; same assumption as gpt-6-luna" },
  "gemini-3.8-flash":  { provider: "google",    prices: [{ from: "2000-01-01", in: 0.75, out: 3.75 }, { from: "2027-01-01", in: 1.50, out: 7.50 }], imageMax: 1120, imageBasis: "documented max at media_resolution_high" },
  "claude-sonnet-5-5": { provider: "anthropic", prices: [{ from: "2000-01-01", in: 2.00, out: 10.00 }], imageMax: 4784, imageBasis: "documented high-resolution tier maximum (tier for Sonnet 5.5 to confirm)" },
});
export const PROVIDERS = Object.freeze(["openai", "google", "anthropic"]);

// The price used for a reservation: the HIGHEST price in effect now or scheduled for later
// (e.g. Gemini's Jan 1, 2027 rise), so a run that crosses a price change can never be under-reserved.
export function reservationPrice(model, when = new Date()) {
  const m = MODELS[model];
  if (!m) throw Object.assign(new Error(`unknown benchmark model: ${model}`), { code: "unknown_model" });
  const day = new Date(when).toISOString().slice(0, 10);
  const current = [...m.prices].reverse().find((p) => p.from <= day) || m.prices[0];
  const relevant = [current, ...m.prices.filter((p) => p.from > day)];
  return { in: Math.max(...relevant.map((p) => p.in)), out: Math.max(...relevant.map((p) => p.out)) };
}

// Worst-case cost of one request, in micro-USD (integer, rounded up).
export function worstCaseMicroUsd({ model, images = 0, promptChars = 0, maxOutputTokens, reasoningAllowance = 0, when }) {
  const m = MODELS[model];
  if (!m) throw Object.assign(new Error(`unknown benchmark model: ${model}`), { code: "unknown_model" });
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens <= 0) throw Object.assign(new Error("maxOutputTokens required"), { code: "no_output_limit" });
  const p = reservationPrice(model, when);
  const inputTokens = images * m.imageMax + Math.ceil(promptChars / 2); // 2 chars/token: deliberately pessimistic
  const outputTokens = maxOutputTokens + reasoningAllowance;
  return Math.ceil(inputTokens * p.in + outputTokens * p.out);
}

// Actual cost from the usage a provider reports, in micro-USD; null when usage is missing or malformed.
export function actualMicroUsd(model, usage, when) {
  const p = reservationPrice(model, when); // conservative: never lower than the reservation price
  const i = Number(usage?.inputTokens), o = Number(usage?.outputTokens);
  if (!Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) return null;
  return Math.ceil(i * p.in + o * p.out);
}
