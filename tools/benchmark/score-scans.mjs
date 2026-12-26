#!/usr/bin/env node
// Scores finished scans from the real scanner (TEST) against the owner's answer key. Offline: it only reads two
// local files. It never scans, never calls an AI and never contacts a database.
//   node tools/benchmark/score-scans.mjs --key benchmark/phase1/answer_key.json --scans scans.json --cards card-01,...
//
// scans.json: [{ "card": "card-01", "ms": 8100, "verification": "verified", "scan": { ...gv_scan_log.card },
//               "phases": { ...gv_scan_log.phases } }]     ("phases" is optional; it gives cost and time per read)
// "card" is written by the person who ran the scan, in the order the cards were scanned. It is never worked out from
// the answer, because a misread player would then be scored against the wrong card.
//
// What the scanner SHOWS is what counts, because that is what a customer sees:
//   wrong         a shown value the key contradicts (any wrong value = the run fails)
//   missed        the key knows a value and the scanner showed none
//   unsupported   a value shown for something the key marks as hidden in the photos (the run fails)
//   not_in_key    a value shown where the key is unknown: listed for the owner, never counted right or wrong
// An insert name shown in the parallel field (for example "Fuego") is listed separately, using the key's insert words.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { scoreCall } from "./score.mjs";
import { FIELDS } from "./prompt.mjs";

const SPEED_NOTE = "server time only; the photo upload is extra";
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const fail = (code, detail) => Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code });
const norm = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
const SCAN_FIELD = Object.freeze({ player: "player", team: "team", year: "year", brand: "brand", set: "set",
  card_number: "cardNumber", parallel: "parallel", serial_number: "serialNumber",
  autograph: "autograph", rookie: "rookie", memorabilia: "memorabilia" });

// The scanner has no separate insert field, so the insert is never scored as missed.
export function scanToAnswer(scan) {
  const out = {};
  for (const f of FIELDS) {
    let v = SCAN_FIELD[f] ? scan[SCAN_FIELD[f]] : null;
    if (typeof v === "string" && !v.trim()) v = null;
    if (v === undefined) v = null;
    out[f] = { value: v, status: v === null ? "cannot_confirm" : "confirmed" };
  }
  return out;
}

// Speed and cost over all scans. Missing numbers stay out of the averages and are counted, never treated as zero.
export function speedAndCost(scans) {
  const ms = scans.map((s) => s.ms).filter(Number.isFinite);
  const cost = scans.map((s) => s.phases?.openaiActualMicroUsd).filter((x) => Number.isFinite(x) && x > 0);
  const reads = {};
  for (const s of scans) for (const r of s.phases?.openaiReads || []) {
    const x = (reads[`${r.read} (${r.model})`] ||= { ms: [], tokensOut: [], microUsd: [], noAnswer: 0 });
    if (Number.isFinite(r.ms)) x.ms.push(r.ms); else x.noAnswer++;
    if (Number.isFinite(r.tokensOut)) x.tokensOut.push(r.tokensOut);
    if (Number.isFinite(r.microUsd)) x.microUsd.push(r.microUsd);
  }
  return { timedScans: ms.length, medianMs: median(ms), slowestMs: ms.length ? Math.max(...ms) : null,
    costedScans: cost.length, totalMicroUsd: cost.reduce((a, b) => a + b, 0), medianMicroUsd: median(cost),
    reads: Object.fromEntries(Object.entries(reads).map(([k, x]) => [k, { answered: x.ms.length, noAnswer: x.noAnswer,
      medianMs: median(x.ms), slowestMs: x.ms.length ? Math.max(...x.ms) : null, medianTokensOut: median(x.tokensOut), medianMicroUsd: median(x.microUsd) }])) };
}

export function scoreScans(scans, key, plannedCards) {
  if (!Array.isArray(scans)) throw fail("scans_must_be_a_list");
  if (!Array.isArray(plannedCards) || !plannedCards.length || new Set(plannedCards).size !== plannedCards.length) throw fail("bad_card_list");
  for (const c of plannedCards) if (!key.cards[c]) throw fail("card_not_in_key", c);
  const seen = new Map();
  for (const s of scans) {
    if (!plannedCards.includes(s?.card)) throw fail("scan_for_unplanned_card", String(s?.card));
    if (seen.has(s.card)) throw fail("duplicate_scan", s.card); // a second try must not replace a bad first one
    if (!s.scan || typeof s.scan !== "object") throw fail("scan_missing", s.card);
    seen.set(s.card, s);
  }
  const total = { correct: 0, wrong: 0, missed: 0, unsupported: 0, notInKey: 0, insertShownAsParallel: 0 };
  const cards = {}, serial = { known: 0, correct: 0, wrong: 0, missed: 0 };
  for (const id of plannedCards) {
    const s = seen.get(id);
    if (!s) { cards[id] = { status: "not_scanned" }; continue; }
    const kc = key.cards[id], answer = scanToAnswer(s.scan), scored = scoreCall(answer, kc).fields;
    const c = { status: "scored", ms: Number.isFinite(s.ms) ? s.ms : null, verification: s.verification ?? null,
      correct: [], wrong: [], missed: [], unsupported: [], notInKey: [], insertShownAsParallel: null };
    for (const f of FIELDS) {
      if (f === "insert") continue;
      const r = scored[f], shown = answer[f].value;
      if (r === "correct" || r === "correct_none") c.correct.push(f);
      else if (r === "wrong") c.wrong.push({ field: f, shown, expected: kc.fields[f] });
      else if (r === "abstain") c.missed.push(f);
      else if (r === "unsupported") c.unsupported.push({ field: f, shown });
      else if (r === "unverifiable" && shown !== false) c.notInKey.push({ field: f, shown });
    }
    const words = (kc.fields.insert || []).filter(Boolean).map(norm);
    const par = answer.parallel.value;
    if (par && words.some((w) => norm(par).includes(w) || w.includes(norm(par)))) c.insertShownAsParallel = par;
    if (Array.isArray(kc.fields.serial_number) && kc.fields.serial_number[0] !== null) {
      serial.known++;
      serial[scored.serial_number === "correct" ? "correct" : scored.serial_number === "wrong" ? "wrong" : "missed"]++;
    }
    for (const k of ["correct", "wrong", "missed", "unsupported", "notInKey"]) total[k] += c[k].length;
    if (c.insertShownAsParallel) total.insertShownAsParallel++;
    cards[id] = c;
  }
  const notScanned = plannedCards.filter((c) => !seen.has(c));
  const verdict = total.wrong || total.unsupported ? "fail" : notScanned.length ? "incomplete" : "no_wrong_values";
  return { verdict, planned: plannedCards.length, scanned: seen.size, notScanned, total, serial, speed: speedAndCost(scans), cards };
}

export function formatReport(r) {
  const lines = [`Result: ${r.verdict}. Scanned ${r.scanned} of ${r.planned}.`,
    `Fields: ${r.total.correct} correct, ${r.total.wrong} wrong, ${r.total.missed} missed, ${r.total.unsupported} unsupported, ${r.total.notInKey} not in the key.`,
    `Serials: ${r.serial.correct} of ${r.serial.known} correct, ${r.serial.wrong} wrong, ${r.serial.missed} missed.`];
  const sec = (x) => (x / 1000).toFixed(1) + " s", usd = (x) => "$" + (x / 1e6).toFixed(4), v = r.speed;
  lines.push(v.timedScans ? `Speed: median ${sec(v.medianMs)}, slowest ${sec(v.slowestMs)} over ${v.timedScans} scans (${SPEED_NOTE}).` : "Speed: not recorded.");
  lines.push(v.costedScans ? `Cost: ${usd(v.totalMicroUsd)} in total, median ${usd(v.medianMicroUsd)} a scan (${v.costedScans} of ${r.scanned} scans reported it).` : "Cost: not recorded.");
  for (const [k, x] of Object.entries(v.reads)) lines.push(`  ${k}: ${x.medianMs === null ? "no answers" : `median ${sec(x.medianMs)}, slowest ${sec(x.slowestMs)}`}${x.medianTokensOut === null ? "" : `, ${x.medianTokensOut} tokens written`}${x.medianMicroUsd === null ? "" : `, ${usd(x.medianMicroUsd)}`}${x.noAnswer ? `, ${x.noAnswer} without an answer` : ""}`);
  for (const [id, c] of Object.entries(r.cards)) {
    if (c.status !== "scored") { lines.push(`${id}: not scanned`); continue; }
    const p = [];
    for (const w of c.wrong) p.push(`WRONG ${w.field}: showed ${JSON.stringify(w.shown)}, key says ${w.expected.map((x) => JSON.stringify(x)).join(" or ")}`);
    for (const u of c.unsupported) p.push(`UNSUPPORTED ${u.field}: ${JSON.stringify(u.shown)}`);
    if (c.missed.length) p.push(`missed ${c.missed.join(", ")}`);
    if (c.insertShownAsParallel) p.push(`insert name shown as parallel: ${JSON.stringify(c.insertShownAsParallel)}`);
    for (const n of c.notInKey) if (!(n.field === "parallel" && c.insertShownAsParallel)) p.push(`check ${n.field}: ${JSON.stringify(n.shown)}`);
    lines.push(`${id}: ${c.correct.length} correct${p.length ? "; " + p.join("; ") : ""}${c.ms === null ? "" : ` (${(c.ms / 1000).toFixed(1)} s)`}`);
  }
  return lines.join("\n");
}

export function main(argv, log = console.log) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!["--key", "--scans", "--cards"].includes(argv[i]) || argv[i + 1] === undefined) throw fail("usage", "--key <answer_key.json> --scans <scans.json> --cards card-01,...");
    a[argv[i].slice(2)] = argv[i + 1];
  }
  if (!a.key || !a.scans || !a.cards) throw fail("usage", "--key <answer_key.json> --scans <scans.json> --cards card-01,...");
  const report = scoreScans(JSON.parse(readFileSync(a.scans, "utf8")), JSON.parse(readFileSync(a.key, "utf8")), a.cards.split(",").map((x) => x.trim()));
  log(formatReport(report));
  return report;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  try { if (main(process.argv.slice(2)).verdict !== "no_wrong_values") process.exitCode = 1; }
  catch (e) { console.error(`Stopped: ${e.message}`); process.exit(2); }
}
