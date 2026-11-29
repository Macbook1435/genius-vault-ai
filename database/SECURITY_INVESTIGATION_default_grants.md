# Security Investigation — Supabase default grants on existing tables and functions (OPEN, nothing changed)

Opened 2026-11-29 ~19:00 ET by Claude (builder) on ChatGPT's recommendation after its review of `d9ce243`. Gary approved recording it as a separate investigation (18:52/18:53 ET), documentation only.
This file lives in `database/`, which `.vercelignore` already keeps out of deploys.
Scope: the **isolated test database** only ("Genius Vault Isolated Test", ref `wmnrbbhtbezrpcsxmzmx`). **Production was not inspected.** Its state is UNKNOWN and must not be assumed to match.
Method: read-only `SELECT` queries on system catalogs (2026-11-29 18:50 and 18:58 ET). No grant, revoke, policy or data was changed.

## 1. Findings (VERIFIED, isolated test database)
1. **Default privileges.**
   - New tables in `public` give `anon`, `authenticated` and `service_role` all table privileges (`arwdDxtm`).
   - New functions give them `EXECUTE`.
   - New sequences give them `rwU`.
   - This holds for objects created by `postgres` and by `supabase_admin`.
2. **`service_role` has `bypassrls = true`,** so row-level security never limits the admin key.
3. **All 24 `public` tables have row-level security enabled.** Policy counts:
   - `gv_collection_batches`, `gv_collection_copies` and `gv_collection_copy_images`: 4 each.
   - `gv_accounts`, `gv_entitlements`, `gv_scan_usage` and `gv_trial_accounts`: 1 each.
   - All other tables: 0, including `gv_api_usage`, `gv_scan_log`, the catalog tables, the import tables and `gv_collection_copy_observations`.
4. **`gv_api_usage`** has the full default grants for `anon`, `authenticated` and `service_role`. Only row-level security with no policies keeps `anon` and `authenticated` out, and nothing restricts `service_role`.
5. **Functions in `public`:**
   - `gv_count_api_calls`, `gv_record_scan_observation`, `gv_reserve_scan` and `gv_usage_count` are `security definer` and executable only by `postgres` and `service_role`. Good.
   - `rls_auto_enable` is `security definer` and executable by `PUBLIC`, `anon`, `authenticated` and `service_role`. It returns `event_trigger` and is the function of event trigger `ensure_rls` (`ddl_command_end`, enabled). Postgres doesn't let event-trigger functions be called directly, so being executable by `PUBLIC` is expected to have no direct effect. That's still to be confirmed (§3, check 4).

## 2. What this means (assessment, not yet verified by test)
- A leaked **anon key** or a signed-in user can't read or change the zero-policy tables, **as long as** row-level security stays on. One `alter table … disable row level security`, or a careless policy, would expose the full default grants at once. The protection is a single layer.
- The **admin key** can read and change every table directly. That's normal for Supabase, but it's why the counter proposals avoid the admin key entirely.
- The tables with policies (collection, accounts, entitlements, scan usage, trials) depend on those policies being correct. They weren't reviewed in this investigation.

## 3. Proposed read-only checks (each needs no change; run on the isolated test database first, production only with Gary's separate approval)
1. **Full access list** for every `public` table, function and sequence, read with `aclexplode` (PUBLIC is grantee `0`, not a role name):
   ```sql
   select c.relkind, c.relname,
          case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee,
          a.privilege_type
   from pg_class c
   cross join lateral aclexplode(coalesce(c.relacl, acldefault(case c.relkind when 'S' then 's' else 'r' end, c.relowner))) a
   where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'S', 'v', 'm')
   order by 2, 3, 4;
   ```
2. **Policy review:** `select * from pg_policies where schemaname = 'public';`. Each policy's `roles`, `cmd`, `qual` and `with_check` is checked against what the app needs.
3. **Same list on Production:** read-only, only after Gary approves, to see whether production matches.
4. **`rls_auto_enable`:** confirm (read-only) that calling it through the API is refused because it's an event-trigger function, by reading the function definition and Postgres's documented behaviour. Don't try to call it.

## 4. Possible remediation (PROPOSED, not approved, not designed in detail)
- For tables the browser never uses directly, revoke the default grants from `anon` and `authenticated`, so row-level security is no longer the only layer.
- Change the default privileges for future objects. Supabase's own tooling may expect them, so check Supabase's docs first and test on the isolated test database.
- Each step is a **database change and needs Gary's separate approval**. Isolated test database first; production only later and separately.

## 5. Status
OPEN. Next: ChatGPT review of this record, then Gary decides whether to approve the read-only checks in §3.
