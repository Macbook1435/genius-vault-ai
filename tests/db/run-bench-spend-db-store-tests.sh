#!/usr/bin/env bash
# Offline end-to-end tests of the benchmark runner + database spend meter store (tools/benchmark/spend-meter-db.mjs)
# against a THROWAWAY local PostgreSQL: the meter as applied to the isolated test DB (v1 + v2 upgrade), a restricted
# gv_bench_runner login with a random password that is read ONLY from a temporary .pgpass file, the PROPOSED v3
# database label, and psql service entries like the ones on Gary's Mac. Unix socket only, no network, nothing kept: the cluster is deleted at the end.
set -u
# Never inherit connection settings from the caller's shell (ChatGPT review 2026-12-03): any PG* variable (PGHOST,
# PGHOSTADDR, PGPORT, PGSERVICE, PGOPTIONS, PGPASSWORD, ...) could redirect these tests to a real database.
for v in $(env | sed -n 's/^\(PG[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
TMP="$(mktemp -d /tmp/gv-bench-store-XXXX)"; chmod 755 "$TMP"
RUNAS=(); if [ "$(id -u)" = 0 ]; then chown postgres "$TMP"; RUNAS=(su postgres -c); fi
run_pg() { if [ ${#RUNAS[@]} -gt 0 ]; then "${RUNAS[@]}" "$*"; else bash -c "$*"; fi; }
trap 'run_pg "$PG_BIN/pg_ctl -D $TMP/data -m immediate stop" >/dev/null 2>&1; rm -rf "$TMP"' EXIT
run_pg "$PG_BIN/initdb -D $TMP/data -A trust -U postgres" >/dev/null || { echo "initdb failed"; exit 2; }
# The admin connects with trust (setup only); every other role must present a password (scram), like Supabase.
printf 'local all postgres trust\nlocal all all scram-sha-256\n' > "$TMP/hba"; chown --reference="$TMP" "$TMP/hba" 2>/dev/null
run_pg "$PG_BIN/pg_ctl -D $TMP/data -o \"-c listen_addresses='' -c unix_socket_directories=$TMP -c hba_file=$TMP/hba -c password_encryption=scram-sha-256\" -l $TMP/log -w start" >/dev/null || { echo "start failed"; exit 2; }
A="psql -h $TMP -U postgres -d postgres -X -A -t -q -v ON_ERROR_STOP=1"
$A -f "$HERE/00_supabase_like.sql" -f "$HERE/bench_spend.sql" >/dev/null || { echo "apply v1 failed"; exit 1; }
$A -c "insert into gv_bench_spend(provider, cap_micro) values ('openai',3000000),('google',2000000),('anthropic',4000000),('total',15000000)" >/dev/null
$A -f "$HERE/bench_spend_v2_settle_fix.sql" >/dev/null || { echo "apply v2 failed"; exit 1; }
$A -f "$HERE/bench_spend_v3_environment_label.sql" >/dev/null || { echo "apply v3 label failed"; exit 1; }
# Restricted login exactly as applied on 2026-11-30 (migration gv_bench_runner_role), plus a random test password.
PW="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 28)"
$A -c "create role gv_bench_runner login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 20" \
   -c "alter role gv_bench_runner set statement_timeout = '2s'" \
   -c "grant usage on schema public to gv_bench_runner" \
   -c "grant execute on function public.gv_bench_reserve(text, bigint), public.gv_bench_settle(bigint, bigint) to gv_bench_runner" \
   -c "alter role gv_bench_runner with password '$PW'" >/dev/null || { echo "role setup failed"; exit 1; }
# Connection limit is 20 here (2 on the real DB) only so the simultaneous-reservation test can open many connections.
cat > "$TMP/pg_service.conf" <<EOF
[gv_bench]
host=$TMP
dbname=postgres
user=gv_bench_runner

[gv_bench_admin]
host=$TMP
dbname=postgres
user=postgres

[gv_bench_nowhere]
host=$TMP/no-such-dir
dbname=postgres
user=gv_bench_runner
EOF
printf '%s:*:postgres:gv_bench_runner:%s\n' "$TMP" "$PW" > "$TMP/pgpass"; chmod 600 "$TMP/pgpass"
printf '%s:*:postgres:gv_bench_runner:%s\n' "$TMP" "wrong-password" > "$TMP/pgpass_wrong"; chmod 600 "$TMP/pgpass_wrong"
cd "$ROOT"
# node runs with a clean, explicit environment (nothing else inherited)
env -i PATH="$PATH" HOME="$TMP" GV_BENCH_SOCKET_DIR="$TMP" \
  GV_BENCH_PGSERVICEFILE="$TMP/pg_service.conf" GV_BENCH_PGPASSFILE="$TMP/pgpass" GV_BENCH_PGPASSFILE_WRONG="$TMP/pgpass_wrong" \
  GV_BENCH_TEST_PASSWORD_FOR_LEAK_CHECK="$PW" GV_BENCH_PG_LOG="$TMP/log" \
  node --test tests/bench-spend-meter-db.test.mjs
status=$?
echo "----"; echo "database store end-to-end tests: exit $status (throwaway local PostgreSQL $($A -c 'show server_version'), no network)"
exit $status
