-- Copied verbatim from the PROPOSED SQL on branch test/pricing-gate (counter v3 / OpenAI guard v1 / counter v4, commits d9ce243, ef43464). NOT applied to any Supabase database.
-- Migration "gv_billable_daily" (PROPOSED). TEST values hard-coded; Production gets its own migration later.

-- One row per UTC day = ONE shared total for all paid providers (G1).
create table if not exists public.gv_billable_daily (
  day        date    primary key,
  used       integer not null default 0 check (used between 0 and 20),   -- shared cap, enforced by the table itself
  cardsight  integer not null default 0 check (cardsight  >= 0),
  thecardapi integer not null default 0 check (thecardapi >= 0),
  check (cardsight + thecardapi = used)                                   -- the breakdown can't exceed the shared total
);

create table if not exists public.gv_billable_control (
  id             boolean primary key default true check (id),   -- exactly one row
  billable_enabled boolean not null default false,              -- CardSight/TheCardAPI kill switch, starts OFF
  openai_enabled   boolean not null default false,              -- used by the OpenAI guard proposal, starts OFF
  environment    text    not null check (environment = 'isolated-test')
);
insert into public.gv_billable_control (environment) values ('isolated-test') on conflict (id) do nothing;

alter table public.gv_billable_daily   enable row level security;
alter table public.gv_billable_control enable row level security;
-- Remove Supabase's default grants (§0). Nobody but the owner touches these tables directly.
revoke all on table public.gv_billable_daily, public.gv_billable_control
  from public, anon, authenticated, service_role;

create or replace function public.gv_take_billable(p_provider text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c  record;
  ok boolean;
  d  date := (now() at time zone 'utc')::date;
begin
  -- Lock the control row in SHARE mode for this whole call (G2): the kill switch must wait for
  -- in-flight takes, and any take that starts after the switch is committed sees it OFF.
  select billable_enabled, environment into c from public.gv_billable_control where id for share;
  if not found or not c.billable_enabled then
    return jsonb_build_object('ok', false, 'reason', 'disabled', 'environment', c.environment);
  end if;
  if p_provider is null or p_provider not in ('cardsight', 'thecardapi') then
    return jsonb_build_object('ok', false, 'reason', 'bad_provider', 'environment', c.environment);
  end if;
  -- One atomic statement on the single daily row: check and add together (G1).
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

revoke all on function public.gv_take_billable(text) from public, anon, authenticated, service_role;
-- EXECUTE goes ONLY to the restricted counter role (v2 §4, option C), and only after that role is approved:
-- grant execute on function public.gv_take_billable(text) to gv_billable_counter;
