// Official manufacturer checklist check (owner safeguard 2026-12-09): an owner-supplied link is trusted only after the
// server itself opens that official page and finds THIS card on it: the exact card number and the player's full name
// in ONE checklist entry that lists no other card, and the product year and name on the page. Anything else is a refusal.
// v2 (2026-12-10, reviewer finding): the old "within 160 characters" rule accepted a player from the NEXT card when a
// page ran several cards together in one paragraph or one block of inline elements. Entries are now table rows or lines;
// an entry that also contains another card number (or is longer than a checklist entry) is ambiguous and is rejected.
//
// Safety: https only; host must be an allowlisted manufacturer domain (also after every redirect); at most 2 redirects;
// 8 s timeout; at most 2 MB read; text/html, text/plain or JSON only; no cookies or credentials sent; the URL may not
// carry a user name, password or non-default port. Free public page, not a paid API; one fetch per scan (V budget).
import { MANUFACTURER_HOSTS, normName } from "./identity-year-lookup.js";
import { productLineYear } from "./release-year.js";

export const PAGE_TIMEOUT_MS = 8000;
export const PAGE_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_REDIRECTS = 2;
export const MAX_ENTRY_CHARS = 200; // a checklist entry (one row or line) is short; anything longer is not trusted as one

export function officialUrl(u) {
  let url; try { url = new URL(u); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
  const h = url.hostname.toLowerCase();
  return MANUFACTURER_HOSTS.some((m) => h === m || h.endsWith("." + m)) ? url : null;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", "#39": "'", ndash: "-", mdash: "-", rsquo: "'" };
/** Visible page text: scripts, styles and tags removed; entities decoded; whitespace collapsed. */
export function pageText(body, contentType = "") {
  let t = String(body ?? "");
  if (/json/i.test(contentType)) { try { t = JSON.stringify(JSON.parse(t)).replace(/[{}[\]",:]/g, " "); } catch { /* keep raw */ } }
  t = t.replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?(td|th)\b[^>]*>/gi, " | ") // cells of one table row stay on one line
    .replace(/<\/?(tr|li|p|div|br|h\d|table|ul|ol|section|article)\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&(#?\w+);/g, (m, e) => ENTITIES[e.toLowerCase()] ?? (e[0] === "#" ? String.fromCharCode(Number(e.slice(1).replace(/^x/i, "0x")) || 32) : m));
  return t.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[‐-―−]/g, "-").replace(/[ \t\r\f\v]+/g, " ");
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function numberPattern(cardNumber) {
  const parts = String(cardNumber ?? "").toUpperCase().replace(/^#/, "").split(/[^A-Z0-9]+/).filter(Boolean);
  if (!parts.length) return null;
  // "RRS-BI" matches "RRS-BI", "RRS BI", "#RRS-BI" — whole token only (not "RRS-BIX" or "XRRS-BI").
  return new RegExp(`(?<![A-Za-z0-9])#?${parts.map(esc).join("[\\s-]?")}(?![A-Za-z0-9])`, "gi");
}

// Other card numbers that may sit in the same entry. Built from the wanted number's own shape, plus generic coded
// numbers, plus (for plain numeric card numbers) other stand-alone numbers that are not the product year or a print run.
function otherNumberPatterns(cardNumber, year) {
  const raw = String(cardNumber ?? "").toUpperCase().replace(/^#/, "");
  const parts = raw.split(/[^A-Z0-9]+/).filter(Boolean);
  const pats = [/(?<![A-Za-z0-9])[A-Z]{1,6}-[A-Z0-9]{1,6}(?![A-Za-z0-9])/g]; // generic codes: BCP-1, RRS-BB, X-1
  if (parts.length > 1 && /^[A-Z]+$/.test(parts[0])) pats.push(new RegExp(`(?<![A-Za-z0-9])${esc(parts[0])}[\\s-]?[A-Z0-9]{1,6}(?![A-Za-z0-9])`, "g"));
  if (/^\d+$/.test(raw)) pats.push({ numeric: true, re: /(?<![\d/#.,$])\d{1,4}(?![\d/,.%])/g, year: String(year ?? "") });
  return pats;
}
function entryHasOtherNumber(entry, targetIndex, targetLen, pats) {
  for (const p of pats) {
    const re = p.re || p;
    for (const m of entry.matchAll(new RegExp(re.source, "g"))) {
      if (m.index < targetIndex + targetLen && m.index + m[0].length > targetIndex) continue; // the wanted number itself
      if (p.numeric && m[0] === p.year) continue; // the product year printed in the entry is not another card
      return true;
    }
  }
  return false;
}

/**
 * Pure check of already-fetched page text (see pageText: table rows and block elements become lines).
 * @returns {{ listed: boolean, reason: string|null, layout?: "ambiguous" }}
 */
export function pageListsCard(text, { cardNumber, player, productText }) {
  const re = numberPattern(cardNumber);
  const name = normName(player);
  if (!re || !name.includes(" ")) return { listed: false, reason: "card number and full player name are required" };
  const year = productLineYear(productText);
  const productWords = String(productText ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^\d+$/.test(w));
  const flat = normName(text); // same normalisation as the name, for the page-wide product check
  if (!year || !new RegExp(`(?<![0-9])${year}(?![0-9])`).test(text)) return { listed: false, reason: `product year ${year ?? "?"} not on the page` };
  if (!productWords.every((w) => flat.split(" ").includes(w))) return { listed: false, reason: "product name not on the page" };
  const pats = otherNumberPatterns(cardNumber, year);
  const hasName = (entry) => ` ${normName(entry)} `.includes(` ${name} `);
  let sawNumber = false, ambiguousWithName = false;
  for (const line of String(text).split("\n")) {
    const entry = line.trim();
    const hits = [...entry.matchAll(new RegExp(re.source, "gi"))];
    if (!hits.length) continue;
    sawNumber = true;
    const ambiguous = hits.length > 1 || entry.length > MAX_ENTRY_CHARS || entryHasOtherNumber(entry, hits[0].index, hits[0][0].length, pats);
    if (!ambiguous && hasName(entry)) return { listed: true, reason: null };
    if (ambiguous && hasName(entry)) ambiguousWithName = true;
  }
  if (ambiguousWithName) return { listed: false, layout: "ambiguous",
    reason: "the page lists this card number and player only inside an entry that also lists other cards, so they cannot be tied together" };
  if (!sawNumber) return { listed: false, reason: "this card number is not on the page" };
  return { listed: false, reason: "this card number and player are not listed together on the page" };
}

/**
 * Fetch the official page and check it. fetchImpl is injectable for offline tests.
 * @returns {{ status: "listed"|"not_listed"|"not_official"|"fetch_failed"|"too_large"|"bad_type", reason, host }}
 */
export async function verifyOfficialListing({ url, cardNumber, player, productText }, { fetchImpl = globalThis.fetch } = {}) {
  let current = officialUrl(url);
  if (!current) return { status: "not_official", reason: "not an https page on an official manufacturer domain", host: null };
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await fetchImpl(current.href, { method: "GET", redirect: "manual", credentials: "omit",
        headers: { Accept: "text/html,text/plain,application/json" }, signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    } catch (e) { return { status: "fetch_failed", reason: "page could not be opened", host: current.hostname }; }
    if (res.status >= 300 && res.status < 400) {
      const next = officialUrl(new URL(res.headers.get("location") || "", current).href);
      if (!next) return { status: "not_official", reason: "page redirects away from the manufacturer's site", host: current.hostname };
      current = next; continue;
    }
    if (!res.ok) return { status: "fetch_failed", reason: `page answered ${res.status}`, host: current.hostname };
    const type = String(res.headers.get("content-type") || "");
    if (!/text\/html|text\/plain|application\/(ld\+)?json/i.test(type)) return { status: "bad_type", reason: "not a web page", host: current.hostname };
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > PAGE_MAX_BYTES) return { status: "too_large", reason: "page too large", host: current.hostname };
    let body = "";
    try {
      const reader = res.body?.getReader?.();
      if (reader) {
        const dec = new TextDecoder(); let total = 0;
        for (;;) { const { done, value } = await reader.read(); if (done) break; total += value.length;
          if (total > PAGE_MAX_BYTES) { await reader.cancel().catch(() => {}); return { status: "too_large", reason: "page too large", host: current.hostname }; }
          body += dec.decode(value, { stream: true }); }
      } else { body = await res.text(); if (body.length > PAGE_MAX_BYTES) return { status: "too_large", reason: "page too large", host: current.hostname }; }
    } catch { return { status: "fetch_failed", reason: "page could not be read", host: current.hostname }; }
    const check = pageListsCard(pageText(body, type), { cardNumber, player, productText });
    return { status: check.listed ? "listed" : check.layout === "ambiguous" ? "ambiguous_layout" : "not_listed", reason: check.reason, host: current.hostname };
  }
  return { status: "fetch_failed", reason: "too many redirects", host: current.hostname };
}
