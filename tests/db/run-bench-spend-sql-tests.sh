#!/usr/bin/env bash
# Offline PostgreSQL tests for the PROPOSED benchmark spend meter (tests/db/bench_spend.sql):
# simultaneous reservations (test 3), persistence across a server restart (test 7), kill switch, caps, permissions.
# Temporary cluster, unix socket only, deleted at the end. No network, no credentials, no Supabase.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
TMP="$(mktemp -d /tmp/gv-bench-sql-XXXX)"
RUNAS=(); if [ "$(id -u)" = 0 ]; then chown postgres "$TMP"; RUNAS=(su postgres -c); fi
run_pg() { if [ ${#RUNAS[@]} -gt 0 ]; then "${RUNAS[@]}" "$*"; else bash -c "$*"; fi; }
start() { run_pg "$PG_BIN/pg_ctl -D $TMP/data -o \"-c listen_addresses='' -c unix_socket_directories=$TMP -c max_connections=200\" -l $TMP/log -w start" >/dev/null; }
stop() { run_pg "$PG_BIN/pg_ctl -D $TMP/data -m fast -w stop" >/dev/null 2>&1; }
trap 'run_pg "$PG_BIN/pg_ctl -D $TMP/data -m immediate stop" >/dev/null 2>&1; rm -rf "$TMP"' EXIT
run_pg "$PG_BIN/initdb -D $TMP/data -A trust -U postgres" >/dev/null || { echo "initdb failed"; exit 2; }
start || { echo "start failed"; exit 2; }
P="psql -h $TMP -U postgres -d postgres -X -A -t -q"
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1"; pass=$((pass+1)); else echo "FAIL  $1"; echo "      expected: $3"; echo "      actual:   $2"; fail=$((fail+1)); fi; }
$P -v ON_ERROR_STOP=1 -f "$HERE/00_supabase_like.sql" -f "$HERE/bench_spend.sql" || { echo "FAIL  apply"; exit 1; }
# Round-1 caps in micro-USD: OpenAI $5, Google $3, Anthropic $6, total $15. Kill switches OFF by default.
$P -c "insert into gv_bench_spend(provider, cap_micro) values ('openai',5000000),('google',3000000),('anthropic',6000000),('total',15000000)"

check "kill switches start OFF: reserve refused" "$($P -c "select gv_bench_reserve('openai', 1000)->>'reason'")" "disabled"
$P -c "update gv_bench_spend set enabled = true"
check "bad provider refused" "$($P -c "select gv_bench_reserve('x', 1000)->>'reason'")" "bad_provider"
check "zero/negative amount refused" "$($P -c "select gv_bench_reserve('openai', 0)->>'reason'")" "bad_amount"

# Test 3: 60 simultaneous reservations of $0.10 against the $5 OpenAI cap → exactly 50 granted.
res=$(seq 1 60 | xargs -P 60 -I{} $P -c "select gv_bench_reserve('openai', 100000)->>'ok'" | grep -c true)
check "test 3: 60 simultaneous \$0.10 reservations vs \$5 cap → exactly 50 granted" "$res" "50"
check "test 3: reserved never exceeds the cap" "$($P -c "select spent_micro + reserved_micro <= cap_micro from gv_bench_spend where provider = 'openai'")" "t"
$P -c "select gv_bench_settle('openai', 100000, 60000) from generate_series(1, 50)" >/dev/null
check "settle: actual replaces reservation (50 × \$0.06 = \$3.00 spent, nothing reserved)" "$($P -F'|' -c "select spent_micro, reserved_micro from gv_bench_spend where provider = 'openai'")" "3000000|0"
check "settle: missing actual charges the full reservation" "$($P -c "select gv_bench_reserve('google', 500000)->>'ok'; select gv_bench_settle('google', 500000, null)->>'charged'" | tail -1)" "500000"
# total cap across providers: openai 3.00 + google 0.50 spent; anthropic may take at most 6.00 of its own cap but total leaves 11.50
check "total cap blocks across providers" "$($P -c "select gv_bench_reserve('anthropic', 6000001)->>'reason'")" "cap"
check "constraint: table can never hold more than a cap (direct update rejected)" "$($P -c "update gv_bench_spend set spent_micro = cap_micro + 1 where provider = 'google'" 2>&1 | grep -c 'violates check constraint')" "1"

# Overage switches the provider off
$P -c "select gv_bench_reserve('anthropic', 100000)" >/dev/null
before_total=$($P -c "select spent_micro from gv_bench_spend where provider = 'total'")
check "overage: the FULL actual cost is charged (not capped at the reservation)" "$($P -c "select gv_bench_settle('anthropic', 100000, 250000)->>'charged'")" "250000"
check "overage: full cost added to the provider and the total; overage recorded" "$($P -F'|' -c "select (select spent_micro from gv_bench_spend where provider='anthropic'), (select spent_micro from gv_bench_spend where provider='total') - $before_total, (select overage_micro from gv_bench_spend where provider='total')")" "250000|250000|150000"
check "overage: EVERY provider and the total switched OFF" "$($P -c "select string_agg(provider || '=' || enabled, ',' order by provider) from gv_bench_spend")" "anthropic=false,google=false,openai=false,total=false"
check "overage: next request to ANY provider refused" "$($P -c "select gv_bench_reserve('anthropic', 1000)->>'reason' || ',' || (gv_bench_reserve('openai', 1000)->>'reason') || ',' || (gv_bench_reserve('google', 1000)->>'reason')")" "disabled,disabled,disabled"

# Kill switch race: switch-off waits for an in-flight reserve and nothing is granted after it commits
$P -c "update gv_bench_spend set enabled = true where provider in ('google', 'total')"
psql -h $TMP -U postgres -d postgres -X -A -t -q -c "begin" -c "select gv_bench_reserve('google', 1000)->>'ok'" -c "select pg_sleep(1.2)" -c "commit" > "$TMP/k1" 2>&1 &
sleep 0.3
check "kill switch waits for the in-flight reservation (lock_timeout hit)" "$($P -c "set lock_timeout = '300ms'" -c "update gv_bench_spend set enabled = false where provider = 'google'" 2>&1 | grep -c 'lock timeout')" "1"
wait
$P -c "update gv_bench_spend set enabled = false where provider = 'google'"
check "after switch-off commits, google is refused" "$($P -c "select gv_bench_reserve('google', 1000)->>'reason'")" "disabled"

# Test 7: persistence across a real server restart
before=$($P -c "select string_agg(provider || ':' || spent_micro || ':' || reserved_micro || ':' || enabled, ',' order by provider) from gv_bench_spend")
stop; start
after=$($P -c "select string_agg(provider || ':' || spent_micro || ':' || reserved_micro || ':' || enabled, ',' order by provider) from gv_bench_spend")
check "test 7: spent, reserved and switches survive a database restart" "$after" "$before"
$P -c "update gv_bench_spend set enabled = true where provider in ('openai', 'total')"
check "test 7: caps still enforced after restart" "$($P -c "select gv_bench_reserve('openai', 2000001)->>'reason'")" "cap"

# An overage big enough to cross a cap is still recorded in FULL (never hidden), and stops everything
$P -c "update gv_bench_spend set enabled = true"
$P -c "select gv_bench_reserve('google', 1000)" >/dev/null
$P -c "select gv_bench_settle('google', 1000, 5000000)" >/dev/null
check "large overage recorded in full: Google spend now above its \$3 cap, total includes it" "$($P -F'|' -c "select (select spent_micro > cap_micro from gv_bench_spend where provider='google'), (select spent_micro >= 5000000 from gv_bench_spend where provider='total')")" "t|t"
check "large overage: everything OFF again" "$($P -c "select bool_or(enabled) from gv_bench_spend")" "f"
check "constraint: spend above cap is only possible with a recorded overage" "$($P -c "update gv_bench_spend set spent_micro = cap_micro + 1 where provider = 'openai'" 2>&1 | grep -c 'violates check constraint')" "1"

# Permissions: no Supabase role can touch the meter directly
for r in anon authenticated service_role; do
  out=$($P -c "set role $r" -c "select gv_bench_reserve('openai', 1)" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
  check "$r cannot call the meter" "$out" "denied"
  out=$($P -c "set role $r" -c "update gv_bench_spend set cap_micro = 999999999" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
  check "$r cannot raise a cap" "$out" "denied"
done
echo "----"; echo "benchmark spend meter SQL tests: $pass passed, $fail failed (local throwaway PostgreSQL, no network)"
[ "$fail" = 0 ]
