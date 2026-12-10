-- PROPOSED, NOT APPLIED (2026-12-09). Needs the owner's explicit approval before it touches any database.
-- Cross-server duplicate-scan protection: one atomic claim per exact scan, shared by every server instance.
--
-- A scan's fingerprint is a SHA-256 (hex) of the member, the exact photo bytes and any owner-entered details,
-- computed by the server (api/_lib/scan-claims.js). Before any paid request or scan-allowance reservation the server
-- calls gv_claim_scan:
--   * first claim                         -> ok (in_flight)
--   * same fingerprint still in flight    -> refused 'in_flight' (simultaneous double tap, retry, second server)
--   * same fingerprint finished recently  -> refused 'recent_duplicate' unless the owner confirmed a repeat
--   * claim older than the stale limit    -> may be taken over (a crashed function never blocks forever)
-- The row lock (SELECT ... FOR UPDATE) and the primary key make two simultaneous claims impossible: exactly one wins.
-- No photos, image data, names or card details are stored: only the hash, timestamps and the scan log id.

create table if not exists public.gv_scan_claims (
  fingerprint text primary key check (fingerprint ~ '^[0-9a-f]{64}$'),
  status text not null check (status in ('in_flight', 'done')),
  claimed_at timestamptz not null default now(),
  finished_at timestamptz,
  scan_log_id uuid
);
alter table public.gv_scan_claims enable row level security; -- no policies: no direct table access for anyone
revoke all on public.gv_scan_claims from public;
-- Supabase grants new public tables/functions to anon, authenticated and service_role by default: take all of it back
-- (found by tests/db/run-scan-claims-sql-tests.sh). The functions' grants are revoked again below.
do $$ declare r text; begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.gv_scan_claims from %I', r); end if;
  end loop;
end $$;

create or replace function public.gv_claim_scan(p_fp text, p_allow_repeat boolean default false,
  p_window_seconds integer default 600, p_stale_seconds integer default 300)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r public.gv_scan_claims%rowtype;
begin
  if p_fp is null or p_fp !~ '^[0-9a-f]{64}$' then return jsonb_build_object('ok', false, 'reason', 'bad_fingerprint'); end if;
  if p_window_seconds not between 0 and 86400 or p_stale_seconds not between 30 and 3600 then
    return jsonb_build_object('ok', false, 'reason', 'bad_limits');
  end if;
  insert into public.gv_scan_claims as c (fingerprint, status) values (p_fp, 'in_flight')
    on conflict (fingerprint) do nothing returning * into r;
  if found then return jsonb_build_object('ok', true, 'reason', null); end if;
  -- Someone holds or held this fingerprint: lock the row and decide on its CURRENT state.
  select * into r from public.gv_scan_claims where fingerprint = p_fp for update;
  if not found then -- deleted (released) between our insert and our read: try once more
    insert into public.gv_scan_claims (fingerprint, status) values (p_fp, 'in_flight') on conflict (fingerprint) do nothing;
    if found then return jsonb_build_object('ok', true, 'reason', null); end if;
    return jsonb_build_object('ok', false, 'reason', 'in_flight');
  end if;
  if r.status = 'in_flight' and r.claimed_at > now() - make_interval(secs => p_stale_seconds) then
    return jsonb_build_object('ok', false, 'reason', 'in_flight');
  end if;
  if r.status = 'done' and r.finished_at > now() - make_interval(secs => p_window_seconds) and not coalesce(p_allow_repeat, false) then
    return jsonb_build_object('ok', false, 'reason', 'recent_duplicate', 'scan_log_id', r.scan_log_id,
      'seconds_ago', floor(extract(epoch from now() - r.finished_at)));
  end if;
  update public.gv_scan_claims set status = 'in_flight', claimed_at = now(), finished_at = null, scan_log_id = null
    where fingerprint = p_fp;
  return jsonb_build_object('ok', true, 'reason', case when r.status = 'done' then 'repeat_confirmed' else 'stale_taken_over' end);
end $$;

create or replace function public.gv_finish_scan(p_fp text, p_scan_log_id uuid default null)
returns boolean language sql security definer set search_path = public as $$
  update public.gv_scan_claims set status = 'done', finished_at = now(), scan_log_id = p_scan_log_id
    where fingerprint = p_fp and status = 'in_flight' returning true;
$$;

-- A scan that failed before producing a result gives its claim back, so the owner can simply try again.
create or replace function public.gv_release_scan_claim(p_fp text)
returns boolean language sql security definer set search_path = public as $$
  delete from public.gv_scan_claims where fingerprint = p_fp and status = 'in_flight' returning true;
$$;

-- Housekeeping: rows older than a day carry no protection value.
create or replace function public.gv_prune_scan_claims()
returns integer language sql security definer set search_path = public as $$
  with d as (delete from public.gv_scan_claims where coalesce(finished_at, claimed_at) < now() - interval '1 day' returning 1)
  select count(*)::integer from d;
$$;

revoke all on function public.gv_claim_scan(text, boolean, integer, integer) from public;
revoke all on function public.gv_finish_scan(text, uuid) from public;
revoke all on function public.gv_release_scan_claim(text) from public;
revoke all on function public.gv_prune_scan_claims() from public;
do $$ declare r text; begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.gv_claim_scan(text, boolean, integer, integer) from %I', r);
      execute format('revoke all on function public.gv_finish_scan(text, uuid) from %I', r);
      execute format('revoke all on function public.gv_release_scan_claim(text) from %I', r);
      execute format('revoke all on function public.gv_prune_scan_claims() from %I', r);
    end if;
  end loop;
end $$;
-- Only the existing restricted server login (the one the spending counter uses) may call them.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'gv_billable_counter') then
    grant execute on function public.gv_claim_scan(text, boolean, integer, integer) to gv_billable_counter;
    grant execute on function public.gv_finish_scan(text, uuid) to gv_billable_counter;
    grant execute on function public.gv_release_scan_claim(text) to gv_billable_counter;
  end if;
end $$;
