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

## 4. Verify after applying (read-only checks + the meter's own refusals; no spending)
1. Permissions, exact (same method as counter v4): PUBLIC has nothing (`aclexplode`, grantee 0); full access list = owner + `gv_bench_runner` EXECUTE on the two functions only; `anon`, `authenticated`, `service_role` have no table rights and no EXECUTE.
2. Role attributes of `gv_bench_runner`: not superuser, no bypassrls, no createrole/createdb/replication, noinherit, connection limit 2, member of no role.
3. Behaviour with switches OFF (costs nothing): as `gv_bench_runner`, `select gv_bench_reserve('openai', 1)` → `disabled`; `select * from gv_bench_spend` → permission denied; `update gv_bench_spend set enabled = true` → permission denied.
4. Pooler / connection check from Gary's computer with the runner role (section 3.3).
5. Results recorded in `AI_HANDOFF.md`. Any mismatch → do not proceed; roll back (section 5).
Switching the meter ON (setting `enabled = true` for the total and a provider) happens only when Gary approves starting phase 1 — a separate step.

## 5. Rollback (each step safe to run on its own; in this order)
1. **Stop spending instantly (no redeploy, covers everything):** `update public.gv_bench_spend set enabled = false;`
2. **Cut off the runner:** `alter role gv_bench_runner nologin;` then revoke its rights:
   `revoke all on function public.gv_bench_reserve(text, bigint), public.gv_bench_settle(text, bigint, bigint) from gv_bench_runner;`
   `revoke usage on schema public from gv_bench_runner;`
3. **Provider side:** delete the three benchmark API keys at OpenAI, Google and Anthropic (and their benchmark projects/workspace if created only for this).
4. **Keep the record before removing anything:** `select * from public.gv_bench_spend;` copied into `AI_HANDOFF.md` (final spend, overage, caps).
5. **Remove the objects** (order tested locally: rights first, then functions, table, role — the counter's earlier rollback failed when the role still had rights):
   `drop function if exists public.gv_bench_reserve(text, bigint);`
   `drop function if exists public.gv_bench_settle(text, bigint, bigint);`
   `drop table if exists public.gv_bench_spend;`
   `drop role if exists gv_bench_runner;`
6. **Confirm:** the pre-check query from section 2.2 again → `null, null, null, 0`.
Nothing else in the isolated test database is touched, so no other data can be lost. Production: nothing to roll back.

## 6. The in-progress-request limitation and how it is contained
- **Why it exists:** a request already sent cannot be recalled; its real cost is known only when the answer comes back.
- **Bounded by design:**
  1. The runner is **sequential**: at most one request is in flight at any moment (connection limit 2 leaves one spare for the kill switch / checks).
  2. Every request is reserved at its **worst case** before sending, so an in-flight request can only overspend if the published worst case was wrong (an overage), which then stops everything and is charged in full.
  3. Worst single-request reservation in phase 1 ≈ Claude Sonnet 5.5 identification (2 photos at the 4,784-token maximum + instructions + 1,200 + 1,000 reasoning tokens) ≈ **$0.04**; so in normal operation the ceiling can be passed by at most about that amount, and only if the estimate was wrong.
  4. Provider-side hard stops are set **below** the phase caps as a second layer (they can lag slightly per the providers' docs).
  5. A per-request answer-length limit is always sent, so no request can run unbounded output.
- **Stated plainly:** the $15 is a ceiling enforced before every request, not a guarantee against a provider charging more than its published prices for a request already sent.

## 7. Approvals needed (in order; none given)
1. ChatGPT review of this plan.
2. Gary: run the read-only pre-checks (section 2).
3. Gary: apply the migration and phase-1 cap rows (section 3.1–3.2) — database change.
4. Gary: create `gv_bench_runner` and its password (section 3.3) — new secret.
5. Gary: verification results accepted (section 4).
6. Separately later: provider keys, switching the meter ON, starting phase 1.
