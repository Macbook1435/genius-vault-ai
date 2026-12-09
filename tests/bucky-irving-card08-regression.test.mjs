// Offline regression for the Bucky Irving card 08 TEST scans (2026-12-09, deployment dc7af33). No AI, no network.
// Answer key (already recorded in tests/result-screen-honesty.browser.mjs): 2024 Topps Resurgence Rookie Signatures
// RRS-BI, with a sticker over the printed card number. The live scan returned year 2025, set "Resurgence Football",
// card number blank.
//
// What these tests pin down:
//  1. Card number: every read saw nothing (the sticker hides it), so the number must stay blank and unconfirmed.
//     This part of the live result is CORRECT behaviour, not a scanner miss.
//  2. Year: a © 2025 line fits a 2025 product released in 2025 AND a 2024 product released in 2025. The registry
//     only has 2025 Topps Resurgence Football, so the pipeline "confirms" 2025 by elimination. That is the wrong-year
//     bug. Test 2 is marked todo: it documents the expected behaviour and fails on today's code without failing CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runPipelineV2 } from "../api/_lib/pipeline-v2.js";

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

test("card 08: © 2025 alone must not confirm year 2025 when the 2024 edition is not in the registry",
  { todo: "wrong-year bug: copyright year Y also fits a year Y-1 product; registry has only 2025 Resurgence" },
  async () => {
    const r = await run();
    assert.notEqual(r.pipeline.fields.year?.status === "confirmed" && r.pipeline.fields.year?.value === 2025, true,
      "year 2025 confirmed by elimination; the card is 2024");
    assert.notEqual(r.pipeline.fields.set?.status, "confirmed", "set confirmed from the wrong year's checklist");
  });
