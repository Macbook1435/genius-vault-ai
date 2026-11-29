# Pricing Safety Proposal v2 — revised design (PROPOSED, not implemented)

Prepared 2026-11-29 ~17:40 ET by Claude (builder) after ChatGPT's design review of v1 (`PRICING_SAFETY_PROPOSAL.md`, commit `04c0b81`, kept unchanged for history).
Status: PROPOSED. Read-only work: no code, configuration, database or production changes; no paid API calls. ChatGPT's review was a design review, not code testing; no approval has been given.
Basis: `main` @ `b311e74` (live), `test/cardlists-license-coverage-audit-20261010` @ `4317dce`, `test/visual-audit-guards-20261025` @ `6b74acf`.

## What changed from v1 (ChatGPT's four review points)
| # | Review point | v1 | v2 |
|---|---|---|---|
| R1 | The parallel picker must not trigger paid requests for unverified cards | Picker results made "comparison only", but `/api/parallel-comps` could still call CardSight for any card | `/api/parallel-comps` refuses before any CardSight call unless the request carries a server-issued pricing ticket from a scan that passed the eligibility check (section 3) |
| R2 | The AI reading four identifiers does not prove the exact physical card and parallel | Treated `verification.status === "verified"` as enough | New **pricing eligibility** check: AI verification is only the first of several required conditions (unique catalog match agreeing with the visible text, no conflicts, parallel confirmed by independent signals, serial confirmed by the second read) (section 2) |
| R3 | Identity conflicts must be resolved before any paid request, not at display | Response policy applied last | Conflict audit runs first, before any pricing or catalog lookup; the response policy stays only as a final backstop (section 1) |
| R4 | Handler-level tests for every pricing pathway, including fallbacks, missing evidence, missed serial stamps and unauthorized requests | 9 tests, some unit-level | Full pathway × case test matrix at handler level, network blocked, asserting zero requests to each paid host (section 5) |

## 0. Every pricing pathway in the live code (VERIFIED by reading `main`)
| ID | Pathway | Call | Paid host | Today's guard |
|---|---|---|---|---|
| P1 | Sold search, primary | `fetchSoldComps` → `fetchCardApiComps` (`api/scan.js` 402–405, 476) | `www.thecardapi.com` | `identityTrusted` (verified OR likely); started early, in parallel |
| P2 | Sold search, fallback | `fetchSoldComps` → eBay sold page scrape | `www.ebay.com` (`130point.com` link only) | same as P1 |
| P3 | Catalog details lookup + retry without year/set | `cardsightFindByDetails` (1979, 2000) | `api.cardsight.ai` | `identityTrusted` |
| P4 | Catalog card info + sold comps | `cardsightCardInfo`, `cardsightSoldComps` (2023, 2129) | `api.cardsight.ai` | `identityTrusted` + parallel plan |
| P5 | Title-match fallback ("externalCovers") | reuses P1 results to price a parallel not in the catalog (~2186) | (P1's) | none beyond P1 |
| P6 | eBay active listings | `ebayOutsideMatches` → `ebaySearch` (1817) | `api.ebay.com` | none; runs before the identity decision (eBay keys currently not configured anywhere) |
| P7 | Picker: version → parallel options | `/api/parallel-comps?options=1` → `cardsightCardInfo` | `api.cardsight.ai` | sign-in (when enforced), production block; NOT tied to a scan |
| P8 | Picker: sold comps for a picked parallel | `/api/parallel-comps?parallelId=…` → `cardsightCardInfo` + `cardsightSoldComps` | `api.cardsight.ai` | same as P7 |
| P9 | Readout/listing text built from prices | `buildReadoutSummary`, legacy summary | none (uses P1–P5 results) | `identityTrusted` |
Identification itself (`cardsightIdentify` photo match at 1649, OpenAI vision and the serial re-read) is identification, not pricing, and stays out of scope; noted so nobody mistakes it for a pricing path.

## 1. New order of operations in `api/scan.js` (fixes R3 and F5)
1. Identification as today (vision, serial re-read, CardSight photo match).
2. **Local checks, no network:** field verification (`verification.status`), plus `scanAuditAdvisory` (from the visual branch): visible name/number text present and agreeing with the recognized player and number. Any conflict or missing evidence → `pricingEligible = false` with a reason, and **no pricing or catalog request is made** (P1–P6 skipped).
3. Only if step 2 passes and `verification.status === "verified"`: catalog details lookup (P3). This is the one CardSight request allowed before eligibility is complete, because it is how the card is confirmed; it is skipped entirely for likely/needs-review/rejected/conflicting scans.
4. **Pricing eligibility decision** (section 2). If not eligible → no P1, P2, P4, P5, P6 requests; picker shown for comparison wording only, without a ticket.
5. Only if eligible: sold requests through `requestExactSales` (gate + request in one step), so a blocked decision can never be followed by a call.
6. Final backstop: adapted `reconcileScanResponse` blanks any price that does not come with an "allowed" gate decision (defence in depth only).
P6 (eBay active listings) moves after step 4 and is treated like a sold request. P5 (title-match fallback) is removed.

## 2. Pricing eligibility (fixes R2) — all must hold, else no price and no paid pricing request
| Condition | Source | Why |
|---|---|---|
| E1 `verification.status === "verified"` (player plus all 4 identifiers) | existing field check | necessary, NOT sufficient |
| E2 No evidence conflicts; visible name and card-number text present | `scanAuditAdvisory` | AI value must match what is printed |
| E3 Unique catalog card: details lookup `matched` (exactly one) and catalog number + player normalize to the visible text; if the photo match picked a different card, it must agree after the details lookup or pricing stops | P3 result | ties the AI read to one real checklist card |
| E4 Parallel: either base with positive base evidence (no colour/finish/serial seen by the vision read, the dedicated parallel check says base, and the catalog lists no unnumbered base lookalike for that card) or one named parallel confirmed by at least two independent signals (field status `confirmed` AND parallel-ID status `confirmed`) that maps to exactly one catalog parallel | existing `parallelCompsPlan`, `baseLookalikes`, `pickParallel` | "probably base" or a colour guess is not an exact parallel |
| E5 Numbered cards: stamped serial `n/N` confirmed by the second serial read, `1 ≤ n ≤ N`, and `N` equals the catalog parallel's print run | `exactPricingGate` + serial re-read | exact print run |
| E6 Missed-stamp guard: if the matched catalog parallel is numbered but no serial was read, or the vision read shows a serial on a card whose catalog parallel is unnumbered → not eligible | new check in the gate input | catches a missed or invented stamp |
| E7 Required services configured (catalog available) | `cardsightConfigured()` | fail closed |

The gate (`exactPricingGate`) receives `identityTrusted = E1 && E2 && E3` and the parallel/serial inputs from E4–E6; it remains the single authoritative decision. `catalog-exact-comps-gate` becomes a thin wrapper over it. Limits stay honest: even with E1–E7, this is strong automated evidence, not a human inspection of the physical card; the readout will say so.

## 3. Picker without paid requests for unverified cards (fixes R1)
- When a scan is eligible, the server issues a short-lived **pricing ticket**: an HMAC over `{scanLogId or scan nonce, userId, cardId, allowed parallel IDs, expiry ≤ 30 min}` using a server-only secret `GV_PRICING_TICKET_SECRET`.
- `/api/parallel-comps` order: method check → production block (unchanged) → sign-in (unchanged) → **ticket check** (missing, forged, expired, other user, other card, parallel not in the allowed list → 403) → only then any CardSight call. Missing secret → 503, fail closed.
- No ticket is issued for likely / needs-review / rejected / conflicting / ambiguous-catalog scans, so their pickers can never reach CardSight. The version picker for ambiguous catalog matches (several versions) is comparison wording only and has no ticket.
- For eligible scans, a user's pick still never verifies the card: results are individual sales labelled "comparison only — not a verified estimate", with no min/median/max.
- New configuration (needs separate approval): `GV_PRICING_TICKET_SECRET`, generated randomly, Production and the TEST branch only, never logged or committed.

## 4. Files (TEST branch `test/pricing-safety-v1` from `main`; branch-only safe Vercel settings created before the first push)
| File | Change |
|---|---|
| `api/_lib/exact-pricing-gate.js` | Single ESM gate from the cardlists branch + E6 missed-stamp input |
| `api/_lib/catalog-exact-comps-gate.js` | Thin wrapper over the gate |
| `api/_lib/scan-audit-advisory.js` | From the visual branch, unchanged |
| `api/_lib/pricing-eligibility.js` (new) | E1–E7 as one pure function returning `{eligible, reasons[]}` |
| `api/_lib/pricing-ticket.js` (new) | Issue/verify HMAC tickets (Node `crypto`, no new dependency) |
| `api/_lib/scan-response-policy.js` | Adapted backstop (blanks only prices without an allowed decision) |
| `api/scan.js` | New order (section 1); P5 removed; P6 moved behind eligibility; ticket issued only when eligible |
| `api/parallel-comps.js` | Ticket check before any CardSight call; comparison-only output |
| `index.html` | Sends the ticket with picker requests; shows blocked reasons; "comparison only" wording |
| `.github/workflows/offline-tests.yml` | Runs the new tests on this branch |
No new npm dependencies. `generate.js`/`server.js` stay deleted; `.vercelignore`, endpoint-safety tests, sign-in and the production price block unchanged. `PRICING_SAFETY_PROPOSAL*.md` added to `.vercelignore`.

## 5. Handler-level test matrix (fixes R4) — all offline
Method: drive the real `api/scan.js` and `api/parallel-comps.js` handlers as in `tests/dry-run-handler.test.mjs`. `net.Socket.connect` is blocked; `fetch` is replaced by a recorder that answers only fake fixtures; vision and serial reads are stubbed with fixtures. Every test asserts the exact list of hosts contacted. Paid hosts checked: `api.cardsight.ai`, `www.thecardapi.com`, `www.ebay.com`, `api.ebay.com`, `api.openai.com` (identification stubs only).

**Scan handler cases** (each asserts: no sold statistics, a stated reason, and zero requests on P1–P6 unless marked):
1. needs_review identity
2. likely identity (3 of 4 identifiers)
3. rejected scan
4. verified, but visible player text missing (missing evidence)
5. verified, visible card-number text conflicts with the recognized number
6. verified, catalog details lookup ambiguous (2+ versions) → no P1/P2/P4/P6; version picker without ticket
7. verified, catalog number ≠ visible number → no pricing
8. verified, photo match and details lookup disagree → no pricing
9. verified, parallel colour guessed, status not confirmed by both signals
10. verified, base claimed but catalog lists a base lookalike (e.g. Refractor) → no pricing
11. numbered: serial missed (catalog parallel numbered, no serial read) → blocked
12. numbered: serial read but stamp mismatch (`12/50` vs print run 99)
13. numbered: invented stamp on a card whose catalog parallel is unnumbered → blocked
14. fallback: TheCardAPI not configured → eBay fallback (P2) also skipped for ineligible scans
15. fallback: details lookup fails, retry path (P3 retry) not taken for ineligible scans
16. title-match fallback (P5) unreachable for every case
17. eBay active listings (P6) not requested for ineligible scans
18. signed out with enforcement on → 401, zero requests (including OpenAI)
19. positive control: fully eligible base card → exactly the expected CardSight/TheCardAPI fixture requests, statistics shown, ticket issued
20. positive control: fully eligible numbered parallel → statistics shown

**Picker (`/api/parallel-comps`) cases** (zero CardSight requests unless marked):
21. no ticket → 403
22. forged ticket (bad signature) → 403
23. expired ticket → 403
24. ticket for another card ID → 403
25. ticket for another user → 403
26. parallel not in the ticket's allowed list → 403
27. secret missing → 503
28. signed out (enforcement on) → 401
29. production without `GV_PRICE_LOOKUPS=1` → 503 (existing)
30. positive control: valid ticket → CardSight fixture called; output has items only, no min/median/max, "comparison only" label

**Unit and policy tests:** ported 5 + 4 + 3 gate tests, 4 comps-gate tests, 3 policy tests; eligibility E1–E7 each with a failing case; ticket sign/verify round-trip and tamper cases; response policy never sets `approvalAllowed`/`autoApproved`.

**Security checklist as tests:** `api/generate.js` and `server.js` absent; `.vercelignore` contains every required entry; static scan that every `api/*.js` file importing a paid client (`cardsight.js`, `cardapi-sales.js`, `ebay-browse.js`, `openai`) checks sign-in; no secret-looking strings in the repo.

Acceptance: all existing CI plus the above pass on the exact commit; Gary's preview checks pass (no paid keys on the branch); results recorded with stage labels in `MASTER_INVENTORY.md` (status board) and `AI_HANDOFF.md`.

## 6. Risks and trade-offs (owner decisions)
- Far fewer cards will be priced: likely cards, ambiguous catalog matches, unconfirmed parallels and every base card with a catalog lookalike. That is the verified-only rule applied strictly.
- Base cards are hard to prove from a photo; E4's base rule may block many genuine base cards. A future improvement (Priority B catalog engine, visual guards) can earn them back with evidence.
- The pricing ticket adds a new server secret (configuration change needing approval) and a little complexity; without it, R1 cannot be met without trusting the browser.
- Existing tests that assume old behaviour will be listed and changed only with review.
- Production unchanged until Gary separately approves a merge.

## 7. Approvals needed, in order
1. ChatGPT review of v2.
2. Gary: approve implementation on `test/pricing-safety-v1` (code, branch-only Vercel settings including the ticket secret for that branch, test builds). No merge, no production change, no paid calls.
3. Later and separately: production secret and any merge to `main`.
