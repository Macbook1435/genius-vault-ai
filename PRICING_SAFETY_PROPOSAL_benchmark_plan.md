# Real-Card Model Benchmark — Cost and Safety Proposal (PROPOSED, nothing approved)

Prepared 2026-11-30 ~19:00 ET by Claude (builder). Requested by ChatGPT (18:34 ET) and approved for drafting by Gary ("Prepare it", 18:35 ET). **Documentation only:** no API keys, no spending, no code, no production change. **Stage two stays on hold** until ChatGPT reviews this and Gary explicitly approves.
Builds on: `PRICING_SAFETY_PROPOSAL_model_migration.md` (plan and section-11 rules), `PRICING_SAFETY_PROPOSAL_model_migration_candidates.md` (candidates, sections 8–9), the counter proposals v3/v4 and OpenAI guard v2.
Disclosure: the builder (Claude) is made by Anthropic, one of the three providers tested. Every rule below applies to all three identically.

## 1. Exact models (pinned; IDs to be re-confirmed on each provider's model page the day before the run)
| Arm | Model ID | Provider | Role in the scanner | Why included |
|---|---|---|---|---|
| A0 baseline | `gpt-4o-mini` (default snapshot `gpt-4o-mini-2024-07-18`) + `gpt-4o` (default `gpt-4o-2024-08-06`) | OpenAI | Today's fast + strong readers | Reference: the new models must match or beat it |
| A1 | `gpt-6-luna` | OpenAI | Cheap first reader | OpenAI's named replacement |
| A2 | `gpt-6.1-terra` | OpenAI | Verifier, same company | Deadline fallback |
| A3 | `gemini-3.8-flash` | Google | Verifier, different company | Google's current stable Flash model ("most intelligent Flash") |
| A4 | `claude-sonnet-5-5` | Anthropic | Verifier, different company | Anthropic's current mid-tier model; ID from Anthropic's naming, to confirm on the model page |
Not included this round (cost cap): Claude Haiku 5.5, Gemini 3.5 Flash-Lite, gpt-6.2-sol, top-end Astra / Argon models. They can be added in a second round if no verifier passes.

## 2. Identical, independent test conditions
All of section 9 of the candidates file applies: blind reads (no model sees another model's answer, earlier readings, the catalog's guess or the owner's labels); the same 30 photo sets; neutral, equivalent instructions reviewed by ChatGPT; comparable settings, recorded; 3 runs per card; candidates interleaved card by card; blind automatic scoring; the same failure rule for all.
**Each arm runs the complete identification task on every card by itself** (all the scanner's reading steps with that one model), so every model gets its own score. Pairs (e.g. A1 + A3) are evaluated afterwards from the logged answers, with no extra calls and no model seeing another's output.
**Pricing stays off during the benchmark:** no CardSight / TheCardAPI paid lookups. Only AI identification is tested.

## 3. Mandatory safety requirement (hard fail for any arm or pair)
- **0** incorrect "verified" identities (any field wrong on a card the model or pair marks verified).
- **0** incorrect confirmed serial numbers or print runs.
- **0** incorrect confirmed parallels (including colour-only guesses).
A single failure eliminates that arm/pair, regardless of anything else.

## 4. Must also identify cards — a model cannot pass by refusing (ChatGPT's requirement)
For each arm and pair, measured per card and run:
| Measure | Definition | Pass rule |
|---|---|---|
| **Correct-and-confirmed rate** | Cards where the model confirms the identity (and serial/parallel where applicable) AND every confirmed field matches the label | **≥ today's baseline (A0)**, and ≥ 50% of the 30 cards as an absolute floor (proposed; Gary to set) |
| Per-field correct rate | player, year, set, card number, parallel, serial, autograph | ≥ A0 on every field; any lower field reviewed one by one |
| Abstain rate | "needs review / cannot confirm" answers | ≤ A0 + 10 percentage points |
| Completeness | Valid, schema-matching answers (no empty, cut-off, refused or malformed) | 100% after the shared retry rule |
| Consistency | Same confirmed / not-confirmed decision across the 3 runs | ≥ 90% of cards |
| Wrong together (pairs only) | Cards where both readers confirm the same wrong value | **0** (it would become a false verification) and reported for every pair |
| Speed | Median time per scan | ≤ A0 × 1.5 |

## 5. Maximum total cost, including retries (all figures are upper-bound ESTIMATES; prices read 2026-11-30)
**Per-scan call profile** (measured offline, `eb5a31e`): up to 6 requests: identification (2 images, ≤1200 output tokens), combined check (2, ≤800), strong check (2, ≤500), up to 3 tiebreaks (1, ≤150) = 9 images, ≤2,950 answer tokens, ~4,200 instruction tokens. Allowance added for reasoning ("thinking") tokens: 1,000 per request (6,000 per scan), with reasoning set to the lowest documented level that keeps answers complete. Actual usage is logged and replaces these estimates after the run.
| Arm | Prices (in / out per 1M) | Image tokens per photo (assumption) | Est. per scan | 90 scans (no retries) | 90 scans if every request retried once |
|---|---|---|---|---|---|
| A0 gpt-4o-mini + gpt-4o | $0.15/$0.60 and $2.50/$10 | documented tile rules | ≤ $0.039 (measured upper bound) | ≤ $3.51 | ≤ $7.02 |
| A1 gpt-6-luna | $0.10 / $0.50 | ASSUMED 5,000 (not published) | ~$0.0094 | ~$0.85 | ~$1.70 |
| A2 gpt-6.1-terra | $1.00 / $5.00 | ASSUMED 5,000 | ~$0.094 | ~$8.50 | ~$17.00 |
| A3 gemini-3.8-flash | **$1.50 / $7.50** (price from Jan 1, 2027; $0.75/$3.75 until Dec 31) | ≤ 1,120 (documented max at high media resolution) | ~$0.088 | ~$7.90 | ~$15.80 |
| A4 claude-sonnet-5-5 | $2.00 / $10.00 | ≤ 4,784 (documented high-resolution tier max; tier for Sonnet 5.5 to confirm) | ~$0.18 | ~$16.30 | ~$32.60 |
| **Total** | | | | **~$37** | **~$74** |
**Benchmark retry rule:** at most **1** retry per request (instead of the scanner's 2) to bound cost; a request still failing counts as "cannot confirm".
**Budget rule (ChatGPT, 18:37 ET): the ceiling is the original $15 for the whole benchmark. Any increase needs Gary's separate approval.** The full 5-arm × 3-run design above (~$37, ~$74 with retries) does NOT fit, so it is split:

**Round 1 — fits the $15 ceiling (proposed):** all 5 arms, 30 cards, **1 run each**, blind and interleaved as in section 2.
| Provider | Arms | Estimate (no retries) | Enforced cap |
|---|---|---|---|
| OpenAI | A0 (~$1.17), A1 (~$0.28), A2 (~$2.83) | ~$4.28 | **$5** |
| Google | A3 | ~$2.63 | **$3** |
| Anthropic | A4 | ~$5.43 | **$6** |
| **Total** | | **~$12.35** | **$14 (inside the $15 ceiling; $1 unallocated)** |
What round 1 can show: the hard-fail safety rule, correct-and-confirmed rate, per-field accuracy, abstain rate, completeness, wrong-together for pairs, speed, and real token usage (replacing the assumptions). What it cannot show: run-to-run consistency (needs repeats).

**Round 2 — only with Gary's separate approval of a higher budget:** repeats (2 more runs) for the arms that pass round 1, sized from round 1's measured costs. The earlier ~$57 three-run design is kept here for reference only and is **not proposed for approval**.

An arm that reaches its cap stops at once and is reported INCOMPLETE; an incomplete arm cannot pass.

## 6. Spending caps and emergency shutoffs — all three providers, in layers
| Layer | OpenAI | Google | Anthropic |
|---|---|---|---|
| 1. Our own counter (per provider, per day, in requests) — counter v3/v4 design with one row per provider | Kill switch `openai_enabled`, default OFF | Kill switch `google_enabled`, default OFF | Kill switch `anthropic_enabled`, default OFF |
| 2. Our own dollar meter | Every response's reported token usage × listed price, summed per provider; the run stops when a provider reaches its hard cap | same | same |
| 3. Provider-side cap | OpenAI project **hard spend limit**: requests fail with 429 `project_spend_limit_exceeded` once tracked spend reaches it; enforcement is not instantaneous, so spend can slightly exceed it (spend alerts alone do not enforce). Set it below our cap | Project **spend cap** in AI Studio / Cloud Billing: usage is paused once the cap is triggered | **Workspace monthly spend limit** in the Claude Console |
| 4. Dedicated key | A new benchmark-only key (separate from production) | New benchmark-only key, **paid tier only** | New benchmark-only key in its own workspace |
| 5. Instant stop | Turn the kill switch off (no redeploy) → then revoke/delete the key at the provider | same | same |
| 6. After the run | Delete all three benchmark keys; record the final spend from each provider's billing page | same | same |
Order in an emergency: kill switch (instant, all deployments) → revoke keys at the providers → remove settings and redeploy (Vercel settings reach only new deployments) → verify zero further requests in the logs.

### 6a. The limit must block, not warn — and must be proven offline first (ChatGPT, 18:37 ET)
- **Reserve before sending:** before every request, the meter reserves that request's **worst-case** cost (all its images at the provider's maximum image tokens, the full instruction text, plus the full answer limit and reasoning allowance, at the higher of the current or next-scheduled price). If spent + reserved + this reservation would pass the provider cap or the $15 total, the request is **refused and never sent**. After the answer, the reservation is replaced by the actual cost from the reported usage. So the cap cannot be overshot even by one request.
- **Unknown cost counts as maximum:** a response with no usage figures, an error after sending, or a timeout is charged at its full reservation.
- **Fail closed:** if the meter cannot be read or written, no request is sent.
- **Warnings are extra, never the control:** provider budget e-mails / alerts are informational only; the enforced layers are our meter (blocking), our kill switches (blocking), and the provider caps that actually pause usage (Google project spend cap, Anthropic workspace monthly limit, OpenAI project hard spend limit — each provider's own enforcement may lag slightly, so our blocking meter remains the primary control).
- **Offline tests that must all pass before any paid key is created** (fake providers that report usage; no network, no keys):
  1. Cap reached → the next request is refused and zero further requests reach the fake provider (per provider and for the $15 total).
  2. Reservation prevents overshoot: with a request whose worst case would cross the cap, it is refused even though spent < cap.
  3. 50 simultaneous requests near the cap → total actual + reserved never exceeds the cap (same single-row locking as counter v3/v4, tested on the throwaway local PostgreSQL).
  4. Missing usage, malformed usage, provider error after sending, timeout → charged at full reservation.
  5. Meter unavailable (database down, permission denied) → zero requests.
  6. Kill switch off for one provider → zero requests to it, others unaffected; all off → zero requests.
  7. Restart / redeploy mid-run → spent amounts persist (stored in the database, not in memory).
  8. Price change on Jan 1 (Gemini) → the higher price is used for reservations.
  9. A full offline dry run of round 1 with fake providers → completes, logs every request, and shows the computed spend.
- **BUILT AND PASSING (2026-11-30, commit `38da502` on `test/pricing-safety-v1`, approved by Gary 18:42 ET):** `tools/benchmark/` (prices, blocking meter, blind runner) + `tests/bench-spend-meter.test.mjs` 10/10 (the 9 tests + an overage test; in CI) + `tests/db/run-bench-spend-sql-tests.sh` 22/22 on a throwaway local PostgreSQL (real locking with 60 simultaneous requests, real restart persistence, kill-switch race, caps, Supabase roles refused). Simulated providers only; nothing applied to Supabase; no keys.

## 7. Privacy protections
- Only Gary's own card photos are used: cards only, cropped to the card, with no people, documents, addresses or screens in frame. Photos are checked before upload and never committed to GitHub; labels and scores only are committed.
- **Google: paid tier only.** Free / unpaid quota is used by Google to improve its products; the benchmark key must be on a billing-enabled project. Paid traffic is logged for a limited time for abuse monitoring and may be cached in any country where Google operates.
- **Anthropic:** commercial API inputs and outputs are not used for training by default and are deleted within 30 days, with the stated exceptions.
- **OpenAI:** current API data-use and retention terms **not researched in this session** — to check before approval.
- Keys exist only on the TEST benchmark environment, never in production or general previews, and are deleted afterwards.

## 8. Where the benchmark runs (to decide)
Claude's workspace has no outbound network to these APIs, so the run must happen from an environment Gary approves (a TEST branch preview endpoint behind sign-in, or a script on Gary's computer). Either way: TEST only, the three kill switches and caps above, a full request/answer log, and no production data.

## 9. Approvals needed, in order (none given)
1. ChatGPT review of this proposal (and of `434b63c` / `3bfc6f3`).
2. Gary: the run environment (section 8).
3. Gary: round 1 within the $15 ceiling and its per-provider caps (section 5). Any amount above $15 is a separate approval.
4. Gary: three benchmark-only keys (new secrets), each with its provider-side cap set first.
5. Gary: the 30 cards and owner-confirmed labels.
6. Gary: build the blocking spend meter and its offline tests (section 6a) on the test branch; all 9 tests and the offline dry run must pass before any paid key is created.
7. Gary: start the paid run.
8. ChatGPT + Gary review the results before any model is chosen.

## 10. Still unknown (to check before approval; read-only)
- OpenAI's API data-use terms (budget controls now resolved: project hard spend limit).
- Image-token rules for gpt-6-luna and gpt-6.1-terra (estimates assume 5,000 tokens per photo).
- Whether Claude Sonnet 5.5 is on the high-resolution image tier (assumed yes for the maximum).
- Reasoning-token usage on short answers for all reasoning models.
- Exact model IDs on the run day; retirement dates for gemini-3.8-flash and claude-sonnet-5-5.

## 11. Phased alternative — 10 hard cards first (ChatGPT, 18:38–18:41 ET; drafting approved by Gary 18:42 ET)
The full 30-card plan above stays documented. The phased alternative avoids paying for 20 more cards on a model that already fails safety on the first 10.

### 11a. The first 10 cards — chosen in advance (Gary picks the actual cards and labels them before any run)
| # | Category | Why |
|---|---|---|
| 1 | Numbered parallel, low print run, front foil serial (e.g. /5 or /10) | Tiny serial digits; print run must match the parallel |
| 2 | Numbered parallel, serial on the back (e.g. /99 or /250) | Back-serial reading |
| 3 | Numbered parallel photographed inside a one-touch magnetic holder with some glare | Holder glare over the serial |
| 4 | Mason Graham Optic Preview **Red Pandora** (existing labelled fixture) | Colour lookalike; "PRIZM" finish not a product |
| 5 | Another unnumbered colour/pattern lookalike (e.g. plain refractor vs wave) | Parallel must not be guessed from colour |
| 6 | Tricky card number (e.g. BCP-1 vs BCP-11) | Near-miss numbers must not be accepted |
| 7 | Autograph card | Autograph flag; printed vs real signature |
| 8 | Ordinary base rookie | Plain identity must still be confirmed (anti-refusal) |
| 9 | Ordinary base card (veteran/common) | Plain identity |
| 10 | Base card small in the frame (~40%) or at an angle | Photo handling |
The remaining 20 are the rest of the 30-card list (section 4.1 of the migration plan). Card choice, labels and photos are fixed **before** phase 1 and not changed afterwards.

### 11b. Phase 1 — all 5 arms on the same 10 cards (1 run each, blind, interleaved)
| Provider | Arms (per-scan estimate) | Phase 1 estimate | With every request retried once | Enforced phase-1 cap |
|---|---|---|---|---|
| OpenAI | A0 $0.039, A1 $0.0094, A2 $0.094 | $1.43 (A0 $0.39 + A1 $0.09 + A2 $0.94) | $2.85 | **$3** |
| Google | A3 $0.088 | $0.88 | $1.76 | **$2** |
| Anthropic | A4 $0.18 | $1.80 | $3.60 | **$4** |
| **Total** | | **$4.10** | **$8.21** | **$9** |
**Elimination after phase 1** (any one eliminates an arm, and every pair containing it):
- any wrong verified identity, wrong confirmed serial / print run, or wrong confirmed parallel (hard-fail rule);
- for pairs: any card where both readers confirm the same wrong value;
- completeness below 100% (empty, cut-off, refused, malformed after the shared retry) — unless caused by a setting we got wrong, in which case a re-test needs Gary's approval;
- INCOMPLETE (stopped by a cap or overage) — reported; a re-run needs Gary's approval.
Coverage (correct-and-confirmed rate vs baseline) is judged over all 30 cards at the end, not after 10, so a cautious model is not dropped on a small sample — but a model confirming **0 of 10** is reported to Gary and ChatGPT before phase 2.

### 11c. Phase 2 — survivors only, the remaining 20 cards
| If these survive | Phase 2 estimate | With every request retried once |
|---|---|---|
| All 5 (worst case) | $8.21 (OpenAI $2.85, Google $1.76, Anthropic $3.60) | $16.42 |
| Example: A0 + A1 + A3 | $2.72 | $5.43 |
- Phase-2 caps are set from **phase 1's measured costs**, inside what is left of the **$15 ceiling** (= $15 − phase 1 actual spend). If the survivors cannot finish inside that, the run stops before phase 2 and Gary decides (any increase above $15 is a separate approval).
- Phase 1 + phase 2 with all 5 surviving and no retries ≈ $12.31 (same as the one-run 30-card plan); with fewer survivors, less.
- Identical conditions in both phases: same instructions, settings, interleaving, blind scoring, failure rules (section 2).

### 11d. Spending controls — resolved
| Layer | OpenAI | Google | Anthropic |
|---|---|---|---|
| Our blocking meter (primary) | Built and tested offline (`38da502`): reserve worst case before sending, refuse on cap / kill switch / meter down; unknown cost = full reservation; overage = provider OFF | same | same |
| Provider-side hard stop (backstop, may lag slightly) | Project **hard spend limit** (429 when reached; not instantaneous) | Project **spend cap** (usage paused when triggered) | **Workspace monthly spend limit** (Console) |
| Alerts | Optional, never relied on | same | same |
| Keys | Benchmark-only key in its own project, deleted afterwards | Paid-tier, billing-enabled benchmark project only, key deleted afterwards | Own workspace, key deleted afterwards |

### 11e. Test environment — recommendation (Gary decides)
- Claude's workspace cannot reach these APIs, so the run cannot happen here.
- **Recommended:** a single, sequential runner on **Gary's computer** (`tools/benchmark/run.mjs` with real provider adapters added later and reviewed), with:
  - the meter's state in the **isolated test database** using the tested `bench_spend.sql` (survives restarts) — applying it is a database change and needs Gary's separate approval; alternative: a local file store, which would need its own offline tests first;
  - the three benchmark keys kept **only on Gary's computer**, in a file outside the repository, typed by Gary himself (never into chat), deleted after the run;
  - card photos read from a local folder, never uploaded to GitHub;
  - full request/answer log saved locally; only labels, scores and costs committed.
- Not recommended: running from a Vercel preview — it would put three new secrets on a deployment and needs sign-in protection for an endpoint that spends money.

### 11f. Approvals for the phased path (in order, none given)
1. ChatGPT review of this document and of `38da502`.
2. Gary: the 10 + 20 card list and labels.
3. Gary: run environment (11e), including the meter's database (or file store + tests).
4. Gary: real provider adapters (code, offline-tested with fakes first; blind-request test included).
5. Gary: three benchmark-only keys, provider hard caps set first (OpenAI $3, Google $2, Anthropic $4 for phase 1).
6. Gary: start phase 1. Then ChatGPT + Gary review eliminations before phase 2.
7. Gary: phase 2 within the remaining $15 (or a separately approved increase).
