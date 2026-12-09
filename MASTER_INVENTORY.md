# Genius Vault AI — Master Inventory of Repositories and Work

Created: 2026-11-29 (16:40 ET); updated 17:25 ET with the status board (section 0), 18:25 ET with the stage 2b recheck, 18:30 ET with the daily counter proposal, 18:40 ET with its v2, 18:55 ET with v3 and the OpenAI guard, 19:00 ET with counter v4, OpenAI guard v2 and the default-grants investigation, 19:45 ET with offline test results; 16:50 ET with the component inventory (section 8) and permanent security checklist (section 9). Builder: Claude. Reviewer: ChatGPT. Final decision maker: Gary (owner).
Source of truth: this file on GitHub branch `test/pricing-gate`. A backup copy is also kept in the chat.
Method: read-only inspection of GitHub (branches, commits, pull requests, CI checks), Vercel and Supabase metadata, and `AI_HANDOFF.md`. No code, configuration, database or production changes were made to build it.

Labels used: **VERIFIED** = checked directly (command output, CI result, read-back or owner's browser check). **UNVERIFIED** = stated in a commit, doc or handoff but not re-checked here. **CLAIM** = taken from the text of a branch's own docs.

## Standing rules (from the owner)
- Nothing we research, build or change gets lost. Every session ends with findings, changes and test results recorded here or in `AI_HANDOFF.md`, committed with Gary's approval; if a commit is held back, the full file is sent to Gary.
- TEST only unless Gary explicitly approves a production change. No paid API calls without approval. No merging to `main` (which deploys production) without approval.
- Never guess card identity, prices, configuration or test results. Verified-only pricing.
- Accuracy first, reliability second, speed third.

---

## 0. Status board (keep current; one line per work item)

Stages: **PROPOSED** (written down, not built) → **IMPLEMENTED** (code committed on a TEST branch) → **TESTED** (CI and/or runtime checks passed, evidence linked) → **INDEPENDENTLY VERIFIED** (checked by ChatGPT or Gary, not only by the builder). Talking about a fix is not completing it.

| Work item | Stage | Evidence | Remaining problems | Exact next step |
|---|---|---|---|---|
| TEST dry-run scanner (`test/pricing-gate`) | INDEPENDENTLY VERIFIED | CI 46220181144; Gary's signed-in dry run 2026-11-29 01:22 ET; ChatGPT reviewed checks 1–2 | Dry run writes no per-scan log line | None |
| Production security lockdown (#38: generate/server.js removed, internal files hidden, price lookups blocked) | INDEPENDENTLY VERIFIED | CI on `b311e74`; Gary's live checks incl. private-window 404s 02:28 ET; PR #38 comments | Old branches still contain the removed files | Enforce via security checklist tests (pricing proposal item 9) |
| Paid keys Production-only; general previews on isolated DB with no admin key | TESTED | Settings read-back 02:54 and 03:00 ET; new-branch preview signed-out checks; Supabase auth logs show requests reached `wmnrbbht…` | Signed-in checks on a new preview not finished (TEST password); old previews keep old keys | Gary changes TEST password in Supabase; finish signed-in checks |
| OpenAI / CardSight usage audit | INDEPENDENTLY VERIFIED | Gary's dashboard screenshots and account check (02:35–02:49 ET) | Which OpenAI key made the Nov 23–24 spike not checked | Optional |
| Master inventory + security checklist | TESTED (documented, CI green on `ca09548`) | `MASTER_INVENTORY.md` | Checklist mostly manual; tests pending | Pricing proposal item 9 |
| Pricing safety v3, stage 1: pure safety modules + tests (`d6efb02`) | IMPLEMENTED + TESTED (CI 46319965741) | module 13/13, offline 64/64 | Not independently verified | ChatGPT review |
| Pricing safety v3, stage 2a: gate wired into `api/scan.js`; `/api/parallel-comps` retired (410); pickers reference-only (`8927f55`) | IMPLEMENTED + TESTED (CI 46320742626) | module 13/13 (scanner loads with real deps), offline 65/65, both Chromium tests PASS; Vercel preview success | Scan-handler pathway matrix (v3 cases 1–20, 25–32) not yet written; daily ceiling fails closed (no paid pricing on this branch) until an atomic DB store is approved; not independently verified | Stage 2b: handler-level scan tests with stubbed vision/catalog modules (Node test module mocks) |
| Pricing safety v3, stage 2b: handler-level scan pathway tests (24) + 3 fixes they found (`e815dfc`) | IMPLEMENTED + TESTED (CI 46321788764) | module 13/13, offline 65/65, scan pathways 24/24, all Chromium tests PASS. Recheck 2026-11-29 18:20 ET in a new chat (VERIFIED locally): `e815dfc` is the branch tip, `main` still `b311e74`; offline 65/65 + scan-log 6/6, scan pathways 24/24, syntax checks OK; module-load (2) and Chromium (2) tests not re-run locally (packages/browser not installable), CI result not re-opened | Open for ChatGPT review: (a) numbered-parallel "two confirmations" (field status + parallel status) both come from the same v2 checklist step, where two AI tiebreak looks agree — not independent sources; (b) one CardSight sold lookup = 1 per-scan cap unit but up to ~8 HTTP calls (3 periods x tagged + all-variants pulls, + 2 title searches); (c) a subset listed with no parallels (`none_listed`) is not accepted as base proof (conservative). Paid pricing still fails closed (no atomic daily store). Not independently verified | ChatGPT review of 2b; then Gary decides on the atomic DB counter (separate approval) |
| Serial close-up loophole (`2bcbc81` on `test/pricing-safety-v1`) | FIXED offline; **passes ChatGPT's code-change review (2026-11-30)** — ChatGPT did not run the tests, so not marked verified | Reproduced: two gpt-4o close-up reads confirmed a serial and priced the card; now the extra read uses the smaller model; 3 new tests + code check, 4 fail on `b3911dd`; all suites pass (model safety 20/20) | Side effect (fail-safe, agreed by ChatGPT): unreadable close-up by the smaller model → serial unconfirmed → not priced. Stage two on hold until Gary and ChatGPT both sign off | Next: retirement date (re-verified by Claude 2026-11-30; ChatGPT to verify) and replacement research |
| Stage one: model migration Phase A, offline (`b3911dd` on `test/pricing-safety-v1`) | DONE offline (Gary 22:42/22:43 ET) — not independently verified | Replay fix + 18 replay tests; model allow-list (gpt-4o-mini, gpt-4o only); same-model rule; empty/cut-off answer tests; 7 new tests fail on old code; all suites pass (offline 27, pathways 24, replay 18, model safety 17, SQL 53, …) | **SAFETY BUG fixed on test branch:** empty detail check made a numbered /5 card price as a confirmed base card ($10/$14). **Production has the subset crash** (silent fallback to v1) — not changed. Same-model pairs still in existing design (main+combined, close-up reads 2+3); harness can't reach serial/copyright close-up paths | ChatGPT review; Gary decides production follow-up (separate approval) |
| **Spend meter on isolated test DB** (migration `gv_bench_spend`, from `0df7fe7`) | **APPLIED 2026-11-30 19:33 ET, all switches OFF** (Gary 19:18/19:31 ET) — VERIFIED read-only | Caps OpenAI $3 / Google $2 / Anthropic $4 / total $15; spent/reserved/overage 0; RLS on, no policies, owner-only grants, Supabase roles and PUBLIC refused; reserve → `disabled` | **Must-fix before any runner login:** `gv_bench_settle` lacks input validation (negative actual could lower spend) — **v2 fix `8ef9a80` reviewed by ChatGPT and APPLIED to the isolated test DB 2026-11-30 19:45 ET (migration `gv_bench_spend_v2_settle_fix`); pre- and post-checks matched: caps unchanged, nothing reserved, all switches OFF, no role can reach the meter.** Restricted login `gv_bench_runner` created 2026-11-30 19:50 ET **with no password** (cannot sign in); attributes and function grants match the plan. Security tests 2026-11-30 19:55 ET: SELECT denied on every table and view outside the catalogs (incl. both stats views, 24 scanner/customer tables, meter, auth, storage, vault); all 13 unauthorized operations denied or impossible; meter functions refuse with switches OFF. One harness-only mismatch (`set role postgres` passes as the admin session; runner can become no role). Temporary permission removed and verified. Password set by Gary 2026-11-30 ~20:20 ET (private; never in chat or the repo). **Real sign-in SUCCEEDED and all 4 checks PASSED 2026-12-03 10:53 ET.** Runner ↔ real meter + Mac shortcut + database label check committed `68e2b1c` (ChatGPT-reviewed V3; 2 ChatGPT findings fixed: setup temp-file permissions, no database check). **Label APPLIED to isolated test DB 12:45 ET** (`gv_bench_spend_v3_environment_label`), verified read-only. No keys or spending; all switches OFF **Mac shortcut installed; `gvcheck` 5/5 PASS 12:50 ET.** Phase-1 cards: 11 photographed; answer key locked 19:24 ET (`benchmark/phase1/`; photos kept off GitHub)  Benchmark real-run parts (question, 3 provider connections, scoring, start command) built OFFLINE `95fd482`; ChatGPT's review findings fixed offline in `0e067d7` (27/27; DB store 25/25), **pending ChatGPT re-review**. | All serials confirmed by Gary (19:26 ET). ChatGPT: review `GV-REVIEW-PACKAGE-BENCH-PARTS-FIXES.txt`; Gary: name the 10 phase-1 cards; keys and switch-on need separate approval; stage two on hold |
| Benchmark spend meter + 9 offline tests (`38da502`, overage fix `0df7fe7` on `test/pricing-safety-v1`) | BUILT, tested offline; ChatGPT found an overage gap in `38da502` → FIXED in `0df7fe7` (overage charged in full, ALL providers stop) — **ChatGPT code review passed 2026-11-30** (tests not run by ChatGPT); limitation: in-flight requests can still be charged, so $15 is not absolute. DB setup + rollback plan PROPOSED in `database/BENCHMARK_SPEND_METER_SETUP_AND_ROLLBACK.md` (ChatGPT review of `f1349c5`: 3 clarifications, now addressed; read-only pre-checks DONE 2026-11-30 19:12 ET — right target, no collisions, PUBLIC reaches no scanner/customer data; nothing applied) | JS 11/11 (in CI) + SQL 26/26 on throwaway local PostgreSQL; simulated providers only; no keys; nothing applied to Supabase | Real provider adapters not built; meter's real store needs a DB (or file) decision | ChatGPT review |
| Real-card benchmark cost & safety plan (`PRICING_SAFETY_PROPOSAL_benchmark_plan.md`) | PROPOSED (documentation only; Gary 18:35 ET) — nothing approved, stage two on hold | 5 arms (today's pair, gpt-6-luna, gpt-6.1-terra, gemini-3.8-flash, claude-sonnet-5-5), blind, 30 cards × 3; hard-fail 0 wrong verified/serial/parallel; anti-refusal correct-and-confirmed ≥ baseline; budget ceiling **$15** (ChatGPT 18:37 ET; increase = separate Gary approval): Round 1 = 5 arms × 30 cards × 1 run, est. ~$12.35, enforced caps OpenAI $5 / Google $3 / Anthropic $6; limit must block (reserve worst case before sending) — built and passing in `38da502`; phased alternative (section 11): 10 hard cards × 5 arms est. $4.10, caps $3/$2/$4, survivors on 20 more within $15; OpenAI hard spend limit confirmed; run on Gary's computer recommended | Unresearched: OpenAI budget controls and data terms; gpt-6 image rules (assumed); run environment undecided | ChatGPT review; Gary's approvals in section 9 |
| Replacement model research (`PRICING_SAFETY_PROPOSAL_model_migration_candidates.md`) | RESEARCH ONLY (Gary 18:27 ET), nothing chosen | Official pages: GPT-6 line has no deprecation entries; gpt-6-luna $0.10/$0.50, gpt-6.1-terra $1/$5 (visual reasoning); Gemini Flash family and Claude Haiku/Sonnet 5.5 take images | Real-card accuracy UNVERIFIED for all (file sections 6a capabilities / 6b costs / 6c accuracy kept separate; section 7 lists every rejected or set-aside model and why); other companies' retirement dates and image rules not checked; a different company needs a new key (approval). Builder is made by Anthropic (disclosed) | ChatGPT cross-check; Gary picks options for the benchmark (stage two, on hold) |
| **OpenAI model retirement** (scanner uses `gpt-4o-mini` and `gpt-4o`) | CONFIRMED (19:25 ET), **re-verified 2026-11-30 18:25 ET**; migration TEST PLAN PROPOSED, nothing run | Both shut down **Jan 14, 2027**; replacement `gpt-6-luna` (takes images, Chat Completions, $0.10 / $0.50); plan in `PRICING_SAFETY_PROPOSAL_model_migration.md`; criteria in section 11 | Unverified: real-card accuracy, image sizing, `max_tokens`, reasoning vs small token caps, aliases (model pages: both 'Deprecated', default snapshots = the ones shutting down; strong inference the aliases stop too); same-model double reads weaken the two-confirmation rule; `test/replay.mjs` crashes (not in CI) | ChatGPT + Gary review the plan; then Phase A (offline) approval |
| **2026-12-08: TLS verify-full + card/variant identity + gpt-6-luna prepared** (`a4fd41a` on `test/pricing-safety-v1`) | COMMITTED to TEST (Gary 12:15 ET); NOT independently reviewed | Reconciles Gary's `221eb46`/`3b0fdf6`; meter 30/30 on real TLS, Mac setup 10/10, benchmark 32/32, model safety 24/24, replay 18/18, pathways 24/24; GPT-4o shutdown Jan 14 2027 re-verified today | gpt-6-luna OFF (needs OPENAI_REASONING_EFFORT none/low; accuracy untested); Mac gvcheck with Supabase CA not yet run; only cards 01 and 03 checkable; production `b311e74` still has the subset crash | Mac certificate check; ChatGPT review of both packages; production crash decision; key gaps; paid benchmark (approval) |
| **2026-12-08: Spending guard** (`143f1e9` on `test/pricing-safety-v1`) | COMMITTED + PUSHED to TEST (ChatGPT recommended; Gary 20:21/20:23 ET) | Per-scan + daily caps on every OpenAI/CardSight/TheCardAPI attempt incl. retries; fail closed; spend-guard 14/14; certificate check PASSED 5/5 (12:34); production model settings unset → gpt-4o defaults | No counter connected → every scan "Scanning is paused"; needs 5 separate approvals (TEST SQL, restricted login, `pg` package + adapter, branch setting, limits + switches); CardSight billing unverified | Gary: counter setup approvals; gpt-6-luna comparison (paid, approval); combined release go/no-go; Koollick's Vault scanner design |
| Offline testing of spending safeguards (`eb5a31e` on `test/pricing-safety-v1`, tests only) | TESTED offline (Gary 18:59 ET) — not independently verified | Counter SQL on throwaway local PostgreSQL 16: 53/53 PASS (permissions incl. PUBLIC, shared 20 cap and 60 cap under 50/100 simultaneous takes, table limits, role limits, kill switch lock + live race 0 granted after off, corrected rollback); OpenAI fake: max 6 requests/scan, 3 attempts max with 429s, max_tokens on all; billable: 12 per priced scan, 1 per plain scan; resize 2048 px changes nothing the model sees (9/9), ~78% smaller uploads; upper-bound cost ≈ $0.039/scan ($0.12 with all retries); offline 65/65 + 6/6 + pathways 24/24 | Found: v2 rollback `drop role` fails (corrected order tested); v4's claim about `has_function_privilege('public')` was wrong (it works); partial-pricing must be discarded if a unit is refused mid-lookup; unmeasured OpenAI paths (serial photo, copyright close-up); prices from third-party listings, official page not re-read; local PG16 vs Supabase PG17; Tesseract proxy and synthetic photos only | ChatGPT review; Gary decides OpenAI daily limit (provisional) and next tests |
| Pricing safety: daily spending counter (v1 `0537307`, v2 `9a46f56`, v3 `d9ce243`; v4 `PRICING_SAFETY_PROPOSAL_daily_counter_v4.md`) | PROPOSED v4 (documentation only; Gary 18:52/18:53 ET). v4 corrects only the PUBLIC permission check (aclexplode, grantee 0) | Proposal files; read-only code and catalog checks | Not implemented; paid access disabled; permissions proof defined, not run (needs migration approval). Unverified: pooler support for a custom login role | ChatGPT review; then offline testing (no spending), then Gary's separate approvals |
| Spending safety: OpenAI guard (v1 `d9ce243`; v2 `PRICING_SAFETY_PROPOSAL_openai_guard_v2.md`) | PROPOSED v2 (documentation only; Gary 18:52/18:53 ET) | Read-only code check: single send point `askVision()`; max_tokens 1200/800/500/180/160/150/100; uploads up to 25 MB sent un-resized at `detail: high` | Not implemented. Daily limit PROVISIONAL/unset until offline measurement. Unverified: library default retries, per-scan maximum, real token use, prices, account limits, whether TEST has an OpenAI key | ChatGPT review; then offline measurement + resize-accuracy check (approval) |
| Security investigation: Supabase default grants (`database/SECURITY_INVESTIGATION_default_grants.md`) | OPEN (documented; nothing changed) | Read-only SELECTs on isolated test DB 18:50/18:58 ET | RLS is the only layer for anon/authenticated on 17 zero-policy tables incl. `gv_api_usage`; service_role bypasses RLS; `rls_auto_enable` PUBLIC-executable (event trigger, expected harmless, to confirm); production not inspected | ChatGPT review; Gary decides on the read-only checks (§3); any remediation is a separate DB approval |
| Pricing safety v3 design | PROPOSED → approved for TEST implementation (Gary 17:46 ET, on ChatGPT's recommendation with 3 safeguards) | `PRICING_SAFETY_PROPOSAL_v3.md`; ChatGPT review of `b45247e` | Safeguards: atomic spend counters, exact card+parallel per sold record, production pricing stays blocked | Stage 2 |
| Chrome "Dangerous" flag on temporary preview | PROPOSED (investigation) | Gary's screenshot; live site not flagged | Cause unconfirmed | Do not use that preview; decide later whether to delete it |
| Proposal files excluded from deploys (`PRICING_SAFETY_PROPOSAL*.md` in `.vercelignore`) + test | TESTED | Commit `0add92d`: CI run 46318737480 success (module 21/21, offline 42/42 incl. the new test); preview `dpl_H3bZHW9WhCzHm69rWnhA9bYeo9DT` build log removed `PRICING_SAFETY_PROPOSAL.md`, `_v2.md`, `_v3.md`, `MASTER_INVENTORY.md`, `AI_HANDOFF.md`; local negative check fails when the entry is removed | Not yet independently verified | ChatGPT review; optional browser 404 check on that preview |
| Key rotation for old previews | PROPOSED | Section 7 | Needs a careful plan | Plan after pricing work |
| Forgot-password link | PROPOSED | — | — | After pricing work |
| Scanner speed, then design | PROPOSED | — | Not measured yet | Measure each stage first |

---

## 1. Where everything lives

| Place | What it is | Status |
|---|---|---|
| GitHub `Macbook1435/genius-vault-ai` (public) | Main scanner app: `index.html` web app + Vercel serverless functions in `api/` | 23 branches, 38 pull requests (37 merged, #14 open) — VERIFIED |
| GitHub `Macbook1435/genius-vault-ai-scratch-test` (private) | Isolated copy of the scanner for sandbox audits | 1 branch (`main`), 8 commits, 26 files — VERIFIED |
| Vercel project `genius-vault-ai` (`prj_3nV8NC90Yfwyu7oV0HZQhFHwgTw7`) | Hosts production (`ai.koollicksvault.com`) and every branch preview | Production = `main` @ `b311e74`, deployment `dpl_8pbsR1c7M1kUEr7NpRSUgcbPmpj1` — VERIFIED 2026-11-29 |
| Supabase "Genius Vault Isolated Test" (`wmnrbbhtbezrpcsxmzmx`) | TEST database: auth, entitlements, scan usage, scan log, catalog tables | Healthy; 1 TEST user, 1 unlimited entitlement, 2 usage rows — VERIFIED |
| Supabase "Genuis Vault Test" (`upvklqpoekudqifydmwr`, Oct 11) | Older test database | Not inspected; general previews pointed here until 2026-11-29 03:00 ET (likely, UNVERIFIED) |
| Production database | Connected through the Vercel Supabase integration (Production-only variables) | Not inspected (production off-limits) |
| Paid providers | OpenAI (identification), CardSight (catalog + sold prices), TheCardAPI (second sold-price source), eBay (not configured), Stripe (not configured) | Keys Production-only since 2026-11-29 — VERIFIED |

---

## 2. Production (`main`) — what is live today

VERIFIED from git history and PR list. Everything below is on `main` @ `b311e74`.

### Features (by merged pull request)
- #1 OpenAI card identification with error handling.
- #2 Per-corner photo-quality checks.
- #3, #4, #8 "Phase 6" evidence rules: no confirmed serial numbers, parallels or autographs without real evidence; uncertain rookie/autograph flags cannot pick base products.
- #5 Product-scoped variant reference catalog foundation; #6 searchable checklist coverage with safe release/subset filters; #7 exact release and rookie/autograph subsets linked to parallels.
- #9, #10 Number patch, logo patch and jersey swatch recognition.
- #11 Real-card accuracy benchmark (Mason Graham Red Pandora).
- #15 Fix for the `scan.js` stray `async` crash.
- #16, #17, #23 Switchable per-scan summary log with per-phase timings (`GV_SCAN_DEBUG_LOG`; still set to 1 in Production and Preview, marked "temporary").
- #18 Autograph matching in all-autograph releases (Topps Signature Class).
- #19, #20, #21, #28, #31 Version and parallel picker (several catalog versions, thin sold data flagged, print-run filter, 1/1 labels).
- #22, #25, #33 Sold-price hygiene: die-cut and Refractor sales kept out of base prices; colored-border confirmation.
- #24 Skip the slow serial-photo retry when no serial was seen (speed).
- #26 Every scan and user correction saved to Supabase (`gv_scan_log`).
- #27, #29 Catalog diagnostics; CardSight free-plan daily call counter.
- #30 Patch/relic detection in results and listing drafts.
- #32 Card year read from the product line.
- #34–#37 TheCardAPI as a second sold-price source (key never logged; search widened to player + set).
- #38 (2026-11-29) Security lockdown: `/api/generate` and `server.js` removed; internal files no longer deployed; `/api/parallel-comps` blocked in production unless `GV_PRICE_LOOKUPS=1` (price picker shows "temporarily unavailable").

### Known limits of production
- No sign-in enforcement on the live site (`GV_REQUIRE_SUBSCRIPTION` is set only for previews). "Unlimited plan — coming soon" shown; no sign-in button (owner observation; consistent with enforcement off).
- Price picker disabled until price lookups have sign-in + rate limits and verified-only pricing tests pass.
- CI on `b311e74`: offline, build and deploy all succeeded — VERIFIED.

---

## 3. Branches in `genius-vault-ai`

Ahead/behind counts are against `main` @ `b311e74` (VERIFIED 2026-11-29). Branches merged through a squash PR still show "ahead" commits; their content is already in `main`.

### 3a. Branches with substantial work NOT in `main` (the important ones)

#### `test/visual-audit-guards-20261025` — the most advanced research branch
- 250 commits ahead, 24 behind; 121 files differ. Last commit 2026-11-10. Contains all of `test/fix-async-reference-scan-20261021` (VERIFIED). PR #14 open into that branch, marked "TEST ONLY — do not merge or deploy yet".
- CI on head `6b74acf`: offline, checklist-offline, pure-module-tests all succeeded — VERIFIED.
- Useful components (file list VERIFIED; behaviour CLAIM unless noted):
  - Catalog identification engine: `api/_lib/catalog-lookup.js`, `catalog-identify-candidates.js`, `catalog-choice-shortlist.js`, `catalog-feature-evidence.js`, `catalog-scan-adapter.js`, `catalog-scan-response-review.js`, `catalog-parallel-review.js`, `catalog-optic-subset-candidates.js`, `catalog-optic-subset-resolver.js`, `api/_data/exact-card-references.js`.
  - Pricing safety: `catalog-exact-comps-gate.js`, `lib/verified-sold-comps.mjs`, `scan-response-policy.js`, `scan-audit-advisory.js`.
  - Visual audit guardrails (TypeScript): `lib/verification/visual-audit-guards.ts`, `review-scan-candidate.ts` + tests.
  - OCR and camera: `lib/card-ocr-evidence.mjs`, `checklist-ocr-match.mjs`, `ocr-fallback-router.mjs`, `browser-card-reticle.mjs`, `scan-quality-cache-hints.mjs`, `experiments/card-perspective-warp.py` (OpenCV, not connected).
  - Checklist import pipeline: `api/_lib/catalog-import-*.js`, `api/import/dry-run.js`, `scripts/catalog-import.mjs`, `checklist-dry-run.mjs`, `checklist-stage-validator.mjs`, `lib/checklist-import-validation.mjs`, new checklist `2025-panini-absolute-football`.
  - Bulk/collection import: `cdp-test-import.html`, `scripts/cdp-test-collection-import.mjs`, `prepare-cdp-collection-import.mjs`, `validate-cdp-export.mjs`, `test-batch-admission.mjs`, `test-batch-dry-run.mjs`, `prepare-accuracy-batch.py`, `accuracy-preflight.mjs`, `api/_lib/test-preflight.js`.
  - 5 extra CI workflows (catalog safety, catalog regression, checklist import validation, scanner pricing, pure modules, Absolute rookie).
  - 34+ test files.
- Research and plans (all marked unverified/candidate by their own text — CLAIM):
  - `data/research/*.candidates.json` (13 files): football parallel ladders and product profiles for Bowman, Panini (Prizm, Donruss, Optic, Mosaic, Absolute, Select, Prestige, National Treasures, Certified, Crown Royale, Contenders, Spectra, Obsidian, Phoenix, Elements, Score, Illusions, Zenith, Immaculate), Leaf Wild Card, booklet geometry, scanner spatial anchors, a football master product index. `import_enabled: false` throughout.
  - `docs/`: bulk scan import plan (Fujitsu fi-7160 duplex scans), card catalog expansion plan, local OCR (PaddleOCR) checklist intake, optional OCR service + mobile camera design, physical collection import schema, image preprocessing evaluation, TEST confirmation policy and accuracy batch readiness.
- Lessons recorded in commits (CLAIM): a single-source reference (Tyler Shough #163) must not be promoted to "independently verified"; a blanket scan lock was replaced with a batch-only guard.
- Outstanding (from PR #14, CLAIM): wire the review adapter into the real scan entry point, run against the 110-card audit, confirm preview behaviour.
- RISK (VERIFIED): this branch still contains `api/generate.js` and `server.js` (it predates #38). Merging it as-is would bring the removed security holes back.

#### `test/fix-async-reference-scan-20261021`
- 157 commits ahead; 60 files. Last commit 2026-10-24. Fully contained in `test/visual-audit-guards-20261025` (VERIFIED), so nothing unique.
- Content (CLAIM): provenance-gated catalog identity lookup independent of OCR set; read-only verified catalog identity evidence attached to scan responses; OCR variant normalization (e.g. Golladay RTTM-KG).
- CI on head `75a79b7`: `catalog-regression` FAILED; sold-price-buckets and verify succeeded — VERIFIED. Failure cause not investigated.
- Contains `api/generate.js` and `server.js` — VERIFIED.

#### `test/cardlists-license-coverage-audit-20261010` — separate line of work, NOT inside the visual branch
- 122 commits ahead, 24 behind; 65 files. Last commit 2026-10-21. 122 of its commits are not in the visual branch (VERIFIED).
- Unique components (file list VERIFIED, behaviour CLAIM):
  - Pricing gates: `early-comps-gate`, `exact-pricing-gate`, `safe-sold-response`, `parallel-comps.mjs`, `partial-scan-readout.mjs`.
  - Provider-neutral data layer: `provider-adapter.js`, `checklist-adapter.mjs`, `external-observation-adapter.mjs`, `catalog-observation.js` (opt-in pending catalog observation capture that does not block scans).
  - Trials and accounts: `trial-policy.js/.mjs`, `account.html`, `database/step3-lifetime-trial-review.sql`, `database/binder-relational-proposal.sql`, changes to `subscription-foundation.sql`, `tools/step3-concurrent-scan-test.mjs`.
  - Checklist `2025-donruss-football` with source notes (breakninja, tcdb).
  - Vision prompt work: back-first identity with front parallel evidence; Pandora/Velocity/Cracked Ice/Wave pattern recognition with rejection tests; memorabilia window detection.
- Research docs (CLAIM): `docs/provider-api-evaluation.md`; `docs/research/` — CardLists license coverage audit, football checklist source assessment, football dataset discovery, Hugging Face football metadata inspection, Hugging Face/TCDB manufacturer source verification, offline observation test results, pricing regression check results (all 2026-10-11); `tools/accuracy/cardlists-coverage-snapshot.json`.
- CI on head `4317dce`: `offline` FAILED — VERIFIED. Cause not investigated.
- Contains `api/generate.js` and `server.js` — VERIFIED.

#### `test/pricing-gate` — current TEST branch (this file lives here)
- 21+ commits ahead, 1 behind (the #38 merge). Dry-run scanner, endpoint safety tests, and every handoff report.
- Unique code (VERIFIED, CI green): fail-closed TEST-only dry run (`api/_lib/dry-run.js`, `GV_SCAN_DRY_RUN`), handler tests with all network blocked, `/api/parallel-comps` refusal during dry runs.
- Runtime evidence (VERIFIED 2026-11-29): signed-out checks passed; signed-in dry-run scan returned the labelled fixture with no prices; isolated DB recorded 2 usage rows, 0 scan logs.
- Latest CI on `f859c0e`: offline succeeded — VERIFIED.

#### `claude/project-thread-ga8dsk`
- Source of PRs #15–#37 (all merged). Vs `main` it differs only in that it still has `api/generate.js`, `server.js`, the old `.vercelignore` and lacks the #38 safety test — VERIFIED. No unique work; merging it again would undo #38.

### 3b. Finished branches (work already in `main` via merged PRs)
`feature/cardlists-offline-import`, `feature/catalog-research-audit` (#6), `feature/corner-quality-warnings` (#2), `feature/number-patch-terminology`, `feature/number-patch-vocabulary` (#9), `feature/phase6-accuracy-audit` (#3), `feature/phase6-catalog-foundation` (#5), `feature/phase6-parallel-autograph-evidence` (#4), `feature/phase6-patch-evidence` (#10), `feature/phase6-scanner-checklist-evidence` (#7), `feature/phase6-subset-ambiguity-guards` (#8), `feature/real-card-accuracy-benchmark` (#11), `fix/sold-comps-lookup`, `security/scan-upload-limits-20261107` (0 ahead). `fix/honest-scan-results` (Sept–Oct 2026 honest scan validation, manual sold comps, TikTok/eBay drafts): its changes are already in `main`'s history (three-dot diff empty) — VERIFIED.

### 3c. Security and temporary branches (2026-11-29)
- `security/endpoint-lockdown` @ `85d87dc`: the source of #38 (merged). Has its own safe branch-only Vercel settings.
- `test/preview-defaults-check` @ `32c6a82`: one empty commit, used to prove new previews get safe defaults. Preserved as evidence (owner, 16:33 ET). Its preview is flagged "Dangerous — deceptive site" by Chrome; do not use it or enter passwords there.

---

## 4. `genius-vault-ai-scratch-test` (private sandbox)
- Purpose (CLAIM, from its `AUDIT_HANDOFF.md`): audit the scanner in isolation from a pinned source commit (`2bdbd11…`), with no Vercel, Supabase, billing or paid calls.
- Contents (VERIFIED): `isolated/api/` — `scan.js`, `cardsight.js`, `ebay-browse.js`, 12 `_lib` helpers (pipeline-v2, verification, serial-photo, parallel-match, card-number, player-name, sold-records, memorabilia-evidence, copyright-closeup, checklist-registry, prompt-examples, subscriptions) and 7 checklists; `AUDIT_HANDOFF.md`; `README.md`.
- Work done (commit messages, CLAIM): one-token fix of the stray `async`; dependency lists; server-controlled batch lock checked before parsing (HTTP 423); pricing gated for LIKELY identifications.
- Not done (its own handoff): file inventory with hashes, confirming the repo cannot trigger Vercel deployments, and the network-blocked mocked tests. No test files exist in the repo — VERIFIED.
- Relationship: its fixes (async crash, gating) are superseded by `main` and `test/pricing-gate`; keep it as the audit record.

---

## 5. Research and evidence index (where to find it)
| Topic | Location |
|---|---|
| Nightly security work, audits, runtime evidence | `AI_HANDOFF.md` on `test/pricing-gate`; PR #38 comments |
| Football product/parallel research (unverified) | `data/research/` on `test/visual-audit-guards-20261025` |
| Checklist source and licensing research | `docs/research/` on `test/cardlists-license-coverage-audit-20261010` |
| Provider API evaluation | `docs/provider-api-evaluation.md` (cardlists branch) |
| OCR, camera, preprocessing, bulk import designs | `docs/` on the visual branch |
| Real-card accuracy benchmark | `main` (#11) and `feature/real-card-accuracy-benchmark` |
| Sandbox audit record | `genius-vault-ai-scratch-test/AUDIT_HANDOFF.md` |
| Usage audit (OpenAI $3.25 / 30 days; CardSight 61 calls in Nov, $0 plan) | `AI_HANDOFF.md` |

## 6. Experiments that did not work or were reversed (lessons)
- Blanket scan lock → replaced by a batch-only guard (visual branch).
- Single-source Tyler Shough reference promoted to "verified" → reverted; one source is not verification.
- `/api/generate` (listing drafts via OpenAI) → removed for security (#38); listing drafts now built without it.
- `server.js` legacy Express server → never ran on Vercel, but its code was publicly readable; removed (#38).
- General previews inherited production paid keys and an old database → fixed 2026-11-29 (keys Production-only; previews on the isolated DB, no admin key).
- Temporary preview flagged by Chrome as "deceptive" when its sign-in page was used → cause unconfirmed (likely false positive on a new `vercel.app` sign-in page); live site not flagged (owner check).
- CI failures left unresolved (logs read 2026-11-29, causes UNVERIFIED beyond the failing lines):
  - fix-async `catalog-regression`: test 26 "completed scan response passes through fail-closed review decorator" fails because the decorator is not found in `api/scan.js`, i.e. the review decorator was never wired into the scanner.
  - cardlists `offline`: test 71 expects 7 reference products but finds 8 (likely the added 2025 Donruss checklist, test not updated); test 85 "gold color and cracked ice pattern are independent parallel attributes" fails on the "Cracked Ice pattern without color cannot resolve colored variants" assertion.

## 7. Outstanding problems and risks
1. Old branches (visual, fix-async, cardlists, claude/project-thread) still contain `api/generate.js` and `server.js`. Any future merge must drop them and keep #38's protections.
2. At least 75 older preview deployments still carry the old paid keys (behind Vercel login). Planned fix: rotate the OpenAI and CardSight keys (needs a careful plan and approval).
3. Price lookups in production need sign-in + rate limits before the price picker returns.
4. TEST-account sign-in failing with "invalid credentials" (account is fine; password likely mistyped). Password should be changed via the Supabase dashboard after the Chrome warning is understood; signed-in checks on new previews remain unfinished.
5. Chrome "Dangerous" flag on `genius-vault-eoed9qr4x-…vercel.app`; cause unconfirmed.
6. No "Forgot password?" link.
7. Two CI failures on research branches (details in section 6; not fixed).
8. The large research branches have never been merged or reconciled with each other or with `main`; `main` has moved on (24 commits behind).

## 8. Component inventory: candidates for the one scanner (research only, nothing integrated)

Owner decision 2026-11-29 16:39 ET: preserve all three research branches; never merge a whole branch; integrate selected components into a secure TEST baseline, each reviewed by Gary before implementation and passing the security and accuracy tests.

Sizes, headers and matching test files VERIFIED by reading each branch (line counts are approximate file lengths). "Tests" = test files in that branch naming the module. Behaviour is CLAIM until re-tested on the baseline.

### Priority A — small, pure, already tested, directly serve verified-only pricing
| Component | Branch | Size | Tests | What it does (from its header) |
|---|---|---|---|---|
| `api/_lib/exact-pricing-gate.js` (+ `.mjs`) | cardlists | 32 lines | yes | Pure pricing decision with an offline harness; no external requests |
| `api/_lib/early-comps-gate.js` (+ `.mjs`) | cardlists | 13 lines | yes | Early broad sold searches only for unnumbered, explicitly confirmed non-base variants |
| `api/_lib/catalog-exact-comps-gate.js` | visual | 8 lines | yes | Fail closed on sold-price estimates unless the exact catalog parallel is confirmed |
| `api/_lib/scan-response-policy.js` | visual | 42 lines | yes | Final policy: suggestions and user choices never verify a physical copy |
| `api/_lib/safe-sold-response.js` (+ `.mjs`) | cardlists | 16 lines | no | Final-response safety net, no API calls |
| `api/_lib/partial-scan-readout.mjs` | cardlists | 19 lines | yes | Partial identification readout; never invents missing data |
| `lib/verification/visual-audit-guards.ts`, `review-scan-candidate.ts` | visual (PR #14) | 30 + 15 lines | yes | Never promote a card from a photo-based suggestion alone (TypeScript; needs a build step decision) |

### Priority B — catalog identification engine (larger; needs wiring and the 110-card audit)
| Component | Branch | Size | Tests |
|---|---|---|---|
| `catalog-lookup.js` (server-only, no inferred verification) | visual | 68 | yes |
| `catalog-scan-adapter.js` (scanner fields → catalog lookup) | visual | 73 | yes |
| `catalog-optic-subset-resolver.js`, `catalog-optic-subset-candidates.js` (evidence-gated subsets) | visual | 33 + 13 | yes |
| `catalog-choice-shortlist.js`, `catalog-parallel-review.js`, `catalog-identify-candidates.js`, `catalog-feature-evidence.js` | visual | 14–29 each | partly |
| `catalog-scan-response-review.js` (opt-in review decorator; never wired in — see fix-async CI failure) | visual | 18 | yes |
| `api/_data/exact-card-references.js` (only independently corroborated cards) | visual | 24 | no |
| Modified `verification.js` (field-level verification), `pipeline-v2.js`, `serial-photo.js` | visual | 242 / 308 / 59 | yes (7 / 2 / 1) — compare carefully with `main`'s versions |

### Priority C — data intake and import tooling (offline, no database writes)
- Checklist import: `catalog-import-csv.js`, `-validation.js`, `-match.js`, `-prepare.js`, `api/import/dry-run.js`, `lib/checklist-import-validation.mjs`, `scripts/checklist-*.mjs`, `scripts/catalog-import.mjs` (visual).
- Provider-neutral adapters: `provider-adapter.js`, `checklist-adapter.mjs`, `external-observation-adapter.mjs`, `parallel-comps.mjs` (cardlists).
- Opt-in observation capture: `catalog-observation.js` (cardlists).
- New checklists: `2025-panini-absolute-football` (visual), `2025-donruss-football` (cardlists).
- Bulk/collection import for Card Dealer Pro exports and batch admission: `cdp-test-import.html`, `scripts/*cdp*`, `test-batch-*` (visual).

### Priority D — OCR, camera and speed experiments (design stage)
- `lib/card-ocr-evidence.mjs`, `checklist-ocr-match.mjs`, `ocr-fallback-router.mjs`, `scan-quality-cache-hints.mjs`, `browser-card-reticle.mjs`; `experiments/card-perspective-warp.py`; PaddleOCR service design docs (visual). Relevant to the speed goal later.

### Priority E — accounts and trials (needs product decisions first)
- `trial-policy.js` (lifetime free trial; database RPC must enforce atomically), `account.html`, `database/step3-lifetime-trial-review.sql`, `database/binder-relational-proposal.sql`, `tools/step3-concurrent-scan-test.mjs` (cardlists).

### Research data (keep; promote only with independent verification)
- 13 `data/research/*.candidates.json` files (visual) and 7 `docs/research/*.md` reports plus `docs/provider-api-evaluation.md` (cardlists). All marked unverified / `import_enabled: false`.

### Not to integrate
- `api/generate.js`, `server.js` (removed for security in #38) — present on all four older branches.
- Anything from `claude/project-thread-ga8dsk` (no unique work).

## 9. Permanent security checklist (run before ANY integration, merge or deploy)

Every item must pass and be recorded (VERIFIED, with evidence) in `AI_HANDOFF.md` before Gary is asked to approve.

**Code**
- [ ] `api/generate.js` and `server.js` do not exist; nothing calls `/api/generate`.
- [ ] Every endpoint that can reach a paid provider (OpenAI, CardSight, TheCardAPI, eBay, Stripe) checks sign-in when `GV_REQUIRE_SUBSCRIPTION=1`, and is refused during the TEST dry run.
- [ ] `/api/parallel-comps` keeps its production block (`GV_PRICE_LOOKUPS`) until sign-in + rate limits are approved.
- [ ] No pricing call or estimate for LIKELY/unverified identities; numbered cards need exact parallel and serial evidence.
- [ ] No secrets, keys or passwords in code, logs or docs; TheCardAPI key never logged.
- [ ] `tests/endpoint-safety.test.mjs` and the dry-run tests are present and in CI.

**Deploy contents**
- [ ] `.vercelignore` still excludes `tests/`, `test/`, `tools/`, `database/`, `.github/`, `AI_HANDOFF.md`, `SUBSCRIPTIONS.md`, `MASTER_INVENTORY.md`, `PRICING_SAFETY_PROPOSAL*.md`, `server.js` (and any new root planning `.md`, enforced by `tests/endpoint-safety.test.mjs`); the build log's "Removed … ignored files" list confirms it.

**Configuration**
- [ ] Paid keys (`OPENAI_API_KEY`, `CARDSIGHT_API_KEY`, `THECARDAPI_KEY`, any eBay/Stripe) target Production only; no general Preview copy.
- [ ] General Preview Supabase points to the isolated TEST DB (`wmnrbbhtbezrpcsxmzmx`) with no service-role key; any new TEST branch that needs admin access gets its own branch-only settings first.
- [ ] Before pushing a new branch, read back its effective variables; push only after paid keys are confirmed absent.

**Process**
- [ ] Work happens on a TEST branch, never directly on `main`; no whole-branch merges from old research branches.
- [ ] CI green on the exact commit; preview checks run in Gary's browser (no share links); production checks never trigger paid calls.
- [ ] Explicit owner approval for each commit, build, settings change, merge and deploy; ChatGPT reviews.
- [ ] Rollback path written down before any production change (prefer reverting the merge; Instant Rollback can reopen old holes).
- [ ] Results recorded here or in `AI_HANDOFF.md`, committed, with a copy sent to Gary.

## 10. Suggested path to "one scanner" (proposal, not approved)
1. Keep `main` as the base (it is live and secured).
2. Bring research branches in piece by piece, each through a TEST branch with CI, starting with self-contained, already-tested modules: pricing gates (cardlists), catalog lookup and exact-comps gate (visual), visual audit guardrails (PR #14).
3. For every piece: confirm it doesn't reintroduce `generate.js`/`server.js`, re-run its tests, record VERIFIED/UNVERIFIED here.
4. Promote research `candidates.json` data to the catalog only with independent verification, per the verified-only rule.
5. Then speed (measure each stage), then design.

---

## 11. Model migration test plan — expected results and pass/fail criteria (PROPOSED 2026-11-29 19:45 ET; nothing run)
Full plan: `PRICING_SAFETY_PROPOSAL_model_migration.md` (branch `test/pricing-gate`). Phases: A offline (no cost) → B real-card run on TEST (paid, separate approval, proposed hard cap $15) → C switch (TEST, then production at least one week before Jan 14, 2027), each separately approved.

**Card set (30, Gary's photos kept private):** 4 base rookies; 6 numbered parallels (/5 to /250, front and back serials); 4 unnumbered colour lookalikes incl. the labelled Red Pandora; 3 autographs; 2 memorabilia; 3 tricky card numbers; 2 copyright/year conflicts; 4 photo-handling shots (one-touch holder, top-loader glare, angle, card at 40% of frame); 2 missing back photo. Each card run 3 times on today's pair and on each new option.

**Pass / fail criteria for the real-card run (the new option must meet ALL):**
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

**Expected results (hypothesis):** equal on clear base cards; risk areas are small serials, colour lookalikes and holder glare — if the new option falls short there, adjust settings and retest; never switch anyway.

**Estimated cost (upper bounds):** today's pair about $0.039 per scan (verified prices), 90 scans ≈ $3.50 (≤ $10.50 with every retry); new model about $0.01 or less per scan under an ASSUMED image-token rule (not yet published for gpt-6-luna), 90 scans ≈ $1–3 per option.
