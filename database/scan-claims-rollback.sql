-- ROLLBACK for database/scan-claims.sql (PROPOSED, NOT APPLIED). Tested on a throwaway local PostgreSQL by
-- tests/db/run-scan-claims-sql-tests.sh, including while claims are being taken concurrently. Removes ONLY the
-- duplicate-scan claim objects (v2 owner-token signatures and the v1 signatures, if either exists). The spending counter
-- (gv_take_billable, gv_take_openai, its tables and the gv_billable_counter login) is left exactly as it was.
--
-- Effect on the app: code from commit 7f99271 on REQUIRES these functions, so after this rollback every scan is refused
-- with a 503 before any charge (fail closed). Scans already running keep their spending protection (the counter is
-- untouched); their final finish/release call errors and is ignored. To scan again, re-apply database/scan-claims.sql,
-- or use Vercel INSTANT rollback only (it re-points traffic without rebuilding). NEVER rebuild or redeploy older code
-- (b311e74, dc7af33 or any code without the spending guard) while a replacement API key is set in Vercel; if old code
-- must be rebuilt, first revoke the production OpenAI key at OpenAI.
-- ONE transaction: if a claim statement holds the table longer than lock_timeout (10 s), the whole rollback stops with
-- an error and changes NOTHING (run it again). Each statement is also idempotent, so running it twice is harmless.
begin;
set local lock_timeout = '10s';
do $$ declare f text; begin
  if exists (select 1 from pg_roles where rolname = 'gv_billable_counter') then
    foreach f in array array['public.gv_claim_scan(text, boolean, integer, integer)', 'public.gv_finish_scan(text, uuid, uuid)',
      'public.gv_release_scan_claim(text, uuid)', 'public.gv_renew_scan_claim(text, uuid, integer)',
      'public.gv_finish_scan(text, uuid)', 'public.gv_release_scan_claim(text)'] loop
      if to_regprocedure(f) is not null then execute format('revoke all on function %s from gv_billable_counter', f); end if;
    end loop;
  end if;
end $$;
drop function if exists public.gv_claim_scan(text, boolean, integer, integer);
drop function if exists public.gv_finish_scan(text, uuid, uuid);
drop function if exists public.gv_release_scan_claim(text, uuid);
drop function if exists public.gv_renew_scan_claim(text, uuid, integer);
drop function if exists public.gv_finish_scan(text, uuid);
drop function if exists public.gv_release_scan_claim(text);
drop function if exists public.gv_prune_scan_claims();
drop table if exists public.gv_scan_claims;
commit;
