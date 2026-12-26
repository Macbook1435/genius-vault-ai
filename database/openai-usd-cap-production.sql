-- PROPOSED, NOT APPLIED. PRODUCTION only, right after database/openai-usd-cap.sql. Needs the owner's approval.
-- Makes the dollar cap compulsory: the scanner's database login loses direct use of the request-only check
-- (gv_take_openai), so no version of the app, old or new, can send an OpenAI request without a dollar reservation.
-- gv_take_openai_usd still runs that check itself, so the daily request limit and the on/off switch keep working.
-- The OpenAI and other-provider switches are left OFF. Running it twice is harmless.
-- Undo:  grant execute on function public.gv_take_openai() to gv_billable_counter;
begin;
set local lock_timeout = '10s';
do $$ begin
  if to_regclass('public.gv_billable_control') is null
     or (select count(*) from public.gv_billable_control where environment = 'production') <> 1 then
    raise exception 'not the production spending counter: stop'; end if;
  if to_regprocedure('public.gv_take_openai_usd(bigint)') is null or to_regprocedure('public.gv_settle_openai_usd(uuid,bigint)') is null then
    raise exception 'the dollar cap is not installed: run database/openai-usd-cap.sql first'; end if;
end $$;
update public.gv_billable_control set openai_enabled = false, billable_enabled = false;
revoke execute on function public.gv_take_openai() from gv_billable_counter;
do $$ begin
  if has_function_privilege('gv_billable_counter', 'public.gv_take_openai()', 'EXECUTE')
     or not has_function_privilege('gv_billable_counter', 'public.gv_take_openai_usd(bigint)', 'EXECUTE')
     or not has_function_privilege('gv_billable_counter', 'public.gv_settle_openai_usd(uuid,bigint)', 'EXECUTE') then
    raise exception 'the scanner login does not have exactly the expected rights: stop'; end if;
end $$;
commit;
