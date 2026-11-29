# Spending Safety — OpenAI Guard (PROPOSED, not implemented)

Prepared 2026-11-29 ~18:55 ET by Claude (builder). Gary decided on ChatGPT's recommendation (18:43 ET) that OpenAI gets its own spending guard, separate from the paid-pricing counter, and approved writing it up at 18:44 ET, documentation only.
Named `PRICING_SAFETY_PROPOSAL_*` so the existing deploy rule (`PRICING_SAFETY_PROPOSAL*.md` in `.vercelignore`) keeps it off the live site. It isn't about pricing.
Status: PROPOSED, documentation only. No implementation, database change, new credential, paid API call or production change.
Related: `PRICING_SAFETY_PROPOSAL_daily_counter_v3.md`. This guard reuses its control table and its four isolated-test-database checks (v2 §5), but has **its own** switch and daily limit.

## 0. Facts checked (read-only, code @ `e815dfc`)
- **VERIFIED:**
  - Every OpenAI request goes through one function, `askVision()` in `api/scan.js`, via `openai.chat.completions.create`. It's called from 7 places: main reading, tiebreak, serial-photo retry, copyright close-up, and three other checks.
  - Every request sets `max_tokens`.
  - Images are sent at `detail: "high"`.
  - On a 429, `askVision` retries up to 2 more times itself.
  - The models are `OPENAI_VISION_MODEL` (default `gpt-4o-mini`) and `OPENAI_TIEBREAK_MODEL` (default `gpt-4o`). Both can be changed by a setting.
  - The client is created with no `maxRetries` setting.
- **NOT verified:**
  - The OpenAI library may make its own extra retries by default on top of `askVision`'s. Its documented default is 2, which needs confirming against the installed version.
  - The maximum number of OpenAI requests one scan can make. To be measured with the offline harness, whose fake OpenAI records every call.
  - Which spending limits the OpenAI account offers today. Gary checks the OpenAI dashboard; it's not assumed here.
  - Whether TEST previews have an OpenAI key at all. The status board says the paid keys are Production-only; that wasn't re-checked.

## 1. What the guard does
1. **One unit per OpenAI request attempt,** taken before sending, inside `askVision`. Every `askVision` retry takes its own unit. The library's own retries are turned off (`maxRetries: 0`) so no request can be sent without being counted.
2. **Per-scan cap:** a maximum number of OpenAI requests per scan, added to `SCAN_CAPS` in `request-budget.js` as `"AI:openai"`. The value is the measured maximum from the passing pathway tests, rounded up by 1, and is recorded with the measurement. Once a scan reaches it, no more requests are sent and the scan returns what it has, marked as such.
3. **Daily cap (TEST):** its own counter row, separate from the 20 paid pricing requests. Proposed TEST value: **60 OpenAI requests a day**, which is roughly 10–20 scans depending on the measured per-scan maximum (open question O1). The cap is hard-coded in the TEST migration, as with the pricing counter.
4. **Its own kill switch:** `openai_enabled` in `gv_billable_control`. It starts **OFF** and is separate from `billable_enabled`, so either can be stopped without the other.
5. **Model allowlist:** only `gpt-4o-mini` and `gpt-4o` are accepted. Any other value in `OPENAI_VISION_MODEL` or `OPENAI_TIEBREAK_MODEL` is refused, so a setting change can't switch to a more expensive model.
6. **Token ceiling unchanged:** `max_tokens` stays on every request, and a test makes sure no request goes out without it.
7. **Account-level backstop (Gary, in the OpenAI dashboard, optional):** set whatever spending limit or alert the account offers on the key the scanner uses. That's a second safety net, not the main one.

## 2. Database objects (TEST migration, isolated test database only, after separate approval)
Same pattern and the same permissions proof as the pricing counter (v3 §1–§3): one row per day, the explicit revokes, and EXECUTE only for the restricted counter role.
```sql
create table if not exists public.gv_openai_daily (
  day  date    primary key,
  used integer not null default 0 check (used between 0 and 60)   -- TEST cap, enforced by the table itself
);
alter table public.gv_openai_daily enable row level security;
revoke all on table public.gv_openai_daily from public, anon, authenticated, service_role;

create or replace function public.gv_take_openai()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; ok boolean; d date := (now() at time zone 'utc')::date;
begin
  select openai_enabled, environment into c from public.gv_billable_control where id for share;  -- kill switch, share-locked
  if not found or not c.openai_enabled then
    return jsonb_build_object('ok', false, 'reason', 'disabled', 'environment', c.environment);
  end if;
  insert into public.gv_openai_daily as o (day, used) values (d, 1)
  on conflict (day) do update set used = o.used + 1 where o.used + 1 <= 60
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok, false),
    'reason', case when ok then null else 'limit' end, 'environment', c.environment);
end $$;
revoke all on function public.gv_take_openai() from public, anon, authenticated, service_role;
-- grant execute on function public.gv_take_openai() to gv_billable_counter;   -- only after that role is approved
```

## 3. Failure handling
| Situation | Result |
|---|---|
| Guard not configured, any isolated-test-database check fails, or switch OFF (the default) | **No OpenAI request** → the scan stops with a clear "AI reading unavailable" message. **On TEST this means no scanning at all** until the guard is approved and switched on. That's deliberate: it fails closed |
| Database down, slow (>2 s), permission denied, malformed answer, wrong `environment` | **No OpenAI request** for that attempt |
| Daily cap reached | **No OpenAI requests** until the UTC day changes; the scan says why |
| Per-scan cap reached | No further requests in that scan; it returns what it has, marked |
| Model not on the allowlist | Request refused before sending |
| Guard allows | Request sent, with `max_tokens` and the library's retries off |

**Production:** not changed by this proposal. Production's OpenAI protection stays what it is today until a separate production proposal is approved.

## 4. Offline tests (no network, no database, no keys)
1. Every `askVision` attempt takes exactly one unit before sending. With 2 forced 429s, that's 3 units and 3 fake requests. A refused unit means zero requests reach the fake OpenAI.
2. The OpenAI client is created with `maxRetries: 0`, checked on the object the scanner actually uses.
3. Measurement: run all pathway tests, record the largest number of OpenAI requests in one scan, and check the `"AI:openai"` cap equals that maximum + 1.
4. The per-scan cap stops further requests and the response is marked.
5. The model allowlist: an unknown model in either setting → zero requests.
6. Every recorded fake request has `max_tokens` set.
7. Guard off, unavailable, erroring or at the limit → zero OpenAI requests and a clear message. A fake store modelled on the SQL, called 100 times at once, allows exactly 60.
8. The migration text: the explicit revokes, `for share`, `check (used between 0 and 60)`, the switch defaulting to `false`, and no policies or grants to `anon`, `authenticated` or `service_role`.

**Isolated test database checks (after approval, no paid calls):** the same permissions query and role-attribute checks as the counter v3 §3 B–C, extended to `gv_openai_daily` and `gv_take_openai()`; 100 simultaneous takes → exactly 60 `ok: true`; the kill switch race test.

## 5. Rollback
1. `update public.gv_billable_control set openai_enabled = false;` This is instant and covers every deployment. On TEST, scanning then stops, which is the safe state.
2. Then the same order as the counter: revoke the role, change the Vercel setting and redeploy and check, revert the code, and finally `drop function if exists public.gv_take_openai(); drop table if exists public.gv_openai_daily;`.

## 6. Open questions
- **O1.** TEST daily OpenAI limit: 60 requests (proposed), or set it after measuring the per-scan maximum?
- **O2.** Should the identification calls that happen before pricing get priority, so a scan never runs out partway? (For example, reserve the main reading's units first.)
- **O3.** Should the TEST deployment use its own OpenAI project and key with its own account limit? That would be a new credential and a separate approval.

## 7. Approvals needed, in order (none given beyond this document)
1. ChatGPT independent review.
2. Gary: the TEST migration (table, function, switch off) on the isolated test database only. It can go together with the counter migration if both are approved.
3. Gary: the server code and offline tests on `test/pricing-safety-v1`.
4. Gary: turning `openai_enabled` on for TEST, with the stated limit, after the permissions checks pass.
5. Later and separately: Production.
