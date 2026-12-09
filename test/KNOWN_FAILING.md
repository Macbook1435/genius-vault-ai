# Known failing legacy scripts (documented 2026-12-09)

These three scripts in `test/` are **not** part of the CI workflow, and they also fail on the unchanged commit
`dc7af33`. Nothing in the release-year work touched them. They are recorded here so their state is never mistaken
for a regression, and so they can be repaired or retired deliberately.

| Script | First error on dc7af33 and today | Likely cause (not yet investigated in depth) |
|---|---|---|
| `test/serial-photo.mjs` | `AssertionError` at line 16: expected count differs (actual 4) | The serial close-up retry was changed after this script was written. Its expected request count is out of date. |
| `test/sold-records.mjs` | `Error: Paid request not sent (no_spend_guard)` at line 23 | The 2026-12-08 spending guard requires a per-scan guard, and this script calls the paid path without one. That is correct fail-closed behaviour; the script needs a test guard. |
| `test/unit.mjs` | `TypeError: Cannot read properties of null (reading 'id')` at line 114 (`findSubset(... "FC-7" ...)`) | The Signature Class checklist no longer resolves `FC-7` to a single subset. Expectation or checklist drift. |

Do not delete or "fix" these by changing expected values without the owner's review.
