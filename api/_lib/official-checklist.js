// Official manufacturer checklist check (owner safeguard 2026-12-09): an owner-supplied link is trusted only after the
// server itself opens that official page and finds THIS card on it: the exact card number and the player's full name
// on the same checklist line, and the product year and name on the page. Anything else is a refusal.
//
// Safety: https only; host must be an allowlisted manufacturer domain (also after every redirect); at most 2 redirects;
// 8 s timeout; at most 2 MB read; text/html, text/plain or JSON only; no cookies or credentials sent; the URL may not
// carry a user name, password or non-default port. Free public page, not a paid API; one fetch per scan (V budget).
import { MANUFACTURER_HOSTS, normName } from "./identity-year-lookup.js";
import { productLineYear } from "./release-year.js";

export const PAGE_TIMEOUT_MS = 8000;
export const PAGE_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_REDIRECTS = 2;
export const NEAR_CHARS = 160; // card number and player must sit this close together (one checklist line/row)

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

/**
 * Pure check of already-fetched page text.
 * @returns {{ listed: boolean, reason: string|null }}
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
  // Card number and full name on the same checklist line (within NEAR_CHARS, no line break between them).
  for (const m of text.matchAll(re)) {
    const from = Math.max(0, m.index - NEAR_CHARS), to = Math.min(text.length, m.index + m[0].length + NEAR_CHARS);
    const lineStart = text.lastIndexOf("\n", m.index) + 1, lineEndRaw = text.indexOf("\n", m.index);
    const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
    const windowText = text.slice(Math.max(from, lineStart), Math.min(to, lineEnd));
    if (` ${normName(windowText)} `.includes(` ${name} `)) return { listed: true, reason: null };
  }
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
    return { status: check.listed ? "listed" : "not_listed", reason: check.reason, host: current.hostname };
  }
  return { status: "fetch_failed", reason: "too many redirects", host: current.hostname };
}
