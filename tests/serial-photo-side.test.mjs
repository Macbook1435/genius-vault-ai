// A serial reading placed on a side whose photo was not supplied is refused (2026-12-12, Gary-approved offline,
// reviewer safeguard). Covers the enlarged-photo retry (every round sends only some sides) and the full-card
// serial check in api/scan.js (a scan may come with only a front photo). Offline: fakes only, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { agreeSerialReads, readSerialFromPhotos } from "../api/_lib/serial-photo.js";
import { setup, scan, sockets } from "./helpers/scan-harness.mjs";

const MODELS = { fast: "reader-a", strong: "reader-b" };
const read = (serial, side) => ({ stampedSerial: serial, stampedSerialSide: side, stampedSerialAppearance: "foil", isDate: false });
function harness(answer) {
  const crops = [], calls = [];
  const crop = async (photo, box) => { crops.push({ photo, box }); return `${photo}@${box.y0}`; };
  const ask = async (args) => { calls.push(args); return answer(args); };
  return { crops, calls, crop, ask };
}

// ---- agreeSerialReads: only sides that were sent ----
test("agreement on a side that was sent is accepted", () => {
  assert.equal(agreeSerialReads([read("35/49", "front"), read("35/49", "front")], ["front"]).text, "35/49");
  assert.equal(agreeSerialReads([read("35/49", "back"), read("35/49", "back")], ["front", "back"]).side, "back");
});
test("agreement on a side that was NOT sent is refused", () => {
  assert.equal(agreeSerialReads([read("35/49", "back"), read("35/49", "back")], ["front"]), null);
  assert.equal(agreeSerialReads([read("35/49", "front"), read("35/49", "front")], ["back"]), null);
  assert.equal(agreeSerialReads([read("35/49", "front"), read("35/49", "front")], []), null, "nothing sent");
  assert.equal(agreeSerialReads([read("35/49", "front"), read("35/49", "front")], ["edge"]), null, "unknown side ignored");
});
test("default (both sides sent) keeps the earlier behaviour", () => {
  assert.equal(agreeSerialReads([read("35/49", "front"), read("35/49", "front")]).text, "35/49");
  assert.equal(agreeSerialReads([read("35/49", "front"), read("35/49", "back")]), null, "sides still must match");
});

// ---- readSerialFromPhotos: each round knows which sides it sent ----
test("targeted front round: readers both say 'back' → refused there, then the back round must agree on its own", async () => {
  const h = harness(({ name }) => (name === "serial_side_retry" ? read("35/49", "back") : read(null, null)));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "front" });
  assert.equal(out.serial, null, "the back round read nothing, so no serial");
  assert.equal(out.refusedUnsentSide, "back", "the mislabelled reading is recorded");
  assert.deepEqual(out.sentSides, ["front"]);
});
test("targeted back round: readers both say 'front' → refused; front round confirms 35/49 on the front", async () => {
  const h = harness(({ name }) => (name === "serial_side_retry" ? read("35/49", "front") : read("35/49", "front")));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "back" });
  assert.equal(out.serial.text, "35/49");
  assert.equal(out.serial.side, "front");
  assert.deepEqual(out.sentSides, ["front"], "accepted only in the round that showed the front");
  assert.equal(h.calls.length, 4);
});
test("no back photo: corner and strip rounds send only the front; a 'back' reading is refused", async () => {
  const h = harness(() => read("35/49", "back"));
  const out = await readSerialFromPhotos("front", null, h.ask, MODELS, h.crop);
  assert.equal(out.serial, null);
  assert.ok(h.crops.every((c) => c.photo === "front"));
  assert.equal(out.refusedUnsentSide, "back");
  assert.equal(out.fallback.refusedUnsentSide, "back");
  assert.equal(h.calls.length, 4, "no extra requests because of the refusal");
});
test("no front photo: a 'front' reading is refused", async () => {
  const h = harness(() => read("35/49", "front"));
  const out = await readSerialFromPhotos(null, "back", h.ask, MODELS, h.crop);
  assert.equal(out.serial, null);
  assert.ok(h.crops.every((c) => c.photo === "back"));
});
test("both photos, correct side: still accepted (no regression)", async () => {
  const h = harness(() => read("33/250", "back"));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop);
  assert.equal(out.serial.text, "33/250");
  assert.equal(out.refusedUnsentSide, undefined);
});

// ---- Full-card serial check in the real scan handler ----
function answers(side) {
  const serialRead = { slashTexts: [{ text: "3/5", location: `${side} bottom right`, kind: "stamped_serial" }],
    stampedSerial: "3/5", stampedSerialSide: side, stampedSerialAppearance: "foil" };
  return {
    sports_card_identification: { player: "Mason Graham", year: 2025, brand: "Bowman", set: "Bowman Chrome Prospects", cardNumber: "BCP-1",
      parallel: null, serialNumber: "3/5", numberedTo: 5, autograph: false, notes: "", matchScore: 0.95,
      evidence: { playerNameText: "MASON GRAHAM", cardNumberText: "BCP-1", setOrBrandText: "Bowman Chrome", yearText: "2025",
        copyrightLineText: "© 2025 The Topps Company, Inc.", serialNumberText: "3/5", parallelText: null } },
    combined_check: { cardNumberText: "BCP-1", productName: "Bowman Chrome", parallelName: null, playerNameText: "MASON GRAHAM",
      brandNameText: "Bowman", parallelColor: null, parallelFinish: "no_shine", ...serialRead },
    strong_check: { cardNumberText: "BCP-1", copyrightYearText: "2025", playerNameText: "MASON GRAHAM", ...serialRead },
  };
}
test("scan with only a front photo: checks agree the serial is on the back → serial removed, with the reason", async () => {
  setup({ answers: answers("back") });
  const res = await scan({ files: ["front"] });
  assert.equal(res.body.scan.serialNumber ?? null, null);
  assert.equal(res.body.scan.numberedTo ?? null, null);
  assert.ok(res.body.verification.warnings.some((w) => /on the back, but no back photo was supplied/.test(w)),
    JSON.stringify(res.body.verification.warnings));
});
test("scan with front and back photos: checks agree on the back → serial kept (no regression)", async () => {
  setup({ answers: answers("back") });
  const res = await scan();
  assert.equal(res.body.scan.serialNumber, "3/5");
  assert.ok(res.body.verification.warnings.some((w) => /Serial 3\/5 confirmed by two separate checks \(back\)/.test(w)));
});
test("scan with only a front photo: checks agree on the front → serial kept", async () => {
  setup({ answers: answers("front") });
  const res = await scan({ files: ["front"] });
  assert.equal(res.body.scan.serialNumber, "3/5");
});
test("no test in this file reached a real network socket", () => assert.equal(sockets.length, 0));
