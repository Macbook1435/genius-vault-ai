// Blind serial-reading comparison: OLD retry (7d92524: corners then strips, enlarged, from 1200 px uploads) vs NEW
// retry (overlapping 3x3 grid, native resolution, from 2400 px uploads), on the SAME original photos.
// Prepared 2026-12-12 (Gary-approved preparation; a paid run needs Gary's separate approval). tools/ is never deployed.
//
// What it does per card (folder <cards>/<id>/front.jpg + back.jpg; originals straight from the phone):
//   - makes each version's upload from the same original bytes (old: max 1200 px wide, q0.75; new: max 2400 px long
//     side, q0.85; both inside Safari's canvas limits), exactly as each version's browser code sizes photos;
//   - runs each version's serial retry with BOTH models (gpt-4o-mini + gpt-4o), untargeted (side not given), so the
//     retry itself is compared; version order alternates per card; the two-model agreement rule is the scanner's own;
//   - records confirmed serial (or none), requests, reserved cost and time. It NEVER reads an answer key: scoring is a
//     separate step (score.mjs) after the run.
// Hard limits, enforced before EVERY attempt (first tries and 429 retries alike): a dollar ceiling, reserved at the
// attempt's worst-case cost (real image sizes, OpenAI's tile formula, text counted as one token per character, full
// output allowance), and a request limit. Hitting either stops the whole run; nothing more is sent.
//
// Usage:  node tools/serial-compare/compare.mjs --cards DIR --out results.json            (dry run: fake readers, $0)
//         node tools/serial-compare/compare.mjs --cards DIR --out results.json --live     (PAID: needs approval and
//              GV_BENCH_OPENAI_KEY; --ceiling-usd and --max-requests may only LOWER the hard limits below)
//         node tools/serial-compare/compare.mjs --cards DIR --plan                        (worst-case budget, $0)
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { readSerialFromPhotos as newRetry } from "../../api/_lib/serial-photo.js";
import { readSerialFromPhotos as oldRetry } from "./old-retry.mjs";

export const HARD_LIMITS = Object.freeze({ usd: 4.0, requests: 80, cards: 10 });
export const MODELS = Object.freeze({ fast: "gpt-4o-mini", strong: "gpt-4o" });
// Standard prices per 1M tokens (OpenAI pricing page) and image token rules (OpenAI vision docs, detail "high").
export const PRICES = Object.freeze({
  "gpt-4o": { input: 2.5, output: 10.0, base: 85, tile: 170 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, base: 2833, tile: 5667 },
});
export const UPLOADS = Object.freeze({
  old: { maxWidth: 1200, quality: 75 },
  new: { maxLong: 2400, quality: 85 },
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
  for (const url of images) { const [w, h] = await dataUrlDims(url); imageTokens += p.base + p.tile * imageTiles(w, h); }
  const textTokens = String(prompt).length + JSON.stringify(schema || {}).length; // over-count on purpose
  return ((imageTokens + textTokens) * p.input + maxTokens * p.output) / 1e6;
}

// One shared budget for the whole run. reserve() is called before every attempt; it refuses (and stops the run)
// when the attempt's worst case would pass the ceiling, or the request limit is reached.
export function createBudget({ usd = HARD_LIMITS.usd, requests = HARD_LIMITS.requests } = {}) {
  const ceiling = Math.min(HARD_LIMITS.usd, Number(usd) || HARD_LIMITS.usd);
  const maxRequests = Math.min(HARD_LIMITS.requests, Math.floor(Number(requests) || HARD_LIMITS.requests));
  const state = { ceiling, maxRequests, reservedUsd: 0, attempts: 0, refused: 0, stopped: null };
  return {
    state,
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
export function makeAsk({ client, budget, log }) {
  return async ({ model, prompt, name, schema, frontImage, backImage, maxTokens, extraImages }) => {
    if (![MODELS.fast, MODELS.strong].includes(model)) throw new Error(`model not allowed: ${model}`);
    const images = [frontImage, backImage, ...(extraImages || [])].filter(Boolean);
    const content = [{ type: "text", text: prompt }, ...images.map((url) => ({ type: "image_url", image_url: { url, detail: "high" } }))];
    const cost = await attemptCost({ model, images, prompt, schema, maxTokens });
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (!budget.reserve(cost)) { log.push({ name, model, attempt, refused: budget.state.stopped }); throw Object.assign(new Error("budget refused"), { code: "budget_refused" }); }
      const t0 = Date.now();
      try {
        const r = await client.chat.completions.create({ model, messages: [{ role: "user", content }],
          response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }, max_tokens: maxTokens });
        log.push({ name, model, attempt, images: images.length, reservedUsd: cost, ms: Date.now() - t0, status: "ok" });
        const text = r?.choices?.[0]?.message?.content;
        return text ? JSON.parse(text) : null;
      } catch (e) {
        log.push({ name, model, attempt, images: images.length, reservedUsd: cost, ms: Date.now() - t0, status: Number.isInteger(e?.status) ? e.status : "no_response" });
        if (e?.status !== 429 || attempt === 3) throw e;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  };
}

export function listCards(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    .filter((id) => fs.existsSync(path.join(dir, id, "front.jpg")));
}

// Runs both versions on every card. Returns results WITHOUT any expected answer.
export async function runComparison({ cardsDir, client, budget }) {
  const ids = listCards(cardsDir);
  if (ids.length > HARD_LIMITS.cards) throw new Error(`at most ${HARD_LIMITS.cards} cards per run (got ${ids.length})`);
  const results = [];
  for (const [i, id] of ids.entries()) {
    const front = fs.readFileSync(path.join(cardsDir, id, "front.jpg"));
    const backPath = path.join(cardsDir, id, "back.jpg");
    const back = fs.existsSync(backPath) ? fs.readFileSync(backPath) : null;
    const order = i % 2 === 0 ? ["old", "new"] : ["new", "old"];
    const card = { id, order, versions: {} };
    for (const version of order) {
      if (budget.state.stopped) { card.versions[version] = { skipped: budget.state.stopped }; continue; }
      const up = UPLOADS[version];
      const f = await makeUpload(front, up), b = back ? await makeUpload(back, up) : null;
      const log = [];
      const ask = makeAsk({ client, budget, log });
      const t0 = Date.now();
      const out = version === "old" ? await oldRetry(f, b, ask, MODELS) : await newRetry(f, b, ask, MODELS);
      card.versions[version] = { serial: out.serial ? out.serial.text : null, side: out.serial?.side ?? null, status: out.status,
        ms: Date.now() - t0, attempts: log.filter((l) => !l.refused).length, refused: log.filter((l) => l.refused).length,
        reservedUsd: +log.reduce((s, l) => s + (l.refused ? 0 : l.reservedUsd || 0), 0).toFixed(4), calls: log };
    }
    results.push(card);
  }
  return { generatedAt: new Date().toISOString(), models: MODELS, uploads: UPLOADS, budget: { ...budget.state }, cards: results };
}

// Worst-case plan for a folder of cards ($0): reserve every call each version could make, with two 429 retries each.
export async function planBudget(cardsDir) {
  const rows = [];
  for (const id of listCards(cardsDir)) {
    const front = fs.readFileSync(path.join(cardsDir, id, "front.jpg"));
    const backPath = path.join(cardsDir, id, "back.jpg");
    const back = fs.existsSync(backPath) ? fs.readFileSync(backPath) : null;
    const row = { id };
    for (const version of ["old", "new"]) {
      const up = UPLOADS[version];
      const f = await makeUpload(front, up), b = back ? await makeUpload(back, up) : null;
      const sent = [];
      const ask = async (req) => { const images = [req.frontImage, req.backImage, ...(req.extraImages || [])].filter(Boolean);
        sent.push(await attemptCost({ model: req.model, images, prompt: req.prompt, schema: req.schema, maxTokens: req.maxTokens })); return null; };
      await (version === "old" ? oldRetry(f, b, ask, MODELS) : newRetry(f, b, ask, MODELS));
      const once = sent.reduce((s, c) => s + c, 0);
      row[version] = { calls: sent.length, usdNoRetries: +once.toFixed(4), usdWithAllRetries: +(once * 3).toFixed(4) };
    }
    rows.push(row);
  }
  return rows;
}

// ---- CLI ----
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const arg = (k, d = null) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
  const cardsDir = arg("--cards");
  if (!cardsDir) { console.error("--cards DIR is required"); process.exit(2); }
  if (process.argv.includes("--plan")) { console.log(JSON.stringify(await planBudget(cardsDir), null, 1)); process.exit(0); }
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
  const out = await runComparison({ cardsDir, client, budget });
  out.mode = live ? "LIVE (paid)" : "dry run (fake readers, $0)";
  fs.writeFileSync(arg("--out", "serial-compare-results.json"), JSON.stringify(out, null, 1));
  console.log(`${out.mode}: ${out.cards.length} cards, ${budget.state.attempts} requests, reserved $${budget.state.reservedUsd.toFixed(4)} of $${budget.state.ceiling}` + (budget.state.stopped ? `, STOPPED: ${budget.state.stopped}` : ""));
}
