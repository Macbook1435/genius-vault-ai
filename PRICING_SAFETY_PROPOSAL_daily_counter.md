# Pricing Safety — Daily Spending Counter (PROPOSED, not implemented)

Prepared 2026-11-29 ~18:30 ET by Claude (builder) at Gary's request ("Prepare", 18:24 ET; scope confirmed 18:25 ET), on ChatGPT's recommendation after its review of `e815dfc`.
Status: PROPOSED, documentation only. No database change, no code change, no paid API call, no new secret and no production change. Read-only facts were checked as noted below. Builds on `PRICING_SAFETY_PROPOSAL_v3.md` section 2 ("Daily ceilings … Needs one small counter table … any database change needs separate approval").

## 0. Facts this proposal relies on (checked 2026-11-29 18:27 ET, read-only)
- **VERIFIED (code, `test/pricing-safety-v1` @ `e815dfc`):** `api/_lib/request-budget.js` defines `takeDailyPricing(store, kind, { limit })` and `DAILY_PRICING_LIMIT = 200`. The store is `null` (only the tests install a fake one), so every paid sold-price request is refused with `daily_budget_unavailable`. `api/scan.js` calls `takeDailyPricing` before the CardSight sold lookup and before the TheCardAPI fallback, after the per-scan cap.
- **VERIFIED (code):** `takeDailyPricing` already fails closed when there's no store, no valid limit, a thrown error, or any answer other than exactly `true`.
- **VERIFIED (Supabase metadata, project "Genius Vault Isolated Test" `wmnrbbht…`):** `gv_api_usage` exists (0 rows, row-level security on). No table or function for a daily pricing ceiling exists. `database/scan-log.sql` shows the house pattern: an RLS table with no policies, plus a `security definer` function granted only to `service_role`.
- **VERIFIED (status board, MASTER_INVENTORY section 0):** general Vercel Previews use the isolated test database with **no admin (service-role) key**, and the paid keys are Production-only.
- **NOT checked:** production database contents and the production limit value. Neither is needed for this TEST proposal.

## 1. What gets added (TEST database only, after separate approval)
One table and one function. No user data is stored.

```sql
-- Migration "gv_pricing_daily" (PROPOSED, isolated test database only)
create table if not exists public.gv_pricing_daily (
  day  date    not null,
  kind text    not null check (kind in ('P')),            -- class P = paid pricing; nothing else accepted
  used integer not null default 0 check (used >= 0 and used <= 1000),
  primary key (day, kind)
);
alter table public.gv_pricing_daily enable row level security;   -- and NO policies: no user can read or write it

create or replace function public.gv_take_pricing(p_kind text, p_limit integer)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_limit integer;
  v_day   date := (now() at time zone 'utc')::date;
  v_ok    boolean;
begin
  if p_kind is distinct from 'P' then return false; end if;
  if p_limit is null or p_limit < 1 then return false; end if;
  v_limit := least(p_limit, 500);          -- hard database ceiling: a code bug can't raise the limit past 500/day
  insert into public.gv_pricing_daily as d (day, kind, used)
  values (v_day, p_kind, 1)
  on conflict (day, kind) do update
    set used = d.used + 1
    where d.used + 1 <= v_limit            -- increments ONLY if the result stays within the limit
  returning true into v_ok;
  return coalesce(v_ok, false);            -- no row returned = limit reached
end $$;

revoke all on function public.gv_take_pricing(text, integer) from public, anon, authenticated;
grant execute on function public.gv_take_pricing(text, integer) to service_role;
```

## 2. Atomic spending limit and simultaneous requests
- **One statement does the check and the increment.** `insert … on conflict do update … where used + 1 <= limit` runs as a single atomic statement. Postgres locks the `(day, kind)` row, so simultaneous scans queue on that row and each one sees the count the previous one left. Two scans can't both take the last unit.
- **First request of the day.** If two scans race to create the day's row, the primary key lets only one insert win. The other falls through to the `do update` branch, which still checks the limit.
- **One unit per paid request.** Each call takes exactly 1 unit, so the caller can't pass a count. The limit counts paid sold-price requests (class P), the same unit as the per-scan cap.
- **The day runs on UTC**, the same as `gv_api_usage`. It resets at 7:00 pm ET in winter and 8:00 pm ET in summer.
- **Hard ceiling in the database.** `least(p_limit, 500)` plus the `used <= 1000` check mean a wrong limit in the code can't lift spending past 500 a day.
- **Units are taken before the call and never refunded.** A paid request that later fails still uses its unit. That's deliberately conservative: a refund path would be a second write that could be abused or go wrong.

## 3. Restricted database permissions
- The table has row-level security on and **no policies**, so the anon key and signed-in users can't read or change it through the API.
- The function is `security definer` with a fixed `search_path`. `execute` is revoked from `public`, `anon` and `authenticated` and granted only to `service_role`. Users can't call it to burn or reset the budget.
- There is no reset, decrement or delete function. Only a database admin can change counts, in the Supabase dashboard.
- The server calls it the same way the existing scan log does (`supabaseRequest('/rest/v1/rpc/gv_take_pricing', { admin: true })`), so the service-role key never reaches the browser.

## 4. Server code change (PROPOSED, `test/pricing-safety-v1` only, after separate approval)
In `api/_lib/request-budget.js`, add a store that is switched on only when **all** of these hold:
1. `GV_DAILY_PRICING_STORE=1` is set (new setting, not a secret, default off);
2. `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are present;
3. `GV_PRICE_LOOKUPS` and the other existing production blocks still apply. The counter doesn't bypass any of them.

`take(kind, 1, limit)` calls the function with a 2-second timeout and returns `true` **only** if the response body is exactly the JSON value `true`. Everything else counts as "no": `false`, `null`, the string `"true"`, an error status, malformed JSON, a timeout or a network error. `takeDailyPricing` already turns "no" into a refusal with a reason. No other part of the scanner changes.

## 5. Failure handling: how pricing stays blocked if the counter is unavailable
| Situation | Result |
|---|---|
| Setting off, or any Supabase variable missing (today's state on every general Preview) | Store not installed → `daily_budget_unavailable` → **no paid pricing**; identification still works |
| Database down, slow (>2 s), or returns an error | `daily_budget_error` → **no paid pricing** for that request |
| Function missing, or permission denied | Error status → `daily_budget_error` → **no paid pricing** |
| Daily limit reached | `daily_budget_reached` → **no paid pricing** until the UTC day changes; the scan explains why |
| Unexpected answer (anything but `true`) | Treated as "no" → **no paid pricing** |
| Counter works and allows the request | The paid request may go ahead **only** if every other gate also passes: exact verified card and parallel, serial confirmed, per-scan cap, sign-in, and the production block |

The counter can only ever say "no" on its own. It never makes pricing possible by itself.

## 6. Offline tests (no network, no database, no keys)
Added to `tests/` and run in CI. They use the existing fake-fetch harness, which blocks every socket.
1. **Adapter:** answers of `true` → allowed. Answers of `false`, `null`, `"true"`, `1`, `{}`, HTTP 401/403/404/500, malformed JSON, timeout and network error → refused, each with the right reason.
2. **Switching on:** the store stays off with the setting missing, with any Supabase variable missing, and with the setting at any value other than `1`.
3. **Scanner pathway:** with a fake counter that says "no", a fully verified exact card makes zero class-P requests. With one that says "yes", exactly one CardSight sold request is made, and a TheCardAPI fallback needs a second "yes".
4. **Simultaneous requests (simulation):** a fake store modelled on the SQL logic, called 250 times at once with limit 200, allows exactly 200. This only checks the code's handling. The real check of the database's atomicity is the TEST database check below.
5. **SQL text check:** the migration file contains the `revoke` from `public, anon, authenticated`, the `grant` to `service_role` only, `security definer`, a fixed `search_path`, `least(p_limit, 500)`, and no `policy`.

**TEST database checks (only after the migration is approved, isolated test database only, no paid calls):**
- 250 simultaneous calls with limit 200 → exactly 200 `true`, and `used = 200`.
- A call with the anon key and one with a signed-in user's token → permission denied.
- `p_kind = 'X'`, `p_limit = 0`, `null` and `99999` → `false`, `false`, `false`, and capped at 500.

## 7. Rollback procedure
- **Fastest, no deploy:** remove `GV_DAILY_PRICING_STORE` (or set it to `0`) on the TEST branch preview. The store turns off and pricing is blocked again, the same as today.
- **Code:** revert the counter commit on `test/pricing-safety-v1`. The store goes back to `null` and pricing stays blocked.
- **Database (isolated test database only):**
  ```sql
  revoke all on function public.gv_take_pricing(text, integer) from service_role;
  drop function if exists public.gv_take_pricing(text, integer);
  drop table if exists public.gv_pricing_daily;
  ```
  The table holds only daily counts, so dropping it loses no user or card data. Run the steps in this order: code or setting off first, then the database.
- **Production:** nothing to roll back. Production isn't touched by this proposal.

## 8. Open questions for review
1. **Lookups or HTTP calls?** One CardSight sold lookup takes 1 unit but can make up to ~8 HTTP calls (review point b on `e815dfc`). Option A: keep counting lookups and lower the limit to fit the plan. Option B: take one unit per HTTP call. Option B is stricter but needs a change at each fetch. Claude suggests deciding this before implementation.
2. **TEST limit.** Keep 200 lookups a day for TEST, or lower it (for example 20) for the first paid test?
3. **Secret placement.** Using the counter on a branch Preview needs the isolated test database's service-role key on that branch only. The status board says general Previews have none. Placing it is a separate approval (Gary) and isn't part of this proposal. Without it, the counter stays off and pricing stays blocked.
4. **Reusing `gv_api_usage` instead of a new table** isn't recommended. Its function only adds and has no limit check, and it's fire-and-forget by design.

## 9. Approvals needed, in order (none given yet beyond this document)
1. ChatGPT (independent) review of this proposal.
2. Gary: approve the migration on the **isolated test database only**.
3. Gary: approve the server code and offline tests on `test/pricing-safety-v1`.
4. Gary: approve placing the isolated test database's service-role key on the TEST branch Preview (question 3).
5. Gary: approve any paid test call, separately, with a stated limit.
6. Later and separately: Production (its own migration, its own limit, and merging to `main`).
