// End-to-end through the real scan handler with REAL image crops (2026-12-12 review points 2 and 4):
// - every grid crop reaches BOTH models, complete (valid JPEG, full size, not truncated), detail "high";
// - both models receive the identical set of images;
// - the image/token budget of each model call, for the maximum-cost bound.
// Offline: fake OpenAI and upload parser, real image library (GV_TEST_REAL_JIMP=1). No network.
process.env.GV_TEST_REAL_JIMP = "1";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const { setup, scan, sockets, fakes } = await import("./helpers/scan-harness.mjs");
const { GRID } = await import("../api/_lib/serial-photo.js");
const { Jimp } = await import(pathToFileURL(createRequire(new URL("../api/package.json", import.meta.url)).resolve("jimp")).href);

async function realPhoto(w, h, seed) {
  const img = new Jimp({ width: w, height: h, color: 0xb4a090ff });
  for (let y = 0; y < h; y += 9) for (let x = 0; x < w; x += 7) img.setPixelColor((((x * seed + y * 13) & 0xff) * 0x1000000 + 0x305070ff) >>> 0, x, y);
  return Buffer.from((await img.getBase64("image/jpeg", { quality: 85 })).split(",")[1], "base64");
}
const FRONT = await realPhoto(1800, 2400, 31), BACK = await realPhoto(1800, 2400, 17);

function answers({ sideA, sideB, grid }) {
  const sr = (s, side) => ({ slashTexts: s ? [{ text: s, location: side, kind: "stamped_serial" }] : [], stampedSerial: s, stampedSerialSide: s ? side : null, stampedSerialAppearance: s ? "foil" : null });
  return {
    sports_card_identification: { player: "Mason Graham", year: 2025, brand: "Bowman", set: "Bowman Chrome Prospects", cardNumber: "BCP-1",
      parallel: null, serialNumber: "3/5", numberedTo: 5, autograph: false, notes: "", matchScore: 0.95,
      evidence: { playerNameText: "MASON GRAHAM", cardNumberText: "BCP-1", setOrBrandText: "Bowman Chrome", yearText: "2025",
        copyrightLineText: "© 2025 The Topps Company, Inc.", serialNumberText: "3/5", parallelText: null } },
    combined_check: { cardNumberText: "BCP-1", productName: "Bowman Chrome", playerNameText: "MASON GRAHAM", brandNameText: "Bowman", parallelFinish: "no_shine", ...sr("3/5", sideA) },
    strong_check: { cardNumberText: "BCP-1", copyrightYearText: "2025", playerNameText: "MASON GRAHAM", ...sr("4/5", sideB) },
    serial_grid_retry: grid, serial_grid_side_retry: grid, serial_grid_other_side_retry: grid,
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

test("side not clear: all 18 crops reach BOTH models, complete and identical", async () => {
  setup({ answers: answers({ sideA: "front", sideB: "back", grid: { stampedSerial: "3/5", stampedSerialSide: "front", stampedSerialAppearance: "foil", isDate: false } }) });
  fakes.keepImages = true;
  try {
    const res = await scan({ images: { front: FRONT, back: BACK } });
    const grid = fakes.visionCalls.filter((c) => c.name === "serial_grid_retry");
    assert.equal(grid.length, 2, "one round, two readers");
    assert.deepEqual(grid.map((c) => c.model).sort(), ["gpt-4o", "gpt-4o-mini"], "two different models");
    for (const c of grid) {
      assert.equal(c.images, 18, `${c.model} got 18 images`);
      assert.deepEqual(c.details, ["high"]);
      assert.equal(c.imageUrls.length, 18);
      for (let i = 0; i < 18; i++) {
        const [w, h] = await decode(c.imageUrls[i]);
        const box = GRID[i % 9][1];
        assert.ok(Math.abs(w - Math.round((box.x1 - box.x0) * 1800)) <= 1 && Math.abs(h - Math.round((box.y1 - box.y0) * 2400)) <= 1, `crop ${i + 1} is ${w}x${h}`);
      }
      assert.match(c.promptChars ? "ok" : "", /ok/);
    }
    assert.deepEqual(grid[0].imageUrls, grid[1].imageUrls, "both models see exactly the same 18 images");
    assert.equal(res.body.scan.serialNumber, "3/5", "agreement on a shown side is accepted");
    const mb = grid[0].imageChars / 1048576;
    console.log(`# grid request: 18 images, ${mb.toFixed(2)} MB of image data per model`);
    assert.ok(mb < 20, "well under OpenAI's request size limits");
  } finally { fakes.keepImages = false; }
});

test("side clear: 9 crops of that side reach both models, complete", async () => {
  setup({ answers: answers({ sideA: "front", sideB: "front", grid: { stampedSerial: "3/5", stampedSerialSide: "front", stampedSerialAppearance: "foil", isDate: false } }) });
  fakes.keepImages = true;
  try {
    await scan({ images: { front: FRONT, back: BACK } });
    const grid = fakes.visionCalls.filter((c) => c.name === "serial_grid_side_retry");
    assert.equal(grid.length, 2);
    for (const c of grid) {
      assert.equal(c.images, 9);
      for (const url of c.imageUrls) await decode(url);
    }
    assert.deepEqual(grid[0].imageUrls, grid[1].imageUrls);
  } finally { fakes.keepImages = false; }
});

test("no test in this file reached a real network socket", () => assert.equal(sockets.length, 0));
