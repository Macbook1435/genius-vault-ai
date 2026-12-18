// Stage one (model migration, Phase A), offline only: model allow-list, the same-model independence rule,
// and empty / cut-off AI answers. Fake AI, fake catalog, every socket blocked; no real API call.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { setup, scan, sockets, fakes, hostCalls } from "./helpers/scan-harness.mjs";
import { setDailyPricingStoreForTests } from "../api/_lib/request-budget.js";
import { visionModels, assertAllowedModel, ALLOWED_VISION_MODELS, requestParams, refusalReason, ALLOWED_REASONING_EFFORTS, REASONING_TOKEN_ALLOWANCE } from "../api/_lib/ai-models.js";
import { card, baseCard, catalog, dailyStore, GOLD, RED } from "./helpers/pathway-fixtures.mjs";

const CS = "api.cardsight.ai";
const CS_KEY = { CARDSIGHT_API_KEY: "cs-placeholder" };
const pricingRequests = () => hostCalls(CS, "/v1/pricing").length;
const priced = (res) => res.body?.pricingDecision?.allowed === true || (res.body?.comps?.count || 0) > 0 || (res.body?.market?.sold?.count || 0) > 0;
async function run({ env = {}, answers }) {
  setup({ env: { ...CS_KEY, ...env }, answers, cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  return scan();
}
test.afterEach(() => setDailyPricingStoreForTests(null));

// ---------- Model allow-list ----------
test("allow-list: gpt-4o-mini, gpt-4o, and the prepared gpt-6-luna; defaults unchanged; unknown models refused", () => {
  // Updated 2026-12-08 (Gary-approved, TEST only): gpt-6-luna prepared as gpt-4o's replacement, not the default.
  assert.deepEqual([...ALLOWED_VISION_MODELS], ["gpt-4o-mini", "gpt-4o", "gpt-6-luna", "gpt-6.1-terra"]);
  assert.deepEqual(visionModels({}), { fast: "gpt-4o-mini", strong: "gpt-4o", allowed: true, independent: true });
  assert.equal(visionModels({ OPENAI_VISION_MODEL: "gpt-6-luna" }).allowed, false, "gpt-6-luna needs an explicit reasoning effort");
  assert.equal(visionModels({ OPENAI_VISION_MODEL: "gpt-6-luna", OPENAI_REASONING_EFFORT: "low" }).allowed, true);
  assert.throws(() => assertAllowedModel("gpt-9-unknown"), /not allowed/);
  assert.equal(assertAllowedModel("gpt-4o"), "gpt-4o");
});

test("unknown model setting → zero OpenAI requests, zero pricing requests, no prices", async () => {
  for (const env of [{ OPENAI_VISION_MODEL: "gpt-9-unknown" }, { OPENAI_TIEBREAK_MODEL: "gpt-9-unknown" }]) {
    const res = await run({ env, answers: card() });
    assert.equal(fakes.visionCalls.length, 0, JSON.stringify(env));
    assert.equal(pricingRequests(), 0);
    assert.equal(priced(res), false);
  }
});

test("swapped but allowed models (fast=gpt-4o, strong=gpt-4o-mini) behave like today: still priced from the exact parallel", async () => {
  const res = await run({ env: { OPENAI_VISION_MODEL: "gpt-4o", OPENAI_TIEBREAK_MODEL: "gpt-4o-mini" }, answers: card() });
  assert.equal(res.body.pricingDecision.allowed, true);
  assert.deepEqual(res.body.comps.items.map((i) => i.price).sort((a, b) => a - b), [480, 500, 520]);
  assert.ok(fakes.visionCalls.every((c) => ALLOWED_VISION_MODELS.includes(c.model)));
});

// ---------- Same-model independence rule (the double-check weakness) ----------
test("both readers on the same model → their agreement is not two confirmations: the normally priced card is not priced", async () => {
  const baseline = await run({ answers: card() });
  assert.equal(baseline.body.pricingDecision.allowed, true, "control: priced with two different models");
  for (const m of ALLOWED_VISION_MODELS) {
    const res = await run({ env: { OPENAI_VISION_MODEL: m, OPENAI_TIEBREAK_MODEL: m, OPENAI_REASONING_EFFORT: "low" }, answers: card() });
    assert.equal(priced(res), false, m);
    assert.equal(pricingRequests(), 0, m);
    assert.notEqual(res.body.verification.status, "verified", m);
    assert.ok(fakes.visionCalls.every((c) => c.model === m));
  }
});

test("same-model rule is applied at every two-reader step (tiebreak, serial photo retry, serial close-up, copyright close-up)", () => {
  // The serial-photo, serial close-up and copyright close-up paths need real image crops, which the offline
  // harness cannot produce, so this checks the guards are in place in the code; the tiebreak path is exercised above.
  const src = fs.readFileSync(new URL("../api/scan.js", import.meta.url), "utf8");
  assert.match(src, /agreed: visionModels\(\)\.independent && Boolean\(b && b\.answer === a\.answer\)/, "tiebreak");
  assert.match(src, /serialPhotoRetry\.serial && !visionModels\(\)\.independent/, "serial photo retry");
  assert.match(src, /p1\.den === p2\.den && !visionModels\(\)\.independent/, "serial close-up");
  assert.match(src, /serial close-up read 3", readSerialCloseup\(serialImage, visionModels\(\)\.fast/, "close-up read 3 uses the smaller model");
  assert.match(src, /copyrightCloseup: \(\) => !visionModels\(\)\.independent/, "copyright close-up");
  assert.doesNotMatch(src, /process\.env\.OPENAI_(VISION|TIEBREAK)_MODEL \|\|/, "every model choice goes through the registry");
});

// ---------- Empty and cut-off answers ----------
const BAD = [["empty", null], ["cut-off", { __raw: '{"cardNumberText":"BCP-1","player' }], ["not JSON", { __raw: "I cannot read this card." }]];
for (const name of ["sports_card_identification", "combined_check", "strong_check"]) {
  for (const [kind, value] of BAD) {
    test(`${kind} '${name}' answer → never verified-and-priced, zero pricing requests`, async () => {
      for (const make of [card, baseCard]) {
        const answers = make(); answers[name] = value;
        const res = await run({ answers });
        assert.equal(priced(res), false, `${make.name}: ${JSON.stringify(res.body?.pricingDecision)}`);
        assert.equal(pricingRequests(), 0, make.name);
        assert.ok([200, 500].includes(res.statusCode));
        if (res.statusCode === 200) assert.notEqual(res.body.verification.autoApproved, true);
      }
    });
  }
}

test("REGRESSION: an empty detail check no longer turns a numbered /5 card into a priced base card", async () => {
  // Found 2026-11-29 22:45 ET: with the combined check empty, the serial and parallel were cleared, pipeline v2
  // then read "no serial, colour or finish" as a confirmed base card, and base sales ($10, $14) were shown.
  const answers = card(); answers.combined_check = null;
  const res = await run({ answers });
  assert.equal(res.body.pricingDecision.allowed, false);
  assert.equal(res.body.pricingDecision.reason, "detail_check_unavailable");
  assert.equal(res.body.comps.count, 0);
  assert.notDeepEqual(res.body.pipeline.fields.parallel, { value: "Base", status: "confirmed" });
  assert.notEqual(res.body.pipeline.fields.parallel.status, "confirmed");
  assert.equal(pricingRequests(), 0);
});

test("a base card with its detail check present is still priced (the fix did not block legitimate base pricing)", async () => {
  setup({ env: CS_KEY, answers: baseCard(), cardsight: catalog({ parallels: [GOLD, RED] }) });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan();
  assert.equal(res.body.pricingDecision.allowed, true);
  assert.deepEqual(res.body.comps.items.map((i) => i.price).sort((a, b) => a - b), [10, 14]);
});

// ---------- Serial close-up: two reads from the same model are never two confirmations ----------
// Found by ChatGPT's review of b3911dd (2026-11-29 23:00 ET): when the smaller model missed the serial, a third
// read went to the stronger model, so two gpt-4o reads "confirmed" the serial between themselves.
async function closeupScan(read, { checkSerials = [null, null] } = {}) {
  const answers = card({ checkSerials });
  const seen = { fast: 0 };
  answers.serial_closeup = (base, n, params) => {
    const isFast = params.model === visionModels().fast;
    const serial = isFast ? read.fast[seen.fast++] ?? null : read.strong;
    return { ...base, stampedSerial: serial, isDate: false };
  };
  setup({ env: CS_KEY, answers, cardsight: catalog() });
  setDailyPricingStoreForTests(dailyStore());
  const res = await scan({ files: ["front", "back", "serial"] });
  return { res, models: fakes.visionCalls.filter((c) => c.name === "serial_closeup").map((c) => c.model) };
}

test("REGRESSION: smaller model misses the close-up twice, stronger model reads 3/5 → serial NOT confirmed, not priced", async () => {
  for (const checkSerials of [[null, null], ["3/5", "3/5"]]) {
    const { res, models } = await closeupScan({ fast: [null, null], strong: "3/5" }, { checkSerials });
    assert.deepEqual(models, ["gpt-4o-mini", "gpt-4o", "gpt-4o-mini"], "the extra read goes to the smaller model, never a second gpt-4o read");
    assert.notEqual(res.body.pipeline.fields.serial.status, "confirmed", JSON.stringify(checkSerials));
    assert.equal(priced(res), false, JSON.stringify(checkSerials));
    assert.equal(pricingRequests(), 0);
    assert.doesNotMatch(JSON.stringify(res.body), /confirmed from the close-up photo by two separate reads/);
  }
});

test("close-up confirmed only when the two DIFFERENT models agree (smaller model's retry reads 3/5, stronger reads 3/5)", async () => {
  const { res, models } = await closeupScan({ fast: [null, "3/5"], strong: "3/5" });
  assert.deepEqual(models, ["gpt-4o-mini", "gpt-4o", "gpt-4o-mini"]);
  assert.equal(res.body.pipeline.fields.serial.status, "confirmed");
  assert.match(JSON.stringify(res.body), /Serial 3\/5 confirmed from the close-up photo by two separate reads/);
  assert.equal(res.body.pricingDecision.allowed, true);
  assert.deepEqual(res.body.comps.items.map((i) => i.price).sort((a, b) => a - b), [480, 500, 520]);
});

test("close-up: the two models disagree (3/6 vs 3/5) → not confirmed, not priced", async () => {
  const { res } = await closeupScan({ fast: [null, "3/6"], strong: "3/5" });
  assert.notEqual(res.body.pipeline.fields.serial.status, "confirmed");
  assert.equal(priced(res), false);
  assert.equal(pricingRequests(), 0);
});

// ---------- gpt-6-luna prepared as the gpt-4o replacement (2026-12-08, TEST only, accuracy NOT yet tested) ----------
test("request fields: gpt-4o/gpt-4o-mini unchanged (max_tokens only); gpt-6-luna uses max_completion_tokens + explicit effort", () => {
  assert.deepEqual(requestParams("gpt-4o-mini", 1200, {}), { max_tokens: 1200 });
  assert.deepEqual(requestParams("gpt-4o", 500, { OPENAI_REASONING_EFFORT: "low" }), { max_tokens: 500 }, "effort never sent to gpt-4o");
  assert.deepEqual(requestParams("gpt-6-luna", 1200, { OPENAI_REASONING_EFFORT: "none" }), { max_completion_tokens: 1200 + REASONING_TOKEN_ALLOWANCE, reasoning_effort: "none" });
  assert.deepEqual([...ALLOWED_REASONING_EFFORTS], ["none", "low"]);
  for (const OPENAI_REASONING_EFFORT of [undefined, "", "medium", "high", "max", "LOW ; drop"]) {
    assert.throws(() => requestParams("gpt-6-luna", 1200, { OPENAI_REASONING_EFFORT }), /reasoning effort not set/, String(OPENAI_REASONING_EFFORT));
  }
  assert.throws(() => requestParams("gpt-9-unknown", 100, {}), /not allowed/);
  assert.throws(() => requestParams("gpt-4o", 0, {}), /bad token limit/);
  assert.equal(refusalReason({ OPENAI_VISION_MODEL: "gpt-6-luna" }), "reasoning_effort_not_set");
  assert.equal(refusalReason({ OPENAI_VISION_MODEL: "gpt-9-unknown" }), "model_not_allowed");
  assert.equal(refusalReason({}), null);
});

test("default scan: requests are exactly as before (gpt-4o-mini/gpt-4o, max_tokens, no reasoning fields)", async () => {
  await run({ answers: card() });
  assert.ok(fakes.visionCalls.length > 0);
  for (const c of fakes.visionCalls) {
    assert.ok(["gpt-4o-mini", "gpt-4o"].includes(c.model), c.model);
    assert.ok(Number.isInteger(c.max_tokens)); assert.equal(c.max_completion_tokens, null); assert.equal(c.reasoning_effort, null);
  }
});

test("gpt-6-luna chosen WITHOUT a reasoning effort → zero OpenAI requests, zero pricing requests, no prices", async () => {
  for (const env of [{ OPENAI_VISION_MODEL: "gpt-6-luna" }, { OPENAI_TIEBREAK_MODEL: "gpt-6-luna" }, { OPENAI_VISION_MODEL: "gpt-6-luna", OPENAI_REASONING_EFFORT: "medium" }]) {
    const res = await run({ env, answers: card() });
    assert.equal(fakes.visionCalls.length, 0, JSON.stringify(env)); assert.equal(pricingRequests(), 0); assert.equal(priced(res), false);
  }
});

test("gpt-6-luna WITH an allowed effort: its requests carry max_completion_tokens + reasoning_effort and never max_tokens", async () => {
  await run({ env: { OPENAI_VISION_MODEL: "gpt-6-luna", OPENAI_REASONING_EFFORT: "low" }, answers: card() });
  const luna = fakes.visionCalls.filter((c) => c.model === "gpt-6-luna");
  assert.ok(luna.length > 0);
  for (const c of luna) { assert.equal(c.max_tokens, null); assert.ok(Number.isInteger(c.max_completion_tokens)); assert.equal(c.reasoning_effort, "low"); }
  for (const c of fakes.visionCalls.filter((c) => c.model === "gpt-4o")) { assert.ok(Number.isInteger(c.max_tokens)); assert.equal(c.reasoning_effort, null); }
});

test("no test in this file reached a real network socket", () => { assert.equal(sockets.length, 0); });

// ---------- gpt-6.1-terra prepared as the second independent reader (2026-12-17, offline, NOT deployed) ----------
test("gpt-6.1-terra: needs an explicit allowed effort; luna + terra are independent; requests use max_completion_tokens", () => {
  assert.equal(visionModels({ OPENAI_TIEBREAK_MODEL: "gpt-6.1-terra" }).allowed, false);
  assert.equal(refusalReason({ OPENAI_TIEBREAK_MODEL: "gpt-6.1-terra" }), "reasoning_effort_not_set");
  for (const e of ["medium", "high", "max", ""]) assert.equal(visionModels({ OPENAI_TIEBREAK_MODEL: "gpt-6.1-terra", OPENAI_REASONING_EFFORT: e }).allowed, false, e);
  const v = visionModels({ OPENAI_VISION_MODEL: "gpt-6-luna", OPENAI_TIEBREAK_MODEL: "gpt-6.1-terra", OPENAI_REASONING_EFFORT: "low" });
  assert.equal(v.allowed, true); assert.equal(v.independent, true);
  assert.equal(visionModels({ OPENAI_VISION_MODEL: "gpt-6.1-terra", OPENAI_TIEBREAK_MODEL: "gpt-6.1-terra", OPENAI_REASONING_EFFORT: "low" }).independent, false);
  assert.deepEqual(requestParams("gpt-6.1-terra", 900, { OPENAI_REASONING_EFFORT: "none" }), { max_completion_tokens: 900 + REASONING_TOKEN_ALLOWANCE, reasoning_effort: "none" });
  assert.throws(() => requestParams("gpt-6.1-terra", 900, {}), /reasoning effort not set/);
  assert.throws(() => assertAllowedModel("gpt-6.1-sol"), /not allowed/);
});
