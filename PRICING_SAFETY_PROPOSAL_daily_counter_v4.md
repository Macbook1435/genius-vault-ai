# Pricing Safety — Daily Spending Counter v4 (PROPOSED, not implemented)

Prepared 2026-11-29 ~19:00 ET by Claude (builder) after ChatGPT's review of v3 (commit `d9ce243`). Gary approved the corrections 18:52/18:53 ET, documentation only.
Earlier versions are kept unchanged: v1 (`0537307`), v2 (`9a46f56`) and v3 (`d9ce243`). **Everything in v3 stands except §3 B**, which this document corrects.
The existing-table permissions found in v3 §0 are now a separate investigation: `database/SECURITY_INVESTIGATION_default_grants.md`.
Status: PROPOSED, documentation only. No implementation, database change, credential, paid API call or production change.

## What changed from v3
| # | Finding (ChatGPT) | v3 | v4 |
|---|---|---|---|
| H1 | PostgreSQL's PUBLIC must be checked through the access control entries, not as an ordinary role | §3 B said "`has_function_privilege('public', …)` must be `false`". `public` isn't a role name, so that call would fail with an error instead of proving anything | PUBLIC is checked by reading the object's access list with `aclexplode`, where PUBLIC is grantee `0`. A missing access list is read as Postgres's built-in default (`acldefault`), which **does** give PUBLIC `EXECUTE` on functions. The test also asserts the **exact** full access list (§1) |
| H2 | Record the existing `gv_api_usage` permissions as a separate security investigation | Recorded inside v3 §0 | Moved to its own record (see above). v3 §0 is unchanged for history |

## 1. Corrected permissions proof (replaces v3 §3 B)
Run on the isolated test database only, after the migration is approved. All read-only. Every result must match **exactly**, or the switches stay off.

**B1. PUBLIC has nothing** (expected: **no rows**):
```sql
select 'table' as kind, c.relname as object, a.privilege_type
from pg_class c
cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
where c.oid in ('public.gv_billable_daily'::regclass, 'public.gv_billable_control'::regclass)
  and a.grantee = 0
union all
select 'function', p.oid::regprocedure::text, a.privilege_type
from pg_proc p
cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
where p.oid = 'public.gv_take_billable(text)'::regprocedure
  and a.grantee = 0;
```
**B2. The exact full access list:**
```sql
select kind, object, case when grantee = 0 then 'PUBLIC' else pg_get_userbyid(grantee) end as grantee, privilege_type
from (
  select 'table' as kind, c.relname as object, a.grantee, a.privilege_type
  from pg_class c cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
  where c.oid in ('public.gv_billable_daily'::regclass, 'public.gv_billable_control'::regclass)
  union all
  select 'function', p.oid::regprocedure::text, a.grantee, a.privilege_type
  from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  where p.oid = 'public.gv_take_billable(text)'::regprocedure
) x order by 1, 2, 3, 4;
```
Expected:
- the tables show only the owner's own privileges;
- the function shows only the owner's `EXECUTE` and `gv_billable_counter`'s `EXECUTE`;
- nothing for `PUBLIC`, `anon`, `authenticated` or `service_role`.

**B3. Effective rights of the real roles:** the v3 §3 B role query is kept for `anon`, `authenticated`, `service_role` and `gv_billable_counter`. `has_*_privilege` on a real role already includes anything granted to PUBLIC, because every role belongs to PUBLIC. The one PUBLIC line is removed from that query. Expected: all `false`, except `gv_billable_counter` → `EXECUTE` on `gv_take_billable(text)` = `true`.

**B4. The OpenAI guard's objects** (`gv_openai_daily`, `gv_take_openai()`) get the same B1–B3 checks.

## 2. Offline test addition
The migration text test (v3 §3 A) also asserts that the migration contains no `grant … to public`. A unit test of the check script asserts that a function with a missing (`null`) access list is reported as **PUBLIC EXECUTE**, so the "missing list = default" case can't slip through.

## 3. Approvals
Unchanged from v3 §6. Before any switch is turned on, B1–B4 must match exactly, and the output is recorded in `AI_HANDOFF.md`.
