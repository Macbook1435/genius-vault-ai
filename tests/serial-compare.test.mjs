// Offline tests of the blind serial comparison tool (tools/serial-compare). No network, no OpenAI: a fake client.
// Proves: the dollar ceiling and request limit hold for every attempt including 429 retries; the limits can only be
// lowered; both versions start from the same original photos; the run never sees an answer key; scoring treats any
// wrong or invented serial as a failure. 2026-12-12 (H3): the versions are "old" and "h3" (the failed grid is gone);
// each model's reading and each round's verification decision are recorded, sanitized.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HARD_LIMITS, MODELS, VERSIONS, UPLOADS, createBudget, runComparison, saveResults, makeUpload, attemptCost, planBudget, jimp, roundDecisions, sanitizedRead } from "../tools/serial-compare/compare.mjs";
import { scoreRun } from "../tools/serial-compare/score.mjs";

async function cardsDir(n) {
  const Jimp = await jimp();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gv-compare-"));
  const img = Buffer.from((await new Jimp({ width: 1600, height: 2133, color: 0x8899aaff }).getBase64("image/jpeg", { quality: 85 })).split(",")[1], "base64");
  for (let i = 0; i < n; i++) { const d = path.join(dir, `card${i}`); fs.mkdirSync(d); fs.writeFileSync(path.join(d, "front.jpg"), img); fs.writeFileSync(path.join(d, "back.jpg"), img); }
  return dir;
}
const answer = (o) => ({ choices: [{ message: { content: JSON.stringify(o) } }] });
const fake = (fn) => { const calls = []; return { calls, chat: { completions: { create: async (p) => { calls.push(p); return fn(p, calls.length); } } } }; };
const agree = () => answer({ stampedSerial: "7/25", stampedSerialSide: "front", stampedSerialAppearance: "foil", isDate: false });

test("hard limits are fixed and can only be lowered", () => {
  assert.deepEqual({ ...HARD_LIMITS }, { usd: 4, requests: 80, cards: 10 });
  const b = createBudget({ usd: 100, requests: 999 });
  assert.equal(b.state.ceiling, 4); assert.equal(b.state.maxRequests, 80);
  const c = createBudget({ usd: 1.5, requests: 10 });
  assert.equal(c.state.ceiling, 1.5); assert.equal(c.state.maxRequests, 10);
});

test("dry run: both versions, both models, results contain no answers", async () => {
  const dir = await cardsDir(2);
  const client = fake(agree);
  const budget = createBudget();
  const out = await runComparison({ cardsDir: dir, client, budget });
  assert.equal(out.cards.length, 2);
  assert.deepEqual(out.versions, ["old", "h3"]);
  for (const c of out.cards) for (const v of ["old", "h3"]) {
    assert.equal(c.versions[v].serial, "7/25");
    assert.equal(c.versions[v].attempts, 2, `${v}: one round, two readers`);
  }
  assert.deepEqual(out.cards.map((c) => c.order), [["old", "h3"], ["h3", "old"]], "order alternates");
  assert.deepEqual([...new Set(client.calls.map((p) => p.model))].sort(), [MODELS.strong, MODELS.fast].sort());
  assert.ok(client.calls.every((p) => p.messages[0].content.slice(1).every((x) => x.image_url.detail === "high")));
  assert.equal(budget.state.attempts, client.calls.length, "every request was reserved first");
  const text = JSON.stringify(out);
  assert.ok(!/numbered|expected|answerKey/.test(text), "no answer-key fields in the results");
});

test("dollar ceiling: the run stops BEFORE an attempt would pass it; nothing more is sent", async () => {
  const dir = await cardsDir(3);
  const client = fake(() => answer({ stampedSerial: null, stampedSerialSide: null, stampedSerialAppearance: null, isDate: false }));
  const budget = createBudget({ usd: 0.15 });
  const out = await runComparison({ cardsDir: dir, client, budget });
  assert.equal(budget.state.stopped, "dollar_ceiling");
  assert.ok(budget.state.reservedUsd <= 0.15);
  assert.equal(client.calls.length, budget.state.attempts, "refused attempts were never sent");
  assert.ok(out.cards.some((c) => Object.values(c.versions).some((v) => v.skipped === "dollar_ceiling")), "later work skipped");
});

test("request limit: never more requests than the limit", async () => {
  const dir = await cardsDir(2);
  const client = fake(agree);
  const budget = createBudget({ requests: 3 });
  await runComparison({ cardsDir: dir, client, budget });
  assert.equal(client.calls.length, 3);
  assert.equal(budget.state.stopped, "request_limit");
});

test("429 retries are reserved and counted like first tries (at most 2 per call)", async () => {
  const dir = await cardsDir(1);
  const seen = new Map();
  const client = fake((p) => {
    const k = p.model + p.response_format.json_schema.name;
    const n = (seen.get(k) || 0) + 1; seen.set(k, n);
    if (n <= 2) throw Object.assign(new Error("rate limited"), { status: 429 });
    return agree();
  });
  const budget = createBudget();
  await runComparison({ cardsDir: dir, client, budget });
  assert.equal(budget.state.attempts, client.calls.length);
  assert.ok(client.calls.length >= 3 * 2, "two retries for the first call of each model");
});

test("at most 10 cards per run", async () => {
  const dir = await cardsDir(11);
  await assert.rejects(runComparison({ cardsDir: dir, client: fake(agree), budget: createBudget() }), /at most 10 cards/);
});

test("both versions use the SAME upload sizing (the crop size is the only difference)", () => {
  assert.deepEqual({ ...UPLOADS.h3 }, { ...UPLOADS.old });
  assert.deepEqual([...VERSIONS], ["old", "h3"]);
});

test("upload sizing helper matches the browser code's rules", async () => {
  const Jimp = await jimp();
  const original = Buffer.from((await new Jimp({ width: 3024, height: 4032, color: 0x334455ff }).getBase64("image/jpeg", { quality: 90 })).split(",")[1], "base64");
  const dims = async (u) => { const i = await Jimp.read(Buffer.from(u.split(",")[1], "base64")); return [i.bitmap.width, i.bitmap.height]; };
  assert.deepEqual(await dims(await makeUpload(original, { maxWidth: 1200, quality: 75 })), [1200, 1600]);
  assert.deepEqual(await dims(await makeUpload(original, { maxLong: 2400, quality: 85 })), [1800, 2400]);
});

test("worst-case cost per attempt uses the real image sizes and full output allowance", async () => {
  const Jimp = await jimp();
  const tile = (await new Jimp({ width: 810, height: 1080, color: 0x112233ff }).getBase64("image/jpeg", { quality: 92 }));
  const c = await attemptCost({ model: "gpt-4o-mini", images: Array(18).fill(tile), prompt: "x".repeat(1000), schema: {}, maxTokens: 180 });
  // 18 x (2833 + 4 x 5667) tokens + 1002 text tokens, at $0.15/1M, + 180 output at $0.60/1M
  assert.ok(Math.abs(c - ((18 * (2833 + 4 * 5667) + 1002) * 0.15 + 180 * 0.6) / 1e6) < 1e-9);
  await assert.rejects(attemptCost({ model: "gpt-5", images: [], prompt: "", schema: {}, maxTokens: 1 }), /not allowed/);
});

test("plan mode reports worst-case spend per card without sending anything", async () => {
  const dir = await cardsDir(1);
  const [row] = await planBudget(dir);
  assert.equal(row.old.calls, 4, "old: corners round + strips round, both models");
  assert.equal(row.h3.calls, 4, "h3: the same rounds and requests");
  assert.ok(row.old.usdNoRetries > 0);
  assert.equal(row.h3.usdNoRetries, row.old.usdNoRetries, "same image sizes after OpenAI's resizing = same worst-case cost");
});

test("scoring: zero wrong is mandatory; any serial on an unnumbered card is wrong", () => {
  const results = { versions: ["old", "h3"], cards: [
    { id: "a", versions: { old: { serial: "35/49" }, h3: { serial: "35/49" } } },
    { id: "b", versions: { old: { serial: null }, h3: { serial: "12/99" } } },
    { id: "c", versions: { old: { serial: "1/5" }, h3: { serial: null } } },
  ] };
  const key = { a: { numbered: true, serial: "35/49" }, b: { numbered: true, serial: "12/99" }, c: { numbered: false, serial: null } };
  const s = scoreRun(results, key);
  assert.deepEqual(s.old, { correct: 1, wrong: 1, unconfirmed: 1, missing: 0, pass: false });
  assert.deepEqual(s.h3, { correct: 2, wrong: 0, unconfirmed: 1, missing: 0, pass: true });
  assert.equal(s.candidate, "h3");
  assert.equal(s.candidateAtLeastAsGood, true);
  const bad = scoreRun({ versions: ["old", "h3"], cards: [{ id: "a", versions: { old: { serial: null }, h3: { serial: "35/40" } } }] }, { a: { numbered: true, serial: "35/49" } });
  assert.equal(bad.h3.pass, false, "a misread serial fails the run");
  const fewer = scoreRun({ versions: ["old", "h3"], cards: [{ id: "a", versions: { old: { serial: "35/49" }, h3: { serial: null } } }] }, { a: { numbered: true, serial: "35/49" } });
  assert.equal(fewer.candidateAtLeastAsGood, false, "passing but less accurate than the old method is not good enough");
  // Files from the earlier benchmark (versions old/new, no "versions" field) still score the same way.
  const legacy = scoreRun({ cards: [{ id: "a", versions: { old: { serial: "35/49" }, new: { serial: "35/40" } } }] }, { a: { numbered: true, serial: "35/49" } });
  assert.equal(legacy.new.wrong, 1); assert.equal(legacy.old.correct, 1);
  assert.throws(() => scoreRun({ cards: [{ id: "z", versions: {} }] }, {}), /no answer key entry/);
});

test("the comparison never reads an answer key", () => {
  const src = fs.readFileSync(new URL("../tools/serial-compare/compare.mjs", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.ok(!/score\.mjs|key\.json|readFileSync\([^)]*key/i.test(code));
});

// ---- Per-model readings and verification decisions (2026-12-12, reviewer request) ----
test("each model's reading of each request and each round's decision are recorded", async () => {
  const dir = await cardsDir(1);
  // Corners: the readers disagree (13 vs 12). Strips: they agree on 12/99 on the back (made-up numbers).
  const client = fake((p) => {
    const strips = p.response_format.json_schema.name === "serial_full_retry";
    const serial = strips ? "12/99" : (p.model === MODELS.fast ? "13/99" : "12/99");
    return answer({ stampedSerial: serial, stampedSerialSide: "back", stampedSerialAppearance: "Gary PRIVATE foil", isDate: false });
  });
  const out = await runComparison({ cardsDir: dir, client, budget: createBudget() });
  for (const v of ["old", "h3"]) {
    const r = out.cards[0].versions[v];
    assert.equal(r.serial, "12/99");
    assert.equal(r.rounds.length, 2);
    assert.deepEqual(r.rounds[0].reads.map((x) => [x.model, x.serial, x.side]), [[MODELS.fast, "13/99", "back"], [MODELS.strong, "12/99", "back"]]);
    assert.equal(r.rounds[0].decision, null);
    assert.equal(r.rounds[0].reason, "unconfirmed: readers disagree on the digits");
    assert.equal(r.rounds[1].decision, "12/99");
    assert.match(r.rounds[1].reason, /^confirmed/);
    assert.equal(r.diagnosticsMatch, true);
    assert.ok(r.calls.every((c) => c.read && c.read.answered), "every request's reading is in its call record");
  }
  assert.ok(!JSON.stringify(out).includes("PRIVATE"), "free-text fields are never recorded");
});

test("decision reasons: no answer, date, no serial, odd text, side mismatch", () => {
  const call = (name, model, read) => ({ name, model, read });
  const mk = (a, b) => roundDecisions([call("r", MODELS.fast, a), call("r", MODELS.strong, b)])[0];
  const R = (serial, side = "front", isDate = false) => ({ answered: true, serial, side, isDate });
  assert.equal(mk({ answered: false, serial: null, side: null, isDate: null }, R("7/25")).reason, "unconfirmed: a reader gave no usable answer");
  assert.equal(mk(R("9/14", "front", true), R("9/14", "front", true)).reason, "unconfirmed: a reader marked it as a date");
  assert.equal(mk(R(null, null), R("7/25")).reason, "unconfirmed: at least one reader found no serial");
  assert.equal(mk(R("unrecognized"), R("7/25")).reason, "unconfirmed: a reading was not in number/number form");
  assert.equal(mk(R("7/25", "front"), R("7/25", "back")).reason, "unconfirmed: readers disagree on the side");
  assert.equal(mk(R("7/25"), R("7/25")).decision, "7/25");
});

test("sanitized readings keep only digits, side and date flag", () => {
  assert.deepEqual(sanitizedRead({ stampedSerial: " 35 / 49 ", stampedSerialSide: "FRONT", stampedSerialAppearance: "secret words", isDate: false }),
    { answered: true, serial: "35/49", side: "front", isDate: false });
  assert.deepEqual(sanitizedRead({ stampedSerial: "Gary 555-1234", stampedSerialSide: "left", isDate: "x" }),
    { answered: true, serial: "unrecognized", side: "other", isDate: null });
  assert.deepEqual(sanitizedRead(null), { answered: false, serial: null, side: null, isDate: null });
  assert.deepEqual(sanitizedRead(null, true), { answered: true, unreadable: true, serial: null, side: null, isDate: null });
});

test("unreadable model output is recorded and treated as no answer (never as a reading)", async () => {
  const dir = await cardsDir(1);
  const client = fake(() => ({ choices: [{ message: { content: "{not json" } }] }));
  const out = await runComparison({ cardsDir: dir, client, budget: createBudget() });
  const r = out.cards[0].versions.old;
  assert.equal(r.serial, null);
  assert.ok(r.calls.every((c) => c.read.unreadable === true));
  assert.equal(r.attempts, 4, "one record per request sent (corners + strips, two readers)");
  assert.equal(client.calls.length, 8, "both versions: 4 requests each");
  assert.equal(r.rounds[0].reason, "unconfirmed: a reader gave no usable answer");
});

// ---- Partial results after every card (2026-12-12, reviewer request) ----
test("results are saved after every card, so a stopped run keeps what was already paid for", async () => {
  const dir = await cardsDir(3);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gv-partial-")), "results.json");
  const seen = [];
  const out = await runComparison({ cardsDir: dir, client: fake(agree), budget: createBudget(),
    onProgress: (r) => { saveResults(file, r); const disk = JSON.parse(fs.readFileSync(file, "utf8")); seen.push([disk.cardsDone, disk.complete, disk.budget.attempts]); } });
  const perCard = seen.filter((x, i, all) => i === 0 || i === all.length - 1 || x[0] !== all[i - 1][0]);
  assert.deepEqual(perCard.map(([n, c]) => [n, c]), [[0, false], [1, false], [2, false], [3, false], [3, true]]);
  assert.equal(seen.length, 1 + 12 + 12 + 3 + 1, "a save before the first card, before and after every request (12), after every card, at the end");
  assert.ok(seen.every(([, , a], i) => i === 0 || a >= seen[i - 1][2]), "spend so far is in every saved copy");
  assert.equal(out.complete, true);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["results.json"], "no temporary files left behind");
});

test("a run stopped by the request limit still leaves a saved, readable partial file", async () => {
  const dir = await cardsDir(3);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gv-partial-")), "results.json");
  const client = fake(agree);
  await runComparison({ cardsDir: dir, client, budget: createBudget({ requests: 5 }), onProgress: (r) => saveResults(file, r) });
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(disk.budget.stopped, "request_limit");
  assert.equal(disk.budget.attempts, 5);
  assert.equal(client.calls.length, 5, "nothing sent past the limit");
  assert.ok(disk.cards.some((c) => Object.values(c.versions).some((v) => v.skipped === "request_limit")));
});

test("an interrupted run (error mid-card) keeps every finished card on disk", async () => {
  const dir = await cardsDir(3);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gv-partial-")), "results.json");
  let n = 0;
  const client = fake(() => { n++; if (n > 6) throw Object.assign(new Error("process killed"), { status: 500 }); return agree(); });
  // Simulate a hard stop: the progress writer itself throws once card 2 has been saved.
  let saves = 0;
  await assert.rejects(runComparison({ cardsDir: dir, client, budget: createBudget(),
    onProgress: (r) => { saveResults(file, r); if (!r.inProgress && ++saves === 3) throw new Error("killed"); } }), /killed/);
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(disk.cardsDone, 2);
  assert.equal(disk.complete, false);
});

test("killed at any moment: every request already sent is counted in the saved file", async () => {
  const dir = await cardsDir(3);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gv-partial-")), "results.json");
  const sentAtSave = [];
  let sent = 0;
  const client = fake(async () => { sent++; await new Promise((r) => setTimeout(r, 5)); return agree(); });
  // A real stop is a signal that can end the process between any two steps. At every save, the file on disk must
  // already count every request that has been sent so far (and the one about to be sent).
  await runComparison({ cardsDir: dir, client, budget: createBudget(),
    onProgress: (r) => { saveResults(file, r); const disk = JSON.parse(fs.readFileSync(file, "utf8")); sentAtSave.push([sent, disk.budget.attempts]); } });
  assert.ok(sentAtSave.length > 12);
  for (const [s, counted] of sentAtSave) assert.ok(counted >= s, `saved file counts ${counted} requests while ${s} were sent`);
  // And requests are never sent without a save in between that counts them.
  const counts = sentAtSave.map(([, c]) => c);
  for (let n = 1; n <= sent; n++) assert.ok(counts.includes(n), `a save counted request ${n} before or as it was sent`);
});

// ---------- Model-migration comparison (offline 2026-12-17): today's pair (h3) vs gpt-6-luna + gpt-6.1-terra ----------
import { PAIR_VERSIONS, GPT6_MODELS, REASONING_ALLOWANCE } from "../tools/serial-compare/compare.mjs";

test("compare-models dry run: h3 uses today's pair, h3_gpt6 uses luna+terra with reasoning fields; same agreement rule", async () => {
  const dir = await cardsDir(2);
  const client = fake(agree);
  const budget = createBudget();
  const out = await runComparison({ cardsDir: dir, client, budget, versions: PAIR_VERSIONS });
  assert.deepEqual(out.versions, ["h3", "h3_gpt6"]);
  assert.deepEqual(out.models, { h3: { ...MODELS }, h3_gpt6: { ...GPT6_MODELS } });
  assert.deepEqual(out.cards.map((c) => c.order), [["h3", "h3_gpt6"], ["h3_gpt6", "h3"]]);
  for (const c of out.cards) for (const v of PAIR_VERSIONS) { assert.equal(c.versions[v].serial, "7/25"); assert.equal(c.versions[v].attempts, 2); }
  const gpt6 = client.calls.filter((p) => ["gpt-6-luna", "gpt-6.1-terra"].includes(p.model));
  const old = client.calls.filter((p) => ["gpt-4o-mini", "gpt-4o"].includes(p.model));
  assert.equal(gpt6.length, 4); assert.equal(old.length, 4);
  for (const p of gpt6) { assert.equal(p.max_tokens, undefined); assert.equal(p.reasoning_effort, "low"); assert.equal(p.max_completion_tokens, 180 + REASONING_ALLOWANCE); }
  for (const p of old) { assert.equal(p.max_tokens, 180); assert.equal(p.reasoning_effort, undefined); assert.equal(p.max_completion_tokens, undefined); }
  assert.equal(budget.state.attempts, client.calls.length);
});

test("compare-models: disagreement between luna and terra is never accepted", async () => {
  const dir = await cardsDir(1);
  const client = fake((p) => answer({ stampedSerial: p.model === "gpt-6-luna" ? "15/49" : "35/49", stampedSerialSide: "front", stampedSerialAppearance: "foil", isDate: false }));
  const out = await runComparison({ cardsDir: dir, client, budget: createBudget(), versions: PAIR_VERSIONS });
  assert.equal(out.cards[0].versions.h3_gpt6.serial, null);
  assert.ok(out.cards[0].versions.h3_gpt6.rounds.every((r) => r.decision === null && /disagree/.test(r.reason)));
});

test("compare-models: a model outside a version's pair is refused before sending; unknown version sets refused", async () => {
  const { makeAsk } = await import("../tools/serial-compare/compare.mjs");
  const client = fake(agree);
  const ask = makeAsk({ client, budget: createBudget(), log: [], models: GPT6_MODELS });
  await assert.rejects(ask({ model: "gpt-4o", prompt: "x", name: "r", schema: {}, frontImage: null, backImage: null, maxTokens: 10 }), /not allowed/);
  assert.equal(client.calls.length, 0);
  await assert.rejects(runComparison({ cardsDir: await cardsDir(1), client, budget: createBudget(), versions: ["h3", "evil"] }), /unknown version set/);
});

test("compare-models: worst-case reservation for gpt-6 models uses 30,000 tokens per image + reasoning allowance", async () => {
  const c = await attemptCost({ model: "gpt-6.1-terra", images: ["a", "b"], prompt: "", schema: null, maxTokens: 180 });
  assert.ok(Math.abs(c - ((60000 + 2) * 1.0 + (180 + REASONING_ALLOWANCE) * 5.0) / 1e6) < 1e-9);
});

test("score: model-migration results use today's pair as the baseline", () => {
  const results = { versions: ["h3", "h3_gpt6"], cards: [{ id: "g", versions: { h3: { serial: "35/49" }, h3_gpt6: { serial: "35/49" } } },
    { id: "b", versions: { h3: { serial: null }, h3_gpt6: { serial: "3/10" } } }] };
  const s = scoreRun(results, { g: { numbered: true, serial: "35/49" }, b: { numbered: false, serial: null } });
  assert.equal(s.baseline, "h3"); assert.equal(s.candidate, "h3_gpt6");
  assert.equal(s.h3_gpt6.wrong, 1); assert.equal(s.h3_gpt6.pass, false); assert.equal(s.candidateAtLeastAsGood, false);
});

test("new-readers-only: only luna+terra are called; scoring has no in-file baseline", async () => {
  const { NEW_ONLY_VERSIONS } = await import("../tools/serial-compare/compare.mjs");
  const dir = await cardsDir(1);
  const client = fake(agree);
  const out = await runComparison({ cardsDir: dir, client, budget: createBudget(), versions: NEW_ONLY_VERSIONS });
  assert.deepEqual(out.versions, ["h3_gpt6"]);
  assert.deepEqual([...new Set(client.calls.map((p) => p.model))].sort(), ["gpt-6-luna", "gpt-6.1-terra"]);
  const s = scoreRun(out, { [out.cards[0].id]: { numbered: true, serial: "7/25" } });
  assert.equal(s.baseline, null); assert.equal(s.candidate, "h3_gpt6"); assert.equal(s.h3_gpt6.correct, 1); assert.equal(s.candidateAtLeastAsGood, null);
});

// ---------- Token limits aligned with the scanner + measured usage (2026-12-17, offline) ----------
test("benchmark sends exactly the scanner's request fields (requestParams) for every model", async () => {
  const { requestParams } = await import("../api/_lib/ai-models.js");
  const { makeAsk } = await import("../tools/serial-compare/compare.mjs");
  for (const [models, model] of [[MODELS, "gpt-4o-mini"], [MODELS, "gpt-4o"], [GPT6_MODELS, "gpt-6-luna"], [GPT6_MODELS, "gpt-6.1-terra"]]) {
    const client = fake(agree);
    await makeAsk({ client, budget: createBudget(), log: [], models })({ model, prompt: "p", name: "n", schema: {}, frontImage: null, backImage: null, maxTokens: 180 });
    const p = client.calls[0];
    const want = requestParams(model, 180, { OPENAI_REASONING_EFFORT: "low" });
    for (const k of ["max_tokens", "max_completion_tokens", "reasoning_effort"]) assert.equal(p[k], want[k], `${model} ${k}`);
  }
});

test("actual usage: tokens and real cost recorded per request and totalled; missing usage counted, never guessed", async () => {
  const { makeAsk, tokenUsage, actualCost } = await import("../tools/serial-compare/compare.mjs");
  const usage = { prompt_tokens: 5000, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens_details: { reasoning_tokens: 250 } };
  let n = 0;
  const client = fake(() => (++n === 1 ? { ...agree(), usage } : agree()));
  const budget = createBudget(); const log = [];
  const ask = makeAsk({ client, budget, log, models: GPT6_MODELS });
  const q = { model: "gpt-6.1-terra", prompt: "p", name: "n", schema: {}, frontImage: null, backImage: null, maxTokens: 180 };
  await ask(q); await ask(q);
  const want = (4000 * 1.0 + 1000 * 0.05 + 300 * 5.0) / 1e6;
  assert.deepEqual(log[0].usage, { input: 5000, cachedInput: 1000, output: 300, reasoning: 250 });
  assert.ok(Math.abs(log[0].actualUsd - want) < 1e-12);
  assert.equal(log[1].usage, null); assert.equal(log[1].actualUsd, null);
  assert.equal(budget.state.answeredWithUsage, 1); assert.equal(budget.state.answeredWithoutUsage, 1);
  assert.ok(Math.abs(budget.state.actualUsd - want) < 1e-12);
  assert.deepEqual(budget.state.tokens, { input: 5000, cachedInput: 1000, output: 300, reasoning: 250 });
  assert.equal(tokenUsage({ prompt_tokens: -1, completion_tokens: 3 }), null);
  assert.equal(tokenUsage({ prompt_tokens: "9", completion_tokens: 3 }), null);
  assert.ok(Math.abs(actualCost("gpt-6-luna", { input: 1e6, cachedInput: 0, output: 0, reasoning: 0 }) - 0.1) < 1e-12);
  // The ceiling is still enforced on the worst-case reservation, never on the (smaller) actual cost.
  assert.ok(budget.state.reservedUsd > budget.state.actualUsd);
});
