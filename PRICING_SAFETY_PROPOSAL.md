# Pricing Safety Proposal v1 — read-only design (NOT implemented)

Prepared 2026-11-29 ~17:30 ET by Claude (builder) at the request of ChatGPT (reviewer); for review by ChatGPT, then Gary (owner).
Status: proposal only. No code, configuration, database or production changes were made to prepare it. No paid API calls.
Scope (per ChatGPT): exact pricing gate, catalog exact comps gate, scan response policy. Early broad pricing search excluded.
Basis: read of `main` @ `b311e74` (live), `test/cardlists-license-coverage-audit-20261010` @ `4317dce`, `test/visual-audit-guards-20261025` @ `6b74acf`.

## Goal (owner rules)
1. Only VERIFIED card identities may receive prices or trigger paid pricing requests.
2. AI suggestions and user selections (version picker, parallel picker) can never bypass verification.
3. Numbered cards need an exact stamped serial and the exact matching print-run parallel.
4. Nothing guessed; when blocked, say why and show no estimate.

## 1. Findings in the live scanner (`main`, `api/scan.js`) — VERIFIED by reading the code

| # | Finding | Where | Effect |
|---|---|---|---|
| F1 | `identityTrusted` is true for `verified` **and `likely`** (`likely` = player plus 3 of 4 identifiers) | `api/scan.js` ~line 1929 | "Likely" cards get prices, and trigger pricing requests: TheCardAPI/eBay sold search (`fetchSoldComps`, started early in parallel), CardSight details lookups, card info and sold comps. Breaks rule 1. |
| F2 | `/api/parallel-comps` returns full sold statistics (min/median/max) for any card ID and parallel the user picks; nothing ties the pick to the scan or to verification | `api/parallel-comps.js` | User selection gets priced as if verified. Breaks rule 2. Currently blocked in production (`GV_PRICE_LOOKUPS`), still active on previews. |
| F3 | The version picker invites the user to "pick the one you have to load sold prices" | `api/scan.js` ~line 1990 | Encourages F2. |
| F4 | `externalCovers`: when the parallel is "not in catalog", TheCardAPI sales whose titles name the card are used for prices | `api/scan.js` ~line 2186 | Pricing from title matching rather than a verified parallel. |
| F5 | Pricing requests start before the final decision (sold search runs alongside catalog lookups; blocking happens at the end) | `api/scan.js` 1938, 2264–2283 | Even when the final safety net hides prices, paid calls were already made. |
| OK | Numbered cards: stats removed unless serial confirmed and print run matches; final safety net blocks sold stats when identity untrusted | `api/scan.js` 2239–2283 | Good, but relies on `identityTrusted`, which includes "likely". |

## 2. The three components — VERIFIED by reading each branch

### A. `exact-pricing-gate` (cardlists branch) — RECOMMENDED as the single gate
- Files: `api/_lib/exact-pricing-gate.js` (CommonJS, 32 lines) and `.mjs` twin (29 lines). Pure, no network.
- `exactPricingGate({identityTrusted, mode, parallelId, numberedTo, serialNumber, serialVerified, parallelMatched, catalogAvailable})` returns `{allowed, reason}`. Fails closed on: identity unverified, catalog unavailable, parallel unresolved, serial unverified, serial stamp mismatch (`n/N` must parse, `1 ≤ n ≤ N`, `N == numberedTo`), numbered parallel unverified, parallel unverified, base with a non-base parallel ID.
- `requestExactSales(input, request)` runs the paid request ONLY when the gate allows; otherwise returns `called: false`. This directly fixes F5.
- Tests on its branch: `exact-pricing-gate.test.mjs` (5), `phase3-pricing-negative-paths.test.mjs` (4, also uses `safe-sold-response.mjs`), `phase3-serial-stamp-integrity.test.mjs` (3).
- Flaws: duplicated CJS + ESM copies (main is ESM; keep one ESM file); it trusts its `identityTrusted` input, so the caller must pass `verification.status === "verified"` only; an AI that misses a stamped serial makes a numbered card look unnumbered (mitigated by main's separate serial re-read, but worth a test).

### B. `catalog-exact-comps-gate` (visual branch) — fold into A
- `api/_lib/catalog-exact-comps-gate.js` (8 lines, ESM). `exactCompsAllowed({identityTrusted, parallelStatus, serialNumbered, serialConfirmed, printRunMatched})` returns true/false.
- Tests: `catalog-exact-comps-gate.test.js` (4).
- Assessment: a weaker duplicate of A (no catalog check, no serial stamp parsing, boolean only, no reason). Two gates with different rules invite drift. Proposal: keep the name as a thin wrapper that calls A, so its 4 tests still run against the single rule.

### C. `scan-response-policy` (visual branch) — adopt as the final safety net, adapted
- `api/_lib/scan-response-policy.js` (42 lines, ESM) + dependency `api/_lib/scan-audit-advisory.js` (36 lines). Pure, non-mutating.
- `reconcileScanResponse(input)`: marks identity fields "needs review" when visible name/number evidence is missing or conflicts with the recognized values or a verified catalog reference; sets approvals off; clears alternates when identity is blocked; parallel picker text "Selection does not verify your physical card".
- Tests: `scan-response-policy.test.js` (3).
- Flaw: as written it blanks ALL sold prices on EVERY response and always marks the parallel unconfirmed (it was built for a TEST audit mode). Adopted as-is, no card could ever show a price. Proposal: keep its identity-conflict and selection rules, but blank prices only when the gate (A) did not allow them.
- Also: `scan-audit-advisory` requires `scan.evidence.playerNameText` and `cardNumberText`; main's vision prompt already asks for these (`evidence` field) — to confirm in tests.

## 3. Proposed changes (TEST branch only, after approval)

New branch `test/pricing-safety-v1` from `main` @ `b311e74`, with branch-only safe Vercel settings created BEFORE the first push (empty paid keys, isolated DB, sign-in on), per the security checklist. No dry-run code needed; all tests offline.

| File | Change |
|---|---|
| `api/_lib/exact-pricing-gate.js` (new, ESM) | Gate A, logic unchanged, single ESM copy |
| `api/_lib/catalog-exact-comps-gate.js` (new) | Thin wrapper over A (B's interface) |
| `api/_lib/scan-audit-advisory.js` (new) | Copied unchanged from the visual branch |
| `api/_lib/scan-response-policy.js` (new) | C, adapted: price blanking driven by the gate decision |
| `api/scan.js` | (1) pricing uses `verification.status === "verified"` only; "likely" stays as an identification label but gets no pricing calls or prices (F1). (2) every sold-price request (TheCardAPI/eBay sold search, CardSight sold comps) goes through `requestExactSales`; CardSight details/card-info lookups only for verified identities (F5). (3) remove the `externalCovers` title-match path (F4). (4) run `reconcileScanResponse` last. (5) picker wording: "compare versions", not "load sold prices" (F3). |
| `api/parallel-comps.js` | User-picked version/parallel returns individual sale records for manual comparison only, labelled "not a verified estimate", with no min/median/max (F2). Production block and sign-in check stay. |
| `index.html` | Show the blocked reason; picker results labelled "for comparison only". |
| `.github/workflows/offline-tests.yml` | Add the new test files and run on this branch. |

Not touched: `generate.js`/`server.js` stay deleted; `.vercelignore`, endpoint-safety tests, sign-in and production price block unchanged; early broad search not included; no research-branch merges (files copied individually with their history noted).

## 4. Automated regression tests (all offline, network blocked)
Ported: the 5 + 4 + 3 tests from cardlists (imports adjusted to the single ESM gate; `safe-sold-response` copied only if those 4 still need it), the 4 comps-gate tests, the 3 policy tests.

New handler-level tests (same technique as `tests/dry-run-handler.test.mjs`: every socket blocked, only fake hosts answer, request log inspected):
1. "Likely" identity → zero requests to CardSight, TheCardAPI, eBay/130point; response has no sold statistics and a clear reason.
2. "Needs review" / "rejected" → same.
3. Verified identity, parallel unconfirmed → no sold statistics; no sold-comps request.
4. Verified, numbered, serial unread or stamp mismatch (e.g. `12/50` vs print run 99) → blocked before the request.
5. Verified, numbered, serial confirmed, matching parallel → exactly one allowed sold request (fake host), statistics shown.
6. Visible-name/number conflict with the recognized values → identity needs review, no prices, alternates cleared.
7. `/api/parallel-comps` user pick → items only, no min/median/max, "not a verified estimate" label.
8. Response policy never sets `approvalAllowed` or `autoApproved` true.
9. Security checklist as tests: `api/generate.js` and `server.js` absent; `.vercelignore` contains every required entry; every endpoint that can reach a paid provider has a sign-in check (static scan of `api/*.js`).

Acceptance: all existing CI (module, offline, both browser tests) plus the above pass; Gary's preview checks (signed-out and signed-in, no paid keys) pass; results recorded in `AI_HANDOFF.md` and `MASTER_INVENTORY.md`.

## 5. Risks and trade-offs (for the owner's decision)
- Fewer cards will show prices: "likely" cards (3 of 4 identifiers) lose prices. That is the verified-only rule applied strictly. Recommended, but a product decision.
- "Verified" in main still means the AI read 4 of 4 identifiers with the player; it is not a human or catalog verification. The gate makes pricing as safe as that status, no safer. Strengthening "verified" (catalog match, visual guards) is Priority B later.
- The picker becomes comparison-only, so users cannot get a price by choosing a version.
- Some existing tests may assume old behaviour and need updating; each such change will be listed for review, not silently edited.
- Production stays as it is (price picker blocked) until Gary separately approves a merge.

## 6. Approvals needed, in order
1. ChatGPT review of this proposal.
2. Gary: approve implementing it on `test/pricing-safety-v1` (code changes + branch-only Vercel settings + test builds; no merge, no production change, no paid calls).
3. Later and separately: any merge to `main`.
