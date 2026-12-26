#!/usr/bin/env bash
# Offline tests of the PROPOSED OpenAI daily dollar cap (database/openai-usd-cap.sql) on a throwaway local PostgreSQL,
# built on the same counter objects as run-counter-sql-tests.sh (request limit 9, as on TEST and production).
# Unix socket only, no network listener, no credentials, deleted at the end.
set -u
for v in $(env | sed -n 's/^\(PG[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
TMP="$(mktemp -d /tmp/gv-usd-cap-XXXX)"; SOCK="$TMP"
RUNAS=(); if [ "$(id -u)" = 0 ]; then chown postgres "$TMP"; chmod 755 "$TMP"; RUNAS=(su postgres -c); fi
run_pg() { if [ ${#RUNAS[@]} -gt 0 ]; then "${RUNAS[@]}" "$*"; else bash -c "$*"; fi; }
cleanup() { run_pg "$PG_BIN/pg_ctl -D $TMP/data -m immediate stop" >/dev/null 2>&1; rm -rf "$TMP"; }
trap cleanup EXIT
run_pg "$PG_BIN/initdb -D $TMP/data -A trust -U postgres" >/dev/null || { echo "initdb failed"; exit 2; }
run_pg "$PG_BIN/pg_ctl -D $TMP/data -o \"-c listen_addresses='' -c unix_socket_directories=$SOCK -c max_connections=200\" -l $TMP/log -w start" >/dev/null || { echo "start failed"; exit 2; }
P="psql -h $SOCK -U postgres -d postgres -X -A -t -q"
C="psql -h $SOCK -U gv_billable_counter -d postgres -X -A -t -q"
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1"; echo "      expected: $3"; echo "      actual:   $2"; fail=$((fail+1)); fi; }
for f in 00_supabase_like.sql 10_counter_v3_migration.sql 11_openai_guard_migration.sql 20_counter_role.sql 30_openai_cap_9_test_day.sql; do
  $P -v ON_ERROR_STOP=1 -f "$HERE/$f" >/dev/null || { echo "FAIL  apply $f"; exit 1; }; done
$P -c "drop table if exists public.gv_openai_daily_usd, public.gv_openai_usd_ledger" 2>/dev/null
check "refuses to install without the counter" "$(psql -h $SOCK -U postgres -d template1 -X -A -t -q -v ON_ERROR_STOP=1 -f "$ROOT/database/openai-usd-cap.sql" 2>&1 | grep -c 'spending counter not installed')" "1"
$P -v ON_ERROR_STOP=1 -f "$ROOT/database/openai-usd-cap.sql" >/dev/null || { echo "FAIL  apply openai-usd-cap.sql"; exit 1; }
check "re-applying is safe (idempotent)" "$($P -v ON_ERROR_STOP=1 -f "$ROOT/database/openai-usd-cap.sql" >/dev/null 2>&1 && echo ok)" "ok"

# --- Permissions ---
for r in anon authenticated service_role; do
  for q in "select count(*) from gv_openai_daily_usd" "select count(*) from gv_openai_usd_ledger" "select gv_take_openai_usd(1)" "select gv_settle_openai_usd(gen_random_uuid(), 0)"; do
    out=$($P -c "set role $r" -c "$q" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
    check "$r refused: $q" "$out" "denied"; done; done
for q in "select count(*) from gv_openai_daily_usd" "select count(*) from gv_openai_usd_ledger" "update gv_openai_daily_usd set reserved_micro=0" "delete from gv_openai_usd_ledger"; do
  out=$($C -c "$q" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
  check "gv_billable_counter refused: $q" "$out" "denied"; done
check "only EXECUTE grants, only to gv_billable_counter" "$($P -c "select string_agg(distinct a.grantee::regrole::text||':'||a.privilege_type, ',') from pg_proc p cross join lateral aclexplode(p.proacl) a where p.proname in ('gv_take_openai_usd','gv_settle_openai_usd') and a.grantee::regrole::text <> 'postgres'")" "gv_billable_counter:EXECUTE"
check "PUBLIC cannot run either function" "$($P -c "select has_function_privilege('public','public.gv_take_openai_usd(bigint)','EXECUTE') or has_function_privilege('public','public.gv_settle_openai_usd(uuid,bigint)','EXECUTE')")" "f"
check "RLS on, no policies" "$($P -c "select string_agg(relname||':'||relrowsecurity, ',' order by relname) from pg_class where relname in ('gv_openai_daily_usd','gv_openai_usd_ledger')")||$($P -c "select count(*) from pg_policies where tablename like 'gv_openai_%usd%' or tablename like 'gv_openai_usd%'")" "gv_openai_daily_usd:true,gv_openai_usd_ledger:true||0"

# --- Switch off: nothing reserved ---
check "switch OFF -> disabled" "$($C -c "select gv_take_openai_usd(1000)->>'reason'")" "disabled"
check "switch OFF leaves the dollar total at 0 and no ledger row" "$($P -c "select coalesce(sum(reserved_micro),0) from gv_openai_daily_usd")|$($P -c "select count(*) from gv_openai_usd_ledger")" "0|0"

# --- Reservation bounds ---
$P -c "update gv_billable_control set openai_enabled=true"
check "bad reservations refused (0, -5, 500001, null)" "$($C -c "select string_agg(coalesce(gv_take_openai_usd(x)->>'reason','?'), ',') from unnest(array[0,-5,500001,null]::bigint[]) x")" "bad_reservation,bad_reservation,bad_reservation,bad_reservation"
check "bad reservations take no request unit" "$($P -c "select coalesce(sum(used),0) from gv_openai_daily")" "0"

# --- Dollar cap: $1.00 ---
r1=$($C -c "select gv_take_openai_usd(400000)")
check "first take ok, returns a reservation id" "$(echo "$r1" | $P -c "select (\$\$${r1}\$\$::jsonb->>'ok')||':'||((\$\$${r1}\$\$::jsonb->>'reservation') ~ '^[0-9a-f-]{36}$')")" "true:true"
id1=$($P -c "select \$\$${r1}\$\$::jsonb->>'reservation'")
check "second 400000 ok (800000 reserved)" "$($C -c "select gv_take_openai_usd(400000)->>'ok'")" "true"
check "a third 400000 would pass \$1.00 -> usd_limit" "$($C -c "select gv_take_openai_usd(400000)->>'reason'")" "usd_limit"
check "usd_limit took no request unit and reserved nothing" "$($P -c "select used from gv_openai_daily")|$($P -c "select reserved_micro from gv_openai_daily_usd")|$($P -c "select count(*) from gv_openai_usd_ledger")" "2|800000|2"
check "exactly up to the cap is allowed (200000)" "$($C -c "select gv_take_openai_usd(200000)->>'ok'")|$($P -c "select reserved_micro from gv_openai_daily_usd")" "true|1000000"
check "at the cap even 1 micro-dollar is refused" "$($C -c "select gv_take_openai_usd(1)->>'reason'")" "usd_limit"
check "table itself rejects a total above \$1.00" "$($P -c "update gv_openai_daily_usd set reserved_micro=1000001" 2>&1 | grep -c 'violates')" "1"

# --- Settlement: once, only downward, only up to the reservation ---
check "settle with actual > reserved refused" "$($C -c "select gv_settle_openai_usd('$id1', 400001)")" "f"
check "settle unknown id refused" "$($C -c "select gv_settle_openai_usd(gen_random_uuid(), 0)")" "f"
check "settle negative refused" "$($C -c "select gv_settle_openai_usd('$id1', -1)")" "f"
check "settle actual 13000 gives back 387000" "$($C -c "select gv_settle_openai_usd('$id1', 13000)")|$($P -c "select reserved_micro from gv_openai_daily_usd")" "t|613000"
check "settling the same reservation again changes nothing" "$($C -c "select gv_settle_openai_usd('$id1', 0)")|$($P -c "select reserved_micro from gv_openai_daily_usd")" "f|613000"
check "ledger keeps reserved and actual" "$($P -c "select reserved_micro||'/'||actual_micro||'/'||(settled_at is not null) from gv_openai_usd_ledger where id='$id1'")" "400000/13000/true"
check "room freed by settlement can be used again" "$($C -c "select gv_take_openai_usd(300000)->>'ok'")" "true"

# --- Request limit still applies (9 per day) and wins over dollars ---
$P -c "delete from gv_openai_daily; delete from gv_openai_daily_usd; delete from gv_openai_usd_ledger"
res=$(seq 1 40 | xargs -P 40 -I{} $C -c "select gv_take_openai_usd(1000)->>'ok'" 2>/dev/null | grep -c true)
check "40 simultaneous small takes -> exactly 9 granted (request limit)" "$res" "9"
check "dollar total and ledger match the 9 granted" "$($P -c "select reserved_micro from gv_openai_daily_usd")|$($P -c "select count(*) from gv_openai_usd_ledger")|$($P -c "select used from gv_openai_daily")" "9000|9|9"

# --- Dollar cap wins over requests under concurrency ---
$P -c "delete from gv_openai_daily; delete from gv_openai_daily_usd; delete from gv_openai_usd_ledger"
res=$(seq 1 30 | xargs -P 30 -I{} $C -c "select gv_take_openai_usd(300000)->>'ok'" 2>/dev/null | grep -c true)
check "30 simultaneous \$0.30 takes -> exactly 3 granted (dollar cap)" "$res" "3"
check "900000 reserved, 3 requests counted, 3 ledger rows" "$($P -c "select reserved_micro from gv_openai_daily_usd")|$($P -c "select used from gv_openai_daily")|$($P -c "select count(*) from gv_openai_usd_ledger")" "900000|3|3"

# --- Simultaneous settles of one reservation: only one succeeds ---
id2=$($P -c "select id from gv_openai_usd_ledger limit 1")
res=$(seq 1 20 | xargs -P 20 -I{} $C -c "select gv_settle_openai_usd('$id2', 1000)" 2>/dev/null | grep -c '^t$')
check "20 simultaneous settles of one reservation -> exactly 1 succeeds" "$res" "1"
check "only that one refund applied (900000 - 299000)" "$($P -c "select reserved_micro from gv_openai_daily_usd")" "601000"

# --- The old request-only function is untouched ---
check "gv_take_openai() still works the same" "$($P -c "select gv_take_openai()->>'ok'")" "true"

# --- Rollback removes only the dollar-cap objects ---
$P -v ON_ERROR_STOP=1 -f "$ROOT/database/openai-usd-cap-rollback.sql" >/dev/null
check "rollback removed the dollar-cap functions and tables" "$($P -c "select count(*) from pg_proc where proname in ('gv_take_openai_usd','gv_settle_openai_usd')")|$($P -c "select count(*) from pg_class where relname in ('gv_openai_daily_usd','gv_openai_usd_ledger')")" "0|0"
check "rollback kept the request counter and the counter login's grant" "$($P -c "select gv_take_openai() ? 'ok'")|$($P -c "select has_function_privilege('gv_billable_counter','public.gv_take_openai()','EXECUTE')")" "t|t"
check "after rollback the counter login gets an error, never a grant (fail closed)" "$($C -c "select gv_take_openai_usd(1000)" 2>&1 | grep -c 'does not exist')" "1"
check "install works again after rollback" "$($P -v ON_ERROR_STOP=1 -f "$ROOT/database/openai-usd-cap.sql" >/dev/null 2>&1 && $P -c "select count(*) from pg_proc where proname in ('gv_take_openai_usd','gv_settle_openai_usd')")" "2"

# --- Production: the dollar cap is compulsory (database/openai-usd-cap-production.sql) ---
PRODSQL="$ROOT/database/openai-usd-cap-production.sql"
check "production step refuses the TEST database" "$($P -v ON_ERROR_STOP=1 -f "$PRODSQL" 2>&1 | grep -c 'not the production spending counter')|$($P -c "select has_function_privilege('gv_billable_counter','public.gv_take_openai()','EXECUTE')")" "1|t"
$P -c "create database prodlike" >/dev/null
P2="psql -h $SOCK -U postgres -d prodlike -X -A -t -q -v ON_ERROR_STOP=1"
C2="psql -h $SOCK -U gv_billable_counter -d prodlike -X -A -t -q"
$P2 -c "alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role; alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role"
$P2 -f "$ROOT/database/spend-counter-production.sql" >/dev/null || { echo "FAIL  apply spend-counter-production.sql"; fail=$((fail+1)); }
$P2 -c "update gv_billable_control set openai_enabled=true"
check "production step refuses before the dollar cap is installed, and changes nothing" "$($P2 -f "$PRODSQL" 2>&1 | grep -c 'dollar cap is not installed')|$($P2 -c "select openai_enabled from gv_billable_control")" "1|t"
check "dollar cap, then production step, install (twice)" "$($P2 -f "$ROOT/database/openai-usd-cap.sql" >/dev/null 2>&1 && $P2 -f "$PRODSQL" >/dev/null 2>&1 && $P2 -f "$PRODSQL" >/dev/null 2>&1 && echo ok)" "ok"
check "it leaves both switches OFF" "$($P2 -c "select openai_enabled or billable_enabled from gv_billable_control")" "f"
$P2 -c "update gv_billable_control set openai_enabled=true"
check "the scanner login can no longer skip the dollar cap" "$($C2 -c "select gv_take_openai()" 2>&1 | grep -c 'permission denied')" "1"
check "a request with a dollar reservation still works, label production, one request counted" "$($C2 -c "select (gv_take_openai_usd(300000)->>'ok')")|$($C2 -c "select gv_take_openai_usd(500001)->>'environment'")|$($P2 -c "select used from gv_openai_daily")" "true|production|1"
check "40 simultaneous \$0.30 takes -> 3 in total fit under \$1.00" "$(seq 1 40 | xargs -P 40 -I{} $C2 -c "select gv_take_openai_usd(300000)->>'ok'" 2>/dev/null | grep -c true)|$($P2 -c "select reserved_micro from gv_openai_daily_usd")" "2|900000"
echo; echo "openai-usd-cap SQL tests: $pass passed, $fail failed"; [ "$fail" -eq 0 ]
