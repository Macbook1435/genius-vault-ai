#!/usr/bin/env bash
# Offline tests of the PROPOSED spending-counter SQL against a throwaway local PostgreSQL.
# - Starts its own temporary cluster with NO network listener (unix socket only) and deletes it at the end.
# - Never connects to Supabase or any other host; needs no credentials.
# Usage: tests/db/run-counter-sql-tests.sh   (needs PostgreSQL 16+ server binaries; PG_BIN may point to them)
set -u
# Never inherit connection settings from the caller's shell (ChatGPT review 2026-12-03): any PG* variable (PGHOST,
# PGHOSTADDR, PGPORT, PGSERVICE, PGOPTIONS, PGPASSWORD, ...) could redirect these tests to a real database.
for v in $(env | sed -n 's/^\(PG[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
HERE="$(cd "$(dirname "$0")" && pwd)"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
TMP="$(mktemp -d /tmp/gv-counter-sql-XXXX)"; SOCK="$TMP"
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
build() { for f in 00_supabase_like.sql 10_counter_v3_migration.sql 11_openai_guard_migration.sql 20_counter_role.sql; do
  [ "$f" = 00_supabase_like.sql ] && [ "${1:-}" = again ] && continue; $P -v ON_ERROR_STOP=1 -f "$HERE/$f" || { echo "FAIL  apply $f"; exit 1; }; done; }
build

# --- Permissions (counter v4 B1-B3, role attributes v3 C) ---
check "B1: PUBLIC has no access to any counter object" "$($P -f "$HERE/B1_public.sql" | wc -l | tr -d ' ')" "0"
acl=$(sed "s/'public.gv_billable_daily'::regclass, 'public.gv_billable_control'::regclass/'public.gv_billable_daily'::regclass, 'public.gv_billable_control'::regclass, 'public.gv_openai_daily'::regclass/; s/p.oid = 'public.gv_take_billable(text)'::regprocedure/p.oid in ('public.gv_take_billable(text)'::regprocedure, 'public.gv_take_openai()'::regprocedure)/" "$HERE/B2_acl.sql" | $P -F'|' | awk -F'|' '$3!="postgres"' | tr '\n' ';')
check "B2: only grants beyond the owner are EXECUTE for gv_billable_counter" "$acl" "function|gv_take_billable(text)|gv_billable_counter|EXECUTE;function|gv_take_openai()|gv_billable_counter|EXECUTE;"
check "PUBLIC pseudo-role check agrees (has_function_privilege('public',...))" "$($P -c "select has_function_privilege('public','public.gv_take_billable(text)','EXECUTE') or has_function_privilege('public','public.gv_take_openai()','EXECUTE')")" "f"
$P -c "create function public.zz_probe() returns int language sql as 'select 1'"
check "negative control: an unrevoked function IS reported as PUBLIC EXECUTE" "$($P -c "select count(*) from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid='public.zz_probe()'::regprocedure and a.grantee=0")" "1"
$P -c "drop function public.zz_probe()"
check "role attributes (super, bypassrls, createrole, createdb, replication, inherit, connlimit)" "$($P -F'|' -c "select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolinherit, rolconnlimit from pg_roles where rolname='gv_billable_counter'")" "f|f|f|f|f|f|5"
check "counter role belongs to no other role" "$($P -c "select count(*) from pg_auth_members where member='gv_billable_counter'::regrole")" "0"
check "functions are security definer with fixed search_path" "$($P -c "select string_agg(prosecdef::text||':'||array_to_string(proconfig,','),' ' order by proname) from pg_proc where proname in ('gv_take_billable','gv_take_openai')")" "true:search_path=public true:search_path=public"
for r in anon authenticated service_role; do
  for q in "select count(*) from gv_billable_daily" "select count(*) from gv_billable_control" "select count(*) from gv_openai_daily" "select gv_take_billable('cardsight')" "select gv_take_openai()" "update gv_billable_control set billable_enabled=true"; do
    out=$($P -c "set role $r" -c "$q" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
    check "$r refused: $q" "$out" "denied"; done; done
for q in "select count(*) from gv_billable_daily" "select count(*) from gv_billable_control" "update gv_billable_control set billable_enabled=true" "delete from gv_billable_daily" "create table public.x(i int)"; do
  out=$($C -c "$q" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
  check "gv_billable_counter refused: $q" "$out" "denied"; done
check "gv_billable_counter can call the counter (switch OFF by default)" "$($C -c "select gv_take_billable('cardsight')->>'reason'")" "disabled"
check "OpenAI switch OFF by default" "$($C -c "select gv_take_openai()->>'reason'")" "disabled"

# --- Shared cap of 20 under simultaneous requests (G1) ---
$P -c "update gv_billable_control set billable_enabled=true, openai_enabled=true"
res=$(seq 1 50 | xargs -P 50 -I{} sh -c 'p=cardsight; [ $(({}%2)) -eq 0 ] && p=thecardapi; '"$P"' -c "select gv_take_billable('"'"'$p'"'"')->>'"'"'ok'"'"'"' | grep -c true)
check "50 simultaneous paid takes (both providers) -> exactly 20 granted" "$res" "20"
check "the single daily row holds the shared total" "$($P -c "select used||'='||(cardsight+thecardapi) from gv_billable_daily")" "20=20"
check "after the cap every take says limit" "$(seq 1 20 | xargs -P 20 -I{} $P -c "select gv_take_billable('cardsight')->>'reason'" | sort -u)" "limit"
res=$(seq 1 100 | xargs -P 100 -I{} $P -c "select gv_take_openai()->>'ok'" | grep -c true)
check "100 simultaneous OpenAI takes -> exactly 60 granted (provisional TEST cap)" "$res" "60"
check "bad provider refused" "$($P -c "select string_agg(gv_take_billable(x)->>'reason', ',') from unnest(array['X','','CardSight',null]) x")" "bad_provider,bad_provider,bad_provider,bad_provider"
for q in "update gv_billable_daily set used=21, cardsight=cardsight+1" "update gv_billable_daily set cardsight=cardsight+1" "update gv_openai_daily set used=61" "insert into gv_billable_control(id,environment) values (false,'isolated-test')" "update gv_billable_control set environment='production'"; do
  out=$($P -c "$q" 2>&1); case "$out" in *"Failing row"*|*"violates"*) out=rejected;; esac
  check "table constraint rejects: $q" "$out" "rejected"; done

# --- Counter role limits ---
for i in $(seq 1 8); do $C -c "select pg_sleep(1.5)" >/dev/null 2>>"$TMP/conn.err" & done; wait
check "counter role connection limit: 8 attempts -> 3 refused" "$(grep -c 'too many connections' "$TMP/conn.err")" "3"
check "counter role statement_timeout 2s" "$($C -c "select pg_sleep(3)" 2>&1 | grep -c 'statement timeout')" "1"

# --- Kill switch (G2) ---
$P -c "delete from gv_billable_daily; update gv_billable_control set billable_enabled=true"
$C -c "begin" -c "select gv_take_billable('cardsight')->>'ok'" -c "select pg_sleep(1.5)" -c "commit" > "$TMP/k1" 2>&1 &
sleep 0.3
check "switch-off waits while a take is in flight (lock_timeout 500ms hit)" "$($P -c "set lock_timeout='500ms'" -c "update gv_billable_control set billable_enabled=false" 2>&1 | grep -c 'lock timeout')" "1"
wait
check "the in-flight take (started before switch-off) was granted" "$(head -1 "$TMP/k1")" "true"
$P -c "set lock_timeout='5s'" -c "update gv_billable_control set billable_enabled=false"
check "first take after switch-off is refused" "$($C -c "select gv_take_billable('cardsight')->>'reason'")" "disabled"
$P -c "delete from gv_billable_daily; update gv_billable_control set billable_enabled=true"
end=$(( $(date +%s%N) + 3000000000 ))
( while [ "$(date +%s%N)" -lt $end ]; do $P -c "delete from gv_billable_daily"; sleep 0.05; done ) &
for w in $(seq 1 16); do ( while [ "$(date +%s%N)" -lt $end ]; do s=$(date +%s%N); r=$($P -c "select gv_take_billable('cardsight')->>'reason'"); echo "$s ${r:-granted}" >> "$TMP/race"; done ) & done
sleep 1.5; $P -c "set lock_timeout='5s'" -c "update gv_billable_control set billable_enabled=false"; T=$(date +%s%N); wait
after_granted=$(awk -v T="$T" '$1>=T && $2=="granted"' "$TMP/race" | wc -l | tr -d ' ')
after_total=$(awk -v T="$T" '$1>=T' "$TMP/race" | wc -l | tr -d ' ')
before_granted=$(awk -v T="$T" '$1<T && $2=="granted"' "$TMP/race" | wc -l | tr -d ' ')
echo "      race: $before_granted granted before switch-off; $after_total takes started after it"
check "race: takes were being granted before switch-off" "$([ "$before_granted" -gt 0 ] && echo yes)" "yes"
check "race: zero takes granted after switch-off committed" "$after_granted" "0"

# --- Rollback (corrected order) ---
$P -c "alter role gv_billable_counter nologin"
check "rollback: counter role can no longer log in" "$($C -c "select 1" 2>&1 | grep -c 'not permitted to log in')" "1"
check "rollback: final cleanup (corrected order) succeeds" "$($P -v ON_ERROR_STOP=1 -f "$HERE/rollback_corrected.sql" >/dev/null 2>&1 && echo ok)" "ok"
check "rollback: nothing left" "$($P -c "select (select count(*) from pg_class where relname like 'gv_%')||','||(select count(*) from pg_proc where proname like 'gv_take_%')||','||(select count(*) from pg_roles where rolname='gv_billable_counter')")" "0,0,0"
build again
check "rebuild after rollback works (repeatable)" "$($P -f "$HERE/B1_public.sql" | wc -l | tr -d ' ')" "0"

echo "----"; echo "counter SQL tests: $pass passed, $fail failed (local throwaway PostgreSQL $($P -c 'show server_version'), no network)"
[ "$fail" = 0 ]
