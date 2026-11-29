# Spending Safety — OpenAI Guard v2 (PROPOSED, not implemented)

Prepared 2026-11-29 ~19:00 ET by Claude (builder) after ChatGPT's review of v1 (commit `d9ce243`). Gary approved 18:52/18:53 ET, documentation only.
v1 `PRICING_SAFETY_PROPOSAL_openai_guard.md` is kept unchanged. Everything in v1 stands unless replaced below.
Status: PROPOSED, documentation only. No implementation, database change, credential, paid API call or production change.

## What changed from v1
| # | Finding (ChatGPT) | v1 | v2 |
|---|---|---|---|
| I1 | Measure actual request usage offline before approving a daily limit | Proposed 60/day | **The daily limit is PROVISIONAL and unset** until the offline measurement (§2) is done and reviewed. The 60 in v1 is only a placeholder. The TEST migration isn't written with a number until Gary approves one |
| I2 | Cap input size | Not covered | Images are shrunk before sending, with fixed limits on image count, pixel size and bytes per request (§3) |
| I3 | Cap output tokens | "Keep `max_tokens`" | A fixed `max_tokens` per call type, a ceiling of 1200 enforced in code, and a test (§4) |
| I4 | Control retries and estimated cost | Retries counted; no cost estimate | Retries fully counted with the library's own retries off; a worst-case cost formula from measured numbers and published prices read on the day (§5) |

## 0. Facts checked (read-only, code @ `e815dfc`)
- **VERIFIED:**
  - Uploads are accepted up to **25 MB per file** (`formidable` `maxFileSize`).
  - Images are sent as base64 data URLs at `detail: "high"`.
  - A search of `api/scan.js` found no downscaling step before the main request. Shrinking is used only for the copyright close-up crops. To be confirmed in the harness.
  - `max_tokens` per call type: main reading **1200**, a second reading 800, tiebreak 500, serial photo 180, copyright close-up 160, and two short checks at 150 and 100.
  - `askVision` makes up to 2 extra attempts on a 429.
- **NOT verified:** the OpenAI library's default retries (documented as 2; to be confirmed on the installed version); real token use per request (needs a paid call or the account's usage page, so not done); current OpenAI prices.

## 1. Retries (I4)
- Library retries are turned off (`maxRetries: 0`), so only `askVision`'s own retries happen.
- `askVision` keeps **at most 2 retries**, and only for 429. Other errors aren't retried.
- **Every attempt takes a unit before it's sent** (v1 §1).
- Worst case per request type: 3 attempts. All of them count toward both the per-scan and daily caps.

## 2. Offline measurement (I1) — no network, no keys
1. Run every scan pathway test with the fake OpenAI, which records each request: model, number of images, bytes per image, pixel size and `max_tokens`.
2. Report per scan pathway: the number of requests with no retries, the number with every request hitting 2 retries, the largest images sent, and the total of `max_tokens`.
3. Set the per-scan cap to the no-retry maximum + 2 (room for one retried request). Record the reasoning in `AI_HANDOFF.md`.
4. Propose the TEST daily limit as (scans per day Gary wants on TEST) × (per-scan cap). It stays **PROVISIONAL** until ChatGPT reviews and Gary approves the number.

## 3. Input size caps (I2)
Applied in one place, just before `askVision` sends:
- **Pixel size:** each image is resized (with `jimp`, already a dependency) so its longer side is **at most 2048 px**, then re-encoded as JPEG at a fixed quality. Proposed value, to be checked on the real-card test images for any loss of reading accuracy before approval.
- **Images per request:** at most **4**. That's front, back and up to 2 close-ups, to be confirmed against the largest the harness records.
- **Bytes per request:** after resizing, the total image data must be under **8 MB**, or the request isn't sent and the scan says the photo is too large.
- **Upload limit:** proposed to come down from 25 MB to **15 MB per file**, with at most 2 files per scan. That's a small, separately reviewed change.
- Accuracy comes first: if the harness or the real-card images show resizing hurts reading, the 2048 px value is raised, not hidden.

## 4. Output token caps (I3)
- Each call type keeps a fixed `max_tokens` (values in §0). `askVision` refuses any request without `max_tokens` or above **1200**, which is the current largest.
- Tests: every recorded fake request has `max_tokens` set and at most 1200, and a request above 1200 is refused before sending.

## 5. Estimated cost control (I4)
No prices are written into this proposal. They change and aren't verified here.
- **Worst-case formula per scan:** sum over requests in the per-scan cap of (input tokens for the resized images and prompt + `max_tokens`) × that model's published price per token.
- **Input tokens:** estimated from the image pixel sizes using OpenAI's published image-token rules, read and cited **on the day of approval**. They're checked later against the account's real usage page after the first approved TEST scans.
- **Daily worst case** = per-scan worst case × scans allowed per day. Gary approves the daily limit with this figure in front of him.
- **Model allowlist** (v1) stops a setting switching to a pricier model. The tiebreak model (`gpt-4o`) is the most expensive call and stays capped at 500 tokens.

## 6. Tests added to v1 §4
- Resizing: a 6000 × 4000 fake image arrives at the fake OpenAI at no more than 2048 px on its longer side; more than 4 images, or over 8 MB, means zero requests and a clear message.
- Retries: with the library's retries off and 2 forced 429s, that's exactly 3 attempts and 3 units. A non-429 error means 1 attempt.
- Output tokens: as in §4.
- Measurement report: produced by the test run as a file, committed with the results.

## 7. Approvals needed, in order
1. ChatGPT review.
2. Gary: the offline measurement and resize-accuracy check (code on `test/pricing-safety-v1`, no network, no keys).
3. Gary: the provisional daily limit, chosen from the measurement and cost formula.
4. Then v1 §7 steps 2–5, unchanged.
