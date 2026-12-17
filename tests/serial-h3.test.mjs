// H3 (2026-12-12, Gary-approved offline development): the original serial retry (corners, then strips) with ONLY the
// crop size changed to the size OpenAI keeps. These tests prove, offline and with the real image library:
//   1. identification logic is unchanged: same rounds, order, request names, models, prompts (byte for byte), schema,
//      output allowance and number of images as the frozen baseline (tools/serial-compare/old-retry.mjs, 7d92524);
//   2. every H3 image has exactly the size OpenAI keeps from the old enlarged crop (so the same tiles, tokens, cost);
//   3. the pictures are the same area and near-identical after OpenAI-style resizing;
//   4. the old crop sizes this relies on are measured from the real old code, not assumed.
// No network, no OpenAI.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { presizedCropper, openaiKeptSize, oldEnlargedSize } from "../api/_lib/presized-crop.js";
import { cropAndEnlarge } from "../api/_lib/copyright-closeup.js";
import { readSerialFromPhotos as appRetry } from "../api/_lib/serial-photo.js";
import { readSerialFromPhotos as frozenOld } from "../tools/serial-compare/old-retry.mjs";
import { attemptCost, imageTiles, MODELS } from "../tools/serial-compare/compare.mjs";

const { Jimp } = await import(pathToFileURL(createRequire(new URL("../api/package.json", import.meta.url)).resolve("jimp")).href);
async function photo(w, h, seed) {
  const img = new Jimp({ width: w, height: h, color: 0x806040ff });
  for (let y = 0; y < h; y += 3) for (let x = 0; x < w; x += 3) img.setPixelColor((((x * seed + y * 7) & 0xff) * 0x1000000 + ((x ^ y) & 0xff) * 0x10000 + 0x40ff) >>> 0, x, y);
  return img.getBase64("image/jpeg", { quality: 75 });
}
const dims = async (url) => { const i = await Jimp.read(Buffer.from(url.split(",")[1], "base64")); return [i.bitmap.width, i.bitmap.height]; };
// 1200 px wide uploads, as the old browser code made them (portrait and landscape).
const FRONT = await photo(1200, 1600, 31), BACK = await photo(1200, 1600, 17), WIDE = await photo(1200, 900, 5);
const nothing = { stampedSerial: null, stampedSerialSide: null, stampedSerialAppearance: null, isDate: false };
function recorder() { const calls = []; return { calls, ask: async (a) => { calls.push(a); return nothing; } }; }
const shape = (c) => ({ name: c.name, model: c.model, prompt: c.prompt, schema: JSON.stringify(c.schema), maxTokens: c.maxTokens,
  images: [c.frontImage, ...(c.extraImages || [])].length });

test("openaiKeptSize: fits 2048, short side 768, never enlarges; same tiles as the benchmark cost formula", () => {
  for (const [w, h] of [[2048, 2849], [2048, 1092], [2048, 1365], [552, 768], [300, 200], [4000, 1000], [768, 768], [5000, 5000]]) {
    const [kw, kh] = openaiKeptSize(w, h);
    assert.ok(Math.max(kw, kh) <= 2048 && Math.min(kw, kh) <= 768, `${w}x${h} -> ${kw}x${kh}`);
    assert.ok(kw <= w && kh <= h, "never enlarges");
    assert.equal(imageTiles(kw, kh), imageTiles(w, h), "sending the kept size costs the same tiles");
    assert.deepEqual(openaiKeptSize(kw, kh), [kw, kh], "OpenAI changes nothing about an image already at the kept size");
  }
});

test("old enlarged sizes are MEASURED from the real old crop code, for every original region", async () => {
  const regions = [{ x0: 0, x1: 0.46, y0: 0, y1: 0.48 }, { x0: 0.54, x1: 1, y0: 0, y1: 0.48 }, { x0: 0, x1: 1, y0: 0, y1: 0.4 },
    { x0: 0, x1: 1, y0: 0.3, y1: 0.7 }, { x0: 0, x1: 1, y0: 0.6, y1: 1 }, { x0: 0.1, x1: 0.3, y0: 0.2, y1: 0.9, vertical: true }];
  for (const src of [FRONT, WIDE]) for (const box of regions) {
    const old = await dims(await cropAndEnlarge(src, box, { padX: 0, padY: 0, targetWidth: 2048 }));
    const [sw, sh] = await dims(src);
    const cw = Math.round((box.x1 - box.x0) * sw), ch = Math.round((box.y1 - box.y0) * sh);
    const [rw, rh] = box.vertical ? [ch, cw] : [cw, ch];
    assert.deepEqual(oldEnlargedSize(rw, rh, 2048), old, `old crop size for ${JSON.stringify(box)}`);
    const h3 = await dims(await presizedCropper()(src, box, { padX: 0, padY: 0, targetWidth: 2048 }));
    assert.deepEqual(h3, openaiKeptSize(...old), "H3 image = the size OpenAI keeps from the old image");
  }
});

test("H3 changes NO identification logic: same rounds, order, names, models, prompts, schema, allowance, image counts", async () => {
  for (const [f, b] of [[FRONT, BACK], [FRONT, null], [null, BACK]]) {
    const o = recorder(), h = recorder(), app = recorder();
    const ro = await frozenOld(f, b, o.ask, MODELS);
    const rh = await frozenOld(f, b, h.ask, MODELS, presizedCropper());
    const ra = await appRetry(f, b, app.ask, MODELS); // the app's own default crop is H3
    assert.equal(o.calls.length, 4, "corners round then strips round, two readers each");
    assert.deepEqual(h.calls.map(shape), o.calls.map(shape), "frozen code with H3 crops asks exactly the same questions");
    assert.deepEqual(app.calls.map(shape), o.calls.map(shape), "the app's untargeted retry asks exactly the same questions");
    assert.deepEqual([ro.serial, rh.serial, ra.serial], [null, null, null]);
  }
});

test("both models in a round receive the identical H3 images", async () => {
  const r = recorder();
  await appRetry(FRONT, BACK, r.ask, MODELS);
  for (const name of ["serial_corner_retry", "serial_full_retry"]) {
    const [a, b] = r.calls.filter((c) => c.name === name);
    assert.deepEqual([a.model, b.model].sort(), [MODELS.fast, MODELS.strong].sort());
    assert.deepEqual([a.frontImage, ...a.extraImages], [b.frontImage, ...b.extraImages]);
  }
});

test("image tokens and worst-case cost per request are identical to the old method; payload is smaller", async () => {
  const o = recorder(), h = recorder();
  await frozenOld(FRONT, BACK, o.ask, MODELS);
  await frozenOld(FRONT, BACK, h.ask, MODELS, presizedCropper());
  let oldBytes = 0, h3Bytes = 0;
  for (let i = 0; i < o.calls.length; i++) {
    const ci = (c) => ({ model: c.model, images: [c.frontImage, ...c.extraImages], prompt: c.prompt, schema: c.schema, maxTokens: c.maxTokens });
    assert.equal(await attemptCost(ci(h.calls[i])), await attemptCost(ci(o.calls[i])), `request ${i + 1}: same worst-case cost`);
    for (const u of ci(o.calls[i]).images) oldBytes += u.length;
    for (const u of ci(h.calls[i]).images) h3Bytes += u.length;
  }
  console.log(`# request image data: old ${(oldBytes / 1e6).toFixed(2)} MB, H3 ${(h3Bytes / 1e6).toFixed(2)} MB`);
  assert.ok(h3Bytes < oldBytes);
});

test("same picture: H3 vs the old crop after OpenAI-style resizing is near-identical", async () => {
  const box = { x0: 0, x1: 0.46, y0: 0, y1: 0.48 };
  const old = await Jimp.read(Buffer.from((await cropAndEnlarge(FRONT, box, { padX: 0, padY: 0, targetWidth: 2048 })).split(",")[1], "base64"));
  old.resize({ w: openaiKeptSize(old.bitmap.width, old.bitmap.height)[0], h: openaiKeptSize(old.bitmap.width, old.bitmap.height)[1] });
  const h3 = await Jimp.read(Buffer.from((await presizedCropper()(FRONT, box, { padX: 0, padY: 0, targetWidth: 2048 })).split(",")[1], "base64"));
  assert.deepEqual([h3.bitmap.width, h3.bitmap.height], [old.bitmap.width, old.bitmap.height]);
  let se = 0, n = 0;
  for (let i = 0; i < old.bitmap.data.length; i += 4) for (let k = 0; k < 3; k++) { const d = old.bitmap.data[i + k] - h3.bitmap.data[i + k]; se += d * d; n++; }
  const psnr = 10 * Math.log10(255 * 255 / (se / n));
  console.log(`# PSNR H3 vs old (after OpenAI-style resize), synthetic noise photo: ${psnr.toFixed(1)} dB`);
  assert.ok(psnr > 25, "near-identical picture (synthetic high-frequency noise is the hardest case)");
});

test("H3 crops are faster to make than the old enlarged crops (one decode per photo, no 2048 px encode)", async () => {
  const boxes = [{ x0: 0, x1: 0.46, y0: 0, y1: 0.48 }, { x0: 0.54, x1: 1, y0: 0, y1: 0.48 }, { x0: 0, x1: 1, y0: 0, y1: 0.4 },
    { x0: 0, x1: 1, y0: 0.3, y1: 0.7 }, { x0: 0, x1: 1, y0: 0.6, y1: 1 }];
  const crop = presizedCropper();
  const t0 = Date.now();
  for (const box of boxes) await crop(FRONT, box, { padX: 0, padY: 0, targetWidth: 2048 });
  const h3Ms = Date.now() - t0;
  const t1 = Date.now();
  for (const box of boxes) await cropAndEnlarge(FRONT, box, { padX: 0, padY: 0, targetWidth: 2048 });
  const oldMs = Date.now() - t1;
  console.log(`# 5 crops of one photo: old ${oldMs} ms, H3 ${h3Ms} ms`);
  assert.ok(h3Ms < oldMs, "H3 is faster");
});

test("a crop failure leaves the serial unconfirmed (no request sent with a broken image)", async () => {
  const r = recorder();
  const out = await appRetry("data:image/jpeg;base64,AAAA", null, r.ask, MODELS);
  assert.equal(out.serial, null);
  assert.equal(out.status, "error");
  assert.equal(r.calls.length, 0);
});
