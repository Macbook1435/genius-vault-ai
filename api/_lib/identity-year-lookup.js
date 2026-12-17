// ID-only release-year lookup (2026-12-09, owner-approved direction, TEST only).
// When every identifier except the release year is in hand and the year rests on a copyright line alone,
// ONE exact identification lookup may settle the year before any pricing step:
//   1. the local catalog first (product checklists with complete per-card lists; none are loaded yet), then
//   2. one CardSight catalog query (class V, identification only; never a pricing request).
// A match counts only when exactly ONE card fits player + card number + manufacturer + set (and autograph/relic
// when the scan saw them), and its release year is not later than the copyright year (earlier is fine: late printing).
// Several fitting cards, or none, settle nothing: the year stays unconfirmed and pricing is withheld.
// Pure apart from the injected `fetchCards`; nothing here knows about a specific card or player.
import { PRODUCTS } from "../_data/checklists/index.js";
import { fitsFormat } from "./card-number.js";
import { productLineYear } from "./release-year.js";

const words = (v) => String(v ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
const code = (v) => String(v ?? "").toUpperCase().replace(/^#/, "").replace(/[^A-Z0-9]/g, "");
const GENERIC = new Set(["base", "set", "series", "card", "cards", "football", "baseball", "basketball", "hockey", "soccer", "the"]);
const AUTO = /autograph|\bauto\b|signature|\bsigs?\b|\bmarks\b|\bink\b/i;
const RELIC = /relic|memorabilia|patch|jersey|swatch/i;
// Full player name, exactly: accents, punctuation and name suffixes ignored, nothing else (no last-name-only match).
const SUFFIX = new Set(["jr", "sr", "ii", "iii", "iv", "v"]);
export function normName(v) {
  return String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/['’.]/g, "")
    .split(/[^a-z0-9]+/).filter((w) => w && !SUFFIX.has(w)).join(" ");
}

/** Latest release year a copyright year allows. Any EARLIER year is allowed too: a card (a redemption especially)
 *  can be printed years after its product year, so a later © never rules an earlier product out. */
export function latestYearAllowedByCopyright(copyrightYear) {
  const y = Number(copyrightYear);
  return Number.isInteger(y) && y > 1800 ? y : null;
}

/** Set words that must appear in the catalog record (brand and generic words removed). */
function setWords(set, brand) {
  const skip = new Set([...words(brand), ...GENERIC]);
  return words(set).filter((w) => !skip.has(w) && !/^\d+$/.test(w));
}

/**
 * Strict exact match over catalog records. Never ranks or prefers: exactly one fit, or nothing.
 * @param cards  [{ id, name, number, releaseYear, releaseName, setName, manufacturer?, attributes? }]
 * @param want   { player, number, brand, set, autograph?, memorabilia?, copyrightYear }
 */
export function exactIdentityMatch(cards, want = {}) {
  const name = normName(want.player);
  const num = code(want.number);
  const brandWords = words(want.brand);
  const needSet = setWords(want.set, want.brand);
  if (!name.includes(" ") || !num || !brandWords.length || !needSet.length) return { status: "not_enough_details", candidates: [] };
  const latest = latestYearAllowedByCopyright(want.copyrightYear);
  const fits = (Array.isArray(cards) ? cards : []).filter((c) => {
    if (!c?.id || c.variationOf || c.isParallelOnly) return false;
    // Owner safeguard 2026-12-09: exact fields only, no fuzzy matching, ranking or partial names.
    if (code(c.number) !== num) return false;                                         // card number, exactly
    if (normName(c.name) !== name) return false;                                      // full player name, exactly
    const mfr = c.manufacturer ? words(c.manufacturer) : words(c.releaseName).slice(0, brandWords.length);
    if (mfr.join(" ") !== brandWords.join(" ")) return false;                        // manufacturer, exactly
    const text = new Set(words(`${c.releaseName || ""} ${c.setName || ""}`));
    if (!needSet.every((w) => text.has(w))) return false;                             // every set word read, as whole words
    const auto = (c.attributes || []).some((a) => /^auto/i.test(String(a))) || AUTO.test(`${c.setName || ""} ${c.releaseName || ""}`);
    if (want.autograph === true && !auto) return false;
    if (want.autograph === false && auto) return false;
    const relic = RELIC.test(`${c.setName || ""}`);
    if (want.memorabilia === true && !relic) return false;
    if (want.memorabilia === false && relic) return false;
    return true;
  });
  const candidates = fits.slice(0, 8).map((c) => ({ id: c.id, year: Number(c.releaseYear) || null, release: c.releaseName || null, set: c.setName || null }));
  if (fits.length === 0) return { status: "no_match", candidates };
  if (fits.length > 1) return { status: "ambiguous", candidates };
  const year = Number(fits[0].releaseYear) || null;
  if (!year) return { status: "no_year", candidates };
  if (latest && year > latest) return { status: "copyright_conflict", candidates }; // printed before its product year: impossible
  return { status: "matched", year, card: candidates[0], candidates };
}

/**
 * Local catalog: product checklists that carry a COMPLETE per-card list for the subset the number fits.
 * Decisive only when every edition the copyright allows (year Y-1 and Y) of products whose words fit is loaded
 * with a complete list; otherwise a missing edition could hold the card (the card-08 mistake), so it defers.
 */
export function localIdentityLookup(want = {}, products = PRODUCTS) {
  const latest = latestYearAllowedByCopyright(want.copyrightYear);
  if (!latest) return { status: "no_copyright_year" };
  const brand = words(want.brand);
  const need = setWords(want.set, want.brand);
  const fitsProduct = (p) => brand.length && need.length
    && [p.brand, ...(p.brandAliases || [])].some((b) => brand.every((w) => words(b).includes(w)))
    && need.every((w) => words(`${p.product} ${p.label}`).includes(w));
  // Every registered edition up to the © year must carry a complete list, and at least the © year and the year
  // before must be registered. An older edition missing from the registry is still a risk, noted for review.
  const editions = products.filter((p) => fitsProduct(p) && p.year <= latest);
  const withList = editions.filter((p) => p.subsets.some((s) => s.cardsComplete === true && Array.isArray(s.cards)
    && fitsFormat(want.number, s.numberFormats)));
  const years = new Set(editions.map((p) => p.year));
  if (!editions.length || withList.length < editions.length || !years.has(latest) || !years.has(latest - 1)) {
    return { status: "no_complete_local_list", editions: editions.map((p) => p.id) };
  }
  const cards = withList.flatMap((p) => p.subsets.filter((s) => s.cardsComplete === true && fitsFormat(want.number, s.numberFormats))
    .flatMap((s) => s.cards.map((c) => ({ id: `${p.id}/${s.id}/${c.number}`, name: c.player, number: c.number, releaseYear: p.year,
      releaseName: `${p.brand} ${p.product}`, setName: s.label, manufacturer: p.brand, attributes: s.auto ? ["auto"] : [] }))));
  const r = exactIdentityMatch(cards, want);
  return { ...r, source: "local" };
}

/**
 * Year by PLAYER and the traits read off the card, for when the card number cannot be read (2026-12-11; reviewer
 * direction: fix product-year identification for all cards with reliable checklist evidence).
 * Decisive only when, in EVERY registered edition of the product up to the © year (and at least the © year and the
 * year before are registered), EVERY subset the card could belong to (by autograph / relic / rookie as read) carries a
 * complete published card list (tools/checklists/cardlists: exact stated count, no duplicates, numbers fit the format).
 * Then the player's full name must appear in those lists in exactly ONE edition year. A trait not read narrows nothing;
 * a subset whose trait is unknown stays a candidate. Nothing here knows about a specific card or player.
 */
export function localPlayerYearLookup(want = {}, products = PRODUCTS) {
  const latest = latestYearAllowedByCopyright(want.copyrightYear);
  if (!latest) return { status: "no_copyright_year", source: "local_checklist" };
  const name = normName(want.player);
  const brand = words(want.brand);
  const need = setWords(want.set, want.brand);
  if (!name.includes(" ") || !brand.length || !need.length) return { status: "not_enough_details", source: "local_checklist" };
  const fitsProduct = (p) => [p.brand, ...(p.brandAliases || [])].some((b) => brand.every((w) => words(b).includes(w)))
    && need.every((w) => words(`${p.product} ${p.label}`).includes(w));
  const editions = products.filter((p) => fitsProduct(p) && p.year <= latest);
  const years = new Set(editions.map((p) => p.year));
  if (!editions.length || !years.has(latest) || !years.has(latest - 1)) {
    return { status: "no_complete_local_list", source: "local_checklist", reason: `editions ${latest - 1} and ${latest} must both be registered`, editions: editions.map((p) => p.id) };
  }
  const ok = (cardSays, subsetSays) => typeof cardSays !== "boolean" || typeof subsetSays !== "boolean" || cardSays === subsetSays;
  const fits = (s) => ok(want.autograph, s.auto) && ok(want.memorabilia, s.relic) && ok(want.rookie, s.rookie);
  const candidates = editions.flatMap((p) => p.subsets.filter(fits).map((s) => ({ p, s })));
  const missing = candidates.filter(({ s }) => !(s.cardsComplete === true && Array.isArray(s.cards))).map(({ p, s }) => `${p.id}/${s.id}`);
  if (!candidates.length) return { status: "no_match", source: "local_checklist", candidates: [] };
  if (missing.length) return { status: "no_complete_local_list", source: "local_checklist", reason: "a set this card could belong to has no complete published list", missing: missing.slice(0, 12) };
  const hits = candidates.flatMap(({ p, s }) => s.cards.filter((c) => normName(c.player) === name)
    .map((c) => ({ id: `${p.id}/${s.id}/${c.number}`, year: p.year, release: `${p.brand} ${p.product}`, set: s.label, number: c.number, listSource: s.cardsSource || null })));
  const hitYears = [...new Set(hits.map((h) => h.year))];
  const searched = candidates.map(({ p, s }) => `${p.id}/${s.id}`);
  if (!hits.length) return { status: "no_match", source: "local_checklist", candidates: [], searched };
  if (hitYears.length > 1) return { status: "ambiguous", source: "local_checklist", candidates: hits.slice(0, 8), searched };
  return { status: "matched", year: hitYears[0], source: "local_checklist", card: hits[0], candidates: hits.slice(0, 8), searched };
}

// Owner-supplied product evidence (owner safeguard 2026-12-09): the printed product name on a redemption card, or
// an official manufacturer checklist that lists this exact card number. It can settle the product YEAR only; the
// player, card number and set must still be proven from the card itself before any pricing step.
export const MANUFACTURER_HOSTS = Object.freeze(["topps.com", "paniniamerica.net", "upperdeck.com", "leaftradingcards.com"]);
const officialHost = (u) => { try { const h = new URL(u).hostname.toLowerCase(); return new URL(u).protocol === "https:" && MANUFACTURER_HOSTS.some((m) => h === m || h.endsWith("." + m)); } catch { return false; } };

/**
 * @param evidence { kind: "redemption"|"manufacturer_checklist", text, sourceUrl?, cardNumber? }
 *   text: the product name exactly as printed, e.g. "2024 Topps Resurgence Football" (must start with the year).
 */
export function productEvidenceYear(evidence, want = {}) {
  if (!evidence || typeof evidence !== "object") return { status: "none" };
  const kind = evidence.kind;
  if (!["redemption", "manufacturer_checklist"].includes(kind)) return { status: "evidence_invalid", reason: "unknown kind" };
  const year = productLineYear(evidence.text);
  if (!year) return { status: "evidence_invalid", reason: "text must be the printed product name starting with its year" };
  const have = new Set(words(evidence.text));
  const brand = words(want.brand), need = setWords(want.set, want.brand);
  if (!brand.length || !need.length) return { status: "not_enough_details" };
  if (!brand.every((w) => have.has(w)) || !need.every((w) => have.has(w))) return { status: "evidence_mismatch", reason: "manufacturer or set differs from the card" };
  if (kind === "manufacturer_checklist") {
    if (!officialHost(evidence.sourceUrl)) return { status: "evidence_invalid", reason: "not an official manufacturer https page" };
    if (!code(evidence.cardNumber) || code(evidence.cardNumber) !== code(want.number)) return { status: "evidence_mismatch", reason: "checklist card number differs from the card" };
    // The server must have opened the official page and found this card on it (api/_lib/official-checklist.js).
    // pageVerified is set by the server only; any value sent by the client is removed when the request is read.
    if (evidence.pageVerified !== true) return { status: "evidence_unverified", reason: evidence.pageCheck?.reason || "the official page has not confirmed this card" };
  }
  const latest = latestYearAllowedByCopyright(want.copyrightYear);
  if (latest && year > latest) return { status: "copyright_conflict", reason: "product year later than the printed ©" };
  return { status: "matched", year, source: kind, candidates: [] };
}

/**
 * Run the lookup: owner evidence first, then local, then at most one remote query (caller supplies `fetchCards` and has already taken
 * the per-scan ID budget unit). Returns { status, year?, source, candidates }.
 */
// Duplicate-request protection for ID lookups (owner safeguard 2026-12-09): the same player + number asked twice
// (a double tap, a re-scan, two scans at once) shares one request. Per server instance; 10 minutes; successes only.
// Every request that IS sent still goes through the spending guard (api/cardsight.js call() -> requireSpend).
const ID_TTL_MS = 10 * 60 * 1000, ID_MAX = 200;
let idCache = new Map(); // key -> { at, cards } | { pending: Promise }
export function resetIdLookupCacheForTests() { idCache = new Map(); }
async function cachedCards(want, fetchCards, now = Date.now()) {
  const key = `${code(want.number)}|${normName(want.player)}`;
  const hit = idCache.get(key);
  if (hit?.pending) return { cards: await hit.pending, shared: true };
  if (hit && now - hit.at < ID_TTL_MS) return { cards: hit.cards, shared: true };
  const pending = Promise.resolve().then(() => fetchCards({ player: want.player, number: want.number }));
  idCache.set(key, { pending });
  try {
    const cards = await pending;
    if (idCache.size >= ID_MAX) idCache.delete(idCache.keys().next().value);
    idCache.set(key, { at: now, cards });
    return { cards, shared: false };
  } catch (e) { idCache.delete(key); throw e; }
}

export async function lookupReleaseYear(want, { fetchCards = null, products = PRODUCTS, evidence = null } = {}) {
  const ev = productEvidenceYear(evidence, want);
  if (ev.status === "matched" || ev.status === "copyright_conflict") return ev; // a conflict settles nothing, and is not overridden
  // No readable card number (2026-12-11): only owner evidence (above) or complete published lists by player and traits.
  // No catalog query: an exact remote match needs the card number.
  if (!code(want.number)) {
    const byPlayer = localPlayerYearLookup(want, products);
    return { ...byPlayer, ...(ev.status !== "none" ? { evidence: ev } : {}) };
  }
  const local = localIdentityLookup(want, products);
  if (local.status === "matched" || local.status === "ambiguous" || local.status === "copyright_conflict") return local;
  const note = ev.status !== "none" ? { evidence: ev } : {};
  if (typeof fetchCards !== "function") return { status: "catalog_unavailable", source: null, local: local.status, candidates: [], ...note };
  let got;
  try { got = await cachedCards(want, fetchCards); }
  catch (e) { return { status: "error", source: "cardsight", error: String(e?.message || e).slice(0, 120), local: local.status, candidates: [] }; }
  return { ...exactIdentityMatch(got.cards, want), source: "cardsight", local: local.status, reusedEarlierLookup: got.shared, ...note };
}
