// Serial diagnostics in the scan log (2026-12-12, reviewer specification): each reader's model, reported serial and
// side, which sides each retry round was shown, whether the (targeted) retry ran, the accept/reject decision with
// its exact reason, request counts and timings. Never images, API keys or customer data. Logging only.
// Offline: fake AI, fake database host; no network.
import test from "node:test";
import assert from "node:assert/strict";
import { readSerialFromPhotos } from "../api/_lib/serial-photo.js";
import { setup, scan, sockets, fakes, FAKE_DB_HOST } from "./helpers/scan-harness.mjs";

const MODELS = { fast: "reader-a", strong: "reader-b" };
const read = (serial, side) => ({ stampedSerial: serial, stampedSerialSide: side, stampedSerialAppearance: "foil", isDate: false });

test("retry rounds are recorded: name, sides shown, each model's serial and side, outcome", async () => {
  const crop = async (photo, box) => `${photo}@${box.y0}`;
  const ask = async ({ name, model }) => (name === "serial_side_retry" ? read(model === "reader-a" ? "35/49" : "36/49", "front") : read("35/49", "back"));
  const out = await readSerialFromPhotos("front", "back", ask, MODELS, crop, { side: "front" });
  assert.equal(out.rounds.length, 2);
  const [r1, r2] = out.rounds;
  assert.equal(r1.name, "serial_side_retry");
  assert.deepEqual(r1.sentSides, ["front"]);
  assert.deepEqual(r1.reads.map((r) => [r.model, r.serial, r.side]), [["reader-a", "35/49", "front"], ["reader-b", "36/49", "front"]]);
  assert.equal(r1.agreed, null);
  assert.equal(r2.name, "serial_other_side_retry");
  assert.deepEqual(r2.sentSides, ["back"]);
  assert.equal(r2.agreed, "35/49");
  assert.equal(out.serial.text, "35/49");
});

test("a round refused for an unshown side records it", async () => {
  const crop = async (photo, box) => `${photo}@${box.y0}`;
  const out = await readSerialFromPhotos("front", null, async () => read("35/49", "back"), MODELS, crop);
  assert.ok(out.rounds.every((r) => r.refusedUnsentSide === "back" && r.agreed === null));
  assert.ok(out.rounds.every((r) => r.sentSides.length === 1 && r.sentSides[0] === "front"));
});

test("a reader that fails is recorded as not answered (no error text, no data)", async () => {
  const crop = async (photo, box) => `${photo}@${box.y0}`;
  const ask = async ({ model }) => { if (model === "reader-b") throw new Error("limit sk-secret"); return read("35/49", "front"); };
  const out = await readSerialFromPhotos("front", "back", ask, MODELS, crop, { side: "front" });
  const b = out.rounds[0].reads[1];
  assert.equal(b.answered, false);
  assert.equal(b.serial, null);
  assert.ok(!JSON.stringify(out.rounds).includes("sk-secret"));
});

// ---- Through the real scan handler: what lands in the gv_scan_log row ----
const DB = { SUPABASE_URL: `https://${FAKE_DB_HOST}`, SUPABASE_ANON_KEY: "test-anon-placeholder", SUPABASE_SERVICE_ROLE_KEY: "test-service-placeholder" };
function capture() {
  const rows = [];
  const route = async (url, init) => {
    if (url.pathname === "/rest/v1/gv_scan_log" && init.method === "POST") {
      rows.push(JSON.parse(init.body));
      return new Response(JSON.stringify([{ id: "11111111-2222-4333-8444-555555555555" }]), { status: 201 });
    }
    return {};
  };
  return { rows, route };
}
function answers({ main = "3/5", a = "3/5", b = "3/5", sideA = "back", sideB = "back" } = {}) {
  const sr = (s, side) => ({ slashTexts: s ? [{ text: s, location: `${side} corner`, kind: "stamped_serial" }] : [],
    stampedSerial: s, stampedSerialSide: s ? side : null, stampedSerialAppearance: s ? "foil" : null });
  return {
    sports_card_identification: { player: "Mason Graham", year: 2025, brand: "Bowman", set: "Bowman Chrome Prospects", cardNumber: "BCP-1",
      parallel: null, serialNumber: main, numberedTo: main ? 5 : null, autograph: false, notes: "", matchScore: 0.95,
      evidence: { playerNameText: "MASON GRAHAM", cardNumberText: "BCP-1", setOrBrandText: "Bowman Chrome", yearText: "2025",
        copyrightLineText: "© 2025 The Topps Company, Inc.", serialNumberText: main, parallelText: null } },
    combined_check: { cardNumberText: "BCP-1", productName: "Bowman Chrome", parallelName: null, playerNameText: "MASON GRAHAM",
      brandNameText: "Bowman", parallelColor: null, parallelFinish: "no_shine", ...sr(a, sideA) },
    strong_check: { cardNumberText: "BCP-1", copyrightYearText: "2025", playerNameText: "MASON GRAHAM", ...sr(b, sideB) },
  };
}

test("all three reads agree: log shows each reader, retry skipped with the reason, serial accepted with the reason", async () => {
  const c = capture();
  setup({ env: DB, answers: answers(), supabase: c.route });
  const res = await scan();
  assert.equal(res.body.scan.serialNumber, "3/5");
  assert.equal(c.rows.length, 1);
  const d = c.rows[0].phases.serialDiag;
  assert.deepEqual(d.photos, { front: true, back: true });
  assert.deepEqual(d.fullCard.map((r) => [r.reader, r.serial, r.side]),
    [["main", "3/5", null], ["combined_check", "3/5", "back"], ["strong_check", "3/5", "back"]]);
  assert.ok(d.fullCard.every((r) => typeof r.model === "string" && r.model.length > 0));
  assert.equal(d.independentReaders, true);
  assert.equal(d.retry.ran, false);
  assert.equal(d.retry.reason, "skipped: all three full-card reads agree on the serial");
  assert.equal(d.decision.accepted, true);
  assert.match(d.decision.reason, /confirmed by two separate checks \(back\)/);
  assert.deepEqual(d.final, { serial: "3/5", numberedTo: 5 });
  const p = c.rows[0].phases;
  assert.equal(p.openaiAttempts, 3);
  assert.equal(p.openaiAuthorized, 3);
  assert.deepEqual(p.openaiRefused, []);
  assert.equal(p.openaiResponded, 3, "all three answered");
  assert.equal(p.openaiNoResponse, 0);
  assert.equal(typeof p.vision, "number", "timings still recorded");
  assert.equal(d.decision.code, "confirmed_two_checks");
});

test("the log records time, tokens and cost for each AI read, and the steps before the reads", async () => {
  const c = capture();
  setup({ env: DB, answers: answers(), supabase: c.route });
  fakes.usage = { prompt_tokens: 4000, completion_tokens: 150 };
  await scan();
  const p = c.rows[0].phases;
  assert.deepEqual(p.openaiReads.map((r) => r.read).sort(), ["combined_check", "sports_card_identification", "strong_check"]);
  for (const r of p.openaiReads) {
    assert.deepEqual(Object.keys(r), ["read", "model", "ms", "tokensIn", "tokensOut", "microUsd"]);
    assert.ok(Number.isInteger(r.ms) && r.ms >= 0); assert.equal(r.tokensOut, 150); assert.ok(r.microUsd > 0);
  }
  assert.ok(p.signIn <= p.upload && p.upload <= p.readsStarted && p.readsStarted <= p.vision);
});

test("a read that fails has no time or cost in the log (never zero)", async () => {
  const c = capture();
  setup({ env: DB, answers: { ...answers(), combined_check: () => { throw new Error("connection lost"); } }, supabase: c.route });
  await scan();
  const r = c.rows[0].phases.openaiReads.find((x) => x.read === "combined_check");
  assert.deepEqual([r.ms, r.tokensOut, r.microUsd], [null, null, null]);
});

test("the main read is not asked for alternate guesses (the page never showed them and they slowed the scan)", async () => {
  let sent = null;
  const all = answers();
  setup({ env: DB, supabase: capture().route, answers: { ...all,
    sports_card_identification: (base, n, params) => { sent = params; return { ...base, ...all.sports_card_identification }; } } });
  const res = await scan();
  const asked = sent.messages[0].content.find((p) => p.type === "text").text + JSON.stringify(sent.response_format);
  assert.match(asked, /Identify this sports card/); assert.doesNotMatch(asked, /alternate/i);
  assert.deepEqual(res.body.alternates, []);
});

test("no read saw a serial (today's Goff case): log says the retry was skipped and why, no serial", async () => {
  const c = capture();
  setup({ env: DB, answers: answers({ main: null, a: null, b: null }), supabase: c.route });
  const res = await scan();
  assert.equal(res.body.scan.serialNumber ?? null, null);
  const d = c.rows[0].phases.serialDiag;
  assert.equal(d.retry.ran, false);
  assert.equal(d.retry.reason, "skipped: none of the three full-card reads reported a serial");
  assert.equal(d.decision.stage, "none");
  assert.equal(d.decision.accepted, false);
  assert.equal(d.decision.retryResult, "not_run");
  assert.deepEqual(d.final, { serial: null, numberedTo: null });
});

test("checks disagree on the side: serial removed, the exact reason is logged", async () => {
  const c = capture();
  setup({ env: DB, answers: answers({ sideA: "front", sideB: "back" }), supabase: c.route });
  await scan();
  const d = c.rows[0].phases.serialDiag;
  assert.equal(d.decision.accepted, false);
  assert.equal(d.decision.reason, "Serial number removed: the checks did not agree on where the serial is printed.");
  assert.equal(d.decision.code, "checks_disagree_side");
  assert.ok(d.warnings.includes("Serial number removed: the checks did not agree on where the serial is printed."));
});

test("only a front photo, checks say back: the photos shown and the side-photo reason are logged", async () => {
  const c = capture();
  setup({ env: DB, answers: answers(), supabase: c.route });
  await scan({ files: ["front"] });
  const d = c.rows[0].phases.serialDiag;
  assert.deepEqual(d.photos, { front: true, back: false });
  assert.match(d.decision.reason, /on the back, but no back photo was supplied/);
});

test("a refused OpenAI request is counted as refused, not as sent", async () => {
  const c = capture();
  let n = 0;
  const spend = { take: async () => (++n <= 2 ? { ok: true, reason: null, environment: "isolated-test" } : { ok: false, reason: "limit", environment: "isolated-test" }) };
  setup({ env: DB, answers: answers(), supabase: c.route, spend });
  await scan();
  const p = c.rows[0].phases;
  assert.equal(p.openaiAuthorized, 2, "authorized by the counter");
  assert.equal(p.openaiResponded, 2, "and answered by OpenAI");
  assert.ok(p.openaiRefused.length >= 1 && p.openaiRefused.every((r) => /^A:openai:daily_limit_reached$/.test(r)));
  assert.equal(p.openaiAttempts, p.openaiAuthorized + p.openaiRefused.length);
});

test("the log row holds no image data, keys or placeholders for secrets", async () => {
  const c = capture();
  setup({ env: DB, answers: answers(), supabase: c.route });
  await scan();
  const text = JSON.stringify(c.rows[0]);
  for (const bad of ["data:image", "base64", "offline-placeholder", "test-service-placeholder", "test-anon-placeholder", "OPENAI_API_KEY"]) {
    assert.ok(!text.includes(bad), `log row must not contain ${bad}`);
  }
});


// ---- Review points (2026-12-12 11:27): sanitized values, real rejection reasons, authorized vs answered ----
test("model output is sanitized: only n/d serials and front/back sides are logged", async () => {
  const c = capture();
  const a = answers({ a: "35/49", b: "35/49" });
  a.combined_check.stampedSerial = "35/49 <script>alert(1)</script>";
  a.combined_check.stampedSerialSide = "FRONT, lower corner";
  a.strong_check.stampedSerialSide = " Back ";
  setup({ env: DB, answers: a, supabase: c.route });
  await scan();
  const d = c.rows[0].phases.serialDiag;
  assert.equal(d.fullCard[1].serial, "unrecognized");
  assert.equal(d.fullCard[1].side, "other");
  assert.equal(d.fullCard[2].side, "back");
  const text = JSON.stringify(c.rows[0].phases);
  assert.ok(!text.includes("<script>") && !text.includes("alert"), "no raw model text anywhere in the log");
});

test("a failed retry round is the recorded reason, together with any earlier removal", async () => {
  const c = capture();
  // Readers disagree (3/5 vs 4/5), so the retry runs; in this harness the image crop fails, so the retry errors.
  const a = answers({ main: "3/5", a: "3/5", b: "4/5", sideA: "front", sideB: "front" });
  setup({ env: DB, answers: a, supabase: c.route });
  await scan();
  const d = c.rows[0].phases.serialDiag;
  assert.equal(d.retry.ran, true);
  assert.equal(d.retry.reason, "ran: the full-card reads missed or disagree on the serial");
  assert.equal(d.decision.retryResult, "error");
  assert.equal(d.decision.accepted, false);
  assert.ok(/enlarged-photo retry failed/.test(d.decision.reason) || /enlarged-photo retry failed/.test(d.decision.retryNote || ""),
    JSON.stringify(d.decision));
  assert.ok(Array.isArray(d.warnings) && d.warnings.length > 0, "the serial warnings trail is logged");
  assert.deepEqual(d.final, { serial: null, numberedTo: null });
});

test("authorized vs answered: an HTTP error counts as answered, a connection failure as no response", async () => {
  const c = capture();
  const a = answers();
  a.strong_check = () => { throw Object.assign(new Error("server error"), { status: 500 }); };
  setup({ env: DB, answers: a, supabase: c.route });
  await scan();
  let p = c.rows[0].phases;
  assert.equal(p.openaiAuthorized, 3);
  assert.equal(p.openaiResponded, 3, "the 500 reached OpenAI");
  assert.deepEqual(p.openaiErrorStatuses, [500]);
  assert.equal(p.openaiNoResponse, 0);

  const c2 = capture();
  const b = answers();
  b.strong_check = () => { throw new Error("connect ETIMEDOUT"); };
  setup({ env: DB, answers: b, supabase: c2.route });
  await scan();
  p = c2.rows[0].phases;
  assert.equal(p.openaiAuthorized, 3, "authorized by the counter");
  assert.equal(p.openaiResponded, 2, "only two answered");
  assert.equal(p.openaiNoResponse, 1, "delivery of the third is unknown");
  assert.ok(!JSON.stringify(p).includes("ETIMEDOUT"), "no error text in the log");
});

test("decision reasons are sanitized for the log; the user-facing warning is unchanged", async () => {
  const c = capture();
  const a = answers({ main: "3/5", a: "7/5 \u0000<b>", b: "3/5" });
  setup({ env: DB, answers: a, supabase: c.route });
  const res = await scan();
  const d = c.rows[0].phases.serialDiag;
  const logged = JSON.stringify(d);
  assert.ok(!logged.includes("<b>") && !logged.includes("\\u0000"));
  assert.ok(res.body.verification.warnings.length > 0);
});


// ---- Final verification (2026-12-12 11:36): codes everywhere, vocabulary-only log text ----
test("every final decision carries a code (fallback branches included)", async () => {
  const cases = [
    [answers(), "confirmed_two_checks"],
    [answers({ main: null, a: null, b: null }), "no_serial_remaining"],
    [answers({ sideA: "front", sideB: "back" }), "checks_disagree_side"],
    [answers({ main: "3/5", a: "3/5", b: "4/5", sideA: "front", sideB: "front" }), null], // retry path (errors in harness)
  ];
  for (const [a, expected] of cases) {
    const c = capture();
    setup({ env: DB, answers: a, supabase: c.route });
    await scan();
    const d = c.rows[0].phases.serialDiag.decision;
    assert.equal(typeof d.code, "string", JSON.stringify(d));
    assert.ok(d.code.length > 0);
    if (expected) assert.equal(d.code, expected);
    assert.equal(typeof d.retryResult, "string");
  }
});

test("free-text model output cannot survive in logged reasons or warnings", async () => {
  const c = capture();
  const a = answers({ sideA: "lower-left SECRETWORD corner", sideB: "lower-left SECRETWORD corner" });
  a.sports_card_identification.parallel = "Gary Smith 555-0100 PRIVATE";
  setup({ env: DB, answers: a, supabase: c.route });
  const res = await scan();
  const text = JSON.stringify(c.rows[0].phases.serialDiag);
  for (const bad of ["SECRETWORD", "lower-left", "Gary", "Smith", "555-0100", "PRIVATE"]) assert.ok(!text.includes(bad), `${bad} leaked`);
  // the user still sees the full warning text
  assert.ok(JSON.stringify(res.body.verification.warnings).length > 0);
});


test("forged quote markers in model output cannot pass through (QVAL bypass regression)", async () => {
  const c = capture();
  // A model-reported side containing the old internal marker and a fake quoted value.
  const a = answers({ sideA: "QVALSECRETWORD QVAL\"leak\" back", sideB: "QVALSECRETWORD QVAL\"leak\" back" });
  a.sports_card_identification.parallel = "QVALPRIVATE";
  setup({ env: DB, answers: a, supabase: c.route });
  await scan();
  const text = JSON.stringify(c.rows[0].phases.serialDiag);
  for (const bad of ["SECRETWORD", "PRIVATE", "QVAL", "leak"]) assert.ok(!text.includes(bad), `${bad} leaked`);
});


// ---- Retry signals, logged only (2026-12-12) ----
test("retry signals are logged, sanitized, and change nothing", async () => {
  const c = capture();
  const a = answers({ main: null, a: null, b: null });
  a.combined_check.slashTexts = [{ text: "35/49", location: "lower left", kind: "other" }, { text: "9/14/25", location: "back", kind: "date" },
    { text: "Gary PRIVATE 555", location: "x", kind: "weird" }];
  a.combined_check.parallelColor = "Neon SECRETCOLOR";
  a.combined_check.parallelFinish = "prizm";
  setup({ env: DB, answers: a, supabase: c.route });
  const res = await scan();
  const d = c.rows[0].phases.serialDiag;
  assert.deepEqual(d.signals.combined.kinds, { stamped_serial: 0, date: 1, other: 2 });
  assert.equal(d.signals.combined.slashTexts, 3);
  assert.equal(d.signals.combined.serialShapedNonDate, 1, "35/49 counted, the date and free text not");
  assert.equal(d.signals.parallelColor, "other");
  assert.equal(d.signals.parallelFinish, "prizm");
  assert.equal(d.signals.strong.answered, true);
  const text = JSON.stringify(d.signals);
  for (const bad of ["35/49", "9/14/25", "Gary", "PRIVATE", "SECRETCOLOR", "lower left"]) assert.ok(!text.includes(bad), `${bad} leaked`);
  // Logging only: the trigger is unchanged - no reader reported a serial, so no retry ran.
  assert.equal(d.retry.ran, false);
  assert.equal(d.retry.reason, "skipped: none of the three full-card reads reported a serial");
  assert.equal(res.body.scan.serialNumber ?? null, null);
});

test("no test in this file reached a real network socket", () => assert.equal(sockets.length, 0));
