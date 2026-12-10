#!/usr/bin/env bash
# Offline tests of the PROPOSED duplicate-scan claim SQL (database/scan-claims.sql) against a throwaway local
# PostgreSQL (v2 2026-12-10: owner tokens, leases, concurrent rollback). Unix socket only, no network listener, no credentials, deleted at the end. Never touches Supabase.
# Usage: tests/db/run-scan-claims-sql-tests.sh   (needs PostgreSQL 16+ server binaries; PG_BIN may point to them)
set -u
for v in $(env | sed -n 's/^\(PG[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
TMP="$(mktemp -d /tmp/gv-claims-sql-XXXX)"; SOCK="$TMP"
RUNAS=(); if [ "$(id -u)" = 0 ]; then chown postgres "$TMP"; RUNAS=(su postgres -c); fi
run_pg() { if [ ${#RUNAS[@]} -gt 0 ]; then "${RUNAS[@]}" "$*"; else bash -c "$*"; fi; }
cleanup() { run_pg "$PG_BIN/pg_ctl -D $TMP/data -m immediate stop" >/dev/null 2>&1; rm -rf "$TMP"; }
trap cleanup EXIT
run_pg "$PG_BIN/initdb -D $TMP/data -A trust -U postgres" >/dev/null || { echo "initdb failed"; exit 2; }
run_pg "$PG_BIN/pg_ctl -D $TMP/data -o \"-c listen_addresses='' -c unix_socket_directories=$SOCK -c max_connections=200\" -l $TMP/log -w start" >/dev/null || { echo "start failed"; exit 2; }
P="psql -h $SOCK -U postgres -d postgres -X -A -t -q"
C="psql -h $SOCK -U gv_billable_counter -d postgres -X -A -t -q"
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1"; echo "      expected: $3"; echo "      actual:   $2"; fail=$((fail+1)); fi; }

for f in 00_supabase_like.sql 10_counter_v3_migration.sql 11_openai_guard_migration.sql 20_counter_role.sql; do
  $P -v ON_ERROR_STOP=1 -f "$HERE/$f" >/dev/null || { echo "FAIL  apply $f"; exit 1; }; done
$P -v ON_ERROR_STOP=1 -f "$ROOT/database/scan-claims.sql" >/dev/null || { echo "FAIL  apply scan-claims.sql"; exit 1; }
check "applies twice without error (idempotent)" "$($P -v ON_ERROR_STOP=1 -f "$ROOT/database/scan-claims.sql" >/dev/null 2>&1 && echo ok)" "ok"

FP=$(printf 'a%.0s' $(seq 1 64)); FP2=$(printf 'b%.0s' $(seq 1 64))
claim() { $C -c "select gv_claim_scan('$1', ${2:-false})->>'${3:-reason}'"; }
tok() { $C -c "select gv_claim_scan('$1', ${2:-false})->>'token'"; }   # claim and print the owner token
fin() { $C -c "select gv_finish_scan('$1', '$2'::uuid, null)"; }
rel() { $C -c "select gv_release_scan_claim('$1', '$2'::uuid)"; }
ren() { $C -c "select gv_renew_scan_claim('$1', '$2'::uuid, ${3:-120})"; }
expire() { $P -c "update gv_scan_claims set lease_until = now() - interval '1 second' where fingerprint = '$1'" >/dev/null; }
Z=00000000-0000-4000-8000-000000000000

# --- Access ---
for r in anon authenticated service_role; do
  for q in "select count(*) from gv_scan_claims" "select gv_claim_scan('$FP')" "delete from gv_scan_claims"; do
    out=$($P -c "set role $r" -c "$q" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
    check "$r refused: $q" "$out" "denied"; done; done
for q in "select count(*) from gv_scan_claims" "delete from gv_scan_claims" "select gv_prune_scan_claims()"; do
  out=$($C -c "$q" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
  check "gv_billable_counter refused: $q" "$out" "denied"; done

# --- Single claims (v2: owner token + lease) ---
check "bad fingerprint refused" "$(claim nothex)" "bad_fingerprint"
check "lease outside 30-600 s refused" "$($C -c "select gv_claim_scan('$FP', false, 600, 5)->>'reason'")" "bad_limits"
T1=$(tok $FP); check "first claim returns an owner token (uuid)" "$(echo "$T1" | grep -cE '^[0-9a-f-]{36}$')" "1"
check "same fingerprint while the lease is valid -> refused" "$(claim $FP)" "in_flight"
check "...even when the owner confirmed a repeat" "$(claim $FP true)" "in_flight"
check "finish with a WRONG token -> nothing changes" "$(fin $FP $Z)" "f"
check "release with a WRONG token -> nothing changes" "$(rel $FP $Z)" "f"
check "renew with a WRONG token -> refused" "$(ren $FP $Z)" "f"
check "claim still in flight with the original token" "$($P -c "select status||':'||(owner_token='$T1')::text from gv_scan_claims where fingerprint='$FP'")" "in_flight:true"
check "renew with the right token extends the lease" "$(ren $FP $T1)" "t"
check "renew with a lease outside 30-600 s -> refused" "$(ren $FP $T1 5)" "f"
check "finish with the right token marks it done" "$(fin $FP $T1)" "t"
check "finish again (already done) -> nothing changes" "$(fin $FP $T1)" "f"
check "same fingerprint again soon after -> recent_duplicate" "$(claim $FP)" "recent_duplicate"
T2=$(tok $FP true); check "owner-confirmed repeat -> new, different token" "$([ -n "$T2" ] && [ "$T2" != "$T1" ] && echo yes)" "yes"
check "the previous owner's token can no longer finish it" "$(fin $FP $T1)" "f"
check "release with the right token gives the claim back" "$(rel $FP $T2)" "t"
T3=$(tok $FP); check "after release a new claim is ok" "$([ -n "$T3" ] && echo yes)" "yes"
expire $FP
check "expired lease: its own owner can no longer renew it" "$(ren $FP $T3)" "f"
T4=$(tok $FP); check "expired lease (crashed or overrun function) can be taken over with a NEW token" "$([ -n "$T4" ] && [ "$T4" != "$T3" ] && echo yes)" "yes"
check "replaced owner cannot finish the new owner's claim" "$(fin $FP $T3)" "f"
check "replaced owner cannot release the new owner's claim" "$(rel $FP $T3)" "f"
check "replaced owner cannot renew" "$(ren $FP $T3)" "f"
check "new owner's claim untouched and still blocks a third scan" "$($P -c "select status||':'||(owner_token='$T4')::text from gv_scan_claims where fingerprint='$FP'")|$(claim $FP)" "in_flight:true|in_flight"
fin $FP $T4 >/dev/null
$P -c "update gv_scan_claims set finished_at = now() - interval '11 minutes' where fingerprint = '$FP'"
check "finished long enough ago -> a new scan is allowed" "$(claim $FP false ok)" "true"
check "finish of an unknown fingerprint -> nothing" "$(fin $FP2 $Z)" "f"
check "no photo, card or person data columns" "$($P -c "select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns where table_name='gv_scan_claims'")" "fingerprint,status,owner_token,claimed_at,lease_until,finished_at,scan_log_id"
check "v1 (token-less) finish/release signatures do not exist" "$($P -c "select (to_regprocedure('public.gv_finish_scan(text, uuid)') is null and to_regprocedure('public.gv_release_scan_claim(text)') is null)::text")" "true"

# --- Simultaneous claims from many connections (= many servers) ---
# Run as the owner here: the restricted login is capped at 5 connections, which would turn most of these into
# connection refusals and hide the race being tested. The function is the same either way.
$P -c "delete from gv_scan_claims"
res=$(seq 1 40 | xargs -P 40 -I{} $P -c "select gv_claim_scan('$FP2', true)->>'ok'" | grep -c true)
check "40 simultaneous claims of one fingerprint (even with repeat confirmed) -> exactly 1 wins" "$res" "1"
$P -c "update gv_scan_claims set status='done', finished_at=now() where fingerprint='$FP2'" >/dev/null
res=$(seq 1 40 | xargs -P 40 -I{} $P -c "select gv_claim_scan('$FP2', true)->>'ok'" | grep -c true)
check "40 simultaneous confirmed repeats of a finished scan -> exactly 1 wins" "$res" "1"
FPS=$(for i in $(seq 1 30); do printf '%064x\n' $i; done)
res=$(echo "$FPS" | xargs -P 30 -I{} $P -c "select gv_claim_scan('{}')->>'ok'" | grep -c true)
check "30 different scans at the same time -> all 30 allowed" "$res" "30"
# Race between release and a new claim: run many in parallel; the table must never hold two rows for one key.
$P -c "delete from gv_scan_claims"
for i in $(seq 1 30); do ( t=$($P -c "select gv_claim_scan('$FP')->>'token'"); [ -n "$t" ] && $P -c "select gv_release_scan_claim('$FP', '$t'::uuid)" >/dev/null ) & done; wait
check "claim/release storm leaves at most one row" "$($P -c "select count(*) <= 1 from gv_scan_claims where fingerprint='$FP'")" "t"

check "40 attempts produced no errors (every session answered)" "$(seq 1 40 | xargs -P 40 -I{} $P -c "select gv_claim_scan('$FP2')->>'reason'" 2>&1 | grep -c -i error)" "0"
# --- Rollback (database/scan-claims-rollback.sql) ---
$P -c "update gv_billable_control set openai_enabled=true" >/dev/null
before=$($C -c "select gv_take_openai()->>'ok'")
check "rollback applies cleanly" "$($P -v ON_ERROR_STOP=1 -f "$ROOT/database/scan-claims-rollback.sql" >/dev/null 2>&1 && echo ok)" "ok"
check "rollback applies twice without error (idempotent)" "$($P -v ON_ERROR_STOP=1 -f "$ROOT/database/scan-claims-rollback.sql" >/dev/null 2>&1 && echo ok)" "ok"
check "claim table and functions are gone" "$($P -c "select (to_regclass('public.gv_scan_claims') is null)::text || (to_regprocedure('public.gv_claim_scan(text, boolean, integer, integer)') is null)::text || (to_regprocedure('public.gv_finish_scan(text, uuid, uuid)') is null)::text || (to_regprocedure('public.gv_release_scan_claim(text, uuid)') is null)::text || (to_regprocedure('public.gv_renew_scan_claim(text, uuid, integer)') is null)::text || (to_regprocedure('public.gv_prune_scan_claims()') is null)::text")" "truetruetruetruetruetrue"
out=$($C -c "select gv_claim_scan('$FP')" 2>&1); case "$out" in *"does not exist"*) out=gone;; esac
check "the server login now gets an error from a claim (the app refuses the scan: fail closed)" "$out" "gone"
check "spending counter untouched: login still works, switch still answers" "$before|$($C -c "select gv_take_openai()->>'ok'")" "true|true"
check "counter login keeps exactly its two original function grants" "$($P -c "select count(*) from information_schema.routine_privileges where grantee='gv_billable_counter'")" "2"
check "re-applying scan-claims.sql after a rollback works" "$($P -v ON_ERROR_STOP=1 -f "$ROOT/database/scan-claims.sql" >/dev/null 2>&1 && $C -c "select gv_claim_scan('$FP')->>'ok'")" "true"
$P -c "update gv_billable_control set openai_enabled=false" >/dev/null

echo; echo "$pass passed, $fail failed"; [ "$fail" -eq 0 ]
