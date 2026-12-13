// H3 crop (2026-12-12, Gary-approved offline development): the SAME crop as cropAndEnlarge (same box, same padding,
// same rounding, same rotation), but the result is sent at the size OpenAI keeps, instead of enlarged to 2048 px wide
// and then shrunk again by OpenAI.
//
// OpenAI vision, detail "high": an image is first fitted inside 2048 x 2048, then its short side is scaled to 768 px
// (when it is longer). The old crop was enlarged to 2048 px wide (at most 6x), so OpenAI always shrank it back. Here the
// crop is resized ONCE, straight to the size OpenAI would have kept from the enlarged image: the same width and height,
// so the same tiles, tokens and price. Only the resampling path differs (one resize instead of enlarge-then-shrink).
// Nothing about which regions are read, in what order, the prompt, the models or the agreement rule changes.
// Same clamp as copyright-closeup.js (not exported there; that file is left untouched).
const clamp = (v) => Math.max(0, Math.min(1, Number(v) || 0));

// The size OpenAI keeps for an image of w x h at detail "high" (never enlarges). Same rounding as the benchmark's
// tile formula (tools/serial-compare/compare.mjs imageTiles), so cost estimates use the identical dimensions.
export function openaiKeptSize(w, h) {
  let s = Math.min(1, 2048 / Math.max(w, h)); w *= s; h *= s;
  if (Math.min(w, h) > 768) { s = 768 / Math.min(w, h); w = Math.floor(w * s); h = Math.floor(h * s); }
  return [Math.round(w), Math.round(h)];
}

// Size the OLD crop would have had after cropAndEnlarge (enlarged to targetWidth, at most 6x, never shrunk).
export function oldEnlargedSize(w, h, targetWidth) {
  const scale = Math.min(6, Math.max(1, targetWidth / w));
  if (scale <= 1) return [w, h];
  const nw = Math.round(w * scale);
  return [nw, Math.round(h * (nw / w))]; // Jimp resize({w}) keeps the aspect ratio this way
}

// One cropper per retry: each photo is decoded once, then every region is cut from that copy.
export function presizedCropper() {
  const decoded = new Map();
  return async (dataUrl, box, { padX = 0.04, padY = 0.03, targetWidth = 1800 } = {}) => {
    const { Jimp } = await import("jimp");
    if (!decoded.has(dataUrl)) decoded.set(dataUrl, await Jimp.read(Buffer.from(String(dataUrl).split(",")[1] || "", "base64")));
    const img = decoded.get(dataUrl).clone();
    const W = img.bitmap.width, H = img.bitmap.height;
    // Box arithmetic copied from cropAndEnlarge so the crop is pixel-for-pixel the same area.
    const x0 = clamp(Math.min(box.x0, box.x1) - padX);
    const x1 = clamp(Math.max(box.x0, box.x1) + padX);
    const y0 = clamp(Math.min(box.y0, box.y1) - padY);
    const y1 = clamp(Math.max(box.y0, box.y1) + padY);
    const w = Math.max(8, Math.round((x1 - x0) * W));
    const h = Math.max(8, Math.round((y1 - y0) * H));
    img.crop({ x: Math.round(x0 * W), y: Math.round(y0 * H), w: Math.min(w, W - Math.round(x0 * W)), h: Math.min(h, H - Math.round(y0 * H)) });
    if (box.vertical) img.rotate(90);
    const [ew, eh] = oldEnlargedSize(img.bitmap.width, img.bitmap.height, targetWidth);
    const [kw, kh] = openaiKeptSize(ew, eh);
    if (kw !== img.bitmap.width || kh !== img.bitmap.height) img.resize({ w: kw, h: kh });
    return img.getBase64("image/jpeg", { quality: 92 });
  };
}
