// Release-year rule (2026-12-09, Bucky Irving card 08: 2024 Topps Resurgence printed "© 2025").
// A copyright line is NEVER proof of the release year: a product released in January-May of year Y+1 carries
// "© Y+1" while being the year-Y set. So a © year may only rule products OUT (consistency), never confirm one.
// The release year is confirmed only by:
//   1. a printed product line that names the year ("2023 PANINI - FLAWLESS FOOTBALL"), or
//   2. an accepted exact catalog match.
// Nothing here knows about any specific card, player or product.

const YEAR = /\b(19|20)\d\d\b/;

/** Year named by a printed product line ("2023 PANINI - FLAWLESS FOOTBALL"); null for a © line or a bare year. */
export function productLineYear(text) {
  const t = String(text ?? "").trim();
  // A © line copied without its symbol ("2025 The Topps Company, Inc.") is still a copyright line.
  if (!t || /©|\(c\)|copyright|company|\binc\b|\bllc\b|rights reserved|trademark|licen[cs]e|®|™/i.test(t)) return null;
  // Must start with the year and be followed by product words, not just a number or date.
  const m = t.match(/^((?:19|20)\d\d)(?:-\d{2})?\s+[A-Za-z]{2,}/);
  return m ? Number(m[1]) : null;
}

/**
 * Settle the product-line year from independent reads.
 * @returns {{ year: number|null, status: "agreed"|"single_read"|"disagree"|"none", reads: number[] }}
 * One read is enough only because it must also fit the copyright line (checked by the caller); reads that
 * disagree confirm nothing.
 */
export function resolveProductLineYear(texts) {
  const reads = (texts || []).map(productLineYear).filter(Boolean);
  if (!reads.length) return { year: null, status: "none", reads };
  const distinct = [...new Set(reads)];
  if (distinct.length > 1) return { year: null, status: "disagree", reads };
  return { year: distinct[0], status: reads.length > 1 ? "agreed" : "single_read", reads };
}

/** A copyright year fits a release year when it is the same year or the next one. */
export function copyrightFits(releaseYear, copyrightYear) {
  if (!releaseYear || !copyrightYear) return true;
  return copyrightYear === releaseYear || copyrightYear === releaseYear + 1;
}

export const COPYRIGHT_ONLY_NOTE = "Read from the copyright line only; the release year is not confirmed (a set released early in a year carries that year's ©, so the card can be from the year before).";

export const yearIn = (v) => { const m = String(v ?? "").match(YEAR); return m ? Number(m[0]) : null; };
