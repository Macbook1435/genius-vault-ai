// Pricing safety v3, stage 2b: handler-level tests of the real api/scan.js for every pricing pathway
// (v2 cases 1–20 as kept by v3, and v3 cases 25–32). Offline:
// - the AI, upload parser and image library are fakes (tests/helpers), so no OpenAI request exists;
// - every socket is blocked and fetch() answers only from fake routes, recording every request;
// - provider keys are placeholders, and the database host is a fake name answered by a test route.
// Each ineligible case asserts: no sold statistics, a stated reason, zero pricing (class P) requests,
// zero catalog-verification (class V) requests, and no eBay or TheCardAPI host contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, scan, requests, sockets, fakes, hostCalls, FAKE_DB_HOST, claimStore } from "./helpers/scan-harness.mjs";
import { setDailyPricingStoreForTests } from "../api/_lib/request-budget.js";

const CS = "api.cardsight.ai";
const PAID_HOSTS = ["api.cardsight.ai", "www.thecardapi.com", "www.ebay.com", "api.ebay.com", "api.openai.com"];
const CS_KEY = { CARDSIGHT_API_KEY: "cs-placeholder" };

// ---------- Vision answers (what the fake AI "reads" on the card) ----------
function card({ player = "Mason Graham", printedName = "MASON GRAHAM", number = "BCP-1", printedNumber = number,
  checkNumber = printedNumber, strongNumber = checkNumber, parallel = "Red Refractor", parallelText = parallel, color = "red", finish = "plain_refractor",
  serial = "3/5", numberedTo = 5, checkSerials = [serial, serial], yearText = "2025", copyright = "© 2025 The Topps Company, Inc.",
  setText = "Bowman Chrome", autograph = false, tiebreak = null } = {}) {
  const slash = (s) => (s ? [{ text: s, location: "front bottom right", kind: "stamped_serial" }] : []);
  const serialRead = (s) => ({ slashTexts: slash(s), stampedSerial: s, stampedSerialSide: s ? "front" : null, stampedSerialAppearance: s ? "foil" : null });
  const answers = {
    sports_card_identification: { player, year: 2025, brand: "Bowman", set: "Bowman Chrome Prospects", cardNumber: number,
      parallel, serialNumber: serial, numberedTo: serial ? numberedTo : null, autograph, notes: "", matchScore: 0.95,
      evidence: { playerNameText: printedName, cardNumberText: printedNumber, setOrBrandText: setText, yearText,
        copyrightLineText: copyright, serialNumberText: serial, parallelText } },
    combined_check: { cardNumberText: checkNumber, productName: "Bowman Chrome", parallelName: parallelText, playerNameText: printedName,
      brandNameText: "Bowman", parallelColor: color, parallelFinish: finish, ...serialRead(checkSerials[0]) },
    strong_check: { cardNumberText: strongNumber, copyrightYearText: yearText, playerNameText: printedName, ...serialRead(checkSerials[1]) },
  };
  if (tiebreak) answers.parallel_tiebreak = tiebreak;
  return answers;
}
const baseCard = (over = {}) => card({ parallel: null, parallelText: null, color: null, finish: "no_shine", serial: null, ...over });

// ---------- Fake CardSight (catalog + pricing), answered offline ----------
const CARD1 = { id: "card-1", name: "Mason Graham", number: "BCP-1", releaseYear: 2025, releaseName: "Bowman Chrome", setName: "Prospects", attributes: [] };
const RED = { id: "red-id", name: "Red Refractor", numberedTo: 5 };
const GOLD = { id: "gold-id", name: "Gold Refractor", numberedTo: 50 };
const ORANGE = { id: "orange-id", name: "Orange Refractor", numberedTo: 25 };
const day = (n) => new Date(Date.UTC(2026, 10, 20 - n)).toISOString();
const sale = (n, title, price, parallel_id, card_id = "card-1") =>
  ({ title, price, parallel_id, card_id, listing_type: "auction", url: `https://www.ebay.com/itm/${100000 + n}`, date: day(n) });
const T = "2025 Bowman Chrome Mason Graham BCP-1";
// Sales the fake catalog holds for card-1. Only the exact parallel's raw sales may ever be priced.
const SALES = {
  "red-id": [sale(1, `${T} Red Refractor 3/5`, 500, "red-id"), sale(2, `${T} Red Refractor 1/5`, 520, "red-id"),
    sale(3, `${T} Gold Refractor /50`, 80, "red-id") /* tag says red, title says gold: must be excluded */],
  untagged: [sale(4, `${T} Red Refractor /5`, 480, null), sale(5, `${T} Gold Refractor 12/50`, 90, null),
    sale(6, `${T} Orange Refractor /25`, 150, null), sale(7, `${T}`, 12, null), sale(8, `${T} Red Refractor /5`, 9999, "red-id", "card-2")],
  "null": [sale(9, `${T}`, 10, "null"), sale(10, `${T} Prospect`, 14, "null"), sale(11, `${T} Gold Refractor 7/50`, 30, "null") /* tagged base, title names a catalog parallel: not base */],
};
function catalog({ identify = null, cards = [CARD1], parallels = [RED, GOLD, ORANGE], info = null, sales = SALES, fail = {} } = {}) {
  return async (url) => {
    const p = url.pathname;
    if (fail[p]) return new Response("{}", { status: 500 });
    if (p === "/v1/identify/card") return { detections: identify ? [{ card: identify }] : [] };
    if (p === "/v1/catalog/cards") return { cards };
    if (p.startsWith("/v1/catalog/cards/")) {
      const c = cards.find((x) => x.id === decodeURIComponent(p.split("/").pop())) || {};
      return info || { releaseName: c.releaseName, setName: c.setName, attributes: c.attributes || [], parallels };
    }
    if (p === "/v1/pricing/search") return { results: [] };
    if (p.startsWith("/v1/pricing/")) {
      const pid = url.searchParams.get("parallel_id");
      const records = pid === null ? [...sales.untagged, ...sales["null"], ...sales["red-id"]] : sales[pid] || [];
      return { card: { name: CARD1.name, number: CARD1.number, set: { year: 2025, release: "Bowman Chrome" } }, raw: { records } };
    }
    return new Response("{}", { status: 404 });
  };
}

// A correct atomic daily store (stands in for the database function that is not approved yet).
function dailyStore(limit = 200) { let used = 0; return { take: async (_k, n, max) => (used + n <= Math.min(max, limit) ? ((used += n), true) : false), used: () => used }; }

// ---------- Shared assertions ----------
const pricingCalls = () => hostCalls(CS, "/v1/pricing");
const catalogVerifyCalls = () => hostCalls(CS, "/v1/catalog");
function assertNoPrices(res, reasonPattern) {
  assert.equal(res.statusCode, 200, JSON.stringify(res.body).slice(0, 400));
  const b = res.body;
  assert.equal(b.comps.count, 0); assert.equal(b.comps.median, null); assert.deepEqual(b.comps.items, []);
  assert.equal(b.market?.sold?.count ?? 0, 0); assert.equal(b.market?.sold?.median ?? null, null);
  assert.notEqual(b.pricingDecision?.allowed, true);
  const reasons = [b.pricingDecision?.reason, ...(b.pricing?.reasons || [])].filter(Boolean).join(" ");
  assert.ok(reasons.length > 0, "a reason is stated");
  if (reasonPattern) assert.match(reasons, reasonPattern);
  assert.equal(b.verification.approvalAllowed, false); assert.equal(b.verification.autoApproved, false);
}
function assertNoPaidPricingRequests() {
  assert.deepEqual(pricingCalls(), [], "no CardSight pricing request");
  for (const h of ["www.thecardapi.com", "www.ebay.com", "api.ebay.com", "api.openai.com"]) assert.deepEqual(hostCalls(h), [], `no request to ${h}`);
  assert.equal(sockets.length, 0);
}
function assertIneligible(res, reasonPattern) {
  assertNoPrices(res, reasonPattern);
  assertNoPaidPricingRequests();
  assert.deepEqual(catalogVerifyCalls(), [], "no catalog-verification request (case 30)");
  // Only classes V (catalog verification) and P (pricing) are checked here, as the message says. Class I (2026-12-09)
  // is the free official-checklist page an owner may supply to identify the card; it is neither catalog nor pricing.
  const vp = Object.fromEntries(Object.entries(res.body.pricing.requests.used).filter(([k]) => /^[VP]:/.test(k)));
  assert.deepEqual(vp, {}, "no V or P budget used");
}

test.afterEach(() => setDailyPricingStoreForTests(null));

// ---------- Cases 1–5: identity not verified, or visible evidence missing/conflicting ----------
test("case 1: needs_review identity → no prices, zero V and P requests", async () => {
  setup({ env: CS_KEY, answers: card({ yearText: null, copyright: null, setText: null }), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertIneligible(res, /identity_(needs_review|likely)/);
  assert.equal(res.body.verification.status, "needs_review");
});

// 2026-12-09 release-year rule: a © line no longer counts as a proven year, so "3 of 4" needs a printed product line.
const LINE = "2025 BOWMAN CHROME PROSPECTS"; // printed product line naming the year (made-up fixture text)
test("case 2: likely identity (3 of 4 identifiers) → no prices, zero V and P requests", async () => {
  setup({ env: CS_KEY, answers: card({ setText: null, yearText: LINE }), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertIneligible(res, /identity_likely/);
});
test("case 2b: set unreadable and year only from the © line (2 proven identifiers) → needs review, no ID lookup, zero V and P requests", async () => {
  setup({ env: CS_KEY, answers: card({ setText: null }), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertIneligible(res, /identity_needs_review/);
  assert.equal(res.body.verification.outside?.yearLookup ?? null, null, "the ID lookup runs only when the year is the one missing identifier");
});

test("case 3: rejected scan (year contradicts the printed copyright line) → no prices, zero V and P requests", async () => {
  setup({ env: CS_KEY, answers: card({ copyright: "© 2019 The Topps Company, Inc." }), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertIneligible(res, /identity_rejected/);
  assert.equal(res.body.verification.status, "rejected");
});

test("case 4: printed player name not readable → never verified, no prices, zero V and P requests", async () => {
  setup({ env: CS_KEY, answers: card({ printedName: null }), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertIneligible(res);
  assert.notEqual(res.body.verification.identityStatus, "verified");
});

test("case 5: the card-number reads conflict (BCP-1 vs BCP-11) → no prices, zero V and P requests", async () => {
  setup({ env: CS_KEY, answers: card({ strongNumber: "BCP-11" }), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertIneligible(res);
});

// ---------- Cases 6–10: verified identity, catalog or parallel evidence insufficient ----------
test("case 6: catalog lookup ambiguous (2 versions) → no prices, no parallel list or pricing request; reference-only version list", async () => {
  // Two catalog cards that the printed details cannot tell apart (same player, number, year, release and set).
  const chrome = { ...CARD1, id: "card-1" }, twin = { ...CARD1, id: "card-3" };
  // Year proven by a printed product line, so this exercises the pricing-stage details lookup as before.
  setup({ env: CS_KEY, answers: card({ yearText: LINE }), cardsight: catalog({ cards: [chrome, twin] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /catalog_card_not_unique/);
  assertNoPaidPricingRequests();
  assert.ok(catalogVerifyCalls().length <= 2 && catalogVerifyCalls().every((r) => r.path === "/v1/catalog/cards"), JSON.stringify(catalogVerifyCalls()));
  const vp = res.body.versionPicker;
  if (vp) for (const c of vp.candidates) assert.deepEqual(Object.keys(c).sort(), ["id", "name", "number", "release", "set", "year"]);
});
test("case 6b: © year only and two catalog cards fit → the ID lookup settles nothing, one V request, no prices", async () => {
  const chrome = { ...CARD1, id: "card-1" }, twin = { ...CARD1, id: "card-3" };
  setup({ env: CS_KEY, answers: card(), cardsight: catalog({ cards: [chrome, twin] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /identity_likely/);
  assertNoPaidPricingRequests();
  assert.equal(res.body.verification.outside.yearLookup.status, "ambiguous");
  assert.equal(catalogVerifyCalls().length, 1, JSON.stringify(catalogVerifyCalls()));
  assert.equal(res.body.pricing.requests.used["V:yearLookup"], 1);
});

test("case 7: catalog card number differs from the printed number → no prices, no pricing request", async () => {
  setup({ env: CS_KEY, answers: card(), cardsight: catalog({ identify: { ...CARD1, number: "BCP-10" }, cards: [{ ...CARD1, number: "BCP-10" }] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res);
  assertNoPaidPricingRequests();
  assert.ok(!hostCalls(CS, "/v1/catalog/cards/").length, "no parallel list for an unmatched card");
});

test("case 8: photo match and details lookup disagree → no prices, no pricing request", async () => {
  // Photo match is an autograph version (card-2); the scan saw no autograph, so the details lookup finds card-1.
  const auto = { ...CARD1, id: "card-2", setName: "Prospect Autographs", attributes: ["AU"] };
  setup({ env: CS_KEY, answers: card(), cardsight: catalog({ identify: auto, cards: [CARD1] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /photo_match_disagrees|catalog|parallel/);
  assertNoPaidPricingRequests();
});

test("case 9: parallel colour only guessed (no printed name, closer looks disagree) → no prices, no pricing request", async () => {
  let n = 0;
  const tiebreak = (base) => ({ ...base, answer: ++n % 2 ? "Red Refractor" : "Orange Refractor", reason: "colour" });
  setup({ env: CS_KEY, answers: card({ parallel: "Red Refractor", parallelText: null, serial: null, tiebreak }), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /parallel/);
  assertNoPaidPricingRequests();
});

test("case 10: base claimed but the catalog lists an unnumbered Refractor lookalike → no prices, no pricing request", async () => {
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ parallels: [{ id: "ref-id", name: "Refractor", numberedTo: null }, GOLD] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /base|parallel/);
  assertNoPaidPricingRequests();
});

// ---------- Cases 11–13: numbered cards and serial stamps ----------
test("case 11: numbered parallel but no serial read → blocked, no pricing request", async () => {
  setup({ env: CS_KEY, answers: card({ serial: null }), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /serial|parallel/);
  assertNoPaidPricingRequests();
});

test("case 12: serial 12/50 but the catalog's parallel is numbered /99 → blocked, no pricing request", async () => {
  setup({ env: CS_KEY, answers: card({ parallel: "Gold Refractor", color: "gold", serial: "12/50", numberedTo: 50 }),
    cardsight: catalog({ parallels: [{ ...GOLD, numberedTo: 99 }, RED] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /serial|parallel/);
  assertNoPaidPricingRequests();
});

test("case 13: a serial read on a card whose catalog parallel is unnumbered → blocked, no pricing request", async () => {
  setup({ env: CS_KEY, answers: card(), cardsight: catalog({ parallels: [{ ...RED, numberedTo: null }, GOLD] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /serial|parallel/);
  assertNoPaidPricingRequests();
});

// ---------- Cases 14–17: fallbacks and removed paths ----------
test("case 14: TheCardAPI not configured and scan ineligible → no TheCardAPI or eBay request (eBay fallback removed)", async () => {
  setup({ env: CS_KEY, answers: card({ setText: null }), cardsight: catalog() });
  const res = await scan();
  assertIneligible(res);
});

test("case 15: catalog lookups failing → no retry and no request for an ineligible scan; failure for an eligible scan makes no pricing request", async () => {
  setup({ env: CS_KEY, answers: card({ setText: null }), cardsight: catalog({ fail: { "/v1/catalog/cards": true } }) });
  assertIneligible(await scan());
  // Year proven by a printed product line: the pricing-stage details lookup fails, retries once, then stops.
  setup({ env: CS_KEY, answers: card({ yearText: LINE }), cardsight: catalog({ fail: { "/v1/catalog/cards": true } }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /catalog_card_not_unique/);
  assertNoPaidPricingRequests();
  assert.equal(hostCalls(CS, "/v1/catalog/cards").length, 2, "one lookup plus one retry, then stop (cap V:findByDetails = 2)");
  // © year only: the one ID lookup fails → year unconfirmed, no retry, no details lookup, no pricing request.
  setup({ env: CS_KEY, answers: card(), cardsight: catalog({ fail: { "/v1/catalog/cards": true } }) });
  setDailyPricingStoreForTests(dailyStore());
  const res2 = await scan();
  assertNoPrices(res2, /identity_likely/);
  assertNoPaidPricingRequests();
  assert.equal(res2.body.verification.outside.yearLookup.status, "error");
  assert.equal(hostCalls(CS, "/v1/catalog/cards").length, 1, "exactly one ID lookup (cap V:yearLookup = 1), then stop");
});

test("cases 16, 17, 31: no title-search or eBay request for any ineligible scan, even with eBay and TheCardAPI keys set", async () => {
  for (const answers of [card({ setText: null }), card({ printedName: "JACKSON HOLLIDAY" }), card({ serial: null })]) {
    setup({ env: { ...CS_KEY, THECARDAPI_KEY: "tca_placeholder", EBAY_CLIENT_ID: "x", EBAY_CLIENT_SECRET: "y" }, answers,
      cardsight: catalog(), cardapi: async () => ({ data: [] }) });
    setDailyPricingStoreForTests(dailyStore());
    const res = await scan();
    assertNoPrices(res);
    assertNoPaidPricingRequests();
    assert.deepEqual(hostCalls(CS, "/v1/pricing/search"), []);
    assert.ok(res.body.pricing.requests.refused.includes("P:ebayActive"), "eBay active listings refused by the budget (cap 0)");
  }
});

// ---------- Case 18 and 32: sign-in and scan allowance ----------
const DB_ENV = { SUPABASE_URL: `https://${FAKE_DB_HOST}`, SUPABASE_ANON_KEY: "test-anon-placeholder",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-placeholder", GV_SCAN_LOG: "0" };
// A confirmed account with a current plan (2026-12-25: both are required before a scan; tests/account-gate.test.mjs).
const MEMBER = { id: "00000000-0000-4000-8000-000000000001", email: "tester@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" };
const ACTIVE_PLAN = { status: "active", period_start: "2020-01-01T00:00:00Z", period_end: "2999-01-01T00:00:00Z", scan_limit: 10, unlimited_scans: false };
test("case 18: signed out with enforcement on → 401 before any AI, catalog or pricing request", async () => {
  setup({ env: { ...CS_KEY, ...DB_ENV }, signIn: true, answers: card(), cardsight: catalog(), supabase: async () => ({}) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assert.equal(res.statusCode, 401);
  assert.deepEqual(requests, []); assert.deepEqual(fakes.visionCalls, []); assert.equal(sockets.length, 0);
});

test("case 32: replaying an eligible scan consumes an allowance each time; with none left → 402 and zero AI or paid requests", async () => {
  let allowance = 2; const reserved = [];
  const supabase = async (url, init) => {
    if (url.pathname === "/auth/v1/user") return MEMBER;
    if (url.pathname === "/rest/v1/gv_entitlements") return [ACTIVE_PLAN];
    if (url.pathname === "/rest/v1/rpc/gv_reserve_scan") { const b = JSON.parse(init.body); reserved.push(b.p_request_id); return allowance-- > 0; }
    return new Response("{}", { status: 404 });
  };
  const store = dailyStore();
  setup({ env: { ...CS_KEY, ...DB_ENV }, signIn: true, answers: card(), cardsight: catalog(), supabase });
  setDailyPricingStoreForTests(store);
  // 2026-12-09: a replay of the exact same photos now needs the owner's confirmation (allowRepeat), else it is
  // refused as a duplicate with nothing charged (case 49). Confirmed replays keep this test's meaning.
  const REPEAT = { allowRepeat: ["1"] };
  for (let i = 0; i < 2; i++) assert.equal((await scan({ token: "test-session", fields: i ? REPEAT : {} })).statusCode, 200);
  assert.equal(reserved.length, 2); assert.equal(new Set(reserved).size, 2, "each replay reserves its own allowance");
  const pricedSoFar = pricingCalls().length; const visionSoFar = fakes.visionCalls.length;
  const res = await scan({ token: "test-session", fields: REPEAT });
  assert.equal(res.statusCode, 402);
  assert.equal(pricingCalls().length, pricedSoFar, "no pricing without an allowance");
  assert.equal(fakes.visionCalls.length, visionSoFar, "no AI call without an allowance");
});

// ---------- Cases 19, 20, 25–29: eligible scans (positive controls) ----------
test("case 20 + 25 + 26 + 27: fully evidenced numbered parallel → priced from the exact parallel's sales only", async () => {
  const store = dailyStore();
  setup({ env: CS_KEY, answers: card(), cardsight: catalog() });
  setDailyPricingStoreForTests(store);
  const res = await scan();
  const b = res.body;
  assert.equal(res.statusCode, 200);
  assert.equal(b.pricingDecision.allowed, true, JSON.stringify({ d: b.pricingDecision, r: b.pricing }));
  // Case 25: only Red Refractor sales of card-1 count (500, 520, 480); the gold-titled, other-card, other-parallel and base sales are excluded.
  assert.deepEqual(b.comps.items.map((i) => i.price).sort((x, y) => x - y), [480, 500, 520]);
  assert.equal(b.comps.median, 500); assert.equal(b.comps.count, 3);
  assert.equal(b.market.sold.count, 3);
  for (const i of b.comps.items) assert.match(i.title, /Red Refractor/);
  // Case 26: the picker carries names only, no selection and nothing priced.
  if (b.parallelPicker) {
    assert.equal(b.parallelPicker.selectedId, null); assert.equal(b.parallelPicker.needsPick, false);
    for (const o of b.parallelPicker.options) assert.deepEqual(Object.keys(o).sort(), ["id", "name", "numberedTo"]);
  }
  // Case 27: per-class counts (logical lookups) and the real HTTP requests behind them.
  const used = b.pricing.requests.used;
  assert.ok((used["V:findByDetails"] || 0) <= 2 && (used["V:cardInfo"] || 0) <= 1, JSON.stringify(used));
  assert.equal(used["P:cardsightSold"], 1); assert.equal(used["P:thecardapiSold"], undefined);
  assert.equal(store.used(), 1, "one daily-ceiling unit for one sold lookup");
  assert.ok(pricingCalls().every((r) => !r.path.startsWith("/v1/pricing/") || r.path === "/v1/pricing/card-1" || r.path === "/v1/pricing/search"));
  assert.ok(pricingCalls().every((r) => r.path !== "/v1/pricing/card-1" || [undefined, "red-id"].includes(r.query.parallel_id)),
    "only the exact parallel (or the untagged pool, then filtered) is requested");
  assertNoOtherPaidHosts();
});
function assertNoOtherPaidHosts() {
  for (const h of ["www.thecardapi.com", "www.ebay.com", "api.ebay.com", "api.openai.com"]) assert.deepEqual(hostCalls(h), [], h);
  assert.equal(sockets.length, 0);
}

test("case 19: fully evidenced base card with no lookalike → priced from base sales only", async () => {
  const store = dailyStore();
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ parallels: [GOLD, RED] }) });
  setDailyPricingStoreForTests(store);
  const res = await scan();
  const b = res.body;
  assert.equal(b.pricingDecision.allowed, true, JSON.stringify({ d: b.pricingDecision, r: b.pricing }));
  // Base sales tagged for card-1 (10, 14); the Gold-Refractor-titled sale filed under the base tag (30) is excluded.
  assert.deepEqual(b.comps.items.map((i) => i.price).sort((x, y) => x - y), [10, 14]);
  for (const i of b.comps.items) assert.doesNotMatch(i.title, /Refractor|\/\d+/);
  assertNoOtherPaidHosts();
});

test("case 29: daily paid-pricing ceiling reached → zero pricing requests; identification still returned", async () => {
  const store = dailyStore(0);
  setup({ env: CS_KEY, answers: card(), cardsight: catalog() });
  setDailyPricingStoreForTests(store);
  const res = await scan();
  assertNoPrices(res, /daily_budget_reached/);
  assertNoPaidPricingRequests();
  assert.match(res.body.scan.player, /^mason graham$/i);
});

test("case 28 (no atomic store configured, as on this branch today) → fails closed: zero pricing requests", async () => {
  setup({ env: CS_KEY, answers: card(), cardsight: catalog() });
  const res = await scan();
  assertNoPrices(res, /daily_budget_unavailable/);
  assertNoPaidPricingRequests();
  assert.equal(res.body.scan.cardNumber, "BCP-1");
});

test("second source: TheCardAPI is asked at most once, only when the catalog has no exact sales, and only exact titles count", async () => {
  const store = dailyStore();
  const rows = [
    { title: "2025 Bowman Chrome Mason Graham BCP-1 Red Refractor 2/5", price: 610, listing_type: "auction", sale_date: day(1), listing_url: "https://www.ebay.com/itm/9001", currency: "USD" },
    { title: "2025 Bowman Chrome Mason Graham BCP-1 Gold Refractor 9/50", price: 70, listing_type: "auction", sale_date: day(2), listing_url: "https://www.ebay.com/itm/9002", currency: "USD" },
  ];
  setup({ env: { ...CS_KEY, THECARDAPI_KEY: "tca_placeholder" }, answers: card(),
    cardsight: catalog({ sales: { "red-id": [], untagged: [], "null": [] } }), cardapi: async () => ({ data: rows }) });
  setDailyPricingStoreForTests(store);
  const res = await scan();
  const b = res.body;
  assert.equal(hostCalls("www.thecardapi.com").length, 1);
  assert.equal(b.pricing.requests.used["P:thecardapiSold"], 1);
  assert.equal(store.used(), 2, "both paid lookups count against the daily ceiling");
  for (const i of b.comps.items) assert.match(i.title, /Red Refractor/);
  assert.ok(!b.comps.items.some((i) => i.price === 70), "a different parallel's sale never counts");
  for (const h of ["www.ebay.com", "api.ebay.com", "api.openai.com"]) assert.deepEqual(hostCalls(h), [], h);
});

// ---------- 2026-12-09: ID-only release-year lookup (© line only; owner direction, TEST only) ----------
test("case 33: © year only + exactly one catalog card fits player, number, manufacturer and set → year settled by one ID lookup, then priced as before", async () => {
  const store = dailyStore();
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ parallels: [GOLD, RED] }) });
  setDailyPricingStoreForTests(store);
  const res = await scan();
  const b = res.body;
  assert.equal(b.verification.outside.yearLookup.status, "matched");
  assert.equal(b.verification.outside.yearLookup.year, 2025);
  assert.equal(b.pricing.requests.used["V:yearLookup"], 1, "one ID lookup, counted apart from pricing");
  assert.equal(b.pricingDecision.allowed, true);
  assert.equal(store.used(), 1, "the ID lookup takes no paid-pricing unit");
});
test("case 34: © 2025 and the only fitting catalog card is from 2023 → a later print is allowed: year settled as 2023 by the unique match", async () => {
  // Owner safeguard 2026-12-09: a card (a redemption especially) can be printed years after its product year.
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ cards: [{ ...CARD1, releaseYear: 2023 }] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assert.equal(res.body.verification.outside.yearLookup.status, "matched");
  assert.equal(res.body.verification.outside.yearLookup.year, 2023);
  assert.equal(res.body.scan.year, 2023);
});
test("case 34b: © 2025 but the only fitting catalog card is a 2026 product → impossible (printed before its product year): no year, no prices", async () => {
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ cards: [{ ...CARD1, releaseYear: 2026 }] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /identity_likely/);
  assertNoPaidPricingRequests();
  assert.equal(res.body.verification.outside.yearLookup.status, "copyright_conflict");
});
test("case 35: © 2025 fits a 2024 and a 2025 edition of the same card → never picks one, no prices", async () => {
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ cards: [{ ...CARD1, id: "c24", releaseYear: 2024 }, { ...CARD1, id: "c25", releaseYear: 2025 }] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /identity_likely/);
  assertNoPaidPricingRequests();
  assert.equal(res.body.verification.outside.yearLookup.status, "ambiguous");
  assert.notEqual(res.body.pipeline?.fields?.year?.status, "confirmed");
});
test("case 36: catalog card from another manufacturer (same player + number) → no match, no prices", async () => {
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ cards: [{ ...CARD1, releaseName: "Topps Chrome", setName: "Prospects" }] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res, /identity_likely/);
  assert.equal(res.body.verification.outside.yearLookup.status, "no_match");
});
test("case 37: catalog not configured → no ID lookup is possible, year stays unconfirmed, no prices", async () => {
  setup({ env: {}, answers: baseCard(), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res);
  assert.equal(res.body.verification.outside.yearLookup.status, "catalog_unavailable");
  assert.deepEqual(hostCalls(CS, "/v1/catalog"), []);
});

// ---------- 2026-12-09 owner safeguard: verified redemption / official manufacturer evidence settles the YEAR only ----------
const REDEEM = (text) => ({ productEvidence: [JSON.stringify({ kind: "redemption", text })] });
test("case 38: redemption card names the product year → year settled without any ID lookup; pricing still needs the exact catalog card", async () => {
  const store = dailyStore();
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ parallels: [GOLD, RED] }) });
  setDailyPricingStoreForTests(store);
  const res = await scan({ fields: REDEEM("2025 Bowman Chrome Prospects") });
  assert.equal(res.body.verification.outside.yearLookup.source, "redemption");
  assert.equal(res.body.verification.outside.yearLookup.year, 2025);
  assert.equal(res.body.pricing.requests.used["V:yearLookup"] ?? 0, 0, "no catalog query was needed for the year");
  assert.equal(res.body.pricingDecision.allowed, true, "the exact catalog card was still found before pricing");
});
test("case 39: redemption evidence names another manufacturer or set → ignored; normal ID lookup decides", async () => {
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ cards: [CARD1, { ...CARD1, id: "card-3" }] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan({ fields: REDEEM("2024 Topps Resurgence Football") });
  assertNoPrices(res, /identity_likely/);
  assert.equal(res.body.verification.outside.yearLookup.status, "ambiguous");
  assert.equal(res.body.verification.outside.yearLookup.evidence.status, "evidence_mismatch");
});
test("case 40: redemption evidence and an unreadable card number (card 08's sticker) → the evidence settles the YEAR only; no catalog query, no prices", async () => {
  // Changed 2026-12-11 (reviewer direction): before, an unreadable number skipped the year step entirely, so even the
  // owner's redemption card could not settle the year. Pricing stays blocked: the number is still unconfirmed.
  setup({ env: CS_KEY, answers: baseCard({ number: null, printedNumber: null, checkNumber: null, strongNumber: null }), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan({ fields: REDEEM("2025 Bowman Chrome Prospects") });
  assert.equal(res.body.verification.outside.yearLookup.status, "matched");
  assert.equal(res.body.verification.outside.yearLookup.source, "redemption");
  assert.equal(res.body.scan.cardNumber ?? null, null, "the number is never filled in");
  assert.deepEqual(hostCalls(CS).filter((r) => !r.path.startsWith("/v1/identify")), [], "no catalog query without a verified number");
  assertNoPrices(res);
  assertNoPaidPricingRequests();
});
test("case 41: catalog off, redemption evidence settles the year → still no prices (no exact catalog card)", async () => {
  setup({ env: {}, answers: baseCard(), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan({ fields: REDEEM("2025 Bowman Chrome Prospects") });
  assert.equal(res.body.verification.outside.yearLookup.status, "matched");
  assertNoPrices(res);
  assert.deepEqual(hostCalls(CS), []);
});

// ---------- 2026-12-09 owner safeguards: hidden card number, spending controls and duplicate protection on ID lookups ----------
const HIDDEN = { number: null, printedNumber: null, checkNumber: null, strongNumber: null };
const TOPPS_PAGE = `<html><h1>2025 Bowman Chrome Prospects Checklist</h1><table><tr><td>BCP-1</td><td>Mason Graham</td></tr><tr><td>BCP-2</td><td>Other Player</td></tr></table></html>`;
const toppsHost = (body = TOPPS_PAGE, status = 200, headers = { "content-type": "text/html" }) => ({ "www.topps.com": async () => new Response(body, { status, headers }) });
const OFFICIAL = (over = {}) => ({ manualCardNumber: ["BCP-1"], productEvidence: [JSON.stringify({ kind: "manufacturer_checklist",
  text: "2025 Bowman Chrome Prospects", sourceUrl: "https://www.topps.com/checklists/2025-bowman-chrome", cardNumber: "BCP-1", ...over })] });
test("case 42: number hidden, no manual entry → the response offers manual entry; no ID or pricing request", async () => {
  setup({ env: CS_KEY, answers: baseCard(HIDDEN), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertIneligible(res);
  assert.equal(res.body.manualEntry.field, "cardNumber");
  assert.equal(res.body.manualEntry.costsAnotherScan, true);
});
test("case 43: number hidden + manual number + official manufacturer checklist listing it → accepted; year from the checklist; exact catalog card still required before pricing", async () => {
  setup({ env: CS_KEY, answers: baseCard(HIDDEN), cardsight: catalog({ parallels: [GOLD, RED] }), hosts: toppsHost() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan({ fields: OFFICIAL() });
  const b = res.body;
  assert.equal(b.verification.outside.officialPage.status, "listed", "the server opened the official page and found the card");
  assert.equal(hostCalls("www.topps.com").length, 1, "the page was opened exactly once");
  assert.equal(b.manualNumber.status, "accepted");
  assert.equal(b.scan.cardNumber, "BCP-1");
  assert.equal(b.manualEntry, undefined);
  assert.equal(b.verification.outside.yearLookup.source, "manufacturer_checklist");
  assert.equal(b.pricingDecision.allowed, true, JSON.stringify(b.pricing?.reasons));
  assert.ok(hostCalls(CS, "/v1/catalog/cards").length >= 1, "the exact catalog card was looked up before pricing");
});
test("case 44: manual number with a non-official checklist link → rejected, manual entry offered again, no prices", async () => {
  setup({ env: CS_KEY, answers: baseCard(HIDDEN), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan({ fields: OFFICIAL({ sourceUrl: "https://www.checklistinsider.com/2025-bowman-chrome" }) });
  assertIneligible(res);
  assert.equal(res.body.manualNumber.status, "rejected");
  assert.equal(res.body.manualEntry.previousAttempt.status, "rejected");
  assert.equal(res.body.scan.cardNumber ?? null, null);
});
test("case 45: a number WAS read from the photos → a manual entry can never replace it", async () => {
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan({ fields: { ...OFFICIAL({ cardNumber: "BCP-99" }), manualCardNumber: ["BCP-99"] } });
  assert.equal(res.body.manualNumber.status, "rejected");
  assert.equal(res.body.scan.cardNumber, "BCP-1");
});
test("case 46: manual number that differs from the one the checklist lists → rejected", async () => {
  setup({ env: CS_KEY, answers: baseCard(HIDDEN), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan({ fields: { ...OFFICIAL(), manualCardNumber: ["BCP-2"] } });
  assert.equal(res.body.manualNumber.status, "rejected");
  assertIneligible(res);
});
test("case 47: spending guard refuses CardSight → the ID lookup is never sent; year unconfirmed; no prices", async () => {
  const refuse = { take: async (kind) => (kind === "openai" ? { ok: true, environment: "isolated-test" } : { ok: false, reason: "disabled", environment: "isolated-test" }) };
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog(), spend: refuse });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertNoPrices(res);
  assert.deepEqual(hostCalls(CS, "/v1/catalog"), [], "no catalog request without a spending unit");
  assert.equal(res.body.verification.outside.yearLookup.status, "error");
});
test("case 48: the same card scanned twice → the second scan reuses the first ID lookup (no duplicate request)", async () => {
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ parallels: [GOLD, RED] }) });
  setDailyPricingStoreForTests(dailyStore());
  const first = await scan();
  // ID lookups are the catalog searches sent without a year (the pricing-stage search carries the year).
  const idCalls = () => hostCalls(CS, "/v1/catalog/cards").filter((r) => r.path === "/v1/catalog/cards" && !r.query?.year).length;
  const afterFirst = idCalls();
  const second = await scan({ fields: { allowRepeat: ["1"] } }); // owner-confirmed repeat (else refused as a duplicate)
  assert.equal(first.body.verification.outside.yearLookup.reusedEarlierLookup, false);
  assert.equal(second.body.verification.outside.yearLookup.reusedEarlierLookup, true);
  assert.equal(second.body.verification.outside.yearLookup.status, "matched");
  assert.equal(afterFirst, 1, "the first scan sent exactly one ID lookup");
  assert.equal(idCalls(), afterFirst, "no second ID request");
  assert.equal(second.body.pricing.requests.used["V:yearLookup"] ?? 0, 0, "no ID budget unit used for a reused result");
});

// ---------- 2026-12-09 owner safeguard: cross-server duplicate-scan protection (claims shared through the database) ----------
test("case 49: same photos again without confirmation → 409 duplicate; no allowance, AI or paid request", async () => {
  let reservedCount = 0;
  const supabase = async (url) => {
    if (url.pathname === "/auth/v1/user") return MEMBER;
    if (url.pathname === "/rest/v1/gv_entitlements") return [ACTIVE_PLAN];
    if (url.pathname === "/rest/v1/rpc/gv_reserve_scan") { reservedCount++; return true; }
    return new Response("{}", { status: 404 });
  };
  setup({ env: { ...CS_KEY, ...DB_ENV }, signIn: true, answers: card(), cardsight: catalog(), supabase });
  setDailyPricingStoreForTests(dailyStore());
  assert.equal((await scan({ token: "test-session" })).statusCode, 200);
  const v0 = fakes.visionCalls.length, r0 = reservedCount, cs0 = hostCalls(CS).length;
  const dup = await scan({ token: "test-session" });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.body.code, "duplicate_scan");
  assert.equal(dup.body.duplicate.reason, "recent_duplicate");
  assert.equal(fakes.visionCalls.length, v0, "no AI call"); assert.equal(reservedCount, r0, "no scan allowance used");
  assert.equal(hostCalls(CS).length, cs0, "no CardSight request");
});
test("case 50: simultaneous identical requests (double tap / two servers) → exactly one runs, the others 409 with nothing charged", async () => {
  setup({ env: CS_KEY, answers: card(), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  await scan(); const oneScan = fakes.visionCalls.length; // AI calls one scan of this card makes
  setup({ env: CS_KEY, answers: card(), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const results = await Promise.all([scan(), scan(), scan(), scan(), scan()]);
  const codes = results.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [200, 409, 409, 409, 409]);
  for (const r of results.filter((x) => x.statusCode === 409)) assert.equal(r.body.duplicate.reason, "in_flight");
  assert.equal(fakes.visionCalls.length, oneScan, "AI calls for ONE scan only");
});
test("case 51: duplicate protection not configured or failing → scan refused before any charge (fail closed)", async () => {
  for (const claims of [null, { claimScan: async () => { throw new Error("db down"); } }, { claimScan: () => new Promise(() => {}) }]) {
    setup({ env: CS_KEY, answers: card(), cardsight: catalog(), claims });
    const res = await scan();
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "duplicate_protection_unavailable");
    assert.equal(fakes.visionCalls.length, 0); assert.deepEqual(hostCalls(CS), []);
  }
});
test("case 52: a failed scan gives its claim back, so the owner can retry the same photos at once", async () => {
  setup({ env: CS_KEY, answers: { sports_card_identification: () => { throw Object.assign(new Error("boom"), { status: 500 }); } }, cardsight: catalog() });
  const first = await scan();
  assert.equal(first.statusCode, 500);
  setup({ env: CS_KEY, answers: card(), cardsight: catalog(), claims: claimStore });
  assert.equal((await scan()).statusCode, 200, "the retry was not blocked as a duplicate");
});
test("case 53: different photos, or the same photos with different entered details, are different scans", async () => {
  setup({ env: CS_KEY, answers: card(), cardsight: catalog() });
  assert.equal((await scan()).statusCode, 200);
  assert.equal((await scan({ files: ["front"] })).statusCode, 200, "front only = different scan");
  assert.equal((await scan({ fields: { manualCardNumber: ["BCP-1"] } })).statusCode, 200, "entered details = different scan");
});

// ---------- 2026-12-09 owner safeguard: the official page must actually list the card ----------
test("case 54: official link whose page does NOT list this card (number with another player) → manual number rejected, no prices", async () => {
  const page = TOPPS_PAGE.replace("<td>Mason Graham</td>", "<td>Someone Else</td>");
  setup({ env: CS_KEY, answers: baseCard(HIDDEN), cardsight: catalog(), hosts: toppsHost(page) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan({ fields: OFFICIAL() });
  assert.equal(res.body.verification.outside.officialPage.status, "not_listed");
  assert.equal(res.body.manualNumber.status, "rejected");
  assert.equal(res.body.scan.cardNumber ?? null, null);
  assertIneligible(res);
});
test("case 55: the client cannot claim the page was checked (pageVerified sent by the app is ignored)", async () => {
  setup({ env: CS_KEY, answers: baseCard(HIDDEN), cardsight: catalog(), hosts: toppsHost(TOPPS_PAGE.replace(/BCP-1/g, "BCP-9")) });
  setDailyPricingStoreForTests(dailyStore());
  const ev = JSON.stringify({ kind: "manufacturer_checklist", text: "2025 Bowman Chrome Prospects", sourceUrl: "https://www.topps.com/checklists/x",
    cardNumber: "BCP-1", pageVerified: true, pageCheck: { status: "listed" } });
  const res = await scan({ fields: { manualCardNumber: ["BCP-1"], productEvidence: [ev] } });
  assert.equal(res.body.verification.outside.officialPage.status, "not_listed");
  assert.equal(res.body.manualNumber.status, "rejected");
  assertIneligible(res);
});
test("case 56: official page unreachable, redirecting off-site or not a web page → manual number rejected (fail closed)", async () => {
  for (const hosts of [toppsHost("down", 503), { "www.topps.com": async () => new Response(null, { status: 302, headers: { location: "https://evil.example/list" } }) },
    toppsHost("%PDF-1.7", 200, { "content-type": "application/pdf" })]) {
    setup({ env: CS_KEY, answers: baseCard(HIDDEN), cardsight: catalog(), hosts });
    setDailyPricingStoreForTests(dailyStore());
    const res = await scan({ fields: OFFICIAL() });
    assert.notEqual(res.body.verification.outside.officialPage.status, "listed");
    assert.equal(res.body.manualNumber.status, "rejected");
    assert.deepEqual(hostCalls("evil.example"), [], "never followed off the manufacturer's site");
    assertIneligible(res);
  }
});
test("case 57: a manufacturer checklist used only for the YEAR is also opened and must list the card", async () => {
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ parallels: [GOLD, RED] }), hosts: toppsHost(TOPPS_PAGE.replace(/2025/g, "2023")) });
  setDailyPricingStoreForTests(dailyStore());
  const ev = JSON.stringify({ kind: "manufacturer_checklist", text: "2025 Bowman Chrome Prospects", sourceUrl: "https://www.topps.com/checklists/x", cardNumber: "BCP-1" });
  const res = await scan({ fields: { productEvidence: [ev] } });
  assert.equal(res.body.verification.outside.officialPage.status, "not_listed", "page is for another year");
  assert.notEqual(res.body.verification.outside.yearLookup.source, "manufacturer_checklist", "the unconfirmed page did not settle the year");
});

test("no test in this file reached a real network socket", () => { assert.equal(sockets.length, 0); });

// ---------- 2026-12-09: replay of the FIRST PAID TEST SCAN (Bucky Irving card 08, sticker over the card number) ----------
// The live log said identityTrusted:true. That flag is display-only; this proves such a scan can never reach CardSight
// catalog verification or pricing even with CardSight switched ON and a daily pricing store available.
test("case 31: today's Bucky Irving scan shape (number hidden, no serial, set blank, autograph) → zero V and P requests, no price", async () => {
  setup({ env: CS_KEY, cardsight: catalog(), answers: card({ player: "Bucky Irving", printedName: "BUCKY IRVING", number: null, printedNumber: null,
    checkNumber: null, strongNumber: null, parallel: null, parallelText: null, serial: null, checkSerials: [null, null],
    setText: "TOPPS", copyright: "© 2025 The Topps Company, Inc.", autograph: true }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assertIneligible(res);
  assert.notEqual(res.body.verification.status, "verified");
  assert.equal(res.body.scan.serialNumber ?? null, null);
  assert.notEqual(res.body.pipeline?.fields?.serial?.status, "confirmed", "an unseen serial is never 'confirmed'");
});

// ---------- 2026-12-10 reviewer safeguards: claim ownership tokens, time limits, paid-request deadline ----------
test("case 60: explicit time limits: function maxDuration 60 s; OpenAI client 25 s timeout with no automatic retries", async () => {
  setup({ env: CS_KEY, answers: card(), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  assert.equal((await scan()).statusCode, 200);
  const { config } = await import("../api/scan.js");
  assert.equal(config.maxDuration, 60);
  assert.equal(fakes.openaiClientOptions.timeout, 25000);
  assert.equal(fakes.openaiClientOptions.maxRetries, 0);
});
test("case 61: paid-request deadline passed before the first paid request → nothing is sent at all (no AI, no CardSight)", async () => {
  const real = Date.now; let offset = 0; Date.now = () => real() + offset;
  try {
    const { memoryClaimStore } = await import("../api/_lib/scan-claims.js");
    const mem = memoryClaimStore();
    // The claim is taken after the scan's guard exists and before any paid request: move the clock 31 s right there.
    const claims = { ...mem, rows: mem.rows, claimScan: async (...a) => { const r = await mem.claimScan(...a); offset += 31_000; return r; } };
    setup({ env: CS_KEY, answers: card(), cardsight: catalog(), claims });
    setDailyPricingStoreForTests(dailyStore());
    const res = await scan();
    assert.equal(fakes.visionCalls.length, 0, "no OpenAI request");
    assert.deepEqual(hostCalls(CS), [], "no CardSight request");
    assert.notEqual(res.statusCode, 200);
    assert.ok(!JSON.stringify(res.body).match(/"median":\s*\d/), "no price");
  } finally { Date.now = real; }
});
test("case 61b: deadline passes during the main read → every LATER paid request is refused (scan_deadline), no CardSight pricing", async () => {
  const real = Date.now; let offset = 0; Date.now = () => real() + offset;
  try {
    const answers = card();
    const first = answers.sports_card_identification;
    answers.sports_card_identification = () => { offset += 31_000; return first; }; // the main read "took" 31 s
    setup({ env: CS_KEY, answers, cardsight: catalog() });
    setDailyPricingStoreForTests(dailyStore());
    const res = await scan();
    assert.deepEqual(hostCalls(CS, "/v1/pricing"), [], "no CardSight pricing request after the deadline");
    assert.ok(res.body.pricing.spend.refused.some((r) => r.endsWith(":scan_deadline")), JSON.stringify(res.body.pricing.spend));
    // The only CardSight request is the photo lookup that starts alongside the main read, i.e. BEFORE the deadline.
    // The year lookup after it took its request-budget slot but was refused by the deadline before anything was sent.
    assert.deepEqual(hostCalls(CS).map((r) => r.path), ["/v1/identify/card"]);
    assert.ok(res.body.pricing.spend.refused.includes("A:cardsight-verify:scan_deadline"));
    assertNoPrices(res); assertNoPaidPricingRequests();
    assert.equal(res.body.pricing.eligible, false);
    assert.ok([...claimStore.rows.values()].every((r) => r.status === "done"), "the scan still finished its own claim");
  } finally { Date.now = real; }
});
test("case 62: a replaced owner cannot finish the new owner's claim (token mismatch: nothing changes)", async () => {
  const answers = card();
  const first = answers.sports_card_identification;
  answers.sports_card_identification = () => { // simulate: lease expired and another server took the claim over
    for (const [fp, r] of claimStore.rows) claimStore.rows.set(fp, { ...r, token: "11111111-1111-4111-8111-111111111111" });
    return first;
  };
  setup({ env: CS_KEY, answers, cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  assert.equal((await scan()).statusCode, 200);
  const rows = [...claimStore.rows.values()];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "in_flight", "the new owner's claim was not marked done by the old owner");
  assert.equal(rows[0].token, "11111111-1111-4111-8111-111111111111");
});
test("case 63: a replaced owner whose scan fails cannot release the new owner's claim", async () => {
  setup({ env: CS_KEY, answers: { sports_card_identification: () => {
    for (const [fp, r] of claimStore.rows) claimStore.rows.set(fp, { ...r, token: "22222222-2222-4222-8222-222222222222" });
    throw Object.assign(new Error("boom"), { status: 500 });
  } }, cardsight: catalog() });
  assert.equal((await scan()).statusCode, 500);
  const rows = [...claimStore.rows.values()];
  assert.equal(rows.length, 1, "the new owner's claim is still there");
  assert.equal(rows[0].token, "22222222-2222-4222-8222-222222222222");
});
test("case 64: a claim granted without a valid owner token is treated as a failure (scan refused, nothing charged)", async () => {
  const store = { claimScan: async () => ({ ok: true, reason: null }) }; // old-style answer with no token
  setup({ env: CS_KEY, answers: card(), cardsight: catalog(), claims: store });
  const res = await scan();
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "duplicate_protection_unavailable");
  assert.equal(fakes.visionCalls.length, 0); assert.deepEqual(hostCalls(CS), []);
});
test("case 65: rollback lands while a scan is running (finish/release now error) → the scan still completes once, no extra paid request", async () => {
  const { memoryClaimStore } = await import("../api/_lib/scan-claims.js");
  const mem = memoryClaimStore();
  const gone = async () => { throw new Error('function public.gv_finish_scan(text, uuid, uuid) does not exist'); };
  setup({ env: CS_KEY, answers: card(), cardsight: catalog(), claims: { ...mem, rows: mem.rows, finishScan: gone, releaseScan: gone } });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assert.equal(res.statusCode, 200, "the running scan finishes normally");
  const sent = res.body.pricing.spend.sent;
  assert.ok(sent > 0);
  // after the claim step the guard is stopped: the scan made no paid request after trying to finish its claim
  assert.equal(res.body.pricing.spend.refused.filter((r) => /claim_/.test(r)).length, 0);
  // the next scan of the same photos: the claim function is gone too → refused before any charge
  setup({ env: CS_KEY, answers: card(), cardsight: catalog(), claims: { claimScan: async () => { throw new Error("does not exist"); } } });
  const next = await scan();
  assert.equal(next.statusCode, 503); assert.equal(fakes.visionCalls.length, 0); assert.deepEqual(hostCalls(CS), []);
});

// ---------- 2026-12-11 reviewer direction: product year from complete published checklists when the number is unreadable ----------
function card08(over = {}, evidence = {}, rookieMarkText = "RC") {
  const a = card({ player: "Bucky Irving", printedName: "BUCKY IRVING", number: null, printedNumber: null, checkNumber: null, strongNumber: null,
    parallel: null, parallelText: null, serial: null, checkSerials: [null, null], yearText: "2025", setText: "RESURGENCE",
    copyright: "© 2025 The Topps Company, Inc.", autograph: true });
  Object.assign(a.sports_card_identification, { brand: "TOPPS", set: "Resurgence Football", year: 2025, rookie: true, memorabilia: false, ...over });
  Object.assign(a.sports_card_identification.evidence, evidence);
  Object.assign(a.combined_check, { productName: "Resurgence", brandNameText: "Topps", rookieMarkText });
  return a;
}
test("case 66: card 08 as scanned 2026-12-11 (number hidden, © 2025, rookie non-relic autograph) → year 2024 from the published checklists; number still unconfirmed; no price", async () => {
  setup({ env: CS_KEY, answers: card08(), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  const yl = res.body.verification.outside.yearLookup;
  assert.equal(yl?.status, "matched", JSON.stringify(yl));
  assert.equal(yl.source, "local_checklist");
  assert.equal(res.body.scan.year, 2024);
  assert.equal(res.body.scan.cardNumber ?? null, null, "the checklist's RRS-BI is not written onto the card");
  assert.ok(res.body.verification.warnings.some((w) => /Year set to 2024 by the published checklists/.test(w) && /RRS-BI/.test(w) && /stays unconfirmed/.test(w)),
    JSON.stringify(res.body.verification.warnings));
  assert.deepEqual(hostCalls(CS).filter((r) => !r.path.startsWith("/v1/identify")), [], "no catalog year query without a number");
  assertIneligible(res);
  assert.notEqual(res.body.verification.status, "verified");
});
test("case 67: same card but the rookie logo was NOT read → the year is not guessed (2025 veteran autographs have no list on file); no price", async () => {
  setup({ env: CS_KEY, answers: card08({ rookie: null }, {}, null), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assert.equal(res.body.verification.outside.yearLookup?.status, "no_complete_local_list");
  assert.ok(res.body.verification.warnings.some((w) => /Year not confirmed: the card number is not readable/.test(w)));
  assertIneligible(res);
});
test("case 68: a readable, verified card number always takes the exact-number path, never the player-only checklist path", async () => {
  const a = card08({ cardNumber: "RRS-BI" }, { cardNumberText: "RRS-BI" });
  Object.assign(a.combined_check, { cardNumberText: "RRS-BI" }); Object.assign(a.strong_check, { cardNumberText: "RRS-BI" });
  setup({ env: CS_KEY, answers: a, cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  const yl = res.body.verification.outside.yearLookup;
  assert.equal(res.body.scan.cardNumber, "RRS-BI");
  assert.ok(yl, "the year step ran");
  assert.notEqual(yl.source, "local_checklist", JSON.stringify(yl));
  // RRS-XX is used by BOTH editions (2024 Rookie Signatures, 2025 Rookie Relic Signatures; the latter has no list on
  // file), so the local number lookup cannot decide; the exact catalog query (fake catalog: no such card) finds nothing.
  assert.equal(yl.local, "no_complete_local_list");
  // With a verified number the approved design (e6d0d86) allows ONE identification query; never a pricing request.
  assert.equal(hostCalls(CS).filter((r) => r.path === "/v1/catalog/cards").length, 1);
  assertNoPrices(res); assertNoPaidPricingRequests();
});
