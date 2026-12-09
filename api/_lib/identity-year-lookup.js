// ID-only release-year lookup (2026-12-09, owner-approved direction, TEST only).
// When every identifier except the release year is in hand and the year rests on a copyright line alone,
// ONE exact identification lookup may settle the year before any pricing step:
//   1. the local catalog first (product checklists with complete per-card lists; none are loaded yet), then
//   2. one CardSight catalog query (class V, identification only; never a pricing request).
// A match counts only when exactly ONE card fits player + card number + manufacturer + set (and autograph/relic
// when the scan saw them), and its release year is consistent with the copyright line (same year or one before).
// Several fitting cards, or none, settle nothing: the year stays unconfirmed and pricing is withheld.
// Pure apart from the injected `fetchCards`; nothing here knows about a specific card or player.
import { PRODUCTS } from "../_data/checklists/index.js";
import { fitsFormat } from "./card-number.js";

const words = (v) => String(v ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
const code = (v) => String(v ?? "").toUpperCase().replace(/^#/, "").replace(/[^A-Z0-9]/g, "");
const GENERIC = new Set(["base", "set", "series", "card", "cards", "football", "baseball", "basketball", "hockey", "soccer", "the"]);
const AUTO = /autograph|\bauto\b|signature|\bsigs?\b|\bmarks\b|\bink\b/i;
const RELIC = /relic|memorabilia|patch|jersey|swatch/i;

/** Release years a copyright year allows: the same year or the year before (a set released early in Y+1). */
export function yearsAllowedByCopyright(copyrightYear) {
  const y = Number(copyrightYear);
  return Number.isInteger(y) && y > 1800 ? [y - 1, y] : null;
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
  const last = words(want.player).pop();
  const num = code(want.number);
  const brandWords = words(want.brand);
  const needSet = setWords(want.set, want.brand);
  if (!last || !num || !brandWords.length || !needSet.length) return { status: "not_enough_details", candidates: [] };
  const allowed = yearsAllowedByCopyright(want.copyrightYear);
  const fits = (Array.isArray(cards) ? cards : []).filter((c) => {
    if (!c?.id || c.variationOf || c.isParallelOnly) return false;
    if (code(c.number) !== num || !words(c.name).includes(last)) return false;
    const text = new Set(words(`${c.manufacturer || ""} ${c.releaseName || ""} ${c.setName || ""}`));
    if (!brandWords.every((w) => text.has(w))) return false;            // manufacturer
    if (!needSet.every((w) => text.has(w))) return false;               // set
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
  if (allowed && !allowed.includes(year)) return { status: "copyright_conflict", candidates };
  return { status: "matched", year, card: candidates[0], candidates };
}

/**
 * Local catalog: product checklists that carry a COMPLETE per-card list for the subset the number fits.
 * Decisive only when every edition the copyright allows (year Y-1 and Y) of products whose words fit is loaded
 * with a complete list; otherwise a missing edition could hold the card (the card-08 mistake), so it defers.
 */
export function localIdentityLookup(want = {}, products = PRODUCTS) {
  const allowed = yearsAllowedByCopyright(want.copyrightYear);
  if (!allowed) return { status: "no_copyright_year" };
  const brand = words(want.brand);
  const need = setWords(want.set, want.brand);
  const fitsProduct = (p) => brand.length && need.length
    && [p.brand, ...(p.brandAliases || [])].some((b) => brand.every((w) => words(b).includes(w)))
    && need.every((w) => words(`${p.product} ${p.label}`).includes(w));
  const editions = products.filter((p) => fitsProduct(p) && allowed.includes(p.year));
  const withList = editions.filter((p) => p.subsets.some((s) => s.cardsComplete === true && Array.isArray(s.cards)
    && fitsFormat(want.number, s.numberFormats)));
  if (!editions.length || withList.length < allowed.length) return { status: "no_complete_local_list", editions: editions.map((p) => p.id) };
  const cards = withList.flatMap((p) => p.subsets.filter((s) => s.cardsComplete === true && fitsFormat(want.number, s.numberFormats))
    .flatMap((s) => s.cards.map((c) => ({ id: `${p.id}/${s.id}/${c.number}`, name: c.player, number: c.number, releaseYear: p.year,
      releaseName: `${p.brand} ${p.product}`, setName: s.label, manufacturer: p.brand, attributes: s.auto ? ["auto"] : [] }))));
  const r = exactIdentityMatch(cards, want);
  return { ...r, source: "local" };
}

/**
 * Run the lookup: local first, then at most one remote query (caller supplies `fetchCards` and has already taken
 * the per-scan ID budget unit). Returns { status, year?, source, candidates }.
 */
export async function lookupReleaseYear(want, { fetchCards = null, products = PRODUCTS } = {}) {
  const local = localIdentityLookup(want, products);
  if (local.status === "matched" || local.status === "ambiguous" || local.status === "copyright_conflict") return local;
  if (typeof fetchCards !== "function") return { status: "catalog_unavailable", source: null, local: local.status, candidates: [] };
  let cards;
  try { cards = await fetchCards({ player: want.player, number: want.number }); }
  catch (e) { return { status: "error", source: "cardsight", error: String(e?.message || e).slice(0, 120), local: local.status, candidates: [] }; }
  return { ...exactIdentityMatch(cards, want), source: "cardsight", local: local.status };
}
