-- PROPOSED benchmark spend meter (test 3 and 7 of benchmark plan section 6a). Tested only on a throwaway local
-- PostgreSQL by run-bench-spend-sql-tests.sh. NOT applied to any Supabase database (that needs Gary's approval).
-- Amounts are micro-USD. One row per provider plus "total"; every reserve/settle locks "total" first, then the provider.
create table if not exists public.gv_bench_spend (
  provider       text    primary key check (provider in ('openai', 'google', 'anthropic', 'total')),
  cap_micro      bigint  not null check (cap_micro >= 0),
  spent_micro    bigint  not null default 0 check (spent_micro >= 0),
  reserved_micro bigint  not null default 0 check (reserved_micro >= 0),
  overage_micro  bigint  not null default 0 check (overage_micro >= 0),
  enabled        boolean not null default false,                        -- kill switch, starts OFF
  -- Never above the cap, EXCEPT when a real overage was recorded: then the full actual spend must be visible
  -- (it is never hidden by capping), and the meter is switched off everywhere.
  check (spent_micro + reserved_micro <= cap_micro or overage_micro > 0)
);
alter table public.gv_bench_spend enable row level security;
revoke all on table public.gv_bench_spend from public, anon, authenticated, service_role;

create or replace function public.gv_bench_reserve(p_provider text, p_amount bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.gv_bench_spend%rowtype; r public.gv_bench_spend%rowtype;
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
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.gv_bench_settle(p_provider text, p_reserved bigint, p_actual bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_charge bigint := coalesce(p_actual, p_reserved);   -- full actual cost (unknown = full reservation), never capped
        v_over   bigint := case when p_actual is null then 0 else greatest(p_actual - p_reserved, 0) end;
begin
  perform 1 from public.gv_bench_spend where provider = 'total' for update;
  perform 1 from public.gv_bench_spend where provider = p_provider for update;
  update public.gv_bench_spend
     set reserved_micro = reserved_micro - p_reserved, spent_micro = spent_micro + v_charge, overage_micro = overage_micro + v_over
   where provider in ('total', p_provider);
  -- An overage means the worst-case estimate was wrong: stop the ENTIRE benchmark (all providers and the total).
  if v_over > 0 then update public.gv_bench_spend set enabled = false; end if;
  return jsonb_build_object('charged', v_charge, 'overage', v_over);
end $$;

revoke all on function public.gv_bench_reserve(text, bigint), public.gv_bench_settle(text, bigint, bigint) from public, anon, authenticated, service_role;
