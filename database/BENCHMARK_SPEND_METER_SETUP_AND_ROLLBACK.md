# Benchmark Spend Meter — Isolated Test Database Setup and Rollback Plan (PROPOSED, nothing applied)

Prepared 2026-11-30 ~19:15 ET by Claude (builder). Requested by ChatGPT after its review of `0df7fe7`; Gary said "you can start it" (18:57 ET). **Documentation only.** No database change, no new credential, no API key, no spending, no production change. **Every step below that changes anything needs Gary's separate approval.** Stage two (paid calls) stays on hold.
Lives in `database/`, which `.vercelignore` keeps out of deploys.

## 0. Status of the meter (recorded)
- Code `0df7fe7` on `test/pricing-safety-v1`: overage charged in full, all providers stop. **ChatGPT reviewed it directly on GitHub (2026-11-30): the fix is correct in both the JavaScript and the database code.** ChatGPT did not run the tests (Claude reported JS 11/11, SQL 26/26 on a throwaway local PostgreSQL 16).
- **Known limitation (ChatGPT):** requests already in progress can still incur charges, so the $15 ceiling is **not an absolute guarantee**. Mitigations in section 6.

## 1. Target and scope
- **Only** the "Genius Vault Isolated Test" project (ref `wmnrbbhtbezrpcsxmzmx`, PostgreSQL 17). Never "Genuis Vault Test" (`upvklqpoekudqifydmwr`), never production.
- Objects added: table `public.gv_bench_spend`, functions `public.gv_bench_reserve(text, bigint)` and `public.gv_bench_settle(text, bigint, bigint)`, and a restricted login role `gv_bench_runner` (section 3). Nothing existing is changed.
- Source of the SQL: `tests/db/bench_spend.sql` at `0df7fe7`, copied verbatim into a migration named `gv_bench_spend` (tested only on local PostgreSQL 16 so far).

## 2. Pre-checks (read-only; each a single SELECT; run immediately before applying)
1. Confirm the target: `select current_database(), version();` and the project ref in the connection = `wmnrbbhtbezrpcsxmzmx`. Stop if anything else.
2. Nothing to collide with: `select to_regclass('public.gv_bench_spend'), to_regprocedure('public.gv_bench_reserve(text,bigint)'), to_regprocedure('public.gv_bench_settle(text,bigint,bigint)'), (select count(*) from pg_roles where rolname = 'gv_bench_runner');` → expected `null, null, null, 0`.
3. Record the default privileges (they were verified on 2026-11-29: Supabase grants new tables/functions to `anon`, `authenticated`, `service_role`), so the revokes in the migration are known to be needed.
4. Record the current list of `public` tables and functions (for a before/after comparison).

### 2a. Pre-check results (run read-only 2026-11-30 19:12 ET, Gary approved 19:08 ET)
| Check | Result |
|---|---|
| Target | database `postgres`, **PostgreSQL 17.12**, project `wmnrbbhtbezrpcsxmzmx` (isolated test) ✔ |
| Name collisions (table, 2 functions, role) | `null, null, null, 0` — nothing exists ✔ |
| Public schema now | 24 tables, 5 functions (baseline for the before/after comparison) |
| Schemas every login can use (PUBLIC) | only `public`, `pg_catalog`, `information_schema` |
| Tables/views every login can read, outside the system catalogs | `extensions.pg_stat_statements` and `…_info` are granted to PUBLIC, **but PUBLIC has no USAGE on schema `extensions`, so they are unreachable**; no `public` table is readable by PUBLIC |
| Functions every login can run (outside `pg_catalog`, in usable schemas) | 12: eleven `information_schema._pg_*` type helpers (not security definer: they run with the caller's own rights and read no data), plus `public.rls_auto_enable()` (security definer but returns `event_trigger`, so it cannot be called directly) |
Nothing was changed.

## 3. Apply (needs Gary's approval — database change)
1. Apply migration `gv_bench_spend` = `tests/db/bench_spend.sql` (table with row-level security and no policies; explicit revokes from `public, anon, authenticated, service_role`; both functions `security definer` with fixed `search_path`; every kill switch starts **OFF**).
2. Insert the cap rows for **phase 1 only** (micro-USD), all switches OFF:
   `insert into public.gv_bench_spend (provider, cap_micro) values ('openai', 3000000), ('google', 2000000), ('anthropic', 4000000), ('total', 15000000);`
   (Phase-1 caps from the phased plan: OpenAI $3, Google $2, Anthropic $4; total ceiling $15.)
3. Restricted credential for the runner — **a new secret, separate approval**:
   `create role gv_bench_runner login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 2;`
   `alter role gv_bench_runner set statement_timeout = '2s';`
   `grant usage on schema public to gv_bench_runner;`
   `grant execute on function public.gv_bench_reserve(text, bigint), public.gv_bench_settle(text, bigint, bigint) to gv_bench_runner;`
   Password set by Gary in the Supabase dashboard, never typed into chat; stored only on Gary's computer in a file outside the repository. Whether Supabase's connection pooler accepts this custom login role is **still unverified** (same open point as counter v2 option C) — checked as the first post-apply test; if it does not, stop and decide (no fallback to the admin key).
4. The runner reads the meter only through these two functions. It cannot read or change the table, raise a cap, or turn a switch on.
5. **No path to scanner or customer data (ChatGPT, 19:05 ET).** A new login automatically gets whatever is granted to PUBLIC. The 2a results show that is only metadata (table and column names in the system catalogs, as in any PostgreSQL database), type-helper functions running with the caller's rights, and an event-trigger function that cannot be called. It gets nothing in `auth`, `storage`, `extensions` or any other schema, and no `public` table. The two meter functions are `security definer` but touch only `gv_bench_spend`. This is **proven after creation** by the exhaustive checks in section 4 item 6 — not assumed.

## 4. Verify after applying (read-only checks + the meter's own refusals; no spending)
1. Permissions, exact (same method as counter v4): PUBLIC has nothing (`aclexplode`, grantee 0); full access list = owner + `gv_bench_runner` EXECUTE on the two functions only; `anon`, `authenticated`, `service_role` have no table rights and no EXECUTE.
2. Role attributes of `gv_bench_runner`: not superuser, no bypassrls, no createrole/createdb/replication, noinherit, connection limit 2, member of no role.
3. Behaviour with switches OFF (costs nothing): as `gv_bench_runner`, `select gv_bench_reserve('openai', 1)` → `disabled`; `select * from gv_bench_spend` → permission denied; `update gv_bench_spend set enabled = true` → permission denied.
4. Pooler / connection check from Gary's computer with the runner role (section 3.3).
6. **Exhaustive data-reach check for `gv_bench_runner` (all expected results exact):**
   - every table, view and materialized view in **every** schema: `has_table_privilege('gv_bench_runner', oid, 'SELECT' / 'INSERT' / 'UPDATE' / 'DELETE')` → **false for all** (including every `gv_*` scanner, collection, account, entitlement, scan-log and usage table);
   - every schema except `public`, `pg_catalog`, `information_schema`: `has_schema_privilege(…, 'USAGE')` → false;
   - every **security-definer** function in every schema it can use: `has_function_privilege('gv_bench_runner', oid, 'EXECUTE')` → true **only** for `gv_bench_reserve` and `gv_bench_settle` (`rls_auto_enable` appears too but is event-trigger only — verified not callable: calling it must fail);
   - behaviour: as `gv_bench_runner`, `select count(*)` on `gv_scan_log`, `gv_accounts`, `gv_collection_copies`, `gv_entitlements` → permission denied; calling `gv_reserve_scan`, `gv_usage_count`, `gv_count_api_calls`, `gv_record_scan_observation` → permission denied.
   Any other result → stop and roll back.
5. Results recorded in `AI_HANDOFF.md`. Any mismatch → do not proceed; roll back (section 5).
Switching the meter ON (setting `enabled = true` for the total and a provider) happens only when Gary approves starting phase 1 — a separate step.

## 5. Rollback (each step safe to run on its own; in this order)
1. **Stop spending instantly (no redeploy, covers everything):** `update public.gv_bench_spend set enabled = false;`
2. **Cut off the runner:** `alter role gv_bench_runner nologin;` then revoke its rights:
   `revoke all on function public.gv_bench_reserve(text, bigint), public.gv_bench_settle(text, bigint, bigint) from gv_bench_runner;`
   `revoke usage on schema public from gv_bench_runner;`
3. **Wait for outstanding requests (ChatGPT, 19:05 ET):** the runner is stopped; then check `select provider, reserved_micro from public.gv_bench_spend;` until **every `reserved_micro` is 0** (each in-flight request has been settled with its real cost). The runner sends one request at a time with a provider timeout, so this normally clears within that timeout. If a reservation is still open after the timeout, it is settled at its full reservation (unknown cost = maximum) and noted.
4. **Provider side:** delete the three benchmark API keys at OpenAI, Google and Anthropic (and their benchmark projects/workspace if created only for this).
5. **Reconcile before deleting anything:** copy `select * from public.gv_bench_spend;` into `AI_HANDOFF.md`; then compare each provider's meter spend with that provider's own usage/billing page (which can lag — re-check the next day) and record both figures and any difference. **The spending records are deleted only after this reconciliation is recorded.**
6. **Remove the objects** (order tested locally: rights first, then functions, table, role — the counter's earlier rollback failed when the role still had rights):
   `drop function if exists public.gv_bench_reserve(text, bigint);`
   `drop function if exists public.gv_bench_settle(text, bigint, bigint);`
   `drop table if exists public.gv_bench_spend;`
   `drop role if exists gv_bench_runner;`
7. **Confirm:** the pre-check query from section 2.2 again → `null, null, null, 0`.
Nothing else in the isolated test database is touched, so no other data can be lost. Production: nothing to roll back.

## 6. The in-progress-request limitation and how it is contained
- **Why it exists:** a request already sent cannot be recalled; its real cost is known only when the answer comes back.
- **Bounded by design:**
  1. The runner is **sequential**: at most one request is in flight at any moment (connection limit 2 leaves one spare for the kill switch / checks).
  2. Every request is reserved at its **worst case** before sending, so an in-flight request can only overspend if the published worst case was wrong (an overage), which then stops everything and is charged in full.
  3. For scale only: the largest single-request reservation in phase 1 is about **$0.04** (Claude Sonnet 5.5 identification, 2 photos at the published 4,784-token maximum + instructions + 1,200 answer + 1,000 reasoning tokens). **This is an estimate under published pricing and image rules, NOT a cap on overspending** (wording corrected after ChatGPT's review, 19:05 ET). If a provider charges more than its published rules imply, a single in-flight request could cost more than its reservation; the meter then records the full amount, stops everything, and the overspend is reported — but it cannot prevent that charge.
  4. Provider-side hard stops are set **below** the phase caps as a second layer (they can lag slightly per the providers' docs).
  5. A per-request answer-length limit is always sent, so no request can run unbounded output.
- **Stated plainly:** the $15 is a ceiling enforced before every request. It is **not** an absolute guarantee: a request already sent can cost more than estimated if a provider charges beyond its published rules, and provider-side hard stops can lag. The design keeps any such overspend to the requests already in flight (one at a time), records it in full, and stops the benchmark.

## 7. Approvals needed (in order; none given)
1. ChatGPT review of this plan.
2. ~~Gary: run the read-only pre-checks (section 2).~~ DONE 2026-11-30 19:12 ET (approved 19:08 ET) — results in 2a.
3. Gary: apply the migration and phase-1 cap rows (section 3.1–3.2) — database change.
4. Gary: create `gv_bench_runner` and its password (section 3.3) — new secret.
5. Gary: verification results accepted (section 4).
6. Separately later: provider keys, switching the meter ON, starting phase 1.

## 8. Update 2026-11-30 20:00 ET — v1 applied; v2 settlement fix ready but NOT applied
- v1 (`tests/db/bench_spend.sql` at `0df7fe7`) was applied to the isolated test DB at 19:33 ET with the phase-1 caps and every switch OFF, and verified (see `AI_HANDOFF.md`, commit `281412a`).
- v1's settle function trusts its caller (negative costs, fake amounts, duplicates). The fix is the v2 upgrade `tests/db/bench_spend_v2_settle_fix.sql` (`8ef9a80`): reservation ledger, settle by ID only, once only, costs ≥ 0. It is **not applied**; applying it needs Gary's separate approval and **must happen before `gv_bench_runner` is created** (section 3.3 then grants EXECUTE on `gv_bench_reserve(text, bigint)` and `gv_bench_settle(bigint, bigint)`, and the runner also needs nothing on the ledger table).
- Rollback after v2: same order as section 5, plus `drop table if exists public.gv_bench_reservations;` after the functions and before `gv_bench_spend`; and the ledger is copied into `AI_HANDOFF.md` together with the spend rows during reconciliation.
- **Applied 2026-11-30 19:45 ET** (Gary's approval, after ChatGPT's review): migration `gv_bench_spend_v2_settle_fix`, version 20261201004825. Pre- and post-checks matched; see `AI_HANDOFF.md`. The rollback in this section (with the ledger table) is now the current one.

## 9. Update 2026-12-03 — database label (v3) applied; runner checks it
- Migration `gv_bench_spend_v3_environment_label` (from `tests/db/bench_spend_v3_environment_label.sql`, code `68e2b1c`): `comment on table public.gv_bench_spend is 'gv-environment=isolated-test:wmnrbbhtbezrpcsxmzmx';`. The runner refuses to call the meter unless this exact label is present (`wrong_database` → the whole benchmark stops).
- Rollback: `comment on table public.gv_bench_spend is null;`. This makes every runner call fail closed. Run it before step 6 of section 5 if you are removing everything.
