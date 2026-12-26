// Blind serial-reading comparison: OLD retry (7d92524 frozen: corners then strips, each crop enlarged to 2048 px) vs
// H3 (the SAME frozen code - same regions, order, prompt, models and agreement rule - with only the crop size changed to
// the size OpenAI keeps; api/_lib/presized-crop.js), from the SAME 1200 px uploads of the SAME original photos.
// The failed 3x3 grid is no longer compared (benchmark 2026-12-12: 1 wrong serial, 1 missed; not approved).
// Prepared 2026-12-12 (Gary-approved offline development; a paid run needs Gary's separate approval). tools/ is never
// deployed.
//
// What it does per card (folder <cards>/<id>/front.jpg + back.jpg; originals straight from the phone):
//   - makes each version's upload from the same original bytes (both: max 1200 px wide, q0.75, as the old browser
//     code sized photos), so the crop size is the ONLY difference between the two versions;
//   - runs each version's serial retry with BOTH models (gpt-4o-mini + gpt-4o), untargeted (side not given), so the
//     retry itself is compared; version order alternates per card; the two-model agreement rule is the scanner's own;
//   - records confirmed serial (or none), requests, reserved cost and time, and (2026-12-12, reviewer request) EACH
//     model's individual reading of EACH request (serial only in n/d digit form, side only front/back, date flag) and
//     each round's verification decision with its reason. It NEVER reads an answer key: scoring is a separate step
//     (score.mjs) after the run.
// Hard limits, enforced before EVERY attempt (first tries and 429 retries alike): a dollar ceiling, reserved at the
// attempt's worst-case cost (real image sizes, OpenAI's tile formula, text counted as one token per character, full
// output allowance), and a request limit. Hitting either stops the whole run; nothing more is sent.
//
// Usage:  node tools/serial-compare/compare.mjs --cards DIR --out results.json            (dry run: fake readers, $0)
//         node tools/serial-compare/compare.mjs --cards DIR --out results.json --live     (PAID: needs approval and
//              GV_BENCH_OPENAI_KEY; --ceiling-usd and --max-requests may only LOWER the hard limits below)
//         node tools/serial-compare/compare.mjs --cards DIR --plan                        (worst-case budget, $0)
//   Add --compare-models to any of the above to compare TODAY's pair (h3) with the proposed replacement pair
//   gpt-6-luna + gpt-6.1-terra (h3_gpt6), same H3 retry, same uploads, same agreement rule, same hard limits.
//   Or --new-readers-only to run ONLY h3_gpt6 (compared afterwards with the 2026-12-12 H3 results).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { diagSerial, diagSide } from "../../api/_lib/serial-photo.js";
import { presizedCropper } from "../../api/_lib/presized-crop.js";
import { requestParams, REASONING_TOKEN_ALLOWANCE } from "../../api/_lib/ai-models.js";
import { readSerialFromPhotos as oldRetry, agreeSerialReads } from "./old-retry.mjs";

export const VERSIONS = Object.freeze(["old", "h3"]);
// Model-migration comparison (prepared offline 2026-12-17; a paid run needs Gary's separate approval): the SAME H3 retry
// with today's pair vs the proposed replacement pair (gpt-4o/gpt-4o-mini shut down Jan 14, 2027).
export const PAIR_VERSIONS = Object.freeze(["h3", "h3_gpt6"]);
// New readers only (Gary-approved 2026-12-17, $4 hard maximum): today's pair is not re-run; it is compared against
// the 2026-12-12 H3 results on the same 10 cards and the same photos.
export const NEW_ONLY_VERSIONS = Object.freeze(["h3_gpt6"]);
// The SAME frozen retry code for both versions; H3 only passes the presized cropper (one decode per photo).
export const RETRY = Object.freeze({
  old: (f, b, ask) => oldRetry(f, b, ask, MODELS),
  h3: (f, b, ask) => oldRetry(f, b, ask, MODELS, presizedCropper()),
  h3_gpt6: (f, b, ask) => oldRetry(f, b, ask, GPT6_MODELS, presizedCropper()),
});

export const HARD_LIMITS = Object.freeze({ usd: 4.0, requests: 80, cards: 10 });
export const MODELS = Object.freeze({ fast: "gpt-4o-mini", strong: "gpt-4o" });
export const GPT6_MODELS = Object.freeze({ fast: "gpt-6-luna", strong: "gpt-6.1-terra" });
export const VERSION_MODELS = Object.freeze({ old: MODELS, h3: MODELS, h3_gpt6: GPT6_MODELS });
// Reasoning models: max_completion_tokens (counts reasoning too) + a fixed low effort, plus a reasoning allowance that is
// reserved up front like the output (OpenAI model pages, read 2026-12-17).
export const REASONING = Object.freeze({ "gpt-6-luna": true, "gpt-6.1-terra": true });
export const REASONING_EFFORT = "low";
// Same allowance and same request fields as the scanner (requestParams from api/_lib/ai-models.js), not a copy.
export const REASONING_ALLOWANCE = REASONING_TOKEN_ALLOWANCE;
// Standard prices per 1M tokens (OpenAI pricing page) and image token rules (OpenAI vision docs, detail "high").
export const PRICES = Object.freeze({
  "gpt-4o": { input: 2.5, cachedInput: 1.25, output: 10.0, base: 85, tile: 170 },
  "gpt-4o-mini": { input: 0.15, cachedInput: 0.075, output: 0.6, base: 2833, tile: 5667 },
  // Image token counts are NOT published for these: reserve 30,000 tokens per image (documented general patch maximum,
  // same assumption as tools/benchmark/prices.mjs). Over-reserves on purpose; the run measures the real numbers.
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5, imageMax: 30000 },
  "gpt-6.1-terra": { input: 1.0, cachedInput: 0.05, output: 5.0, imageMax: 30000 },
});
export const UPLOADS = Object.freeze({
  old: { maxWidth: 1200, quality: 75 },
  h3: { maxWidth: 1200, quality: 75 },
  h3_gpt6: { maxWidth: 1200, quality: 75 },
});
const CANVAS_MAX_SIDE = 4096, CANVAS_MAX_PIXELS = 16000000;

let jimpModule = null;
export async function jimp() {
  jimpModule ||= await import(pathToFileURL(createRequire(new URL("../../api/package.json", import.meta.url)).resolve("jimp")).href);
  return jimpModule.Jimp;
}
export async function makeUpload(originalBytes, { maxWidth = null, maxLong = null, quality }) {
  const Jimp = await jimp();
  const img = await Jimp.read(originalBytes);
  const { width: w, height: h } = img.bitmap;
  const scale = Math.min(1, maxLong ? maxLong / Math.max(w, h) : maxWidth / w, CANVAS_MAX_SIDE / Math.max(w, h), Math.sqrt(CANVAS_MAX_PIXELS / (w * h)));
  if (scale < 1) img.resize({ w: Math.round(w * scale) });
  return img.getBase64("image/jpeg", { quality });
}
export function imageTiles(w, h) {
  let s = Math.min(1, 2048 / Math.max(w, h)); w *= s; h *= s;
  if (Math.min(w, h) > 768) { s = 768 / Math.min(w, h); w = Math.floor(w * s); h = Math.floor(h * s); }
  return Math.ceil(w / 512) * Math.ceil(h / 512);
}
async function dataUrlDims(url) {
  const Jimp = await jimp();
  const img = await Jimp.read(Buffer.from(String(url).split(",")[1] || "", "base64"));
  return [img.bitmap.width, img.bitmap.height];
}
// Worst-case dollar cost of ONE attempt, from what it would actually send.
export async function attemptCost({ model, images, prompt, schema, maxTokens }) {
  const p = PRICES[model];
  if (!p) throw new Error(`model not allowed: ${model}`);
  let imageTokens = 0;
  for (const url of images) {
    if (p.imageMax) { imageTokens += p.imageMax; continue; }
    const [w, h] = await dataUrlDims(url); imageTokens += p.base + p.tile * imageTiles(w, h);
  }
  const textTokens = String(prompt).length + JSON.stringify(schema || {}).length; // over-count on purpose
  const outTokens = maxTokens + (REASONING[model] ? REASONING_ALLOWANCE : 0);
  return ((imageTokens + textTokens) * p.input + outTokens * p.output) / 1e6;
}

// One shared budget for the whole run. reserve() is called before every attempt; it refuses (and stops the run)
// when the attempt's worst case would pass the ceiling, or the request limit is reached.
export function createBudget({ usd = HARD_LIMITS.usd, requests = HARD_LIMITS.requests } = {}) {
  const ceiling = Math.min(HARD_LIMITS.usd, Number(usd) || HARD_LIMITS.usd);
  const maxRequests = Math.min(HARD_LIMITS.requests, Math.floor(Number(requests) || HARD_LIMITS.requests));
  const state = { ceiling, maxRequests, reservedUsd: 0, attempts: 0, refused: 0, stopped: null,
    // Measured from OpenAI's usage report on each answered request (2026-12-17). Never used to allow spending:
    // the ceiling above is enforced on the worst-case reservation only.
    actualUsd: 0, answeredWithUsage: 0, answeredWithoutUsage: 0,
    tokens: { input: 0, cachedInput: 0, output: 0, reasoning: 0 } };
  return {
    state,
    recordActual(usage, usd) {
      if (!usage) { state.answeredWithoutUsage++; return; }
      state.answeredWithUsage++; state.actualUsd += usd;
      for (const k of Object.keys(state.tokens)) state.tokens[k] += usage[k];
    },
    reserve(cost) {
      if (state.stopped) { state.refused++; return false; }
      if (state.attempts + 1 > maxRequests) { state.stopped = "request_limit"; state.refused++; return false; }
      if (state.reservedUsd + cost > ceiling + 1e-12) { state.stopped = "dollar_ceiling"; state.refused++; return false; }
      state.attempts++; state.reservedUsd += cost; return true;
    },
  };
}

// The scanner's request shape (api/scan.js askVision): text + images at detail "high", strict JSON schema output,
// max_tokens; library retries off; a 429 is retried at most twice, each retry reserved like a first try.
export function makeAsk({ client, budget, log, onRequest = null, models = MODELS }) {
  const record = (entry) => { log.push(entry); if (onRequest) onRequest(); };
  return async ({ model, prompt, name, schema, frontImage, backImage, maxTokens, extraImages }) => {
    if (![models.fast, models.strong].includes(model)) throw new Error(`model not allowed: ${model}`);
    const images = [frontImage, backImage, ...(extraImages || [])].filter(Boolean);
    const content = [{ type: "text", text: prompt }, ...images.map((url) => ({ type: "image_url", image_url: { url, detail: "high" } }))];
    const cost = await attemptCost({ model, images, prompt, schema, maxTokens });
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (!budget.reserve(cost)) { record({ name, model, attempt, refused: budget.state.stopped }); throw Object.assign(new Error("budget refused"), { code: "budget_refused" }); }
      if (onRequest) onRequest(); // saved BEFORE the request leaves, so the file always counts every request sent
      const t0 = Date.now();
      let r;
      try {
        r = await client.chat.completions.create({ model, messages: [{ role: "user", content }],
          response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
          ...requestParams(model, maxTokens, { OPENAI_REASONING_EFFORT: REASONING_EFFORT }) });
      } catch (e) {
        record({ name, model, attempt, images: images.length, reservedUsd: cost, ms: Date.now() - t0, status: Number.isInteger(e?.status) ? e.status : "no_response" });
        if (e?.status !== 429 || attempt === 3) throw e;
        await new Promise((res) => setTimeout(res, 2000 * attempt));
        continue;
      }
      // One log entry per request sent. Unreadable output is recorded and then treated as no answer.
      const text = r?.choices?.[0]?.message?.content;
      let parsed = null, parseError = false;
      try { parsed = text ? JSON.parse(text) : null; } catch { parseError = true; }
      const usage = tokenUsage(r?.usage);
      const actualUsd = usage ? actualCost(model, usage) : null;
      budget.recordActual(usage, actualUsd);
      record({ name, model, attempt, images: images.length, reservedUsd: cost, ms: Date.now() - t0, status: "ok", usage, actualUsd,
        read: sanitizedRead(parsed, parseError) });
      if (parseError) throw Object.assign(new Error("unreadable model output"), { code: "bad_output" });
      return parsed;
    }
  };
}

// OpenAI's usage report -> plain token counts (numbers only). Missing or malformed -> null (counted, never guessed).
export function tokenUsage(u) {
  const n = (x) => (Number.isFinite(x) && x >= 0 ? Math.floor(x) : null);
  const input = n(u?.prompt_tokens), output = n(u?.completion_tokens);
  if (input === null || output === null) return null;
  return { input, cachedInput: n(u?.prompt_tokens_details?.cached_tokens) ?? 0, output,
    reasoning: n(u?.completion_tokens_details?.reasoning_tokens) ?? 0 };
}
// Actual cost of one answered request from its usage: uncached input + cached input + output (reasoning tokens are
// billed as output and are already inside completion_tokens).
export function actualCost(model, usage) {
  const p = PRICES[model];
  const cached = Math.min(usage.cachedInput, usage.input);
  return ((usage.input - cached) * p.input + cached * p.cachedInput + usage.output * p.output) / 1e6;
}

// A model's reading, kept as text that cannot carry anything else: serial in n/d digits (or "unrecognized"), side
// front/back (or "other"), the date flag. Never the free-text appearance field, never images.
export function sanitizedRead(parsed, parseError = false) {
  if (parseError) return { answered: true, unreadable: true, serial: null, side: null, isDate: null };
  if (!parsed) return { answered: false, serial: null, side: null, isDate: null };
  return { answered: true, serial: diagSerial(parsed.stampedSerial), side: diagSide(parsed.stampedSerialSide),
    isDate: typeof parsed.isDate === "boolean" ? parsed.isDate : null };
}
// One verification decision per round (pair of requests with the same name), using the scanner's own agreement rule
// (frozen copy). Reasons are fixed codes, decided in this order.
export function roundDecisions(calls, models = MODELS) {
  const rounds = [];
  for (const name of [...new Set(calls.map((c) => c.name))]) {
    const last = (model) => calls.filter((c) => c.name === name && c.model === model).at(-1);
    const reads = [models.fast, models.strong].map((m) => ({ model: m, ...(last(m)?.read || { answered: false, serial: null, side: null, isDate: null }) }));
    const asModel = reads.map((r) => (r.answered && !r.unreadable ? { stampedSerial: r.serial, stampedSerialSide: r.side, isDate: r.isDate } : null));
    const agreed = agreeSerialReads(asModel);
    const [a, b] = reads;
    const reason = agreed ? "confirmed: both readers gave the same digits on the same side"
      : !a.answered || !b.answered || a.unreadable || b.unreadable ? "unconfirmed: a reader gave no usable answer"
      : a.isDate || b.isDate ? "unconfirmed: a reader marked it as a date"
      : !a.serial || !b.serial ? "unconfirmed: at least one reader found no serial"
      : a.serial === "unrecognized" || b.serial === "unrecognized" ? "unconfirmed: a reading was not in number/number form"
      : a.serial !== b.serial ? "unconfirmed: readers disagree on the digits"
      : a.side !== b.side ? "unconfirmed: readers disagree on the side"
      : "unconfirmed: not accepted by the agreement rule";
    rounds.push({ name, reads, decision: agreed ? agreed.text : null, side: agreed ? agreed.side : null, reason });
  }
  return rounds;
}

export function listCards(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    .filter((id) => fs.existsSync(path.join(dir, id, "front.jpg")));
}

// Runs both versions on every card. Returns results WITHOUT any expected answer.
// onProgress (2026-12-12, reviewer request): called with the results so far after EVERY card (and once before the first),
// and also just BEFORE every request is sent (its cost already counted in "budget") and after every answer (the unfinished
// card's answered requests in "inProgress"), so a stopped or interrupted run keeps a record of everything already sent
// and paid for. complete:false until the last card is done.
export async function runComparison({ cardsDir, client, budget, onProgress = null, versions = VERSIONS }) {
  if (!(versions === VERSIONS || versions === PAIR_VERSIONS || versions === NEW_ONLY_VERSIONS)) throw new Error("unknown version set");
  const ids = listCards(cardsDir);
  if (ids.length > HARD_LIMITS.cards) throw new Error(`at most ${HARD_LIMITS.cards} cards per run (got ${ids.length})`);
  const results = [];
  let inProgress = null;
  const snapshot = (complete) => ({ generatedAt: new Date().toISOString(), complete, cardsPlanned: ids.length, cardsDone: results.length,
    versions, models: Object.fromEntries(versions.map((v) => [v, VERSION_MODELS[v]])), uploads: UPLOADS, budget: { ...budget.state }, cards: results,
    ...(inProgress ? { inProgress: { ...inProgress, calls: [...inProgress.calls] } } : {}) });
  if (onProgress) onProgress(snapshot(false));
  for (const [i, id] of ids.entries()) {
    const front = fs.readFileSync(path.join(cardsDir, id, "front.jpg"));
    const backPath = path.join(cardsDir, id, "back.jpg");
    const back = fs.existsSync(backPath) ? fs.readFileSync(backPath) : null;
    const order = i % 2 === 0 ? [...versions] : [...versions].reverse();
    const card = { id, order, versions: {} };
    for (const version of order) {
      if (budget.state.stopped) { card.versions[version] = { skipped: budget.state.stopped }; continue; }
      const up = UPLOADS[version];
      const f = await makeUpload(front, up), b = back ? await makeUpload(back, up) : null;
      const log = [];
      inProgress = { id, version, calls: log };
      const ask = makeAsk({ client, budget, log, models: VERSION_MODELS[version], onRequest: onProgress ? () => onProgress(snapshot(false)) : null });
      const t0 = Date.now();
      const out = await RETRY[version](f, b, ask);
      card.versions[version] = { serial: out.serial ? out.serial.text : null, side: out.serial?.side ?? null, status: out.status,
        ms: Date.now() - t0, attempts: log.filter((l) => !l.refused).length, refused: log.filter((l) => l.refused).length,
        reservedUsd: +log.reduce((s, l) => s + (l.refused ? 0 : l.reservedUsd || 0), 0).toFixed(4), calls: log,
        rounds: roundDecisions(log.filter((l) => !l.refused), VERSION_MODELS[version]) };
      // The recorded decisions are diagnostics; the version's answer is the frozen code's own. Flag any difference.
      const v = card.versions[version];
      v.diagnosticsMatch = (v.rounds.find((r) => r.decision)?.decision ?? null) === v.serial;
    }
    results.push(card);
    inProgress = null;
    if (onProgress) onProgress(snapshot(false));
  }
  const done = snapshot(true);
  if (onProgress) onProgress(done);
  return done;
}

// Worst-case plan for a folder of cards ($0): reserve every call each version could make, with two 429 retries each.
export async function planBudget(cardsDir, versions = VERSIONS) {
  const rows = [];
  for (const id of listCards(cardsDir)) {
    const front = fs.readFileSync(path.join(cardsDir, id, "front.jpg"));
    const backPath = path.join(cardsDir, id, "back.jpg");
    const back = fs.existsSync(backPath) ? fs.readFileSync(backPath) : null;
    const row = { id };
    for (const version of versions) {
      const up = UPLOADS[version];
      const f = await makeUpload(front, up), b = back ? await makeUpload(back, up) : null;
      const sent = [];
      const ask = async (req) => { const images = [req.frontImage, req.backImage, ...(req.extraImages || [])].filter(Boolean);
        sent.push(await attemptCost({ model: req.model, images, prompt: req.prompt, schema: req.schema, maxTokens: req.maxTokens })); return null; };
      await RETRY[version](f, b, ask);
      const once = sent.reduce((s, c) => s + c, 0);
      row[version] = { calls: sent.length, usdNoRetries: +once.toFixed(4), usdWithAllRetries: +(once * 3).toFixed(4) };
    }
    rows.push(row);
  }
  return rows;
}

// Saves results atomically (write a temporary file, then rename), so a crash mid-write never leaves a broken file.
export function saveResults(file, results) {
  const tmp = `${file}.partial-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(results, null, 1));
  fs.renameSync(tmp, file);
}

// ---- CLI ----
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
  const cardsDir = arg("--cards");
  if (!cardsDir) { console.error("--cards DIR is required"); process.exit(2); }
  const versions = process.argv.includes("--new-readers-only") ? NEW_ONLY_VERSIONS
    : process.argv.includes("--compare-models") ? PAIR_VERSIONS : VERSIONS;
  if (process.argv.includes("--plan")) { console.log(JSON.stringify(await planBudget(cardsDir, versions), null, 1)); process.exit(0); }
  const live = process.argv.includes("--live");
  let client;
  if (live) {
    const key = process.env.GV_BENCH_OPENAI_KEY;
    if (!key) { console.error("--live needs GV_BENCH_OPENAI_KEY (and Gary's approval for the paid run)"); process.exit(2); }
    const { default: OpenAI } = await import(pathToFileURL(createRequire(new URL("../../api/package.json", import.meta.url)).resolve("openai")).href);
    client = new OpenAI({ apiKey: key, maxRetries: 0, timeout: 25000 });
  } else {
    client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({ stampedSerial: null, stampedSerialSide: null, stampedSerialAppearance: null, isDate: false }) } }] }) } } };
  }
  const budget = createBudget({ usd: arg("--ceiling-usd", HARD_LIMITS.usd), requests: arg("--max-requests", HARD_LIMITS.requests) });
  const mode = live ? "LIVE (paid)" : "dry run (fake readers, $0)";
  console.log(`${mode}: spending ceiling $${budget.state.ceiling.toFixed(2)}, request limit ${budget.state.maxRequests}, enforced before every request`);
  const outFile = arg("--out", "serial-compare-results.json");
  const out = await runComparison({ cardsDir, client, budget, versions, onProgress: (r) => saveResults(outFile, { ...r, mode }) });
  out.mode = mode;
  console.log(`${out.mode}: ${out.cards.length} cards, ${budget.state.attempts} requests, reserved $${budget.state.reservedUsd.toFixed(4)} of $${budget.state.ceiling}` + (budget.state.stopped ? `, STOPPED: ${budget.state.stopped}` : ""));
}
