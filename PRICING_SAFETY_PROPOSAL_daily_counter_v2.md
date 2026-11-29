# Pricing Safety — Daily Spending Counter v2 (PROPOSED, not implemented)

Prepared 2026-11-29 ~18:40 ET by Claude (builder) after ChatGPT's review of v1 (commit `0537307`). Gary said "Proceed" at 18:32 ET: revise to cover all five findings, keep v1 for the record, documentation only.
v1 (`PRICING_SAFETY_PROPOSAL_daily_counter.md`) is kept unchanged for history. Everything in v1 still stands unless this document replaces it.
Status: PROPOSED, documentation only. No implementation, no database change, no new credential, no paid API call and no production change. **Paid access stays disabled.**

## What changed from v1 (ChatGPT's five findings)
| # | Finding | v1 | v2 |
|---|---|---|---|
| F1 | Count every billable HTTP request, including retries and billable catalog requests | 1 unit per sold-price lookup (a lookup can make ~8 HTTP calls) | 1 unit per outbound HTTP request to CardSight or TheCardAPI: identify, find-by-details, card info, every sold-price page, and every 429 retry. The unit is taken **before** each request, at the single place where that request is sent (section 2) |
| F2 | Start at 20 billable requests/day on TEST, not 500 | Code limit 200, database hard cap 500 | TEST limit 20, **hard-coded in the TEST migration** (database cap 20 and check `used <= 20`); the code can't ask for more (section 3) |
| F3 | Don't add the database admin key; investigate a more restricted credential | Server calls the function with the service-role key | No admin key. Options investigated in section 4; recommended: a dedicated database login role that can do nothing except run the counter function. That credential isn't created now (needs separate approval) |
| F4 | Rollback must account for Vercel setting changes needing a redeploy | "Remove the setting" listed as the fastest step | The fastest step is now a **database kill switch** that works at once for every deployment, old ones included. Changing a Vercel setting is followed by a redeploy and a check (section 7) |
| F5 | The counter must verify it's connected to the isolated test database | Not checked | Four separate checks: deployment environment, branch, project ref in the connection, and a marker inside the database. Any mismatch turns pricing off (section 5) |

## 0. Facts checked (read-only, 2026-11-29 18:27–18:38 ET)
- **VERIFIED (code @ `e815dfc`):**
  - Every CardSight request goes through one function, `call()` in `api/cardsight.js`. It already counts every request, retries on 429 at most twice, and each retry is counted. The scanner uses it for identify, find-by-details, card info and sold prices.
  - TheCardAPI has one request site, `fetchCardApiSales` in `api/_lib/cardapi-sales.js`.
  - `api/_lib/request-budget.js` has no store connected (`null`), so paid pricing is refused today.
- **VERIFIED (Supabase metadata, "Genius Vault Isolated Test", project ref `wmnrbbhtbezrpcsxmzmx`):** no pricing counter table or function exists. `gv_api_usage` exists (0 rows).
- **VERIFIED (Supabase docs, "Migrating to publishable and secret API keys"):** a project can have several named secret keys, one per backend component, so each can be rotated separately. A secret key still replaces the `service_role` key, so it has the same full power. That's why named secret keys don't satisfy F3 on their own.
- **VERIFIED (`api/package.json`):** the API depends on `formidable`, `openai` and `jimp`. There's no Postgres driver.
- **NOT verified (to confirm during the approved investigation, isolated test database only):** whether this project's connection pooler accepts a custom login role; the exact connection format; and whether a direct connection from Vercel works reliably within the 2-second timeout.

## 1. Paid access stays disabled
Building this counter does not turn paid pricing on. On TEST:
- the paid keys are Production-only (status board), so a TEST deployment has no CardSight or TheCardAPI key to spend with;
- the counter is off unless every check in section 5 passes;
- turning paid pricing on for any test is a separate approval from Gary, with a stated limit, and isn't requested here.

## 2. What is counted (F1)
- **One unit = one outbound HTTP request to a billable provider**: CardSight (`api.cardsight.ai`, every endpoint) and TheCardAPI (`thecardapi.com`).
- **Taken before sending, at the single place each request is sent.** That's `call()` for CardSight (once per attempt, so each 429 retry takes its own unit) and `fetchCardApiSales` for TheCardAPI. If the unit is refused, the request is **not sent**. The scan carries on without that information, and paid pricing is reported as blocked with a reason.
- **Per-scan caps stay the same** (`request-budget.js`). They count lookups. The daily counter counts HTTP requests. Both must allow a request before it's sent.
- **Units are never refunded**, as in v1. A failed request still used its unit.
- **What 20 a day means in practice:** one fully priced scan can use about 1 identify + up to 2 find-by-details + 1 card info + up to ~8 sold-price pages + any 429 retries + up to 1 TheCardAPI request, so roughly 13 or more. That's about one priced scan a day on TEST. That's deliberate for a first test.
- **Not counted:** OpenAI. It's billed by usage rather than per request, and it's needed for identification itself. Its spending is controlled by the existing OpenAI account limits (open question Q2).
- **Effect on identification in TEST:** CardSight identify and catalog checks would also need a unit, so once the 20 are used up, catalog-assisted identification stops for the day as well. The scanner still returns the AI reading, marked unverified. Production behaviour is decided separately and isn't changed by this proposal.

## 3. Database objects (TEST migration, isolated test database only, after separate approval)
```sql
-- Migration "gv_billable_daily" (PROPOSED). TEST values are hard-coded; Production gets its own migration later.
create table if not exists public.gv_billable_daily (
  day      date not null,
  provider text not null check (provider in ('cardsight', 'thecardapi')),
  used     integer not null default 0 check (used >= 0 and used <= 20),
  primary key (day, provider)
);
create table if not exists public.gv_billable_control (
  id          boolean primary key default true check (id),      -- exactly one row
  enabled     boolean not null default false,                   -- starts OFF; turning it on is a separate approval
  environment text    not null check (environment = 'isolated-test')
);
insert into public.gv_billable_control (enabled, environment) values (false, 'isolated-test')
  on conflict (id) do nothing;
alter table public.gv_billable_daily   enable row level security;   -- no policies on either table
alter table public.gv_billable_control enable row level security;

-- One unit per billable HTTP request. Returns the environment marker so the server can check it (F5).
create or replace function public.gv_take_billable(p_provider text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c   public.gv_billable_control%rowtype;
  ok  boolean;
  d   date := (now() at time zone 'utc')::date;
begin
  select * into c from public.gv_billable_control where id;
  if not found or not c.enabled then
    return jsonb_build_object('ok', false, 'reason', 'disabled', 'environment', c.environment);
  end if;
  if p_provider is null or p_provider not in ('cardsight', 'thecardapi') then
    return jsonb_build_object('ok', false, 'reason', 'bad_provider', 'environment', c.environment);
  end if;
  -- Single atomic check-and-increment, shared across both providers' rows by summing today's total.
  perform pg_advisory_xact_lock(hashtext('gv_billable_daily'));   -- serialises simultaneous takes
  if (select coalesce(sum(used), 0) from public.gv_billable_daily where day = d) >= 20 then
    return jsonb_build_object('ok', false, 'reason', 'limit', 'environment', c.environment);
  end if;
  insert into public.gv_billable_daily as b (day, provider, used) values (d, p_provider, 1)
    on conflict (day, provider) do update set used = b.used + 1
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok, false), 'reason', null, 'environment', c.environment);
end $$;

revoke all on function public.gv_take_billable(text) from public, anon, authenticated, service_role;
-- execute is granted ONLY to the restricted counter role (section 4), and only after that role is approved.
```
- **Simultaneous requests:** the transaction-level advisory lock makes takes run one at a time, so the shared total of 20 across both providers can't be exceeded. Without the lock, two simultaneous takes could both see 19 and both add 1. The lock is released automatically when the call ends.
- **Hard limits in two places:** the function stops at 20 total, and the `used <= 20` check rejects any row above 20 even if the function were changed.
- **The kill switch is `enabled`.** It starts `false`. Only a database admin can change it, in the Supabase dashboard.

## 4. Restricted credential (F3) — investigated, nothing created
| Option | How restricted | New credential | Verdict |
|---|---|---|---|
| A. Admin (`service_role`) key, as in v1 | Full database power | Existing admin key placed on the branch | Rejected (F3) |
| B. A named Supabase secret key just for the counter | Still full `service_role` power (docs); only the separate rotation is better | New secret key | Rejected: not actually restricted |
| C. **Dedicated database login role** `gv_billable_counter`: `LOGIN`, no other rights, `EXECUTE` on `gv_take_billable` only, short `statement_timeout`, connection limit 5 | Can only run the counter. It can't read or write any table, including the counter tables (the function does that as its owner) | One Postgres connection string for this role, TEST database only | **Recommended for investigation** |
| D. Supabase Edge Function holding the key; Vercel calls it with a shared token | The token can only reach the function, but the function holds an admin-level key | A shared token plus a key stored inside Supabase | Possible fallback; more moving parts |

Option C would also need:
- a Postgres client package in `api/package.json` (new dependency, to be reviewed);
- the connection string stored only on the `test/pricing-safety-v1` branch Preview, never in general Previews or Production;
- a confirmation on the isolated test database (Investigation step 1 below) that the pooler accepts the custom role.

Creating the role, its password and the Vercel setting are each **separate approvals**. None are requested now.

## 5. Proof it's connected to the isolated test database (F5)
The server turns the counter on only if **all four** checks pass. Otherwise the counter stays off and paid pricing is blocked.
1. `VERCEL_ENV === "preview"`. The counter refuses to run in `production`.
2. `VERCEL_GIT_COMMIT_REF === "test/pricing-safety-v1"`.
3. The connection's project ref equals the expected TEST ref `wmnrbbhtbezrpcsxmzmx`. That ref is written in the code as a constant, not read from a setting, so changing a setting can't point it at another database.
4. On every take, the database's answer must include `environment: "isolated-test"`, from the single-row control table that only the TEST migration creates. Any other value, or none, counts as refused.

## 6. Failure handling (how pricing stays blocked)
| Situation | Result |
|---|---|
| Any check in section 5 fails, or the counter credential is missing | Counter off → **no billable requests**; the scan returns the AI reading marked unverified |
| Kill switch `enabled = false` (the default) | `disabled` → **no billable requests** |
| Database down, slow (>2 s), permission denied, function missing, malformed answer | Error → **no billable requests** for that request |
| 20 requests used today | `limit` → **no billable requests** until the UTC day changes (7:00 pm ET in winter) |
| Answer missing `environment: "isolated-test"` or `ok` not exactly `true` | Treated as refused |
| Counter allows the request | Sent **only** if every other gate also passes: exact verified card and parallel, serial confirmed, per-scan cap, sign-in, production block |

The counter can only ever say "no" on its own. It never turns pricing on.

## 7. Rollback procedure (F4)
Steps in order, fastest first:
1. **Database kill switch (instant, no redeploy, covers every deployment including old ones):** `update public.gv_billable_control set enabled = false;`
2. **Cut off the credential (instant):** `revoke execute on function public.gv_take_billable(text) from gv_billable_counter;` and `alter role gv_billable_counter nologin;`
3. **Vercel setting:** remove the counter's connection string from the `test/pricing-safety-v1` Preview. **A setting change only reaches new deployments**, so redeploy that branch, then confirm the newest deployment reports the counter as off (a scan's `pricing.reason` is `daily_budget_unavailable`). Older deployments of the branch keep the old setting until they're deleted, so steps 1–2 are what protect them. Deleting them is optional, needs Gary's approval, and should be listed by deployment ID first.
4. **Code:** revert the counter commit on `test/pricing-safety-v1`. That push builds a new Preview automatically. Check it the same way as step 3.
5. **Database objects, last (isolated test database only):**
   ```sql
   drop function if exists public.gv_take_billable(text);
   drop table if exists public.gv_billable_daily;
   drop table if exists public.gv_billable_control;
   drop role if exists gv_billable_counter;
   ```
   These tables hold only daily counts and one control row. No user or card data is lost.
- **Production:** nothing to roll back. Production isn't touched by this proposal.

## 8. Offline tests (no network, no database, no keys)
1. **Counting:** with the fake-fetch harness, every CardSight request takes exactly one unit before it's sent, including each 429 retry (2 retries = 3 units). A refused unit means zero requests reach the fake CardSight or TheCardAPI host.
2. **Limit:** a fake store modelled on the SQL logic, called 50 times at once, allows exactly 20 in total across both providers.
3. **Connection checks:** each of the four checks in section 5 failing on its own (production environment, other branch, other project ref, missing or other environment marker) means the counter stays off and zero billable requests are made.
4. **Answers:** `ok: true` with the right environment → allowed. `ok: false`, `ok: "true"`, a missing environment, HTTP 401/403/500, malformed JSON, a timeout or a network error → refused, each with the right reason.
5. **Scanner pathway:** a fully verified exact card with the counter off → zero class-P and zero CardSight/TheCardAPI requests, and the response states why.
6. **Migration text check:** the SQL contains the cap of 20 and the `used <= 20` check, the kill switch defaulting to `false`, the advisory lock, `revoke … from public, anon, authenticated, service_role`, `security definer` with a fixed `search_path`, and no `policy`.

**Investigation and TEST-database checks (each only after its own approval, isolated test database only, no paid calls):**
1. Confirm the pooler accepts the custom role and that a take completes within 2 seconds from a Vercel Preview.
2. 50 simultaneous takes with the kill switch on → exactly 20 `ok: true`.
3. The counter role tries to `select` from either table, or to update the control row → permission denied. The anon key and a signed-in user calling the function → permission denied.
4. Rollback drill: kill switch off → the next take returns `disabled`.

## 9. Open questions
- **Q1.** Is about one priced scan a day enough for the first TEST run, or should catalog-only identification calls get their own small allowance so identification keeps working after the 20 are used up?
- **Q2.** Should OpenAI spending get its own daily guard? It's outside this counter today.
- **Q3.** Option C needs a Postgres client package. Is a new dependency acceptable after review, or is option D preferred?

## 10. Approvals needed, in order (none given beyond this document)
1. ChatGPT independent review of this v2.
2. Gary: the restricted-credential investigation on the isolated test database (Investigation step 1).
3. Gary: the TEST migration (tables, function, kill switch off).
4. Gary: creating the `gv_billable_counter` role and its password, and placing its connection string on the `test/pricing-safety-v1` Preview only.
5. Gary: the server code and offline tests on `test/pricing-safety-v1`.
6. Gary: turning the kill switch on, and any paid test call, separately and with a stated limit.
7. Later and separately: Production (its own migration, limit, credential, and merging to `main`).
