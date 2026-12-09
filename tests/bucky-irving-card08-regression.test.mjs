// Offline regression for the Bucky Irving card 08 TEST scans (2026-12-09, deployment dc7af33). No AI, no network.
// Answer key (already recorded in tests/result-screen-honesty.browser.mjs): 2024 Topps Resurgence Rookie Signatures
// RRS-BI, with a sticker over the printed card number. The live scan returned year 2025, set "Resurgence Football",
// card number blank.
//
// What these tests pin down:
//  1. Card number: every read saw nothing (the sticker hides it), so the number must stay blank and unconfirmed.
//     This part of the live result is CORRECT behaviour, not a scanner miss.
//  2. Year: a © 2025 line fits a 2025 product released in 2025 AND a 2024 product released in 2025. The registry
//     only had 2025 Topps Resurgence Football, so the pipeline "confirmed" 2025 by elimination. Fixed 2026-12-09 by
//     (a) the verified 2024 Topps Resurgence checklist and (b) the release-year rule in api/_lib/release-year.js:
//     a © year only rules products out; only a printed product line or an exact catalog match confirms a year.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runPipelineV2 } from "../api/_lib/pipeline-v2.js";
import { productLineYear, resolveProductLineYear } from "../api/_lib/release-year.js";
import { getProduct } from "../api/_lib/checklist-registry.js";
import { fitsFormat } from "../api/_lib/card-number.js";

// Reads shaped like the live scan (gv_scan_log row 2026-12-09 16:43 ET). Text only; values come from the logged
// result and the answer key, nothing invented about the card beyond what those two sources say.
const scan = {
  player: "BUCKY IRVING", year: 2025, brand: "TOPPS", set: "Resurgence", cardNumber: null, parallel: null,
  numberedTo: null, serialNumber: null, rookie: true, autograph: true, memorabilia: false,
};
const raw = {
  main: { ...scan, evidence: { playerNameText: "BUCKY IRVING", copyrightLineText: "© 2025 The Topps Company, Inc.", cardNumberText: null } },
  combined: { playerNameText: "BUCKY IRVING", cardNumberText: null, jerseyNumberText: null, copyrightYearSeen: "2025",
    sport: "football", parallelColor: null, parallelFinish: "unknown", stampedSerial: null },
  strong: { playerNameText: "BUCKY IRVING", cardNumberText: null, jerseyNumberText: null, copyrightYearText: "2025",
    productYearText: null, stampedSerial: null },
};
const verification = { identity: {}, outside: { catalog: { status: "not_configured" } }, parallelId: { status: "none" } };
const run = () => runPipelineV2({ scan: structuredClone(scan), raw: structuredClone(raw), verification, serialImage: false, tiebreak: null });

test("card 08: number hidden by a sticker -> card number stays blank and unconfirmed", async () => {
  const r = await run();
  assert.equal(r.scan.cardNumber ?? null, null);
  assert.notEqual(r.pipeline.fields.cardNumber?.status, "confirmed");
});

test("card 08: no serial seen is never reported as a confirmed serial", async () => {
  const r = await run();
  assert.equal(r.scan.serialNumber ?? null, null);
  assert.notEqual(r.pipeline.fields.serial?.status, "confirmed");
});

test("card 08: © 2025 alone must not confirm year 2025 (the card is 2024 Topps Resurgence)", async () => {
    const r = await run();
    assert.notEqual(r.pipeline.fields.year?.status === "confirmed" && r.pipeline.fields.year?.value === 2025, true,
      "year 2025 confirmed by elimination; the card is 2024");
    assert.notEqual(r.pipeline.fields.set?.status, "confirmed", "set confirmed from the wrong year's checklist");
  });

// ---------- Release-year rule, all cards (not specific to this card) ----------
test("product-line year: only a printed product line names a year; © lines and bare years do not", () => {
  assert.equal(productLineYear("2023 PANINI - FLAWLESS FOOTBALL"), 2023);
  assert.equal(productLineYear("2024-25 PANINI PRIZM BASKETBALL"), 2024);
  for (const t of ["© 2025 The Topps Company, Inc.", "2025 The Topps Company, Inc.", "(c) 2025 Topps", "2025", "9/14/25", null, ""])
    assert.equal(productLineYear(t), null, String(t));
  assert.deepEqual(resolveProductLineYear(["2023 PANINI - FLAWLESS", "2024 PANINI - FLAWLESS"]).year, null, "disagreeing reads confirm nothing");
});

const chrome = { player: "ALEX DE'MARCO", year: 2025, brand: "Topps", set: "Chrome", cardNumber: "RA-XY5", parallel: null,
  numberedTo: null, rookie: true, autograph: true, serialNumber: null };
const chromeRaw = (productYearText) => ({
  main: { ...chrome, evidence: { playerNameText: "ALEX DEMARCO", copyrightLineText: "© 2025 The Topps Company, Inc." } },
  combined: { playerNameText: "ALEX DEMARCO", cardNumberText: "RA-XY5", copyrightYearSeen: "2025", sport: "football" },
  strong: { playerNameText: "ALEX DEMARCO", cardNumberText: "RA-XY5", copyrightYearText: "2025", productYearText },
});
const runChrome = (pl) => runPipelineV2({ scan: structuredClone(chrome), raw: chromeRaw(pl), verification, serialImage: false, tiebreak: null });

test("any product: a © year that fits only one registered product still does NOT confirm its year or set", async () => {
  const r = await runChrome(null);
  assert.equal(r.product?.id, "2025-topps-chrome-football", "the product is still found as a candidate");
  assert.notEqual(r.pipeline.fields.year.status, "confirmed");
  assert.notEqual(r.pipeline.fields.set.status, "confirmed");
});

test("any product: a printed product line naming the year (and a fitting ©) confirms it", async () => {
  const r = await runChrome("2025 TOPPS CHROME FOOTBALL");
  assert.equal(r.pipeline.fields.year.status, "confirmed");
  assert.equal(r.pipeline.fields.year.value, 2025);
});

test("any product: a product line contradicted by the © read confirms nothing", async () => {
  const r = await runChrome("2023 TOPPS CHROME FOOTBALL");
  assert.notEqual(r.pipeline.fields.year.status, "confirmed");
});

test("2024 Topps Resurgence checklist: RRS-BI fits Resurgence Rookie Signatures; © 2026 rules the 2024 set out", () => {
  const p = getProduct("2024-topps-resurgence-football");
  assert.ok(p, "2024 checklist registered");
  const rrs = p.subsets.find((s) => s.id === "rookie_auto");
  assert.equal(rrs.label, "Resurgence Rookie Signatures");
  assert.ok(fitsFormat("RRS-BI", rrs.numberFormats));
  assert.ok(p.sources.length >= 3);
  assert.ok(!p.copyrightYears.includes(2026));
});
