// The 9 offline spending-control tests required before any paid benchmark key is created
// (benchmark plan section 6a; approved by Gary 2026-11-30 18:42 ET). Simulated providers only:
// no network, no keys, no real AI. Tests 3 and 7 are ALSO run against real PostgreSQL locking and
// persistence in tests/db/run-bench-spend-sql-tests.sh (throwaway local database).
import test from "node:test";
import assert from "node:assert/strict";
import { memoryStore, createSpendMeter } from "../tools/benchmark/spend-meter.mjs";
import { worstCaseMicroUsd, reservationPrice, actualMicroUsd, MODELS } from "../tools/benchmark/prices.mjs";
import { runBenchmark } from "../tools/benchmark/run.mjs";

const USD = 1_000_000; // micro-USD per dollar
const ALL_ON = { openai: true, google: true, anthropic: true, total: true };
const ROUND1_CAPS = { openai: 5 * USD, google: 3 * USD, anthropic: 6 * USD, total: 15 * USD };
const meterWith = (caps, enabled = ALL_ON) => { const store = memoryStore({ caps, enabled }); return { store, meter: createSpendMeter(store) }; };

// Simulated providers: count every request that would have been sent, return the usage we choose.
const realistic = (p, req) => ({ inputTokens: Math.ceil(req.photos.length * MODELS[req.model].imageMax * 0.5 + req.task.length / 4), outputTokens: Math.ceil(req.maxOutputTokens * 0.7) });
function fakeProviders(usageFor = realistic, behave = {}) {
  const sent = { openai: 0, google: 0, anthropic: 0 };
  const make = (p) => async (req) => {
    sent[p]++;
    if (behave[p] === "throw") throw new Error("provider error after send");
    if (behave[p] === "timeout") throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    return { answer: { ok: true, card: req.card }, usage: usageFor(p, req) };
  };
  return { sent, providers: { openai: make("openai"), google: make("google"), anthropic: make("anthropic") } };
}
const call = (model, over = {}) => ({ name: "identification", model, images: 2, prompt: "x".repeat(2000), maxOutputTokens: 1200, reasoningAllowance: 1000, ...over });
const cards = (n) => Array.from({ length: n }, (_, i) => ({ id: `card-${i + 1}`, photos: ["front", "back"] }));

// ---------- 1. Cap reached → refused, zero further requests ----------
test("1. provider cap reached: the next request is refused and never sent (and the $15 total cap blocks too)", async () => {
  const worst = worstCaseMicroUsd({ model: "gemini-3.8-flash", images: 2, promptChars: 2000, maxOutputTokens: 1200, reasoningAllowance: 1000, when: "2026-12-05" });
  const { meter, store } = meterWith({ ...ROUND1_CAPS, google: worst * 3 }); // room for exactly 3 worst-case charges
  const fake = fakeProviders(() => undefined); // no usage reported → each request charged its full worst case
  const out = await runBenchmark({ cards: cards(10), arms: [{ id: "A3", calls: [call("gemini-3.8-flash")] }], providers: fake.providers, meter, when: "2026-12-05" });
  assert.equal(fake.sent.google, 3, "exactly 3 sent, the 4th refused before sending");
  assert.equal(out.incomplete.A3, "cap");
  assert.equal(store.rows.google.spent, store.rows.google.cap);
  assert.equal(out.log.filter((l) => !l.sent).length, 1);

  // total cap: each provider under its own cap, but the shared total blocks the request that would cross it
  const w = worstCaseMicroUsd({ model: "claude-sonnet-5-5", images: 2, promptChars: 2000, maxOutputTokens: 1200, reasoningAllowance: 1000 });
  const t = meterWith({ openai: 100 * USD, google: 100 * USD, anthropic: 100 * USD, total: w * 2 });
  const f2 = fakeProviders(() => undefined);
  const out2 = await runBenchmark({ cards: cards(5), arms: [{ id: "A4", calls: [call("claude-sonnet-5-5")] }], providers: f2.providers, meter: t.meter });
  assert.equal(f2.sent.anthropic, 2);
  assert.equal(out2.incomplete.A4, "cap");
  assert.ok(t.store.rows.total.spent + t.store.rows.total.reserved <= t.store.rows.total.cap);
});

test("1b. an actual cost ABOVE its worst case is charged IN FULL to the provider and the total, and stops ALL providers", async () => {
  // Fixed after ChatGPT's review of 38da502: the excess used to be kept outside the spending balance and only the
  // offending provider stopped, so the others could keep spending past the real combined budget.
  const { meter, store } = meterWith(ROUND1_CAPS);
  const huge = { inputTokens: 100_000_000, outputTokens: 0 }; // $150 at Gemini's reservation price
  const fake = fakeProviders((p, req) => (p === "google" ? huge : realistic(p, req)));
  const arms = [{ id: "A3", calls: [call("gemini-3.8-flash")] }, { id: "A1", calls: [call("gpt-6-luna")] }, { id: "A4", calls: [call("claude-sonnet-5-5")] }];
  const out = await runBenchmark({ cards: cards(10), arms, providers: fake.providers, meter, when: "2026-12-05" });
  assert.equal(fake.sent.google, 1, "nothing more to Google after the overage");
  assert.equal(fake.sent.openai, 0, "OpenAI stopped too (its turn came after the overage)");
  assert.equal(fake.sent.anthropic, 0, "Anthropic stopped too");
  assert.deepEqual(out.incomplete, { A3: "disabled", A1: "disabled", A4: "disabled" });
  const full = 150 * USD;
  assert.equal(store.rows.google.spent, full, "full actual charged to the provider, not capped at the reservation");
  assert.equal(store.rows.total.spent, full, "full actual charged to the total");
  assert.ok(store.rows.total.spent > store.rows.total.cap, "the real overspend is visible, never hidden");
  assert.ok(store.rows.google.overage > 0 && store.rows.total.overage > 0);
  for (const k of ["openai", "google", "anthropic", "total"]) assert.equal(store.rows[k].enabled, false, k);
});

test("1c. an overage on one provider while another provider's request is in flight: that request is still fully charged, then nothing else is sent", async () => {
  const { meter, store } = meterWith(ROUND1_CAPS);
  const rOpen = await meter.reserve("openai", 50_000);                 // OpenAI request in flight
  const rGoogle = await meter.reserve("google", 10_000);
  await meter.settle(rGoogle, 2_000_000);                              // Google overage → everything OFF
  await meter.settle(rOpen, 40_000);                                    // in-flight OpenAI answer still counted
  assert.equal(store.rows.openai.spent, 40_000);
  assert.equal(store.rows.total.spent, 2_040_000);
  for (const p of ["openai", "google", "anthropic"]) assert.deepEqual(await meter.reserve(p, 1), { ok: false, reason: "disabled" }, p);
});

// ---------- 2. Reservation prevents overshoot ----------
test("2. a request whose WORST case would cross the cap is refused even though spent is still under the cap", async () => {
  const worst = worstCaseMicroUsd({ model: "claude-sonnet-5-5", images: 2, promptChars: 2000, maxOutputTokens: 1200, reasoningAllowance: 1000 });
  const { meter, store } = meterWith({ ...ROUND1_CAPS, anthropic: worst * 2 });
  const first = await meter.reserve("anthropic", worst + worst / 2); await meter.settle(first, worst + worst / 2); // spent = 1.5 × worst
  assert.ok(store.rows.anthropic.spent < store.rows.anthropic.cap, "still under the cap");
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(1), arms: [{ id: "A4", calls: [call("claude-sonnet-5-5")] }], providers: fake.providers, meter });
  assert.equal(fake.sent.anthropic, 0, "refused before sending: its worst case would pass the cap");
  assert.equal(out.incomplete.A4, "cap");
  assert.equal(store.rows.anthropic.reserved, 0);
});

// ---------- 3. Simultaneous requests near the cap ----------
test("3. 50 simultaneous reservations near the cap never exceed it (memory store; PostgreSQL version in tests/db)", async () => {
  const { meter, store } = meterWith({ ...ROUND1_CAPS, openai: 20 * 1000 });
  const results = await Promise.all(Array.from({ length: 50 }, () => meter.reserve("openai", 1000)));
  assert.equal(results.filter((r) => r.ok).length, 20);
  assert.ok(store.rows.openai.spent + store.rows.openai.reserved <= store.rows.openai.cap);
  assert.ok(results.filter((r) => !r.ok).every((r) => r.reason === "cap"));
});

// ---------- 4. Unknown cost = full reservation ----------
test("4. missing usage, malformed usage, error after sending, or timeout → charged the full reservation", async () => {
  for (const [label, usageFor, behave] of [
    ["missing usage", () => undefined, {}],
    ["malformed usage", () => ({ inputTokens: "lots", outputTokens: -5 }), {}],
    ["error after send", undefined, { openai: "throw" }],
    ["timeout", undefined, { openai: "timeout" }],
  ]) {
    const { meter, store } = meterWith(ROUND1_CAPS);
    const fake = fakeProviders(usageFor, behave);
    const out = await runBenchmark({ cards: cards(1), arms: [{ id: "A1", calls: [call("gpt-6-luna")] }], providers: fake.providers, meter });
    const sentLogs = out.log.filter((l) => l.sent);
    assert.ok(sentLogs.length >= 1, label);
    for (const l of sentLogs) { assert.equal(l.actual, null, label); assert.equal(l.charged, l.worst, label); }
    assert.equal(store.rows.openai.spent, sentLogs.reduce((s, l) => s + l.worst, 0), label);
    assert.equal(store.rows.openai.reserved, 0, label);
  }
});

// ---------- 5. Meter unavailable → nothing sent ----------
test("5. meter unavailable (store throws) → zero requests sent, arm stopped with meter_unavailable", async () => {
  const broken = { reserve: async () => { throw new Error("database down"); }, settle: async () => { throw new Error("database down"); } };
  const meter = createSpendMeter(broken);
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(5), arms: [{ id: "A0", calls: [call("gpt-4o-mini")] }, { id: "A3", calls: [call("gemini-3.8-flash")] }], providers: fake.providers, meter });
  assert.deepEqual(fake.sent, { openai: 0, google: 0, anthropic: 0 });
  assert.deepEqual(out.incomplete, { A0: "meter_unavailable", A3: "meter_unavailable" });
});

// ---------- 6. Kill switches ----------
test("6. kill switch: one provider off → zero requests to it, others unaffected; all off → zero requests", async () => {
  const arms = [{ id: "A1", calls: [call("gpt-6-luna")] }, { id: "A3", calls: [call("gemini-3.8-flash")] }, { id: "A4", calls: [call("claude-sonnet-5-5")] }];
  const one = meterWith(ROUND1_CAPS, { ...ALL_ON, google: false });
  const f1 = fakeProviders();
  const o1 = await runBenchmark({ cards: cards(2), arms, providers: f1.providers, meter: one.meter });
  assert.equal(f1.sent.google, 0);
  assert.ok(f1.sent.openai > 0 && f1.sent.anthropic > 0);
  assert.equal(o1.incomplete.A3, "disabled");

  const all = meterWith(ROUND1_CAPS, { openai: true, google: true, anthropic: true, total: false });
  const f2 = fakeProviders();
  await runBenchmark({ cards: cards(2), arms, providers: f2.providers, meter: all.meter });
  assert.deepEqual(f2.sent, { openai: 0, google: 0, anthropic: 0 });

  const def = meterWith(ROUND1_CAPS, {}); // defaults: everything OFF
  const f3 = fakeProviders();
  await runBenchmark({ cards: cards(2), arms, providers: f3.providers, meter: def.meter });
  assert.deepEqual(f3.sent, { openai: 0, google: 0, anthropic: 0 }, "switches start OFF");

  // switching off mid-run stops further requests at once
  const mid = meterWith(ROUND1_CAPS);
  let n = 0;
  const f4 = fakeProviders(() => { if (++n === 3) mid.store.setEnabled("openai", false); return { inputTokens: 10, outputTokens: 10 }; });
  await runBenchmark({ cards: cards(10), arms: [{ id: "A1", calls: [call("gpt-6-luna")] }], providers: f4.providers, meter: mid.meter });
  assert.equal(f4.sent.openai, 3);
});

// ---------- 7. Persistence across a restart ----------
test("7. a new meter over the same store keeps the spent amount (real restart persistence is tested in PostgreSQL)", async () => {
  const store = memoryStore({ caps: ROUND1_CAPS, enabled: ALL_ON });
  const m1 = createSpendMeter(store);
  const r = await m1.reserve("anthropic", 4 * USD); await m1.settle(r, 4 * USD);
  const m2 = createSpendMeter(store); // "restart"
  assert.deepEqual(await m2.reserve("anthropic", 3 * USD), { ok: false, reason: "cap" });
  assert.equal(store.rows.anthropic.spent, 4 * USD);
});

// ---------- 8. Gemini's Jan 1, 2027 price rise ----------
test("8. reservations use the higher scheduled price: Gemini 3.8 Flash at $1.50/$7.50 even in December", () => {
  assert.deepEqual(reservationPrice("gemini-3.8-flash", "2026-12-15"), { in: 1.5, out: 7.5 });
  assert.deepEqual(reservationPrice("gemini-3.8-flash", "2027-02-01"), { in: 1.5, out: 7.5 });
  const dec = worstCaseMicroUsd({ model: "gemini-3.8-flash", images: 2, promptChars: 2000, maxOutputTokens: 1200, when: "2026-12-15" });
  const jan = worstCaseMicroUsd({ model: "gemini-3.8-flash", images: 2, promptChars: 2000, maxOutputTokens: 1200, when: "2027-01-02" });
  assert.equal(dec, jan);
  assert.equal(actualMicroUsd("gemini-3.8-flash", { inputTokens: 1_000_000, outputTokens: 0 }, "2026-12-15"), 1_500_000);
  assert.throws(() => worstCaseMicroUsd({ model: "gpt-9-unknown", maxOutputTokens: 10 }), /unknown benchmark model/);
  assert.throws(() => worstCaseMicroUsd({ model: "gpt-6-luna", maxOutputTokens: 0 }), /maxOutputTokens/);
});

// ---------- 9. Full offline dry run of phase 1 ----------
test("9. full offline dry run: 10 cards × 5 arms, blind and interleaved, within the round-1 caps; every request logged", async () => {
  const { meter, store } = meterWith(ROUND1_CAPS);
  const seen = [];
  const fake = fakeProviders((p, req) => { seen.push(req); return realistic(p, req); });
  const profile = (fast, strong) => [
    call(fast, { name: "identification" }), call(fast, { name: "combined_check", maxOutputTokens: 800 }),
    call(strong, { name: "strong_check", maxOutputTokens: 500 }),
    call(strong, { name: "tiebreak_1", images: 1, maxOutputTokens: 150 }), call(strong, { name: "tiebreak_2", images: 1, maxOutputTokens: 150 }), call(strong, { name: "tiebreak_3", images: 1, maxOutputTokens: 150 }),
  ];
  const arms = [
    { id: "A0", calls: profile("gpt-4o-mini", "gpt-4o") },
    { id: "A1", calls: profile("gpt-6-luna", "gpt-6-luna") },
    { id: "A2", calls: profile("gpt-6.1-terra", "gpt-6.1-terra") },
    { id: "A3", calls: profile("gemini-3.8-flash", "gemini-3.8-flash") },
    { id: "A4", calls: profile("claude-sonnet-5-5", "claude-sonnet-5-5") },
  ];
  const out = await runBenchmark({ cards: cards(10), arms, providers: fake.providers, meter, when: "2026-12-10" });
  assert.deepEqual(out.incomplete, {}, JSON.stringify(out.incomplete));
  assert.equal(out.log.length, 10 * 5 * 6, "every request logged");
  assert.equal(out.results.length, 10 * 5 * 6);
  // interleaved card by card: card-1 for all arms before card-2
  assert.deepEqual([...new Set(out.log.slice(0, 30).map((l) => l.arm))], ["A0", "A1", "A2", "A3", "A4"]);
  // blind: each request carries only its own card, photos and fixed task
  assert.ok(seen.every((r) => Object.keys(r).sort().join() === "card,maxOutputTokens,model,photos,reasoning,reasoningAllowance,task"));
  for (const k of ["openai", "google", "anthropic", "total"]) {
    assert.ok(store.rows[k].spent <= store.rows[k].cap, k);
    assert.equal(store.rows[k].reserved, 0, k);
  }
  const spent = Object.fromEntries(["openai", "google", "anthropic", "total"].map((k) => [k, store.rows[k].spent / USD]));
  console.log("DRY-RUN SPEND (simulated usage: half the image maximum, 70% of the answer limit; USD):", JSON.stringify(spent));
});

// ---------- Settlement hardening (ChatGPT's request, 2026-11-30 19:36 ET; approved by Gary 19:37 ET, offline only) ----------
// A settlement must not be able to corrupt the meter: no negative costs, no unknown or fake reservations, no wrong
// provider or amount supplied by the caller, and no settling the same reservation twice.
test("10. negative cost is refused and changes nothing", async () => {
  const { meter, store } = meterWith(ROUND1_CAPS);
  const r = await meter.reserve("openai", 100_000);
  const before = JSON.stringify(store.rows);
  assert.deepEqual(await meter.settle(r, -5_000_000), { ok: false, reason: "negative_cost" });
  assert.deepEqual(await meter.settle(r, 1.5), { ok: false, reason: "negative_cost" }, "non-integer refused too");
  assert.equal(JSON.stringify(store.rows), before, "spent, reserved and switches unchanged");
  assert.equal((await meter.settle(r, 40_000)).ok, true, "the real settlement still works afterwards");
  assert.equal(store.rows.openai.spent, 40_000);
});

test("11. unknown, missing or made-up reservation IDs are refused and change nothing", async () => {
  const { meter, store } = meterWith(ROUND1_CAPS);
  await meter.reserve("google", 50_000);
  const before = JSON.stringify(store.rows);
  for (const id of [999, 0, -1, null, undefined, "1", 1.5]) {
    const out = await meter.settle({ id }, 10);
    assert.equal(out.ok, false, String(id));
    assert.match(out.reason, /^(unknown_reservation|bad_reservation)$/, String(id));
  }
  assert.equal(JSON.stringify(store.rows), before);
});

test("12. the caller cannot choose the provider or the reserved amount at settlement", async () => {
  const { meter, store } = meterWith(ROUND1_CAPS);
  const r = await meter.reserve("anthropic", 200_000);
  // a forged reservation object claiming another provider and a huge amount: only the ID is used
  const forged = { ...r, provider: "openai", amount: 999_999_999 };
  const out = await meter.settle(forged, 150_000);
  assert.equal(out.ok, true);
  assert.equal(store.rows.anthropic.spent, 150_000, "charged to the provider in the ledger");
  assert.equal(store.rows.anthropic.reserved, 0, "released exactly the ledger amount");
  assert.equal(store.rows.openai.spent, 0);
  assert.equal(store.rows.openai.reserved, 0);
  assert.equal(store.rows.total.reserved, 0);
});

test("13. a reservation can be settled only once (duplicate settlement refused, books unchanged)", async () => {
  const { meter, store } = meterWith(ROUND1_CAPS);
  const r = await meter.reserve("openai", 100_000);
  assert.equal((await meter.settle(r, 60_000)).ok, true);
  const before = JSON.stringify(store.rows);
  assert.deepEqual(await meter.settle(r, 0), { ok: false, reason: "already_settled" });
  assert.deepEqual(await meter.settle(r, null), { ok: false, reason: "already_settled" });
  assert.equal(JSON.stringify(store.rows), before);
  // simultaneous duplicates: exactly one wins
  const r2 = await meter.reserve("openai", 100_000);
  const outs = await Promise.all(Array.from({ length: 10 }, () => meter.settle(r2, 70_000)));
  assert.equal(outs.filter((o) => o.ok).length, 1);
  assert.equal(store.rows.openai.spent, 130_000);
  assert.equal(store.rows.openai.reserved, 0);
});

test("14. invalid providers and amounts are refused at reservation", async () => {
  const { meter, store } = meterWith(ROUND1_CAPS);
  for (const p of ["x", "", null, "OPENAI", "total"]) assert.equal((await meter.reserve(p, 10)).ok, false, String(p));
  for (const a of [0, -1, 1.5, null, Infinity]) assert.deepEqual(await meter.reserve("openai", a), { ok: false, reason: "bad_amount" }, String(a));
  assert.equal(store.rows.total.reserved, 0);
});

test("15. a settlement the meter refuses stops that arm at once (the runner never keeps going on bad books)", async () => {
  const store = memoryStore({ caps: ROUND1_CAPS, enabled: ALL_ON });
  const real = createSpendMeter(store);
  const meter = { reserve: real.reserve, settle: async () => ({ ok: false, reason: "already_settled" }) };
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(5), arms: [{ id: "A1", calls: [call("gpt-6-luna")] }], providers: fake.providers, meter });
  assert.equal(fake.sent.openai, 1);
  assert.equal(out.incomplete.A1, "settle_already_settled");
});

test("16. meter unavailable at settlement → reported as meter_unavailable, arm stopped", async () => {
  const store = memoryStore({ caps: ROUND1_CAPS, enabled: ALL_ON });
  const meter = createSpendMeter({ reserve: store.reserve, settle: async () => { throw new Error("database down"); } });
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(3), arms: [{ id: "A1", calls: [call("gpt-6-luna")] }], providers: fake.providers, meter });
  assert.equal(fake.sent.openai, 1);
  assert.equal(out.incomplete.A1, "settle_meter_unavailable");
});
