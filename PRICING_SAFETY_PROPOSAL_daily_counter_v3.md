# Pricing Safety — Daily Spending Counter v3 (PROPOSED, not implemented)

Prepared 2026-11-29 ~18:55 ET by Claude (builder) after ChatGPT's read-only review of v2 (commit `9a46f56`). Gary approved the revision at 18:44 ET, documentation only.
Earlier versions are kept unchanged: v1 `PRICING_SAFETY_PROPOSAL_daily_counter.md` (`0537307`) and v2 `PRICING_SAFETY_PROPOSAL_daily_counter_v2.md` (`9a46f56`). Everything in v2 stands unless this document replaces it. In particular these carry over unchanged:
- what is counted (v2 §2);
- the restricted credential options (v2 §4);
- the four checks that it's connected to the isolated test database (v2 §5);
- paid access staying disabled (v2 §1).

OpenAI spending is covered separately in `PRICING_SAFETY_PROPOSAL_openai_guard.md`.
Status: PROPOSED, documentation only. No implementation, database change, new credential, paid API call or production change.

## What changed from v2 (ChatGPT's three findings)
| # | Finding | v2 | v3 |
|---|---|---|---|
| G1 | One shared 20-request cap across all paid requests, not per provider | Function summed both providers to 20, but the table allowed `used <= 20` **per provider row**, so the table's own limit was effectively 40 | **One row per day** holds the single total. `used` is checked `between 0 and 20`, and the per-provider columns must add up to `used`. The database itself can't hold more than 20 paid requests for a day (§1) |
| G2 | Stronger kill switch protection against simultaneous requests | Control row read without a lock, so a take already past the check could still be granted after the switch was turned off | Each take locks the control row in **share mode** for its whole transaction. Turning the switch off must wait for in-flight takes, and every take after it sees "off". There's no gap where a new unit is granted after the switch is off (§2) |
| G3 | Proven restricted database permissions | Revokes listed; no proof | Explicit revokes for every role, including the Supabase defaults found below, plus a **permissions test with an exact expected result** that must pass before the switch can be turned on (§3) |

## 0. New fact found (read-only query, isolated test database `wmnrbbht…`, 2026-11-29 18:50 ET)
- **VERIFIED:**
  - The database's default privileges give `anon`, `authenticated` and `service_role` **all table privileges** on every new table in `public`, and **EXECUTE** on every new function.
  - `service_role` has `bypassrls = true`, so row-level security doesn't limit it.
  - None of the three roles can create objects in `public`.
  - The existing `gv_api_usage` table shows these default grants in place; it's protected from `anon` and `authenticated` only by row-level security with no policies.
- **Consequence:** "row-level security on, no policies" (v1/v2) isn't enough. The admin key could still read and change the counter tables directly, and new functions are executable by everyone unless revoked. v3 revokes all of it explicitly (§1) and tests it (§3).
- The existing `gv_api_usage` grants are pre-existing and outside this proposal. They're recorded here so they aren't lost.

## 1. Database objects (TEST migration, isolated test database only, after separate approval)
```sql
-- Migration "gv_billable_daily" (PROPOSED). TEST values hard-coded; Production gets its own migration later.

-- One row per UTC day = ONE shared total for all paid providers (G1).
create table if not exists public.gv_billable_daily (
  day        date    primary key,
  used       integer not null default 0 check (used between 0 and 20),   -- shared cap, enforced by the table itself
  cardsight  integer not null default 0 check (cardsight  >= 0),
  thecardapi integer not null default 0 check (thecardapi >= 0),
  check (cardsight + thecardapi = used)                                   -- the breakdown can't exceed the shared total
);

create table if not exists public.gv_billable_control (
  id             boolean primary key default true check (id),   -- exactly one row
  billable_enabled boolean not null default false,              -- CardSight/TheCardAPI kill switch, starts OFF
  openai_enabled   boolean not null default false,              -- used by the OpenAI guard proposal, starts OFF
  environment    text    not null check (environment = 'isolated-test')
);
insert into public.gv_billable_control (environment) values ('isolated-test') on conflict (id) do nothing;

alter table public.gv_billable_daily   enable row level security;
alter table public.gv_billable_control enable row level security;
-- Remove Supabase's default grants (§0). Nobody but the owner touches these tables directly.
revoke all on table public.gv_billable_daily, public.gv_billable_control
  from public, anon, authenticated, service_role;

create or replace function public.gv_take_billable(p_provider text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c  record;
  ok boolean;
  d  date := (now() at time zone 'utc')::date;
begin
  -- Lock the control row in SHARE mode for this whole call (G2): the kill switch must wait for
  -- in-flight takes, and any take that starts after the switch is committed sees it OFF.
  select billable_enabled, environment into c from public.gv_billable_control where id for share;
  if not found or not c.billable_enabled then
    return jsonb_build_object('ok', false, 'reason', 'disabled', 'environment', c.environment);
  end if;
  if p_provider is null or p_provider not in ('cardsight', 'thecardapi') then
    return jsonb_build_object('ok', false, 'reason', 'bad_provider', 'environment', c.environment);
  end if;
  -- One atomic statement on the single daily row: check and add together (G1).
  insert into public.gv_billable_daily as b (day, used, cardsight, thecardapi)
  values (d, 1, (p_provider = 'cardsight')::int, (p_provider = 'thecardapi')::int)
  on conflict (day) do update
    set used       = b.used + 1,
        cardsight  = b.cardsight  + excluded.cardsight,
        thecardapi = b.thecardapi + excluded.thecardapi
    where b.used + 1 <= 20
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok, false),
    'reason', case when ok then null else 'limit' end, 'environment', c.environment);
end $$;

revoke all on function public.gv_take_billable(text) from public, anon, authenticated, service_role;
-- EXECUTE goes ONLY to the restricted counter role (v2 §4, option C), and only after that role is approved:
-- grant execute on function public.gv_take_billable(text) to gv_billable_counter;
```
- **Simultaneous requests:**
  - All takes for a day update the same single row, and Postgres lets only one change it at a time. Each take sees the total the previous one left, so two takes can't both get the 20th unit.
  - If two takes race to create the day's row, the primary key lets only one insert win. The other goes down the update path, which still checks the limit.
  - No advisory lock is needed any more (v2 used one).
- **Two limits:** the function stops at 20, and the table's `check (used between 0 and 20)` would reject a 21st even if the function were changed by mistake.

## 2. Kill switch (G2)
- **Turning it off:** `set lock_timeout = '5s'; update public.gv_billable_control set billable_enabled = false;`
  - The update has to wait until every take currently in progress has finished. Takes are a single fast statement, and the counter role's connection limit is 5, so the wait is short.
  - Once it commits, every new take re-reads the row and gets `disabled`.
  - If `lock_timeout` is hit, run it again. Nothing is granted while it waits that wouldn't also have been granted just before.
- **What it can't stop:** a unit granted a moment *before* the switch was turned off lets one request go out. That's at most one request per scan in progress, and it's still inside the shared cap of 20. This is stated plainly rather than claimed away.
- **Starts OFF** (`billable_enabled default false`). Turning it on is a separate approval from Gary. Only a database admin can change it, in the Supabase dashboard; neither the counter role nor the API can.
- The server also treats `disabled` as "no" (v2 §6), so the switch works without any redeploy and covers old deployments too (v2 §7 step 1).

## 3. Proving the database permissions are restricted (G3)
**A. Offline (CI, no database):** a text test of the migration file. It must contain:
- the `revoke all on table … from public, anon, authenticated, service_role`;
- the `revoke all on function … from public, anon, authenticated, service_role`;
- `security definer` with `set search_path = public`;
- `check (used between 0 and 20)` and `check (cardsight + thecardapi = used)`;
- `for share` on the control row;
- both switches defaulting to `false`;
- no `create policy` and no `grant` to `anon`, `authenticated` or `service_role`.

**B. Permissions query (isolated test database only, after the migration is approved; read-only).** This must return **exactly** the expected table below, or the switch stays off:
```sql
with roles(r) as (values ('anon'), ('authenticated'), ('service_role'), ('gv_billable_counter')),
     tbls(t)  as (values ('public.gv_billable_daily'), ('public.gv_billable_control'))
select r, t, p, has_table_privilege(r, t, p) as allowed
from roles, tbls, unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
union all
select r, 'gv_take_billable(text)', 'EXECUTE',
       has_function_privilege(r, 'public.gv_take_billable(text)', 'EXECUTE') from roles
union all
select r, 'schema public', 'CREATE', has_schema_privilege(r, 'public', 'CREATE') from roles
order by 1, 2, 3;
```
Expected: `allowed = false` on every row, except `gv_billable_counter` + `gv_take_billable(text)` + `EXECUTE` = `true`. A direct check on `has_function_privilege('public', …)` must also be `false`.

**C. Role attributes:**
```sql
select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolinherit, rolconnlimit
from pg_roles where rolname = 'gv_billable_counter';
-- expected: false, false, false, false, false, false, 5
select count(*) from pg_auth_members where member = 'gv_billable_counter'::regrole;   -- expected: 0
select pg_get_userbyid(proowner), prosecdef, proconfig
from pg_proc where oid = 'public.gv_take_billable(text)'::regprocedure;
-- expected: owner is not gv_billable_counter; prosecdef = true; proconfig contains search_path=public
```

**D. Behaviour tests (isolated test database only, after approval, no paid calls):**
1. Signed in as `gv_billable_counter`: `select * from gv_billable_daily`, `update gv_billable_control …` and `insert into gv_billable_daily …` → permission denied. Calling the function → works.
2. Through the API with the anon key, with a signed-in user's token, and with the admin key: reading either table and calling the function → no rows or permission denied. The admin-key read must be refused because of the explicit revoke, not because of row-level security.
3. Kill switch race: with the switch on, run 30 simultaneous takes while turning the switch off part-way through. Every take that started after the switch committed returns `disabled`, and `used` never exceeds 20.
4. 50 simultaneous takes with the switch on and an empty day → exactly 20 `ok: true`, `used = 20`, and `cardsight + thecardapi = 20`.

**E. Offline code tests** (unchanged from v2 §8, plus): a fake store modelled on the single-row logic, called 50 times at once across both providers, allows exactly 20 combined.

## 4. Rollback
Same order as v2 §7. Step 1 is now `update public.gv_billable_control set billable_enabled = false, openai_enabled = false;`, with `lock_timeout` as in §2. The final cleanup drops the same objects as v2. Production: nothing to roll back.

## 5. Open questions (decided by Gary on ChatGPT's recommendation, 18:43 ET)
- Q1 (v2): keep the **combined** 20 paid requests per day on TEST. Decided.
- Q2 (v2): a separate OpenAI spending guard. Decided, see `PRICING_SAFETY_PROPOSAL_openai_guard.md`.
- Q3 (v2): prefer the restricted database connection (v2 option C) over any admin key, **if it passes testing**. Decided in principle; the test is still to be approved.

## 6. Approvals needed, in order (none given beyond this document)
Unchanged from v2 §10. One addition: before step 6 (turning a switch on), the permissions query (§3 B) and role attributes (§3 C) must match the expected results exactly, and the results are recorded in `AI_HANDOFF.md`.
