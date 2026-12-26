-- PROPOSED, NOT APPLIED (2026-12-17). Needs Gary's explicit approval for each database it is installed on.
-- OpenAI DAILY DOLLAR CAP, on top of the existing daily REQUEST limit (gv_take_openai). Both must allow a request.
--
-- gv_take_openai_usd(p_micro): before each OpenAI request the server reserves that request's WORST-CASE cost in
--   micro-dollars (api/_lib/openai-cost.js). Refused ('usd_limit') if today's reserved total would pass the cap,
--   refused ('bad_reservation') outside 1..500000 ($0.50). Otherwise it runs gv_take_openai() (switch, environment,
--   request limit) and, only if that allowed the request, adds the reservation. One transaction, rows locked in a
--   fixed order (dollar row first, then gv_take_openai's own locks), so the two limits can never drift apart.
--   Each allowed reservation is written to a ledger under a new random id, which is returned.
-- gv_settle_openai_usd(p_id, p_actual): after OpenAI answers with a usage report, gives back the unspent part of
--   THAT reservation, ONCE: only an unsettled ledger row, only when 0 <= actual <= its reserved amount, and only on
--   the day it was reserved. A repeat, an unknown id or a bigger "actual" changes nothing. No usage report -> the
--   server never settles, so the full worst case stays counted (errs toward stopping early).
-- The daily cap lives in the function (one place); changing it is a reviewed migration like this one.
-- Requires the existing counter objects (gv_billable_control, gv_openai_daily, gv_take_openai, gv_billable_counter).

do $pre$ begin
  if to_regprocedure('public.gv_take_openai()') is null or to_regclass('public.gv_billable_control') is null then
    raise exception 'spending counter not installed: stop'; end if;
  if not exists (select 1 from pg_roles where rolname = 'gv_billable_counter') then
    raise exception 'counter login missing: stop'; end if;
end $pre$;

create table if not exists public.gv_openai_daily_usd (
  day date primary key,
  reserved_micro bigint not null default 0 check (reserved_micro >= 0 and reserved_micro <= 1000000)
);
create table if not exists public.gv_openai_usd_ledger (
  id uuid primary key,
  day date not null,
  reserved_micro bigint not null check (reserved_micro between 1 and 500000),
  actual_micro bigint check (actual_micro is null or (actual_micro >= 0 and actual_micro <= reserved_micro)),
  created_at timestamptz not null default now(),
  settled_at timestamptz
);
alter table public.gv_openai_daily_usd enable row level security; -- no policies: no direct access for anyone
alter table public.gv_openai_usd_ledger enable row level security;
revoke all on public.gv_openai_daily_usd from public;
revoke all on public.gv_openai_usd_ledger from public;
do $$ declare r text; begin
  foreach r in array array['anon', 'authenticated', 'service_role', 'gv_billable_counter'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.gv_openai_daily_usd from %I', r);
      execute format('revoke all on public.gv_openai_usd_ledger from %I', r);
    end if;
  end loop;
end $$;

create or replace function public.gv_take_openai_usd(p_micro bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  cap constant bigint := 1000000;              -- $1.00 per UTC day (Gary-approved value goes here)
  d date := (now() at time zone 'utc')::date;
  cur bigint; r jsonb; env text; rid uuid := gen_random_uuid();
begin
  select environment into env from public.gv_billable_control where id;
  if p_micro is null or p_micro < 1 or p_micro > 500000 then
    return jsonb_build_object('ok', false, 'reason', 'bad_reservation', 'environment', env);
  end if;
  insert into public.gv_openai_daily_usd (day) values (d) on conflict (day) do nothing;
  select reserved_micro into cur from public.gv_openai_daily_usd where day = d for update;
  if cur + p_micro > cap then
    return jsonb_build_object('ok', false, 'reason', 'usd_limit', 'environment', env);
  end if;
  r := public.gv_take_openai();                -- switch + environment + daily REQUEST limit, unchanged
  if coalesce((r->>'ok')::boolean, false) is not true then return r; end if;
  update public.gv_openai_daily_usd set reserved_micro = reserved_micro + p_micro where day = d;
  insert into public.gv_openai_usd_ledger (id, day, reserved_micro) values (rid, d, p_micro);
  return r || jsonb_build_object('reservation', rid, 'reserved_micro', p_micro);
end $$;

create or replace function public.gv_settle_openai_usd(p_id uuid, p_actual bigint)
returns boolean language plpgsql security definer set search_path = public as $$
declare l record;
begin
  if p_id is null or p_actual is null or p_actual < 0 then return false; end if;
  -- Same lock order as the take: the day's dollar row first, then the ledger row.
  select day into l from public.gv_openai_usd_ledger where id = p_id;
  if not found then return false; end if;
  perform 1 from public.gv_openai_daily_usd where day = l.day for update;
  select * into l from public.gv_openai_usd_ledger where id = p_id for update;
  if l.settled_at is not null or p_actual > l.reserved_micro then return false; end if;
  update public.gv_openai_usd_ledger set actual_micro = p_actual, settled_at = now() where id = p_id;
  update public.gv_openai_daily_usd set reserved_micro = greatest(reserved_micro - (l.reserved_micro - p_actual), 0)
    where day = l.day;
  return true;
end $$;

revoke all on function public.gv_take_openai_usd(bigint) from public;
revoke all on function public.gv_settle_openai_usd(uuid, bigint) from public;
do $$ declare r text; begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.gv_take_openai_usd(bigint) from %I', r);
      execute format('revoke all on function public.gv_settle_openai_usd(uuid, bigint) from %I', r);
    end if;
  end loop;
end $$;
grant execute on function public.gv_take_openai_usd(bigint) to gv_billable_counter;
grant execute on function public.gv_settle_openai_usd(uuid, bigint) to gv_billable_counter;
