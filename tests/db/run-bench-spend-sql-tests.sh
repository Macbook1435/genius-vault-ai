#!/usr/bin/env bash
# Offline PostgreSQL tests for the benchmark spend meter.
# Recreates the state applied to the isolated test DB on 2026-11-30 (v1 = bench_spend.sql at 0df7fe7, phase-1 cap
# rows, all switches OFF), then applies the PROPOSED v2 upgrade (bench_spend_v2_settle_fix.sql) and tests it:
# upgrade keeps the rows, settlement hardening, simultaneous requests (test 3), restart persistence (test 7),
# overage handling, kill switch, caps, permissions. Temporary cluster, unix socket only, deleted at the end.
set -u
# Never inherit connection settings from the caller's shell (ChatGPT review 2026-12-03): any PG* variable (PGHOST,
# PGHOSTADDR, PGPORT, PGSERVICE, PGOPTIONS, PGPASSWORD, ...) could redirect these tests to a real database.
for v in $(env | sed -n 's/^\(PG[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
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
res() { $P -c "select gv_bench_reserve('$1', $2)->>'${3:-ok}'"; }        # reserve → ok / reason / id
rid() { $P -c "select gv_bench_reserve('$1', $2)->>'id'"; }               # reserve → id

# ---- State as applied to the isolated test DB tonight (v1 + phase-1 rows, all OFF) ----
$P -v ON_ERROR_STOP=1 -f "$HERE/00_supabase_like.sql" -f "$HERE/bench_spend.sql" || { echo "FAIL  apply v1"; exit 1; }
$P -c "insert into gv_bench_spend(provider, cap_micro) values ('openai',3000000),('google',2000000),('anthropic',4000000),('total',15000000)"
before_rows=$($P -c "select string_agg(provider||':'||cap_micro||':'||spent_micro||':'||reserved_micro||':'||enabled, ',' order by provider) from gv_bench_spend")
# Demonstrate the v1 weakness the upgrade fixes (local copy only): with some real spend recorded, a caller-supplied
# negative cost lowers it, and a fake "reserved" amount releases money that was never reserved.
$P -c "update gv_bench_spend set enabled = true" >/dev/null
$P -c "select gv_bench_reserve('openai', 100000); select gv_bench_settle('openai', 100000, 100000)" >/dev/null
check "v1 weakness: a negative cost lowers recorded spend (100000 → 40000)" "$($P -c "select gv_bench_settle('openai', 0, -60000); select spent_micro from gv_bench_spend where provider='openai'" | tail -1)" "40000"
# restore the exact applied state (all OFF, zero) before upgrading
$P -c "update gv_bench_spend set spent_micro = 0, reserved_micro = 0, overage_micro = 0, enabled = false" >/dev/null
check "restored to the applied state before upgrading" "$($P -c "select string_agg(provider||':'||cap_micro||':'||spent_micro||':'||reserved_micro||':'||enabled, ',' order by provider) from gv_bench_spend")" "$before_rows"

# ---- Apply the PROPOSED v2 upgrade ----
$P -v ON_ERROR_STOP=1 -f "$HERE/bench_spend_v2_settle_fix.sql" || { echo "FAIL  apply v2 upgrade"; exit 1; }
check "upgrade keeps every cap row, amount and switch unchanged" "$($P -c "select string_agg(provider||':'||cap_micro||':'||spent_micro||':'||reserved_micro||':'||enabled, ',' order by provider) from gv_bench_spend")" "$before_rows"
check "upgrade removes the old 3-argument settle" "$($P -c "select count(*) from pg_proc where proname = 'gv_bench_settle' and pronargs = 3")" "0"
check "new settle takes only (reservation id, actual)" "$($P -c "select pg_get_function_identity_arguments('gv_bench_settle(bigint,bigint)'::regprocedure)")" "p_id bigint, p_actual bigint"
check "switches still OFF after upgrade: reserve refused" "$(res openai 1000 reason)" "disabled"

$P -c "update gv_bench_spend set enabled = true"
# ---- Settlement hardening ----
id=$(rid openai 100000)
check "negative actual cost refused" "$($P -c "select gv_bench_settle($id, -5000)->>'reason'")" "negative_cost"
check "  … and nothing changed (still reserved, not spent)" "$($P -F'|' -c "select spent_micro, reserved_micro from gv_bench_spend where provider='openai'")" "0|100000"
check "unknown reservation id refused" "$($P -c "select gv_bench_settle(999999, 10)->>'reason'")" "unknown_reservation"
check "null reservation id refused" "$($P -c "select gv_bench_settle(null, 10)->>'reason'")" "bad_reservation"
check "valid settle charges the ledger's provider" "$($P -c "select gv_bench_settle($id, 60000)->>'charged'")" "60000"
check "duplicate settlement refused" "$($P -c "select gv_bench_settle($id, 0)->>'reason'")" "already_settled"
check "  … and the books are unchanged (60000 spent, 0 reserved)" "$($P -F'|' -c "select spent_micro, reserved_micro from gv_bench_spend where provider='openai'")" "60000|0"
check "ledger records the settlement" "$($P -F'|' -c "select provider, amount, actual, charged, settled_at is not null from gv_bench_reservations where id = $id")" "openai|100000|60000|60000|t"
id2=$(rid openai 100000)
check "10 simultaneous settlements of one reservation → exactly 1 succeeds" "$(seq 1 10 | xargs -P 10 -I{} $P -c "select gv_bench_settle($id2, 70000)->>'ok'" | grep -c true)" "1"
check "  … charged once" "$($P -F'|' -c "select spent_micro, reserved_micro from gv_bench_spend where provider='openai'")" "130000|0"
check "bad provider refused at reserve" "$(res x 1000 reason)" "bad_provider"
check "zero/negative amount refused at reserve" "$($P -c "select gv_bench_reserve('openai', 0)->>'reason' || ',' || (gv_bench_reserve('openai', -5)->>'reason')")" "bad_amount,bad_amount"
idg=$(rid google 500000)
check "missing actual charges the full reservation" "$($P -c "select gv_bench_settle($idg, null)->>'charged'")" "500000"

# ---- Test 3: simultaneous reservations against the cap ($0.10 each; OpenAI cap $3, $0.13 already spent) ----
n=$(seq 1 40 | xargs -P 40 -I{} $P -c "select gv_bench_reserve('openai', 100000)->>'ok'" | grep -c true)
check "test 3: 40 simultaneous \$0.10 reservations vs \$2.87 left → exactly 28 granted" "$n" "28"
check "test 3: spent + reserved never exceeds the cap" "$($P -c "select spent_micro + reserved_micro <= cap_micro from gv_bench_spend where provider='openai'")" "t"
check "test 3: ledger matches the reserved total" "$($P -c "select (select coalesce(sum(amount),0) from gv_bench_reservations where provider='openai' and settled_at is null) = (select reserved_micro from gv_bench_spend where provider='openai')")" "t"
$P -c "select gv_bench_settle(id, 50000) from gv_bench_reservations where provider='openai' and settled_at is null" >/dev/null
check "settling all outstanding reservations leaves nothing reserved" "$($P -c "select sum(reserved_micro) from gv_bench_spend")" "0"

# ---- Overage: charged in full, everything stops ----
before_total=$($P -c "select spent_micro from gv_bench_spend where provider = 'total'")
ida=$(rid anthropic 100000)
check "overage: FULL actual cost charged" "$($P -c "select gv_bench_settle($ida, 250000)->>'charged'")" "250000"
check "overage: added to provider and total; overage recorded" "$($P -F'|' -c "select (select spent_micro from gv_bench_spend where provider='anthropic'), (select spent_micro from gv_bench_spend where provider='total') - $before_total, (select overage_micro from gv_bench_spend where provider='anthropic')")" "250000|250000|150000"
check "overage: every switch OFF" "$($P -c "select bool_or(enabled) from gv_bench_spend")" "f"
check "overage: next request to any provider refused" "$($P -c "select (gv_bench_reserve('anthropic',1)->>'reason')||','||(gv_bench_reserve('openai',1)->>'reason')||','||(gv_bench_reserve('google',1)->>'reason')")" "disabled,disabled,disabled"
check "constraint: spend above a cap only possible with a recorded overage" "$($P -c "update gv_bench_spend set spent_micro = cap_micro + 1 where provider = 'openai'" 2>&1 | grep -c 'violates check constraint')" "1"
check "constraint: ledger refuses a negative actual even by direct update" "$($P -c "update gv_bench_reservations set actual = -1 where id = $id" 2>&1 | grep -c 'violates check constraint')" "1"

# ---- Kill switch race ----
$P -c "update gv_bench_spend set enabled = true where provider in ('google', 'total')"
psql -h $TMP -U postgres -d postgres -X -A -t -q -c "begin" -c "select gv_bench_reserve('google', 1000)->>'ok'" -c "select pg_sleep(1.2)" -c "commit" > "$TMP/k1" 2>&1 &
sleep 0.3
check "kill switch waits for the in-flight reservation (lock_timeout hit)" "$($P -c "set lock_timeout = '300ms'" -c "update gv_bench_spend set enabled = false where provider = 'google'" 2>&1 | grep -c 'lock timeout')" "1"
wait
$P -c "update gv_bench_spend set enabled = false where provider = 'google'"
check "after switch-off commits, google is refused" "$(res google 1000 reason)" "disabled"

# ---- Test 7: persistence across a real restart ----
snap="select string_agg(provider||':'||spent_micro||':'||reserved_micro||':'||enabled, ',' order by provider) from gv_bench_spend"
before=$($P -c "$snap"); ledger_before=$($P -c "select count(*)||':'||coalesce(sum(charged),0) from gv_bench_reservations")
stop; start
check "test 7: spent, reserved and switches survive a database restart" "$($P -c "$snap")" "$before"
check "test 7: reservation ledger survives the restart" "$($P -c "select count(*)||':'||coalesce(sum(charged),0) from gv_bench_reservations")" "$ledger_before"
check "test 7: duplicate settlement still refused after restart" "$($P -c "select gv_bench_settle($id, 1)->>'reason'")" "already_settled"
$P -c "update gv_bench_spend set enabled = true where provider in ('openai', 'total')"
check "test 7: caps still enforced after restart" "$(res openai 3000001 reason)" "cap"

# ---- Permissions: no Supabase role can touch the meter or its ledger ----
for r in anon authenticated service_role; do
  for q in "select gv_bench_reserve('openai', 1)" "select gv_bench_settle(1, 1)" "update gv_bench_spend set cap_micro = 999999999" "select count(*) from gv_bench_reservations" "update gv_bench_reservations set actual = 0"; do
    out=$($P -c "set role $r" -c "$q" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
    check "$r refused: $q" "$out" "denied"
  done
done
check "PUBLIC has no EXECUTE on either meter function" "$($P -c "select bool_or(has_function_privilege('public', f, 'EXECUTE')) from unnest(array['gv_bench_reserve(text,bigint)','gv_bench_settle(bigint,bigint)']) f")" "f"
echo "----"; echo "benchmark spend meter SQL tests (v1 state → v2 upgrade): $pass passed, $fail failed (local throwaway PostgreSQL, no network)"
[ "$fail" = 0 ]
