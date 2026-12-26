-- Undo for database/openai-usd-cap.sql (PROPOSED, NOT APPLIED; needs approval like the install).
-- Removes ONLY the dollar-cap objects. The request counter (gv_take_openai, gv_openai_daily), the switches and the
-- counter login are untouched. Turn GV_OPENAI_USD_CAP off (and redeploy) FIRST: while it is on, every OpenAI request
-- is refused once these functions are gone (fail closed), so nothing can be spent either way.
begin;
set local lock_timeout = '10s';
drop function if exists public.gv_take_openai_usd(bigint);
drop function if exists public.gv_settle_openai_usd(uuid, bigint);
drop table if exists public.gv_openai_usd_ledger;
drop table if exists public.gv_openai_daily_usd;
commit;
