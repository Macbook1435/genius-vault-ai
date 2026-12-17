-- PROPOSED upgrade v1 → v2 of the benchmark spend meter (applied v1 = tests/db/bench_spend.sql at 0df7fe7).
-- Fixes ChatGPT's / Claude's finding (2026-11-30): gv_bench_settle trusted its caller. A caller could pass a negative
-- actual cost (lowering recorded spend), a fake or oversized reservation, an unknown provider, or settle the same
-- request twice. v2: every reservation gets an ID in a ledger; settle takes only (reservation ID, actual cost); the
-- provider and the reserved amount come from the ledger, a reservation can be settled exactly once, and costs must be
-- >= 0 (null = unknown = full reservation). Existing cap rows and their switches are kept unchanged.
-- Tested only on a throwaway local PostgreSQL. Applying it to the isolated test DB needs Gary's separate approval.

create table if not exists public.gv_bench_reservations (
  id          bigint generated always as identity primary key,
  provider    text   not null check (provider in ('openai', 'google', 'anthropic')),
  amount      bigint not null check (amount > 0),
  created_at  timestamptz not null default now(),
  settled_at  timestamptz,
  actual      bigint check (actual is null or actual >= 0),
  charged     bigint check (charged is null or charged >= 0),
  check ((settled_at is null and charged is null) or (settled_at is not null and charged is not null))
);
alter table public.gv_bench_reservations enable row level security;
revoke all on table public.gv_bench_reservations from public, anon, authenticated, service_role;
revoke all on sequence public.gv_bench_reservations_id_seq from public, anon, authenticated, service_role;

-- v1 functions are replaced; the old 3-argument settle is removed so it can never be called again.
drop function if exists public.gv_bench_settle(text, bigint, bigint);
drop function if exists public.gv_bench_reserve(text, bigint);

create function public.gv_bench_reserve(p_provider text, p_amount bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.gv_bench_spend%rowtype; r public.gv_bench_spend%rowtype; v_id bigint;
begin
  if p_provider is null or p_provider not in ('openai', 'google', 'anthropic') then return jsonb_build_object('ok', false, 'reason', 'bad_provider'); end if;
  if p_amount is null or p_amount <= 0 then return jsonb_build_object('ok', false, 'reason', 'bad_amount'); end if;
  select * into t from public.gv_bench_spend where provider = 'total' for update;
  select * into r from public.gv_bench_spend where provider = p_provider for update;
  if t.provider is null or r.provider is null then return jsonb_build_object('ok', false, 'reason', 'not_configured'); end if;
  if not t.enabled or not r.enabled then return jsonb_build_object('ok', false, 'reason', 'disabled'); end if;
  if r.spent_micro + r.reserved_micro + p_amount > r.cap_micro or t.spent_micro + t.reserved_micro + p_amount > t.cap_micro then
    return jsonb_build_object('ok', false, 'reason', 'cap');
  end if;
  update public.gv_bench_spend set reserved_micro = reserved_micro + p_amount where provider in ('total', p_provider);
  insert into public.gv_bench_reservations (provider, amount) values (p_provider, p_amount) returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create function public.gv_bench_settle(p_id bigint, p_actual bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v public.gv_bench_reservations%rowtype; v_charge bigint; v_over bigint;
begin
  if p_id is null then return jsonb_build_object('ok', false, 'reason', 'bad_reservation'); end if;
  if p_actual is not null and p_actual < 0 then return jsonb_build_object('ok', false, 'reason', 'negative_cost'); end if;
  select * into v from public.gv_bench_reservations where id = p_id for update;    -- one settle at a time per reservation
  if v.id is null then return jsonb_build_object('ok', false, 'reason', 'unknown_reservation'); end if;
  if v.settled_at is not null then return jsonb_build_object('ok', false, 'reason', 'already_settled'); end if;
  v_charge := coalesce(p_actual, v.amount);                                       -- unknown = full reservation; never capped
  v_over   := case when p_actual is null then 0 else greatest(p_actual - v.amount, 0) end;
  perform 1 from public.gv_bench_spend where provider = 'total' for update;
  perform 1 from public.gv_bench_spend where provider = v.provider for update;
  update public.gv_bench_spend
     set reserved_micro = reserved_micro - v.amount, spent_micro = spent_micro + v_charge, overage_micro = overage_micro + v_over
   where provider in ('total', v.provider);
  update public.gv_bench_reservations set settled_at = now(), actual = p_actual, charged = v_charge where id = p_id;
  if v_over > 0 then update public.gv_bench_spend set enabled = false; end if;      -- overage: stop the ENTIRE benchmark
  return jsonb_build_object('ok', true, 'charged', v_charge, 'overage', v_over);
end $$;

revoke all on function public.gv_bench_reserve(text, bigint), public.gv_bench_settle(bigint, bigint) from public, anon, authenticated, service_role;
