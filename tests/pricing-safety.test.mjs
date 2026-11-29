// Pricing safety v3 — unit tests for the new pure modules. Offline; no network.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { exactPricingGate, requestExactSales } from "../api/_lib/exact-pricing-gate.js";
import { localPricingChecks, pricingEligibility } from "../api/_lib/pricing-eligibility.js";
import { createScanBudget, takeDailyPricing, SCAN_CAPS } from "../api/_lib/request-budget.js";
import { exactCardsightRecords, exactCardApiRecords } from "../api/_lib/exact-sold-records.js";
import { reconcileScanResponse } from "../api/_lib/scan-response-policy.js";

// Any network attempt fails these tests.
const attempts = [];
net.Socket.prototype.connect = function (...a) { attempts.push(a); throw new Error("network blocked"); };
globalThis.fetch = async (u) => { attempts.push(String(u)); throw new Error("network blocked"); };

const scan = (over = {}) => ({ player: "Mason Graham", cardNumber: "BCP-1", parallel: "Red",
  evidence: { playerNameText: "Mason Graham", cardNumberText: "BCP-1" }, ...over });
const details = { status: "matched", match: { id: "card-1", name: "Mason Graham", number: "BCP-1" } };
const redParallel = { mode: "parallel", fieldStatus: "confirmed", pidStatus: "confirmed", catalogParallel: { id: "red-id", numberedTo: 5 } };
const goodSerial = { serialNumber: "3/5", numberedTo: 5, confirmed: true };
const eligibleInput = (over = {}) => ({ verificationStatus: "verified", scan: scan(), catalogConfigured: true,
  details, photoMatchCardId: "card-1", parallel: redParallel, serial: goodSerial, ...over });

test("local checks: only verified identities with readable, agreeing printed text pass (E1, E2)", () => {
  assert.equal(localPricingChecks({ verificationStatus: "verified", scan: scan() }).pass, true);
  for (const status of ["likely", "needs_review", "rejected", undefined]) {
    assert.equal(localPricingChecks({ verificationStatus: status, scan: scan() }).pass, false, String(status));
  }
  for (const evidence of [{ playerNameText: "Someone Else", cardNumberText: "BCP-1" },
    { playerNameText: "Mason Graham", cardNumberText: "BCP-2" }, { cardNumberText: "BCP-1" }, {}]) {
    assert.equal(localPricingChecks({ verificationStatus: "verified", scan: scan({ evidence }) }).pass, false);
  }
});

test("eligibility: a fully evidenced numbered parallel is eligible and the gate allows it", () => {
  const e = pricingEligibility(eligibleInput());
  assert.equal(e.eligible, true, e.reasons.join());
  assert.equal(exactPricingGate(e.gateInput).allowed, true);
});

test("eligibility: four AI identifiers alone are not enough (E3)", () => {
  for (const over of [{ details: { status: "ambiguous" } }, { details: { status: "error" } },
    { details: { status: "matched", match: { id: "card-1", name: "Mason Graham", number: "BCP-9" } } },
    { details: { status: "matched", match: { id: "card-1", name: "Someone Else", number: "BCP-1" } } },
    { photoMatchCardId: "card-2" }, { catalogConfigured: false }]) {
    const e = pricingEligibility(eligibleInput(over));
    assert.equal(e.eligible, false, JSON.stringify(over));
    assert.equal(exactPricingGate(e.gateInput).allowed, false, JSON.stringify(over));
  }
});

test("eligibility: parallel needs two confirmations and a catalog parallel; base needs positive proof (E4)", () => {
  for (const p of [{ ...redParallel, pidStatus: "probable" }, { ...redParallel, fieldStatus: "unconfirmed" },
    { ...redParallel, catalogParallel: null }, { mode: "probable" }, undefined]) {
    assert.equal(pricingEligibility(eligibleInput({ parallel: p })).eligible, false);
  }
  const base = (b) => ({ mode: "base", base: b });
  const noSerial = { serialNumber: null, numberedTo: null, confirmed: false };
  assert.equal(pricingEligibility(eligibleInput({ parallel: base({ noFinishSeen: true, checkSaysBase: true, catalogHasBaseLookalike: false }), serial: noSerial })).eligible, true);
  for (const b of [{ noFinishSeen: true, checkSaysBase: true, catalogHasBaseLookalike: true },
    { noFinishSeen: false, checkSaysBase: true, catalogHasBaseLookalike: false }, { noFinishSeen: true, checkSaysBase: false, catalogHasBaseLookalike: false }, {}]) {
    assert.equal(pricingEligibility(eligibleInput({ parallel: base(b), serial: noSerial })).eligible, false, JSON.stringify(b));
  }
});

test("gate: missed, invented and mismatched serial stamps block pricing (E5, E6)", () => {
  const g = (serial, parallel = redParallel) => exactPricingGate(pricingEligibility(eligibleInput({ serial, parallel })).gateInput);
  assert.equal(g({ serialNumber: null, numberedTo: null, confirmed: false }).reason, "serial_missed");
  assert.equal(g({ ...goodSerial, confirmed: false }).allowed, false);
  assert.equal(g({ serialNumber: "3/10", numberedTo: 10, confirmed: true }).reason, "serial_stamp_mismatch");
  const unnumbered = { ...redParallel, catalogParallel: { id: "red-id", numberedTo: null } };
  assert.equal(g(goodSerial, unnumbered).reason, "serial_on_unnumbered_parallel");
});

test("requestExactSales never calls the request function when blocked", async () => {
  let calls = 0;
  const r = await requestExactSales(pricingEligibility(eligibleInput({ verificationStatus: "likely" })).gateInput, () => { calls++; });
  assert.equal(r.called, false); assert.equal(calls, 0);
});

test("budget: per-scan caps per class; unknown kinds and removed eBay paths are refused", () => {
  const b = createScanBudget();
  assert.equal(b.take("V:findByDetails"), true); assert.equal(b.take("V:findByDetails"), true);
  assert.equal(b.take("V:findByDetails"), false);
  assert.equal(b.take("V:cardInfo"), true); assert.equal(b.take("V:cardInfo"), false);
  assert.equal(b.take("P:cardsightSold"), true); assert.equal(b.take("P:cardsightSold"), false);
  assert.equal(b.take("P:thecardapiSold"), true); assert.equal(b.take("P:thecardapiSold"), false);
  assert.equal(b.take("P:ebaySold"), false); assert.equal(b.take("P:ebayActive"), false);
  assert.equal(b.take("P:somethingNew"), false);
  assert.equal(b.counts("V:"), 3); assert.equal(b.counts("P:"), 2);
  assert.equal(SCAN_CAPS["P:ebaySold"], 0);
});

test("daily ceiling fails closed without an atomic store; respects the store's answer", async () => {
  assert.equal((await takeDailyPricing(null, "P:cardsightSold", { limit: 200 })).reason, "daily_budget_unavailable");
  assert.equal((await takeDailyPricing({ take: async () => true }, "P:cardsightSold", {})).reason, "daily_budget_not_set");
  assert.equal((await takeDailyPricing({ take: async () => false }, "P:cardsightSold", { limit: 200 })).reason, "daily_budget_reached");
  assert.equal((await takeDailyPricing({ take: async () => { throw new Error("db"); } }, "P:x", { limit: 200 })).reason, "daily_budget_error");
  // A correct atomic store never lets simultaneous scans exceed the limit.
  let used = 0; const store = { take: async (_k, n, limit) => (used + n <= limit ? ((used += n), true) : false) };
  const results = await Promise.all(Array.from({ length: 10 }, () => takeDailyPricing(store, "P:cardsightSold", { limit: 3 })));
  assert.equal(results.filter((r) => r.allowed).length, 3); assert.equal(used, 3);
});

test("exact records: CardSight sales must match the exact card and parallel by tag and title", () => {
  const parallels = [{ id: "red-id", name: "Red Refractor", numberedTo: 5 }, { id: "gold-id", name: "Gold Refractor", numberedTo: 50 }];
  const recs = [
    { title: "2025 Bowman Mason Graham BCP-1 Red Refractor /5", parallel_id: "red-id", card_id: "card-1", price: 500 },
    { title: "2025 Bowman Mason Graham BCP-1 Red Refractor 2/5", card_id: "card-1", price: 450 },          // untagged, title exact
    { title: "2025 Bowman Mason Graham BCP-1 Gold Refractor /50", parallel_id: "gold-id", card_id: "card-1", price: 90 },
    { title: "2025 Bowman Mason Graham BCP-1 Red Refractor /5", parallel_id: "red-id", card_id: "card-2", price: 999 }, // other card
    { title: "2025 Bowman Mason Graham BCP-1 Gold Refractor /50", parallel_id: "red-id", card_id: "card-1", price: 80 },  // tag/title disagree
    { title: "PSA 10 2025 Bowman Mason Graham BCP-1 Red Refractor /5", parallel_id: "red-id", card_id: "card-1", price: 2000 }, // graded
  ];
  const kept = exactCardsightRecords(recs, { cardId: "card-1", parallelId: "red-id", parallels });
  assert.deepEqual(kept.map((r) => r.price), [500, 450]);
  assert.deepEqual(exactCardsightRecords(recs, { cardId: null, parallelId: "red-id", parallels }), []);
});

test("exact records: TheCardAPI titles must name player, number, set, year (+ parallel, + print run)", () => {
  const item = (f, matched = true) => ({ price: 10, match: { matched, matchedFields: f } });
  const all = ["Player", "Card number", "Set", "Year", "Parallel", "Print run"];
  const items = [item(all), item(all.filter((f) => f !== "Print run")), item(all.filter((f) => f !== "Year")), item(all, false)];
  assert.equal(exactCardApiRecords(items, { parallelName: "Red Refractor", numberedTo: 5 }).length, 1);
  assert.equal(exactCardApiRecords(items, { parallelName: "Base", numberedTo: null }).length, 2);
});

// Replacements for the three safeSoldResponse tests from phase3-pricing-negative-paths (for review).
const sales = () => ({ status: "comps_found", count: 2, min: 10, max: 900, median: 455, mean: 455, items: [{ price: 10 }, { price: 900 }] });
const response = (over = {}) => ({ scan: scan(), verification: { status: "verified" }, confidence: "high",
  comps: sales(), market: { sold: sales(), active: { count: 1, items: [{ askingPrice: 75 }] } }, soldComps: { summary: "455" }, ...over });

test("backstop: prices without an allowed gate decision are blanked (replaces 'catalog failure' test)", () => {
  const out = reconcileScanResponse(response());
  assert.equal(out.comps.count, 0); assert.equal(out.comps.median, null); assert.deepEqual(out.comps.items, []);
  assert.equal(out.market.sold.count, 0); assert.equal(out.market.sold.max, null); assert.equal(out.market.active.count, 1);
  const blocked = reconcileScanResponse(response({ pricingDecision: { allowed: false, reason: "parallel_unverified" } }));
  assert.equal(blocked.market.sold.median, null);
});

test("backstop: identity conflict blanks prices even with an allowed decision (replaces 'rejected identity' test)", () => {
  const out = reconcileScanResponse(response({ pricingDecision: { allowed: true }, scan: scan({ evidence: { playerNameText: "Wrong Person", cardNumberText: "BCP-1" } }) }));
  assert.equal(out.comps.mean, null); assert.equal(out.verification.status, "needs_review"); assert.deepEqual(out.alternates, []);
});

test("backstop: an allowed decision with clean identity keeps the exact sales (replaces 'trusted exact variant' test)", () => {
  const out = reconcileScanResponse(response({ pricingDecision: { allowed: true } }));
  assert.equal(out.comps.median, 455); assert.equal(out.market.sold.count, 2);
  assert.equal(out.verification.approvalAllowed, false); assert.equal(out.verification.autoApproved, false);
});

test("backstop: the picker never carries a selection or prices", () => {
  const out = reconcileScanResponse(response({ pricingDecision: { allowed: true }, parallelPicker: { selectedId: "gold-id", needsPick: true, options: [{ id: "gold-id", name: "Gold" }] } }));
  assert.equal(out.parallelPicker.selectedId, null); assert.equal(out.parallelPicker.needsPick, false);
});

test("no network was attempted by any of these tests", () => { assert.deepEqual(attempts, []); });
