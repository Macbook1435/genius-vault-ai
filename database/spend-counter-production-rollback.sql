-- ROLLBACK for database/spend-counter-production.sql (PROPOSED, NOT APPLIED; needs Gary's approval).
-- Run database/scan-claims-rollback.sql FIRST if the duplicate-scan claims were applied.
--
-- Effect on the app: the new code then has no counter, so every paid request is refused (fail closed). To scan again,
-- also roll the code back (Vercel instant rollback to the previous production deployment) or re-apply the counter.
-- The fastest way to stop all paid requests WITHOUT removing anything is not this file but:
--   update public.gv_billable_control set openai_enabled = false, billable_enabled = false;
-- One transaction: everything is removed or nothing is. Refuses to touch a database whose counter is not labelled
-- 'production'. Running it twice is harmless.
begin;
set local lock_timeout = '10s';
do $$ declare found_other boolean; begin
  -- dynamic SQL: the table may not exist yet (a static reference would fail before the check runs)
  if to_regclass('public.gv_billable_control') is not null then
    execute 'select exists (select 1 from public.gv_billable_control where environment <> ''production'')' into found_other;
    if found_other then raise exception 'this is not the production spending counter: stop'; end if;
  end if;
  if to_regprocedure('public.gv_claim_scan(text, boolean, integer, integer)') is not null then
    raise exception 'duplicate-scan claims still exist: run database/scan-claims-rollback.sql first';
  end if;
  if exists (select 1 from pg_roles where rolname = 'gv_billable_counter') then
    if to_regprocedure('public.gv_take_billable(text)') is not null then
      revoke all on function public.gv_take_billable(text) from gv_billable_counter; end if;
    if to_regprocedure('public.gv_take_openai()') is not null then
      revoke all on function public.gv_take_openai() from gv_billable_counter; end if;
    revoke usage on schema public from gv_billable_counter;
  end if;
end $$;
drop function if exists public.gv_take_billable(text);
drop function if exists public.gv_take_openai();
drop table if exists public.gv_billable_daily;
drop table if exists public.gv_openai_daily;
drop table if exists public.gv_billable_control;
drop role if exists gv_billable_counter;
commit;
