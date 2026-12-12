// Offline tests of the blind serial comparison tool (tools/serial-compare). No network, no OpenAI: a fake client.
// Proves: the dollar ceiling and request limit hold for every attempt including 429 retries; the limits can only be
// lowered; both versions start from the same original photos; the run never sees an answer key; scoring treats any
// wrong or invented serial as a failure.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HARD_LIMITS, MODELS, createBudget, runComparison, makeUpload, attemptCost, planBudget, jimp } from "../tools/serial-compare/compare.mjs";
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
  for (const c of out.cards) for (const v of ["old", "new"]) {
    assert.equal(c.versions[v].serial, "7/25");
    assert.equal(c.versions[v].attempts, 2, `${v}: one round, two readers`);
  }
  assert.deepEqual(out.cards.map((c) => c.order), [["old", "new"], ["new", "old"]], "order alternates");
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

test("both versions start from the SAME original; each applies its own upload sizing", async () => {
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
  assert.equal(row.new.calls, 2, "new: one grid round, both models");
  assert.ok(row.old.usdNoRetries > 0 && row.new.usdNoRetries > 0);
});

test("scoring: zero wrong is mandatory; any serial on an unnumbered card is wrong", () => {
  const results = { cards: [
    { id: "a", versions: { old: { serial: "35/49" }, new: { serial: "35/49" } } },
    { id: "b", versions: { old: { serial: null }, new: { serial: "12/99" } } },
    { id: "c", versions: { old: { serial: "1/5" }, new: { serial: null } } },
  ] };
  const key = { a: { numbered: true, serial: "35/49" }, b: { numbered: true, serial: "12/99" }, c: { numbered: false, serial: null } };
  const s = scoreRun(results, key);
  assert.deepEqual(s.old, { correct: 1, wrong: 1, unconfirmed: 1, missing: 0, pass: false });
  assert.deepEqual(s.new, { correct: 2, wrong: 0, unconfirmed: 1, missing: 0, pass: true });
  assert.equal(s.newBetter, true);
  const bad = scoreRun({ cards: [{ id: "a", versions: { old: { serial: null }, new: { serial: "35/40" } } }] }, { a: { numbered: true, serial: "35/49" } });
  assert.equal(bad.new.pass, false, "a misread serial fails the run");
  assert.throws(() => scoreRun({ cards: [{ id: "z", versions: {} }] }, {}), /no answer key entry/);
});

test("the comparison never reads an answer key", () => {
  const src = fs.readFileSync(new URL("../tools/serial-compare/compare.mjs", import.meta.url), "utf8");
  const code = src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.ok(!/score\.mjs|key\.json|readFileSync\([^)]*key/i.test(code));
});
