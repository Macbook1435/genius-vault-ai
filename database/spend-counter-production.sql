-- PROPOSED, NOT APPLIED. PRODUCTION spending counter (2026-12-13, Gary-approved offline step 1: preparation only).
-- Applying it to the production database needs Gary's separate, explicit approval.
--
-- Built from the SQL that passed the offline database tests and runs on the isolated TEST project
-- (tests/db/10_counter_v3_migration.sql, 11_openai_guard_migration.sql, 20_counter_role.sql, 30_openai_cap_9_test_day.sql).
-- Differences from TEST, and nothing else:
--   * the environment label is 'production' (the app refuses a counter whose label differs from GV_SPEND_ENVIRONMENT);
--   * the OpenAI allowance starts at 9 requests per UTC day (function AND table);
--   * BOTH switches start OFF: no paid request of any kind until Gary approves switching OpenAI on;
--   * the restricted login is created WITHOUT a password: Gary sets it himself in the Supabase SQL editor
--     (it must never appear in this file, in chat, or in code), then puts the same value in the Vercel production
--     setting GV_SPEND_COUNTER_PASSWORD.
-- One transaction: either everything is created or nothing is. Running it a second time changes nothing
-- (if not exists / on conflict do nothing / create or replace), and it refuses to run on a database labelled TEST.
-- If a production counter ALREADY exists (ChatGPT review 2026-12-13): both switches are forced OFF, and the file
-- stops (changing nothing) unless every existing table limit, the login's powers and all privileges match exactly.
-- Run database/production-preflight-inspect.sql (read-only) first, and confirm the project is production's.
begin;
set local lock_timeout = '10s';

do $$ declare found_other boolean; begin
  -- dynamic SQL: the table may not exist yet (a static reference would fail before the check runs)
  if to_regclass('public.gv_billable_control') is not null then
    execute 'select exists (select 1 from public.gv_billable_control where environment <> ''production'')' into found_other;
    if found_other then raise exception 'this database already has a non-production spending counter: stop'; end if;
  end if;
end $$;

-- One row per UTC day: ONE shared total for the other paid providers (CardSight / TheCardAPI). Switched OFF below.
create table if not exists public.gv_billable_daily (
  day        date    primary key,
  used       integer not null default 0 check (used between 0 and 20),
  cardsight  integer not null default 0 check (cardsight  >= 0),
  thecardapi integer not null default 0 check (thecardapi >= 0),
  check (cardsight + thecardapi = used)
);

create table if not exists public.gv_billable_control (
  id               boolean primary key default true check (id),   -- exactly one row
  billable_enabled boolean not null default false,                -- CardSight/TheCardAPI switch: starts OFF
  openai_enabled   boolean not null default false,                -- OpenAI switch: starts OFF
  environment      text    not null check (environment = 'production')
);
insert into public.gv_billable_control (environment) values ('production') on conflict (id) do nothing;

create table if not exists public.gv_openai_daily (
  day  date    primary key,
  used integer not null default 0 check (used between 0 and 9)    -- production allowance, enforced by the table too
);

alter table public.gv_billable_daily   enable row level security;
alter table public.gv_billable_control enable row level security;
alter table public.gv_openai_daily     enable row level security;
revoke all on table public.gv_billable_daily, public.gv_billable_control, public.gv_openai_daily
  from public, anon, authenticated, service_role;

create or replace function public.gv_take_billable(p_provider text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c  record;
  ok boolean;
  d  date := (now() at time zone 'utc')::date;
begin
  select billable_enabled, environment into c from public.gv_billable_control where id for share;
  if not found or not c.billable_enabled then
    return jsonb_build_object('ok', false, 'reason', 'disabled', 'environment', c.environment);
  end if;
  if p_provider is null or p_provider not in ('cardsight', 'thecardapi') then
    return jsonb_build_object('ok', false, 'reason', 'bad_provider', 'environment', c.environment);
  end if;
  insert into public.gv_billable_daily as b (day, used, cardsight, thecardapi)
  values (d, 1, (p_provider = 'cardsight')::int, (p_provider = 'thecardapi')::int)
  on conflict (day) do update
    set used       = b.used + 1,
        cardsight  = b.cardsight  + excluded.cardsight,
        thecardapi = b.thecardapi + excluded.thecardapi
    where b.used + 1 <= 20
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok, false),
    'reason', case when ok then null else 'limit' end, 'environment', c.environment);
end $$;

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

revoke all on function public.gv_take_billable(text) from public, anon, authenticated, service_role;
revoke all on function public.gv_take_openai()       from public, anon, authenticated, service_role;

-- The restricted login: can do nothing but run the two counter functions (and, after database/scan-claims.sql, the
-- duplicate-scan claim functions). No table access, 2 s statement timeout, at most 5 connections. NO PASSWORD HERE.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'gv_billable_counter') then
    create role gv_billable_counter login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 5;
  end if;
end $$;
alter role gv_billable_counter set statement_timeout = '2s';
grant usage on schema public to gv_billable_counter;
grant execute on function public.gv_take_billable(text) to gv_billable_counter;
grant execute on function public.gv_take_openai()       to gv_billable_counter;

-- An install ALWAYS leaves every paid request switched OFF, even if a counter already existed with a switch on
-- (ChatGPT review 2026-12-13). Switching OpenAI on is a separate, approved step.
update public.gv_billable_control set openai_enabled = false, billable_enabled = false;

-- Final verification. If ANY existing object differs from what this file defines (an older counter with other limits,
-- a login with extra powers, extra grants), stop: the whole transaction is undone and nothing changes.
do $$ declare v text; begin
  select string_agg(pg_get_constraintdef(oid), ' | ' order by pg_get_constraintdef(oid) collate "C") into v
    from pg_constraint where conrelid = 'public.gv_openai_daily'::regclass and contype = 'c';
  if v is distinct from 'CHECK (((used >= 0) AND (used <= 9)))' then
    raise exception 'existing OpenAI daily table has a different limit (%): stop', v; end if;
  select string_agg(pg_get_constraintdef(oid), ' | ' order by pg_get_constraintdef(oid) collate "C") into v
    from pg_constraint where conrelid = 'public.gv_billable_control'::regclass and contype = 'c';
  if v is distinct from 'CHECK ((environment = ''production''::text)) | CHECK (id)' then
    raise exception 'existing control table differs (%): stop', v; end if;
  if (select count(*) from public.gv_billable_control) <> 1
     or exists (select 1 from public.gv_billable_control where openai_enabled or billable_enabled or environment <> 'production') then
    raise exception 'control row is not exactly one production row with both switches off: stop'; end if;
  select string_agg(pg_get_constraintdef(oid), ' | ' order by pg_get_constraintdef(oid) collate "C") into v
    from pg_constraint where conrelid = 'public.gv_billable_daily'::regclass and contype = 'c';
  if v is distinct from 'CHECK (((cardsight + thecardapi) = used)) | CHECK (((used >= 0) AND (used <= 20))) | CHECK ((cardsight >= 0)) | CHECK ((thecardapi >= 0))' then
    raise exception 'existing other-providers daily table differs (%): stop', v; end if;
  if exists (select 1 from pg_roles where rolname = 'gv_billable_counter' and (rolsuper or rolbypassrls or rolcreaterole
      or rolcreatedb or rolreplication or rolinherit or rolconnlimit <> 5 or not rolcanlogin)) then
    raise exception 'existing counter login has different powers: stop'; end if;
  if exists (select 1 from pg_auth_members where member = 'gv_billable_counter'::regrole) then
    raise exception 'existing counter login is a member of another role: stop'; end if;
  -- Beyond the owner, the ONLY privileges on the counter objects are EXECUTE on the two functions for the login.
  if exists (
    select 1 from pg_class c cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
    where c.oid in ('public.gv_billable_daily'::regclass, 'public.gv_billable_control'::regclass, 'public.gv_openai_daily'::regclass)
      and a.grantee <> c.relowner
    union all
    select 1 from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    where p.oid in ('public.gv_take_billable(text)'::regprocedure, 'public.gv_take_openai()'::regprocedure)
      and a.grantee <> p.proowner and not (a.grantee = 'gv_billable_counter'::regrole and a.privilege_type = 'EXECUTE')) then
    raise exception 'unexpected privileges on the counter objects: stop'; end if;
end $$;
commit;

-- AFTER this file (each step separately approved):
--   1. Gary, in the Supabase SQL editor of the PRODUCTION project only:
--        alter role gv_billable_counter with password '<a new strong password, typed only there and in Vercel>';
--   2. database/scan-claims.sql (duplicate-scan claims; same restricted login).
--   3. Vercel production settings (Gary): GV_SPEND_ENVIRONMENT=production, GV_SPEND_COUNTER_PROJECT,
--      GV_SPEND_COUNTER_POOLER_HOST, GV_SPEND_COUNTER_CA_PEM, GV_SPEND_COUNTER_PASSWORD.
--   4. Only after the release is verified, and with Gary's approval:
--        update public.gv_billable_control set openai_enabled = true;   -- billable stays false
