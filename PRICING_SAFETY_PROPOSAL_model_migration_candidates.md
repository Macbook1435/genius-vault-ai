# Scanner AI Model Migration — Replacement Candidates (RESEARCH ONLY, nothing chosen)

Prepared 2026-11-30 ~18:40 ET by Claude (builder). Read-only research approved by Gary at 18:27 ET, on ChatGPT's request: find a **genuinely different** vision-capable model for independent double-checking, and compare image recognition, serial-number accuracy requirements, API compatibility, pricing and retirement schedules.
**Accuracy on Gary's real cards is UNVERIFIED for every candidate** until an approved benchmark runs (Stage two / Phase B, on hold). No paid calls, no code changes, no deployments.
**Disclosure:** Claude, the builder writing this, is made by Anthropic, and Anthropic models are among the candidates. They're listed with the same facts as the others. Choosing between companies is left to the benchmark and to Gary and ChatGPT.
Builds on `PRICING_SAFETY_PROPOSAL_model_migration.md` (section 2, options M1 and M2). Planning deadline: **Jan 14, 2027**.

## 1. What the scanner needs from each reader
- Reads card photos at high detail: tiny serials such as `157/250`, colour and finish of parallels, card numbers, copyright lines.
- Returns strict JSON against a schema. Today that's `response_format: json_schema`, with a short answer limit per call (100–1200 tokens).
- **Two readers that make independent mistakes.** Two models from the same company may share training data and blind spots, so a different company gives stronger independence. Even two very different models aren't a guarantee; only the benchmark shows how often they're wrong *together*.
- Not retiring before about mid-2027, so we don't have to migrate again straight away.

## 2. Candidates (facts from each company's official pages, read 2026-11-30)
| Role / option | Model | Company | Image input | Price per 1M tokens (in / out) | Retirement notice found? | API change for the scanner |
|---|---|---|---|---|---|---|
| Fast reader (OpenAI's named replacement) | `gpt-6-luna` | OpenAI | Yes ("all latest OpenAI models support … image input") | $0.10 / $0.50 | None found | Same SDK and Chat Completions; reasoning model, so token parameter and reasoning effort need checking |
| Strong reader, same company (S1) | `gpt-6.1-terra` ("fast, efficient model for visual reasoning") | OpenAI | Yes (same statement) | $1.00 / $5.00 | None found | Same SDK; no new key |
| Strong reader, same company, larger (S1b) | `gpt-6.2-sol` | OpenAI | Yes | $2.00 / $10.00 | None found | Same SDK; no new key |
| Strong reader, different company (S2) | Gemini 3.x Flash / Flash-Lite family (e.g. Gemini 3.5 Flash-Lite) | Google | Yes (priced for text / image / video) | Flash-Lite $0.30 / $2.50 | **Not checked** | New SDK or REST call, **new API key (new secret)**, different JSON-schema feature |
| Strong reader, different company (S3) | Claude Haiku 5.5 / Claude Sonnet 5.5 | Anthropic | Yes ("all current models support text and image input … vision") | Haiku $0.10 / $0.50 (prompts up to 100K); Sonnet $2 / $10 | **Not checked** | New SDK or REST call, **new API key (new secret)**, different structured-output feature |

Notes:
- OpenAI's deprecation list has **no entries** for `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.1-sol` or `gpt-6.2-sol`. Several older models are being moved onto the GPT-6 family (e.g. `gpt-5-mini` → `gpt-6.1-terra` on Dec 11, 2026), which suggests GPT-6 is the current line, though that's not a guarantee.
- OpenAI also has a **feature** retirement on Jan 11, 2027: GPT-5.2, GPT-5.4 and GPT-5.4 mini with EU data residency and `service_tier: fast` / `priority`. The scanner doesn't use these.
- Image token rules for `gpt-6-luna` and `gpt-6.1-terra` weren't found in OpenAI's vision guide tables, so photo cost and "what the model sees" are **unknown** for them (the 768 px finding was for GPT-4o only). Google's and Anthropic's image handling wasn't researched.
- Google's price list includes a model whose introductory price rises on Dec 1, 2026 (Gemini 4 Argon, $2 → $4 input). It shows Google prices can change soon after launch; re-check prices on the day of any approval.

## 3. Options for the two readers
| Option | Fast reader | Strong reader | Independence | Extra work and approvals |
|---|---|---|---|---|
| **M1** | gpt-6-luna | gpt-6-luna (different reasoning effort) | Weakest: same model. The new same-model rule already stops it counting as two confirmations, so many cards would end up "needs review" | None beyond the OpenAI switch |
| **M2-a** | gpt-6-luna | **gpt-6.1-terra** | Medium: same company, different model. The same-model rule allows it | Smallest change: same SDK, same key |
| **M2-b** | gpt-6-luna | **Gemini Flash-family** | Strongest on paper: different company | New integration code, new key (Gary approval), prompt and schema adapted, guard and allow-list extended |
| **M2-c** | gpt-6-luna | **Claude Haiku 5.5 or Sonnet 5.5** | Strongest on paper: different company | Same as M2-b |

## 4. Recommendation (for review; nothing chosen)
1. **Make the shutdown deadline safe first, with the least change:** plan M2-a (gpt-6-luna + gpt-6.1-terra) as the main migration path, because it needs no new key and only small code changes before Jan 14.
2. **Benchmark one different-company option alongside it** (M2-b or M2-c) on the same 30 cards. If it catches errors that M2-a misses, add it as the independent double-check after the deadline is safe, behind its own approval and new key.
3. Keep every pass/fail rule from `MASTER_INVENTORY.md` section 11. Add one measure: **how often the two readers are wrong together** (shared mistakes). That's the real test of independence.
4. Rough benchmark cost (upper bounds, assumptions not checked): each new option is about $0.01–0.05 per scan at the listed prices, so 90 scans per option is a few dollars. That fits the proposed $15 cap if no more than three options are tested; otherwise the cap needs raising, which is Gary's call.

## 4a. ChatGPT's direction (2026-11-30 18:28 ET, recorded; no model approved)
- **Accuracy over cost.** An inexpensive model may do the initial scan; a **stronger, genuinely different** model does the verification, and **both must pass the benchmark**.
- If either model cannot confirm the exact card, parallel, or serial number where applicable, **withhold pricing. No guessing.**
- So the M2-b / M2-c (different company) verifier is the preferred target. M2-a (gpt-6.1-terra) stays as the deadline fallback if a different-company verifier isn't approved and proven before Jan 14, 2027. No replacement model is approved yet.

## 5. Still to check before choosing (read-only unless stated)
- Google's and Anthropic's retirement schedules for the chosen models, and their image sizing and token rules.
- `gpt-6-luna` and `gpt-6.1-terra`: the token-limit parameter and reasoning-effort behaviour on short answers.
- Whether the alias behaviour on Jan 14 matches the inference recorded on 2026-11-30 (ChatGPT to cross-check).
- Any new company's API key is a **new secret**: Gary's separate approval, TEST only.

## Sources (official pages read 2026-11-30)
- OpenAI models: `developers.openai.com/api/docs/models.md`; pricing: `…/pricing.md`; deprecations: `…/deprecations.md`.
- Google: `ai.google.dev/gemini-api/docs/pricing`, `…/gemini-3`, `…/latest-model`.
- Anthropic: `platform.claude.com/docs/en/models/overview`, `…/about-claude/pricing`, `…/models/haiku-5-5/overview`.

## 6. Three things kept apart (ChatGPT's request, 2026-11-30 18:29 ET)
A model that looks great on paper is **unverified for us** until it passes our benchmark.

### 6a. Documented capabilities (from each company's own pages; not tested by us)
| Model | Company | Documented | Not documented / not checked |
|---|---|---|---|
| `gpt-6-luna` | OpenAI | Image input; structured outputs; Chat Completions; reasoning model (default effort medium); no retirement notice | Image sizing/token rule; whether `max_tokens` works; reasoning vs short answer limits |
| `gpt-6.1-terra` | OpenAI | Image input; "visual reasoning" in its description; no retirement notice | Same unknowns as gpt-6-luna |
| `gpt-6.2-sol` | OpenAI | Image input; no retirement notice | Same unknowns |
| Gemini Flash family (e.g. 3.5 Flash-Lite) | Google | Image input (priced for text/image/video) | Retirement schedule; image rules; structured-output details |
| Claude Haiku 5.5 / Sonnet 5.5 | Anthropic | Image input ("all current models support text and image input … vision") | Retirement schedule; image rules; structured-output details |

### 6b. Expected costs (list prices per 1M tokens, read 2026-11-30; per-scan figures are ESTIMATES)
| Model | Input / output | Per-scan estimate | Basis |
|---|---|---|---|
| Today: gpt-4o-mini + gpt-4o | $0.15/$0.60 and $2.50/$10.00 | ≤ $0.039 (≤ $0.12 with all retries) | Measured requests + documented image rules (offline, `eb5a31e`) |
| gpt-6-luna | $0.10 / $0.50 | ~ $0.01 or less | ASSUMED image rule (not published for this model); excludes reasoning tokens |
| gpt-6.1-terra | $1.00 / $5.00 | not estimated | image rule unknown |
| gpt-6.2-sol | $2.00 / $10.00 | not estimated | image rule unknown |
| Gemini 3.5 Flash-Lite | $0.30 / $2.50 | not estimated | image rule not researched |
| Claude Haiku 5.5 / Sonnet 5.5 | $0.10/$0.50 (prompts ≤100K) / $2/$10 | not estimated | image rule not researched |
Accuracy comes before cost (ChatGPT, 18:28 ET); cost only decides between options that are equally accurate.

### 6c. Real accuracy on our cards — UNVERIFIED for every candidate
- Nothing above says how well any model reads **our** cards: tiny serials, colour lookalikes, holder glare, card numbers like BCP-1 vs BCP-11.
- Only the approved real-card benchmark (Phase B, 30 cards × 3 runs, pass/fail rules in `MASTER_INVENTORY.md` section 11, plus the shared-mistakes measure) can establish it. **Stage two is on hold**, so every candidate stays UNVERIFIED.

## 7. Rejected or set-aside candidates (kept so this research is never repeated)
| Model(s) | Decision | Reason (source) |
|---|---|---|
| `gpt-4o` / `gpt-4o-2024-08-06` / `gpt-4o-2024-11-20` | REJECTED | Shutdown Jan 14, 2027 (OpenAI deprecations page). The scanner's current strong reader; must be replaced |
| `gpt-4o-mini` / `gpt-4o-mini-2024-07-18` | REJECTED | Shutdown Jan 14, 2027. The scanner's current fast reader; must be replaced |
| `gpt-4o-2024-05-13` | REJECTED | Already shut down Oct 23, 2026 |
| `gpt-4.1`, `gpt-4.1-mini` | REJECTED | Shutdown Jan 14, 2027 |
| `gpt-4.1-nano` | REJECTED | Shut down Oct 23, 2026 |
| `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`, `o3`, `o3-pro` | REJECTED | Shutdown Dec 11, 2026 (before our deadline) |
| `gpt-5.1`, `gpt-5.4-nano` | REJECTED | Shutdown Apr 1, 2027 (too soon after migrating) |
| `o4-mini`, `o3-mini`, `o1`, `gpt-4-turbo`, `gpt-3.5-turbo` family | REJECTED | Already shut down (Sep–Oct 2026) |
| `gpt-5.2`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.5` | SET ASIDE | No standard-API retirement notice found, but older generation; OpenAI is moving older models onto GPT-6. Revisit only if a GPT-6 candidate fails |
| `gpt-5.6-luna` ($0.20/$1.20), `gpt-5.6-terra` ($2/$12) | SET ASIDE | Older generation, and dearer than their GPT-6 counterparts (`gpt-6-luna` $0.10/$0.50, `gpt-6.1-terra` $1/$5) |
| `gpt-6.2-astra`, `gpt-6-astra` ($8/$40 for 6.2) | SET ASIDE | Top-end reasoning models, not needed for a first benchmark; can be added if the shortlisted verifiers fall short (accuracy before cost) |
| gpt-6-luna used as BOTH readers (option M1) | REJECTED as the verifier | Not independent; the new same-model rule already refuses it as two confirmations |
| Codex, Cyber, search-preview, deep-research, audio/realtime, image-generation models (OpenAI and Google, incl. Gemini image models / "Nano Banana") | REJECTED | Wrong purpose (not general image-reading models) |
| Gemini 4 Argon | SET ASIDE | Top-end model; introductory price ends Dec 1, 2026 ($2→$4 input, $10→$20 output); add later only if needed |
| GPT-6.1 Sol, GPT-6 Sol, Chat Latest | SET ASIDE | Not shortlisted: gpt-6.1-terra is OpenAI's model described for visual reasoning; Chat Latest is a ChatGPT alias, unsuitable for a fixed, tested setup |
