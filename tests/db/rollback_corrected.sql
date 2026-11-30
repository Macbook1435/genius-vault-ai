-- Corrected final cleanup (tested locally): remove the counter role's remaining rights before dropping it.
revoke all on function public.gv_take_billable(text) from gv_billable_counter;
revoke all on function public.gv_take_openai() from gv_billable_counter;
revoke usage on schema public from gv_billable_counter;
drop function if exists public.gv_take_billable(text);
drop function if exists public.gv_take_openai();
drop table if exists public.gv_billable_daily;
drop table if exists public.gv_openai_daily;
drop table if exists public.gv_billable_control;
drop role if exists gv_billable_counter;
