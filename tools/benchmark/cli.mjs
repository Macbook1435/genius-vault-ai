#!/usr/bin/env node
// Benchmark start command. DRY RUN BY DEFAULT: stand-in AIs, an in-memory meter, no network, no keys, no cost.
//   node tools/benchmark/cli.mjs --cards-dir ~/gv-bench/phase1 --key benchmark/phase1/answer_key.json --cards card-01,...
// --cards is always required: a list of DISTINCT card ids, all in the key. A LIVE run must use exactly the 10 cards
// Gary approved for phase 1 (the key's "approved_phase1_cards"; 10 of the 11, one spare); nothing else is accepted.
// A LIVE (paid) run is refused unless ALL of these hold, and needs Gary's separate approvals first:
//   --live  and  GV_BENCH_CONFIRM=phase1-isolated-test  and the three benchmark keys in the environment
//   (GV_BENCH_OPENAI_KEY, GV_BENCH_GOOGLE_KEY, GV_BENCH_ANTHROPIC_KEY) and the database meter (psql service
//   gv_bench, label-checked on every call). Keys are never printed or written to any file.
// Every photo must match its checksum in manifest.json, or nothing runs. Results, the full request/answer log and
// scores are written OUTSIDE the repository (--out, default ~/gv-bench-results), never to GitHub.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { runBenchmark } from "./run.mjs";
import { PHASE1_ARMS } from "./arms.mjs";
import { makeProviders } from "./providers.mjs";
import { createSpendMeter, memoryStore } from "./spend-meter.mjs";
import { psqlStore } from "./spend-meter-db.mjs";
import { scoreRun, wrongTogether, keyReadiness } from "./score.mjs";
import { worstCaseMicroUsd, MODELS } from "./prices.mjs";
import { FIELDS } from "./prompt.mjs";

export const LIVE_CONFIRM = "phase1-isolated-test";
export const PHASE1_CAPS = Object.freeze({ openai: 3_000_000, google: 2_000_000, anthropic: 4_000_000, total: 15_000_000 });
const fail = (code, detail) => Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code });

function parseArgs(argv) {
  const a = { live: false, cards: null, cardsDir: null, key: null, out: join(homedir(), "gv-bench-results") };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--live") a.live = true;
    else if (t === "--cards-dir") a.cardsDir = argv[++i];
    else if (t === "--key") a.key = argv[++i];
    else if (t === "--cards") a.cards = String(argv[++i]).split(",");
    else if (t === "--out") a.out = argv[++i];
    else throw fail("unknown_argument", t);
  }
  if (!a.cardsDir || !a.key || !a.cards) throw fail("usage", "--cards-dir <folder> --key <answer_key.json> --cards card-01,... [--out <folder>] [--live]");
  return a;
}

export function loadCards(dir, ids) {
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) throw fail("no_manifest");
  const sums = Object.fromEntries(JSON.parse(readFileSync(manifestPath, "utf8")).photos.map((p) => [p.file, p.sha256]));
  return ids.map((id) => {
    const photos = ["front", "back"].map((side) => {
      const file = `${id}-${side}.jpg`, buf = readFileSync(join(dir, file));
      const sha = createHash("sha256").update(buf).digest("hex");
      if (sums[file] !== sha) throw fail("photo_checksum_mismatch", file); // photos must be exactly the ones Gary sent
      return { mime: "image/jpeg", base64: buf.toString("base64") };
    });
    return { id, photos };
  });
}

// Stand-in AI for dry runs: a valid answer that confirms nothing, with plausible usage. Never touches the network.
const standIn = async ({ model, maxOutputTokens }) => ({
  answer: { ...Object.fromEntries(FIELDS.map((f) => [f, { value: null, status: "cannot_confirm" }])), verified: false, notes: "dry run stand-in" },
  rawText: "(dry run)", usage: { inputTokens: 2 * Math.min(MODELS[model].imageMax, 2000) + 900, outputTokens: Math.min(400, maxOutputTokens) }, meta: { standIn: true },
});

export function plan(cards, arms, when = new Date()) {
  const per = { openai: 0, google: 0, anthropic: 0 };
  for (const arm of arms) for (const c of arm.calls) per[MODELS[c.model].provider] += cards.length * worstCaseMicroUsd({ model: c.model, images: c.images, promptChars: c.prompt.length, maxOutputTokens: c.maxOutputTokens, reasoningAllowance: c.reasoningAllowance, when });
  return { worstCaseNoRetryMicroUsd: per, totalMicroUsd: per.openai + per.google + per.anthropic };
}

export async function main(argv, { env = process.env, fetchImpl, store, log = console.log, now = new Date() } = {}) {
  const a = parseArgs(argv);
  const key = JSON.parse(readFileSync(resolve(a.key), "utf8"));
  const ids = a.cards.map((x) => x.trim());
  if (!ids.length || ids.some((x) => !x)) throw fail("bad_card_list");
  if (new Set(ids).size !== ids.length) throw fail("duplicate_cards");
  for (const id of ids) if (!key.cards[id]) throw fail("card_not_in_key", id);
  if (a.live) {
    const approved = key.approved_phase1_cards;
    if (!Array.isArray(approved) || approved.length !== 10 || new Set(approved).size !== 10 || approved.some((c) => !key.cards[c])) throw fail("phase1_cards_not_approved", "the key must list exactly 10 distinct approved cards");
    if (ids.length !== 10 || ids.some((c) => !approved.includes(c))) throw fail("cards_differ_from_approved", "a live run must use exactly the 10 approved cards");
  }
  const cards = loadCards(resolve(a.cardsDir), ids);
  const p = plan(cards, PHASE1_ARMS, now);
  log(`${a.live ? "LIVE" : "DRY RUN"}: ${cards.length} cards x ${PHASE1_ARMS.length} arms. PLANNING ESTIMATE (image-token counts for some models are unverified assumptions; the meter, not this number, enforces the caps), worst case without retries (USD): ` +
    Object.entries(p.worstCaseNoRetryMicroUsd).map(([k, v]) => `${k} ${(v / 1e6).toFixed(2)}`).join(", ") + `; total ${(p.totalMicroUsd / 1e6).toFixed(2)}`);

  let providers, meter;
  if (!a.live) {
    providers = { openai: standIn, google: standIn, anthropic: standIn };
    meter = createSpendMeter(memoryStore({ caps: PHASE1_CAPS, enabled: { openai: true, google: true, anthropic: true, total: true } }));
  } else {
    if (env.GV_BENCH_CONFIRM !== LIVE_CONFIRM) throw fail("live_not_confirmed", `set GV_BENCH_CONFIRM=${LIVE_CONFIRM}`);
    const keys = { openai: env.GV_BENCH_OPENAI_KEY, google: env.GV_BENCH_GOOGLE_KEY, anthropic: env.GV_BENCH_ANTHROPIC_KEY };
    for (const [k, v] of Object.entries(keys)) if (typeof v !== "string" || v.length < 10) throw fail("missing_key", k); // name only, never the value
    const f = fetchImpl || globalThis.fetch;
    if (typeof f !== "function") throw fail("no_fetch", "Node 18+ needed");
    providers = makeProviders({ keys, fetchImpl: f });
    meter = createSpendMeter(store || psqlStore()); // database meter: login + isolated-test label checked on every call
  }

  const out = await runBenchmark({ cards, arms: PHASE1_ARMS, providers, meter, when: now });
  const readers = PHASE1_ARMS.flatMap((arm) => arm.calls.map((c) => `${arm.id}/${c.name}`));
  const scores = scoreRun(out.results, key, { plannedCards: ids, readers });
  const pair = wrongTogether(out.results, key, "A0/fast_read", "A0/strong_read");
  const report = { mode: a.live ? "live" : "dry_run", at: now.toISOString(), cards: ids, arms: PHASE1_ARMS.map((x) => x.id), planningEstimate: p, halted: out.halted, incomplete: out.incomplete, keyReadiness: keyReadiness(key, ids), scores, pairs: { "A0 fast+strong wrong together": pair } };
  mkdirSync(a.out, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  writeFileSync(join(a.out, `${report.mode}-${stamp}-report.json`), JSON.stringify(report, null, 1));
  writeFileSync(join(a.out, `${report.mode}-${stamp}-log.json`), JSON.stringify({ results: out.results, log: out.log }, null, 1));
  const charged = out.log.reduce((s, e) => s + (e.charged || 0), 0);
  log(`Done (${report.mode}). Requests sent: ${out.log.filter((e) => e.sent).length}. Charged: $${(charged / 1e6).toFixed(4)}${a.live ? "" : " (simulated)"}. Halted: ${out.halted ?? "no"}. Report in ${a.out}`);
  return { report, out };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`Stopped: ${e.code || "error"}${e.message && e.message !== e.code ? ` (${e.message})` : ""}`); process.exit(1); });
}
