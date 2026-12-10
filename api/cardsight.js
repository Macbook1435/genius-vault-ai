// Server-side CardSight AI helper. The API key is read from process.env only and never returned to the browser.
const BASE = "https://api.cardsight.ai";

import { eligibleAuction, saleKey, exactTitleMatch, summarizeSales } from "./_lib/sold-records.js";
import { CARDSIGHT_TIMEOUT_MS } from "./_lib/scan-timing.js";
import { requireSpend } from "./_lib/spend-guard.js";

function key() { return process.env.CARDSIGHT_API_KEY || ""; }
export function cardsightConfigured() { return Boolean(key()); }

// Every request to CardSight counts against the plan (750/month on the free plan), retries included.
// takeCardsightCalls() returns the calls made since the last take and resets the count.
let callCount = 0;
export function takeCardsightCalls() { const n = callCount; callCount = 0; return n; }

async function call(path, options = {}, attempt = 0) {
  // Spending guard (2026-12-08): every attempt, retries included, takes a per-scan unit and a daily unit first,
  // or it is not sent. Price lookups (/v1/pricing) and catalog/identify requests have separate per-scan caps.
  await requireSpend("cardsight", String(path).startsWith("/v1/pricing") ? "A:cardsight-price" : "A:cardsight-verify");
  callCount += 1;
  const response = await fetch(BASE + path, { ...options, headers: { "X-API-Key": key(), ...(options.headers || {}) },
    signal: AbortSignal.timeout(CARDSIGHT_TIMEOUT_MS) });
  // Rate limited: wait briefly and retry (twice at most). Each retry takes its own units (above).
  if (response.status === 429 && attempt < 2) {
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    return call(path, options, attempt + 1);
  }
  const text = await response.text();
  let body = null; try { body = JSON.parse(text); } catch { body = null; }
  if (!response.ok) { const err = new Error(`CardSight ${response.status}: ${body?.error?.message || body?.message || body?.error || "request failed"}`); err.status = response.status; throw err; }
  return body;
}

export async function cardsightHealth() { return call("/health/auth"); }

// Identify the card in an uploaded image buffer. Returns the best detection or null.
export async function cardsightIdentify(buffer, mimetype) {
  const form = new FormData();
  form.append("image", new Blob([buffer], { type: mimetype || "image/jpeg" }), "card.jpg");
  const body = await call("/v1/identify/card", { method: "POST", body: form });
  const detections = Array.isArray(body?.detections) ? body.detections : [];
  return { requestId: body?.requestId || null, detection: detections[0] || null, count: detections.length };
}

const RANK = { High: 3, Medium: 2, Low: 1 };

// Photo suggestions are candidates, never independent catalog verification.
export function resolveParallel(card) {
  const list = Array.isArray(card?.parallelSuggestions) ? card.parallelSuggestions : [];
  if (!list.length) return { status: "none_detected", parallel: null, candidates: [] };
  const high = list.filter(p => p.confidence === "High");
  if (list.length === 1 && high.length === 1) return { status: "suggested", parallel: high[0], candidates: [{ id: high[0].id, name: high[0].name, confidence: high[0].confidence, numberedTo: high[0].numberedTo || null }] };
  return { status: "uncertain", parallel: null,
    candidates: list.slice(0, 5).map(p => ({ id: p.id, name: p.name, confidence: p.confidence || "not assessed", numberedTo: p.numberedTo || null })) };
}

function median(values) { const s = [...values].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

// Completed AUCTION sales only (CardSight "bid" side). Buy It Now asks are excluded because they are not proof of a sale.
async function pricingRecords(cardId, parallelId, gradeId, period = "6m") {
  const qs = new URLSearchParams({ listing_type: "auction", period, limit: "500", grade_id: gradeId });
  if (parallelId !== undefined) qs.set("parallel_id", parallelId); // undefined = every variant
  const body = await call(`/v1/pricing/${encodeURIComponent(cardId)}?${qs}`);
  const groups = gradeId === "null" ? [body?.raw] : (body?.graded || []).flatMap(c => (c.grades || []).filter(g => g.grade_id === gradeId));
  return { body, records: groups.flatMap(g => g?.records || [])
    .filter(eligibleAuction) };
}

// CardSight does not always tag which parallel sold, so each sale is also sorted by its listing title.
// Pass `parallels` (the card's catalog parallel list) to turn this on.
// Newest auction window first; widen to 1 year, then all time, when fewer than 3 sales match (thin markets like low-numbered autos).
export async function cardsightSoldComps(cardId, opts = {}) {
  let out = null;
  const ctx = { records: new Map(), warnings: [] };
  for (const period of ["6m", "1y", "all"]) {
    out = await soldCompsFor(cardId, { ...opts, period }, ctx);
    ctx.warnings.push(...(out.warnings || []));
    for (const r of out.items) ctx.records.set(saleKey(r), r);
    if (out.count >= 3) break;
  }
  // Title search finds auctions that were not linked to this catalog card at all.
  // Search a recent window separately because the provider ranks title results by relevance.
  const card = ctx.card;
  const parallel = (opts.parallels || []).find(p => p.id === opts.parallelId);
  const query = [card?.name, card?.set?.year, card?.set?.release, card?.number && `#${card.number}`,
    parallel?.name, parallel?.numberedTo && `/${parallel.numberedTo}`, opts.cardIsAuto ? "auto" : ""].filter(Boolean).join(" ").slice(0, 300);
  const warnings = [...ctx.warnings];
  const found = [];
  if ((!opts.gradeId || opts.gradeId === "null") && card?.name && card?.number && card?.set?.year && card?.set?.release) {
    const responses = await Promise.allSettled(["30d", "6m"].map(async period => {
      const qs = new URLSearchParams({ q: query, period, listing_type: "auction", limit: "500" });
      return call(`/v1/pricing/search?${qs}`);
    }));
    for (const result of responses) {
      if (result.status !== "fulfilled") { warnings.push("Additional title search unavailable; catalog results only for that window."); continue; }
      const results = result.value?.results || [];
      if (results.length >= 500) warnings.push("Title-search result limit reached; additional records may be missing.");
      found.push(...results.filter(r => eligibleAuction(r) && !r.grade && exactTitleMatch(r, card)
        && (ctx.cardIsAuto ? /\bauto(graph)?s?\b|\bsigned\b|signature/i.test(r.title || "") : true)
        && saleBucket({ ...r, parallel_id: null }, opts.parallels, { raw: opts.gradeId !== undefined ? opts.gradeId === "null" : true, cardIsAuto: ctx.cardIsAuto }) === (opts.parallelId || "null")));
    }
  }
  const summary = summarizeSales([...ctx.records.values(), ...found]);
  return { ...out, ...summary, fetchedAt: new Date().toISOString(), latestSaleDate: summary.items[0]?.date || null,
    coverage: "partial", warnings: [...new Set(warnings)],
    coverageNote: "Partial CardSight auction sample, not the complete market. Buy It Now and unknown accepted-offer amounts are excluded. Shipping and tax are excluded." };
}

// CardSight often files autograph sales under the regular (non-auto) card with the same number.
// For an auto card, find those sibling cards so their "Auto" titled sales can be counted.
async function autoSiblings(cardId, card) {
  const last = words(card?.name).pop();
  if (!last || !card?.number) return [];
  const qs = new URLSearchParams({ name: last, number: String(card.number), take: "50" });
  if (card.set?.year) qs.set("year", String(card.set.year));
  const body = await call(`/v1/catalog/cards?${qs}`).catch(() => null);
  return (body?.cards || []).filter((c) => c?.id && c.id !== cardId && !isAutoCard(c)
    && String(c.number) === String(card.number) && words(c.name).join(" ") === words(card.name).join(" ")
    && (!card.set?.release || String(c.releaseName || "") === String(card.set.release))).map((c) => c.id);
}

// Sibling sales have no trustworthy tag for this card: they count only when the title is clear.
export function siblingAutoBucket(record, parallels, { raw = true } = {}) {
  const title = String(record?.title || "");
  if (!/\bauto(graph)?s?\b|\bsigned\b|signature/i.test(title)) return "skip";
  const b = saleBucket({ ...record, parallel_id: null }, parallels, { cardIsAuto: true, raw });
  if (b !== "null") return b;
  // Base only when no parallel word (color/finish) shows up in the title at all.
  const tws = stemSet(titleWords(title));
  const anyWord = (parallels || []).some((p) => distinctWords(p.name).filter((w) => w !== "autographs" && !FINISH_WORDS.has(stem(w))).some((w) => tws.has(stem(w))));
  if (anyWord || /\/\s*\d+\b/.test(title)) return "skip";
  return "null";
}

async function soldCompsFor(cardId, { parallelId = "null", gradeId = "null", parallels = null, cardIsAuto: knownAuto = null, period = "6m" } = {}, ctx = {}) {
  const tagged = await pricingRecords(cardId, parallelId, gradeId, period);
  let body = tagged.body;
  ctx.card = body?.card || ctx.card;
  const cardIsAuto = typeof knownAuto === "boolean" ? knownAuto
    : isAutoCard({ setName: `${body?.card?.release || ""} ${body?.card?.set || ""}`, attributes: body?.card?.attributes || [] });
  ctx.cardIsAuto = cardIsAuto;
  let records;
  const autoTitled = []; // sales filed under this non-auto card whose titles say auto (CardSight mis-files)
  let considered = tagged.records.length;
  if (Array.isArray(parallels) && parallels.length) {
    // For a parallel, also look through the untagged sales for titles that name it.
    const extra = parallelId !== "null" ? (await pricingRecords(cardId, undefined, gradeId, period).catch(() => ({ records: [] }))).records : [];
    const seen = new Set();
    considered += extra.length;
    let fromSiblings = [];
    if (cardIsAuto) {
      if (!ctx.siblings) ctx.siblings = await autoSiblings(cardId, body?.card).catch(() => []);
      const wantName = parallelId !== "null" ? (parallels.find((p) => p.id === parallelId)?.name || "").toLowerCase() : null;
      for (const sib of ctx.siblings.slice(0, 3)) {
        // Same-named parallel on the regular card (e.g. its Aqua Surge) holds most of these sales; base auto sales sit under its base.
        if (!ctx.sibPar) ctx.sibPar = {};
        if (!(sib in ctx.sibPar)) {
          const list = wantName ? await cardsightCardParallels(sib).catch(() => []) : [];
          ctx.sibPar[sib] = wantName ? (list.find((p) => String(p.name || "").toLowerCase() === wantName)?.id || null) : "null";
        }
        const rs = [];
        if (ctx.sibPar[sib]) rs.push(...(await pricingRecords(sib, ctx.sibPar[sib], gradeId, period).catch(() => ({ records: [] }))).records);
        rs.push(...(await pricingRecords(sib, undefined, gradeId, period).catch(() => ({ records: [] }))).records);
        considered += rs.length;
        fromSiblings.push(...rs.filter((r) => siblingAutoBucket(r, parallels, { raw: gradeId === "null" }) === parallelId));
      }
    }
    records = [...tagged.records, ...extra].filter((r) => {
      const k = saleKey(r);
      if (seen.has(k)) return false; seen.add(k);
      const b = saleBucket(r, parallels, { raw: gradeId === "null", cardIsAuto });
      if (!cardIsAuto && b === "skip" && /\bauto(graph)?s?\b|signature/i.test(r.title || "")) autoTitled.push(r);
      return b === parallelId;
    });
    for (const r of fromSiblings) {
      const k = saleKey(r);
      if (!seen.has(k)) { seen.add(k); records.push(r); }
    }
  } else {
    records = tagged.records.filter(r => parallelId === "null" ? !r.parallel_id : r.parallel_id === parallelId);
  }
  records.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  const prices = records.map(r => r.price);
  return {
    ...summarizeSales(records), warnings: Array.isArray(body?.messages) ? body.messages.map(m => typeof m === "string" ? m : m.message || "Provider coverage warning") : [],
    source: "cardsight_completed_auctions", currency: "USD", count: records.length, considered, period,
    autoTitled: autoTitled.map(r => ({ title: r.title || null, price: r.price, date: r.date || null, url: r.url, parallel: r.parallel_name || null })),
    min: prices.length ? Math.min(...prices) : null, max: prices.length ? Math.max(...prices) : null,
    median: prices.length ? Math.round(median(prices) * 100) / 100 : null,
    // card_id / parallel_id are kept (when the provider sends them) so the exact-record filter can check them.
    items: records.map(r => ({ title: r.title || null, price: r.price, date: r.date || null, source: r.source || null, listing_type: r.listing_type || "auction", url: r.url, image: r.image_url || null,
      card_id: r.card_id ?? null, parallel_id: r.parallel_id ?? null })),
    catalogCard: body?.card ? { name: body.card.name, number: body.card.number, set: body.card.set, parallel: body.card.parallel || null } : null
  };
}

// ---- Sorting a sale by its listing title ----
const SUBSET_WORDS = new Set(["rated", "rookie", "rookies", "rc", "parallel", "base", "set"]);
const titleWords = (t) => new Set(String(t || "").toLowerCase().replace(/\bauto(graph)?s?\b/g, "autographs").replace(/\bdie[\s-]*cuts?\b/g, "die cut").split(/[^a-z0-9]+/).filter(Boolean));
// Plural catalog names ("Refractors") must match singular titles ("Refractor").
const stem = (w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const stemSet = (set) => new Set([...set].map(stem));
const distinctWords = (name) => words(name).filter((w) => !SUBSET_WORDS.has(w)).map((w) => (/^auto(graph)?s?$/.test(w) ? "autographs" : w));

// Which bucket a sale belongs to: a parallel id, "null" (base), or "skip" (graded in raw comps, autograph mismatch, unclear).
export function saleBucket(record, parallels, { raw = true, cardIsAuto = false } = {}) {
  const title = String(record?.title || "");
  if (raw && /\b(psa|bgs|sgc|cgc|csg|hga|tag)\s*-?\s*(\d{1,2}(\.5)?|auth)/i.test(title)) return "skip";
  const tw = titleWords(title);
  const tws = stemSet(tw);
  const hits = [];
  for (const p of parallels || []) {
    const dw = distinctWords(p.name).filter((w) => !(cardIsAuto && w === "autographs"));
    if (!dw.length || !dw.every((w) => tws.has(stem(w)))) continue;
    if (p.numberedTo && !new RegExp(`/\\s*${Number(p.numberedTo)}\\b`).test(title)) continue;
    hits.push({ id: p.id, size: dw.length + (p.numberedTo ? 1 : 0) });
  }
  // On a non-auto card, an "Auto" title is a different card (unless it names an autograph parallel). On an auto card it is expected.
  if (!cardIsAuto && tw.has("autographs") && !hits.some((h) => distinctWords((parallels || []).find((p) => p.id === h.id)?.name).includes("autographs"))) return "skip";
  if (!hits.length) return record?.parallel_id || "null";
  const best = Math.max(...hits.map((h) => h.size));
  const top = hits.filter((h) => h.size === best);
  return top.length === 1 ? top[0].id : "skip";
}

// ---- Lookup by verified details (fallback when the photo match is a different card) ----
const code = (v) => String(v ?? "").toUpperCase().replace(/^#/, "").replace(/[^A-Z0-9]/g, "");
const words = (v) => String(v ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);

// Pick the one catalog card that fits the verified player + card number + year (+ set words when given).
// Returns { status: "matched", card } only when exactly one base card fits; otherwise no match (no guessing).
const AUTO_WORDS = /autograph|\bauto\b|signature|\bsigs?\b|\bmarks\b|\bink\b/i;
export const isAutoCard = (c) => (c.attributes || []).some((a) => /^auto/i.test(String(a))) || AUTO_WORDS.test(`${c.setName || ""}`);
export const isRelicCard = (c) => /relic|memorabilia|patch|jersey|swatch/i.test(`${c.setName || ""}`);

export function pickCatalogCard(cards, { player, number, year, set, brand, autograph, memorabilia } = {}) {
  const last = words(player).pop();
  const num = code(number);
  if (!last || !num) return { status: "not_enough_details", card: null, count: 0 };
  let fits = (Array.isArray(cards) ? cards : []).filter((c) => c && c.id
    && code(c.number) === num
    && words(c.name).includes(last)
    && (!year || !c.releaseYear || String(c.releaseYear).startsWith(String(year)))
    && !c.variationOf && !c.isParallelOnly);
  // Autograph / relic must agree with what the scan saw (only when the scan said yes or no).
  if (autograph === true) {
    // Some all-autograph products (e.g. "Topps Signature Class") name the
    // autograph in the release, with a plain "Base Set" and no AUTO attribute.
    // Use the release name only when no card qualifies by set or attribute.
    const strict = fits.filter(isAutoCard);
    fits = strict.length ? strict : fits.filter((c) => AUTO_WORDS.test(`${c.releaseName || ""}`));
  }
  if (autograph === false) fits = fits.filter((c) => !isAutoCard(c));
  if (memorabilia === true) fits = fits.filter(isRelicCard);
  if (memorabilia === false) fits = fits.filter((c) => !isRelicCard(c));
  if (fits.length > 1) {
    // Narrow with the set words we read (e.g. "Update"), ignoring the brand name and generic words.
    const skip = new Set([...words(brand), "base", "set", "series", "card", "cards"]);
    const want = words(set).filter((w) => !skip.has(w) && !/^\d+$/.test(w));
    if (want.length) {
      const narrowed = fits.filter((c) => { const have = new Set(words(`${c.releaseName || ""} ${c.setName || ""}`)); return want.every((w) => have.has(w)); });
      if (narrowed.length) fits = narrowed;
      else {
        // Scan set text rarely matches word for word ("Chrome Football Rookie Autographs" vs
        // "Topps Chrome / Rookies Autographs"). Prefer the one version with no qualifier words the
        // scan never read (e.g. "Sapphire"), and only when it shares a word with the scan.
        const stem = (w) => w.replace(/s$/, "");
        const wantStems = new Set(want.map(stem));
        const scored = fits.map((c) => {
          const have = [...new Set(words(`${c.releaseName || ""} ${c.setName || ""}`).filter((w) => !skip.has(w) && !/^\d+$/.test(w)).map(stem))];
          return { c, extra: have.filter((w) => !wantStems.has(w)).length, shared: have.filter((w) => wantStems.has(w)).length };
        });
        const best = Math.min(...scored.map((x) => x.extra));
        const fewest = scored.filter((x) => x.extra === best);
        const most = Math.max(...fewest.map((x) => x.shared));
        const top = fewest.filter((x) => x.shared === most);
        if (top.length === 1 && top[0].shared > 0) fits = [top[0].c];
      }
    }
  }
  if (fits.length === 1) return { status: "matched", card: fits[0], count: 1 };
  const candidates = fits.slice(0, 10).map((c) => ({ id: c.id, name: c.name, number: c.number, release: c.releaseName || null, set: c.setName || null,
    year: c.releaseYear || null, attributes: c.attributes || [], description: c.description || null }));
  return { status: fits.length ? "ambiguous" : "no_match", card: null, count: fits.length, candidates };
}

// ID-only query (release-year lookup): the raw catalog rows for last name + card number, no year filter.
// The caller decides with a strict exact match (api/_lib/identity-year-lookup.js); nothing is picked here.
export async function cardsightCatalogCards({ player, number } = {}) {
  const last = words(player).pop();
  if (!last || !code(number)) return [];
  const qs = new URLSearchParams({ name: last, number: String(number).replace(/^#/, ""), take: "50" });
  const body = await call(`/v1/catalog/cards?${qs}`);
  return Array.isArray(body?.cards) ? body.cards : [];
}

export async function cardsightFindByDetails(details) {
  const last = words(details?.player).pop();
  if (!last || !code(details?.number)) return { status: "not_enough_details", card: null, count: 0 };
  const qs = new URLSearchParams({ name: last, number: String(details.number).replace(/^#/, ""), take: "50" });
  if (details.year) qs.set("year", String(details.year));
  const body = await call(`/v1/catalog/cards?${qs}`);
  const out = pickCatalogCard(body?.cards, details);
  if (out.status !== "matched") {
    // Diagnostic: what the catalog actually returned, so misses can be traced (no secrets, catalog text only).
    const cards = Array.isArray(body?.cards) ? body.cards : [];
    out.apiCount = cards.length;
    out.apiSample = cards.slice(0, 8).map((c) => [c.releaseYear, c.releaseName, c.setName, c.number, c.name].join(" | "));
  }
  return out;
}

// ---- Parallel comps: map the confirmed parallel name to CardSight's parallel for this card ----
const FINISH_WORDS = new Set(["refractor", "prizm", "parallel", "foil"]);
// Ignore subset words ("Rated Rookie Blue Glitter" = "Blue Glitter"); keep finish words like Refractor/Prizm.
const wordSet = (v) => new Set(words(v).filter((w) => !["parallel", "rated", "rookie", "rookies", "rc"].includes(w)));
const sameSet = (a, b) => a.size === b.size && [...a].every((w) => b.has(w));

// Exactly one CardSight parallel must fit (same words, same print run when known); otherwise no match.
export function pickParallel(parallels, { name, numberedTo, cardId, unnumbered = false } = {}) {
  const want = wordSet(name);
  if (!want.size) return { status: "no_name", parallel: null };
  const list = (Array.isArray(parallels) ? parallels : []).filter((p) => p && p.id && p.name
    && (!p.isPartial || !Array.isArray(p.cards) || !cardId || p.cards.includes(cardId))
    && (!numberedTo || !p.numberedTo || Number(p.numberedTo) === Number(numberedTo))
    && !(unnumbered && p.numberedTo));
  let fits = list.filter((p) => sameSet(wordSet(p.name), want));
  if (!fits.length) {
    // Allow only a dropped finish word (e.g. "Blue Refractor" vs "Blue"), never a different color or name.
    const core = (s) => new Set([...s].filter((w) => !FINISH_WORDS.has(w)));
    const wantCore = core(want);
    if (wantCore.size) fits = list.filter((p) => sameSet(core(wordSet(p.name)), wantCore));
  }
  if (fits.length === 1) return { status: "matched", parallel: fits[0] };
  return { status: fits.length ? "ambiguous" : "not_in_catalog", parallel: null,
    candidates: fits.slice(0, 5).map((p) => p.name) };
}

// Decide which comps are allowed for the parallel: base, one confirmed parallel, or none.
export function parallelCompsPlan({ parallel, fieldStatus, pidStatus, pidStatuses } = {}) {
  const name = String(parallel ?? "").trim();
  const hasName = name && !/^(base|null|none|unknown)$/i.test(name);
  if (hasName) {
    return fieldStatus === "confirmed" ? { mode: "parallel", name }
      : { mode: "blocked", reason: `Parallel "${name}" is not confirmed, so sold prices are not shown (base-card prices would be misleading).` };
  }
  // Every verification step must agree the parallel is settled (any one saying "maybe" blocks comps).
  const statuses = [pidStatus, ...(pidStatuses || [])].filter(Boolean);
  if (statuses.some((st) => ["ambiguous", "probable", "no_match"].includes(st))) {
    return { mode: "blocked", reason: "The parallel is not settled, so sold prices are not shown." };
  }
  return { mode: "base" };
}

// Unnumbered colorless shiny parallels (Holo, Refractor, Silver Prizm...) look almost the same as a shiny base card in photos.
const BASE_LOOKALIKE = /^(silver\s+)?(holo|refractor|prizm|chrome|silver)(\s+(prizm|refractor|holo))?$/i;
export function baseLookalikes(parallels) {
  return (Array.isArray(parallels) ? parallels : [])
    .filter((p) => p && p.name && !p.numberedTo && BASE_LOOKALIKE.test(String(p.name).trim()))
    .map((p) => p.name);
}

// Options for the "pick the parallel" menu: Base first, then every catalog parallel for this card.
export function parallelOptions(parallels, cardId) {
  const list = (Array.isArray(parallels) ? parallels : [])
    .filter((p) => p && p.id && p.name && (!p.isPartial || !Array.isArray(p.cards) || !cardId || p.cards.includes(cardId)))
    .map((p) => ({ id: p.id, name: p.name, numberedTo: p.numberedTo || null }))
    .sort((a, b) => (a.numberedTo || 1e9) === (b.numberedTo || 1e9) ? a.name.localeCompare(b.name) : (b.numberedTo || 1e9) - (a.numberedTo || 1e9));
  return [{ id: "null", name: "Base", numberedTo: null }, ...list];
}

// Map short names from the scan ("Blue Glitter") to the catalog's names ("Rated Rookie Blue Glitter").
// A catalog name fits when it contains every word of the short name; numbered ones are skipped on unnumbered cards.
export function suggestOptionIds(options, names, { unnumbered = false } = {}) {
  const ids = [];
  for (const n of names || []) {
    const want = wordSet(n);
    if (!want.size) continue;
    if (/^base$/i.test(String(n).trim())) { ids.push("null"); continue; }
    const fits = (options || []).filter((o) => o.id !== "null" && !(unnumbered && o.numberedTo)
      && [...want].every((w) => wordSet(o.name).has(w)));
    // Prefer an exact-name fit; otherwise take all fits only when there are few (a vague word like "Blue" fits too many).
    const exact = fits.filter((o) => sameSet(wordSet(o.name), want));
    for (const o of exact.length ? exact : fits.length <= 3 ? fits : []) ids.push(o.id);
  }
  return [...new Set(ids)];
}

export async function cardsightCardInfo(cardId) {
  const body = await call(`/v1/catalog/cards/${encodeURIComponent(cardId)}`);
  return { parallels: Array.isArray(body?.parallels) ? body.parallels : [],
    isAuto: isAutoCard({ setName: `${body?.releaseName || ""} ${body?.setName || ""}`, attributes: body?.attributes || [] }),
    isRelic: isRelicCard({ setName: `${body?.setName || ""}` }) };
}

export async function cardsightCardParallels(cardId) {
  return (await cardsightCardInfo(cardId)).parallels;
}

export function confidenceRank(c) { return RANK[c] || 0; }

export default function handler(req, res) { return res.status(404).end(); }
