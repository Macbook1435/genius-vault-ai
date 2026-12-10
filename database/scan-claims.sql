-- PROPOSED, NOT APPLIED. Needs the owner's explicit approval before it touches any database.
-- Cross-server duplicate-scan protection: one atomic claim per exact scan, shared by every server instance.
-- v2 (2026-12-10): every claim has a unique OWNER TOKEN and a LEASE.
--
-- A scan's fingerprint is a SHA-256 (hex) of the member, the exact photo bytes and any owner-entered details,
-- computed by the server (api/_lib/scan-claims.js). Before any paid request or scan-allowance reservation the server
-- calls gv_claim_scan:
--   * first claim                         -> ok, returns a new random owner token and the lease length
--   * same fingerprint, lease still valid -> refused 'in_flight' (double tap, retry, second server)
--   * same fingerprint finished recently  -> refused 'recent_duplicate' unless the owner confirmed a repeat
--   * in-flight claim whose LEASE EXPIRED -> may be taken over with a NEW token (a crashed function never blocks forever)
-- finish / release / renew act ONLY when the caller presents the token of the CURRENT owner AND its lease has not
-- expired, so a replaced or expired owner can never finish, release or extend a claim.
-- The app never lets a scan start a paid request after its paid-request deadline, and that deadline plus the longest
-- request timeout ends well before the lease (api/_lib/scan-timing.js), so a running scan cannot be taken over while
-- it is still allowed to spend.
-- The row lock (SELECT ... FOR UPDATE) and the primary key make two simultaneous claims impossible: exactly one wins.
-- No photos, image data, names or card details are stored: only the hash, the random token, timestamps, the log id.

create table if not exists public.gv_scan_claims (
  fingerprint text primary key check (fingerprint ~ '^[0-9a-f]{64}$'),
  status text not null check (status in ('in_flight', 'done')),
  owner_token uuid not null,
  claimed_at timestamptz not null default now(),
  lease_until timestamptz not null,
  finished_at timestamptz,
  scan_log_id uuid
);
alter table public.gv_scan_claims enable row level security; -- no policies: no direct table access for anyone
revoke all on public.gv_scan_claims from public;
-- Supabase grants new public tables/functions to anon, authenticated and service_role by default: take all of it back.
do $$ declare r text; begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.gv_scan_claims from %I', r); end if;
  end loop;
end $$;

-- v1 signatures (proposal of 2026-12-09, never applied) are removed if present: they had no owner token.
drop function if exists public.gv_finish_scan(text, uuid);
drop function if exists public.gv_release_scan_claim(text);

create or replace function public.gv_claim_scan(p_fp text, p_allow_repeat boolean default false,
  p_window_seconds integer default 600, p_lease_seconds integer default 120)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r public.gv_scan_claims%rowtype; t uuid := gen_random_uuid();
begin
  if p_fp is null or p_fp !~ '^[0-9a-f]{64}$' then return jsonb_build_object('ok', false, 'reason', 'bad_fingerprint'); end if;
  if p_window_seconds not between 0 and 86400 or p_lease_seconds not between 30 and 600 then
    return jsonb_build_object('ok', false, 'reason', 'bad_limits');
  end if;
  insert into public.gv_scan_claims as c (fingerprint, status, owner_token, lease_until)
    values (p_fp, 'in_flight', t, now() + make_interval(secs => p_lease_seconds))
    on conflict (fingerprint) do nothing returning * into r;
  if found then return jsonb_build_object('ok', true, 'reason', null, 'token', t, 'lease_seconds', p_lease_seconds); end if;
  -- Someone holds or held this fingerprint: lock the row and decide on its CURRENT state.
  select * into r from public.gv_scan_claims where fingerprint = p_fp for update;
  if not found then -- deleted (released) between our insert and our read: try once more
    insert into public.gv_scan_claims (fingerprint, status, owner_token, lease_until)
      values (p_fp, 'in_flight', t, now() + make_interval(secs => p_lease_seconds)) on conflict (fingerprint) do nothing;
    if found then return jsonb_build_object('ok', true, 'reason', null, 'token', t, 'lease_seconds', p_lease_seconds); end if;
    return jsonb_build_object('ok', false, 'reason', 'in_flight');
  end if;
  if r.status = 'in_flight' and r.lease_until > now() then
    return jsonb_build_object('ok', false, 'reason', 'in_flight');
  end if;
  if r.status = 'done' and r.finished_at > now() - make_interval(secs => p_window_seconds) and not coalesce(p_allow_repeat, false) then
    return jsonb_build_object('ok', false, 'reason', 'recent_duplicate', 'scan_log_id', r.scan_log_id,
      'seconds_ago', floor(extract(epoch from now() - r.finished_at)));
  end if;
  update public.gv_scan_claims set status = 'in_flight', owner_token = t, claimed_at = now(),
    lease_until = now() + make_interval(secs => p_lease_seconds), finished_at = null, scan_log_id = null
    where fingerprint = p_fp;
  return jsonb_build_object('ok', true, 'reason', case when r.status = 'done' then 'repeat_confirmed' else 'expired_lease_taken_over' end,
    'token', t, 'lease_seconds', p_lease_seconds);
end $$;

-- Only the CURRENT owner (matching token) with an UNEXPIRED lease may finish. A replaced owner's token no longer
-- matches, and an expired owner may already have been (or may at any moment be) replaced: in both cases nothing changes.
create or replace function public.gv_finish_scan(p_fp text, p_token uuid, p_scan_log_id uuid default null)
returns boolean language sql security definer set search_path = public as $$
  with u as (update public.gv_scan_claims set status = 'done', finished_at = now(), scan_log_id = p_scan_log_id
    where fingerprint = p_fp and owner_token = p_token and status = 'in_flight' and lease_until > now() returning 1)
  select exists (select 1 from u);
$$;

-- A scan that failed before producing a result gives ITS OWN, UNEXPIRED claim back, so the owner can simply try again.
-- An expired claim is left alone: it is free to be taken over anyway, and deleting it could race a new owner.
create or replace function public.gv_release_scan_claim(p_fp text, p_token uuid)
returns boolean language sql security definer set search_path = public as $$
  with d as (delete from public.gv_scan_claims where fingerprint = p_fp and owner_token = p_token and status = 'in_flight'
    and lease_until > now() returning 1)
  select exists (select 1 from d);
$$;

-- Extend the CURRENT owner's lease. Refused for a wrong token, a finished claim or a lease that has already expired
-- (an expired owner may have been replaced; it must stop, never come back).
create or replace function public.gv_renew_scan_claim(p_fp text, p_token uuid, p_lease_seconds integer default 120)
returns boolean language sql security definer set search_path = public as $$
  with u as (update public.gv_scan_claims set lease_until = now() + make_interval(secs => p_lease_seconds)
    where fingerprint = p_fp and owner_token = p_token and status = 'in_flight' and lease_until > now()
      and p_lease_seconds between 30 and 600 returning 1)
  select exists (select 1 from u);
$$;

-- Housekeeping: rows older than a day carry no protection value.
create or replace function public.gv_prune_scan_claims()
returns integer language sql security definer set search_path = public as $$
  with d as (delete from public.gv_scan_claims where coalesce(finished_at, claimed_at) < now() - interval '1 day' returning 1)
  select count(*)::integer from d;
$$;

revoke all on function public.gv_claim_scan(text, boolean, integer, integer) from public;
revoke all on function public.gv_finish_scan(text, uuid, uuid) from public;
revoke all on function public.gv_release_scan_claim(text, uuid) from public;
revoke all on function public.gv_renew_scan_claim(text, uuid, integer) from public;
revoke all on function public.gv_prune_scan_claims() from public;
do $$ declare r text; begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.gv_claim_scan(text, boolean, integer, integer) from %I', r);
      execute format('revoke all on function public.gv_finish_scan(text, uuid, uuid) from %I', r);
      execute format('revoke all on function public.gv_release_scan_claim(text, uuid) from %I', r);
      execute format('revoke all on function public.gv_renew_scan_claim(text, uuid, integer) from %I', r);
      execute format('revoke all on function public.gv_prune_scan_claims() from %I', r);
    end if;
  end loop;
end $$;
-- Only the existing restricted server login (the one the spending counter uses) may call them.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'gv_billable_counter') then
    grant execute on function public.gv_claim_scan(text, boolean, integer, integer) to gv_billable_counter;
    grant execute on function public.gv_finish_scan(text, uuid, uuid) to gv_billable_counter;
    grant execute on function public.gv_release_scan_claim(text, uuid) to gv_billable_counter;
    grant execute on function public.gv_renew_scan_claim(text, uuid, integer) to gv_billable_counter;
  end if;
end $$;
