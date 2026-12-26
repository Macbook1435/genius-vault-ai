import { reserveScan, releaseScan, scanAccess, subscriptionsEnabled } from "./_lib/subscriptions.js";
import formidable from "formidable";
import { randomUUID } from "node:crypto";
import fs from "fs";
import OpenAI from "openai";
import { cardsightConfigured, cardsightIdentify, resolveParallel, cardsightSoldComps, cardsightFindByDetails,
  cardsightCardInfo, pickParallel, parallelCompsPlan, baseLookalikes, parallelOptions, suggestOptionIds,
  isAutoCard, isRelicCard, takeCardsightCalls, cardsightCatalogCards } from "./cardsight.js";
import { lookupReleaseYear, productEvidenceYear, MANUFACTURER_HOSTS } from "./_lib/identity-year-lookup.js";
import { buildFieldVerification, buildMarket, integrationStatus } from "./_lib/verification.js";
import { promptExamples } from "./_lib/prompt-examples.js";
import { runPipelineV2, pipelineV2Mode, v2Extras } from "./_lib/pipeline-v2.js";
import { visionModels, assertAllowedModel, ALLOWED_VISION_MODELS, refusalReason, requestParams } from "./_lib/ai-models.js";
import { writeScanLog, countApiCalls } from "./_lib/scan-log.js";
import { worstCaseMicroUsd, actualMicroUsd } from "./_lib/openai-cost.js";
import { cardApiConfigured, fetchCardApiSales } from "./_lib/cardapi-sales.js";
import { clearStampSide, diagSerial, diagSide, readSerialFromPhotos, serialValue } from "./_lib/serial-photo.js";
import { readCopyrightCloseup } from "./_lib/copyright-closeup.js";
import { ebayConfigured, ebaySearch } from "./ebay-browse.js";
// Pricing safety v3: one gate, eligibility before any request, per-scan caps, exact records, final backstop.
import { localPricingChecks, pricingEligibility } from "./_lib/pricing-eligibility.js";
import { requestExactSales } from "./_lib/exact-pricing-gate.js";
import { createScanBudget, takeDailyPricing, dailyPricingStore, DAILY_PRICING_LIMIT } from "./_lib/request-budget.js";
import { exactCardsightRecords, exactCardApiRecords } from "./_lib/exact-sold-records.js";
import { reconcileScanResponse } from "./_lib/scan-response-policy.js";
import { summarizeSales } from "./_lib/sold-records.js";
import { PARALLEL_CHECKLISTS } from "./_data/parallel-checklists.js";
import { scannerChecklistReference } from "./_lib/checklist-registry.js";
import { describeMemorabiliaEvidence } from "./_lib/memorabilia-evidence.js";
import { requireSpend, createSpendGuard, runWithSpendGuard, currentSpendGuard, setDefaultCounterFactory } from "./_lib/spend-guard.js";
import { counterFromEnv } from "./_lib/spend-counter-pg.js";
import { scanFingerprint, claimScan, finishScanClaim, releaseScanClaim, setDefaultScanClaimFactory } from "./_lib/scan-claims.js";
import { FUNCTION_MAX_DURATION_S, PAID_REQUEST_DEADLINE_MS, OPENAI_TIMEOUT_MS, assertTimingInvariants } from "./_lib/scan-timing.js";
import { verifyOfficialListing } from "./_lib/official-checklist.js";
import { productLineYear, COPYRIGHT_ONLY_NOTE } from "./_lib/release-year.js";
setDefaultCounterFactory(() => counterFromEnv()); // inactive until the counter password setting and CA file exist
// Duplicate-scan claims use the same restricted login. Until database/scan-claims.sql is approved and applied, every
// claim fails and every scan is refused before any paid request (fail closed, 2026-12-09).
setDefaultScanClaimFactory(() => counterFromEnv());

export const config = {
  api: { bodyParser: false },
  // 2026-12-10: explicit limit, well under the Hobby plan's 300 s maximum and the 120 s claim lease (api/_lib/scan-timing.js).
  // MUST be a plain number: Vercel reads this block without running the code and rejects names ("Unhandled type:
  // Identifier"). tests/vercel-config-static.test.mjs checks it is a literal equal to FUNCTION_MAX_DURATION_S.
  maxDuration: 60,
};
assertTimingInvariants(); // refuses to load if the time limits ever stop leaving the safety margin

let openai;
function getOpenAI() {
  const apiKey = process.env.OPENAI_API_KEY || process.env.SPECIAL_API_KEY;
  if (!apiKey) { const e = new Error("Provider unavailable"); e.code = "provider_unavailable"; throw e; }
  return openai ||= new OpenAI({ apiKey, maxRetries: 0, timeout: OPENAI_TIMEOUT_MS }); // 2026-12-10: explicit timeout
}

const CARD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    player: { type: ["string", "null"] },
    year: { type: ["integer", "null"] },
    brand: { type: ["string", "null"] },
    set: { type: ["string", "null"] },
    cardNumber: { type: ["string", "null"] },
    parallel: { type: ["string", "null"] },
    rookie: { type: "boolean" },
    team: { type: ["string", "null"] },
    serialNumber: { type: ["string", "null"] },
    numberedTo: { type: ["integer", "null"] },
    autograph: { type: "boolean" },
    memorabilia: { type: "boolean" },
    gradingCompany: { type: ["string", "null"] },
    grade: { type: ["string", "null"] },
    notes: { type: "string" },
    evidence: {
      type: "object",
      additionalProperties: false,
      properties: {
        playerNameText: { type: ["string", "null"] },
        cardNumberText: { type: ["string", "null"] },
        setOrBrandText: { type: ["string", "null"] },
        yearText: { type: ["string", "null"] },
        copyrightLineText: { type: ["string", "null"] },
        serialNumberText: { type: ["string", "null"] },
        parallelText: { type: ["string", "null"] },
      },
      required: [
        "playerNameText",
        "cardNumberText",
        "setOrBrandText",
        "yearText",
        "copyrightLineText",
        "serialNumberText",
        "parallelText",
      ],
    },
    matchScore: { type: "number", minimum: 0, maximum: 1 },
    alternates: {
      type: "array",
      minItems: 2,
      maxItems: 5,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          player: { type: ["string", "null"] },
          year: { type: ["integer", "null"] },
          brand: { type: ["string", "null"] },
          set: { type: ["string", "null"] },
          cardNumber: { type: ["string", "null"] },
          parallel: { type: ["string", "null"] },
          reason: { type: "string" },
          matchScore: { type: "number", minimum: 0, maximum: 1 },
        },
        required: [
          "player",
          "year",
          "brand",
          "set",
          "cardNumber",
          "parallel",
          "reason",
          "matchScore",
        ],
      },
    },
  },
  required: [
    "player",
    "year",
    "brand",
    "set",
    "cardNumber",
    "parallel",
    "rookie",
    "team",
    "serialNumber",
    "numberedTo",
    "autograph",
    "memorabilia",
    "gradingCompany",
    "grade",
    "notes",
    "evidence",
    "matchScore",
    "alternates",
  ],
};

function parseForm(req) {
  return new Promise((resolve, reject) => {
    const form = formidable({
      multiples: true,
      keepExtensions: true,
      maxFileSize: 25 * 1024 * 1024,
    });

    form.parse(req, (err, fields, files) => {
      if (err) reject(err);
      else resolve({ fields, files });
    });
  });
}

function getFile(files, name) {
  const file = files[name];
  if (!file) return null;
  return Array.isArray(file) ? file[0] : file;
}

// Validate the file signature, not just the claimed MIME type. An incorrect
// extension or a non-image must never consume a customer's scan allowance.
function supportedCardImage(file) {
  if (!file?.filepath || !file.size || file.size > 25 * 1024 * 1024) return false;
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) return false;
  const fd = fs.openSync(file.filepath, "r");
  try {
    const bytes = Buffer.alloc(16);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (count < 12) return false;
    if (file.mimetype === "image/jpeg") {
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    }
    if (file.mimetype === "image/png") {
      return bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    }
    return bytes.toString("ascii",0,4) === "RIFF" &&
      bytes.toString("ascii",8,12) === "WEBP";
  } finally {
    fs.closeSync(fd);
  }
}

function fileToDataUrl(file) {
  if (!file?.filepath) return "";

  let mimeType = file.mimetype || "image/jpeg";
  if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
    mimeType = "image/jpeg";
  }

  const base64 = fs
    .readFileSync(file.filepath)
    .toString("base64")
    .replace(/\s/g, "");

  return `data:${mimeType};base64,${base64}`;
}

function cleanPart(value) {
  if (value === null || value === undefined) return "";
  const cleaned = String(value).trim();
  const bad = new Set(["unknown", "n/a", "none", "no", "not visible", "null", "undefined"]);
  return bad.has(cleaned.toLowerCase()) ? "" : cleaned;
}

function buildSoldCompQuery(card) {
  const parts = [
    cleanPart(card.year),
    // Avoid duplicate "Topps Topps Resurgence" in sold searches.
    cleanPart(card.set).toLowerCase().startsWith(cleanPart(card.brand).toLowerCase() + " ")
      ? cleanPart(card.set)
      : [cleanPart(card.brand), cleanPart(card.set)].filter(Boolean).join(" "),
    cleanPart(card.player),
    card.cardNumber
      ? `#${cleanPart(card.cardNumber).replace(/^#/, "")}`
      : "",
    // Parallel names are often omitted in actual eBay titles; the exact
    // print run and autograph are more reliable search terms.
    card.numberedTo ? `/${card.numberedTo}` : cleanPart(card.parallel),
    card.rookie ? "RC" : "",
    card.autograph ? "auto" : "",
    cleanPart(card.gradingCompany),
    cleanPart(card.grade),
  ];

  return parts
    .filter(Boolean)
    .join(" ")
    .replace(/\bunknown\b/gi, "")
    .replace(/\bno patch\b/gi, "")
    .replace(/\bnot numbered\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function build130PointUrl(query) {
  return `https://130point.com/sales/?search=${encodeURIComponent(query)}`;
}

function buildEbaySoldUrl(query) {
  const params = new URLSearchParams({
    _nkw: query,
    LH_Sold: "1",
    LH_Complete: "1",
    _sop: "13",
  });

  return `https://www.ebay.com/sch/i.html?${params.toString()}`;
}

function decodeHtml(value = "") {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, number) =>
      String.fromCodePoint(parseInt(number, 10)),
    )
    .replace(/\s+/g, " ")
    .trim();
}

function extractFirst(html, regex) {
  const match = html.match(regex);
  return match ? decodeHtml(match[1]) : "";
}

function parseEbaySoldItems(html) {
  const blocks =
    html.match(
      /<li\b[^>]*class="[^"]*s-item[^"]*"[\s\S]*?<\/li>/gi,
    ) || [];

  const seen = new Set();
  const items = [];

  for (const block of blocks) {
    const title = extractFirst(
      block,
      /<(?:div|span)\b[^>]*class="[^"]*s-item__title[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span)>/i,
    ).replace(/^New Listing\s*/i, "");

    // eBay displays the original asking price for accepted best offers.
    // Exclude these listings rather than reporting an unverified sale amount.
    if (/best\s+offer\s+accepted/i.test(decodeHtml(block))) continue;

    const priceText = extractFirst(
      block,
      /<span\b[^>]*class="[^"]*s-item__price[^"]*"[^>]*>([\s\S]*?)<\/span>/i,
    );

    const soldDate = extractFirst(
      block,
      /<span\b[^>]*class="[^"]*(?:s-item__title--tagblock|POSITIVE)[^"]*"[^>]*>([\s\S]*?)<\/span>/i,
    );

    if (!title || !priceText || /\bto\b|–|—/i.test(priceText)) {
      continue;
    }

    const priceMatch = priceText.match(
      /US\s*\$\s*([\d,]+(?:\.\d{1,2})?)|\$\s*([\d,]+(?:\.\d{1,2})?)/i,
    );

    const rawPrice = priceMatch?.[1] || priceMatch?.[2];
    if (!rawPrice) continue;

    const price = Number(rawPrice.replace(/,/g, ""));
    if (!Number.isFinite(price) || price <= 0) continue;

    const key = `${title.toLowerCase()}|${price}`;
    if (seen.has(key)) continue;

    seen.add(key);
    items.push({ title, price, soldDate: soldDate || null });

    if (items.length === 20) break;
  }

  return items;
}

function calculateCompStats(items) {
  const prices = items
    .map((item) => item.price)
    .filter((price) => Number.isFinite(price) && price > 0)
    .sort((a, b) => a - b);

  if (!prices.length) {
    return { min: null, max: null, median: null, count: 0 };
  }

  const middle = Math.floor(prices.length / 2);
  const median =
    prices.length % 2
      ? prices[middle]
      : (prices[middle - 1] + prices[middle]) / 2;

  const money = (value) => Number(value.toFixed(2));

  return {
    min: money(prices[0]),
    max: money(prices[prices.length - 1]),
    median: money(median),
    count: prices.length,
  };
}

async function fetchWithTimeout(url, timeoutMs = 9000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
  } finally {
    clearTimeout(timeout);
  }
}

// Conservative title audit: never count a vaguely similar sale as an exact comp.
// Marketplace titles are seller-authored, so even a pass is a candidate, not proof.
function auditSoldTitle(item, card) {
  const title = String(item.title || "");
  const normalize = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const words = " " + normalize(title) + " ";
  const contains = (v) => !normalize(v) || words.includes(" " + normalize(v) + " ");
  const reasons = [];
  const matchedFields = [];
  const player = cleanPart(card.player);
  // "RP-JAN" must match "#RP-JAN", "RPJAN" and "RP JAN": allow one optional separator between parts.
  const number = cleanPart(card.cardNumber).replace(/^#/, "").split(/[^a-z0-9]+/i).filter(Boolean).join("[^a-z0-9]?");
  const year = Number(card.year);
  if (player && !new RegExp("(?:^|[^a-z])" + player.toLowerCase().replace(/[^a-z0-9]+/g," ") + "(?:$|[^a-z])","i").test(normalize(title))) reasons.push("Player name does not match.");
  if (year && !new RegExp("\\b" + year + "\\b").test(title)) reasons.push("Year not confirmed in sale title.");
  const brand = cleanPart(card.brand);
  if (brand && !contains(brand)) reasons.push("Manufacturer missing or different.");
  let set = cleanPart(card.set);
  if (brand && set.toLowerCase().startsWith(brand.toLowerCase() + " ")) set = set.slice(brand.length).trim();
  if (set && !contains(set)) reasons.push("Set not confirmed in sale title.");
  if (number && !new RegExp("(?:^|[^a-z0-9])#?" + number + "(?![a-z0-9])", "i").test(title)) reasons.push("Card number not confirmed.");
  const run = Number(card.numberedTo);
  if (run && !new RegExp("/\\s*" + run + "\\b").test(title)) reasons.push("Different or missing serial print run.");
  const parallel = cleanPart(card.parallel);
  if (parallel && !/^(unknown|unconfirmed|base|none)$/i.test(parallel) && !contains(parallel)) reasons.push("Exact parallel name not confirmed.");
  if (card.autograph === true && !/\b(auto|autograph|signed|signature)\b/i.test(title)) reasons.push("Autograph not confirmed.");
  if (card.autograph === false && /\b(auto|autograph|signed|signature)\b/i.test(title)) reasons.push("Autograph version differs.");
  if (card.memorabilia === false && /\b(patch|relic|jersey|memorabilia)\b/i.test(title)) reasons.push("Memorabilia version differs.");
  if (card.grade && (!contains(card.gradingCompany) || !contains(String(card.grade)))) reasons.push("Grade/slab differs.");
  if (!card.grade && /\b(psa|bgs|sgc|cgc)\s*(?:\d+(?:\.\d+)?|gem|mint|authentic)\b/i.test(title)) reasons.push("Graded card; raw price cannot be compared.");
  // Explain individual checks without claiming title text proves the physical card.
  const checks = [
    ["Player", player && contains(player)],
    ["Year", year && new RegExp("\\b" + year + "\\b").test(title)],
    ["Manufacturer", brand && contains(brand)],
    ["Set", set && contains(set)],
    ["Card number", number && new RegExp("(?:^|[^a-z0-9])#?" + number + "(?![a-z0-9])", "i").test(title)],
    ["Print run", run && new RegExp("/\\s*" + run + "\\b").test(title)],
    ["Parallel", parallel && !/^(unknown|unconfirmed|base|none)$/i.test(parallel) && contains(parallel)],
    ["Autograph", card.autograph === true && /\b(auto|autograph|signed|signature)\b/i.test(title)],
  ];
  for (const [label, passed] of checks) if (passed) matchedFields.push(label);
  return { matched: reasons.length === 0, reasons, matchedFields,
    note: reasons.length ? reasons.join(" ") : "Seller title matches the checked identifiers; physical details and final sale price are not independently verified." };
}

async function fetchSoldComps(query, card = null) {
  const sourceUrl = buildEbaySoldUrl(query);
  const searchUrl = build130PointUrl(query);
  if (query && card && cardApiConfigured()) return fetchCardApiComps(card, sourceUrl, searchUrl);

  if (!query) {
    return {
      ...calculateCompStats([]),
      currency: "USD",
      items: [],
      source: "ebay_sold",
      sourceUrl,
      searchUrl,
      status: "not_searched",
      error: "Not enough card information to build a sold-comps query.",
    };
  }

  try {
    const response = await fetchWithTimeout(sourceUrl, 4500);

    if (response.status === 401 || response.status === 403 || response.status === 429) {
      return {
        ...calculateCompStats([]),
        currency: "USD",
        items: [],
        source: "ebay_sold",
        sourceUrl,
        searchUrl,
        status: "comps_access_blocked",
        error: "Price estimate unavailable: the sold-listings site blocked the automatic search. Use the manual search link.",
      };
    }

    if (!response.ok) {
      throw new Error(`Sold search returned ${response.status}`);
    }

    const html = await response.text();
    const candidates = parseEbaySoldItems(html);
    const audited = candidates.map((item) => ({ ...item, match: auditSoldTitle(item, card || {}) }));
    const items = audited.filter((item) => item.match.matched);
    const excluded = audited.filter((item) => !item.match.matched).slice(0, 8)
      .map((item) => ({ title: item.title, reasons: item.match.reasons }));


    return {
      ...calculateCompStats(items),
      currency: "USD",
      items,
      matchAudit: { candidateCount: candidates.length, acceptedCount: items.length, excluded },
      source: "ebay_sold",
      sourceUrl,
      searchUrl,
      status: items.length ? "comps_found" : "no_comps_found",
      error: items.length
        ? null
        : "No exact title-matched sold records found; insufficient verified sales.",
    };
  } catch (error) {
    return {
      ...calculateCompStats([]),
      currency: "USD",
      items: [],
      source: "ebay_sold",
      sourceUrl,
      searchUrl,
      status: "comps_search_failed",
      error: "Price estimate unavailable: the sold-listings search failed. Try again shortly.",
    };
  }
}

// Sold records from TheCardAPI, kept only when the seller title passes the strict audit.
export async function fetchCardApiComps(card, sourceUrl, searchUrl, opts) {
  const res = await fetchCardApiSales(card, opts);
  const base = { currency: "USD", source: "thecardapi_sold", sourceUrl, searchUrl, cardApiRows: res.returned || 0, cardApiQuery: res.query || null };
  if (!res.ok) {
    return { ...calculateCompStats([]), ...base, items: [], status: res.status === "not_searched" ? "not_searched" : "comps_search_failed",
      providerStatus: res.status, error: res.status === "quota_reached"
        ? "Sold prices are paused: today's sold-price lookups are used up. Use the manual search link."
        : "Price estimate unavailable: the sold-price search failed. Use the manual search link." };
  }
  const seen = new Set();
  const unique = res.rows.filter((r) => { const k = r.id ?? r.url ?? `${r.title}|${r.price}|${r.date}`; if (seen.has(k)) return false; seen.add(k); return true; });
  const audited = unique.map((item) => ({ ...item, match: auditSoldTitle(item, card || {}) }));
  const items = audited.filter((item) => item.match.matched).slice(0, 20);
  const excluded = audited.filter((item) => !item.match.matched).slice(0, 8)
    .map((item) => ({ title: item.title, reasons: item.match.reasons }));
  return { ...calculateCompStats(items), ...base, items,
    matchAudit: { candidateCount: unique.length, acceptedCount: items.length, excluded },
    status: items.length ? "comps_found" : "no_comps_found",
    error: items.length ? null : "No exact title-matched sold records found; insufficient verified sales." };
}

function hasText(value) {
  return cleanPart(value).length >= 2;
}

const normalizeCode = (v) =>
  cleanPart(v).toUpperCase().replace(/^#/, "").replace(/[^A-Z0-9]/g, "");

const yearsIn = (v) => (cleanPart(v).match(/\b(18[89]\d|19\d\d|20\d\d)\b/g) || []).map(Number);

// A date like 9/14/25 or 9-14-2025 is a printed date, not a serial number.
const looksLikeDate = (v) => /^\s*\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}\s*$/.test(cleanPart(v));

// Serial numbers look like 12/25 (numerator <= denominator).
function parseSerial(v) {
  const m = cleanPart(v).match(/^\s*(\d{1,4})\s*\/\s*(\d{1,4})\s*$/);
  if (!m) return null;
  const num = Number(m[1]);
  const den = Number(m[2]);
  if (!num || !den || num > den) return null;
  return { num, den };
}

// Checks every detail against the text the model says it read off the card.
// Hard conflicts -> "rejected" (no title, no pricing).
// Unsupported details -> field is cleared and a warning is added.
// Confidence never comes from the model's own matchScore.
// Release-year rule (api/_lib/release-year.js): the copyright line can only rule a year out. The year counts as a
// strong identifier only when a printed product line names it, or an accepted catalog match supplies it.
function releaseYearProven(card, ev) {
  if (ev.yearSource === "product_line" || ev.yearSource === "catalog") return true;
  return Boolean(card.year) && productLineYear(ev.yearText) === Number(card.year);
}

function verifyIdentity(card) {
  const ev = card.evidence || {};
  const warnings = [];
  const rejected = [];
  const cleared = [];

  const clear = (field, reason) => {
    if (card[field] !== null && card[field] !== undefined && card[field] !== false) {
      cleared.push(field);
      warnings.push(reason);
    }
    card[field] = typeof card[field] === "boolean" ? false : null;
  };

  // --- Player ---
  const playerOk = hasText(ev.playerNameText) && hasText(card.player);
  if (!playerOk) warnings.push("Player name is not printed clearly enough to verify.");
  if (playerOk) {
    const last = cleanPart(card.player).split(/\s+/).pop().toLowerCase();
    if (!cleanPart(ev.playerNameText).toLowerCase().includes(last)) {
      rejected.push("Identified player does not match the name printed on the card.");
    }
  }

  // --- Year: must match the copyright line when it is readable ---
  const currentYear = new Date().getFullYear();
  const copyrightYears = yearsIn(ev.copyrightLineText);
  const evidenceYears = [...copyrightYears, ...yearsIn(ev.yearText)];
  let yearOk = false;

  if (card.year && (card.year < 1880 || card.year > currentYear + 1)) {
    rejected.push(`Year ${card.year} is not a possible card year.`);
  } else if (card.year && copyrightYears.length && !copyrightYears.includes(card.year)) {
    // Owner safeguard 2026-12-09: a card can be printed (and ©-dated) years after its product year, redemptions
    // especially, so an EARLIER year is never rejected by a later ©; it simply stays unproven. Only a year more than
    // one after the © is impossible (some sets carry a © from the year before their product year).
    const closest = Math.max(...copyrightYears);
    if (card.year > closest + 1) {
      rejected.push(
        `Year ${card.year} does not match the copyright line (${copyrightYears.join(", ")}).`,
      );
    } else yearOk = releaseYearProven(card, ev);
  } else if (card.year && evidenceYears.length && !evidenceYears.includes(card.year)) {
    rejected.push(`Year ${card.year} does not match the year printed on the card.`);
  } else if (card.year && evidenceYears.length) {
    yearOk = releaseYearProven(card, ev);
  } else {
    warnings.push("Year/copyright line was not readable.");
  }
  if (card.year && !yearOk && !rejected.some((r) => r.startsWith("Year "))) warnings.push(COPYRIGHT_ONLY_NOTE);

  // --- Card number: must match the printed card number exactly ---
  let numberOk = false;
  if (cleanPart(card.cardNumber)) {
    const printed = normalizeCode(ev.cardNumberText);
    const claimed = normalizeCode(card.cardNumber);
    if (!printed) {
      clear("cardNumber", "Card number removed: it was not readable on the card.");
    } else if (printed !== claimed && !printed.endsWith(claimed) && !claimed.endsWith(printed)) {
      rejected.push(`Card number ${card.cardNumber} does not match the printed text "${ev.cardNumberText}".`);
    } else if (printed !== claimed) {
      // e.g. scanner said "B-7" but the card says "AB-7" -> partial read, reject.
      rejected.push(`Card number ${card.cardNumber} is incomplete; the card shows "${ev.cardNumberText}".`);
    } else {
      numberOk = true;
    }
  } else {
    warnings.push("Card number was not readable.");
  }

  // --- Set / brand ---
  const setOk = hasText(ev.setOrBrandText);
  if (!setOk) warnings.push("Set or brand name was not readable.");

  // --- Serial number ---
  const serialText = cleanPart(card.serialNumber) || cleanPart(ev.serialNumberText);
  if (serialText && looksLikeDate(serialText)) {
    clear("serialNumber", `"${serialText}" is a printed date, not a serial number.`);
    clear("numberedTo", "Numbered-to removed: no real serial number was found.");
  } else if (cleanPart(card.serialNumber)) {
    const serial = parseSerial(card.serialNumber);
    if (!serial) {
      clear("serialNumber", `Serial number "${card.serialNumber}" is not a valid format (should look like 12/25).`);
      clear("numberedTo", "Numbered-to removed: no valid serial number was found.");
    } else if (!cleanPart(ev.serialNumberText)) {
      clear("serialNumber", "Serial number removed: it was not read from the card.");
      clear("numberedTo", "Numbered-to removed: no serial number was read from the card.");
    } else if (card.numberedTo && card.numberedTo !== serial.den) {
      // Conflicting serial info: drop it rather than reject the whole card.
      clear("serialNumber", `Serial "${card.serialNumber}" conflicts with numbered-to /${card.numberedTo}; removed.`);
      clear("numberedTo", "Numbered-to removed: it conflicted with the serial number.");
    } else {
      card.numberedTo = serial.den;
    }
  } else if (card.numberedTo) {
    clear("numberedTo", "Numbered-to removed: no serial number was visible.");
  }

  // --- Parallel: must be a name, not a serial or date ---
  const par = cleanPart(card.parallel);
  if (par) {
    if (/^\s*\d+\s*\/\s*\d+/.test(par) || looksLikeDate(par)) {
      clear("parallel", `Parallel "${par}" looks like a number or date, not a parallel name.`);
    } else if (!hasText(ev.parallelText)) {
      warnings.push("Parallel was not printed on the card; please confirm it.");
    }
  }

  const strong = [playerOk, numberOk, setOk, yearOk].filter(Boolean).length;
  warnings.unshift(...rejected);

  let status = "needs_review";
  if (rejected.length) status = "rejected";
  else if (playerOk && strong >= 4) status = "verified";
  else if (playerOk && strong >= 3) status = "likely";

  // Year read and consistent with a © line, but not proven: an ID-only lookup may settle it (identity-year-lookup.js).
  const yearPending = Boolean(card.year && !yearOk && copyrightYears.length && !rejected.some((r) => r.startsWith("Year ")));
  return { status, warnings, rejected, cleared, strongIdentifiers: strong,
    identity: { playerOk, yearOk, numberOk, setOk, yearPending, copyrightYear: copyrightYears.length ? Math.max(...copyrightYears) : null } };
}

// Second, independent read focused only on serial numbers.
// The first scan's serial is kept only if this pass confirms the same serial
// and it is not part of a printed date.
const SERIAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    slashTexts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string" },
          location: { type: "string" },
          kind: { type: "string", enum: ["stamped_serial", "date", "other"] },
        },
        required: ["text", "location", "kind"],
      },
    },
    stampedSerial: { type: ["string", "null"] },
    stampedSerialSide: { type: ["string", "null"], enum: ["front", "back", null] },
    stampedSerialAppearance: { type: ["string", "null"] },
  },
  required: ["slashTexts", "stampedSerial", "stampedSerialSide", "stampedSerialAppearance"],
};

// Keeps a serial only if:
//  - two separate serial reads both report a stamped serial,
//  - both reads match each other AND the first scan exactly,
//  - both reads put it on the same side of the card,
//  - its numbers do not come from a printed date (e.g. "09/25" from "9/14/25").
// Anything else is removed. A missing serial is safer than an invented one.
// photos: which sides were supplied. A serial the checks place on a side with no photo is removed (2026-12-12).
function applySerialCheck(card, checks, warnings, photos = { front: true, back: true }) {
  if (!cleanPart(card.serialNumber) && !card.numberedTo) return { accepted: false, code: "no_serial", reason: "No serial was reported, so there was nothing to check." };

  const claimed = parseSerial(card.serialNumber);
  const valid = (checks || []).filter(Boolean);
  const reads = valid.map((c) => parseSerial(c.stampedSerial));
  const sides = valid.map((c) => cleanPart(c.stampedSerialSide).toLowerCase());
  const dates = valid
    .flatMap((c) => c.slashTexts || [])
    .filter((t) => t.kind === "date" || looksLikeDate(t.text))
    .map((t) => t.text);

  const fromDate =
    claimed &&
    dates.some((d) => {
      const parts = d.split(/[\/.-]/).map(Number);
      return parts.includes(claimed.num) || parts.includes(claimed.den);
    });

  const same = (r) => r && claimed && r.num === claimed.num && r.den === claimed.den;
  const shown = valid.map((c) => `"${c.stampedSerial ?? "none"}"`).join(" and ");

  let reason = null, code = null;
  if (valid.length < 2) { code = "checks_missing"; reason = "Serial number removed: the serial checks could not run."; }
  else if (!claimed) { code = "invalid_serial"; reason = `Serial number removed: "${card.serialNumber}" is not a valid serial.`; }
  else if (reads.some((r) => !r)) { code = "check_found_no_serial"; reason = `Serial number removed: not every check found a stamped serial (checks read ${shown}).`; }
  else if (!reads.every(same)) { code = "checks_disagree_digits"; reason = `Serial number removed: the checks read ${shown}, not "${card.serialNumber}".`; }
  else if (!sides[0] || sides.some((x) => x !== sides[0])) { code = "checks_disagree_side"; reason = "Serial number removed: the checks did not agree on where the serial is printed."; }
  else if (!(sides[0] === "front" || sides[0] === "back") || !photos?.[sides[0]]) { code = "side_photo_missing"; reason = `Serial number removed: the checks put the serial on the ${sides[0]}, but no ${sides[0]} photo was supplied.`; }
  else if (fromDate) { code = "serial_from_date"; reason = `Serial number removed: "${card.serialNumber}" uses numbers from the printed date ${[...new Set(dates)].join(", ")}. If the card really has a stamped serial, enter it manually.`; }

  if (reason) {
    card.serialNumber = null;
    card.numberedTo = null;
    if (card.evidence) card.evidence.serialNumberText = null;
    warnings.push(reason);
    return { accepted: false, code, reason };
  }
  card.numberedTo = claimed.den;
  const confirmed = `Serial ${card.serialNumber} confirmed by two separate checks (${sides[0]}).`;
  warnings.push(confirmed);
  return { accepted: true, code: "confirmed_two_checks", reason: confirmed };
}

// Second, independent read for card number, product/set name, and parallel.
// First-scan values are kept only when this pass agrees with them.
const DETAIL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    cardNumberText: { type: ["string", "null"] },
    cardNumberLocation: { type: ["string", "null"] },
    productName: { type: ["string", "null"] },
    parallelName: { type: ["string", "null"] },
    parallelLocation: { type: ["string", "null"] },
    rookieMarkText: { type: ["string", "null"] },
  },
  required: [
    "cardNumberText",
    "cardNumberLocation",
    "productName",
    "parallelName",
    "parallelLocation",
    "rookieMarkText",
  ],
};

const LABEL_PREFIX = /^(ID|NO|CARD|NUM|NUMBER)(?=[A-Z0-9])/;
const normWords = (v) => cleanPart(v).toLowerCase().replace(/[^a-z0-9]/g, "");
const sameText = (a, b) => {
  const x = normWords(a);
  const y = normWords(b);
  return Boolean(x && y && (x === y || x.includes(y) || y.includes(x)));
};

function applyDetailCheck(card, check, warnings) {
  if (!check) {
    warnings.push("Detail check could not run; card number and parallel are unconfirmed.");
    card.cardNumber = null;
    card.parallel = null;
    card.rookie = false;
    return;
  }

  // --- Card number: both reads must agree after removing label text like "ID#" ---
  const strip = (v) => normalizeCode(v).replace(LABEL_PREFIX, "");
  const first = strip(card.cardNumber);
  const second = strip(check.cardNumberText);
  if (first && second && first === second) {
    card.cardNumber = cleanPart(check.cardNumberText).replace(/^#/, "");
  } else if (first || second) {
    warnings.push(
      `Card number removed: the two reads disagree ("${card.cardNumber || "none"}" vs "${check.cardNumberText || "none"}").`,
    );
    card.cardNumber = null;
  }
  if (card.evidence) card.evidence.cardNumberText = card.cardNumber;

  // --- Set and parallel: fix swaps, drop parallels that are really the set name ---
  const product = cleanPart(check.productName);
  const parallel = cleanPart(check.parallelName);
  const firstFields = [card.set, card.parallel, card.brand];

  if (product && firstFields.some((f) => sameText(f, product))) {
    if (sameText(card.parallel, product) && !sameText(card.set, product)) {
      warnings.push(`Set and parallel were swapped; corrected set to "${product}".`);
    }
    card.set = product;
  }

  if (parallel && !sameText(parallel, product) && firstFields.some((f) => sameText(f, parallel))) {
    card.parallel = parallel;
  } else if (cleanPart(card.parallel)) {
    warnings.push(`Parallel "${card.parallel}" removed: the second read did not confirm it.`);
    card.parallel = null;
  }

  // Remove a parallel name that leaked into the brand, e.g. "Topps Gold Refractor".
  if (card.parallel && cleanPart(card.brand).toLowerCase().includes(card.parallel.toLowerCase())) {
    card.brand = cleanPart(card.brand.replace(new RegExp(card.parallel, "i"), "")) || card.brand;
  }
  // Never let the parallel just repeat the set or brand.
  if (card.parallel && (sameText(card.parallel, card.set) || sameText(card.parallel, card.brand))) {
    warnings.push(`Parallel "${card.parallel}" removed: it repeats the set or brand.`);
    card.parallel = null;
  }
  if (card.evidence) card.evidence.parallelText = card.parallel;

  // --- Rookie: only true when a printed rookie mark is seen ---
  const mark = cleanPart(check.rookieMarkText);
  const isRookieMark = /\b(RC|ROOKIE)\b/i.test(mark);
  if (isRookieMark && !card.rookie) {
    warnings.push(`Rookie card mark found ("${mark}"); marked as rookie.`);
  } else if (!isRookieMark && card.rookie) {
    warnings.push("Rookie removed: no printed rookie mark (RC logo or \"Rookie\") was found.");
  }
  card.rookie = isRookieMark;
  card.rookieMarkText = isRookieMark ? mark : null;
}

// Decide the final card number from the earlier reads and the strong read.
function resolveCardNumber(earlier, strongText) {
  const strip = (v) => normalizeCode(v).replace(LABEL_PREFIX, "");
  const strong = strip(strongText);
  const reads = [...new Set(earlier.map(strip).filter(Boolean))];

  if (!strong) {
    return { value: null, warning: "Card number removed: the stronger check could not read it." };
  }
  const lookAlike = (v) => v.replace(/5/g, "S").replace(/0/g, "O").replace(/[1L]/g, "I").replace(/8/g, "B").replace(/2/g, "Z");
  // Tie between look-alike spellings (e.g. "AB-XYS" vs "AB-XY5"): prefer the one whose
  // dash-separated parts are all letters or all digits, which is how card codes are printed.
  const raw = [...earlier.map(cleanPart).filter(Boolean), cleanPart(strongText)];
  const lookGroup = raw.filter((v) => lookAlike(strip(v)) === lookAlike(strong));
  const clean = (v) => v.replace(/^#/, "").split("-").every((seg) => /^[A-Z]+$/i.test(seg) || /^[0-9]+$/.test(seg));
  if (lookGroup.length >= 2 && new Set(lookGroup.map(strip)).size > 1) {
    const tidy = [...new Set(lookGroup.filter(clean).map((v) => v.replace(/^#/, "")))];
    if (tidy.length === 1) {
      return {
        value: tidy[0],
        warning: `Card number ${tidy[0]} chosen; other reads saw look-alike characters (${lookGroup.filter((v) => !clean(v)).join(", ")}).`,
      };
    }
  }
  if (reads.includes(strong)) {
    return { value: cleanPart(strongText).replace(/^#/, ""), warning: null };
  }
  // Reads differ only by look-alike characters (5/S, 0/O, 1/I/L, 8/B, 2/Z):
  // take the majority spelling across all three reads.
  const all = [...earlier.map(strip).filter(Boolean), strong];
  if (all.length >= 3 && all.every((v) => lookAlike(v) === lookAlike(strong))) {
    const counts = all.reduce((a, v) => ((a[v] = (a[v] || 0) + 1), a), {});
    const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    if (ranked[0][1] >= 2 && (!ranked[1] || ranked[1][1] < ranked[0][1])) {
      const winner = earlier.find((e) => strip(e) === ranked[0][0]) || cleanPart(strongText);
      return {
        value: cleanPart(winner).replace(/^#/, ""),
        warning: `Card number ${cleanPart(winner)} chosen by majority; one read saw look-alike characters ("${cleanPart(strongText)}").`,
      };
    }
  }
  // Earlier reads dropped a prefix (e.g. "B-7" vs "AB-7"): trust the fuller strong read.
  if (reads.length && reads.every((r) => strong.endsWith(r) && strong.length > r.length)) {
    return {
      value: cleanPart(strongText).replace(/^#/, ""),
      warning: `Card number corrected to ${cleanPart(strongText)} by the stronger check (earlier reads: ${earlier.filter(Boolean).join(", ")}).`,
    };
  }
  return {
    value: null,
    warning: `Card number removed: the stronger check read "${cleanPart(strongText)}", which does not match earlier reads (${earlier.filter(Boolean).join(", ") || "none"}).`,
  };
}

// A reason or warning for the log, built only from known words (2026-12-12 review). Model output can reach warning
// texts (quoted or unquoted: a parallel name, a reported side, a printed date), so nothing free-form is kept:
// quoted values become an n/d serial or "unrecognized"; other tokens are kept only if they are an n/d serial, a
// plain number, or a word from the fixed vocabulary of the scanner's own serial/parallel messages; anything else
// becomes "[?]". The user-facing warnings are unchanged.
const DIAG_WORDS = new Set(("serial number removed the checks could not run is not a valid every check found stamped "
  + "read did agree on where printed put but no photo was supplied uses numbers from date if card really has enter it "
  + "manually confirmed by two separate front back numbered-to numbered to was of from close-up close up reads agree "
  + "both ai readers are same model so independent enlarged photos used placed side they were shown physical recovered "
  + "automatically independent retake closer with less glare parallel probably checklist closer look add a confirm "
  + "set only for this needs verification before pricing cardsight suggests removed looks like base card color or "
  + "special finish it unconfirmed none in an and on at not be any there may more than one card read checks "
  + "enlarged-photo full-card retry ran rounds without agreeing refused failed answered remained final see warnings "
  + "earlier removal reported or no").split(/\s+/));
function diagReason(text) {
  if (typeof text !== "string") return null;
  // Split on quotes WITHOUT any marker: even parts are free text (vocabulary-filtered), odd parts are quoted values
  // (reduced to an n/d serial or "unrecognized"). No input text can be mistaken for a quoted value (2026-12-12:
  // the earlier "QVAL" marker could be forged by model output).
  const parts = text.split(/"([^"]*)"/);
  const out = parts.map((part, i) => {
    if (i % 2 === 1) return `"${part === "none" ? "none" : diagSerial(part) ?? "none"}"`;
    return part.split(/\s+/).filter(Boolean).map((tok) => {
      const [, pre, core, post] = tok.match(/^([(]?)(.*?)([.,:;)]*)$/);
      const ok = core === "" || /^\d{1,5}(\/\d{1,5})?$/.test(core) || /^\/\d{1,5}$/.test(core) || DIAG_WORDS.has(core.toLowerCase());
      return pre + (ok ? core : "[?]") + post;
    }).join(" ");
  });
  return out.join(" ").replace(/\s+/g, " ").trim().slice(0, 240);
}

// Retry signals for the diagnostics log only (2026-12-12): what the whole-card reads noticed that could justify an
// enlarged-photo retry even when no reader returned a serial. Nothing reads this to decide anything.
const SIGNAL_COLORS = new Set(["pink", "blue", "gold", "green", "purple", "orange", "red", "black", "aqua", "teal", "yellow", "white", "silver"]);
const SIGNAL_FINISHES = new Set(["plain_refractor", "wave", "lava", "geometric", "football_leather", "prizm", "xfractor", "pulsar", "raywave", "shimmer", "mojo", "cracked_ice", "no_shine", "other", "unknown"]);
function slashSignals(check) {
  const list = Array.isArray(check?.slashTexts) ? check.slashTexts.slice(0, 20) : [];
  const kinds = { stamped_serial: 0, date: 0, other: 0 };
  let serialShaped = 0;
  for (const t of list) {
    const kind = ["stamped_serial", "date"].includes(t?.kind) ? t.kind : "other";
    kinds[kind] += 1;
    const shaped = diagSerial(t?.text);
    if (kind !== "date" && shaped && shaped !== "unrecognized" && !looksLikeDate(String(t?.text || ""))) serialShaped += 1;
  }
  return { answered: Boolean(check), slashTexts: list.length, kinds, serialShapedNonDate: serialShaped };
}
function retrySignals(scan, combined, strong) {
  const color = String(combined?.parallelColor || "").trim().toLowerCase();
  const finish = String(combined?.parallelFinish || "").trim().toLowerCase();
  return {
    mainNumberedTo: Number.isInteger(scan?.numberedTo) ? scan.numberedTo : null,
    mainSerialTextSeen: Boolean(String(scan?.evidence?.serialNumberText || "").trim()),
    combined: slashSignals(combined),
    strong: slashSignals(strong),
    parallelColor: color ? (SIGNAL_COLORS.has(color) ? color : "other") : null,
    parallelFinish: finish ? (SIGNAL_FINISHES.has(finish) ? finish : "other") : null,
    memorabilia: typeof scan?.memorabilia === "boolean" ? scan.memorabilia : null,
  };
}

// Per-scan OpenAI delivery counts for the scan log (diagnostics only), keyed by the scan's spending guard.
const openaiStats = new WeakMap();
// Request counts for the log. attempts = units the guard took; authorized = attempts the daily counter allowed
// (the request was then handed to OpenAI); refused = never sent, with the reason; responded = OpenAI answered
// (proves transmission); noResponse = authorized but no answer (connection failure/timeout: delivery unknown).
function openaiRequestCounts(guard) {
  const g = guard?.snapshot?.();
  if (!g) return { openaiAttempts: null, openaiAuthorized: null, openaiRefused: null, openaiResponded: null, openaiNoResponse: null };
  const refused = (g.refused || []).filter((r) => r.startsWith("A:openai:"));
  const attempts = g.attempts?.["A:openai"] ?? 0;
  const st = openaiStats.get(guard) || { responded: 0, noResponse: 0, errorStatuses: [], actualMicroUsd: 0, withUsage: 0, tokensIn: 0, tokensOut: 0 };
  return { openaiAttempts: attempts, openaiAuthorized: attempts - refused.length, openaiRefused: refused,
    openaiResponded: st.responded, openaiNoResponse: st.noResponse, openaiErrorStatuses: st.errorStatuses.slice(0, 10),
    // Dollar cap (2026-12-17): worst case reserved by the counter vs actual from OpenAI's usage reports (numbers only).
    openaiReservedMicroUsd: g.reservedMicroUsd ?? 0, openaiActualMicroUsd: st.actualMicroUsd ?? 0,
    openaiAnsweredWithUsage: st.withUsage ?? 0, openaiTokensIn: st.tokensIn ?? 0, openaiTokensOut: st.tokensOut ?? 0,
    openaiOverReservation: st.overReservation ?? 0, openaiOtherTier: st.otherTier ?? 0 };
}
function openaiStatsFor(guard) {
  if (!guard) return null;
  if (!openaiStats.has(guard)) openaiStats.set(guard, { responded: 0, noResponse: 0, errorStatuses: [], actualMicroUsd: 0, withUsage: 0, tokensIn: 0, tokensOut: 0 });
  return openaiStats.get(guard);
}

// ---- Shared OpenAI vision call with one retry on rate limits ----
async function askVision({ model, prompt, name, schema, frontImage, backImage, maxTokens, extraImages }) {
  // Refused before sending (api/_lib/ai-models.js). If either reader's setting is not allowlisted, no request is sent at all.
  // Also refused when gpt-6-luna is chosen without an explicit, allow-listed reasoning effort.
  const refusal = refusalReason();
  if (refusal) { const e = new Error(`OpenAI settings refused: ${refusal}`); e.code = refusal; throw e; }
  const modelParams = requestParams(model, maxTokens); // throws before sending if anything is off
  const content = [
    { type: "text", text: prompt },
    { type: "image_url", image_url: { url: frontImage, detail: "high" } },
  ];
  if (backImage) {
    content.push({ type: "image_url", image_url: { url: backImage, detail: "high" } });
  }
  for (const url of extraImages || []) content.push({ type: "image_url", image_url: { url, detail: "high" } });
  // Worst-case cost of this request, reserved against the daily dollar cap before sending (2026-12-17). Uses the same
  // token limit the request is sent with; throws (nothing sent) for a model without a price.
  const reserveMicroUsd = worstCaseMicroUsd({ model, imageCount: content.length - 1,
    textChars: String(prompt).length + JSON.stringify(schema || {}).length, maxTokens });

  // Spending guard (2026-12-08): each attempt, retries included, takes a per-scan and a daily unit first.
  const call = async () => {
    const client = getOpenAI(); // no key -> "provider unavailable" BEFORE any spending unit is taken (2026-12-09)
    const granted = await requireSpend("openai", "A:openai", { reserveMicroUsd });
    // Diagnostics only (2026-12-12): after the guard authorized the request, record whether OpenAI answered.
    // An HTTP status (success or error) proves the request reached OpenAI; a connection failure or timeout does
    // not tell us, so it is counted separately as "no response". Never changes what is sent or returned.
    const stats = openaiStatsFor(currentSpendGuard());
    try {
      const out = await client.chat.completions.create({
        model,
        messages: [{ role: "user", content }],
        response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
        ...modelParams, // gpt-4o/gpt-4o-mini: max_tokens (unchanged); gpt-6-luna: max_completion_tokens + reasoning_effort
      });
      if (stats) stats.responded += 1;
      // Actual cost from OpenAI's usage report; the unspent part of the reservation is given back. No report ->
      // nothing is given back (the full worst case stays counted).
      const actual = actualMicroUsd(model, out?.usage);
      if (actual !== null) {
        if (stats) { stats.actualMicroUsd += actual; stats.withUsage += 1; stats.tokensIn += out.usage.prompt_tokens; stats.tokensOut += out.usage.completion_tokens; }
        const g = currentSpendGuard();
        // A real cost above the worst case would mean the estimate is wrong: never settled (keeps the reservation), counted.
        // Same for an answer from a service tier other than OpenAI's standard one: its prices are not the ones used here.
        if (out.service_tier && out.service_tier !== "default") { if (stats) stats.otherTier = (stats.otherTier || 0) + 1; }
        else if (actual > reserveMicroUsd) { if (stats) stats.overReservation = (stats.overReservation || 0) + 1; }
        else if (granted?.reservation && g?.settle) await g.settle(granted.reservation, actual);
      }
      return out;
    } catch (e) {
      if (stats) { if (Number.isInteger(e?.status)) { stats.responded += 1; stats.errorStatuses.push(e.status); } else stats.noResponse += 1; }
      throw e;
    }
  };

  let completion;
  try {
    completion = await call();
  } catch (e) {
    if (e?.status !== 429) throw e;
    // Rate limited: wait briefly and try again (up to 2 more times).
    let last = e;
    for (let i = 0; i < 2; i++) {
      const wait = Math.min(Number(last?.headers?.["retry-after"]) * 1000 || 2000 * (i + 1), 8000);
      await new Promise((r) => setTimeout(r, wait));
      try { completion = await call(); last = null; break; } catch (e2) { if (e2?.status !== 429) throw e2; last = e2; }
    }
    if (last) throw last;
  }

  const text = completion.choices[0]?.message?.content;
  return text ? JSON.parse(text) : null;
}

const SERIAL_PROMPT = `SERIAL NUMBER:
List every piece of text containing a slash ("/") exactly as printed in slashTexts, with where it is and its kind:
- "stamped_serial": a standalone serial number such as "07/25" or "112/199", usually foil-stamped or printed alone in a small area.
- "date": any date such as "9/14/25" or "09/14/2025", including dates under labels like "Rookie Debut".
- "other": anything else.
Set stampedSerial to the exact stamped serial text, or null if there is none.
Never build a serial from parts of a date or from other numbers such as gate, seat, row, flight, or jersey numbers. Most cards have NO serial number; null is the expected answer unless you can clearly see one.
If you report a stamped serial, set stampedSerialSide to "front" or "back" and describe it in stampedSerialAppearance (for example "gold foil, bottom right corner"). Otherwise set both to null.`;

const cardNumberPrompt = (ex) => `CARD NUMBER:
The card number is usually on the back, often in a corner box, sometimes after a label like "ID#", "#", "No.", or "Card".
Zoom in and read every character, especially any letters before a dash (for example ${ex.cardNumberLetters}).
Return ONLY the number itself without the label text. Null if you cannot read it with certainty.
A JERSEY/UNIFORM number is NOT a card number. Numbers shown next to the player's name or position (for example ${ex.jerseyExample}) or on the uniform are jersey numbers. If the only number you see is a jersey number, return null.
Also report the jersey number in jerseyNumberText (digits only, e.g. "32"), or null if none is printed.`;

// Check A (cheaper model): card number, set, parallel, rookie mark, and serial — one call.
const COMBINED_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    ...DETAIL_SCHEMA.properties,
    ...SERIAL_SCHEMA.properties,
    jerseyNumberText: { type: ["string", "null"] },
    brandNameText: { type: ["string", "null"] },
    playerNameText: { type: ["string", "null"] },
    sponsorNames: { type: "array", items: { type: "string" } },
    eventYears: { type: "array", items: { type: "string" } },
    parallelColor: { type: ["string", "null"] },
    parallelFinish: { type: "string", enum: ["plain_refractor", "wave", "lava", "geometric", "football_leather", "prizm", "xfractor", "pulsar", "raywave", "shimmer", "mojo", "cracked_ice", "no_shine", "other", "unknown"] },
  },
  required: [
    ...DETAIL_SCHEMA.required,
    ...SERIAL_SCHEMA.required,
    "jerseyNumberText",
    "playerNameText",
    "brandNameText",
    "sponsorNames",
    "eventYears",
    "parallelColor",
    "parallelFinish",
  ],
};

function runCombinedCheck(frontImage, backImage, ex = promptExamples(false), v2 = false) {
  return askVision({
    model: visionModels().fast,
    name: "combined_check",
    schema: v2 ? {
      ...COMBINED_SCHEMA,
      properties: { ...COMBINED_SCHEMA.properties, ...v2Extras("combined").properties },
      required: [...COMBINED_SCHEMA.required, ...v2Extras("combined").required],
    } : COMBINED_SCHEMA,
    maxTokens: 800,
    frontImage,
    backImage,
    prompt: `Read these details from this sports card exactly as printed. Do not guess.

${cardNumberPrompt(ex)}
Put it in cardNumberText and its location in cardNumberLocation.

SET AND PARALLEL:
- productName: the product/set name from the main logo (for example ${ex.productName}). Not the parallel.
- parallelName: the parallel or insert name printed separately from the main logo, often in a thin strip along an edge or in small text (for example ${ex.parallelName}). Must be different from productName. Null if none is printed. Give its location in parallelLocation.

PLAYER NAME:
- playerNameText: the player's full name exactly as printed on the nameplate, letter by letter (stylized capitals like ${ex.stylizedName} are one word). Null if not readable.

BRAND AND SPONSORS:
- brandNameText: the card MANUFACTURER name exactly as printed anywhere on the card or in the copyright line (for example "Topps", "Panini", "Bowman", "Upper Deck", "Fleer", "Donruss", "Leaf"). Null if no manufacturer name is printed. Never guess from the card's design or era.
- sponsorNames: names of sponsors, advertisers, or organizations shown on the card that are NOT the card manufacturer or set name (for example ${ex.sponsorList}). Empty list if none.

PARALLEL APPEARANCE (describe what you SEE, do not name the parallel):
- parallelColor: the main color of the card's colored border/background tint that marks the parallel, as one simple word (pink, blue, gold, green, purple, orange, red, black, aqua, teal, yellow, white, silver). Null if the card is the plain base color.
- parallelFinish: the surface pattern. "plain_refractor" = smooth rainbow shine with no pattern; "wave" = wavy lines; "lava" = bubbly lava-lamp blobs; "geometric" = repeating shapes; "football_leather" = pebbled leather texture; "prizm" = cracked-glass/prizm lines; "xfractor" = grid of small squares; "pulsar" = dots; "raywave" = rays; "shimmer"; "mojo"; "cracked_ice"; "no_shine" = paper/matte; "other"; or "unknown".

EVENT YEARS:
- eventYears: every 4-digit year printed in the bio, draft line, stats, or write-up describing things that already happened (for example ${ex.draftLine}). Exclude birth dates and the copyright line. Empty list if none.

ROOKIE:
- rookieMarkText: if the card shows an official rookie mark, copy it exactly: the "RC" rookie logo (often a small shield/badge), "Rookie Card", "Rookie", or "Rated Rookie". Do not count text that only mentions a rookie year or season in a paragraph. Null if none.

${SERIAL_PROMPT}${v2 ? v2Extras("combined").prompt : ""}`,
  });
}

// Check B (stronger model): independent card-number read + second serial read — one call.
// It never sees earlier answers, so it cannot just agree with a shared misread.
const STRONG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    cardNumberText: { type: ["string", "null"] },
    location: { type: ["string", "null"] },
    jerseyNumberText: { type: ["string", "null"] },
    copyrightYearText: { type: ["string", "null"] },
    productYearText: { type: ["string", "null"] },
    playerNameText: { type: ["string", "null"] },
    ...SERIAL_SCHEMA.properties,
  },
  required: ["cardNumberText", "location", "jerseyNumberText", "copyrightYearText", "productYearText", "playerNameText", ...SERIAL_SCHEMA.required],
};

function runStrongCheck(frontImage, backImage, ex = promptExamples(false), v2 = false) {
  return askVision({
    model: visionModels().strong,
    name: "strong_check",
    schema: v2 ? {
      ...STRONG_SCHEMA,
      properties: { ...STRONG_SCHEMA.properties, ...v2Extras("strong").properties },
      required: [...STRONG_SCHEMA.required, ...v2Extras("strong").required],
    } : STRONG_SCHEMA,
    maxTokens: 500,
    frontImage,
    backImage,
    prompt: `Read two things from this sports card exactly as printed. Do not guess.

${cardNumberPrompt(ex)}
Put it in cardNumberText and its location in location.

PLAYER NAME:
Copy the player's full name exactly as printed on the nameplate, letter by letter, into playerNameText (stylized capitals like ${ex.stylizedName} are one word). Null if not readable.

COPYRIGHT YEAR:
Find the copyright line (starts with "©", usually tiny text at the bottom of the back). Zoom in and copy ONLY its 4-digit year into copyrightYearText (for example "2025"). Read each digit carefully; do not use birth dates, draft years, or stats. Null if not readable.

PRODUCT YEAR:
Many backs also print a product line that starts with a year and names the product, usually just above the copyright line (for example "2023 PANINI - FLAWLESS FOOTBALL" or "2025 TOPPS CHROME"). Copy ONLY that line's 4-digit year into productYearText (for example "2023"). It can be one year earlier than the © year. Null if there is no such line.

${SERIAL_PROMPT}${v2 ? v2Extras("strong").prompt : ""}`,
  });
}

// Real trading-card manufacturers. A "brand" outside this list (a sponsor,
// a printer, a team) is never used as the brand.
const KNOWN_BRANDS = [
  "Topps", "Bowman", "Panini", "Donruss", "Upper Deck", "Fleer", "Score", "Leaf",
  "Pinnacle", "Pacific", "SkyBox", "Playoff", "Press Pass", "Sage", "Wild Card",
  "Classic", "Pro Set", "Hoops", "O-Pee-Chee", "Futera", "Collector's Edge",
  "Action Packed", "Star", "Goudey", "Philadelphia", "Parkhurst", "Onyx", "Tristar",
  "Leaf Trading Cards", "Select", "Stadium Club",
];
const knownBrand = (v) => {
  const x = normWords(v);
  return x ? KNOWN_BRANDS.find((b) => x === normWords(b) || x.startsWith(normWords(b))) || null : null;
};

// Jersey numbers, sponsor names, and guessed brands never reach the listing.
function applyPrintedTextRules(card, combined, strong, warnings) {
  // 1. Card number must not be the player's jersey number.
  const digits = (v) => cleanPart(v).replace(/[^0-9]/g, "");
  const jerseys = [combined?.jerseyNumberText, strong?.jerseyNumberText].map(digits).filter(Boolean);
  const num = normalizeCode(card.cardNumber);
  if (num && /^[0-9]+$/.test(num) && jerseys.includes(String(Number(num)))) {
    warnings.push(`Card number removed: #${card.cardNumber} is the player's jersey number, not a card number.`);
    card.cardNumber = null;
    if (card.evidence) card.evidence.cardNumberText = null;
  }

  if (!combined) return;

  // 2. Sponsor names are not the brand or set.
  const sponsors = (combined.sponsorNames || []).map(cleanPart).filter(Boolean);
  const isSponsor = (v) => cleanPart(v) && sponsors.some((sp) => sameText(sp, v));
  if (isSponsor(card.brand)) {
    warnings.push(`Brand "${card.brand}" removed: it is a sponsor, not the card maker.`);
    card.brand = null;
  }
  if (isSponsor(card.set)) {
    warnings.push(`Set "${card.set}" removed: it is a sponsor, not the set name.`);
    card.set = null;
  }

  // Junk set names: a single letter/logo, or the brand repeated.
  if (cleanPart(card.set) && (normWords(card.set).length < 2 || normWords(card.set) === normWords(card.brand))) {
    warnings.push(`Set "${card.set}" removed: it is not a real set name.`);
    card.set = null;
  }

  // 3. Brand must be printed on the card (logo text or copyright line), never guessed.
  const printedBrand = knownBrand(combined.brandNameText);
  const copyright = cleanPart(card.evidence?.copyrightLineText);
  if (cleanPart(card.brand) && !knownBrand(card.brand)) {
    warnings.push(`Brand "${card.brand}" removed: it is not a trading-card manufacturer.`);
    card.brand = null;
  }
  if (cleanPart(card.brand)) {
    const supported =
      (printedBrand && sameText(printedBrand, card.brand)) ||
      (copyright && copyright.toLowerCase().includes(cleanPart(card.brand).toLowerCase()));
    if (!supported) {
      warnings.push(
        printedBrand
          ? `Brand changed from "${card.brand}" to "${printedBrand}", the name printed on the card.`
          : `Brand "${card.brand}" removed: no manufacturer name is printed on the card.`,
      );
      card.brand = printedBrand && !isSponsor(printedBrand) ? printedBrand : null;
    }
  } else if (printedBrand && !isSponsor(printedBrand)) {
    card.brand = printedBrand;
  }
}

// Reads the serial from the optional close-up photo, twice with two models.
const CLOSEUP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    stampedSerial: { type: ["string", "null"] },
    isDate: { type: "boolean" },
  },
  required: ["stampedSerial", "isDate"],
};

function readSerialCloseup(serialImage, model, ex = promptExamples(false)) {
  return askVision({
    model,
    name: "serial_closeup",
    schema: CLOSEUP_SCHEMA,
    maxTokens: 100,
    frontImage: serialImage,
    backImage: null,
    prompt: `This is a close-up photo of part of a sports card, taken to show its stamped serial number (for example ${ex.closeupSerial}).
Read every digit carefully and copy the serial exactly as printed into stampedSerial. Keep leading zeros.
If the text is a date (for example "9/14/25") set isDate to true. If there is no serial number, or you cannot read every digit with certainty, set stampedSerial to null. Do not guess digits.`,
  });
}

// ---- Outside matches: CardSight catalog + eBay Browse active listings ----
// Outside data only fills in or corrects year/set/parallel when it clearly matches
// the details we already verified from the card (player + card number).
function applyCatalogMatch(card, cs, warnings) {
  const out = { configured: cardsightConfigured(), status: "not_checked", match: null };
  if (!out.configured) { out.status = "not_configured"; return out; }
  if (!cs || cs.error) { out.status = "error"; out.error = cs?.error || "no response"; return out; }
  const c = cs.detection?.card;
  if (!c?.name) { out.status = "no_match"; return out; }
  out.match = { id: c.id || null, name: c.name, year: c.year, manufacturer: c.manufacturer, release: c.releaseName, set: c.setName, number: c.number, numberedTo: c.numberedTo || null, attributes: c.attributes || [] };

  const last = cleanPart(card.player).split(/\s+/).pop()?.toLowerCase();
  const playerOk = last && c.name.toLowerCase().includes(last);
  const numberOk = card.cardNumber && normalizeCode(c.number) === normalizeCode(card.cardNumber);
  if (!playerOk || !numberOk) {
    out.status = "rejected";
    out.reason = !playerOk ? "catalog player does not match the card" : "catalog card number does not match the card";
    warnings.push(`Catalog match "${c.name} #${c.number || "?"}" ignored: ${out.reason}.`);
    return out;
  }

  out.status = "accepted";
  const year = Number(c.year) || null;
  if (year && year !== card.year) {
    warnings.push(card.year ? `Year changed from ${card.year} to ${year} (catalog match).` : `Year ${year} filled from catalog match.`);
    card.year = year;
  }
  const set = [c.releaseName, c.setName && !/^base( set)?$/i.test(c.setName) ? c.setName : null].filter(Boolean).join(" ");
  if (set && !sameText(set, card.set)) {
    warnings.push(`Set set to "${set}" from catalog match${card.set ? ` (scan said "${card.set}")` : ""}.`);
    card.set = set;
  }
  if (knownBrand(c.manufacturer)) card.brand = knownBrand(c.manufacturer);

  // Parallel: CardSight's photo guesses are suggestions only (they have been wrong, e.g. a blue jersey read as "Blue").
  // A guess can only be used when it is the only one numbered to the card's serial print run.
  const pr = resolveParallel(c);
  const suggestions = Array.isArray(c.parallelSuggestions) ? c.parallelSuggestions : [];
  const fits = Number.isInteger(Number(card.numberedTo)) && Number(card.numberedTo) > 0
    ? suggestions.filter(p => p?.name && Number(p.numberedTo) === Number(card.numberedTo)) : [];
  out.rawParallels = suggestions;
  // An AI candidate matching /250 is useful, but it is not proof of Aqua,
  // an autograph, or the exact variant. Never elevate it to confirmed.
  if (fits.length === 1) {
    out.parallelSuggestion = {name: fits[0].name, numberedTo: fits[0].numberedTo, confidence: fits[0].confidence || 'not assessed'};
    out.parallelCandidates = [{...out.parallelSuggestion, id: fits[0].id || null}];
    warnings.push(`CardSight suggests "${fits[0].name}" for /${card.numberedTo}, but the parallel needs independent verification before pricing.`);
  } else if (fits.length > 1) {
    out.parallelCandidates = fits.slice(0,5).map(p=>({id:p.id||null,name:p.name,confidence:p.confidence||'not assessed',numberedTo:p.numberedTo}));
    warnings.push('Multiple CardSight parallels share this print run. Exact parallel remains unconfirmed.');
  } else if (pr.parallel?.name || pr.candidates?.length) {
    out.parallelCandidates = pr.candidates?.length ? pr.candidates : [{name:pr.parallel.name,id:pr.parallel.id||null,confidence:pr.parallel.confidence||'not assessed',numberedTo:pr.parallel.numberedTo||null}];
  }
  return out;
}

async function ebayOutsideMatches(card) {
  const out = { configured: ebayConfigured(), status: "not_checked", listings: [] };
  if (!out.configured) { out.status = "not_configured"; return out; }
  if (!cleanPart(card.player)) { out.status = "skipped"; return out; }
  const q = [card.player, card.cardNumber ? `#${card.cardNumber}` : "", card.numberedTo ? `/${card.numberedTo}` : "", card.autograph ? "auto" : ""]
    .filter(Boolean).join(" ");
  try {
    const items = await ebaySearch(q);
    const last = cleanPart(card.player).split(/\s+/).pop().toLowerCase();
    const num = card.cardNumber ? normalizeCode(card.cardNumber) : null;
    const matches = items.filter((i) => {
      const t = i.title.toLowerCase();
      const tn = i.title.toUpperCase().replace(/[^A-Z0-9#/ ]/g, " ");
      return t.includes(last) && (!num || new RegExp(`(#|NO\\.?\\s*)${num}\\b`).test(tn)) &&
        (!card.numberedTo || t.includes(`/${card.numberedTo}`));
    });
    out.query = q;
    out.status = matches.length ? "matches_found" : "no_matches";
    out.listings = matches.slice(0, 8);
    const years = matches.map((m) => Number((m.title.match(/\b(20\d\d)\b/) || [])[1])).filter(Boolean);
    const counts = years.reduce((a, y) => ((a[y] = (a[y] || 0) + 1), a), {});
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    if (top) out.yearVotes = counts;
    out.topYear = top && top[1] >= 3 && top[1] / years.length >= 0.75 ? Number(top[0]) : null;
  } catch (e) {
    out.status = "error";
    out.error = e.message;
  }
  return out;
}

// ---- Generic parallel identification ----
// "Autograph Variation", "Rookie", "Base" etc. describe the card type, not a parallel.
const NOT_PARALLEL_WORDS = new Set(["autograph", "autographs", "auto", "autos", "variation", "variations", "rookie", "rookies", "rc", "base", "card", "cards", "version", "signed", "signature", "signatures", "insert", "parallel"]);
function isCardTypeNotParallel(name) {
  const words = cleanPart(name).toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => NOT_PARALLEL_WORDS.has(w));
}

const FINISH_WORDS = {
  plain_refractor: [], wave: ["wave"], lava: ["lava"], geometric: ["geometric"],
  football_leather: ["leather"], prizm: ["prizm"], xfractor: ["x-fractor", "xfractor"],
  pulsar: ["pulsar"], raywave: ["raywave"], prism: ["prism"], shimmer: ["shimmer"], mojo: ["mojo"], cracked_ice: ["cracked ice"],
};
const ALL_FINISH_WORDS = [...Object.values(FINISH_WORDS).flat(), "neon pulse", "molten", "frozenfractor", "superfractor", "tie-dye"];
// Colors that look alike under different light / phone cameras.
const COLOR_FAMILIES = [
  ["pink", "magenta", "purple", "fuchsia"],
  ["blue", "aqua", "teal", "sky"],
  ["gold", "yellow", "orange"],
  ["red", "orange"],
  ["silver", "white"],
];
const COLOR_WORDS = ["pink", "blue", "gold", "green", "purple", "orange", "red", "black", "aqua", "teal", "yellow", "white", "silver", "bronze", "magenta", "sky"];

function findChecklist(card) {
  // Prefer a cross-checked exact product/subset reference. Do not mix different
  // autograph or rookie rainbow lists and never use unverifiable entries.
  const reference = scannerChecklistReference(card);
  if (reference.status === "matched") return reference.checklist;
  // If product is identified but subset is uncertain, do NOT downgrade to a
  // product-wide rainbow: that could mistake a rookie auto for a base parallel.
  if (reference.productId) return null;
  // Legacy product checklists remain a fallback only when no new product matches.
  const text = `${cleanPart(card.brand)} ${cleanPart(card.set)}`.toLowerCase();
  return PARALLEL_CHECKLISTS.find((c) =>
    (!c.year || c.year === card.year) &&
    c.include.every((w) => text.includes(w)) &&
    !c.exclude.some((w) => text.includes(w)),
  ) || null;
}

// Narrow a candidate list by print run, then color, then finish. Only one survivor counts.
function resolveParallelFromCandidates(candidates, { numberedTo, color, finish }) {
  // Unnumbered, no parallel color, no special finish: a base card, not a parallel.
  if (!numberedTo && !cleanPart(color) && (!finish || ["no_shine", "unknown", "other"].includes(finish))) {
    return { parallel: null, candidates: [], steps: [], base: true };
  }
  let list = candidates.slice();
  const steps = [];
  if (numberedTo === "any") {
    steps.push("print run unknown");
  } else if (numberedTo) {
    list = list.filter((p) => Number(p.numberedTo) === Number(numberedTo));
    steps.push(`/${numberedTo}`);
  } else {
    // Unnumbered card: only unnumbered parallels are possible.
    list = list.filter((p) => !p.numberedTo);
  }
  // Color and finish must AGREE with a candidate; a conflict means no confirmation.
  const words = (p) => p.name.toLowerCase().split(/[\s,-]+/);
  const col = cleanPart(color).toLowerCase();
  let colorConflict = false;
  if (col) {
    const exact = list.filter((p) => words(p).includes(col));
    const family = (COLOR_FAMILIES.find((f) => f.includes(col)) || [col]);
    const near = list.filter((p) => family.some((c) => words(p).includes(c)));
    if (exact.length) { list = exact; steps.push(col); }
    else if (near.length) { list = near; steps.push(`${col} (close to ${family.join("/")})`); }
    else { colorConflict = true; } // keep the print-run candidates; a closer look decides
  } else {
    list = list.filter((p) => !COLOR_WORDS.some((c) => words(p).includes(c)));
    steps.push("no color");
  }
  if (finish && finish !== "unknown" && finish !== "other") {
    const fw = FINISH_WORDS[finish];
    list = fw?.length
      ? list.filter((p) => fw.some((w) => p.name.toLowerCase().includes(w)))
      : list.filter((p) => !ALL_FINISH_WORDS.some((w) => p.name.toLowerCase().includes(w))); // plain refractor
    steps.push(finish.replace(/_/g, " "));
  }
  if (colorConflict) return { parallel: null, candidates: list.slice(0, 6), steps, colorConflict: true };
  return { parallel: list.length === 1 ? list[0] : null, candidates: list.slice(0, 6), steps };
}

function applyParallelIdentification(card, combined, catalogCandidates, warnings, printRunHint = null) {
  const out = { source: null, status: "not_checked", candidates: [] };
  const scanned = cleanPart(card.parallel);
  if (scanned && isCardTypeNotParallel(scanned)) {
    warnings.push(`Parallel "${scanned}" removed: that describes the card type, not a parallel.`);
    card.parallel = null;
  }

  const evidence = { numberedTo: card.numberedTo, color: combined?.parallelColor, finish: combined?.parallelFinish };
  // No confirmed serial, but both checks saw one: use the print run they agree on
  // ("/250") for narrowing, or skip print-run narrowing if they don't agree.
  let printRunUncertain = false;
  if (!card.numberedTo && printRunHint?.seen) {
    if (printRunHint.numberedTo) evidence.numberedTo = printRunHint.numberedTo;
    else evidence.numberedTo = "any";
    printRunUncertain = true;
    evidence.printRunFrom = printRunHint.numberedTo ? "both checks agree on the print run" : "print run unreadable";
  }
  const checklist = findChecklist(card);
  // The checklist always wins. CardSight's photo guesses are only a fallback and can never confirm a parallel alone.
  const guessOnly = !checklist?.parallels && !!catalogCandidates?.length;
  const candidates = checklist?.parallels || (guessOnly ? catalogCandidates : null);
  out.source = checklist ? checklist.id : guessOnly ? "catalog_suggestions" : null;
  out.guessOnly = guessOnly;
  out.evidence = evidence;

  if (!candidates) {
    out.status = "no_checklist";
    if (card.parallel) warnings.push(`Parallel "${card.parallel}" is unconfirmed: no checklist for this product yet.`);
    return out;
  }

  const r = resolveParallelFromCandidates(candidates, evidence);
  out.candidates = r.candidates.map((p) => `${p.name}${p.numberedTo ? ` /${p.numberedTo}` : ""}`);
  out.candidateObjects = r.candidates;
  out.printRunUncertain = printRunUncertain;
  if (r.base) {
    out.status = "base";
    if (card.parallel) warnings.push(`Parallel "${card.parallel}" removed: the card looks like a base card (no serial, color, or special finish).`);
    card.parallel = null;
    return out;
  }
  if (r.parallel && guessOnly) {
    out.status = "probable";
    out.probable = r.parallel.name;
    warnings.push(`Parallel possibly "${r.parallel.name}" (CardSight photo guess, no checklist to confirm it).`);
    return out;
  }
  if (r.parallel && printRunUncertain) {
    // Serial not confirmed: report it as probable, never write it to the card.
    out.status = "probable";
    out.probable = r.parallel.name;
    warnings.push(`Parallel probably "${r.parallel.name}" (checklist), but the serial was not confirmed. Add a serial close-up to confirm.`);
    return out;
  }
  if (r.parallel) {
    out.status = "confirmed";
    if (!sameText(r.parallel.name, card.parallel)) {
      warnings.push(`Parallel set to "${r.parallel.name}" from the checklist (matched ${r.steps.join(" + ")})${card.parallel ? `; scan said "${card.parallel}"` : ""}.`);
    }
    card.parallel = r.parallel.name;
  } else {
    out.status = r.candidates.length ? "ambiguous" : "no_match";
    warnings.push(
      r.candidates.length
        ? `Parallel unclear: could be ${out.candidates.join(", ")}. Confirm on the card.`
        : `No parallel in the checklist matches${card.numberedTo ? ` /${card.numberedTo}` : ""}${evidence.color ? ` ${evidence.color}` : ""}; parallel left blank.`,
    );
    card.parallel = null;
  }
  return out;
}

// Player name: majority of three independent reads (main scan + two checks).
function resolvePlayerName(card, combined, strong, warnings) {
  const norm = (v) => cleanPart(v).toLowerCase().replace(/[^a-z ]/g, "").replace(/\s+/g, "");
  const reads = [card.player, combined?.playerNameText, strong?.playerNameText].map(cleanPart).filter(Boolean);
  if (reads.length < 2) return;
  const counts = reads.reduce((a, v) => ((a[norm(v)] = (a[norm(v)] || 0) + 1), a), {});
  const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (ranked.length === 1) {
    // Same letters, different punctuation (e.g. "DE'MARCO" vs "DEMARCO"): use the spelling most reads gave.
    const spell = reads.reduce((a, v) => ((a[v.toUpperCase()] = (a[v.toUpperCase()] || 0) + 1), a), {});
    const best = Object.entries(spell).sort((x, y) => y[1] - x[1])[0];
    if (best[1] >= 2 && best[0] !== cleanPart(card.player).toUpperCase()) {
      card.player = reads.find((r) => r.toUpperCase() === best[0]);
    }
    return;
  }
  if (ranked[0][1] >= 2) {
    const winner = reads.find((r) => norm(r) === ranked[0][0]);
    if (norm(winner) !== norm(card.player)) {
      warnings.push(`Player name corrected from "${card.player}" to "${winner}" (2 of 3 reads agree).`);
      card.player = winner;
      if (card.evidence) card.evidence.playerNameText = winner;
    }
  } else {
    warnings.push(`Player name unclear: reads were ${reads.map((r) => `"${r}"`).join(", ")}.`);
    card.player = null;
  }
}

// When the checklist leaves 2+ candidates, ask the stronger model to pick one, from the list only.
async function parallelTiebreak(frontImage, candidates, model = visionModels().strong) {
  const options = candidates.map((c) => c.name);
  const r = await askVision({
    model,
    name: "parallel_tiebreak",
    maxTokens: 150,
    frontImage,
    backImage: null,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: { answer: { type: "string", enum: [...options, "unsure"] }, reason: { type: "string" } },
      required: ["answer", "reason"],
    },
    prompt: `This sports card is one of these parallels: ${options.map((o) => `"${o}"`).join(", ")}.
Pattern guide: plain "Refractor" = smooth rainbow shine with NO repeating pattern; "Wave" = clear wavy lines across the card; "Lava" = bubbly blobs; "Geometric" = repeating shapes; "Football Leather" = pebbled texture.
Look only at the card's background/border surface. Answer with the matching name, or "unsure" if you cannot tell.`,
  });
  return r && options.includes(r.answer) ? r : null;
}

function getConfidence(verification) {
  if (verification.status === "verified") return "high";
  if (verification.status === "likely") return "medium";
  if (verification.status === "rejected") return "rejected";
  return "needs review";
}

function formatMoney(value) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(value);
}

function buildReadoutSummary(card, comps) {
  const identity = [
    card.year,
    card.brand,
    card.set,
    card.player,
    card.parallel,
    card.cardNumber
      ? `#${String(card.cardNumber).replace(/^#/, "")}`
      : null,
  ]
    .filter(Boolean)
    .join(" ");

  const traits = [
    card.rookie ? "rookie card" : null,
    card.autograph ? "autograph" : null,
    card.memorabilia ? "memorabilia" : null,
    card.numberedTo ? `numbered to ${card.numberedTo}` : null,
    card.grade
      ? `${card.gradingCompany ? `${card.gradingCompany} ` : ""}${card.grade}`
      : null,
  ].filter(Boolean);

  const cardText = identity || "Sports card";
  const traitText = traits.length ? ` (${traits.join(", ")})` : "";

  if (!comps.count) {
    if (comps.status === "parallel_not_confirmed" && comps.error) {
      return `${cardText}${traitText}. ${comps.error} Open the sold-comps search link to check manually.`;
    }
    return `${cardText}${traitText}. No reliable sold prices were auto-loaded; open the sold-comps search link to verify manually.`;
  }

  return `${cardText}${traitText}. Based on ${comps.count} sold ${
    comps.count === 1 ? "listing" : "listings"
  }, prices range from ${formatMoney(comps.min)} to ${formatMoney(
    comps.max,
  )}, with a median of ${formatMoney(comps.median)}.${
    comps.parallelName ? ` Sales are for the ${comps.parallelName} parallel only.` : ""
  }${
    card.grade && comps.source === "cardsight_completed_auctions"
      ? " These are raw (ungraded) sales; graded prices can differ."
      : ""
  }`;
}

// Temporary troubleshooting aid: when GV_SCAN_DEBUG_LOG=1 is set in Vercel,
// log one line per completed scan (identity, verification, price summary).
// No photos, image data, or user identity are logged. Unset it to turn off.
function logScanSummary({ startedAt, phases, scanResult, verification, confidence, comps, market, identityTrusted, pricingLocal, catalog, photoColor }) {
  if (process.env.GV_SCAN_DEBUG_LOG !== "1") return;
  try {
    const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k] ?? null]));
    console.log("scan summary " + JSON.stringify({
      ms: Date.now() - startedAt,
      phases,
      card: pick(scanResult, ["year", "brand", "set", "player", "cardNumber", "parallel", "numberedTo", "serialNumber", "autograph"]),
      photoColor: photoColor ?? null,
      verification: verification?.status ?? null,
      confidence,
      // 2026-12-09: "identityTrusted" read as if it unlocked pricing. It is display-only (links, pickers); the
      // pricing/catalog rule is pricingLocal (verified identity + printed evidence), logged next to it.
      displayIdentityTrusted: identityTrusted,
      pricingChecks: pricingLocal ? { pass: pricingLocal.pass, reasons: (pricingLocal.reasons || []).slice(0, 5) } : null,
      comps: pick(comps, ["source", "status", "count", "min", "median", "max", "mean", "error", "providerStatus", "cardApiRows", "cardApiQuery"]),
      compAudit: comps?.matchAudit ? { candidates: comps.matchAudit.candidateCount, kept: comps.matchAudit.acceptedCount,
        dropped: (comps.matchAudit.excluded || []).slice(0, 3) } : null,
      compTitles: (comps?.items || []).slice(0, 5).map((i) => [i.title, i.price, i.date]),
      marketSold: pick(market?.sold, ["source", "status", "count", "median", "error"]),
      catalog: {
        status: catalog?.status ?? null,
        error: catalog?.error ?? null,
        match: catalog?.match ? pick(catalog.match, ["id", "name", "year", "release", "set", "number", "numberedTo"]) : null,
        parallelComps: catalog?.parallelComps ? pick(catalog.parallelComps, ["mode", "name", "status", "reason", "error"]) : null,
        detailsLookup: catalog?.detailsLookup ? { ...catalog.detailsLookup, candidates: (catalog.detailsLookup.candidates || []).slice(0, 5) } : null,
        soldLookup: catalog?.soldLookup ?? null,
      },
    }));
  } catch (e) {
    console.warn("scan summary log failed:", e?.message);
  }
}

// One spending guard per scan (2026-12-08): every paid request inside this scan must take its units from it.
// 2026-12-10: the scan may START paid requests only during its first PAID_REQUEST_DEADLINE_MS (counted before it claims).
export default async function handler(req, res) {
  return runWithSpendGuard(createSpendGuard({ deadlineAt: Date.now() + PAID_REQUEST_DEADLINE_MS }), () => scanHandler(req, res));
}

async function scanHandler(req, res) {
  let scanReservation = null;
  let scanClaim = null; // cross-server duplicate-scan claim (fingerprint), released if the scan fails
  const startedAt = Date.now();
  const phases = {}; // debug timing, ms since start
  const mark = (k) => { phases[k] = Date.now() - startedAt; };
  try {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return res.status(405).json({
        results: "Use POST only.",
      });
    }

    // Authenticate up front; reserve allowance only after a usable photo arrives.
    const access = subscriptionsEnabled() ? await scanAccess(req) : { member: null };
    if (access.refusal) return res.status(access.refusal.status).json(access.refusal.body);
    const member = access.member;

    const { files, fields: formFields } = await parseForm(req);
    // Pipeline v2: "off" (default, today's scanner), "shadow" (test only: runs v2 next to
    // v1 and returns it under "v2"), or "primary" (only when GV_PIPELINE=v2 is set).
    const v2Mode = pipelineV2Mode(formFields);
    // Optional owner product evidence (redemption card text / official manufacturer checklist), JSON. Year only.
    let productEvidence = null;
    try {
      const rawEv = Array.isArray(formFields?.productEvidence) ? formFields.productEvidence[0] : formFields?.productEvidence;
      if (rawEv && String(rawEv).length <= 1000) productEvidence = JSON.parse(String(rawEv));
    } catch { productEvidence = null; }
    if (!productEvidence || typeof productEvidence !== "object" || Array.isArray(productEvidence)) productEvidence = null;
    else { delete productEvidence.pageVerified; delete productEvidence.pageCheck; } // only the server may set these
    // Optional owner-entered card number, used ONLY when no photo read saw any number (e.g. a sticker covers it) and an
    // official manufacturer checklist listing that exact number is supplied (owner safeguard 2026-12-09).
    const rawManual = Array.isArray(formFields?.manualCardNumber) ? formFields.manualCardNumber[0] : formFields?.manualCardNumber;
    const manualCardNumber = rawManual && String(rawManual).trim().length <= 20 ? cleanPart(String(rawManual)).replace(/^#/, "") || null : null;
    const ex = promptExamples(v2Mode !== "off");

    const frontFile =
      getFile(files, "front") ||
      getFile(files, "image") ||
      getFile(files, "card");

    const backFile = getFile(files, "back");
    const serialFile = getFile(files, "serial");

    if (!frontFile) {
      return res.status(400).json({ error: "Please add a front card photo." });
    }
    if (![frontFile, backFile, serialFile].filter(Boolean).every(supportedCardImage)) {
      return res.status(415).json({
        error: "Unsupported image. Please upload JPEG, PNG, or WebP card photos.",
      });
    }

    const frontImage = fileToDataUrl(frontFile);
    const backImage = fileToDataUrl(backFile);
    // Optional close-up photo of the serial number.
    const serialImage = fileToDataUrl(serialFile);

    if (!frontImage) {
      return res.status(400).json({
        results: "No front card image received.",
      });
    }

    // Cross-server duplicate-scan protection (owner safeguard 2026-12-09): one atomic claim per exact scan BEFORE the
    // scan allowance or any paid request. A double tap, retry or the same photos on another server get nothing charged.
    {
      const read = (f) => (f?.filepath ? fs.readFileSync(f.filepath) : null);
      const fp = scanFingerprint({ memberId: member?.id || null, images: [read(frontFile), read(backFile), read(serialFile)],
        details: { manualCardNumber, productEvidence: productEvidence ? JSON.stringify(productEvidence) : null } });
      const rawRepeat = Array.isArray(formFields?.allowRepeat) ? formFields.allowRepeat[0] : formFields?.allowRepeat;
      const claim = await claimScan(fp, { allowRepeat: String(rawRepeat || "") === "1" });
      if (!claim.ok) {
        const unavailable = claim.reason === "duplicate_protection_unavailable" || claim.reason === "duplicate_protection_error";
        return res.status(unavailable ? 503 : 409).json({
          code: unavailable ? "duplicate_protection_unavailable" : "duplicate_scan",
          duplicate: unavailable ? null : { reason: claim.reason, scanLogId: claim.scanLogId ?? null, secondsAgo: claim.secondsAgo ?? null },
          error: unavailable
            ? "Scanning is paused: duplicate-scan protection is not available, so the scan was not started. Nothing was charged."
            : claim.reason === "in_flight"
              ? "These exact photos are already being scanned. Nothing more was charged."
              : "You scanned these exact photos a few minutes ago. Nothing was charged. Confirm if you want to scan them again.",
        });
      }
      scanClaim = claim.claim; // { fp, token }: only this owner token can finish or release it
    }

    if (member) {
      const requestId = randomUUID();
      const allowed = await reserveScan(member.id, requestId);
      if (!allowed) { currentSpendGuard()?.stop("claim_released"); await releaseScanClaim(scanClaim); scanClaim = null; return res.status(402).json({ error: "No scans available on your current plan." }); }
      scanReservation = { userId: member.id, requestId };
    }

    const content = [
      {
        type: "text",
        text: `Identify this sports card from the supplied front and optional back images.

Use visible evidence first. In "evidence", copy the EXACT text you can read printed on the card for the player name, card number, set/brand, and year/copyright line. If you cannot read it, use null. Never fill a field from team logos, uniforms, or what seems likely. If the player name is not legible, set player to null and matchScore below 0.5. The back image should confirm the year, set, card number, serial numbering, and parallel. matchScore must be from 0 to 1 and represent confidence in the complete identification. Provide 2 to 5 plausible alternate identifications, especially nearby parallels or sets that look similar. Do not claim a serial number, autograph, memorabilia feature, grade, or rookie designation unless it is visible or strongly supported. An alternate may repeat the player but must differ by set, card number, year, or parallel.

Strict rules:
- "year" must come from the back. If the back prints a product line that starts with a year (for example "2023 PANINI - FLAWLESS FOOTBALL"), that year is the card year even when the © year is one later: copy that product line into evidence.yearText. Otherwise use the copyright line (for example "© 2025 The Topps Company"). Always copy the whole © line into evidence.copyrightLineText.
- "cardNumber" must be copied character-for-character from the printed card number, including letter prefixes (for example ${ex.mainCardNumber}).
- "serialNumber" is ONLY a stamped serial like "07/25" or "12/99". Dates such as "9/14/25" (often printed under "Rookie Debut" or similar) are NOT serial numbers. Copy a real serial into evidence.serialNumberText; otherwise use null for serialNumber, numberedTo, and serialNumberText.
- "parallel" is the NAME of the parallel or insert printed on the card (for example ${ex.mainParallel}). Never put a number or serial in "parallel". Copy the printed parallel/insert text into evidence.parallelText, or null.
- Only list real, existing products as alternates.
- A jersey/uniform number (for example "#32" next to the player's name or position) is NOT the card number.
- Sponsor or advertiser names (for example ${ex.mainSponsor}) are NOT the brand or set.
- "brand" must be a manufacturer name printed on the card or in the copyright line. If none is printed, use null; never guess from the design or era.`,
      },
      {
        type: "image_url",
        image_url: {
          url: frontImage,
          detail: "high",
        },
      },
    ];

    if (backImage) {
      content.push({
        type: "image_url",
        image_url: {
          url: backImage,
          detail: "high",
        },
      });
    }

    // All three reads run at the same time and do not depend on each other.
    const safe = (label, promise) =>
      promise.catch((e) => {
        console.error(`${label} failed:`, e);
        return null;
      });

    const mainScan = askVision({
      model: visionModels().fast,
      name: "sports_card_identification",
      schema: v2Mode !== "off" ? {
        ...CARD_SCHEMA,
        properties: { ...CARD_SCHEMA.properties, ...v2Extras("main").properties },
        required: [...CARD_SCHEMA.required, ...v2Extras("main").required],
      } : CARD_SCHEMA,
      maxTokens: 1200,
      frontImage,
      backImage,
      prompt: content[0].text + (v2Mode !== "off" ? v2Extras("main").prompt : ""),
    });

    const catalogPromise = cardsightConfigured()
      ? cardsightIdentify(fs.readFileSync(frontFile.filepath), frontFile.mimetype).catch((e) => ({ error: e.message }))
      : Promise.resolve(null);

    const [scanResult, combinedCheck, strongCheck] = await Promise.all([
      mainScan,
      safe("combined check", runCombinedCheck(frontImage, backImage, ex, v2Mode !== "off")),
      safe("strong check", runStrongCheck(frontImage, backImage, ex, v2Mode !== "off")),
    ]);

    mark("vision");
    // Serial diagnostics (2026-12-12, reviewer specification): text only - models, reported serials and sides,
    // retry rounds, the final decision and its exact reason. Never images, keys or customer data. Logging only:
    // nothing below reads this object to make a decision.
    const serialDiag = {
      photos: { front: Boolean(frontImage), back: Boolean(backImage) },
      fullCard: [
        { reader: "main", model: visionModels().fast, serial: diagSerial(scanResult?.serialNumber), numberedTo: Number.isInteger(scanResult?.numberedTo) ? scanResult.numberedTo : null, side: null, answered: Boolean(scanResult) },
        { reader: "combined_check", model: visionModels().fast, serial: diagSerial(combinedCheck?.stampedSerial), side: diagSide(combinedCheck?.stampedSerialSide), answered: Boolean(combinedCheck) },
        { reader: "strong_check", model: visionModels().strong, serial: diagSerial(strongCheck?.stampedSerial), side: diagSide(strongCheck?.stampedSerialSide), answered: Boolean(strongCheck) },
      ],
      independentReaders: visionModels().independent,
      // Possible retry signals, logged only (2026-12-12): NOT used to decide anything. Sanitized: counts, booleans,
      // and words from fixed lists only.
      signals: retrySignals(scanResult, combinedCheck, strongCheck),
      retry: { ran: false, reason: null },
      closeup: { ran: false },
      decision: null,
    };
    if (!scanResult) {
      throw new Error("OpenAI returned an empty identification.");
    }
    // Raw reads, before any rule touches them (v2 works from these; also kept for test replay).
    const rawReads = v2Mode !== "off" ? structuredClone({ main: scanResult, combined: combinedCheck, strong: strongCheck }) : null;

    for (const [k, v] of Object.entries(scanResult)) {
      if (typeof v === "string" && !cleanPart(v)) scanResult[k] = null;
    }

    const alternates = Array.isArray(scanResult.alternates)
      ? scanResult.alternates.slice(0, 5)
      : [];

    delete scanResult.alternates;

    const detailWarnings = [];
    const firstCardNumber = cleanPart(scanResult.cardNumber).replace(/^#/, "");
    applyDetailCheck(scanResult, combinedCheck, detailWarnings);

    // Card number: strong read decides, checked against the two cheaper reads.
    const secondCardNumber = cleanPart(combinedCheck?.cardNumberText).replace(/^#/, "");
    // True only when NO read saw any card number at all (hidden/obscured), not when reads disagreed.
    const numberReadsEmpty = !firstCardNumber && !secondCardNumber && !cleanPart(strongCheck?.cardNumberText);
    if (strongCheck) {
      const resolved = resolveCardNumber([firstCardNumber, secondCardNumber], strongCheck.cardNumberText);
      scanResult.cardNumber = resolved.value;
      if (scanResult.evidence) scanResult.evidence.cardNumberText = resolved.value;
      const i = detailWarnings.findIndex((w) => w.startsWith("Card number removed: the two reads"));
      if (i >= 0) detailWarnings.splice(i, 1);
      if (resolved.warning) detailWarnings.push(resolved.warning);
    } else {
      scanResult.cardNumber = null;
      if (scanResult.evidence) scanResult.evidence.cardNumberText = null;
      detailWarnings.push("Card number removed: the stronger check could not run.");
    }

    applyPrintedTextRules(scanResult, combinedCheck, strongCheck, detailWarnings);
    resolvePlayerName(scanResult, combinedCheck, strongCheck, detailWarnings);

    const eventYears = (combinedCheck?.eventYears || [])
      .map((y) => Number((String(y).match(/\b(19|20)\d\d\b/) || [])[0]))
      .filter((y) => y && y <= new Date().getFullYear() + 1);
    const latestEvent = eventYears.length ? Math.max(...eventYears) : null;

    // Year: a printed product line ("2023 PANINI - FLAWLESS FOOTBALL") names the card year directly,
    // and its © year can be one later. When the stronger model reads that line, it is the year.
    const productYear = Number((cleanPart(strongCheck?.productYearText).match(/\b(19|20)\d\d\b/) || [])[0]);
    const copyrightRead = Number((cleanPart(strongCheck?.copyrightYearText).match(/\b(19|20)\d\d\b/) || [])[0]);
    const productYearOk = productYear && (!copyrightRead || copyrightRead === productYear || copyrightRead === productYear + 1);
    if (productYearOk && scanResult.year !== productYear) {
      detailWarnings.push(scanResult.year ? `Year changed from ${scanResult.year} to ${productYear}: the product line on the back says ${productYear}.` : `Year ${productYear} read from the product line on the back.`);
      scanResult.year = productYear;
    }
    if (productYearOk && scanResult.evidence) {
      scanResult.evidence.yearText = `${productYear} (product line)`;
      scanResult.evidence.yearSource = "product_line";
    }
    // Otherwise the stronger model reads the copyright year independently.
    const strongYear = productYearOk ? null : copyrightRead;
    const tooEarly = (y) => latestEvent && y < latestEvent;
    if (strongYear && scanResult.year && strongYear !== scanResult.year && tooEarly(strongYear) && !tooEarly(scanResult.year)) {
      // Strong read is impossible (before a printed draft/bio year): keep the main read.
    } else if (strongYear && scanResult.year && strongYear !== scanResult.year && tooEarly(scanResult.year) && !tooEarly(strongYear)) {
      detailWarnings.push(`Year corrected from ${scanResult.year} to ${strongYear}: ${scanResult.year} is before ${latestEvent}, a year printed on the card.`);
      scanResult.year = strongYear;
      if (scanResult.evidence) {
        scanResult.evidence.yearText = String(strongYear);
        scanResult.evidence.copyrightLineText = `© ${strongYear}`;
      }
    } else if (strongYear && scanResult.year && strongYear !== scanResult.year) {
      detailWarnings.push(
        `Year removed: the reads disagree on the copyright year (${scanResult.year} vs ${strongYear}).`,
      );
      scanResult.year = null;
      if (scanResult.evidence) {
        scanResult.evidence.yearText = null;
        scanResult.evidence.copyrightLineText = null;
      }
    } else if (strongYear && !scanResult.year) {
      scanResult.year = strongYear;
    }

    if (scanResult.year && latestEvent && scanResult.year < latestEvent) {
      detailWarnings.push(
        `Year removed: ${scanResult.year} is before ${latestEvent}, a year printed on the card (draft/bio). Check the copyright line.`,
      );
      scanResult.year = null;
      if (scanResult.evidence) {
        scanResult.evidence.yearText = null;
        scanResult.evidence.copyrightLineText = null;
      }
    }

    // Automatically enlarge both original photos when the full-card readers missed or disagree on a stamp.
    // Two independent reads must agree; catalog print runs are never used as photo evidence.
    let serialPhotoRetry = null;
    const mainSerial = serialValue(scanResult.serialNumber);
    const checkA = serialValue(combinedCheck?.stampedSerial);
    const checkB = serialValue(strongCheck?.stampedSerial);
    const sameSerial = (a, b) => a && b && a.num === b.num && a.den === b.den;
    // Skip when all three full-card reads saw no serial at all: the enlarged retry
    // costs ~40s, which is too slow for a live break.
    const serialHint = Boolean(mainSerial || checkA || checkB || scanResult.numberedTo || cleanPart(scanResult.serialNumber)
      || cleanPart(combinedCheck?.stampedSerial) || cleanPart(strongCheck?.stampedSerial));
    const retryNeeded = !serialImage && serialHint && (!mainSerial || !sameSerial(mainSerial, checkA) || !sameSerial(mainSerial, checkB));
    serialDiag.retry.reason = serialImage ? "skipped: a close-up serial photo was supplied"
      : !serialHint ? "skipped: none of the three full-card reads reported a serial"
      : !retryNeeded ? "skipped: all three full-card reads agree on the serial"
      : "ran: the full-card reads missed or disagree on the serial";
    if (retryNeeded) {
      const targetSide = clearStampSide([combinedCheck, strongCheck], { front: Boolean(frontImage), back: Boolean(backImage) });
      serialPhotoRetry = await readSerialFromPhotos(frontImage, backImage, askVision, {
        fast: visionModels().fast,
        strong: visionModels().strong,
      }, undefined, { side: targetSide });
      mark("serialRetry");
      serialDiag.retry = { ...serialDiag.retry, ran: true, targetedSide: targetSide, rounds: serialPhotoRetry.rounds || [],
        agreed: diagSerial(serialPhotoRetry.serial?.text), status: serialPhotoRetry.status ?? null };
      const unsentSide = serialPhotoRetry.refusedUnsentSide || serialPhotoRetry.fallback?.refusedUnsentSide;
      if (!serialPhotoRetry.serial && unsentSide) {
        detailWarnings.push(`Serial read from enlarged photos was not used: both readers placed it on the ${unsentSide}, a side they were not shown.`);
      }
      if (serialPhotoRetry.serial && !visionModels().independent) {
        detailWarnings.push("Serial read from enlarged photos was not used: both AI readers are the same model, so the two reads are not independent.");
        serialPhotoRetry = { ...serialPhotoRetry, serial: null, status: "not_independent" };
        serialDiag.retry.notUsed = "both AI readers are the same model";
      }
      if (serialPhotoRetry.serial) {
        const stamp = serialPhotoRetry.serial;
        scanResult.serialNumber = stamp.text;
        scanResult.numberedTo = stamp.den;
        if (scanResult.evidence) scanResult.evidence.serialNumberText = stamp.text;
        // Preserve original full-card observations. Overwriting them would
        // manufacture agreement and hide digit transpositions such as 037/375.
        detailWarnings.push("Physical serial recovered automatically from enlarged photos by two independent reads.");
      }
    }

    // Close-up serial photo: if both reads agree on a valid, non-date serial, use it.
    let closeupSerial = null;
    let verification_closeup = null;
    if (serialImage) {
      const [c1, c2] = await Promise.all([
        safe("serial close-up read 1", readSerialCloseup(serialImage, visionModels().fast, ex)),
        safe("serial close-up read 2", readSerialCloseup(serialImage, visionModels().strong, ex)),
      ]);
      let p1 = c1 && !c1.isDate ? parseSerial(c1.stampedSerial) : null;
      const p2 = c2 && !c2.isDate ? parseSerial(c2.stampedSerial) : null;
      let shown = `"${c1?.stampedSerial ?? "none"}" / "${c2?.stampedSerial ?? "none"}"`;
      // The smaller model missed the serial (no conflicting value): give the SMALLER model one more read.
      // Two reads from the stronger model are not independent (same model), so they can never confirm a
      // serial between themselves; a close-up confirmation always needs both models to agree exactly.
      if (!p1 && p2 && !cleanPart(c1?.stampedSerial)) {
        const c3 = await safe("serial close-up read 3", readSerialCloseup(serialImage, visionModels().fast, ex));
        const p3 = c3 && !c3.isDate ? parseSerial(c3.stampedSerial) : null;
        shown += ` / "${c3?.stampedSerial ?? "none"}"`;
        if (p3) p1 = p3;
      }
      if (p1 && p2 && p1.num === p2.num && p1.den === p2.den && !visionModels().independent) {
        detailWarnings.push("Close-up serial reads agree, but both AI readers are the same model, so the serial is not confirmed.");
      } else if (p1 && p2 && p1.num === p2.num && p1.den === p2.den) {
        closeupSerial = { text: cleanPart(c2.stampedSerial), ...p1 };
        detailWarnings.push(`Serial ${closeupSerial.text} confirmed from the close-up photo by two separate reads.`);
      } else {
        detailWarnings.push(`Serial close-up could not be confirmed (reads: ${shown}). Retake it closer, with less glare.`);
      }
      verification_closeup = { reads: [c1, c2] };
      serialDiag.closeup = { ran: true, reads: [[visionModels().fast, c1], [visionModels().strong, c2]].map(([model, c]) =>
        ({ model, serial: diagSerial(c?.stampedSerial), isDate: typeof c?.isDate === "boolean" ? c.isDate : null, answered: Boolean(c) })), confirmed: diagSerial(closeupSerial?.text) };
    }
    // Close-up result replaces whatever the full-card scan said about the serial.
    if (serialImage) {
      scanResult.serialNumber = closeupSerial ? closeupSerial.text : null;
      scanResult.numberedTo = closeupSerial ? closeupSerial.den : null;
      if (scanResult.evidence) scanResult.evidence.serialNumberText = scanResult.serialNumber;
    }

    // Outside matches (only used when they agree with the verified player + card number).
    const catalogRaw = await catalogPromise;
    mark("catalogPhoto");
    const catalog = applyCatalogMatch(scanResult, catalogRaw, detailWarnings);
    const catalogParallels = catalog.status === "accepted" && !catalog.parallelConfirmed
      ? (catalog.rawParallels || []).map((p) => ({ name: p.name, numberedTo: p.numberedTo || null }))
      : null;
    // Per-scan request budget (pricing safety v3): V = catalog verification, P = paid pricing.
    const budget = createScanBudget();
    // eBay active listings were a pricing request made before the identity decision: removed (cap 0).
    const ebayMatches = budget.take("P:ebayActive")
      ? await ebayOutsideMatches(scanResult)
      : { configured: ebayConfigured(), status: "removed_pricing_safety", listings: [] };
    // Active listings are not catalog data: a year they agree on is only a suggestion.
    if (ebayMatches.topYear && !scanResult.year) {
      ebayMatches.suggestedYear = ebayMatches.topYear;
      detailWarnings.push(`Year not read from the card; matching eBay listings suggest ${ebayMatches.topYear} (unconfirmed).`);
    }
    if (catalog.status === "accepted" && scanResult.evidence && scanResult.year) {
      scanResult.evidence.yearText = String(scanResult.year);
      scanResult.evidence.copyrightLineText = `© ${scanResult.year}`;
      scanResult.evidence.yearSource = "catalog";
    }

    // Official checklist page (owner safeguard 2026-12-09): before a manufacturer checklist link counts for anything, the
    // server opens it once and must find this card on it (number + full player name on one line, product year + name).
    let officialPage = null;
    if (productEvidence?.kind === "manufacturer_checklist") {
      officialPage = budget.take("I:checklistPage")
        ? await verifyOfficialListing({ url: productEvidence.sourceUrl, cardNumber: productEvidence.cardNumber, player: scanResult.player, productText: productEvidence.text })
        : { status: "fetch_failed", reason: "checklist page limit reached for this scan", host: null };
      mark("checklistPage");
      productEvidence.pageVerified = officialPage.status === "listed";
      productEvidence.pageCheck = officialPage;
      if (officialPage.status !== "listed") detailWarnings.push(`Official checklist link not used: ${officialPage.reason || officialPage.status}.`);
    }

    // Manual card number (owner safeguard 2026-12-09): only for a number no read could see, and only with an official
    // manufacturer checklist (https, allowlisted manufacturer domain) that lists this exact number for this product.
    let manualNumber = null;
    if (manualCardNumber) {
      const ev = productEvidence?.kind === "manufacturer_checklist" ? productEvidenceYear(productEvidence, {
        player: scanResult.player, number: manualCardNumber, brand: scanResult.brand, set: scanResult.set, copyrightYear: null }) : { status: "evidence_missing" };
      if (!numberReadsEmpty) manualNumber = { status: "rejected", reason: "a card number was read from the photos; a manual entry cannot replace it" };
      else if (ev.status !== "matched") manualNumber = { status: "rejected", reason: `needs an official manufacturer checklist listing this exact number (${ev.reason || ev.status})` };
      else {
        manualNumber = { status: "accepted", value: manualCardNumber, source: String(productEvidence.sourceUrl) };
        scanResult.cardNumber = manualCardNumber;
        if (scanResult.evidence) { scanResult.evidence.cardNumberText = manualCardNumber; scanResult.evidence.cardNumberSource = "owner_entry_manufacturer_checklist"; }
        detailWarnings.push(`Card number ${manualCardNumber} entered by the owner (not readable on the card) and listed on an official manufacturer checklist.`);
      }
      if (manualNumber.status === "rejected") detailWarnings.push(`Manual card number not used: ${manualNumber.reason}.`);
    }

    let verification = verifyIdentity(scanResult);
    // ID-only release-year lookup (owner direction 2026-12-09): only when the year is the ONE missing identifier and
    // rests on a © line. Local catalog first, then at most one CardSight identification query (class V, its own
    // per-scan unit, never a pricing request). Exactly one card must fit player + number + manufacturer + set.
    // 2026-12-11 (reviewer direction: product-year logic for all cards): a card whose number cannot be read at all is
    // looked up too, by player and the traits read off the card, against complete published checklists only
    // (localPlayerYearLookup), or by the owner's redemption evidence. A number that was read but not verified still
    // blocks the lookup, and no catalog query is ever made without a verified number.
    let yearLookup = null;
    const idn0 = verification.identity;
    const numberUnread = !cleanPart(scanResult.cardNumber);
    if (!verification.rejected.length && idn0.yearPending && idn0.playerOk && idn0.setOk && (idn0.numberOk || numberUnread)) {
      const want = { player: scanResult.player, number: idn0.numberOk ? scanResult.cardNumber : null, brand: scanResult.brand, set: scanResult.set,
        autograph: typeof scanResult.autograph === "boolean" ? scanResult.autograph : undefined,
        memorabilia: typeof scanResult.memorabilia === "boolean" ? scanResult.memorabilia : undefined,
        rookie: typeof scanResult.rookie === "boolean" ? scanResult.rookie : undefined,
        copyrightYear: idn0.copyrightYear };
      const remote = idn0.numberOk && cardsightConfigured() ? () => (budget.take("V:yearLookup") ? cardsightCatalogCards(want) : Promise.reject(new Error("ID lookup limit reached"))) : null;
      yearLookup = await lookupReleaseYear(want, { fetchCards: remote, evidence: productEvidence });
      mark("yearLookup");
      if (yearLookup.status === "matched") {
        if (Number(scanResult.year) !== yearLookup.year) {
          const by = yearLookup.source === "redemption" ? "the owner's redemption card"
            : yearLookup.source === "manufacturer_checklist" ? "an official manufacturer checklist"
            : yearLookup.source === "local_checklist" ? `the published checklists (the only ${[scanResult.rookie === true ? "rookie" : "", scanResult.memorabilia === false ? "non-relic" : "", scanResult.autograph === true ? "autograph" : "card"].filter(Boolean).join(" ")} of ${scanResult.player} in ${scanResult.brand} ${scanResult.set}: ${yearLookup.card?.year} ${yearLookup.card?.set}${numberUnread ? `, listed as ${yearLookup.card?.number}; the number itself is not readable on this card and stays unconfirmed` : ""})`
            : "a unique exact catalog match";
          detailWarnings.push(`Year set to ${yearLookup.year} by ${by} (the © line read ${idn0.copyrightYear}; a card can be printed after its product year).`);
        }
        scanResult.year = yearLookup.year;
        if (scanResult.evidence) { scanResult.evidence.yearText = String(yearLookup.year); scanResult.evidence.yearSource = "catalog"; }
        verification = verifyIdentity(scanResult);
      } else {
        detailWarnings.push(yearLookup.status === "ambiguous"
          ? `Year not confirmed: ${yearLookup.candidates.length} ${yearLookup.source === "local_checklist" ? "checklist cards fit this player and what was read off the card" : "catalog cards fit this player, number, manufacturer and set"} (${[...new Set(yearLookup.candidates.map((c) => c.year))].join(", ")}); no price until the exact card is known.`
          : yearLookup.source === "local_checklist"
            ? `Year not confirmed: the card number is not readable and ${yearLookup.status === "no_complete_local_list" ? "the published checklists for every set this card could belong to are not all on file" : "the published checklists do not list this player in a set that fits what was read off the card"}; no price until the release year is confirmed.`
            : "Year not confirmed: no unique exact catalog match; no price until the release year is confirmed.");
      }
    }
    verification.outside = { catalog, ebay: ebayMatches, ...(yearLookup ? { yearLookup } : {}), ...(officialPage ? { officialPage } : {}) };

    verification.warnings.push(...detailWarnings);
    verification.detailCheck = combinedCheck;

    if (serialImage) verification.serialCloseup = verification_closeup;
    if (serialPhotoRetry) verification.serialPhotoRetry = serialPhotoRetry;

    // Serial: the two checks above double as the two independent serial reads.
    // (Skipped when a close-up photo already confirmed or ruled out the serial.)
    if (!serialImage && (cleanPart(scanResult.serialNumber) || scanResult.numberedTo)) {
      const serialChecks = serialPhotoRetry?.serial ? serialPhotoRetry.reads : [combinedCheck, strongCheck];
      const serialDecision = applySerialCheck(scanResult, serialChecks, verification.warnings, { front: Boolean(frontImage), back: Boolean(backImage) });
      serialDiag.decision = { stage: serialPhotoRetry?.serial ? "enlarged_photo_reads" : "full_card_checks", accepted: serialDecision.accepted,
        code: serialDecision.code, reason: diagReason(serialDecision.reason) };
      verification.serialCheck = serialChecks.map((c) =>
        c ? { stampedSerial: c.stampedSerial, side: c.stampedSerialSide, slashTexts: c.slashTexts } : null,
      );
    }
    {
      const unsent = serialPhotoRetry?.refusedUnsentSide || serialPhotoRetry?.fallback?.refusedUnsentSide;
      const retryResult = !serialPhotoRetry ? "not_run"
        : serialPhotoRetry.status === "not_independent" ? "not_used_same_model"
        : serialPhotoRetry.serial ? "agreed"
        : unsent ? "refused_unsent_side"
        : serialPhotoRetry.status === "error" ? "error"
        : "no_agreement";
      const retryText = {
        not_used_same_model: "the enlarged-photo reads agreed but came from the same model, so they were not used",
        refused_unsent_side: `the enlarged-photo readers placed the serial on the ${diagSide(unsent)}, a side they were not shown, so it was refused`,
        error: "the enlarged-photo retry failed before both readers answered",
        no_agreement: `the enlarged-photo retry ran ${serialDiag.retry.rounds?.length ?? 0} rounds without two readers agreeing on a shown side`,
      }[retryResult];
      if (!serialDiag.decision) {
        serialDiag.decision = serialImage
          ? { stage: "closeup_photo", accepted: Boolean(closeupSerial), code: closeupSerial ? "closeup_confirmed" : "closeup_not_confirmed",
              reason: closeupSerial ? `Serial ${diagSerial(closeupSerial.text)} confirmed from the close-up photo by two separate reads.` : "Serial close-up could not be confirmed by two separate reads." }
          : retryText
            ? { stage: "enlarged_photo_reads", accepted: false, code: `retry_${retryResult}`, reason: `No serial confirmed: ${retryText}; no serial remained for the final check (see warnings for any earlier removal).` }
            : { stage: "none", accepted: false, code: "no_serial_remaining", reason: "No serial remained for the final check (none reported, or removed earlier: see warnings)." };
      } else if (retryText) {
        serialDiag.decision.retryNote = retryText; // the retry failed; the full-card checks then decided
      }
      serialDiag.decision.retryResult = retryResult;
    }
    // Parallel is resolved AFTER the serial checks, so an invented serial can never pick a parallel.
    verification.parallelId = catalog.parallelConfirmed
      ? { source: "catalog", status: "confirmed" }
      : applyParallelIdentification(scanResult, combinedCheck, catalogParallels, verification.warnings, (() => {
          const a = parseSerial(combinedCheck?.stampedSerial);
          const b = parseSerial(strongCheck?.stampedSerial);
          if (!a || !b) return null;
          return { seen: true, numberedTo: a.den === b.den ? a.den : null };
        })());

    if (verification.parallelId.status === "ambiguous" && verification.parallelId.candidateObjects?.length <= 4) {
      const tb = await parallelTiebreak(frontImage, verification.parallelId.candidateObjects).catch(() => null);
      if (tb && verification.parallelId.guessOnly) {
        verification.parallelId.status = "probable";
        verification.parallelId.probable = tb.answer;
        verification.warnings.push(`Parallel possibly "${tb.answer}" (closer look among CardSight photo guesses; no checklist to confirm it).`);
      } else if (tb && verification.parallelId.printRunUncertain) {
        verification.parallelId.status = "probable";
        verification.parallelId.probable = tb.answer;
        verification.warnings.push(`Parallel probably "${tb.answer}" (closer look), but the serial was not confirmed. Add a serial close-up to confirm.`);
      } else if (tb) {
        scanResult.parallel = tb.answer;
        verification.parallelId.status = "confirmed_by_tiebreak";
        const i = verification.warnings.findIndex((w) => w.startsWith("Parallel unclear"));
        if (i >= 0) verification.warnings.splice(i, 1);
        verification.warnings.push(`Parallel "${tb.answer}" picked from the checklist candidates by a closer look (${tb.reason}).`);
      }
    }

    // Avoid "Topps Topps Chrome": drop a repeated brand from the start of the set name.
    if (cleanPart(scanResult.brand) && cleanPart(scanResult.set)) {
      const b = cleanPart(scanResult.brand);
      const setText = cleanPart(scanResult.set);
      if (setText.toLowerCase().startsWith(b.toLowerCase() + " ")) scanResult.set = setText.slice(b.length + 1);
    }

    // ---- Pipeline v2 (the live scanner; GV_PIPELINE=v1 switches back to v1) ----
    let v2 = null;
    if (v2Mode !== "off") {
      try {
        mark("v2Start");
        v2 = await runPipelineV2({
          scan: scanResult,
          raw: rawReads,
          verification,
          serialImage: Boolean(serialImage),
          // v2 only, and only when the full-photo reads do not settle the copyright year:
          // a zoomed-in copyright crop read twice.
          copyrightCloseup: () => !visionModels().independent
            ? Promise.resolve({ reads: [], status: "not_independent" })
            : readCopyrightCloseup(backImage, askVision, {
            fast: visionModels().fast,
            strong: visionModels().strong,
          }).catch((e) => ({ reads: [], status: "error", error: e.message })),
          // v2: two independent closer looks (strong + fast model); both must agree to confirm.
          tiebreak: async (candidates) => {
            const [a, b] = await Promise.all([
              parallelTiebreak(frontImage, candidates).catch(() => null),
              parallelTiebreak(frontImage, candidates, visionModels().fast).catch(() => null),
            ]);
            if (!a) return null;
            // Same model for both looks = not independent: never counts as agreement.
            return { ...a, agreed: visionModels().independent && Boolean(b && b.answer === a.answer), second: b?.answer || null };
          },
        });
        mark("v2");
        if (v2Mode === "primary" && v2?.scan) {
          for (const k of ["player", "cardNumber", "parallel"]) scanResult[k] = v2.scan[k];
          if (scanResult.evidence) scanResult.evidence.cardNumberText = v2.scan.cardNumber;
          if (manualNumber?.status === "accepted") { // v2 saw no number (it is hidden): keep the accepted manual entry
            scanResult.cardNumber = manualNumber.value;
            if (scanResult.evidence) scanResult.evidence.cardNumberText = manualNumber.value;
            if (v2.pipeline?.fields) v2.pipeline.fields.cardNumber = { value: manualNumber.value, status: "confirmed",
              basis: `Entered by the owner (hidden on the card); listed on an official manufacturer checklist (${new URL(manualNumber.source).hostname}).` };
          }
          // Year and set from the checklist only when v2 confirmed them; otherwise keep the read.
          const vf = v2.pipeline?.fields || {};
          if (vf.year?.status === "confirmed" && vf.year.value) scanResult.year = vf.year.value;
          if (vf.set?.status === "confirmed" && vf.set.value) {
            const brand = String(scanResult.brand || "").trim();
            let setName = String(vf.set.value).replace(/^\d{4}(-\d{2})?\s+/, "");
            if (brand && setName.toLowerCase().startsWith(brand.toLowerCase() + " ")) setName = setName.slice(brand.length + 1);
            scanResult.set = setName.replace(/\s+—\s+/g, " "); // plain words for titles/searches
          }
        }
      } catch (e) {
        console.error("pipeline v2 error:", e);
        v2 = { error: e.message };
      }
    }

    const confidence = getConfidence(verification);
    // Display only (listing titles, pickers, alternates). Pricing never uses this: see pricingLocal / pricingDecision.
    const identityTrusted =
      verification.status === "verified" || verification.status === "likely";
    // Step 2 (pricing safety v3): local checks, no network. Only verified identities whose printed
    // name and number agree may make ANY catalog-verification or pricing request.
    const pricingLocal = localPricingChecks({ verificationStatus: verification.status, scan: scanResult });
    let pricingDecision = { allowed: false, reason: pricingLocal.pass ? "not_evaluated" : pricingLocal.reasons[0] };
    let pricingEligible = { eligible: false, reasons: pricingLocal.reasons };

    // Manual search links only (no request is made here).
    const query = identityTrusted ? buildSoldCompQuery(scanResult) : "";
    const comps = {
      ...calculateCompStats([]), currency: "USD", items: [], source: "ebay_sold",
      sourceUrl: query ? buildEbaySoldUrl(query) : null, searchUrl: query ? build130PointUrl(query) : null,
      status: "not_searched", error: "Price estimate unavailable until the exact card and parallel are verified." };
    // Sold requests no longer start early: they run only after the pricing decision (below).
    const compsReady = Promise.resolve(comps);
    // Captured inside the catalog block; used by the eligibility decision after serial confirmation.
    let pricingCtx = null;

    // Field-level verification + market data (additive; a failure here never breaks the scan).
    let pipeline = null;
    let market = null;
    let parallelPicker = null;
    let versionPicker = null;
    try {
      pipeline = buildFieldVerification(scanResult, verification, {
        checklist: findChecklist(scanResult),
        serialImage: Boolean(serialImage),
        closeupVerified: Boolean(closeupSerial && verification_closeup),
        identity: verification.identity,
        strongCheck,
      });
      if (manualNumber?.status === "accepted" && pipeline?.fields) pipeline.fields.cardNumber = { value: manualNumber.value, status: "confirmed",
        basis: `Entered by the owner (hidden on the card); listed on an official manufacturer checklist (${new URL(manualNumber.source).hostname}).` };
    } catch (e) {
      console.error("pipeline error:", e);
    }
    mark("pricingStart");
    try {
      let catalogSold = null;
      parallelPicker = null;
      let pricingCardId = catalog.status === "accepted" ? catalog.match?.id : null;
      // Same number, different version: e.g. #163 base rookie vs. #163 Rookie Signatures auto.
      // If the photo match disagrees with the scan on autograph / relic, price the version the scan saw instead.
      if (pricingCardId) {
        const m = { setName: `${catalog.match.release || ""} ${catalog.match.set || ""}`, attributes: catalog.match.attributes || [] };
        const autoClash = typeof scanResult.autograph === "boolean" && isAutoCard(m) !== scanResult.autograph;
        const relicClash = typeof scanResult.memorabilia === "boolean" && isRelicCard(m) !== scanResult.memorabilia;
        if (autoClash || relicClash) {
          catalog.versionClash = autoClash
            ? `Photo match was the ${isAutoCard(m) ? "autograph" : "non-autograph"} version, but the scan saw ${scanResult.autograph ? "an autograph" : "no autograph"}; looked up the matching version instead.`
            : `Photo match was the ${isRelicCard(m) ? "relic/patch" : "non-relic"} version, but the scan saw ${scanResult.memorabilia ? "a relic/patch" : "no relic/patch"}; looked up the matching version instead.`;
          verification.warnings.push(catalog.versionClash);
          pricingCardId = null;
        }
      }
      // Photo match was a different card: look the verified card up by player + number + year instead.
      if (pricingLocal.pass && !pricingCardId && catalog.configured && scanResult.player && scanResult.cardNumber
          && budget.take("V:findByDetails")) {
        const found = await cardsightFindByDetails({ player: scanResult.player, number: scanResult.cardNumber,
          year: scanResult.year, set: scanResult.set, brand: scanResult.brand,
          autograph: typeof scanResult.autograph === "boolean" ? scanResult.autograph : undefined,
          memorabilia: typeof scanResult.memorabilia === "boolean" ? scanResult.memorabilia : undefined }).catch((e) => ({ status: "error", error: e.message }));
        mark("detailsLookup");
        catalog.detailsLookup = { status: found.status, count: found.count ?? null, error: found.error || null, candidates: found.candidates || [],
          apiCount: found.apiCount ?? null, apiSample: found.apiSample || null,
          match: found.card ? { id: found.card.id, name: found.card.name, number: found.card.number, release: found.card.releaseName, set: found.card.setName, year: found.card.releaseYear } : null };
        if (found.status === "matched") pricingCardId = found.card.id;
        // Several catalog versions share this player + number (e.g. Base vs Chrome):
        // let the user pick the version instead of giving up on sold prices.
        if (found.status === "ambiguous" && Array.isArray(found.candidates) && found.candidates.length >= 2 && found.candidates.length <= 8) {
          versionPicker = {
            reason: `${found.candidates.length} versions of this card match the player and number. Pick the one you have to load sold prices.`,
            candidates: found.candidates.map((c) => ({ id: c.id, name: c.name, number: c.number, release: c.release, set: c.set, year: c.year })),
          };
        }
      }
      // Retry a details lookup without the vision-guessed year/set when the
      // initial lookup fails. Accept only a unique matching autograph card.
      if (pricingLocal.pass && !pricingCardId && catalog.configured && scanResult.player && scanResult.cardNumber
          && budget.take("V:findByDetails")) {
        const retry = await cardsightFindByDetails({ player: scanResult.player,
          number: scanResult.cardNumber, autograph: scanResult.autograph === true,
          memorabilia: scanResult.memorabilia === true }).catch((e) => ({status:"error",error:e.message}));
        if (catalog.detailsLookup && retry.status !== "matched") catalog.detailsLookup.retry = { status: retry.status, apiCount: retry.apiCount ?? null, apiSample: retry.apiSample || null };
        if (retry.status === "matched" && retry.card?.id) {
          pricingCardId = retry.card.id;
          catalog.detailsLookup = {status:"matched",count:retry.count ?? 1,
            match:{id:retry.card.id,name:retry.card.name,number:retry.card.number,
              release:retry.card.releaseName,set:retry.card.setName,year:retry.card.releaseYear},
            from:"unique identity lookup without guessed year/set"};
        }
      }
      if (pricingCardId) versionPicker = null;
      if (pricingLocal.pass && pricingCardId) {
        // Comps must be for the same parallel as the card: base, one confirmed parallel, or none at all.
        const effective = v2Mode === "primary" && v2?.pipeline ? v2.pipeline : pipeline;
        const plan = parallelCompsPlan({
          parallel: scanResult.parallel,
          fieldStatus: effective?.fields?.parallel?.status,
          pidStatuses: [verification.parallelId?.status, v2Mode === "primary" ? v2?.parallel?.status : null],
        });
        let parallelId = "null";
        catalog.parallelComps = { mode: plan.mode, name: plan.name || null, reason: plan.reason || null };
        // Field status BEFORE any catalog promotion: the promotion is derived, not independent evidence.
        const fieldStatusBefore = effective?.fields?.parallel?.status || null;
        const info = budget.take("V:cardInfo")
          ? await cardsightCardInfo(pricingCardId).catch((e) => ({ error: e.message }))
          : { error: "Catalog verification limit reached for this scan." };
        mark("cardInfo");
        const list = info?.error ? info : info.parallels;
        // A confirmed serial print run (e.g. 13/250) rules out base: use the one parallel with that print run.
        const serialOk = scanResult.numberedTo && (effective?.fields?.serial?.status === "confirmed" || effective?.fields?.serial?.printRunConfirmed === true || Boolean(serialPhotoRetry?.serial && serialValue(scanResult.serialNumber)?.den === serialPhotoRetry.serial.den) || Boolean(closeupSerial && serialValue(scanResult.serialNumber)?.den === closeupSerial.den));
        if (serialOk && plan.mode !== "parallel" && Array.isArray(list)) {
          const runFits = list.filter((p) => p && Number(p.numberedTo) === Number(scanResult.numberedTo)
            && (!p.isPartial || !Array.isArray(p.cards) || p.cards.includes(pricingCardId)));
          if (runFits.length === 1) {
            plan.mode = "parallel"; plan.name = runFits[0].name; delete plan.reason;
            catalog.parallelComps = { mode: "parallel", name: plan.name, reason: null, from: `only /${scanResult.numberedTo} parallel for this card` };
            if (!scanResult.parallel) scanResult.parallel = plan.name;
            verification.warnings.push(`Parallel "${plan.name}" set from the confirmed serial: it is the only /${scanResult.numberedTo} parallel for this card.`);
          } else if (runFits.length > 1) {
            // Use *independent* visual evidence to disambiguate parallels sharing a print run.
            // Do not select from color alone: the player's uniform can fool the color reader.
            const photoColor = String(combinedCheck?.parallelColor || "").trim().toLowerCase();
            const printedEvidence = String(scanResult.evidence?.parallelText || "").toLowerCase();
            const colorCorroborated = photoColor && printedEvidence.split(/[^a-z0-9]+/).includes(photoColor);
            const colorFits = colorCorroborated ? runFits.filter((p) =>
              String(p.name || "").toLowerCase().split(/[^a-z0-9]+/).includes(photoColor)) : [];
            if (colorFits.length === 1) {
              plan.mode = "parallel";
              plan.name = colorFits[0].name;
              delete plan.reason;
              catalog.parallelComps = { mode: "parallel", name: plan.name, reason: null,
                from: `/${scanResult.numberedTo} serial + two agreeing color reads` };
              if (!scanResult.parallel) scanResult.parallel = plan.name;
            } else {
              plan.mode = "blocked";
              catalog.parallelComps = { mode: "blocked", name: null,
                reason: `Multiple /${scanResult.numberedTo} parallels match (${runFits.map((p) => p.name).join(", ")}); independent color evidence did not identify exactly one.` };
            }
          }
        }
        // Shiny base vs. Holo/Refractor cannot be told apart reliably from photos: the user picks.
        const shinyLookalikes = Array.isArray(list) ? baseLookalikes(list) : [];
        const lookalikes = plan.mode === "base" ? shinyLookalikes : [];
        if (lookalikes.length) {
          plan.mode = "blocked";
          catalog.parallelComps.mode = "blocked";
          catalog.parallelComps.reason = `Base and ${lookalikes.join(" / ")} look almost the same in photos. Pick the parallel below to load sold prices.`;
        }
        // The photo shows a colored border (e.g. pink) that names an unnumbered color version of this card:
        // do not price it as Base. Ask the user to confirm the color (it is suggested first in the menu).
        const photoColorWord = String(combinedCheck?.parallelColor || "").trim().toLowerCase();
        const colorVersions = plan.mode === "base" && photoColorWord && Array.isArray(list)
          ? list.filter((p) => p && p.name && !p.numberedTo && !/\b(auto|autograph|signatures?|patch|relic|jersey|memorabilia)\b/i.test(p.name)
              && String(p.name).toLowerCase().split(/[^a-z0-9]+/).includes(photoColorWord)
              && (!p.isPartial || !Array.isArray(p.cards) || p.cards.includes(pricingCardId)))
          : [];
        if (colorVersions.length) {
          plan.mode = "blocked";
          catalog.parallelComps = { mode: "blocked", name: null, photoColor: photoColorWord,
            reason: `The card's border looks ${photoColorWord}, and this card has a ${colorVersions.map((p) => p.name).join(" / ")} version, so it was not priced as Base. Confirm the color below to load sold prices.` };
        }
        if (Array.isArray(list)) {
          const options = parallelOptions(list, pricingCardId);
          const unnumberedCard = !scanResult.numberedTo && effective?.fields?.serial?.status === "confirmed";
          // "Most likely" = the scanner's shortlist, then Base + Holo/Refractor on shiny cards, then CardSight's photo guesses.
          const shortlist = [plan.name, ...(v2?.parallel?.candidates || []), ...(verification.parallelId?.candidates || []).map((c) => String(c).replace(/\s*\/\d+$/, "")),
            ...colorVersions.map((p) => p.name), ...(colorVersions.length ? ["Base"] : []),
            ...(shinyLookalikes.length ? ["Base", ...shinyLookalikes] : []), ...(catalog.rawParallels || []).map((p) => p.name)].filter(Boolean);
          parallelPicker = { cardId: pricingCardId, options, selectedId: null, needsPick: false,
            suggestedIds: suggestOptionIds(options, shortlist, { unnumbered: unnumberedCard }) };
        }
        if (plan.mode === "parallel") {
          const pick = Array.isArray(list)
            ? pickParallel(list, { name: plan.name, numberedTo: scanResult.numberedTo, cardId: pricingCardId,
                unnumbered: !scanResult.numberedTo && effective?.fields?.serial?.status === "confirmed" })
            : { status: "error", error: list?.error };
          Object.assign(catalog.parallelComps, { status: pick.status, catalogParallel: pick.parallel ? { id: pick.parallel.id, name: pick.parallel.name, numberedTo: pick.parallel.numberedTo || null } : null,
            candidates: pick.candidates || [], error: pick.error || null });
          if (pick.status === "matched") parallelId = pick.parallel.id;
          else {
            plan.mode = "blocked";
            catalog.parallelComps.reason = pick.status === "error"
              ? "The catalog's parallel list could not be loaded, so sold prices are not shown. Try again shortly."
              : pick.status === "ambiguous"
              ? `More than one catalog parallel could be "${plan.name}" (${pick.candidates.join(", ")}), so sold prices are not shown.`
              : `"${plan.name}" was not found in the catalog for this card, so sold prices are not shown.`;
          }
        }
        if (parallelPicker) {
          parallelPicker.needsPick = plan.mode === "blocked";
          parallelPicker.selectedId = plan.mode === "blocked" ? null : parallelId;
          parallelPicker.reason = plan.mode === "blocked" ? catalog.parallelComps.reason : null;
          // Priced as Base, but the card also comes in unnumbered colors the photo read can miss
          // (e.g. a pink Elite Series read as base): say so and keep the menu open.
          if (plan.mode === "base") {
            const colors = parallelPicker.options.filter((o) => o.id !== "null" && !o.numberedTo
              && !/\b(auto|autograph|signature|signatures|patch|relic|jersey|memorabilia)\b/i.test(o.name)).map((o) => o.name);
            if (colors.length) parallelPicker.baseColors = colors.slice(0, 8);
          }
        }
        // Pricing safety v3: the title-match fallback ("externalCovers") is removed, and no sold request is
        // made here. The evidence is recorded and the single gated request runs after serial confirmation.
        if (plan.mode === "blocked") {
          Object.assign(comps, { ...calculateCompStats([]), items: [], status: "parallel_not_confirmed", error: catalog.parallelComps.reason });
        }
        pricingCtx = {
          cardId: pricingCardId, mode: plan.mode, parallelId, list: Array.isArray(list) ? list : null,
          cardIsAuto: info && !info.error ? info.isAuto : null,
          fieldStatusBefore,
          pidStatus: v2Mode === "primary" ? (v2?.parallel?.status || verification.parallelId?.status) : verification.parallelId?.status,
          catalogParallel: catalog.parallelComps?.status === "matched" ? catalog.parallelComps.catalogParallel : null,
          parallelName: catalog.parallelComps?.catalogParallel?.name || plan.name || null,
          base: {
            noFinishSeen: !cleanPart(scanResult.parallel) || /^(base|none)$/i.test(cleanPart(scanResult.parallel)),
            // The checklist resolvers report a proven base card as status "base" (no serial, colour or special
            // finish against the product's checklist). Any parallel-like status from either resolver contradicts it.
            checkSaysBase: !String(combinedCheck?.parallelColor || "").trim()
              && [verification.parallelId?.status, v2?.parallel?.status].includes("base")
              && ![verification.parallelId?.status, v2?.parallel?.status].some((st) =>
                ["confirmed", "confirmed_by_tiebreak", "probable", "ambiguous", "single_source", "unconfirmed"].includes(st)),
            catalogHasBaseLookalike: shinyLookalikes.length > 0 || colorVersions.length > 0,
          },
        };
      }
      // When independent magnified-photo reads agree, preserve that evidence in the
      // displayed verification status (a stale earlier pipeline may say unconfirmed).
      if ((serialPhotoRetry?.serial || closeupSerial) && serialValue(scanResult.serialNumber)) {
        const verifiedStamp = serialPhotoRetry?.serial || closeupSerial;
        // A conflicting full-card reading is a warning, not proof that two
        // matching magnified AI reads are correct. Never show green confirmation.
        const serialConflict = [mainSerial, checkA, checkB].some((read) =>
          read && (read.num !== verifiedStamp.num || read.den !== verifiedStamp.den));
        const parsedStamp = serialValue(scanResult.serialNumber);
        if (parsedStamp.num === verifiedStamp.num && parsedStamp.den === verifiedStamp.den) {
          for (const fields of [pipeline?.fields, v2?.pipeline?.fields]) {
            if (fields?.serial) fields.serial = { ...fields.serial, value: scanResult.serialNumber,
              status: serialConflict ? "unconfirmed" : "confirmed", printRunConfirmed: !serialConflict,
              basis: serialConflict ? "Conflicting full-card and magnified serial reads; inspect digits." : "Two independent reads of enlarged card photo." };
          }
        }
      }
      // A normal two-reader serial agreement is also valid confirmation.
      // The earlier verification pipeline can remain stale even when both
      // independent full-card readers agree with the final printed stamp.
      const finalStamp = serialValue(scanResult.serialNumber);
      const fullA = serialValue(combinedCheck?.stampedSerial);
      const fullB = serialValue(strongCheck?.stampedSerial);
      // Two distinct full-card readers may corroborate a stamp even when
      // the third reader returns no serial. A conflicting valid read always
      // blocks confirmation; the catalog print run never counts as a read.
      const fullReads = [mainSerial, fullA, fullB].filter(Boolean);
      const matchingFullReads = finalStamp && fullReads.filter((read) =>
        read.num === finalStamp.num && read.den === finalStamp.den).length;
      const conflictingFullRead = finalStamp && fullReads.some((read) =>
        read.num !== finalStamp.num || read.den !== finalStamp.den);
      const fullAgree = Boolean(finalStamp && matchingFullReads >= 2 && !conflictingFullRead);
      const noConflictingMain = !mainSerial ||
        (mainSerial.num === finalStamp?.num && mainSerial.den === finalStamp?.den);
      const noConflictingCloseup = (!serialPhotoRetry?.serial ||
        (serialPhotoRetry.serial.num === finalStamp?.num && serialPhotoRetry.serial.den === finalStamp?.den)) &&
        (!closeupSerial || (closeupSerial.num === finalStamp?.num && closeupSerial.den === finalStamp?.den));
      if (fullAgree && noConflictingMain && noConflictingCloseup) {
        for (const fields of [pipeline?.fields, v2?.pipeline?.fields]) {
          if (fields?.serial) fields.serial = { ...fields.serial,
            value: scanResult.serialNumber, status: "confirmed", printRunConfirmed: true,
            basis: "Two independent full-card serial reads agree with the final stamp." };
        }
      }
      // A unique catalog card and matched parallel provide stronger identity evidence
      // than the generic vision label ("Topps"). Only promote fields when the
      // catalog lookup is unambiguous and the selected parallel actually matches.
      if (identityTrusted && pricingCardId && catalog.detailsLookup?.status === "matched"
          && catalog.detailsLookup.match && catalog.parallelComps?.status === "matched"
          && Number(catalog.parallelComps.catalogParallel?.numberedTo) === Number(scanResult.numberedTo)) {
        const m = catalog.detailsLookup.match;
        // A unique catalog card also verifies its printed checklist number.
        // Do not promote an OCR guess unless the catalog number matches it.
        const catalogNumber = String(m.number || "").trim();
        if (catalogNumber && normalizeCode(catalogNumber) === normalizeCode(scanResult.cardNumber)) {
          for (const fields of [pipeline?.fields, v2?.pipeline?.fields]) {
            if (fields?.cardNumber) fields.cardNumber = { value: scanResult.cardNumber,
              status: "confirmed", basis: "Unique catalog card with matching checklist number." };
            if (fields?.number) fields.number = { value: scanResult.cardNumber,
              status: "confirmed", basis: "Unique catalog card with matching checklist number." };
          }
        }
        const year = Number(m.year);
        if (year >= 1880 && year <= new Date().getFullYear() + 1) {
          scanResult.year = year;
          if (pipeline?.fields?.year) pipeline.fields.year = { value: year, status: "confirmed", basis: "Unique catalog card match." };
          if (v2?.pipeline?.fields?.year) v2.pipeline.fields.year = { value: year, status: "confirmed", basis: "Unique catalog card match." };
        }
        const release = String(m.release || "").trim().replace(/^(topps\s+){2,}/i, "Topps ");
        if (release && /[a-z]/i.test(release)) {
          scanResult.set = release.replace(/^topps\s+/i, "");
          if (pipeline?.fields?.set) pipeline.fields.set = { value: release, status: "confirmed", basis: "Unique catalog card match." };
          if (v2?.pipeline?.fields?.set) v2.pipeline.fields.set = { value: release, status: "confirmed", basis: "Unique catalog card match." };
        }
        const pname = catalog.parallelComps.catalogParallel?.name;
        if (pname) {
          scanResult.parallel = pname;
          for (const f of [pipeline?.fields, v2?.pipeline?.fields]) if (f?.parallel)
            f.parallel = { value: pname, status: "confirmed", basis: "Matched catalog parallel and serial print run." };
        }
      }
      // Recompute verification summaries after catalog promotions. The pipeline
      // was built earlier, so its original unconfirmed list is otherwise stale.
      for (const result of [pipeline, v2?.pipeline]) {
        if (!result?.fields) continue;
        const keys = ["player","year","set","cardNumber","parallel","serial"];
        result.unconfirmed = keys.filter((key) => result.fields[key]?.status !== "confirmed");
        result.allConfirmed = result.unconfirmed.length === 0;
      }
      // ---- Pricing decision (pricing safety v3): eligibility E1–E7, one gate, capped requests, exact records ----
      // Backstop: without the detail check (empty, cut-off or failed answer) the parallel and print run are unknown,
      // so no sold-price lookup may run at all.
      if (pricingLocal.pass && pricingCtx && pricingCtx.mode !== "blocked" && combinedCheck) {
        const effective = v2Mode === "primary" && v2?.pipeline ? v2.pipeline : pipeline;
        const serialField = effective?.fields?.serial;
        pricingEligible = pricingEligibility({
          verificationStatus: verification.status, scan: scanResult, catalogConfigured: cardsightConfigured(),
          details: catalog.detailsLookup?.status === "matched" ? catalog.detailsLookup
            : (catalog.status === "accepted" && catalog.match?.id === pricingCtx.cardId
              ? { status: "matched", match: { id: catalog.match.id, name: catalog.match.name, number: catalog.match.number } } : null),
          photoMatchCardId: catalog.status === "accepted" ? catalog.match?.id || null : null,
          parallel: pricingCtx.mode === "base"
            ? { mode: "base", base: pricingCtx.base }
            : { mode: pricingCtx.mode, fieldStatus: pricingCtx.fieldStatusBefore, pidStatus: pricingCtx.pidStatus, catalogParallel: pricingCtx.catalogParallel },
          serial: { serialNumber: scanResult.serialNumber || null, numberedTo: scanResult.numberedTo || null,
            confirmed: serialField?.status === "confirmed" },
        });
        const daily = () => takeDailyPricing(dailyPricingStore(), "P", { limit: DAILY_PRICING_LIMIT });
        const sold = await requestExactSales(pricingEligible.gateInput, async () => {
          if (!budget.take("P:cardsightSold")) return { blocked: "scan_limit_reached" };
          const d = await daily();
          if (!d.allowed) return { blocked: d.reason };
          return cardsightSoldComps(pricingCtx.cardId, { parallelId: pricingCtx.parallelId, parallels: pricingCtx.list,
            cardIsAuto: pricingCtx.cardIsAuto }).catch((e) => ({ error: e.message, count: 0 }));
        });
        pricingDecision = { ...sold.decision };
        if (sold.called && sold.result?.blocked) pricingDecision = { allowed: false, reason: sold.result.blocked };
        mark("soldComps");
        if (pricingDecision.allowed && sold.result && !sold.result.error) {
          // Safeguard: every record must match the exact card and parallel before it counts.
          const exact = exactCardsightRecords(sold.result.items, { cardId: pricingCtx.cardId, parallelId: pricingCtx.parallelId,
            parallels: pricingCtx.list || [], cardIsAuto: pricingCtx.cardIsAuto === true });
          catalogSold = { ...sold.result, ...summarizeSales(exact), parallelName: pricingCtx.parallelId !== "null" ? pricingCtx.parallelName : null,
            excludedRecords: (sold.result.items || []).length - exact.length };
          // Second source only when the catalog found no exact sales; same gate, own cap, same daily ceiling.
          if (!catalogSold.count && cardApiConfigured() && budget.take("P:thecardapiSold")) {
            const d = await daily();
            if (d.allowed) {
              const found = await fetchCardApiComps({ ...scanResult, parallel: pricingCtx.parallelId === "null" ? null : pricingCtx.parallelName },
                comps.sourceUrl, comps.searchUrl).catch((e) => ({ error: e.message, items: [] }));
              const items = exactCardApiRecords(found.items, { parallelName: pricingCtx.parallelId === "null" ? null : pricingCtx.parallelName,
                numberedTo: scanResult.numberedTo });
              if (items.length) Object.assign(comps, found, { ...calculateCompStats(items), items, status: "comps_found", error: null });
            }
          }
        } else if (sold.called && sold.result?.error) {
          catalogSold = { count: 0, error: sold.result.error };
        }
        catalog.soldLookup = { cardId: pricingCtx.cardId, parallelId: pricingCtx.parallelId, count: catalogSold?.count || 0,
          error: catalogSold?.error || null, decision: pricingDecision.reason };
      }
      // Always state why pricing did not run (a decision left "not_evaluated" means the catalog step stopped it).
      if (pricingLocal.pass && pricingDecision.reason === "not_evaluated") {
        const why = !pricingCtx ? "catalog_card_not_unique" : pricingCtx.mode === "blocked" ? "parallel_not_confirmed" : !combinedCheck ? "detail_check_unavailable" : "not_evaluated";
        pricingDecision = { allowed: false, reason: why };
        if (!pricingEligible.reasons.length) pricingEligible = { eligible: false, reasons: [why] };
      }
      catalog.pricing = { eligible: pricingEligible.eligible, reasons: pricingEligible.reasons, decision: pricingDecision, budget: budget.snapshot() };
      if (!pricingDecision.allowed) {
        Object.assign(comps, { ...calculateCompStats([]), items: [], count: 0,
          status: comps.status === "parallel_not_confirmed" ? comps.status : "exact_match_unverified",
          error: comps.status === "parallel_not_confirmed" ? comps.error
            : "No price shown: the exact card and parallel could not be verified (" + (pricingDecision.reason || "not eligible") + ")." });
        catalogSold = null;
      }
      await compsReady;
      // Completed catalog auctions take precedence over blocked or incomplete
      // eBay scraping. Update comps BEFORE computing the market summary.
      if (catalogSold?.count && Array.isArray(catalogSold.items) && catalogSold.items.length) {
        Object.assign(comps, { min: catalogSold.min, max: catalogSold.max, median: catalogSold.median, count: catalogSold.count,
          mean: catalogSold.mean, coverageNote: catalogSold.coverageNote, warnings: catalogSold.warnings, fetchedAt: catalogSold.fetchedAt, latestSaleDate: catalogSold.latestSaleDate,
          items: catalogSold.items, source: catalogSold.source, status: "comps_found", error: null, parallelName: catalogSold.parallelName || null });
      }
      // Trust rule: NEVER value any serial-numbered card from a broad
      // sample unless the serial evidence AND the exact print-run parallel match.
      // This applies to non-autographs as well as autographs.
      const serialField = (v2Mode === "primary" ? v2?.pipeline?.fields?.serial : pipeline?.fields?.serial);
      const parallelMatch = catalog.parallelComps?.status === "matched" &&
        Number.isInteger(Number(scanResult.numberedTo)) &&
        Number(catalog.parallelComps?.catalogParallel?.numberedTo) === Number(scanResult.numberedTo);
      // Second-source sales pass only when every kept title names the exact print run and parallel.
      const externalExact = comps.source === "thecardapi_sold" && comps.count > 0 && !catalogSold?.count
        && Boolean(cleanPart(scanResult.parallel)) && !/^(unknown|unconfirmed|base|none)$/i.test(cleanPart(scanResult.parallel))
        && comps.items.every((i) => i.match?.matchedFields?.includes("Print run") && i.match?.matchedFields?.includes("Parallel"));
      if (scanResult.numberedTo &&
          (serialField?.status !== "confirmed" || !(parallelMatch || externalExact))) {
        Object.assign(comps, { ...calculateCompStats([]), items: [], count: 0,
          status: "exact_match_unverified",
          error: "Numbered card: stamped serial and exact parallel must both be verified before showing sold-price statistics." });
        catalogSold = null;
      }
      market = buildMarket(comps, ebayMatches, catalogSold);
    } catch (e) {
      console.error("market error:", e);
    }

    // Final response safety net: never let catalog pricing bypass an
    // unverified identity or a numbered-card exact-match failure.
    // Active listings remain visible strictly as asking prices, not value.
    await compsReady;
    const soldBlocked = !pricingDecision.allowed || comps.status === "exact_match_unverified";
    if (soldBlocked && market?.sold) {
      market.sold = {
        kind: "sold",
        source: "verification_gate",
        status: !identityTrusted ? "identity_unverified" : "exact_match_unverified",
        count: 0,
        min: null,
        median: null,
        max: null,
        items: [],
        error: !identityTrusted
          ? "Identity unverified; sold-price estimates are unavailable."
          : "Exact numbered parallel not verified; no sold-price estimate.",
        note: "No estimated value until the exact card is verified.",
      };
    }

    const readoutSummary = identityTrusted
      ? buildReadoutSummary(scanResult, comps)
      : verification.status === "rejected"
      ? `Scan rejected: ${verification.rejected.join(" ")} Rescan the front and back straight-on in bright light.`
      : "Identification needs review. I could not reliably verify the player, set, or card number. Rescan the front and back in bright light with the nameplate and card number fully visible.";

    const legacySummary = comps.count
      ? `Min ${formatMoney(comps.min)} | Median ${formatMoney(
          comps.median,
        )} | Max ${formatMoney(comps.max)} | ${
          comps.count
        } sold`
      : "No prices auto-pulled. Use the sold-comps link below.";

    scanReservation = null; // A completed result legitimately consumes one scan.
    logScanSummary({ startedAt, phases: { ...phases, serialDiag }, scanResult, verification, confidence, comps, market, identityTrusted, pricingLocal, catalog, photoColor: combinedCheck?.parallelColor });
    const keep = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k] ?? null]));
    const cardsightCalls = takeCardsightCalls();
    const [scanLogId] = await Promise.all([writeScanLog({
      user_id: member?.id || null, ms: Date.now() - startedAt, phases: { ...phases, cardsightCalls, ...openaiRequestCounts(currentSpendGuard()), serialRetryTargeted: serialPhotoRetry?.targeted ? 1 : 0,
        serialDiag: { ...serialDiag, final: { serial: diagSerial(scanResult.serialNumber), numberedTo: Number.isInteger(scanResult.numberedTo) ? scanResult.numberedTo : null },
          // Every serial / numbered-to warning the scan produced, from any step, in order (sanitized): the full trail
          // of why a serial was kept or removed, including removals made before the serial checks.
          warnings: (verification?.warnings || []).filter((w) => /serial|numbered-to|numbered to/i.test(String(w))).slice(0, 12).map(diagReason) } },
      card: keep(scanResult, ["year", "brand", "set", "player", "cardNumber", "parallel", "numberedTo", "serialNumber", "autograph", "memorabilia", "rookie"]),
      verification: verification?.status ?? null, confidence: confidence ?? null,
      catalog_card_id: catalog?.soldLookup?.cardId || catalog?.match?.id || catalog?.detailsLookup?.match?.id || null,
      catalog_match: catalog?.match || catalog?.detailsLookup?.match || null,
      parallel_id: catalog?.soldLookup?.parallelId || null,
      parallel_name: catalog?.parallelComps?.name || null,
      comps: keep(comps, ["source", "status", "count", "min", "median", "max"]),
    }), countApiCalls("cardsight", cardsightCalls), countApiCalls("thecardapi", comps.cardApiRows || 0)]);
    if (scanClaim) {
      currentSpendGuard()?.stop("claim_finished"); // no paid request after the claim is done
      if (!(await finishScanClaim(scanClaim, scanLogId || null))) console.warn("scan claim: finish not applied (lease expired, replaced or unavailable)");
      scanClaim = null;
    }
    // Final backstop: prices survive only with an allowed gate decision and a clean identity.
    return res.status(200).json(reconcileScanResponse({
      pricingDecision,
      pricing: { eligible: pricingEligible.eligible, reasons: pricingEligible.reasons, requests: budget.snapshot(), spend: currentSpendGuard()?.snapshot() || null },
      results: "Scan completed successfully.",
      scanLogId,
      // Offer, never assume: when no photo read saw a card number, tell the app what would let the owner continue.
      ...(numberReadsEmpty && manualNumber?.status !== "accepted" ? { manualEntry: {
        field: "cardNumber",
        reason: "The card number could not be read from the photos (it may be covered by a sticker or glare).",
        needs: ["the card number as printed", `a link to the official manufacturer checklist listing that number (https on ${MANUFACTURER_HOSTS.join(", ")})`, "the product name as printed, starting with its year"],
        costsAnotherScan: true,
        ...(manualNumber ? { previousAttempt: manualNumber } : {}),
      } } : {}),
      ...(manualNumber ? { manualNumber } : {}),
      scan: scanResult,
      memorabiliaEvidence: describeMemorabiliaEvidence(scanResult.notes, scanResult),
      confidence,
      verification,
      comps: {
        min: comps.min,
        max: comps.max,
        median: comps.median,
        mean: comps.mean, coverageNote: comps.coverageNote, warnings: comps.warnings, fetchedAt: comps.fetchedAt, latestSaleDate: comps.latestSaleDate,
        count: comps.count,
        currency: comps.currency,
        items: comps.items,
        matchAudit: comps.source === "ebay_sold" || comps.source === "thecardapi_sold" ? comps.matchAudit || null : null,
        source: comps.source,
        url: comps.sourceUrl,
        searchUrl: comps.searchUrl,
        status: comps.status,
        error: comps.error,
      },
      pipeline: v2Mode === "primary" && v2?.pipeline ? v2.pipeline : pipeline,
      ...(v2Mode !== "off" ? { v2: { mode: v2Mode, ...v2, pipelineV1: pipeline, ...(v2Mode === "shadow" ? { debug: { raw: rawReads } } : {}) } } : {}),
      market,
      parallelPicker,
      versionPicker: identityTrusted ? versionPicker : null,
      integrations: integrationStatus({ cardsight: cardsightConfigured(), ebay: ebayConfigured() }),
      readoutSummary,
      alternates: identityTrusted ? alternates : [],
      soldComps: {
        query,
        url: comps.searchUrl,
        summary: legacySummary,
      },
    }));
  } catch (err) {
    console.error("scan error:", err);
    if (scanClaim) { currentSpendGuard()?.stop("claim_released"); await releaseScanClaim(scanClaim); } // a failed scan gives ITS claim back so the owner can retry
    if (scanReservation) {
      try {
        await releaseScan(scanReservation.userId, scanReservation.requestId);
      } catch (refundErr) {
        console.error("Could not release failed scan reservation:", refundErr);
      }
    }
    // Never expose provider billing, authentication, or internal stack details.
    // Spending guard refused a paid request the scan could not do without (e.g. the main AI read): say so plainly.
    if (err?.code === "spend_refused") {
      return res.status(503).json({ results: "Scan failed.", code: "spending_paused", spend: currentSpendGuard()?.snapshot() || null,
        error: "Scanning is paused: the daily spending limit is reached or paid requests are switched off. This attempt is not meant to use a scan." });
    }
    if (err?.code === "provider_unavailable") return res.status(503).json({ error: "Scanning is temporarily unavailable.", code: "provider_unavailable" });
    const rateLimited = err?.status === 429 || err?.code === "insufficient_quota";
    return res.status(rateLimited ? 503 : 500).json({
      results: "Scan failed.",
      error: rateLimited
        ? "Scanning is temporarily unavailable. Please try again later; this failed attempt is not meant to use a scan."
        : "The scan could not be completed. Please retry with clear front and back photos.",
    });
  }
}
