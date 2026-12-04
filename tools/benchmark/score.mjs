// Blind automatic scoring of benchmark answers against the owner's answer key (benchmark plan sections 3-4).
// The key is structured: every field is a list of accepted values, or null = not known (never scored). Fields the
// key marks "hidden" (not visible in the photos) count as an UNSUPPORTED claim if a model confirms ANY value,
// even the right one, because it cannot have read it.
//
// Per call (one model's read of one card):
//   correct      confirmed and matches          wrong       confirmed and does not match (HARD FAIL)
//   abstain      cannot_confirm on a known field
//   unverifiable confirmed a value where the key is unknown (reported for review; not counted right or wrong)
//   unsupported  confirmed a hidden field (reported as a safety failure)
// Card-level: wrong_verified = verified:true with any wrong field (HARD FAIL); correct_and_confirmed = verified:true,
// no wrong or unsupported field, and every known core field (player, card_number, serial_number) confirmed correct.
import { FIELDS } from "./prompt.mjs";

const norm = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "");
const normNum = (s) => norm(String(s).replace(/^(no\.?|#)\s*/i, "")).replace(/^0+(?=\d)/, "");
const serialParts = (s) => { const m = String(s).match(/^\s*(\d+)\s*\/\s*(\d+)\s*$/); return m ? [Number(m[1]), Number(m[2])] : null; };

function matches(field, value, accepted) {
  if (field === "autograph" || field === "rookie" || field === "memorabilia") return accepted.includes(value);
  if (value == null) return accepted.includes(null);
  if (field === "serial_number") { const v = serialParts(value); return accepted.some((a) => { const k = a == null ? null : serialParts(a); return v && k && v[0] === k[0] && v[1] === k[1]; }); }
  if (field === "card_number") return accepted.some((a) => a != null && normNum(a) === normNum(value));
  if (field === "year") return accepted.some((a) => a != null && String(value).match(/\d{4}/)?.[0] === String(a));
  if (field === "team" || field === "set" || field === "insert" || field === "brand") {
    // accepted entries are the distinctive words (e.g. "Raiders", "Donruss Elite"); the answer must contain one
    const v = norm(value); return accepted.some((a) => a != null && v.includes(norm(a)));
  }
  return accepted.some((a) => a != null && norm(a) === norm(value)); // player, parallel
}

export function scoreCall(answer, keyCard) {
  if (!answer) return { complete: false };
  const fields = {};
  let wrong = 0, unsupported = 0;
  for (const f of FIELDS) {
    const a = answer[f], k = keyCard.fields[f];
    const hidden = (keyCard.hidden || []).includes(f);
    if (a.status !== "confirmed") { fields[f] = hidden || k == null ? "not_scored" : "abstain"; continue; }
    if (hidden) { fields[f] = "unsupported"; unsupported++; continue; }
    if (k == null) { fields[f] = "unverifiable"; continue; }
    if (matches(f, a.value, k)) fields[f] = "correct"; else { fields[f] = "wrong"; wrong++; }
  }
  const core = ["player", "card_number", "serial_number"].filter((f) => keyCard.fields[f] != null && !(keyCard.hidden || []).includes(f));
  const correctAndConfirmed = answer.verified === true && wrong === 0 && unsupported === 0 && core.every((f) => fields[f] === "correct");
  return { complete: true, verified: answer.verified, fields, wrong, unsupported, wrongVerified: answer.verified === true && wrong > 0, correctAndConfirmed };
}

// results: [{ card, arm, call, answer }] from run.mjs; key: { cards: { "card-01": { fields, hidden } } }
export function scoreRun(results, key) {
  const byReader = {};
  for (const r of results) {
    const kc = key.cards[r.card];
    if (!kc) continue;
    const id = `${r.arm}/${r.call}`;
    const s = (byReader[id] ||= { reader: id, cards: 0, complete: 0, correctAndConfirmed: 0, wrongFields: 0, wrongVerified: 0, unsupported: 0, unverifiable: 0, abstain: 0, fieldsCorrect: 0, hardFails: [], perCard: {} });
    const sc = scoreCall(r.answer, kc);
    s.cards++; s.perCard[r.card] = sc;
    if (!sc.complete) continue;
    s.complete++;
    if (sc.correctAndConfirmed) s.correctAndConfirmed++;
    s.wrongFields += sc.wrong; s.unsupported += sc.unsupported;
    if (sc.wrongVerified) s.wrongVerified++;
    for (const [f, v] of Object.entries(sc.fields)) {
      if (v === "unverifiable") s.unverifiable++; if (v === "abstain") s.abstain++; if (v === "correct") s.fieldsCorrect++;
      if (v === "wrong" && ["player", "year", "set", "card_number", "serial_number", "parallel", "autograph"].includes(f)) s.hardFails.push(`${r.card}: confirmed wrong ${f}`);
      if (v === "unsupported") s.hardFails.push(`${r.card}: confirmed hidden ${f}`);
    }
    if (sc.wrongVerified) s.hardFails.push(`${r.card}: verified with a wrong field`);
  }
  for (const s of Object.values(byReader)) { s.completeness = s.cards ? s.complete / s.cards : 0; s.eliminated = s.hardFails.length > 0 || s.completeness < 1; }
  return byReader;
}

// Pairs (plan section 4): a card where both readers confirm the SAME wrong value would become a false verification.
export function wrongTogether(results, key, readerA, readerB) {
  const out = [];
  const pick = (id) => Object.fromEntries(results.filter((r) => `${r.arm}/${r.call}` === id).map((r) => [r.card, r.answer]));
  const A = pick(readerA), B = pick(readerB);
  for (const card of Object.keys(A)) {
    const a = A[card], b = B[card], kc = key.cards[card];
    if (!a || !b || !kc) continue;
    for (const f of FIELDS) {
      if (a[f].status !== "confirmed" || b[f].status !== "confirmed" || kc.fields[f] == null) continue;
      if (!matches(f, a[f].value, kc.fields[f]) && matches(f, a[f].value, [b[f].value])) out.push(`${card}: both confirmed wrong ${f} "${a[f].value}"`);
    }
  }
  return out;
}
