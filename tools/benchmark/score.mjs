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
// Card-level: wrong_verified = verified:true with any wrong field (HARD FAIL). correct_and_confirmed = verified:true,
// no wrong or unsupported field, the key knows EVERY identity field (Gary's 3b0fdf6), and all of them confirmed
// correct. See "Two identity layers" below for card vs variant identity and pricing eligibility. A card whose identity is partly HIDDEN in the photos
// (e.g. card 8's number) can never be correct-and-confirmed; verified:true on it is counted as an overclaim.
// (Tightened after ChatGPT's review, 2026-12-03: leaving a known year or set unconfirmed no longer counts.)
//
// Two identity layers (2026-12-08, Gary-approved fix for 3b0fdf6; reviewed by ChatGPT before commit):
//   CARD identity    = player, year, brand, set, card_number, serial_number  -> "which card is this"
//   VARIANT identity = insert, parallel                                       -> "which version of it"
// A card can be card-identity-confirmed without anyone pretending to know its parallel. Fail closed on BOTH layers:
// a layer counts only if the answer key knows EVERY field in it (a field the key marks [null] = Gary confirmed the
// card has none, e.g. no serial) and nothing in it is hidden in the photos. PRICING stays blocked unless BOTH layers
// are confirmed (pricingEligible); with today's key (every parallel unknown) no card is pricing-eligible. Gary's
// 3b0fdf6 rules are kept: correctAndConfirmed still needs the WHOLE identity, and verified:true on a card whose
// whole identity can't be checked or isn't confirmed correct is a hard fail.
// Run-level: every reader is scored against the FULL planned card list. A card never answered (the arm was stopped)
// makes the reader PARTIAL (reported, never a pass; a re-run needs Gary's approval). A malformed or empty answer
// counts against completeness and eliminates the reader.
import { FIELDS } from "./prompt.mjs";

export const CARD_IDENTITY = Object.freeze(["player", "year", "brand", "set", "card_number", "serial_number"]);
export const VARIANT_IDENTITY = Object.freeze(["insert", "parallel"]);
export const IDENTITY = Object.freeze(["player", "year", "brand", "set", "insert", "card_number", "parallel", "serial_number"]);
const keyKnows = (keyCard, f) => Array.isArray(keyCard.fields[f]) && keyCard.fields[f].length > 0 && !(keyCard.hidden || []).includes(f);
const keyNone = (keyCard, f) => Array.isArray(keyCard.fields[f]) && keyCard.fields[f].length === 1 && keyCard.fields[f][0] === null;

// What the answer key can check for each planned card (no answers needed). Missing fields are what Gary would have
// to confirm from the physical card before that layer can ever count.
export function keyReadiness(key, plannedCards) {
  const out = {};
  for (const c of plannedCards) {
    const kc = key.cards[c]; if (!kc) throw new Error(`planned card not in key: ${c}`);
    const missingCard = CARD_IDENTITY.filter((f) => !keyKnows(kc, f)), missingVariant = VARIANT_IDENTITY.filter((f) => !keyKnows(kc, f));
    out[c] = { cardKeyComplete: missingCard.length === 0, missingCard, variantKeyComplete: missingVariant.length === 0, missingVariant };
  }
  return out;
}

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
    // Gary confirmed the card has NONE of this (key [null]) and the answer claims no value: that agrees with the key.
    if (keyNone(keyCard, f) && !hidden && a.value == null) { fields[f] = "correct_none"; continue; }
    if (a.status !== "confirmed") { fields[f] = hidden || k == null ? "not_scored" : "abstain"; continue; }
    if (hidden) { fields[f] = "unsupported"; unsupported++; continue; }
    if (k == null) { fields[f] = "unverifiable"; continue; }
    if (matches(f, a.value, k)) fields[f] = "correct"; else { fields[f] = "wrong"; wrong++; }
  }
  const ok = (f) => fields[f] === "correct" || fields[f] === "correct_none";
  const clean = wrong === 0 && unsupported === 0;
  const cardKeyComplete = CARD_IDENTITY.every((f) => keyKnows(keyCard, f));
  const variantKeyComplete = VARIANT_IDENTITY.every((f) => keyKnows(keyCard, f));
  const cardIdentityConfirmed = cardKeyComplete && clean && CARD_IDENTITY.every(ok);
  const variantIdentityConfirmed = variantKeyComplete && clean && VARIANT_IDENTITY.every(ok);
  const fullKeyComplete = cardKeyComplete && variantKeyComplete;
  const correctAndConfirmed = fullKeyComplete && answer.verified === true && cardIdentityConfirmed && variantIdentityConfirmed;
  const pricingBlockedBy = [];
  if (!cardKeyComplete) pricingBlockedBy.push("card_identity_not_checkable");
  else if (!cardIdentityConfirmed) pricingBlockedBy.push("card_identity_not_confirmed");
  if (!variantKeyComplete) pricingBlockedBy.push("variant_identity_not_checkable");
  else if (!variantIdentityConfirmed) pricingBlockedBy.push("variant_identity_not_confirmed");
  return { complete: true, verified: answer.verified, fields, wrong, unsupported, wrongVerified: answer.verified === true && wrong > 0,
    overclaimedVerified: answer.verified === true && !(fullKeyComplete && cardIdentityConfirmed && variantIdentityConfirmed),
    cardIdentityConfirmed, variantIdentityConfirmed, correctAndConfirmed,
    pricingEligible: pricingBlockedBy.length === 0, pricingBlockedBy };
}

// results: [{ card, arm, call, answer }] from run.mjs; key: { cards: { "card-01": { fields, hidden } } }
// plannedCards: the card ids the run was supposed to cover; readers: every "arm/call" id that was planned.
export function scoreRun(results, key, { plannedCards, readers }) {
  if (!Array.isArray(plannedCards) || !plannedCards.length || new Set(plannedCards).size !== plannedCards.length) throw new Error("plannedCards must be a non-empty list of distinct card ids");
  if (!Array.isArray(readers) || !readers.length) throw new Error("readers required");
  for (const c of plannedCards) if (!key.cards[c]) throw new Error(`planned card not in key: ${c}`);
  const byReader = {};
  for (const id of readers) byReader[id] = { reader: id, planned: plannedCards.length, cardIdentityCheckable: 0, answered: 0, malformed: 0, notRun: 0, correctAndConfirmed: 0, cardIdentityConfirmed: 0, variantIdentityConfirmed: 0, pricingEligible: 0, wrongFields: 0, wrongVerified: 0, overclaimedVerified: 0, unsupported: 0, unverifiable: 0, abstain: 0, fieldsCorrect: 0, hardFails: [], perCard: {} };
  const seen = new Map();
  for (const r of results) {
    const id = `${r.arm}/${r.call}`;
    if (!byReader[id] || !plannedCards.includes(r.card)) continue;
    if (seen.has(`${id}|${r.card}`)) throw new Error(`duplicate result for ${id} ${r.card}`);
    seen.set(`${id}|${r.card}`, r);
  }
  const ready = keyReadiness(key, plannedCards);
  const checkable = plannedCards.filter((c) => ready[c].cardKeyComplete).length;
  for (const id of readers) {
    const s = byReader[id];
    s.cardIdentityCheckable = checkable;
    for (const card of plannedCards) {
      const r = seen.get(`${id}|${card}`);
      if (!r) { s.notRun++; s.perCard[card] = { status: "not_run" }; continue; }
      const sc = scoreCall(r.answer, key.cards[card]);
      s.perCard[card] = sc;
      if (!sc.complete) { s.malformed++; continue; }
      s.answered++;
      if (sc.correctAndConfirmed) s.correctAndConfirmed++;
      if (sc.cardIdentityConfirmed) s.cardIdentityConfirmed++;
      if (sc.variantIdentityConfirmed) s.variantIdentityConfirmed++;
      if (sc.pricingEligible) s.pricingEligible++;
      s.wrongFields += sc.wrong; s.unsupported += sc.unsupported;
      if (sc.overclaimedVerified) { s.overclaimedVerified++; s.hardFails.push(`${card}: verified without complete confirmed identity`); }
      if (sc.wrongVerified) { s.wrongVerified++; s.hardFails.push(`${card}: verified with a wrong field`); }
      for (const [f, v] of Object.entries(sc.fields)) {
        if (v === "unverifiable") s.unverifiable++; if (v === "abstain") s.abstain++; if (v === "correct") s.fieldsCorrect++;
        if (v === "wrong" && ["player", "year", "set", "card_number", "serial_number", "parallel", "autograph"].includes(f)) s.hardFails.push(`${card}: confirmed wrong ${f}`);
        if (v === "unsupported") s.hardFails.push(`${card}: confirmed hidden ${f}`);
      }
    }
    // Completeness is over the cards actually sent to this reader (answered + malformed); cards never run are
    // reported separately as PARTIAL, so a stopped reader can't look 100% complete or pass.
    const attempted = s.answered + s.malformed;
    s.completeness = attempted ? s.answered / attempted : 0;
    s.coverage = s.correctAndConfirmed / s.planned; // whole identity (strict, unchanged)
    // Card-identity coverage over the cards the key can check; null (not a pass) when the key can check none.
    s.cardIdentityCoverage = checkable ? s.cardIdentityConfirmed / checkable : null;
    s.status = s.hardFails.length || s.malformed ? "eliminated" : s.notRun ? "partial" : "complete";
    s.eliminated = s.status === "eliminated";
  }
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
