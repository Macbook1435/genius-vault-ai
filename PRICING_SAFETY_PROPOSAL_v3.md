# Pricing Safety Proposal v3 — revised design (PROPOSED, not implemented)

Prepared 2026-11-29 ~17:50 ET by Claude (builder) after ChatGPT's review of v2 (commit `af50622`). v1 (`PRICING_SAFETY_PROPOSAL.md`) and v2 (`PRICING_SAFETY_PROPOSAL_v2.md`) are kept unchanged for history. Everything in v2 stands unless replaced below.
Status: PROPOSED. No pricing code, configuration, secret, database or production change; no paid API calls. Approved alongside this document (Gary, 17:35 ET, on ChatGPT's recommendation): the TEST-only deploy-exclusion fix for the proposal files and its regression test.

## What changed from v2 (ChatGPT's four review points)
| # | Review point | v2 | v3 |
|---|---|---|---|
| R5 | Tickets must authorize only the exact verified parallel, not alternatives | Ticket listed "allowed parallel IDs" | No alternatives are ever priced. The scan prices only the one exact verified parallel itself; the picker shows other versions by name only, with no prices and no paid lookup. The pricing ticket is no longer needed (section 1). |
| R6 | Replay protection / rate limits so repeated requests can't drain credits | Ticket expiry only | Paid pricing happens only inside a scan, which already consumes one scan allowance; `/api/parallel-comps` no longer makes paid calls at all; plus hard per-scan and per-day call caps (section 2). |
| R7 | Test and production secrets must differ; no production secret yet | One new secret `GV_PRICING_TICKET_SECRET` | No new secret at all in v3. If a ticket is ever reintroduced (appendix), TEST and Production secrets must be separately generated, and none is created without approval. |
| R8 | Separate catalog verification requests from paid pricing requests, with explicit limits | Not separated | Two request classes with their own gates, per-scan caps, counters and tests (section 2). |

## 1. Exact-parallel-only pricing (R5) and removal of picker pricing
- The scan's pricing eligibility (v2 section 2, E1–E7) yields exactly one `pricedParallelId` (`"null"` for proven base). The gate (`exactPricingGate`) is evaluated for that one ID; the single allowed sold request is made inside the scan via `requestExactSales`.
- Response: `market.sold` for that exact parallel only. No sale records, counts or prices for any other version or parallel are returned.
- Picker: the scan already reads the card's parallel list (verification class, below). The picker shows those names for the user's reference, labelled "Other versions of this card — not priced; your card's identified version is shown above". Choosing one never calls the server for prices.
- `/api/parallel-comps`: pricing mode retired. It returns 410 "Price lookups for other versions are not available" before any network call. `options=1` mode retired too, since parallel names come with the scan. The production block and sign-in check stay in front as defence in depth. (A later, separately approved design could reintroduce verified comparison data; see appendix.)
- If the user disagrees with the identified version, the scan offers "Rescan" / "Report a correction" (correction saved via the existing scan-log path, no pricing).

## 2. Request classes, caps and replay protection (R6, R8)

**Class V — catalog verification** (to confirm identity; CardSight only):
| Request | When allowed | Cap per scan |
|---|---|---|
| `cardsightFindByDetails` | Local checks passed (no conflicts, visible text present) AND `verification.status === "verified"` | 1, plus 1 retry without year/set |
| `cardsightCardInfo` (parallel list) | A unique catalog card matched | 1 |
Photo identification (`cardsightIdentify`) belongs to identification, already capped at 1 per scan; unchanged and out of scope.

**Class P — paid pricing** (sold prices):
| Request | When allowed | Cap per scan |
|---|---|---|
| `cardsightSoldComps` | Gate allowed for `pricedParallelId` | 1 |
| TheCardAPI sold search | Gate allowed, as a second source for the same exact card/parallel | 1 |
| eBay sold page scrape | Removed (unverifiable title matching) | 0 |
| eBay active listings (`ebaySearch`) | Removed from the scan (P6); eBay keys not configured anywhere | 0 |
| Title-match fallback (P5) | Removed | 0 |

**Enforcement:**
- A per-request budget object inside the scan handler: each call site asks `budget.take("V:findByDetails")` / `budget.take("P:cardsightSold")` and refuses once its cap is reached; exceeding a cap is a logged error and the call is not made. Tests assert the exact counts.
- Separate counters per class in the existing API-call counting (`countApiCalls`), so V and P usage are visible separately.
- **Replay/drain protection:** Class P can only run inside `/api/scan`, after sign-in (when enforced) and after `gv_reserve_scan` consumed one scan allowance; replaying a scan costs the attacker an allowance each time. With no paid pricing endpoint left outside the scan, there is nothing to replay.
- **Daily ceilings (server-side, fail closed):** a daily Class-P ceiling (default 200 sold requests/day TEST, value for Production decided later) and the existing CardSight free-plan counter; when a ceiling is reached, pricing stops for the day with a clear message while identification continues. Needs one small counter table or reuse of the existing API-call counting (to be confirmed during implementation; any database change needs separate approval).
- **Production gap noted:** production has no sign-in enforcement today, so its per-user protection is weaker until enforcement is on; the daily ceiling and the `GV_PRICE_LOOKUPS` production block remain the guards there.

## 3. Secrets (R7)
- v3 needs no new secret. Existing secrets unchanged.
- Rule recorded for the future: any signing secret must be generated separately for TEST (branch-only Preview) and Production, never shared, never logged or committed, and created only with Gary's explicit approval. No production secret now.

## 4. Files (changes from v2's table)
- Dropped: `api/_lib/pricing-ticket.js`, ticket handling in `index.html`.
- Added: `api/_lib/request-budget.js` (pure per-scan caps for classes V and P).
- `api/parallel-comps.js`: retired to 410 before any network call (production block and sign-in check kept in front).
- `index.html`: picker shows other versions by name only, no fetch.
- Everything else as v2 (single ESM gate, comps-gate wrapper, scan-audit-advisory, pricing-eligibility, adapted response policy, new order of operations in `api/scan.js`).

## 5. Tests (changes from v2's 30-case matrix)
Replaced: picker ticket cases 21–27 and 30 → new cases:
- 21. `/api/parallel-comps` pricing request → 410, zero requests to any host.
- 22. `/api/parallel-comps?options=1` → 410, zero requests.
- 23. Signed out → 401 before the 410 (enforcement on), zero requests.
- 24. Production without `GV_PRICE_LOOKUPS=1` → 503 (existing), zero requests.
- 25. Eligible scan: response contains sold data for `pricedParallelId` only; no other parallel has prices or sale records.
- 26. Eligible scan: picker data contains names only (no counts, prices or sale records).
Added (budget and classes):
- 27. Eligible scan: exactly ≤2 `findByDetails`, ≤1 `cardInfo`, ≤1 CardSight sold, ≤1 TheCardAPI request; counts recorded per class.
- 28. Budget exhausted (forced cap 0 for class P) → no sold request, clear message, identification still returned.
- 29. Daily Class-P ceiling reached → zero Class-P requests; Class-V requests still subject to their own gate.
- 30. Ineligible scans (cases 1–18) additionally assert zero Class-V requests whenever local checks fail or the status is not verified.
- 31. eBay hosts (`www.ebay.com`, `api.ebay.com`) never contacted by any scan.
- 32. Replaying the same eligible scan request twice → two scan allowances consumed (enforcement on); no pricing without an allowance (402 → zero Class-P requests).
Kept: v2 cases 1–20, unit and policy tests, security-checklist tests.
Already implemented with this commit (approved TEST-only): `tests/endpoint-safety.test.mjs` test "every internal planning document in the repo root is excluded from deploys" — passes with the fix and fails if a proposal file is not excluded (checked locally).

## 6. Trade-offs (owner decisions)
- Users can no longer see prices for other versions of their card, only for the exact identified one. Simpler and safer; less exploratory.
- Fewer cards priced (as v2).
- Daily ceilings can stop pricing on a busy day by design.
- No new secret, which removes the ticket risk entirely.

## 7. Approvals needed, in order
1. ChatGPT review of v3.
2. Gary: approve implementation on `test/pricing-safety-v1` (code, branch-only Vercel settings without paid keys, test builds). Any database change for the daily ceiling, if needed, is a separate approval. No merge, no production change, no paid calls.
3. Later and separately: any merge to `main`.

## Appendix — if verified comparison pricing is ever wanted again
Only with: a ticket bound to user, scan, card and the single exact parallel; single-use (server-stored ticket ID); short expiry; per-user rate limit; separate TEST and Production secrets created with approval; and its own handler tests. Not proposed now.
