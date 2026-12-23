-- Rollback for database/openai-limit-sync.sql (TEST). Goes back to a fixed limit of 9 in BOTH places
-- (function and table CHECK, with the historical raise days kept valid). It deliberately does NOT restore the
-- unapproved 20-request clause for 2026-12-23 that was in gv_take_openai() before the fix.
-- The switch, the $1 dollar cap and all grants are untouched.
begin;
lock table public.gv_openai_daily in exclusive mode;

create or replace function public.gv_take_openai()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; ok boolean; d date := (now() at time zone 'utc')::date;
begin
  select openai_enabled, environment into c from public.gv_billable_control where id for share;
  if not found or not c.openai_enabled then
    return jsonb_build_object('ok', false, 'reason', 'disabled', 'environment', c.environment);
  end if;
  insert into public.gv_openai_daily as o (day, used) values (d, 1)
  on conflict (day) do update set used = o.used + 1 where o.used + 1 <= 9
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok, false),
    'reason', case when ok then null else 'limit' end, 'environment', c.environment);
end $$;

drop trigger if exists gv_openai_daily_enforce on public.gv_openai_daily;
drop function if exists public.gv_openai_daily_enforce();
alter table public.gv_openai_daily drop constraint if exists gv_openai_daily_used_check;
alter table public.gv_openai_daily add constraint gv_openai_daily_used_check check (used >= 0 and (used <= 9
  or (day = '2026-12-12' and used <= 25) or (day = '2026-12-13' and used <= 30) or (day = '2026-12-18' and used <= 120)));
drop function if exists public.gv_openai_limit_for(date);
drop table if exists public.gv_openai_limit_raise;
commit;
