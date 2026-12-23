#!/usr/bin/env bash
# Reproduces the 2026-12-23 counter bug and tests its fix (32_openai_dec23_table_limit_fix.sql) on a throwaway local
# PostgreSQL. Unix socket only, no network listener, no credentials, deleted at the end.
# The one-day date is rewritten to the current UTC day (or to another day) so the test works on any date.
set -u
for v in $(env | sed -n 's/^\(PG[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
TMP="$(mktemp -d /tmp/gv-dec23-XXXX)"
RUNAS=(); if [ "$(id -u)" = 0 ]; then chown postgres "$TMP"; chmod 755 "$TMP"; RUNAS=(su postgres -c); fi
run_pg() { if [ ${#RUNAS[@]} -gt 0 ]; then "${RUNAS[@]}" "$*"; else bash -c "$*"; fi; }
cleanup() { run_pg "$PG_BIN/pg_ctl -D $TMP/data -m immediate stop" >/dev/null 2>&1; rm -rf "$TMP"; }
trap cleanup EXIT
run_pg "$PG_BIN/initdb -D $TMP/data -A trust -U postgres" >/dev/null || { echo "initdb failed"; exit 2; }
run_pg "$PG_BIN/pg_ctl -D $TMP/data -o \"-c listen_addresses='' -c unix_socket_directories=$TMP\" -l $TMP/log -w start" >/dev/null || { echo "start failed"; exit 2; }
P="psql -h $TMP -U postgres -d postgres -X -A -t -q -v ON_ERROR_STOP=1"
C="psql -h $TMP -U gv_billable_counter -d postgres -X -A -t -q"
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1"; echo "      expected: $3"; echo "      actual:   $2"; fail=$((fail+1)); fi; }
TODAY="$(date -u +%F)"
on_day() { sed "s/2026-12-23/$1/g" "$HERE/$2" | $P -f - >/dev/null; }
take() { $C -c "select coalesce(gv_take_openai_usd($1)->>'reason','ok')" 2>&1 | sed -n '1p'; }
takes() { for _ in $(seq "$1"); do take "$2"; done | sort | uniq -c | awk '{$1=$1};1' | paste -sd, -; }
switch() { $P -c "update gv_billable_control set openai_enabled=$1"; }
clear_counts() { $P -c "delete from gv_openai_daily; delete from gv_openai_daily_usd; delete from gv_openai_usd_ledger"; }
state() { $P -c "select (select coalesce(sum(used),0) from gv_openai_daily)||'|'||(select coalesce(sum(reserved_micro),0) from gv_openai_daily_usd)||'|'||(select count(*) from gv_openai_usd_ledger)"; }

for f in 00_supabase_like 10_counter_v3_migration 11_openai_guard_migration 20_counter_role 30_openai_cap_9_test_day; do
  $P -f "$HERE/$f.sql" >/dev/null || { echo "FAIL  apply $f"; exit 1; }; done
$P -f "$ROOT/database/openai-usd-cap.sql" >/dev/null 2>&1 || { echo "FAIL  apply openai-usd-cap.sql"; exit 1; }

check "fix refuses to run when the function has another limit" "$(on_day "$TODAY" 32_openai_dec23_table_limit_fix.sql 2>&1 | grep -c 'unexpected request limit')" "1"
on_day "$TODAY" 31_openai_dec23_limit_test_day.sql || exit 1

# --- The bug ---
switch true
check "before the fix: 9 requests are allowed" "$(takes 9 1000)" "9 ok"
case "$(take 1000)" in *gv_openai_daily_used_check*) out=table_refused;; *) out=other;; esac
check "before the fix: request 10 fails on the table's own limit" "$out" "table_refused"
check "the failed request counted and reserved nothing" "$(state)" "9|9000|9"

# --- The fix ---
check "fix refuses to run while a switch is ON" "$(on_day "$TODAY" 32_openai_dec23_table_limit_fix.sql 2>&1 | grep -c 'both switches off')" "1"
switch false
on_day "$TODAY" 32_openai_dec23_table_limit_fix.sql; check "fix applies" "$?" "0"
check "counts and switches unchanged by the fix" "$(state)|$($P -c "select openai_enabled or billable_enabled from gv_billable_control")" "9|9000|9|f"
check "switch OFF still refuses" "$(take 1000)" "disabled"
switch true
check "after the fix: requests 10-20 allowed, 21+ refused cleanly" "$(takes 13 1000)" "2 limit,11 ok"
check "counts agree: 20 requests, 20 reservations" "$(state)" "20|20000|20"

# --- The \$1.00 cap still wins on the test day ---
clear_counts
check "\$0.30 requests: 3 allowed, then the dollar cap refuses" "$(takes 5 300000)" "3 ok,2 usd_limit"

# --- Any other day: the default 9 ---
clear_counts; switch false
on_day "$TODAY" 31_openai_dec23_limit_test_day.sql
$P -c "$($P -c "select replace(pg_get_functiondef('gv_take_openai()'::regprocedure), '$TODAY', '2000-01-01')")"
switch true
check "any other day: 9 allowed, request 10 refused cleanly" "$(takes 11 1000)" "2 limit,9 ok"
check "the table itself refuses 10 on another day" "$($P -c "insert into gv_openai_daily values (date '2000-01-02', 10)" 2>&1 | grep -c gv_openai_daily_used_check)" "1"
check "the table itself refuses 21 on the test day" "$($P -c "update gv_openai_daily set used = 21 where day = date '$TODAY'" 2>&1 | grep -c gv_openai_daily_used_check)" "1"
echo; echo "Dec 23 limit SQL tests: $pass passed, $fail failed"; [ "$fail" -eq 0 ]
