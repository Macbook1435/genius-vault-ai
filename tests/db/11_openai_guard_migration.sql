-- Copied verbatim from the PROPOSED SQL on branch test/pricing-gate (counter v3 / OpenAI guard v1 / counter v4, commits d9ce243, ef43464). NOT applied to any Supabase database.
create table if not exists public.gv_openai_daily (
  day  date    primary key,
  used integer not null default 0 check (used between 0 and 60)   -- TEST cap, enforced by the table itself
);
alter table public.gv_openai_daily enable row level security;
revoke all on table public.gv_openai_daily from public, anon, authenticated, service_role;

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
  on conflict (day) do update set used = o.used + 1 where o.used + 1 <= 60
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok, false),
    'reason', case when ok then null else 'limit' end, 'environment', c.environment);
end $$;
revoke all on function public.gv_take_openai() from public, anon, authenticated, service_role;
-- grant execute on function public.gv_take_openai() to gv_billable_counter;   -- only after that role is approved
