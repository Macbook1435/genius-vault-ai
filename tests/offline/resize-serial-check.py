#!/usr/bin/env python3
"""Offline check: does shrinking photos to <=2048 px before sending change what OpenAI sees of a tiny serial number?
Synthetic card photos only (no real cards, no network, no AI). OCR by local Tesseract stands in for "is the text still legible".
Model view follows OpenAI's documented GPT-4o / GPT-4o-mini "high" detail resizing: fit in 2048x2048, then shortest side 768.
Needs Pillow and the tesseract binary. Usage: python3 tests/offline/resize-serial-check.py"""
from PIL import Image, ImageDraw, ImageFont
import subprocess, io, random, glob, re, sys
font = next(f for f in sorted(glob.glob('/usr/share/fonts/**/*.ttf', recursive=True)) if re.search('LiberationSans-Bold|DejaVuSans-Bold', f))
random.seed(7)
def card_photo(fill, mm, serial):
    W, H = 3024, 4032                                   # 12 MP phone photo, portrait
    img = Image.new('RGB', (W, H), (60, 58, 55)); d = ImageDraw.Draw(img)
    ch = int(H * fill); cw = int(ch * 2.5 / 3.5); x0, y0 = (W - cw) // 2, (H - ch) // 2
    for _ in range(400):                                # busy refractor-like pattern
        c = (random.randint(120, 255), random.randint(20, 90), random.randint(20, 90))
        d.line([(x0 + random.randint(0, cw), y0 + random.randint(0, ch)), (x0 + random.randint(0, cw), y0 + random.randint(0, ch))], fill=c, width=random.randint(2, 9))
    th = int(mm * ch / 88.9); f = ImageFont.truetype(font, th)   # card is 88.9 mm tall
    tx, ty = x0 + int(cw * 0.62), y0 + int(ch * 0.86)
    b = d.textbbox((tx, ty), serial, font=f); p = int(th * 0.4); box = (b[0] - p, b[1] - p, b[2] + p, b[3] + p)
    d.rectangle(box, fill=(235, 225, 180)); d.text((tx, ty), serial, font=f, fill=(25, 25, 25))
    return img, box, th
def ocr(im):
    b = io.BytesIO(); im.save(b, 'PNG')
    return subprocess.run(['tesseract', 'stdin', 'stdout', '--psm', '7', '-c', 'tessedit_char_whitelist=0123456789/'], input=b.getvalue(), capture_output=True).stdout.decode().strip()
def resize_long(im, L):
    w, h = im.size; s = L / max(w, h); return im.resize((round(w * s), round(h * s)), Image.LANCZOS) if s < 1 else im
def model_view(im):
    w, h = im.size; s = min(1, 2048 / max(w, h)); w, h = int(w * s), int(h * s)
    if min(w, h) > 768: s2 = 768 / min(w, h); w, h = (768, int(h * s2)) if w < h else (int(w * s2), 768)
    return im.resize((w, h), Image.LANCZOS)
def jpeg(im, q):
    b = io.BytesIO(); im.save(b, 'JPEG', quality=q); return Image.open(io.BytesIO(b.getvalue())), len(b.getvalue())
same = total = 0; ok = {"original": 0, "resized2048": 0, "model_view_of_original": 0, "model_view_of_resized": 0}
for fill in (0.9, 0.6, 0.4):
    for mm in (1.5, 2.0, 3.0):
        serial = f"{random.randint(1, 99)}/99"; img, box, th = card_photo(fill, mm, serial)
        orig, ob = jpeg(img, 92); small, sb = jpeg(resize_long(orig, 2048), 85); W = orig.size[0]
        print(f"card fills {int(fill*100)}% of frame, serial {mm} mm, truth {serial}: upload {ob/1e6:.2f} MB -> {sb/1e6:.2f} MB after resize")
        reads = {}
        for label, im in (("original", orig), ("resized2048", small), ("model_view_of_original", model_view(orig)), ("model_view_of_resized", model_view(small))):
            s = im.size[0] / W; crop = im.crop(tuple(int(v * s) for v in box))
            crop = crop.resize((max(1, crop.size[0] * 3), max(1, crop.size[1] * 3)), Image.LANCZOS)
            t = ocr(crop); reads[label] = t; ok[label] += t == serial
            print(f"   {label:24s} serial text {th*s:6.1f} px tall  OCR={t!r:9s} {'OK' if t == serial else 'MISS'}")
        total += 1; same += reads["model_view_of_original"] == reads["model_view_of_resized"]
print(f"\nSUMMARY ({total} synthetic photos): read correctly -> " + ", ".join(f"{k} {v}/{total}" for k, v in ok.items()))
print(f"model sees the same result with or without our resize: {same}/{total}")
sys.exit(0 if same == total else 1)
