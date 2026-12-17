#!/usr/bin/env bash
# Offline end-to-end tests of the spending guard's database counter connector (api/_lib/spend-counter-pg.js)
# against a THROWAWAY local PostgreSQL loaded with the exact counter SQL tested on 2026-11-29 (counter v3/v4 +
# OpenAI guard + restricted role). The restricted login gv_billable_counter gets a random password and may connect
# ONLY over TLS on 127.0.0.1, verified (host name + chain) against a throwaway CA. Nothing kept; no network.
set -u
for v in $(env | sed -n 's/^\(PG[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
TMP="$(mktemp -d /tmp/gv-counter-pg-XXXX)"; chmod 755 "$TMP"
RUNAS=(); if [ "$(id -u)" = 0 ]; then chown postgres "$TMP"; RUNAS=(su postgres -c); fi
run_pg() { if [ ${#RUNAS[@]} -gt 0 ]; then "${RUNAS[@]}" "$*"; else bash -c "$*"; fi; }
trap 'run_pg "$PG_BIN/pg_ctl -D $TMP/data -m immediate stop" >/dev/null 2>&1; rm -rf "$TMP"' EXIT
run_pg "$PG_BIN/initdb -D $TMP/data -A trust -U postgres" >/dev/null || { echo "initdb failed"; exit 2; }
mkdir -p "$TMP/tls" && cd "$TMP/tls" || exit 2
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 2 -subj "/CN=gv offline test CA" 2>/dev/null &&
openssl req -x509 -newkey rsa:2048 -nodes -keyout other.key -out other-ca.crt -days 2 -subj "/CN=gv UNRELATED test CA" 2>/dev/null &&
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost" 2>/dev/null &&
printf 'subjectAltName=DNS:localhost\n' > san.ext &&
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days 2 -extfile san.ext 2>/dev/null || { echo "test certificates failed"; exit 2; }
chmod 600 server.key; chown -R --reference="$TMP" "$TMP/tls" 2>/dev/null; chmod 755 "$TMP/tls"; cd - >/dev/null
PORT=$(( 40000 + RANDOM % 20000 ))
printf 'local all postgres trust\nhostssl all gv_billable_counter 127.0.0.1/32 scram-sha-256\n' > "$TMP/hba"; chown --reference="$TMP" "$TMP/hba" 2>/dev/null
run_pg "$PG_BIN/pg_ctl -D $TMP/data -o \"-c listen_addresses=127.0.0.1 -c port=$PORT -c unix_socket_directories=$TMP -c hba_file=$TMP/hba -c password_encryption=scram-sha-256 -c ssl=on -c ssl_cert_file=$TMP/tls/server.crt -c ssl_key_file=$TMP/tls/server.key -c max_connections=200\" -l $TMP/log -w start" >/dev/null || { echo "start failed"; exit 2; }
A="psql -h $TMP -p $PORT -U postgres -d postgres -X -A -t -q -v ON_ERROR_STOP=1"
for f in 00_supabase_like.sql 10_counter_v3_migration.sql 11_openai_guard_migration.sql 20_counter_role.sql; do
  $A -f "$HERE/$f" >/dev/null || { echo "FAIL apply $f"; exit 1; }
done
# Proposed duplicate-scan claims (2026-12-09), so the connector's claim methods are tested against the real SQL.
$A -f "$HERE/../../database/scan-claims.sql" >/dev/null || { echo "FAIL apply scan-claims.sql"; exit 1; }
PW="$(openssl rand -hex 24)"
$A -c "alter role gv_billable_counter password '$PW'" >/dev/null
printf '%s' "$PW" > "$TMP/pw"; chmod 644 "$TMP/pw"; PW=""
cd "$ROOT" && env -i PATH="$PATH" HOME="$TMP" GV_COUNTER_PG_PORT="$PORT" GV_COUNTER_ADMIN_SOCKET="$TMP" \
  GV_COUNTER_CA_FILE="$TMP/tls/ca.crt" GV_COUNTER_WRONG_CA_FILE="$TMP/tls/other-ca.crt" GV_COUNTER_PW_FILE="$TMP/pw" GV_COUNTER_CAP9_SQL="$HERE/30_openai_cap_9_test_day.sql" \
  node --test tests/spend-counter-pg.test.mjs
