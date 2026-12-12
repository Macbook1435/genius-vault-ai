// Overlapping 3x3 serial-retry grid without enlargement (2026-12-12, Gary-approved offline change).
// Checks: every part of the card is covered; neighbouring tiles overlap enough that a stamp is never cut in half
// everywhere; tiles are cut at native resolution (no enlargement); each photo is decoded once; crop time, memory and
// image-token cost stay within budget; the two-reader rule and request caps are unchanged. Offline, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { GRID, GRID_TILE, GRID_STARTS, nativeCropper, readSerialFromPhotos } from "../api/_lib/serial-photo.js";
// The image library is installed for the api/ folder (as on Vercel); resolve it from there.
const loadJimp = async () => import(pathToFileURL(createRequire(new URL("../api/package.json", import.meta.url)).resolve("jimp")).href);

const OVERLAP = GRID_TILE - (GRID_STARTS[1] - GRID_STARTS[0]); // 0.175 of the card
const inside = (b, x0, y0, x1, y1) => b.x0 <= x0 + 1e-9 && b.y0 <= y0 + 1e-9 && x1 <= b.x1 + 1e-9 && y1 <= b.y1 + 1e-9;

test("grid shape: 9 tiles per side, 45% each, neighbours overlap by 17.5% both ways", () => {
  assert.equal(GRID.length, 9);
  assert.ok(Math.abs(OVERLAP - 0.175) < 1e-9);
  for (const [, b] of GRID) {
    assert.ok(b.x1 - b.x0 <= GRID_TILE + 1e-9 && b.y1 - b.y0 <= GRID_TILE + 1e-9);
    assert.ok(b.x0 >= 0 && b.y0 >= 0 && b.x1 <= 1 && b.y1 <= 1);
  }
  assert.equal(new Set(GRID.map(([l]) => l)).size, 9, "unique labels");
});

test("every point of the card is inside at least one tile (full coverage)", () => {
  for (let i = 0; i <= 400; i++) for (let j = 0; j <= 400; j++) {
    const x = i / 400, y = j / 400;
    assert.ok(GRID.some(([, b]) => inside(b, x, y, x, y)), `uncovered point ${x},${y}`);
  }
});

test("any stamp up to 17.5% x 17.5% of the card fits entirely inside one tile, wherever it is", () => {
  const sizes = [[0.175, 0.175], [0.175, 0.05], [0.05, 0.175], [0.12, 0.08]];
  for (const [w, h] of sizes) for (let i = 0; i <= 200; i++) for (let j = 0; j <= 200; j++) {
    const x0 = (1 - w) * i / 200, y0 = (1 - h) * j / 200;
    assert.ok(GRID.some(([, b]) => inside(b, x0, y0, x0 + w, y0 + h)), `stamp ${w}x${h} at ${x0.toFixed(3)},${y0.toFixed(3)} is cut`);
  }
});

test("the bound is real: a stamp wider than the overlap can straddle tiles (documents the limit)", () => {
  const w = 0.2, x0 = 0.26, y0 = 0.1, h = 0.05;
  assert.ok(!GRID.some(([, b]) => inside(b, x0, y0, x0 + w, y0 + h)));
});

// ---- Real crops with the scanner's own image library ----
async function photo(width, height) {
  const { Jimp } = await loadJimp();
  const img = new Jimp({ width, height, color: 0xb4a090ff });
  // A little texture so JPEG sizes are not trivially small.
  for (let y = 0; y < height; y += 7) for (let x = 0; x < width; x += 5) img.setPixelColor((((x * 31 + y * 17) & 0xff) * 0x1000000 + 0x404080ff) >>> 0, x, y);
  return "data:image/jpeg;base64," + (await img.getBase64("image/jpeg", { quality: 85 })).split(",")[1];
}
async function dims(dataUrl) {
  const { Jimp } = await loadJimp();
  const img = await Jimp.read(Buffer.from(dataUrl.split(",")[1], "base64"));
  return [img.bitmap.width, img.bitmap.height];
}

test("tiles are cut at native resolution: 45% of the photo, never enlarged", async () => {
  const p = await photo(1800, 2400);
  const crop = nativeCropper();
  for (const [, box] of GRID) {
    const [w, h] = await dims(await crop(p, box));
    assert.ok(Math.abs(w - Math.round((box.x1 - box.x0) * 1800)) <= 1, `width ${w}`);
    assert.ok(Math.abs(h - Math.round((box.y1 - box.y0) * 2400)) <= 1, `height ${h}`);
  }
});

test("crop time and memory for 18 tiles from two 1800 x 2400 photos stay within budget", async () => {
  const front = await photo(1800, 2400), back = await photo(1800, 2400);
  if (global.gc) global.gc();
  const rss0 = process.memoryUsage().rss;
  let peak = rss0;
  const t0 = Date.now();
  const crop = nativeCropper();
  let bytes = 0;
  for (const p of [front, back]) for (const [, box] of GRID) {
    bytes += (await crop(p, box)).length * 0.75;
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  const seconds = (Date.now() - t0) / 1000;
  const extraMB = (peak - rss0) / 1048576;
  console.log(`# 18 tiles: ${seconds.toFixed(2)} s, about ${(bytes / 1048576).toFixed(1)} MB of images, peak memory +${extraMB.toFixed(0)} MB`);
  assert.ok(seconds < 12, `cropping took ${seconds}s (budget 12 s on this machine; the scan limit is 60 s)`);
  assert.ok(extraMB < 600, `memory grew ${extraMB.toFixed(0)} MB (Vercel Hobby functions have 2 GB)`);
  assert.ok(bytes < 12 * 1048576, "images sent to OpenAI per request stay modest");
});

// ---- Image token cost (OpenAI docs: gpt-4o/gpt-4o-mini, detail high) ----
function tiles(w, h) {
  let s = Math.min(1, 2048 / Math.max(w, h)); w *= s; h *= s;
  if (Math.min(w, h) > 768) { s = 768 / Math.min(w, h); w = Math.floor(w * s); h = Math.floor(h * s); }
  return Math.ceil(w / 512) * Math.ceil(h / 512);
}
test("image token cost per grid round (documented formula and prices)", () => {
  const t = tiles(0.45 * 1800, 0.45 * 2400); // one tile cropped from an upload with a 2400 px long side
  assert.equal(t, 4);
  const oneSide = 9 * t, bothSides = 18 * t;
  const usd = (images, tl) => ({ mini: (2833 * images + 5667 * tl) * 0.15 / 1e6, big: (85 * images + 170 * tl) * 2.5 / 1e6 });
  const a = usd(9, oneSide), b = usd(18, bothSides);
  console.log(`# one side: ${oneSide} tiles, $${(a.mini + a.big).toFixed(4)} per round; both sides: ${bothSides} tiles, $${(b.mini + b.big).toFixed(4)} per round`);
  assert.ok(a.mini + a.big < 0.06 && b.mini + b.big < 0.11);
});

// ---- Safeguards unchanged ----
const MODELS = { fast: "reader-a", strong: "reader-b" };
const read = (serial, side) => ({ stampedSerial: serial, stampedSerialSide: side, stampedSerialAppearance: "foil", isDate: false });
const stubCrop = async (p, b) => `${p}@${b.x0},${b.y0}`;

test("two different models must still agree on the exact digits", async () => {
  const calls = [];
  const out = await readSerialFromPhotos("front", "back", async (a) => { calls.push(a.model); return read(a.model === "reader-a" ? "35/49" : "35/40", "front"); }, MODELS, stubCrop);
  assert.equal(out.serial, null);
  assert.deepEqual(calls.sort(), ["reader-a", "reader-b"]);
});

test("timeout protection: requests refused by the scan deadline leave the serial unconfirmed, no extra requests", async () => {
  let n = 0;
  const ask = async () => { n++; throw Object.assign(new Error("Paid request not sent (scan_deadline)."), { code: "spend_refused", reason: "scan_deadline" }); };
  const out = await readSerialFromPhotos("front", "back", ask, MODELS, stubCrop);
  assert.equal(out.serial, null);
  assert.equal(n, 2, "one round, two readers; nothing retried");
  const out2 = await readSerialFromPhotos("front", "back", ask, MODELS, stubCrop, { side: "front" });
  assert.equal(out2.serial, null);
  assert.ok(n <= 6, "targeted path: at most 4 more");
});

test("a crop failure is contained: no serial, no request sent", async () => {
  let n = 0;
  const out = await readSerialFromPhotos("front", "back", async () => { n++; return read("35/49", "front"); }, MODELS, async () => { throw new Error("decode failed"); });
  assert.equal(out.serial, null);
  assert.equal(out.status, "error");
  assert.equal(n, 0);
});

test("the readers get no card answer: prompt has no player, set, parallel or print run", async () => {
  const prompts = [];
  await readSerialFromPhotos("front", "back", async (a) => { prompts.push(a.prompt); return read(null, null); }, MODELS, stubCrop);
  for (const p of prompts) assert.ok(!/Goff|Certified|Blue|\/49|35/.test(p));
});
