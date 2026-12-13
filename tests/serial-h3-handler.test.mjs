// End-to-end through the real scan handler with REAL image crops (H3, 2026-12-12):
// - the original rounds run in the original order (corners, then strips on a miss; or the stamp side's strips);
// - every crop reaches BOTH models complete (valid JPEG, not truncated), at detail "high", identical for both models;
// - every crop already has the size OpenAI keeps from the old enlarged crop (same tiles and tokens as before);
// - the two-reader agreement rule still decides.
// Offline: fake OpenAI and upload parser, real image library (GV_TEST_REAL_JIMP=1). No network.
process.env.GV_TEST_REAL_JIMP = "1";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const { setup, scan, sockets, fakes } = await import("./helpers/scan-harness.mjs");
const { openaiKeptSize, oldEnlargedSize } = await import("../api/_lib/presized-crop.js");
const { imageTiles } = await import("../tools/serial-compare/compare.mjs");
const { Jimp } = await import(pathToFileURL(createRequire(new URL("../api/package.json", import.meta.url)).resolve("jimp")).href);

async function realPhoto(w, h, seed) {
  const img = new Jimp({ width: w, height: h, color: 0xb4a090ff });
  for (let y = 0; y < h; y += 9) for (let x = 0; x < w; x += 7) img.setPixelColor((((x * seed + y * 13) & 0xff) * 0x1000000 + 0x305070ff) >>> 0, x, y);
  return Buffer.from((await img.getBase64("image/jpeg", { quality: 85 })).split(",")[1], "base64");
}
const CORNERS = [{ x0: 0, x1: 0.46, y0: 0, y1: 0.48 }, { x0: 0.54, x1: 1, y0: 0, y1: 0.48 }];
const STRIPS = [{ x0: 0, x1: 1, y0: 0, y1: 0.4 }, { x0: 0, x1: 1, y0: 0.3, y1: 0.7 }, { x0: 0, x1: 1, y0: 0.6, y1: 1 }];
const expected = (box, W, H) => openaiKeptSize(...oldEnlargedSize(Math.round((box.x1 - box.x0) * W), Math.round((box.y1 - box.y0) * H), 2048));
const agreeRead = { stampedSerial: "3/5", stampedSerialSide: "front", stampedSerialAppearance: "foil", isDate: false };
const noRead = { stampedSerial: null, stampedSerialSide: null, stampedSerialAppearance: null, isDate: false };

function answers({ sideA, sideB, corner, strips }) {
  const sr = (s, side) => ({ slashTexts: s ? [{ text: s, location: side, kind: "stamped_serial" }] : [], stampedSerial: s, stampedSerialSide: s ? side : null, stampedSerialAppearance: s ? "foil" : null });
  return {
    sports_card_identification: { player: "Mason Graham", year: 2025, brand: "Bowman", set: "Bowman Chrome Prospects", cardNumber: "BCP-1",
      parallel: null, serialNumber: "3/5", numberedTo: 5, autograph: false, notes: "", matchScore: 0.95,
      evidence: { playerNameText: "MASON GRAHAM", cardNumberText: "BCP-1", setOrBrandText: "Bowman Chrome", yearText: "2025",
        copyrightLineText: "© 2025 The Topps Company, Inc.", serialNumberText: "3/5", parallelText: null } },
    combined_check: { cardNumberText: "BCP-1", productName: "Bowman Chrome", playerNameText: "MASON GRAHAM", brandNameText: "Bowman", parallelFinish: "no_shine", ...sr("3/5", sideA) },
    strong_check: { cardNumberText: "BCP-1", copyrightYearText: "2025", playerNameText: "MASON GRAHAM", ...sr("4/5", sideB) },
    serial_corner_retry: corner, serial_full_retry: strips, serial_side_retry: strips, serial_other_side_retry: strips,
  };
}
async function decode(url) {
  const buf = Buffer.from(url.split(",")[1], "base64");
  assert.ok(url.startsWith("data:image/jpeg;base64,"), "a JPEG data URL");
  assert.equal(buf[0], 0xff); assert.equal(buf[1], 0xd8);
  assert.equal(buf[buf.length - 2], 0xff, "ends with the JPEG end marker (not truncated)");
  assert.equal(buf[buf.length - 1], 0xd9, "ends with the JPEG end marker (not truncated)");
  const img = await Jimp.read(buf);
  return [img.bitmap.width, img.bitmap.height];
}
async function checkRound(calls, name, boxes, W, H) {
  const round = calls.filter((c) => c.name === name);
  assert.equal(round.length, 2, `${name}: two readers`);
  assert.deepEqual(round.map((c) => c.model).sort(), ["gpt-4o", "gpt-4o-mini"], "two different models");
  assert.deepEqual(round[0].imageUrls, round[1].imageUrls, "both models see exactly the same images");
  for (const c of round) {
    assert.deepEqual(c.details, ["high"]);
    assert.equal(c.imageUrls.length, boxes.length);
    for (let i = 0; i < boxes.length; i++) {
      const [w, h] = await decode(c.imageUrls[i]);
      assert.deepEqual([w, h], expected(boxes[i], W, H), `${name} crop ${i + 1}`);
      assert.deepEqual(openaiKeptSize(w, h), [w, h], "OpenAI will not resize it again");
      assert.ok(imageTiles(w, h) >= 1);
    }
  }
  return round;
}

for (const [W, H] of [[1200, 1600], [1800, 2400]]) {
  const FRONT = await realPhoto(W, H, 31), BACK = await realPhoto(W, H, 17);

  test(`${W}x${H} photos, side not clear: corners of both sides, then all six strips; agreement decides`, async () => {
    setup({ answers: answers({ sideA: "front", sideB: "back", corner: noRead, strips: agreeRead }) });
    fakes.keepImages = true;
    try {
      const res = await scan({ images: { front: FRONT, back: BACK } });
      const order = [...new Set(fakes.visionCalls.map((c) => c.name).filter((n) => /retry/.test(n)))];
      assert.deepEqual(order, ["serial_corner_retry", "serial_full_retry"], "original order");
      await checkRound(fakes.visionCalls, "serial_corner_retry", [...CORNERS, ...CORNERS], W, H);
      await checkRound(fakes.visionCalls, "serial_full_retry", [...STRIPS, ...STRIPS], W, H);
      assert.equal(res.body.scan.serialNumber, "3/5");
    } finally { fakes.keepImages = false; }
  });

  test(`${W}x${H} photos, side clear: only that side's three strips (2 requests)`, async () => {
    setup({ answers: answers({ sideA: "front", sideB: "front", corner: noRead, strips: agreeRead }) });
    fakes.keepImages = true;
    try {
      await scan({ images: { front: FRONT, back: BACK } });
      const retries = fakes.visionCalls.filter((c) => /retry/.test(c.name));
      assert.equal(retries.length, 2);
      await checkRound(fakes.visionCalls, "serial_side_retry", STRIPS, W, H);
    } finally { fakes.keepImages = false; }
  });
}

test("readers that disagree are still not accepted (verification rule unchanged)", async () => {
  const FRONT = await realPhoto(1200, 1600, 31), BACK = await realPhoto(1200, 1600, 17);
  setup({ answers: answers({ sideA: "front", sideB: "back", corner: noRead, strips: noRead }) });
  const base = fakes.vision;
  fakes.vision = async (name, params) => (/retry/.test(name)
    ? { ...agreeRead, stampedSerial: params.model === "gpt-4o" ? "3/5" : "8/5" } : base(name, params));
  const res = await scan({ images: { front: FRONT, back: BACK } });
  assert.notEqual(res.body.scan.serialNumber, "3/5");
  assert.equal(fakes.visionCalls.filter((c) => /retry/.test(c.name)).length, 4, "never more than 4 retry requests");
});

test("rollback: GV_SERIAL_CROP=original sends the original enlarged crops, with the same rounds and requests", async () => {
  const FRONT = await realPhoto(1200, 1600, 31), BACK = await realPhoto(1200, 1600, 17);
  process.env.GV_SERIAL_CROP = "original";
  try {
    setup({ answers: answers({ sideA: "front", sideB: "back", corner: noRead, strips: agreeRead }) });
    fakes.keepImages = true;
    const res = await scan({ images: { front: FRONT, back: BACK } });
    const retries = fakes.visionCalls.filter((c) => /retry/.test(c.name));
    assert.deepEqual([...new Set(retries.map((c) => c.name))], ["serial_corner_retry", "serial_full_retry"]);
    assert.equal(retries.length, 4);
    for (const c of retries) {
      assert.deepEqual(c.imageUrls, retries.find((d) => d.name === c.name && d !== c).imageUrls, "both models see the same images");
      for (const u of c.imageUrls) assert.equal((await decode(u))[0], 2048, "original crops are enlarged to 2048 px wide");
    }
    assert.equal(res.body.scan.serialNumber, "3/5");
  } finally { delete process.env.GV_SERIAL_CROP; fakes.keepImages = false; }
});

test("rollback switch: only the exact value 'original' selects the original crops", async () => {
  const { serialCropMode } = await import("../api/_lib/serial-photo.js");
  assert.equal(serialCropMode({}), "h3");
  assert.equal(serialCropMode({ GV_SERIAL_CROP: "original" }), "original");
  for (const v of ["", "ORIGINAL", "old", "original ", "h3", "true"]) assert.equal(serialCropMode({ GV_SERIAL_CROP: v }), "h3", JSON.stringify(v));
});

test("no test in this file reached a real network socket", () => assert.equal(sockets.length, 0));
