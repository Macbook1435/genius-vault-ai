// OpenAI daily DOLLAR cap (2026-12-17, offline): worst-case reservation before every OpenAI request, settlement from
// OpenAI's usage report afterwards. Offline: fake AI, fake counter; no network, no database.
import test from "node:test";
import assert from "node:assert/strict";
import { worstCaseMicroUsd, actualMicroUsd, OPENAI_PRICES, IMAGE_TOKENS_MAX, MAX_RESERVATION_MICRO_USD } from "../api/_lib/openai-cost.js";
import { createSpendGuard } from "../api/_lib/spend-guard.js";
import { counterFromEnv } from "../api/_lib/spend-counter-pg.js";
import { REASONING_TOKEN_ALLOWANCE } from "../api/_lib/ai-models.js";
import { setup, scan } from "./helpers/scan-harness.mjs";
import { fakes } from "./helpers/fake-state.mjs";

test("worst case: images at the per-model maximum, text 1 token/char, output at the sent limit (reasoning included)", () => {
  assert.equal(worstCaseMicroUsd({ model: "gpt-4o", imageCount: 2, textChars: 1000, maxTokens: 500 }), Math.ceil((2 * 1445 + 1000) * 2.5 + 500 * 10));
  assert.equal(worstCaseMicroUsd({ model: "gpt-6.1-terra", imageCount: 6, textChars: 100, maxTokens: 180 }), Math.ceil((6 * 30000 + 100) * 1 + (180 + REASONING_TOKEN_ALLOWANCE) * 5));
  assert.equal(worstCaseMicroUsd({ model: "gpt-6-luna", imageCount: 0, textChars: 0, maxTokens: 1 }), Math.ceil((1 + REASONING_TOKEN_ALLOWANCE) * 0.5));
});

test("worst case is never below the real cost measured in the Dec 17 benchmark (every luna/terra request shape)", () => {
  // From results-20261217-212520.json: worst observed input/output per (model, images).
  const seen = [["gpt-6-luna", 4, 4134, 302], ["gpt-6.1-terra", 4, 4134, 103], ["gpt-6-luna", 6, 8010, 181], ["gpt-6.1-terra", 6, 8010, 94]];
  for (const [model, imageCount, input, output] of seen) {
    const worst = worstCaseMicroUsd({ model, imageCount, textChars: 0, maxTokens: 180 });
    const real = actualMicroUsd(model, { prompt_tokens: input, completion_tokens: output });
    assert.ok(worst >= real * 10, `${model} ${imageCount}: worst ${worst} vs real ${real}`);
  }
});

test("worst case refuses what cannot be priced or is not allowed; every scanner shape fits under the database's $0.50 per request", () => {
  assert.throws(() => worstCaseMicroUsd({ model: "gpt-5", imageCount: 1, textChars: 1, maxTokens: 1 }), /not allowed/);
  assert.throws(() => worstCaseMicroUsd({ model: "gpt-4o", imageCount: -1, textChars: 1, maxTokens: 1 }), /bad cost inputs/);
  assert.throws(() => worstCaseMicroUsd({ model: "gpt-4o", imageCount: 1, textChars: 1.5, maxTokens: 1 }), /bad cost inputs/);
  assert.throws(() => worstCaseMicroUsd({ model: "gpt-6-luna", imageCount: 1, textChars: 1, maxTokens: 1, env: {} }), /reasoning effort/);
  for (const model of Object.keys(OPENAI_PRICES)) {
    assert.ok(Number.isInteger(IMAGE_TOKENS_MAX[model]));
    assert.ok(worstCaseMicroUsd({ model, imageCount: 6, textChars: 20000, maxTokens: 1800 }) <= MAX_RESERVATION_MICRO_USD, model);
  }
});

test("actual cost: from the usage report only; missing or malformed -> null (never guessed)", () => {
  assert.equal(actualMicroUsd("gpt-6.1-terra", { prompt_tokens: 8010, completion_tokens: 87 }), 8445);
  for (const u of [null, {}, { prompt_tokens: 1 }, { prompt_tokens: -1, completion_tokens: 1 }, { prompt_tokens: "9", completion_tokens: 1 }]) assert.equal(actualMicroUsd("gpt-4o", u), null);
});

// ---------- guard ----------
const counterRec = (answer = { ok: true, reason: null, environment: "isolated-test", reservation: "11111111-2222-4333-8444-555555555555", reserved_micro: 7000 }) => {
  const takes = [], settles = [];
  return { takes, settles, take: async (kind, opts) => { takes.push([kind, opts]); return answer; },
    settleOpenaiUsd: async (id, actual) => { settles.push([id, actual]); return true; } };
};

test("guard hands the reservation to the counter, returns the reservation id, totals reservations in its snapshot", async () => {
  const c = counterRec();
  const g = createSpendGuard({ counter: c, expectEnvironment: "isolated-test" });
  const r = await g.take("openai", "A:openai", { reserveMicroUsd: 7000 });
  assert.deepEqual(r, { allowed: true, reason: null, reservation: "11111111-2222-4333-8444-555555555555" });
  assert.deepEqual(c.takes, [["openai", { reserveMicroUsd: 7000 }]]);
  assert.equal(g.snapshot().reservedMicroUsd, 7000);
  assert.equal(await g.settle("11111111-2222-4333-8444-555555555555", 120), true);
  assert.deepEqual(c.settles, [["11111111-2222-4333-8444-555555555555", 120]]);
});

test("guard: a usd_limit answer is refused (nothing sent); settle ignores bad input and counter errors", async () => {
  const g = createSpendGuard({ counter: counterRec({ ok: false, reason: "usd_limit", environment: "isolated-test" }), expectEnvironment: "isolated-test" });
  const r = await g.take("openai", "A:openai", { reserveMicroUsd: 5 });
  assert.deepEqual(r, { allowed: false, reason: "daily_usd_limit_reached" });
  const c = counterRec(); c.settleOpenaiUsd = async () => { throw new Error("db down"); };
  const g2 = createSpendGuard({ counter: c, expectEnvironment: "isolated-test" });
  assert.equal(await g2.settle("x", -1), false);
  assert.equal(await g2.settle(null, 1), false);
  assert.equal(await g2.settle("11111111-2222-4333-8444-555555555555", 1), false);
});

test("guard without opts calls the counter exactly as before (one argument)", async () => {
  let args = null;
  const g = createSpendGuard({ counter: { take: async (...a) => { args = a; return { ok: true, reason: null, environment: "isolated-test" }; } }, expectEnvironment: "isolated-test" });
  await g.take("cardsight", "A:cardsight-verify");
  assert.deepEqual(args, ["cardsight"]);
});

// ---------- counter SQL choice (fake pg; nothing connects) ----------
function fakePg() {
  const queries = [];
  class Pool { constructor() {} on() {} async query(sql, args) { queries.push([sql, args]);
    if (/gv_take_openai_usd/.test(sql)) return { rows: [{ r: { ok: true, reason: null, environment: "isolated-test", reservation: "11111111-2222-4333-8444-555555555555", reserved_micro: args[0] } }] };
    if (/gv_settle_openai_usd/.test(sql)) return { rows: [{ r: true }] };
    return { rows: [{ r: { ok: true, reason: null, environment: "isolated-test" } }] }; } async end() {} }
  return { queries, loadPg: async () => ({ default: { Pool } }) };
}
const TEST_TARGET = { host: "localhost", port: 5432, database: "postgres", user: "gv_billable_counter" };

test("counter: GV_OPENAI_USD_CAP=on -> gv_take_openai_usd with the reservation; missing/bad reservation refused without a query", async () => {
  const f = fakePg();
  const c = counterFromEnv({ GV_SPEND_COUNTER_PASSWORD: "x", GV_OPENAI_USD_CAP: "on" }, { target: TEST_TARGET, loadPg: f.loadPg });
  assert.equal(c.usdCap, true);
  for (const bad of [undefined, 0, -1, 1.5, 500001, "7"]) assert.deepEqual(await c.take("openai", { reserveMicroUsd: bad }), { ok: false, reason: "no_reservation" });
  assert.equal(f.queries.length, 0);
  const r = await c.take("openai", { reserveMicroUsd: 7000 });
  assert.equal(r.reservation, "11111111-2222-4333-8444-555555555555");
  assert.deepEqual(f.queries[0], ["select public.gv_take_openai_usd($1::bigint) as r", [7000]]);
  assert.equal(await c.settleOpenaiUsd("11111111-2222-4333-8444-555555555555", 120), true);
  assert.deepEqual(f.queries[1], ["select public.gv_settle_openai_usd($1::uuid, $2::bigint) as r", ["11111111-2222-4333-8444-555555555555", 120]]);
  assert.equal(await c.settleOpenaiUsd("not-a-uuid", 1), false);
  await c.take("cardsight");
  assert.deepEqual(f.queries.at(-1), ["select public.gv_take_billable($1) as r", ["cardsight"]]);
});

test("counter: cap not on ('', 'ON', '1', unset) -> unchanged request-only function; settle never runs", async () => {
  for (const v of [undefined, "", "ON", "1", "true"]) {
    const f = fakePg();
    const c = counterFromEnv({ GV_SPEND_COUNTER_PASSWORD: "x", ...(v === undefined ? {} : { GV_OPENAI_USD_CAP: v }) }, { target: TEST_TARGET, loadPg: f.loadPg });
    assert.equal(c.usdCap, false);
    await c.take("openai", { reserveMicroUsd: 7000 });
    assert.deepEqual(f.queries, [["select public.gv_take_openai() as r", []]]);
    assert.equal(await c.settleOpenaiUsd("11111111-2222-4333-8444-555555555555", 1), false);
  }
});

test("counter: on a production deployment the dollar cap is always on, whatever GV_OPENAI_USD_CAP says", async () => {
  for (const v of [undefined, "", "off", "0"]) {
    const f = fakePg();
    const c = counterFromEnv({ GV_SPEND_COUNTER_PASSWORD: "x", VERCEL_ENV: "production", ...(v === undefined ? {} : { GV_OPENAI_USD_CAP: v }) }, { target: TEST_TARGET, loadPg: f.loadPg });
    assert.equal(c.usdCap, true);
    assert.deepEqual(await c.take("openai"), { ok: false, reason: "no_reservation" });
    await c.take("openai", { reserveMicroUsd: 7000 });
    assert.deepEqual(f.queries, [["select public.gv_take_openai_usd($1::bigint) as r", [7000]]]);
  }
});

// ---------- through the real scan handler ----------
function usdCounter() {
  const takes = [], settles = []; let n = 0;
  return { takes, settles,
    take: async (kind, opts) => { takes.push([kind, opts]); n++; return { ok: true, reason: null, environment: "isolated-test", reservation: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, reserved_micro: opts?.reserveMicroUsd ?? null }; },
    settleOpenaiUsd: async (id, actual) => { settles.push([id, actual]); return true; } };
}

test("scan: every OpenAI request reserves its worst case first; each answered request with usage is settled once with its real cost", async () => {
  const c = usdCounter();
  setup({ spend: c });
  fakes.usage = { prompt_tokens: 3000, completion_tokens: 200 };
  await scan();
  const openai = c.takes.filter(([k]) => k === "openai");
  assert.ok(openai.length >= 3);
  for (const [, opts] of openai) assert.ok(Number.isInteger(opts.reserveMicroUsd) && opts.reserveMicroUsd > 0 && opts.reserveMicroUsd <= 500000);
  assert.equal(c.settles.length, openai.length, "one settlement per answered request");
  assert.equal(new Set(c.settles.map(([id]) => id)).size, c.settles.length, "each reservation settled once");
  for (const [, actual] of c.settles) assert.ok(actual > 0);
  // each settlement is below its own reservation
  for (const [id, actual] of c.settles) {
    const i = Number(id.slice(-12)) - 1;
    assert.ok(actual <= openai[i][1].reserveMicroUsd);
  }
});

test("scan: no usage report -> nothing settled (full worst case stays counted)", async () => {
  const c = usdCounter();
  setup({ spend: c });
  fakes.usage = null;
  await scan();
  assert.ok(c.takes.some(([k]) => k === "openai"));
  assert.equal(c.settles.length, 0);
});

test("scan: a real cost above the reservation is never settled", async () => {
  const c = usdCounter();
  setup({ spend: c });
  fakes.usage = { prompt_tokens: 50_000_000, completion_tokens: 10 };
  await scan();
  assert.equal(c.settles.length, 0);
});

test("scan: an answer from a dearer service tier is never settled (full worst case stays counted)", async () => {
  const c = usdCounter();
  setup({ spend: c });
  fakes.usage = { prompt_tokens: 3000, completion_tokens: 200 };
  fakes.serviceTier = "priority";
  try { await scan(); } finally { fakes.serviceTier = null; }
  assert.ok(c.takes.some(([k]) => k === "openai"));
  assert.equal(c.settles.length, 0);
});

test("scan: the dollar cap refusing stops the request (nothing sent) - fail closed", async () => {
  setup({ spend: { take: async () => ({ ok: false, reason: "usd_limit", environment: "isolated-test" }) } });
  await scan();
  assert.equal(fakes.visionCalls.length, 0);
});

// ---------- static: there is exactly ONE way to reach OpenAI, and it goes through the cap ----------
test("static: one OpenAI client, one request call, and the reservation is taken right before it", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (/\.(m?js)$/.test(e.name)) files.push(p); } };
  walk(new URL("../api", import.meta.url).pathname);
  const hits = (re) => files.flatMap((f) => (fs.readFileSync(f, "utf8").match(re) || []).map(() => path.basename(f)));
  assert.deepEqual(hits(/new OpenAI\(/g), ["scan.js"]);
  assert.deepEqual(hits(/\.create\(\{/g).filter((f) => f === "scan.js").length, 1);
  assert.deepEqual(hits(/api\.openai\.com|responses\.create|embeddings\.create|images\.generate/g), []);
  const src = fs.readFileSync(new URL("../api/scan.js", import.meta.url), "utf8");
  assert.equal((src.match(/function getOpenAI\(\)/g) || []).length, 1, "one client factory");
  assert.equal((src.match(/(?<!function )getOpenAI\(\)/g) || []).length, 1, "the client is used in exactly one place");
  const call = src.slice(src.indexOf("const call = async () => {"), src.indexOf("completions.create("));
  assert.match(call, /getOpenAI\(\);[\s\S]*await requireSpend\("openai", "A:openai", \{ reserveMicroUsd \}\)/);
  assert.ok(!/completions\.create/.test(call), "no request before the reservation");
});

test("scan: counter error, slow counter, missing reservation id or wrong environment -> nothing sent (fail closed)", async () => {
  const cases = [
    { take: async () => { throw new Error("db down"); } },
    { take: () => new Promise(() => {}) }, // never answers: the 2 s guard timeout refuses
    { take: async () => ({ ok: false, reason: "no_reservation", environment: "isolated-test" }) },
    { take: async () => ({ ok: true, reason: null, environment: "production", reservation: "00000000-0000-4000-8000-000000000001" }) },
  ];
  for (const spend of cases) {
    setup({ spend });
    await scan();
    assert.equal(fakes.visionCalls.length, 0);
  }
});

test("scan with the new readers (gpt-6-luna + gpt-6.1-terra, effort low) under the dollar cap: runs, every request reserved and settled", async () => {
  const c = usdCounter();
  setup({ spend: c, env: { OPENAI_VISION_MODEL: "gpt-6-luna", OPENAI_TIEBREAK_MODEL: "gpt-6.1-terra", OPENAI_REASONING_EFFORT: "low" } });
  fakes.usage = { prompt_tokens: 4000, completion_tokens: 150 };
  const res = await scan();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body)?.slice(0, 300));
  const models = new Set(fakes.visionCalls.map((p) => p.model));
  assert.ok([...models].every((m) => m === "gpt-6-luna" || m === "gpt-6.1-terra"), [...models].join());
  for (const p of fakes.visionCalls) {
    assert.equal(p.reasoning_effort, "low"); assert.equal(p.max_tokens, null); assert.ok(p.max_completion_tokens > 1200);
  }
  const openai = c.takes.filter(([k]) => k === "openai");
  assert.equal(openai.length, fakes.visionCalls.length);
  const reservedTotal = openai.reduce((a, [, o]) => a + o.reserveMicroUsd, 0);
  assert.ok(reservedTotal < 1_000_000, `one full scan reserves ${reservedTotal} micro-dollars worst case`);
  assert.equal(c.settles.length, openai.length);
  console.log(`new readers, one scan: ${openai.length} requests, worst case reserved $${(reservedTotal / 1e6).toFixed(4)}, settled to $${(c.settles.reduce((a, [, x]) => a + x, 0) / 1e6).toFixed(4)}`);
});
