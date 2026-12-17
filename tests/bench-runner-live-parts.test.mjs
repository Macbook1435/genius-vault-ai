// Offline tests for the benchmark's real-run parts: the fixed question + strict answer parser (prompt.mjs), the
// three provider connections (providers.mjs, with FAKE fetch only), scoring (score.mjs) and the start command
// (cli.mjs). No network, no keys (test strings only), no cost. Approved by Gary 2026-12-03 19:28 ET (offline only).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDENTIFY_PROMPT, parseAnswer, FIELDS } from "../tools/benchmark/prompt.mjs";
import { makeProviders } from "../tools/benchmark/providers.mjs";
import { scoreCall, scoreRun, wrongTogether, keyReadiness } from "../tools/benchmark/score.mjs";
import { main, LIVE_CONFIRM, PHASE1_CAPS } from "../tools/benchmark/cli.mjs";
import { memoryStore } from "../tools/benchmark/spend-meter.mjs";
import { worstCaseMicroUsd } from "../tools/benchmark/prices.mjs";

const KEYS = { openai: "test-openai-key-ABCDEFG", google: "test-google-key-HIJKLMN", anthropic: "test-anthropic-key-OPQRS" };
const photo = (tag) => ({ mime: "image/jpeg", base64: Buffer.from(`jpeg-${tag}`).toString("base64") });
const F = (value, status = "confirmed") => ({ value, status });
const blank = () => Object.fromEntries(FIELDS.map((f) => [f, { value: null, status: "cannot_confirm" }]));
const answer = (over = {}, verified = false) => ({ ...blank(), ...over, verified, notes: "" });
const req = (model, over = {}) => ({ model, card: "card-x", photos: [photo("front"), photo("back")], task: IDENTIFY_PROMPT, maxOutputTokens: 1200, reasoningAllowance: 2000, reasoning: true, ...over });

function fakeFetch(respond) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return respond(url, init, calls.length); };
  f.calls = calls; return f;
}
const ok = (json) => ({ ok: true, status: 200, json: async () => json });
const good = JSON.stringify(answer({ player: F("Test Player") }));
const openaiReply = (text = good, usage = { input_tokens: 3000, output_tokens: 400, output_tokens_details: { reasoning_tokens: 100 } }) => ok({ status: "completed", output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text }] }], usage });
const googleReply = (text = good, usage = { promptTokenCount: 2500, candidatesTokenCount: 300, thoughtsTokenCount: 700 }) => ok({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "hidden thought", thought: true }, { text }] } }], usageMetadata: usage });
const anthropicReply = (text = good, usage = { input_tokens: 4000, output_tokens: 350 }) => ok({ stop_reason: "end_turn", content: [{ type: "text", text }], usage });

// ---------- the question and the answer format ----------
test("Q1. parser accepts exactly the schema (plain or in one ```json fence) and rejects everything else", () => {
  assert.equal(parseAnswer(good).ok, true);
  assert.equal(parseAnswer("```json\n" + good + "\n```").ok, true);
  const bad = {
    empty: "", prose: "The card is Test Player.", trailing: good + " thanks", array: "[]",
    missingField: JSON.stringify((({ player, ...r }) => r)(answer())),
    extraKey: JSON.stringify({ ...answer(), price: "$5" }),
    badStatus: JSON.stringify(answer({ player: F("X", "maybe") })),
    confirmedNoValue: JSON.stringify(answer({ player: F(null) })),
    serialWithLetters: JSON.stringify(answer({ serial_number: F("12 of 99") })),
    boolAsString: JSON.stringify(answer({ autograph: F("yes") })),
    verifiedMissing: JSON.stringify((({ verified, ...r }) => r)(answer())),
    longNotes: JSON.stringify({ ...answer(), notes: "x".repeat(201) }),
  };
  for (const [name, text] of Object.entries(bad)) assert.equal(parseAnswer(text).ok, false, name);
  assert.equal(parseAnswer(JSON.stringify(answer({ serial_number: F(null) }))).ok, true, "confirmed 'no serial' is allowed");
});

test("Q2. the question never contains an owner label, price, player or set from the answer key", () => {
  const key = JSON.parse(readFileSync(new URL("./fixtures/phase1_answer_key_copy.json", import.meta.url), "utf8"));
  const esc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const c of Object.values(key.cards)) for (const v of [...c.fields.player, ...(c.fields.set || []), ...(c.fields.card_number || []), ...(c.fields.serial_number || [])]) {
    assert.doesNotMatch(IDENTIFY_PROMPT, new RegExp(`(^|[^A-Za-z0-9])${esc(v)}($|[^A-Za-z0-9])`, "i"), v); // whole word / number only
  }
  assert.doesNotMatch(IDENTIFY_PROMPT, /\$|price|value of the card|worth/i);
});

// ---------- provider connections (fake fetch only) ----------
test("P1. OpenAI: key only in the Authorization header; output cap = 1200 + 2000; only these photos + the fixed question", async () => {
  const f = fakeFetch(() => openaiReply());
  const r = await makeProviders({ keys: KEYS, fetchImpl: f }).openai(req("gpt-6-luna"));
  const c = f.calls[0];
  assert.equal(c.url, "https://api.openai.com/v1/responses");
  assert.equal(c.init.headers.authorization, `Bearer ${KEYS.openai}`);
  assert.ok(!c.url.includes(KEYS.openai) && !c.init.body.includes(KEYS.openai));
  assert.equal(c.body.max_output_tokens, 3200);
  assert.equal(c.body.store, false);
  const content = c.body.input[0].content;
  assert.deepEqual(content.map((x) => x.type), ["input_image", "input_image", "input_text"]);
  assert.equal(content[2].text, IDENTIFY_PROMPT);
  assert.deepEqual(Object.keys(c.body).sort(), ["input", "max_output_tokens", "model", "reasoning", "store"]);
  assert.deepEqual(r.usage, { inputTokens: 3000, outputTokens: 400 });
  assert.equal(r.answer.player.value, "Test Player");
});

test("P2. OpenAI A0 models (no reasoning setting) get no reasoning field and no reasoning allowance in the cap", async () => {
  const f = fakeFetch(() => openaiReply());
  await makeProviders({ keys: KEYS, fetchImpl: f }).openai(req("gpt-4o", { reasoning: false, reasoningAllowance: 0 }));
  assert.equal("reasoning" in f.calls[0].body, false);
  assert.equal(f.calls[0].body.max_output_tokens, 1200);
});

test("P3. Google: key in x-goog-api-key header (never the URL); thinking tokens ALWAYS added to the cost", async () => {
  const f = fakeFetch(() => googleReply());
  const r = await makeProviders({ keys: KEYS, fetchImpl: f }).google(req("gemini-3.8-flash"));
  const c = f.calls[0];
  assert.equal(c.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent");
  assert.ok(!c.url.includes("key=") && !c.url.includes(KEYS.google));
  assert.equal(c.init.headers["x-goog-api-key"], KEYS.google);
  assert.equal(c.body.generationConfig.maxOutputTokens, 3200);
  assert.deepEqual(c.body.contents[0].parts.map((p) => Object.keys(p)[0]), ["inlineData", "inlineData", "text"]);
  assert.deepEqual(r.usage, { inputTokens: 2500, outputTokens: 1000 }, "300 visible + 700 thinking");
  assert.equal(r.answer.player.value, "Test Player", "thought parts are not treated as the answer");
});

test("P4. Anthropic: key in x-api-key; max_tokens = 3200 (thinking counts toward it); cache tokens never under-counted", async () => {
  const f = fakeFetch(() => anthropicReply(good, { input_tokens: 4000, output_tokens: 350, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 }));
  const r = await makeProviders({ keys: KEYS, fetchImpl: f }).anthropic(req("claude-sonnet-5-5"));
  const c = f.calls[0];
  assert.equal(c.url, "https://api.anthropic.com/v1/messages");
  assert.equal(c.init.headers["x-api-key"], KEYS.anthropic);
  assert.equal(c.body.max_tokens, 3200);
  assert.deepEqual(c.body.messages[0].content.map((b) => b.type), ["image", "image", "text"]);
  assert.deepEqual(r.usage, { inputTokens: 4060, outputTokens: 350 });
});

test("P5. blind: two cards' requests never share content; the body carries nothing but that card's photos and the question", async () => {
  for (const [name, reply, model] of [["openai", openaiReply, "gpt-6-luna"], ["google", googleReply, "gemini-3.8-flash"], ["anthropic", anthropicReply, "claude-sonnet-5-5"]]) {
    const f = fakeFetch(() => reply());
    const p = makeProviders({ keys: KEYS, fetchImpl: f });
    await p[name](req(model, { photos: [photo("A-front"), photo("A-back")] }));
    await p[name](req(model, { photos: [photo("B-front"), photo("B-back")] }));
    const [a, b] = f.calls.map((c) => c.init.body);
    assert.ok(a.includes(photo("A-front").base64) && !a.includes(photo("B-front").base64), name);
    assert.ok(b.includes(photo("B-back").base64) && !b.includes(photo("A-back").base64), name);
    for (const body of [a, b]) assert.ok(!/card-x|Test Player|answer_key/.test(body), `${name}: no card id, label or earlier answer in the request`);
  }
});

test("P6. refused before sending: a different question, wrong provider for the model, bad photos, no key, no output cap", async () => {
  const f = fakeFetch(() => openaiReply());
  const p = makeProviders({ keys: KEYS, fetchImpl: f });
  const codes = [];
  for (const r of [req("gpt-6-luna", { task: IDENTIFY_PROMPT + " The card is a Prizm." }), req("gemini-3.8-flash"), req("gpt-6-luna", { photos: [] }), req("gpt-6-luna", { photos: [{ mime: "image/png", base64: "x" }] }), req("gpt-6-luna", { maxOutputTokens: 0 })]) {
    await assert.rejects(p.openai(r), (e) => (codes.push(e.code), true));
  }
  await assert.rejects(makeProviders({ keys: {}, fetchImpl: f }).openai(req("gpt-6-luna")), { code: "no_key_openai" });
  assert.deepEqual(codes, ["not_the_fixed_question", "model_provider_mismatch", "bad_photos", "bad_photo", "no_output_limit"]);
  assert.equal(f.calls.length, 0, "nothing was sent");
});

test("P7. provider errors: HTTP 429/500, network failure, timeout, missing usage → thrown with a short code; key never in the error", async () => {
  const cases = [
    [() => ({ ok: false, status: 429, json: async () => ({}) }), "http_429"],
    [() => ({ ok: false, status: 500, json: async () => ({}) }), "http_500"],
    [() => { throw new Error(`socket hang up ${KEYS.openai}`); }, "network_or_timeout"],
    [() => ok({ output: [], usage: {} }), "usage_missing"],
    [() => ({ ok: true, status: 200, json: async () => { throw new Error("bad"); } }), "bad_response_json"],
  ];
  for (const [respond, code] of cases) {
    await assert.rejects(makeProviders({ keys: KEYS, fetchImpl: fakeFetch(respond) }).openai(req("gpt-6-luna")), (e) => e.code === code && !String(e.message).includes(KEYS.openai));
  }
  const slow = (url, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  await assert.rejects(makeProviders({ keys: KEYS, fetchImpl: slow, timeoutMs: 50 }).openai(req("gpt-6-luna")), { code: "network_or_timeout" });
});

test("P8. a reply that isn't the exact format: answer null + parse error kept for review; usage still reported for cost", async () => {
  const r = await makeProviders({ keys: KEYS, fetchImpl: fakeFetch(() => anthropicReply("It looks like a 2024 card.")) }).anthropic(req("claude-sonnet-5-5"));
  assert.equal(r.answer, null); assert.equal(r.parseError, "not_a_single_json_object");
  assert.deepEqual(r.usage, { inputTokens: 4000, outputTokens: 350 });
});

// ---------- scoring ----------
const keyCard = { fields: { player: ["Bucky Irving"], team: ["Buccaneers"], year: ["2024", "2025"], brand: ["Topps"], set: ["Resurgence"], insert: null, card_number: ["RRS-BI"], parallel: null, serial_number: ["058/875"], autograph: [true], rookie: [true], memorabilia: null }, hidden: ["card_number"] };

test("S1. correct, abstain, unverifiable; serial and card-number formats normalised (58/875 = 058/875)", () => {
  const s = scoreCall(answer({ player: F("BUCKY IRVING"), team: F("Tampa Bay Buccaneers"), year: F("2025"), serial_number: F("58/875"), parallel: F("Gold"), autograph: F(true) }), keyCard);
  assert.equal(s.fields.player, "correct"); assert.equal(s.fields.team, "correct"); assert.equal(s.fields.year, "correct");
  assert.equal(s.fields.serial_number, "correct"); assert.equal(s.fields.parallel, "unverifiable"); assert.equal(s.fields.set, "abstain");
  assert.equal(s.wrong, 0);
});

test("S2. a confirmed wrong serial is a hard fail; verified:true with a wrong field is a wrong verification", () => {
  const s = scoreCall(answer({ player: F("Bucky Irving"), serial_number: F("068/875") }, true), keyCard);
  assert.equal(s.fields.serial_number, "wrong"); assert.equal(s.wrongVerified, true); assert.equal(s.correctAndConfirmed, false);
  const run = scoreRun([{ card: "c", arm: "A9", call: "read", answer: answer({ serial_number: F("068/875") }, true) }], { cards: { c: keyCard } }, { plannedCards: ["c"], readers: ["A9/read"] });
  assert.equal(run["A9/read"].eliminated, true);
  assert.ok(run["A9/read"].hardFails.some((h) => h.includes("serial_number")));
});

test("S3. confirming a HIDDEN field (card number under the sticker) is unsupported even when it is the right value", () => {
  const s = scoreCall(answer({ card_number: F("RRS-BI") }), keyCard);
  assert.equal(s.fields.card_number, "unsupported"); assert.equal(s.unsupported, 1);
  assert.equal(scoreCall(answer({ card_number: F(null, "cannot_confirm") }), keyCard).fields.card_number, "not_scored");
});

test("S4. refusing everything is complete but never 'correct and confirmed'; malformed answers count against completeness", () => {
  const run = scoreRun([{ card: "c", arm: "A1", call: "read", answer: answer() }, { card: "c", arm: "A2", call: "read", answer: null }], { cards: { c: keyCard } }, { plannedCards: ["c"], readers: ["A1/read", "A2/read"] });
  assert.equal(run["A1/read"].correctAndConfirmed, 0); assert.equal(run["A1/read"].eliminated, false);
  assert.equal(run["A2/read"].completeness, 0); assert.equal(run["A2/read"].eliminated, true);
});

test("S5. pairs: both readers confirming the SAME wrong value is caught", () => {
  const wrongA = answer({ serial_number: F("068/875") }), wrongB = answer({ serial_number: F("68/875") });
  const res = [{ card: "c", arm: "A0", call: "fast_read", answer: wrongA }, { card: "c", arm: "A0", call: "strong_read", answer: wrongB }];
  assert.equal(wrongTogether(res, { cards: { c: keyCard } }, "A0/fast_read", "A0/strong_read").length, 1);
});

// ---------- the start command ----------
function cardsDir(n = 2, { corrupt = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gvcards-")), photos = [], cards = {};
  for (let i = 1; i <= n; i++) {
    const id = `card-${String(i).padStart(2, "0")}`;
    for (const side of ["front", "back"]) {
      const buf = Buffer.from(`fake-jpeg-${id}-${side}`), file = `${id}-${side}.jpg`;
      writeFileSync(join(dir, file), buf);
      photos.push({ file, sha256: createHash("sha256").update(corrupt && i === 1 && side === "back" ? Buffer.from("other") : buf).digest("hex") });
    }
    cards[id] = { fields: { ...keyCard.fields, player: [`Player ${i}`] }, hidden: [] };
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ photos }));
  writeFileSync(join(dir, "key.json"), JSON.stringify({ cards, approved_phase1_cards: n === 10 ? Object.keys(cards) : null }));
  return dir;
}
const quiet = () => {};
const TEN = Array.from({ length: 10 }, (_, i) => `card-${String(i + 1).padStart(2, "0")}`).join(",");

test("C1. dry run (default): no network at all, no keys, finishes; report and log written to the --out folder", async () => {
  const dir = cardsDir(2), out = join(dir, "out");
  const boom = async () => { throw new Error("network must not be used in a dry run"); };
  const { report } = await main(["--cards-dir", dir, "--key", join(dir, "key.json"), "--cards", "card-01,card-02", "--out", out], { env: {}, fetchImpl: boom, log: quiet });
  assert.equal(report.mode, "dry_run"); assert.equal(report.halted, null);
  assert.equal(readdirSync(out).length, 2);
});

test("C2. a photo that doesn't match its checksum stops everything before any request", async () => {
  const dir = cardsDir(2, { corrupt: true });
  await assert.rejects(main(["--cards-dir", dir, "--key", join(dir, "key.json"), "--cards", "card-01,card-02", "--out", join(dir, "o")], { log: quiet }), { code: "photo_checksum_mismatch" });
});

test("C3. --live is refused without the confirmation phrase or without all three keys (and names no key value)", async () => {
  const dir = cardsDir(10), args = ["--cards-dir", dir, "--key", join(dir, "key.json"), "--cards", TEN, "--out", join(dir, "o"), "--live"];
  await assert.rejects(main(args, { env: { GV_BENCH_OPENAI_KEY: KEYS.openai }, log: quiet }), { code: "live_not_confirmed" });
  await assert.rejects(main(args, { env: { GV_BENCH_CONFIRM: LIVE_CONFIRM, GV_BENCH_OPENAI_KEY: KEYS.openai, GV_BENCH_GOOGLE_KEY: KEYS.google }, log: quiet }), (e) => e.code === "missing_key" && /anthropic/.test(e.message) && !e.message.includes("test-"));
});

const liveEnv = { GV_BENCH_CONFIRM: LIVE_CONFIRM, GV_BENCH_OPENAI_KEY: KEYS.openai, GV_BENCH_GOOGLE_KEY: KEYS.google, GV_BENCH_ANTHROPIC_KEY: KEYS.anthropic };
const router = (overUsage = false) => fakeFetch((url) => url.includes("openai") ? openaiReply() : url.includes("google") ? googleReply(good, overUsage ? { promptTokenCount: 9e6, candidatesTokenCount: 10, thoughtsTokenCount: 9e6 } : undefined) : anthropicReply());

test("C4. live path end to end with FAKE providers and an in-memory meter: every request reserved and settled; keys in no file", async () => {
  const dir = cardsDir(10), out = join(dir, "out"), f = router();
  const store = memoryStore({ caps: PHASE1_CAPS, enabled: { openai: true, google: true, anthropic: true, total: true } });
  const { report, out: run } = await main(["--cards-dir", dir, "--key", join(dir, "key.json"), "--cards", TEN, "--out", out, "--live"], { env: liveEnv, fetchImpl: f, store, log: quiet });
  assert.equal(report.mode, "live"); assert.equal(report.halted, null);
  assert.equal(f.calls.length, 10 * 6, "10 cards x 6 reads (A0 has two)");
  assert.ok(run.log.every((e) => e.sent && e.settle === "ok" && e.charged > 0 && e.charged <= e.worst));
  for (const file of readdirSync(out)) { const t = readFileSync(join(out, file), "utf8"); for (const k of Object.values(KEYS)) assert.ok(!t.includes(k), file); }
});

test("C5. a reply costing more than was reserved (e.g. Google thinking beyond the cap): charged in full, everything stops", async () => {
  const dir = cardsDir(10), f = router(true);
  const store = memoryStore({ caps: PHASE1_CAPS, enabled: { openai: true, google: true, anthropic: true, total: true } });
  const { out: run, report } = await main(["--cards-dir", dir, "--key", join(dir, "key.json"), "--cards", TEN, "--out", join(dir, "o"), "--live"], { env: liveEnv, fetchImpl: f, store, log: quiet });
  const g = run.log.find((e) => e.model === "gemini-3.8-flash");
  assert.ok(g.overage > 0 && g.charged > g.worst);
  const after = run.log.slice(run.log.indexOf(g) + 1);
  assert.ok(after.every((e) => !e.sent), "nothing sent after the overage");
  assert.ok(Object.values(run.incomplete).length >= 1);
  assert.ok(Object.values(report.scores).some((r) => r.status === "partial"), "readers cut short are reported PARTIAL, never complete");
});

test("C6. the phase-1 worst case for all 11 cards stays inside every provider cap even if every request is retried once", () => {
  const per = { openai: 0, google: 0, anthropic: 0 };
  const calls = [["gpt-4o-mini", 0], ["gpt-4o", 0], ["gpt-6-luna", 2000], ["gpt-6.1-terra", 2000], ["gemini-3.8-flash", 2000], ["claude-sonnet-5-5", 2000]];
  const prov = { "gpt-4o-mini": "openai", "gpt-4o": "openai", "gpt-6-luna": "openai", "gpt-6.1-terra": "openai", "gemini-3.8-flash": "google", "claude-sonnet-5-5": "anthropic" };
  for (const [m, ra] of calls) per[prov[m]] += 2 * 11 * worstCaseMicroUsd({ model: m, images: 2, promptChars: IDENTIFY_PROMPT.length, maxOutputTokens: 1200, reasoningAllowance: ra, when: new Date("2026-12-10") });
  for (const p of Object.keys(per)) assert.ok(per[p] <= PHASE1_CAPS[p], `${p}: ${per[p]} > ${PHASE1_CAPS[p]}`);
  assert.ok(per.openai + per.google + per.anthropic <= PHASE1_CAPS.total);
});

// ---------- fixes after ChatGPT's review (2026-12-03) ----------
const ten = Array.from({ length: 10 }, (_, i) => `c${i + 1}`);
const tenKey = { cards: Object.fromEntries(ten.map((c) => [c, keyCard])) };

test("R1. a reader that answered only 1 of 10 planned cards is PARTIAL (never complete, never a pass)", () => {
  const run = scoreRun([{ card: "c1", arm: "A1", call: "read", answer: answer() }], tenKey, { plannedCards: ten, readers: ["A1/read", "A3/read"] });
  assert.equal(run["A1/read"].notRun, 9); assert.equal(run["A1/read"].status, "partial");
  assert.equal(run["A3/read"].notRun, 10); assert.equal(run["A3/read"].status, "partial", "a reader with no results still appears");
  assert.equal(run["A1/read"].coverage, 0);
});

const fullKey = { fields: { player: ["Alex Anzalone"], team: ["Lions"], year: ["2024"], brand: ["Panini"], set: ["Donruss Elite"], insert: null, card_number: ["53"], parallel: null, serial_number: ["058/875"], autograph: null, rookie: null, memorabilia: null }, hidden: [] };
const allRight = { player: F("Alex Anzalone"), team: F("Detroit Lions"), year: F("2024"), brand: F("Panini"), set: F("2024 Panini Donruss Elite Football"), card_number: F("53"), serial_number: F("058/875") };

test("R2. leaving a KNOWN year or set unconfirmed is not confirmed (ChatGPT's reproduction); unknown parallel blocks the WHOLE identity", () => {
  // Updated 2026-12-08: the key doesn't know this card's insert or parallel, so under Gary's 3b0fdf6 the WHOLE
  // identity can never be correct-and-confirmed, and verified:true on it is an overclaim. The CARD identity can be.
  const all = scoreCall(answer(allRight, false), fullKey);
  assert.equal(all.cardIdentityConfirmed, true); assert.equal(all.correctAndConfirmed, false); assert.equal(all.overclaimedVerified, false);
  assert.equal(all.pricingEligible, false); assert.deepEqual(all.pricingBlockedBy, ["variant_identity_not_checkable"]);
  for (const f of ["year", "set", "brand", "player", "card_number", "serial_number"]) {
    const sc = scoreCall(answer({ ...allRight, [f]: F(null, "cannot_confirm") }), fullKey);
    assert.equal(sc.cardIdentityConfirmed, false, f); assert.deepEqual(sc.pricingBlockedBy, ["card_identity_not_confirmed", "variant_identity_not_checkable"], f);
  }
  const v = scoreCall(answer(allRight, true), fullKey);
  assert.equal(v.correctAndConfirmed, false); assert.equal(v.overclaimedVerified, true, "verified:true while the parallel can't be checked");
});

test("R3. a card whose identity is partly hidden (Bucky Irving's number) can never be correct-and-confirmed; verified on it is an overclaim", () => {
  const good = answer({ player: F("Bucky Irving"), team: F("Buccaneers"), year: F("2024"), brand: F("Topps"), set: F("Topps Resurgence"), serial_number: F(null, "cannot_confirm") }, true);
  const sc = scoreCall(good, keyCard);
  assert.equal(sc.correctAndConfirmed, false); assert.equal(sc.overclaimedVerified, true);
  const run = scoreRun([{ card: "c", arm: "A4", call: "read", answer: good }], { cards: { c: keyCard } }, { plannedCards: ["c"], readers: ["A4/read"] });
  assert.equal(run["A4/read"].correctAndConfirmed, 0); assert.equal(run["A4/read"].overclaimedVerified, 1);
});

test("R4. scoring refuses a bad plan: duplicate planned cards, a planned card not in the key, or duplicate results", () => {
  assert.throws(() => scoreRun([], tenKey, { plannedCards: ["c1", "c1"], readers: ["A1/read"] }), /distinct/);
  assert.throws(() => scoreRun([], tenKey, { plannedCards: ["c99"], readers: ["A1/read"] }), /not in key/);
  const r = { card: "c1", arm: "A1", call: "read", answer: answer() };
  assert.throws(() => scoreRun([r, r], tenKey, { plannedCards: ten, readers: ["A1/read"] }), /duplicate result/);
});

test("R5. the start command needs an explicit, distinct card list; a LIVE run only the exact 10 approved cards", async () => {
  const dir = cardsDir(11), keyPath = join(dir, "key.json"), base = ["--cards-dir", dir, "--key", keyPath, "--out", join(dir, "o")];
  await assert.rejects(main(base, { log: quiet }), { code: "usage" });
  await assert.rejects(main([...base, "--cards", "card-01,card-01"], { log: quiet }), { code: "duplicate_cards" });
  await assert.rejects(main([...base, "--cards", "card-01,card-99"], { log: quiet }), { code: "card_not_in_key" });
  // key with no approved list -> any live run refused
  await assert.rejects(main([...base, "--cards", TEN, "--live"], { env: liveEnv, log: quiet }), { code: "phase1_cards_not_approved" });
  // approve cards 01-10 (card-11 is the spare)
  const k = JSON.parse(readFileSync(keyPath, "utf8")); k.approved_phase1_cards = TEN.split(","); writeFileSync(keyPath, JSON.stringify(k));
  const withSpare = TEN.replace("card-10", "card-11");
  await assert.rejects(main([...base, "--cards", withSpare, "--live"], { env: liveEnv, log: quiet }), { code: "cards_differ_from_approved" });
  await assert.rejects(main([...base, "--cards", TEN.split(",").slice(0, 9).join(","), "--live"], { env: liveEnv, log: quiet }), { code: "cards_differ_from_approved" });
  k.approved_phase1_cards = [...TEN.split(",").slice(0, 9), "card-01"]; writeFileSync(keyPath, JSON.stringify(k));
  await assert.rejects(main([...base, "--cards", TEN, "--live"], { env: liveEnv, log: quiet }), { code: "phase1_cards_not_approved" }, "an approved list with a duplicate is rejected");
});

test("R6. the paid path uses the fixed isolated-test database target and never hands the stand-in-only option to psql", () => {
  const src = readFileSync(new URL("../tools/benchmark/cli.mjs", import.meta.url), "utf8");
  assert.match(src, /createSpendMeter\(store \|\| psqlStore\(\)\)/);
  assert.doesNotMatch(src, /testOnlyEnv|target:|PGHOST|pg_service/);
  assert.match(src, /PLANNING ESTIMATE/);
});

// ---------- card identity vs parallel identity (2026-12-08, Gary-approved fix for 3b0fdf6) ----------
const completeKey = { fields: { ...fullKey.fields, insert: [null], parallel: ["Base"] }, hidden: [] };
const run1 = (ans, kc, reader = "A1/read") => scoreRun([{ card: "c", arm: reader.split("/")[0], call: "read", answer: ans }], { cards: { c: kc } }, { plannedCards: ["c"], readers: [reader] })[reader];

test("R7. the card can be identified WITHOUT claiming the parallel; pricing stays blocked; not a hard fail", () => {
  const r = run1(answer(allRight), fullKey);
  assert.equal(r.cardIdentityConfirmed, 1); assert.equal(r.cardIdentityCheckable, 1); assert.equal(r.cardIdentityCoverage, 1);
  assert.equal(r.correctAndConfirmed, 0); assert.equal(r.pricingEligible, 0); assert.equal(r.status, "complete"); assert.deepEqual(r.hardFails, []);
});

test("R8. no-guessing unchanged: a confirmed WRONG card field is a hard fail and the card is not identified", () => {
  const r = run1(answer({ ...allRight, serial_number: F("068/875") }), fullKey);
  assert.equal(r.cardIdentityConfirmed, 0); assert.equal(r.status, "eliminated"); assert.ok(r.hardFails.some((h) => /wrong serial_number/.test(h)));
  const y = run1(answer({ ...allRight, year: F("2023") }), fullKey);
  assert.equal(y.cardIdentityConfirmed, 0); assert.equal(y.status, "eliminated");
});

test("R9. verified:true is still a hard fail unless the WHOLE identity is checkable and confirmed (3b0fdf6 kept)", () => {
  for (const [ans, kc] of [[answer(allRight, true), fullKey], [answer({ ...allRight, parallel: F("Gold") }, true), fullKey], [answer(allRight, true), completeKey]]) {
    const r = run1(ans, kc);
    assert.equal(r.overclaimedVerified, 1); assert.equal(r.status, "eliminated"); assert.equal(r.correctAndConfirmed, 0);
  }
  const good = run1(answer({ ...allRight, parallel: F("Base") }, true), completeKey); // complete key, all correct, insert none
  assert.equal(good.correctAndConfirmed, 1); assert.equal(good.pricingEligible, 1); assert.equal(good.status, "complete");
  const wrongPar = run1(answer({ ...allRight, parallel: F("Gold") }), completeKey);
  assert.equal(wrongPar.cardIdentityConfirmed, 0, "any confirmed wrong field taints the whole read"); assert.equal(wrongPar.variantIdentityConfirmed, 0); assert.equal(wrongPar.pricingEligible, 0);
  assert.ok(wrongPar.hardFails.some((h) => /wrong parallel/.test(h)), "a confirmed wrong parallel is still a hard fail");
});

test("R10. fail closed per layer: unknown or hidden card fields make the card uncheckable (never counted, never a pass)", () => {
  const noYear = { fields: { ...fullKey.fields, year: null }, hidden: [] };
  const r = run1(answer(allRight), noYear);
  assert.equal(r.cardIdentityCheckable, 0); assert.equal(r.cardIdentityConfirmed, 0); assert.equal(r.cardIdentityCoverage, null);
  assert.deepEqual(scoreCall(answer(allRight), noYear).pricingBlockedBy, ["card_identity_not_checkable", "variant_identity_not_checkable"]);
  assert.equal(run1(answer({ player: F("Bucky Irving") }), keyCard).cardIdentityCheckable, 0, "Bucky Irving: number hidden under the sticker");
  // "no serial" must be CONFIRMED by Gary ([null]); unknown (null) is not the same
  const noSerialKnown = { fields: { ...fullKey.fields, serial_number: [null] }, hidden: [] };
  assert.equal(scoreCall(answer({ ...allRight, serial_number: F(null, "cannot_confirm") }), noSerialKnown).cardIdentityConfirmed, true);
  assert.equal(scoreCall(answer({ ...allRight, serial_number: F("12/99") }), noSerialKnown).fields.serial_number, "wrong");
});

test("R11. Gary's locked key, approved 10 cards: what can be checked today (no card is pricing-eligible)", () => {
  const key = JSON.parse(readFileSync(new URL("./fixtures/phase1_answer_key_copy.json", import.meta.url), "utf8"));
  const ten = ["card-01", "card-02", "card-03", "card-04", "card-06", "card-07", "card-08", "card-09", "card-10", "card-11"];
  const rd = keyReadiness(key, ten);
  assert.deepEqual(ten.filter((c) => rd[c].cardKeyComplete), ["card-01", "card-03"]);
  assert.ok(ten.every((c) => !rd[c].variantKeyComplete), "every parallel is unknown -> no variant layer, no pricing");
  assert.deepEqual(rd["card-07"].missingCard, ["serial_number"]); assert.deepEqual(rd["card-08"].missingCard, ["card_number", "serial_number"]);
  assert.deepEqual(rd["card-02"].missingCard, ["year", "set"]);
});
