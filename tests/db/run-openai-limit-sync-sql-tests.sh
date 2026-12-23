#!/usr/bin/env bash
# Offline tests of the PROPOSED limit sync (database/openai-limit-sync.sql) on a throwaway local PostgreSQL.
# First reproduces the 2026-12-23 TEST state (function raised to 20, table still 9) and its failure, then applies the fix.
# Unix socket only, no network listener, no credentials, deleted at the end.
set -u
for v in $(env | sed -n 's/^\(PG[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
TMP="$(mktemp -d /tmp/gv-limit-sync-XXXX)"; SOCK="$TMP"
RUNAS=(); if [ "$(id -u)" = 0 ]; then chown postgres "$TMP"; chmod 755 "$TMP"; RUNAS=(su postgres -c); fi
run_pg() { if [ ${#RUNAS[@]} -gt 0 ]; then "${RUNAS[@]}" "$*"; else bash -c "$*"; fi; }
cleanup() { run_pg "$PG_BIN/pg_ctl -D $TMP/data -m immediate stop" >/dev/null 2>&1; rm -rf "$TMP"; }
trap cleanup EXIT
run_pg "$PG_BIN/initdb -D $TMP/data -A trust -U postgres" >/dev/null || { echo "initdb failed"; exit 2; }
run_pg "$PG_BIN/pg_ctl -D $TMP/data -o \"-c listen_addresses='' -c unix_socket_directories=$SOCK\" -l $TMP/log -w start" >/dev/null || { echo "start failed"; exit 2; }
P="psql -h $SOCK -U postgres -d postgres -X -A -t -q"
C="psql -h $SOCK -U gv_billable_counter -d postgres -X -A -t -q"
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1"; echo "      expected: $3"; echo "      actual:   $2"; fail=$((fail+1)); fi; }
for f in 00_supabase_like.sql 10_counter_v3_migration.sql 11_openai_guard_migration.sql 20_counter_role.sql 30_openai_cap_9_test_day.sql; do
  $P -v ON_ERROR_STOP=1 -f "$HERE/$f" >/dev/null || { echo "FAIL  apply $f"; exit 1; }; done
$P -v ON_ERROR_STOP=1 -f "$ROOT/database/openai-usd-cap.sql" >/dev/null || { echo "FAIL  apply usd cap"; exit 1; }
TODAY=$($P -c "select (now() at time zone 'utc')::date")
take()   { $C -c "select gv_take_openai_usd(1000)" 2>&1; }
reason() { local o; o=$(take); case "$o" in *ERROR*check*|*ERROR*violat*) echo ERROR;; *) $P -c "select coalesce(\$\$${o}\$\$::jsonb->>'reason','ok')";; esac; }
used()   { $P -c "select coalesce((select used from gv_openai_daily where day='$TODAY'),0)"; }

# --- Reproduce the drift seen on TEST 2026-12-23: table allows 9 (+ old raise days), function allows 20 today ---
$P -v ON_ERROR_STOP=1 >/dev/null <<SQL
alter table gv_openai_daily drop constraint gv_openai_daily_used_check;
alter table gv_openai_daily add constraint gv_openai_daily_used_check check (used >= 0 and (used <= 9
  or (day = '2026-12-12' and used <= 25) or (day = '2026-12-13' and used <= 30) or (day = '2026-12-18' and used <= 120)));
update gv_billable_control set environment='isolated-test';
insert into gv_openai_daily values ('2026-12-12',22),('2026-12-13',15),('2026-12-18',36);
create or replace function gv_take_openai() returns jsonb language plpgsql security definer set search_path = public as \$f\$
declare c record; ok boolean; d date := (now() at time zone 'utc')::date;
  lim constant int := case when (now() at time zone 'utc')::date = date '$TODAY' then 20 else 9 end;
begin
  select openai_enabled, environment into c from gv_billable_control where id for share;
  if not found or not c.openai_enabled then return jsonb_build_object('ok',false,'reason','disabled','environment',c.environment); end if;
  insert into gv_openai_daily as o (day, used) values (d, 1) on conflict (day) do update set used = o.used + 1 where o.used + 1 <= lim
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok,false), 'reason', case when ok then null else 'limit' end, 'environment', c.environment);
end \$f\$;
update gv_billable_control set openai_enabled = true;
SQL
for i in 1 2 3 4 5 6 7 8 9; do take >/dev/null; done
check "BEFORE fix: 9 requests counted" "$(used)" "9"
check "BEFORE fix: the 10th raises a database ERROR (the scanner's daily_counter_error)" "$(reason)" "ERROR"
check "BEFORE fix: the failed 10th counted nothing and reserved nothing" "$(used)|$($P -c "select count(*) from gv_openai_usd_ledger")" "9|9"

# --- Apply the fix ---
check "refuses to install without the counter" "$(psql -h $SOCK -U postgres -d template1 -X -A -t -q -f "$ROOT/database/openai-limit-sync.sql" 2>&1 | grep -c 'spending counter not installed')" "1"
$P -v ON_ERROR_STOP=1 -f "$ROOT/database/openai-limit-sync.sql" >/dev/null || { echo "FAIL  apply openai-limit-sync.sql"; exit 1; }
check "re-applying is safe (idempotent)" "$($P -v ON_ERROR_STOP=1 -f "$ROOT/database/openai-limit-sync.sql" >/dev/null 2>&1 && echo ok)" "ok"
check "historical raise days recorded, none for today" "$($P -c "select string_agg(day||'='||max_used, ',' order by day) from gv_openai_limit_raise")" "2026-12-12=25,2026-12-13=30,2026-12-18=120"
check "existing day rows unchanged" "$($P -c "select string_agg(day||'='||used, ',' order by day) from gv_openai_daily")" "2026-12-12=22,2026-12-13=15,2026-12-18=36,$TODAY=9"
check "AFTER fix: today's limit is 9 (the unapproved 20 is gone)" "$($P -c "select gv_openai_limit_for('$TODAY')")" "9"
check "AFTER fix: the 10th request is a clean 'limit' answer, not an error" "$(reason)" "limit"
check "AFTER fix: 'limit' counted nothing and reserved nothing" "$(used)|$($P -c "select count(*) from gv_openai_usd_ledger")" "9|9"

# --- A raise is ONE row and both layers follow it ---
$P -c "insert into gv_openai_limit_raise (day, max_used, note) values ('$TODAY', 12, 'test raise')"
check "with a raise to 12: requests 10..12 allowed" "$(reason),$(reason),$(reason)" "ok,ok,ok"
check "with a raise to 12: the 13th is a clean 'limit'" "$(reason)|$(used)" "limit|12"
check "the table refuses a direct write above today's limit" "$($P -c "update gv_openai_daily set used=13 where day='$TODAY'" 2>&1 | grep -c 'above the limit')" "1"
check "the table refuses negative counts" "$($P -c "update gv_openai_daily set used=-1 where day='$TODAY'" 2>&1 | grep -c 'ERROR')" "1"
check "raise rows refuse more than 120" "$($P -c "insert into gv_openai_limit_raise values ('2030-01-01', 121, 'x')" 2>&1 | grep -c 'violates')" "1"
check "raise rows refuse 9 or less (no row = 9)" "$($P -c "insert into gv_openai_limit_raise values ('2030-01-01', 9, 'x')" 2>&1 | grep -c 'violates')" "1"
check "raise rows need a note" "$($P -c "insert into gv_openai_limit_raise values ('2030-01-01', 20, '  ')" 2>&1 | grep -c 'violates')" "1"
check "backstop CHECK refuses above 120 even with the trigger off" "$($P -c "alter table gv_openai_daily disable trigger gv_openai_daily_enforce" -c "update gv_openai_daily set used=121 where day='$TODAY'" 2>&1 | grep -c 'violates')" "1"
$P -c "alter table gv_openai_daily enable trigger gv_openai_daily_enforce"
$P -c "delete from gv_openai_limit_raise where day='$TODAY'"
check "removing the raise puts today back to 9: next request refused" "$(reason)|$(used)" "limit|12"

# --- Other protections still in force ---
check "at the request limit the dollar step is not reached (limit)" "$($C -c "select gv_take_openai_usd(500000)->>'reason'")" "limit"
$P -c "update gv_openai_daily set used=0 where day='$TODAY'"
check "dollar cap (fresh count): over \$1.00 -> usd_limit" "$($C -c "select gv_take_openai_usd(500000)->>'ok'")|$($C -c "select gv_take_openai_usd(500000)->>'ok'")|$($C -c "select gv_take_openai_usd(500000)->>'reason'")" "true|false|usd_limit"
$P -c "update gv_billable_control set openai_enabled=false"
check "switch OFF still -> disabled, nothing counted" "$($C -c "select gv_take_openai_usd(1000)->>'reason'")|$(used)" "disabled|1"
$P -c "update gv_billable_control set openai_enabled=true"

# --- Permissions ---
for r in anon authenticated service_role gv_billable_counter; do
  for q in "select count(*) from gv_openai_limit_raise" "insert into gv_openai_limit_raise values ('2030-01-02',20,'x')" "select gv_openai_limit_for(current_date)"; do
    if [ "$r" = gv_billable_counter ]; then out=$($C -c "$q" 2>&1); else out=$($P -c "set role $r" -c "$q" 2>&1); fi
    case "$out" in *"permission denied"*) out=denied;; esac
    check "$r refused: $q" "$out" "denied"; done; done
check "counter role still can run gv_take_openai_usd" "$($C -c "select gv_take_openai_usd(1000)->>'ok'")" "true"
check "counter role cannot write the daily table directly" "$($C -c "update gv_openai_daily set used=0" 2>&1 | grep -c 'permission denied')" "1"

# --- Rollback ---
$P -v ON_ERROR_STOP=1 -f "$ROOT/database/openai-limit-sync-rollback.sql" >/dev/null || { echo "FAIL  rollback"; exit 1; }
check "rollback removes the new objects" "$($P -c "select (to_regclass('gv_openai_limit_raise') is null) and (to_regprocedure('gv_openai_limit_for(date)') is null) and (to_regprocedure('gv_openai_daily_enforce()') is null)")" "t"
check "rollback keeps historical rows valid" "$($P -c "select count(*) from gv_openai_daily")" "4"
$P -c "update gv_openai_daily set used=9 where day='$TODAY'"
check "after rollback: function and table both stop at 9 (clean 'limit')" "$(reason)|$(used)" "limit|9"
check "after rollback: table refuses 10 today" "$($P -c "update gv_openai_daily set used=10 where day='$TODAY'" 2>&1 | grep -c 'violates')" "1"
check "after rollback: the dollar cap objects are untouched" "$($P -c "select to_regprocedure('gv_take_openai_usd(bigint)') is not null")" "t"

echo; echo "limit-sync SQL tests: $pass passed, $fail failed"; [ "$fail" = 0 ]
