-- ROLLBACK for database/scan-claims.sql (PROPOSED, NOT APPLIED; 2026-12-09). Tested on a throwaway local PostgreSQL by
-- tests/db/run-scan-claims-sql-tests.sh. Removes ONLY the duplicate-scan claim objects. The spending counter
-- (gv_take_billable, gv_take_openai, its tables and the gv_billable_counter login) is left exactly as it was.
--
-- Effect on the app: code from commit 7f99271 on REQUIRES these functions, so after this rollback every scan is refused
-- with a 503 before any charge (fail closed). To scan again, also roll the code back (redeploy dc7af33 or revert
-- commit 7f99271), or re-apply database/scan-claims.sql.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'gv_billable_counter') then
    if to_regprocedure('public.gv_claim_scan(text, boolean, integer, integer)') is not null then
      revoke all on function public.gv_claim_scan(text, boolean, integer, integer) from gv_billable_counter; end if;
    if to_regprocedure('public.gv_finish_scan(text, uuid)') is not null then
      revoke all on function public.gv_finish_scan(text, uuid) from gv_billable_counter; end if;
    if to_regprocedure('public.gv_release_scan_claim(text)') is not null then
      revoke all on function public.gv_release_scan_claim(text) from gv_billable_counter; end if;
  end if;
end $$;
drop function if exists public.gv_claim_scan(text, boolean, integer, integer);
drop function if exists public.gv_finish_scan(text, uuid);
drop function if exists public.gv_release_scan_claim(text);
drop function if exists public.gv_prune_scan_claims();
drop table if exists public.gv_scan_claims;
