-- PROPOSED (2026-12-23), TEST ONLY until Gary approves otherwise: one source of truth for the OpenAI daily REQUEST limit.
--
-- Why: on 2026-12-23 the TEST limit was raised to 20 inside gv_take_openai(), but the table's CHECK constraint still
-- allowed only 9. The 10th request hit the constraint, the database raised an error, and the scanner refused the
-- request (reason daily_counter_error). That failed safe, but the two limits had drifted apart.
--
-- What this does (everything in one transaction):
--   * gv_openai_limit_raise: one row per approved one-day raise (10..120 requests). No row = the normal limit of 9.
--   * gv_openai_limit_for(day): the ONLY place the limit is worked out.
--   * gv_take_openai() asks gv_openai_limit_for(); the table enforces the same answer through a trigger.
--     So the function and the table can no longer disagree.
--   * Backstop: the table's CHECK still refuses anything above 120 or below 0, whatever the raise table says.
--   * The approved raises already used (2026-12-12: 25, 2026-12-13: 30, 2026-12-18: 120) are recorded so existing
--     rows stay valid. NO raise is added for 2026-12-23: Gary did not approve one, so that day goes back to 9.
-- What it does NOT change: the switch, the environment label, the $1 dollar cap, grants for the counter role,
-- gv_take_billable(), the per-scan attempt cap in the app.
--
-- A future one-day raise (still needs Gary's approval each time) is then ONE statement, e.g.:
--   insert into public.gv_openai_limit_raise (day, max_used, note) values ('2026-12-24', 20, 'Gary approved ...');
begin;

do $$ begin
  if to_regclass('public.gv_openai_daily') is null or to_regprocedure('public.gv_take_openai()') is null
     or to_regclass('public.gv_billable_control') is null then
    raise exception 'spending counter not installed: stop';
  end if;
  if (select environment from public.gv_billable_control where id) <> 'isolated-test' then
    raise exception 'not the isolated TEST database: stop';
  end if;
end $$;

lock table public.gv_openai_daily in exclusive mode;   -- no request can be counted while the limit is rebuilt

create table if not exists public.gv_openai_limit_raise (
  day        date        primary key,
  max_used   integer     not null check (max_used between 10 and 120),
  note       text        not null check (length(btrim(note)) between 1 and 200),
  created_at timestamptz not null default now()
);
alter table public.gv_openai_limit_raise enable row level security;
revoke all on table public.gv_openai_limit_raise from public, anon, authenticated, service_role, gv_billable_counter;

insert into public.gv_openai_limit_raise (day, max_used, note) values
  ('2026-12-12', 25,  'Historical: approved one-day TEST raise already used'),
  ('2026-12-13', 30,  'Historical: approved one-day TEST raise already used'),
  ('2026-12-18', 120, 'Historical: approved one-day TEST raise already used (10-card identity test)')
on conflict (day) do nothing;

create or replace function public.gv_openai_limit_for(p_day date)
returns integer
language sql stable security definer set search_path = public as $$
  select coalesce((select max_used from public.gv_openai_limit_raise where day = p_day), 9);
$$;
revoke all on function public.gv_openai_limit_for(date) from public, anon, authenticated, service_role, gv_billable_counter;

create or replace function public.gv_openai_daily_enforce()
returns trigger
language plpgsql security definer set search_path = public as $$
declare lim integer := public.gv_openai_limit_for(new.day);
begin
  if new.used is null or new.used < 0 or new.used > lim then
    raise exception 'gv_openai_daily: % requests on % is above the limit of %', new.used, new.day, lim
      using errcode = 'check_violation';
  end if;
  return new;
end $$;
revoke all on function public.gv_openai_daily_enforce() from public, anon, authenticated, service_role, gv_billable_counter;

drop trigger if exists gv_openai_daily_enforce on public.gv_openai_daily;
create trigger gv_openai_daily_enforce before insert or update on public.gv_openai_daily
  for each row execute function public.gv_openai_daily_enforce();

-- Every existing day must already fit its limit, or nothing is changed.
do $$ declare bad text; begin
  select string_agg(day || '=' || used, ', ') into bad from public.gv_openai_daily
   where used > public.gv_openai_limit_for(day) or used < 0;
  if bad is not null then raise exception 'existing days above their limit (%): stop', bad; end if;
end $$;

alter table public.gv_openai_daily drop constraint if exists gv_openai_daily_used_check;
alter table public.gv_openai_daily add constraint gv_openai_daily_used_check check (used between 0 and 120);

create or replace function public.gv_take_openai()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare c record; ok boolean; d date := (now() at time zone 'utc')::date;
  lim integer := public.gv_openai_limit_for((now() at time zone 'utc')::date);   -- the one source of truth
begin
  select openai_enabled, environment into c from public.gv_billable_control where id for share;  -- kill switch
  if not found or not c.openai_enabled then
    return jsonb_build_object('ok', false, 'reason', 'disabled', 'environment', c.environment);
  end if;
  insert into public.gv_openai_daily as o (day, used) values (d, 1)
  on conflict (day) do update set used = o.used + 1 where o.used + 1 <= lim
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok, false),
    'reason', case when ok then null else 'limit' end, 'environment', c.environment);
end $$;

commit;
