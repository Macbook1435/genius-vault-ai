#!/usr/bin/env python3
"""Offline OpenAI + billable-request measurement (no network, no keys, no real AI).
Runs the scan pathway tests with the fake OpenAI recording every request, normally and with every request
forced to hit 429 twice, then prints requests per scan, max_tokens, images, billable CardSight/TheCardAPI
requests, and an UPPER-BOUND cost estimate.
Prices below are NOT verified from OpenAI's own pricing page in this run; re-check them before relying on the figures.
Image tokens follow OpenAI's documented tile rules for GPT-4o / GPT-4o-mini at detail "high", for a 12 MP phone photo.
Usage: python3 tests/offline/openai-usage-report.py"""
import json, math, os, subprocess, sys, tempfile
PRICE = {"gpt-4o-mini": (0.15, 0.60), "gpt-4o": (2.50, 10.00)}   # USD per 1M input / output tokens (third-party listings, 2026-11-29)
TILE = {"gpt-4o-mini": (2833, 5667), "gpt-4o": (85, 170)}         # base, per-512px-tile tokens (OpenAI docs)
def img_tokens(m, w=3024, h=4032):
    s = min(1, 2048 / max(w, h)); w, h = int(w * s), int(h * s)
    if min(w, h) > 768: s2 = 768 / min(w, h); w, h = (768, int(h * s2)) if w < h else (int(w * s2), 768)
    b, t = TILE[m]; return b + t * math.ceil(w / 512) * math.ceil(h / 512)
def run(forced):
    f = tempfile.mktemp(suffix=".json")
    env = dict(os.environ, GV_OPENAI_MEASURE_FILE=f, GV_FAKE_OPENAI_429=str(forced))
    r = subprocess.run(["node", "--test", "tests/scan-pricing-pathways.test.mjs"], env=env, capture_output=True, text=True)
    summary = [l for l in r.stdout.splitlines() if l.startswith(("# pass", "# fail"))]
    return json.load(open(f)), " ".join(summary)
def usd(c):
    pi, po = PRICE[c["model"]]
    return ((c["images"] * img_tokens(c["model"]) + math.ceil(c["promptChars"] / 4)) * pi + c["max_tokens"] * po) / 1e6
for forced in (0, 2):
    d, summary = run(forced); scans = d["scans"]
    n = [len(s["openai"]) for s in scans]; b = [len(s["billable"]) for s in scans]
    cost = [sum(usd(c) for c in s["openai"]) for s in scans]
    print(f"== forced 429s per request: {forced}  (tests: {summary})")
    print(f"   scans: {len(scans)}; OpenAI requests per scan max {max(n)}; attempts per request max {max((c['attempt'] for s in scans for c in s['openai']), default=0)}")
    print(f"   every request has max_tokens: {all(c['max_tokens'] for s in scans for c in s['openai'])}; max_tokens values: {sorted({c['max_tokens'] for s in scans for c in s['openai']})}")
    print(f"   models: {sorted({c['model'] for s in scans for c in s['openai']})}; max images per request: {max((c['images'] for s in scans for c in s['openai']), default=0)}")
    print(f"   billable CardSight/TheCardAPI requests per scan: max {max(b)} (no provider 429s simulated)")
    print(f"   upper-bound OpenAI cost per scan (all attempts billed, full max_tokens): max ${max(cost):.4f}")
    print(f"   OpenAI client options seen by the fake: {d['openaiClientOptions']}")
