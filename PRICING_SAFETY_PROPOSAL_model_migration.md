# Scanner AI Model Migration — Test Plan (PROPOSED, nothing run)

Prepared 2026-11-29 ~19:45 ET by Claude (builder). Requested by Gary (19:34 ET) on ChatGPT's recommendation: a **test plan only** covering real cards, numbered parallels, tricky items, photo handling, response completeness and estimated costs, with expected results and pass/fail criteria. **No paid API call, no model swap, no production change.**
Named `PRICING_SAFETY_PROPOSAL_*` only so the existing deploy rule keeps it off the live site.
Status: PROPOSED. Every phase below needs Gary's separate approval before it starts.

## 0. Why (facts checked read-only 2026-11-29; to be independently re-verified, as ChatGPT asked)
- **VERIFIED (OpenAI deprecations page):** GPT-4o (`gpt-4o-2024-08-06`, `gpt-4o-2024-11-20`) and GPT-4o mini (`gpt-4o-mini-2024-07-18`) shut down **Jan 14, 2027**. Notice was Oct 14, 2026. OpenAI's recommended replacement for both is `gpt-6-luna`.
- **VERIFIED (OpenAI model page):** `gpt-6-luna` takes text and image input, supports structured outputs, and works with Chat Completions. It's a reasoning model; the default effort is medium. Price: $0.10 input, $0.50 output per 1M tokens.
- **VERIFIED (code @ `eb5a31e`):** the scanner picks models from two settings in 12 places in `api/scan.js`:
  - `OPENAI_VISION_MODEL` (default `gpt-4o-mini`, the "fast" reader);
  - `OPENAI_TIEBREAK_MODEL` (default `gpt-4o`, the "strong" reader).

  Used for: main reading, combined check, strong check, parallel tiebreaks, serial close-up reads 1–3 and copyright close-up. No other logic depends on the model names.
- **NOT verified:** whether the `gpt-4o` and `gpt-4o-mini` aliases the scanner uses stop on the same day; how `gpt-6-luna` sizes and counts images; whether it accepts `max_tokens`; how its reasoning tokens interact with the scanner's small answer limits; and its accuracy on cards.

## 1. Ground rules
1. **Accuracy first.** The new model is adopted only if it is **at least as safe and as accurate** as today's pair, on the same photos.
2. Production stays on today's models until a separate approval. The switch is one setting change per model, so going back is a setting change too, but only until Jan 14, 2027.
3. Paid testing happens only on TEST, behind the OpenAI guard (counter, kill switch, caps), with a stated spending cap.
4. Card photos are Gary's. They stay private, as the existing benchmark fixture says ("not published to GitHub"). Only labels and results are committed.

## 2. A design question to settle first: two different readers
Today the scanner's "two confirmations" for some fields come from **two different models** (fast = gpt-4o-mini, strong = gpt-4o) agreeing. If both settings become `gpt-6-luna`, those become two looks from **the same model**. They're less independent, which ties directly to ChatGPT's earlier review point (a) on `e815dfc`.
Options to compare in the tests:
- **M1:** both readers on `gpt-6-luna`, perhaps at different reasoning efforts.
- **M2:** `gpt-6-luna` as the fast reader and a second, different current model as the strong reader. Candidates need research; none are verified yet.

Recommendation: test M1 and M2 and decide on evidence. Count M1's agreement as weaker evidence unless the tests show otherwise.

## 3. Phase A — offline (no cost; approval to change test-branch code only)
| Step | Work | Expected result | Pass / fail |
|---|---|---|---|
| A1 | One model registry: an allowlist of model IDs per reader, an explicit `reasoning_effort` per call type, and the correct token-limit parameter per model. Defaults stay `gpt-4o-mini` / `gpt-4o` | Same behaviour as today with defaults; an unknown model is refused before sending | All existing tests pass unchanged (offline 65/65, scan-log 6/6, pathways 24/24); an unknown-model test passes |
| A2 | Fake OpenAI modes for the new model: the token-parameter name, reasoning effort present, and "reasoning used up the whole budget → empty answer" | The scanner treats an empty or truncated answer as **no reading** and never as a confident one | 0 pathway tests where an empty answer leads to verified, priced or approved |
| A3 | Rerun all 24 pathway scenarios with the model settings switched (fakes give the same answers) | Identical decisions; proves no hidden dependence on model names | Identical pricing decisions and reasons in 24/24 |
| A4 | **Repair `test/replay.mjs`.** It currently crashes on the first saved reading (`Cannot read properties of null (reading 'parallels')`, found 19:40 ET). It isn't in CI, so it went unnoticed. Then add it to CI | All 15 saved live readings (`test/fixtures/*_shadow.json`) replay offline | 15/15 replay without errors; outputs recorded as a baseline |
| A5 | Remeasure OpenAI requests per scan, including the paths the harness missed (serial close-up, copyright close-up) | A true maximum per scan | Every call type exercised at least once; the cap is set to that maximum plus room for one retried request |
| A6 | Update the OpenAI guard for the new model: the allowlist, token caps, and the cost formula for patch-based images once OpenAI documents them | Guard limits match the new model | Guard tests pass with the new values |

## 4. Phase B — real-card accuracy run (PAID; separate approval; TEST only; hard spending cap)
### 4.1 Card set (target 30 cards; Gary picks and labels them; photos private)
| Group | Cards | What it checks |
|---|---|---|
| Base rookies | 4 | Plain identity: player, year, set, card number |
| **Numbered parallels** | 6: /5, /10, /25, /50, /99, /250, mixing front foil stamps and back serials | Exact serial read (e.g. `157/250`), print run matches the catalog parallel |
| **Unnumbered colour lookalikes** | 4, incl. the labelled Mason Graham Optic Preview **Red Pandora** (`tools/accuracy/fixtures/`) | Parallel not guessed from colour alone; "PRIZM" finish marking not read as a product |
| Autographs | 3 (on-card and sticker) | Autograph flag; no confusion with printed signatures |
| Memorabilia / patch | 2 | Patch vs jersey swatch wording |
| **Tricky numbers and text** | 3 (e.g. BCP-1 vs BCP-11, RA-ITS style codes) | No near-miss card numbers accepted |
| Copyright / year conflicts | 2 | The year contradiction is caught |
| **Photo handling** | 4 shots of cards already in the set: in a one-touch magnetic holder, in a top loader with glare, at an angle, and the card filling about 40% of the frame | Holder glare and small-in-frame serials; ties to the 768 px finding |
| Missing back photo | 2 | Correctly lower confidence, no false verification |

Ground truth: one owner-confirmed label file per card, in the same format as `mason-graham-red-pandora.json`.

### 4.2 Runs
Each card is run **3 times**, on the same photos, with:
- **(O)** today's pair: gpt-4o-mini + gpt-4o;
- **(M1)** and **(M2)** from section 2.

Pricing stays off throughout; only identification is tested.

### 4.3 Pass / fail criteria (the new option must meet ALL of these)
| # | Measure | Pass |
|---|---|---|
| P1 | **False verification:** scan says "verified" but any identity field is wrong | **0 for the new option** (hard fail if above 0) |
| P2 | Wrong serial or print run accepted as confirmed | **0** (hard fail) |
| P3 | Wrong parallel accepted as confirmed (incl. a colour-only guess) | **0** (hard fail) |
| P4 | Correct-and-verified rate, all cards | New option at or above today's pair |
| P5 | Exact-match rate per field (player, year, set, card number, parallel, serial, autograph) | New option at or above today's pair on every field; any field lower is reviewed one by one |
| P6 | "Needs review" rate (honest unsure) | No more than today's + 10 percentage points |
| P7 | **Response completeness:** every answer parses against its schema; no empty, truncated or refused answers | 100% complete; any empty answer caused by reasoning tokens = fail until the settings are fixed |
| P8 | Consistency across the 3 runs | Same verified or not-verified decision in at least 90% of cards |
| P9 | Speed | Median scan time no worse than today's × 1.5 (measured, not assumed) |
| P10 | Cost | Measured cost per scan (from the API's reported usage) within the estimate below; total run inside the cap |

**Expected results (hypothesis, not a promise):** the new model should match on clear base cards. The real risk areas are small serials, colour lookalikes and holder glare. If it falls short there, the plan is to adjust prompts or settings and retest. Switching anyway isn't an option.

### 4.4 Estimated cost of Phase B (upper bounds; for approval)
- **Today's pair (O):** measured upper bound about **$0.039 per scan**, or $0.12 if every request needed 2 retries. Prices verified on OpenAI's page. 30 cards × 3 runs = 90 scans, so **about $3.50 (up to $10.50)**.
- **New model (M1/M2):** image token rules for `gpt-6-luna` aren't published in what was read, so this is an **assumption**. If it counts images like the documented `gpt-5.6-luna` (high detail: at most 2,500 32-px patches × 1.2), that's about 3,000 tokens per photo, roughly $0.0003. A scan's 6 requests come to about **$0.01 or less** at the listed $0.10 / $0.50, not counting its reasoning tokens. So 90 scans per option is **about $1–3**.
- **Proposed hard cap for the whole of Phase B: $15**, set in the OpenAI guard and, if the account allows, as an OpenAI project budget. Gary approves the actual figure.

## 5. Phase C — switch (each step separately approved)
1. TEST branch preview: set both model settings to the chosen option and run the smoke set (10 cards).
2. Production: change the same settings with Gary's approval, **at least one week before Jan 14, 2027**. Watch the first day's scans.
3. Rollback: put the previous model settings back. This works only until Jan 14, 2027; after that the only fallback is another current model, so pick and test a fallback in Phase B too.

## 6. Suggested timeline (suggestion only)
- Phase A by about Dec 7.
- Phase B by about Dec 21.
- Production switch by about Jan 4, which leaves a 10-day buffer before the shutdown.

## 7. Open items
- Independently re-verify both shutdown dates and the alias behaviour (ChatGPT's request).
- Research a second, different current model for option M2.
- OpenAI's image sizing and counting for `gpt-6-luna`.
- Whether `max_tokens` or `max_completion_tokens` applies.
- Gary supplies the 30 card photos and labels.
