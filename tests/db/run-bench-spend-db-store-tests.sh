#!/usr/bin/env bash
# Offline end-to-end tests of the benchmark runner + database spend meter store (tools/benchmark/spend-meter-db.mjs)
# against a THROWAWAY local PostgreSQL: the meter as applied to the isolated test DB (v1 + v2 upgrade), a restricted
# gv_bench_runner login with a random password that is read ONLY from a temporary .pgpass file, the v3 database
# label, and psql service entries like the ones on Gary's Mac. Nothing kept: the cluster is deleted at the end.
# TLS exactly as the real runner uses it (2026-12-08): the restricted login can ONLY connect over TLS on 127.0.0.1
# (loopback, never the network), verified with sslmode=verify-full against a throwaway CA made for this run; the
# server certificate names "localhost" only, so connecting by IP proves a hostname mismatch is refused. A second,
# unrelated CA proves a wrong CA is refused. The admin role uses the local socket for setup only.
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
# Throwaway CAs and server certificate (private keys stay in $TMP and are deleted with it).
mkdir -p "$TMP/tls" && cd "$TMP/tls" || exit 2
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 2 -subj "/CN=gv offline test CA" 2>/dev/null &&
openssl req -x509 -newkey rsa:2048 -nodes -keyout other.key -out other-ca.crt -days 2 -subj "/CN=gv UNRELATED test CA" 2>/dev/null &&
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost" 2>/dev/null &&
printf 'subjectAltName=DNS:localhost\n' > san.ext &&
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days 2 -extfile san.ext 2>/dev/null || { echo "test certificates failed"; exit 2; }
chmod 600 server.key; chown -R --reference="$TMP" "$TMP/tls" 2>/dev/null; chmod 755 "$TMP/tls"; cd - >/dev/null
PORT=$(( 40000 + RANDOM % 20000 ))
# The admin connects with trust over the local socket (setup only). The restricted login may connect ONLY over TLS
# with a password (scram), like Supabase; there is no non-TLS host line, so a plain connection is refused.
printf 'local all postgres trust\nhostssl all gv_bench_runner 127.0.0.1/32 scram-sha-256\nhostssl all postgres 127.0.0.1/32 trust\n' > "$TMP/hba"; chown --reference="$TMP" "$TMP/hba" 2>/dev/null
run_pg "$PG_BIN/pg_ctl -D $TMP/data -o \"-c listen_addresses=127.0.0.1 -c port=$PORT -c unix_socket_directories=$TMP -c hba_file=$TMP/hba -c password_encryption=scram-sha-256 -c ssl=on -c ssl_cert_file=$TMP/tls/server.crt -c ssl_key_file=$TMP/tls/server.key\" -l $TMP/log -w start" >/dev/null || { echo "start failed"; exit 2; }
A="psql -h $TMP -p $PORT -U postgres -d postgres -X -A -t -q -v ON_ERROR_STOP=1"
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
host=localhost
port=$PORT
dbname=postgres
user=gv_bench_runner
sslmode=verify-full
sslrootcert=$TMP/tls/ca.crt

[gv_bench_admin]
host=$TMP
port=$PORT
dbname=postgres
user=postgres
EOF
printf 'localhost:%s:postgres:gv_bench_runner:%s\n' "$PORT" "$PW" > "$TMP/pgpass"; chmod 600 "$TMP/pgpass"
printf '127.0.0.1:%s:postgres:gv_bench_runner:%s\n' "$PORT" "$PW" >> "$TMP/pgpass"
printf 'localhost:%s:postgres:gv_bench_runner:%s\n' "$PORT" "wrong-password" > "$TMP/pgpass_wrong"; chmod 600 "$TMP/pgpass_wrong"
cd "$ROOT"
# node runs with a clean, explicit environment (nothing else inherited)
env -i PATH="$PATH" HOME="$TMP" GV_BENCH_PG_PORT="$PORT" GV_BENCH_CA_FILE="$TMP/tls/ca.crt" GV_BENCH_WRONG_CA_FILE="$TMP/tls/other-ca.crt" \
  GV_BENCH_PGSERVICEFILE="$TMP/pg_service.conf" GV_BENCH_PGPASSFILE="$TMP/pgpass" GV_BENCH_PGPASSFILE_WRONG="$TMP/pgpass_wrong" \
  GV_BENCH_TEST_PASSWORD_FOR_LEAK_CHECK="$PW" GV_BENCH_PG_LOG="$TMP/log" \
  node --test tests/bench-spend-meter-db.test.mjs
status=$?
echo "----"; echo "database store end-to-end tests: exit $status (throwaway local PostgreSQL $($A -c 'show server_version'), TLS verify-full on loopback only)"
exit $status
