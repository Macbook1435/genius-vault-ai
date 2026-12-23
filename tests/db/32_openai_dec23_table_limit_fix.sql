-- TEST ONLY (isolated project wmnrbbhtbezrpcsxmzmx), 2026-12-23. Makes the table's own daily limit agree with
-- gv_take_openai(): 20 on UTC day 2026-12-23 only. Every other day keeps the default of 9 (older one-day test
-- allowances stay listed so their recorded rows remain valid). No function, grant, switch, count or dollar cap changes.
-- One DO block = all or nothing. Refuses to run anywhere but the isolated TEST database with both switches OFF.
do $fix$ begin
  perform set_config('lock_timeout', '10s', true);
  if not exists (select 1 from public.gv_billable_control
                 where id and environment = 'isolated-test' and not openai_enabled and not billable_enabled) then
    raise exception 'not the isolated TEST database with both switches off: stop'; end if;
  if position($q$= date '2026-12-23' then 20 else 9 end$q$ in pg_get_functiondef('public.gv_take_openai()'::regprocedure)) = 0 then
    raise exception 'unexpected request limit in gv_take_openai: stop'; end if;
  alter table public.gv_openai_daily drop constraint gv_openai_daily_used_check;
  alter table public.gv_openai_daily add constraint gv_openai_daily_used_check check (used >= 0 and (used <= 9
    or (day = date '2026-12-12' and used <= 25) or (day = date '2026-12-13' and used <= 30)
    or (day = date '2026-12-18' and used <= 120) or (day = date '2026-12-23' and used <= 20)));
end $fix$;
