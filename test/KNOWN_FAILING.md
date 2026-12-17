# Known failing legacy scripts (updated 2026-12-10). TRACKED SEPARATELY: not fixed, by owner/reviewer decision.

These three scripts (four until 2026-12-12) in `test/` are **not** part of the CI workflow. All of them also fail on the unchanged commit
`dc7af33` (verified 2026-12-10). They are recorded here so their state is never mistaken for a regression, and so
they can be repaired or retired deliberately. Do not delete or "fix" them by changing expected values without the
owner's review.

| Script | First error on dc7af33 and today | Cause (investigated 2026-12-10, read-only) | Proposed fix (needs approval) |
|---|---|---|---|
| `test/sold-records.mjs` | `Paid request not sent (no_spend_guard)` | The spending guard (2026-12-08) correctly refuses paid calls without a per-scan guard. A throwaway copy wrapped in a test guard passes every check. | Add a test guard to the script. No code change. Note: one sold-price lookup takes 9 CardSight units. |
| `test/unit.mjs` | `TypeError` line 114 (`findSubset(... "FC-7" ...)`) | Checklist data marks all 16 Signature Class insert sets `rookie: false`; a saved source says they hold "rookies and veterans", so the conflict rule refuses a rookie read. | Mark those subsets' rookie status as mixed (not true/false). Needs a second source first (1 of 4 saved sources says it). |
| `test/ui-contract.cjs` | `SyntaxError: "undefined" is not valid JSON` (no saved collection) | Not yet investigated. Missed by the 2026-12-09 package, which ran only `.mjs` scripts. | To investigate. |


## Repaired

- `test/serial-photo.mjs` (2026-12-12, Gary-approved on reviewer recommendation): expectations updated to the
  corner-first retry (4 crops, 3 extra images), plus the strip fallback (4 requests, 10 crops), the side-targeted
  retry (3 crops, 2 requests) and its no-read case (at most 4 requests). Passes. No product code changed for it.
