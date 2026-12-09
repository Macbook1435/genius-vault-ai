// Spending guard (2026-12-08, Gary-approved, TEST only): no paid request - OpenAI, CardSight or TheCardAPI, retries
// included - leaves without a per-scan unit AND a daily unit from the shared counter. Offline: the scan handler runs
// with fake OpenAI and fake provider routes; the network is blocked.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, scan, sockets, fakes, hostCalls, spendTakes, allowAllCounter } from "./helpers/scan-harness.mjs";
import { setDailyPricingStoreForTests } from "../api/_lib/request-budget.js";
import { createSpendGuard, runWithSpendGuard, requireSpend, ATTEMPT_CAPS, STORE_TIMEOUT_MS } from "../api/_lib/spend-guard.js";
import { card, catalog, dailyStore } from "./helpers/pathway-fixtures.mjs";

const CS = "api.cardsight.ai";
const CS_KEY = { CARDSIGHT_API_KEY: "cs-placeholder" };
const counter = (answer) => ({ take: async (kind) => { spendTakes.push(kind); return typeof answer === "function" ? answer(kind) : answer; } });
const paidRequests = () => fakes.visionCalls.length + hostCalls(CS).length + hostCalls("www.thecardapi.com").length;
test.afterEach(() => { setDailyPricingStoreForTests(null); delete process.env.GV_FAKE_OPENAI_429; });

// ---------- the guard itself ----------
test("G1. caps are the measured maxima + 2 for retries; TheCardAPI 1", () => {
  assert.deepEqual({ ...ATTEMPT_CAPS }, { "A:openai": 11, "A:cardsight-verify": 6, "A:cardsight-price": 10, "A:thecardapi": 1 });
});

test("G2. every refusal reason; a refused unit is never refunded; unknown kinds and caps refused", async () => {
  const ok = { ok: true, reason: null, environment: "isolated-test" };
  const cases = [
    [{ counter: null }, "daily_counter_unavailable"],
    [{ counter: { take: async () => ok }, expectEnvironment: "" }, "spend_environment_not_set"],
    [{ counter: { take: async () => ({ ok: false, reason: "disabled", environment: "isolated-test" }) } }, "daily_counter_disabled"],
    [{ counter: { take: async () => ({ ok: false, reason: "limit", environment: "isolated-test" }) } }, "daily_limit_reached"],
    [{ counter: { take: async () => ({ ok: "true", environment: "isolated-test" }) } }, "daily_counter_refused"],
    [{ counter: { take: async () => null } }, "daily_counter_refused"],
    [{ counter: { take: async () => { throw new Error("db down"); } } }, "daily_counter_error"],
    [{ counter: { take: async () => ({ ok: true, environment: "production" }) } }, "daily_counter_wrong_environment"],
  ];
  for (const [opts, reason] of cases) {
    const g = createSpendGuard({ expectEnvironment: "isolated-test", ...opts });
    assert.deepEqual(await g.take("openai", "A:openai"), { allowed: false, reason }, reason);
    assert.equal(g.snapshot().attempts["A:openai"], 1, "the per-scan unit stays used");
  }
  const g = createSpendGuard({ counter: { take: async () => ok }, expectEnvironment: "isolated-test" });
  assert.equal((await g.take("stripe", "A:openai")).reason, "unknown_kind");
  assert.equal((await g.take("openai", "A:not-a-cap")).reason, "scan_attempt_cap");
  for (let i = 0; i < 11; i++) assert.equal((await g.take("openai", "A:openai")).allowed, true);
  assert.equal((await g.take("openai", "A:openai")).reason, "scan_attempt_cap", "12th OpenAI attempt in one scan");
});

test("G3. a counter slower than 2 s is treated as a refusal", async () => {
  const g = createSpendGuard({ counter: { take: () => new Promise(() => {}) }, expectEnvironment: "isolated-test" });
  const t0 = Date.now();
  assert.equal((await g.take("cardsight", "A:cardsight-verify")).reason, "daily_counter_error");
  assert.ok(Date.now() - t0 >= STORE_TIMEOUT_MS - 50);
});

test("G4. outside a scan there is no guard: requireSpend refuses (nothing can be sent by accident)", async () => {
  await assert.rejects(requireSpend("openai", "A:openai"), (e) => e.code === "spend_refused" && e.reason === "no_spend_guard");
  const g = createSpendGuard({ counter: allowAllCounter(), expectEnvironment: "isolated-test" });
  await runWithSpendGuard(g, () => requireSpend("openai", "A:openai"));
  assert.equal(g.snapshot().sent, 1);
});

test("G5. simultaneous scans each get their own guard (no units shared or leaked between them)", async () => {
  const a = createSpendGuard({ counter: allowAllCounter(), expectEnvironment: "isolated-test" });
  const b = createSpendGuard({ counter: allowAllCounter(), expectEnvironment: "isolated-test" });
  await Promise.all([
    runWithSpendGuard(a, async () => { for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 1)); await requireSpend("openai", "A:openai"); } }),
    runWithSpendGuard(b, async () => { await requireSpend("cardsight", "A:cardsight-verify"); }),
  ]);
  assert.deepEqual(a.snapshot().attempts, { "A:openai": 3 }); assert.deepEqual(b.snapshot().attempts, { "A:cardsight-verify": 1 });
});

// ---------- the whole scanner ----------
for (const [label, spend] of [
  ["no counter configured (the real state today)", null],
  ["counter switched OFF", counter({ ok: false, reason: "disabled", environment: "isolated-test" })],
  ["daily limit reached", counter({ ok: false, reason: "limit", environment: "isolated-test" })],
  ["counter answers for the wrong environment", counter({ ok: true, environment: "production" })],
]) {
  test(`S1. ${label} → ZERO paid requests of any kind; clear 'scanning paused' answer`, async () => {
    setup({ env: CS_KEY, answers: card(), cardsight: catalog(), spend });
    setDailyPricingStoreForTests(dailyStore());
    const res = await scan();
    assert.equal(paidRequests(), 0, "no OpenAI, CardSight or TheCardAPI request");
    assert.equal(sockets.length, 0);
    assert.equal(res.statusCode, 503); assert.equal(res.body.code, "spending_paused");
    assert.match(res.body.error, /Scanning is paused/);
  });
}

test("S2. counter allows: every paid request took exactly one daily unit, of the right kind", async () => {
  setup({ env: CS_KEY, answers: card(), cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assert.equal(res.statusCode, 200);
  assert.equal(spendTakes.filter((k) => k === "openai").length, fakes.visionCalls.length);
  assert.equal(spendTakes.filter((k) => k === "cardsight").length, hostCalls(CS).length);
  assert.ok(hostCalls(CS, "/v1/pricing").length > 0, "a priced path was exercised");
  assert.equal(res.body.pricing.spend.sent, paidRequests());
  assert.deepEqual(res.body.pricing.spend.refused, []);
});

test("S3. OpenAI: the library's own retries are OFF; each 429 retry takes its own units (3 attempts = 3 units)", async () => {
  process.env.GV_FAKE_OPENAI_429 = "2";
  setup({ answers: card() });
  const res = await scan();
  assert.equal(fakes.openaiClientOptions.maxRetries, 0);
  assert.equal(spendTakes.filter((k) => k === "openai").length, fakes.visionCalls.length, "every attempt, failed ones included");
  assert.ok(fakes.visionCalls.some((c) => c.failed429));
  assert.ok(res.body.pricing?.spend || res.body.spend);
});

test("S4. CardSight: each 429 retry takes its own units, and the per-scan cap stops them (6 verification attempts at most)", async () => {
  setup({ env: CS_KEY, answers: card(), cardsight: async () => new Response("{}", { status: 429 }) });
  const res = await scan();
  assert.equal(res.statusCode, 200, "the scan still answers without catalog help");
  const cs = hostCalls(CS);
  assert.ok(cs.length <= ATTEMPT_CAPS["A:cardsight-verify"], `${cs.length} CardSight requests`);
  assert.equal(spendTakes.filter((k) => k === "cardsight").length, cs.length);
});

test("S5. limit reached mid-scan: the main read goes out, later paid requests are refused, the scan still answers safely", async () => {
  let openaiLeft = 1;
  setup({ env: CS_KEY, answers: card(), cardsight: catalog(),
    spend: counter((kind) => (kind === "openai" && openaiLeft-- > 0 ? { ok: true, environment: "isolated-test" } : { ok: false, reason: "limit", environment: "isolated-test" })) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assert.equal(res.statusCode, 200);
  assert.equal(fakes.visionCalls.length, 1, "only the main read was sent");
  assert.equal(hostCalls(CS).length, 0, "no catalog request without a unit");
  assert.notEqual(res.body.pricingDecision?.allowed, true); assert.equal(res.body.comps.count, 0);
  assert.ok(res.body.pricing.spend.refused.some((r) => /daily_limit_reached/.test(r)));
});

test("S6. no test in this file reached a real network socket", () => assert.equal(sockets.length, 0));

// ---------- 2026-12-09: controlled one-card test safeguards (Reviewer: "retries must not bypass the 9-request limit") ----------
test("S7. daily OpenAI allowance of 9 + OpenAI answering 429 twice on EVERY request → at most 9 requests ever reach OpenAI", async () => {
  process.env.GV_FAKE_OPENAI_429 = "2";
  let granted = 0;
  setup({ answers: card(), spend: counter((kind) => (kind === "openai" && granted < 9 ? (granted++, { ok: true, environment: "isolated-test" }) : { ok: false, reason: "limit", environment: "isolated-test" })) });
  await scan();
  assert.equal(fakes.openaiClientOptions.maxRetries, 0, "the library's hidden retries are off");
  assert.ok(fakes.visionCalls.length <= 9, `${fakes.visionCalls.length} requests reached OpenAI (failed 429 attempts included)`);
  assert.equal(fakes.visionCalls.length, granted, "every request that reached OpenAI took exactly one daily unit");
  assert.ok(spendTakes.filter((k) => k === "openai").length > 9, "further attempts were asked for and refused, not sent");
});

test("S8. no OpenAI key configured → 'temporarily unavailable', and NO spending unit is taken", async () => {
  setup({ env: { OPENAI_API_KEY: "" }, answers: card() });
  const res = await scan();
  assert.equal(res.statusCode, 503); assert.equal(res.body.code, "provider_unavailable");
  assert.equal(spendTakes.filter((k) => k === "openai").length, 0);
  assert.equal(fakes.visionCalls.length, 0);
});
