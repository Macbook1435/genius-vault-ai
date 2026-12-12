// Side-targeted serial retry (2026-12-12, Gary-approved offline change, reviewer conditions):
//  - check only the stamp's side when its location is clear (both independent full-card checks put a stamped
//    serial on the same side),
//  - keep the two-reader agreement rule,
//  - leave the fallback (location not clear) exactly as it was: upper corners first, then all strips.
// Offline: crops and readers are stubs; no network, no paid request.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { clearStampSide, readSerialFromPhotos } from "../api/_lib/serial-photo.js";

const MODELS = { fast: "reader-a", strong: "reader-b" };
const check = (serial, side) => ({ stampedSerial: serial, stampedSerialSide: side, stampedSerialAppearance: "foil", slashTexts: [] });
const read = (serial, side) => ({ stampedSerial: serial, stampedSerialSide: side, stampedSerialAppearance: "foil", isDate: false });

// Stub crop records which photo and region was enlarged; stub reader answers by call name and model.
function harness(answer) {
  const crops = [], calls = [];
  const crop = async (photo, box) => { crops.push({ photo, box }); return `${photo}@${box.y0}-${box.y1}`; };
  const ask = async (args) => { calls.push(args); return answer(args); };
  return { crops, calls, crop, ask };
}
const photosIn = (crops) => [...new Set(crops.map((c) => c.photo))];

// ---- When is the side clear? ----
test("side is clear only when both checks report a stamped serial on the same side", () => {
  assert.equal(clearStampSide([check("35/49", "front"), check("35/49", "front")]), "front");
  assert.equal(clearStampSide([check("35/49", "back"), check("36/49", "back")]), "back"); // digits may differ: side only
  assert.equal(clearStampSide([check("35/49", "FRONT "), check("35/49", "front")]), "front");
});

test("side is not clear when the checks conflict, are missing, or report no readable serial", () => {
  assert.equal(clearStampSide([check("35/49", "front"), check("35/49", "back")]), null, "sides conflict");
  assert.equal(clearStampSide([check("35/49", "front"), null]), null, "one check failed");
  assert.equal(clearStampSide([check("35/49", "front")]), null, "only one check");
  assert.equal(clearStampSide([]), null);
  assert.equal(clearStampSide(null), null);
  assert.equal(clearStampSide([check("35/49", "front"), check(null, "front")]), null, "second check saw no serial");
  assert.equal(clearStampSide([check("35/49", "front"), check("9/14/25", "front")]), null, "a date is not a serial");
  assert.equal(clearStampSide([check("35/49", "front"), check("35/49", null)]), null, "no side reported");
  assert.equal(clearStampSide([check("35/49", "front"), check("35/49", "edge")]), null, "unknown side");
  assert.equal(clearStampSide([check("50/49", "front"), check("50/49", "front")]), null, "impossible serial");
  assert.equal(clearStampSide([check("35/49", "back"), check("35/49", "back")], { back: false }), null, "no back photo");
});

// ---- Targeted path ----
test("front stamp, readers agree: one round of the front strips only = 2 requests (was 4 on a corner miss)", async () => {
  const h = harness(() => read("35/49", "front"));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "front" });
  assert.equal(out.serial.text, "35/49");
  assert.equal(out.serial.side, "front");
  assert.equal(out.targeted, "front");
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls.map((c) => c.model).sort(), ["reader-a", "reader-b"], "two different readers");
  assert.deepEqual(photosIn(h.crops), ["front"], "back photo not sent");
  assert.equal(h.crops.length, 3, "top, middle and bottom strips");
  assert.ok(h.calls.every((c) => c.extraImages.length === 2));
  assert.ok(h.calls.every((c) => c.name === "serial_side_retry"));
});

test("back stamp, readers agree: only the back photo is enlarged", async () => {
  const h = harness(() => read("112/199", "back"));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "back" });
  assert.equal(out.serial.text, "112/199");
  assert.equal(out.serial.side, "back");
  assert.equal(h.calls.length, 2);
  assert.deepEqual(photosIn(h.crops), ["back"]);
});

test("two-reader agreement is unchanged: digits that differ are not accepted", async () => {
  const h = harness(({ model }) => read(model === "reader-a" ? "35/49" : "36/49", "front"));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "front" });
  assert.equal(out.serial, null);
  assert.equal(h.calls.length, 4, "front strips, then back strips; never more than before");
});

test("unreadable stamp (readers return null) gives no serial and at most 4 requests", async () => {
  const h = harness(() => read(null, null));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "front" });
  assert.equal(out.serial, null);
  assert.equal(h.calls.length, 4);
  assert.ok(out.fallback, "other-side round recorded");
});

test("a date is never taken as a serial on the targeted path", async () => {
  const h = harness(() => ({ ...read("09/25", "front"), isDate: true }));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "front" });
  assert.equal(out.serial, null);
});

test("wrong side hint: the other side's strips are read and must still agree", async () => {
  const h = harness(({ name }) => (name === "serial_other_side_retry" ? read("7/25", "back") : read(null, null)));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "front" });
  assert.equal(out.serial.text, "7/25");
  assert.equal(out.serial.side, "back");
  assert.equal(h.calls.length, 4);
  assert.deepEqual(photosIn(h.crops), ["front", "back"]);
  assert.equal(h.crops.length, 6, "together the same six strips as the full round");
});

test("only one photo: the targeted path stops after that side (2 requests)", async () => {
  const h = harness(() => read(null, null));
  const out = await readSerialFromPhotos("front", null, h.ask, MODELS, h.crop, { side: "front" });
  assert.equal(out.serial, null);
  assert.equal(h.calls.length, 2);
});

test("a reader that fails (for example the daily limit) leaves the serial unconfirmed", async () => {
  const h = harness(({ model }) => { if (model === "reader-b") throw Object.assign(new Error("limit"), { code: "spend_refused" }); return read("35/49", "front"); });
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "front" });
  assert.equal(out.serial, null);
});

// ---- Fallback (side not clear) is exactly as before ----
test("no side: corners of both sides first; a hit stops there (2 requests)", async () => {
  const h = harness(() => read("33/250", "front"));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop);
  assert.equal(out.serial.text, "33/250");
  assert.equal(out.targeted, undefined);
  assert.equal(h.calls.length, 2);
  assert.equal(h.crops.length, 4, "upper left and right of front and back");
  assert.ok(h.calls.every((c) => c.name === "serial_corner_retry"));
});

test("no side: a corner miss then reads all six strips (4 requests), as before", async () => {
  const h = harness(({ name }) => (name === "serial_full_retry" ? read("35/49", "front") : read(null, null)));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: null });
  assert.equal(out.serial.text, "35/49");
  assert.equal(h.calls.length, 4);
  assert.equal(h.crops.length, 10);
});

test("missing serial everywhere: no serial, fallback recorded, at most 4 requests", async () => {
  const h = harness(() => read(null, null));
  const out = await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop);
  assert.equal(out.serial, null);
  assert.equal(h.calls.length, 4);
  assert.ok(out.fallback);
});

test("an unknown side value falls back to the unchanged path", async () => {
  const h = harness(() => read("33/250", "front"));
  await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "edge" });
  assert.ok(h.calls.every((c) => c.name === "serial_corner_retry"));
});

test("no catalog name, print run or player is given to the readers", async () => {
  const h = harness(() => read("35/49", "front"));
  await readSerialFromPhotos("front", "back", h.ask, MODELS, h.crop, { side: "front" });
  for (const c of h.calls) assert.ok(!/Goff|Blue|Pro Materials|\/49/.test(c.prompt));
});

// ---- Wiring in the scan ----
test("the scan passes the side from the two independent full-card checks only", () => {
  const src = fs.readFileSync(new URL("../api/scan.js", import.meta.url), "utf8");
  assert.match(src, /clearStampSide\(\[combinedCheck, strongCheck\]/);
  assert.match(src, /\.\.\.openaiRequestCounts\(currentSpendGuard\(\)\)/); // request counts in the scan log (diagnostics)
});
