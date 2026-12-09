-- TEST ONLY (isolated project wmnrbbhtbezrpcsxmzmx): lower the OpenAI daily allowance from 60 to 9 requests per UTC day
-- for the controlled one-card test (2026-12-09). Enforced twice: by the function AND by the table itself.
-- Grants are unchanged (create or replace keeps them). The switch stays OFF; this only lowers a limit.
do $$ begin
  if (select coalesce(max(used), 0) from public.gv_openai_daily) > 9 then raise exception 'a day already above 9: stop'; end if;
end $$;
alter table public.gv_openai_daily drop constraint if exists gv_openai_daily_used_check;
alter table public.gv_openai_daily add constraint gv_openai_daily_used_check check (used between 0 and 9);
create or replace function public.gv_take_openai()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; ok boolean; d date := (now() at time zone 'utc')::date;
begin
  select openai_enabled, environment into c from public.gv_billable_control where id for share;  -- kill switch, share-locked
  if not found or not c.openai_enabled then
    return jsonb_build_object('ok', false, 'reason', 'disabled', 'environment', c.environment);
  end if;
  insert into public.gv_openai_daily as o (day, used) values (d, 1)
  on conflict (day) do update set used = o.used + 1 where o.used + 1 <= 9
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok, false),
    'reason', case when ok then null else 'limit' end, 'environment', c.environment);
end $$;
