// Scoring finished scans against the answer key (tools/benchmark/score-scans.mjs). Offline, made-up cards.
import test from "node:test";
import assert from "node:assert/strict";
import { scoreScans, formatReport } from "../tools/benchmark/score-scans.mjs";

const fields = (o) => ({ player: null, team: null, year: null, brand: null, set: null, insert: null, card_number: null,
  parallel: null, serial_number: null, autograph: null, rookie: null, memorabilia: null, ...o });
const key = { cards: {
  a: { hidden: [], fields: fields({ player: ["Sample Player"], set: ["Phoenix"], insert: ["Fuego"], card_number: ["12"], serial_number: ["035/275"], rookie: [true] }) },
  b: { hidden: ["card_number"], fields: fields({ player: ["Other Player"], card_number: ["XX-1"] }) },
} };
const good = { player: "SAMPLE PLAYER", set: "Phoenix Football", cardNumber: "#12", serialNumber: "35/275", parallel: null, rookie: true, autograph: false, memorabilia: false };
const other = { player: "Other Player", cardNumber: null, rookie: false, autograph: false, memorabilia: false };
const run = (scan) => scoreScans([{ card: "a", ms: 7000, verification: "verified", scan }, { card: "b", scan: other }], key, ["a", "b"]);

test("every known value right, nothing invented: no wrong values", () => {
  const r = run(good);
  assert.equal(r.verdict, "no_wrong_values");
  assert.deepEqual(r.serial, { known: 1, correct: 1, wrong: 0, missed: 0 });
  assert.equal(r.total.missed, 0); assert.equal(r.total.notInKey, 0);
});

test("a wrong serial fails the run; a blank serial is a miss, not a wrong value", () => {
  const wrong = run({ ...good, serialNumber: "85/275" });
  assert.equal(wrong.verdict, "fail"); assert.equal(wrong.serial.wrong, 1);
  assert.match(formatReport(wrong), /WRONG serial_number: showed "85\/275", key says "035\/275"/);
  const blank = run({ ...good, serialNumber: null });
  assert.equal(blank.verdict, "no_wrong_values"); assert.equal(blank.serial.missed, 1); assert.deepEqual(blank.cards.a.missed, ["serial_number"]);
});

test("showing 'not a rookie' for a known rookie is wrong", () => {
  assert.equal(run({ ...good, rookie: false }).verdict, "fail");
});

test("a value the key does not know is listed for review, never scored; an insert name in the parallel field is flagged", () => {
  const r = run({ ...good, parallel: "Blue" });
  assert.equal(r.verdict, "no_wrong_values"); assert.deepEqual(r.cards.a.notInKey, [{ field: "parallel", shown: "Blue" }]);
  assert.equal(r.total.insertShownAsParallel, 0);
  const ins = run({ ...good, parallel: "FUEGO" });
  assert.equal(ins.cards.a.insertShownAsParallel, "FUEGO"); assert.equal(ins.total.insertShownAsParallel, 1);
});

test("a value the photos cannot show fails, even when it is the right one", () => {
  const r = scoreScans([{ card: "a", scan: good }, { card: "b", scan: { ...other, cardNumber: "XX-1" } }], key, ["a", "b"]);
  assert.equal(r.verdict, "fail"); assert.equal(r.total.unsupported, 1);
});

test("a missing card makes the run incomplete; repeated, unplanned or empty scans are refused", () => {
  const r = scoreScans([{ card: "a", scan: good }], key, ["a", "b"]);
  assert.equal(r.verdict, "incomplete"); assert.deepEqual(r.notScanned, ["b"]);
  assert.throws(() => scoreScans([{ card: "a", scan: good }, { card: "a", scan: good }], key, ["a"]), /duplicate_scan/);
  assert.throws(() => scoreScans([{ card: "b", scan: other }], key, ["a"]), /unplanned/);
  assert.throws(() => scoreScans([{ card: "a" }], key, ["a"]), /scan_missing/);
  assert.throws(() => scoreScans([], key, ["zzz"]), /card_not_in_key/);
});

test("speed and cost: medians, per read, and missing numbers are never counted as zero", () => {
  const reads = (a, b) => ({ openaiActualMicroUsd: 6000, openaiReads: [
    { read: "sports_card_identification", model: "reader-a", ms: a, tokensOut: 300, microUsd: 1000 },
    { read: "strong_check", model: "reader-b", ms: b, tokensOut: b === null ? null : 100, microUsd: b === null ? null : 5000 }] });
  const r = scoreScans([{ card: "a", ms: 6000, scan: good, phases: reads(5000, 2000) }, { card: "b", ms: 9000, scan: other, phases: reads(8000, null) }], key, ["a", "b"]);
  assert.equal(r.speed.medianMs, 7500); assert.equal(r.speed.slowestMs, 9000); assert.equal(r.speed.totalMicroUsd, 12000);
  assert.equal(r.speed.reads["sports_card_identification (reader-a)"].medianMs, 6500);
  assert.deepEqual([r.speed.reads["strong_check (reader-b)"].medianMs, r.speed.reads["strong_check (reader-b)"].noAnswer], [2000, 1]);
  assert.match(formatReport(r), /Speed: median 7\.5 s, slowest 9\.0 s over 2 scans/);
  const none = scoreScans([{ card: "a", scan: good }], key, ["a"]);
  assert.equal(none.speed.medianMs, null); assert.match(formatReport(none), /Speed: not recorded\.\nCost: not recorded\./);
});
