#!/usr/bin/env bash
# Offline tests of the PROPOSED PRODUCTION spending-counter SQL (database/spend-counter-production.sql and its rollback)
# against a throwaway local PostgreSQL (2026-12-13, Gary-approved offline step 1). Same harness as
# run-counter-sql-tests.sh: own temporary cluster, unix socket only, no network, no credentials, deleted at the end.
set -u
for v in $(env | sed -n 's/^\(PG[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
HERE="$(cd "$(dirname "$0")" && pwd)"; DB="$HERE/../../database"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
TMP="$(mktemp -d /tmp/gv-prod-counter-XXXX)"; SOCK="$TMP"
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
apply() { $P -v ON_ERROR_STOP=1 -f "$1" >/dev/null 2>"$TMP/err" && echo ok || { grep -m1 ERROR "$TMP/err"; }; }

$P -v ON_ERROR_STOP=1 -f "$HERE/00_supabase_like.sql" >/dev/null
check "production counter SQL applies cleanly" "$(apply "$DB/spend-counter-production.sql")" "ok"
check "applying it a second time changes nothing and succeeds" "$(apply "$DB/spend-counter-production.sql")" "ok"
check "exactly one control row, labelled production, BOTH switches OFF" "$($P -F'|' -c "select count(*), min(environment), bool_or(openai_enabled), bool_or(billable_enabled) from gv_billable_control")" "1|production|f|f"
check "label cannot be changed to TEST" "$($P -c "update gv_billable_control set environment='isolated-test'" 2>&1 | grep -c 'violates')" "1"
check "OpenAI refused while switched off (label production)" "$($C -F'|' -c "select r->>'ok', r->>'reason', r->>'environment' from (select gv_take_openai() r) x")" "false|disabled|production"
check "other providers refused while switched off" "$($C -c "select gv_take_billable('cardsight')->>'reason'")" "disabled"

# Permissions: identical to TEST (only the restricted login, only EXECUTE)
check "B1: PUBLIC has no access to any counter object" "$($P -f "$HERE/B1_public.sql" | wc -l | tr -d ' ')" "0"
acl=$(sed "s/'public.gv_billable_daily'::regclass, 'public.gv_billable_control'::regclass/'public.gv_billable_daily'::regclass, 'public.gv_billable_control'::regclass, 'public.gv_openai_daily'::regclass/; s/p.oid = 'public.gv_take_billable(text)'::regprocedure/p.oid in ('public.gv_take_billable(text)'::regprocedure, 'public.gv_take_openai()'::regprocedure)/" "$HERE/B2_acl.sql" | $P -F'|' | awk -F'|' '$3!="postgres"' | tr '\n' ';')
check "B2: only grants beyond the owner are EXECUTE for gv_billable_counter" "$acl" "function|gv_take_billable(text)|gv_billable_counter|EXECUTE;function|gv_take_openai()|gv_billable_counter|EXECUTE;"
check "role attributes (super, bypassrls, createrole, createdb, replication, inherit, connlimit)" "$($P -F'|' -c "select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolinherit, rolconnlimit from pg_roles where rolname='gv_billable_counter'")" "f|f|f|f|f|f|5"
check "the login was created WITHOUT a password (Gary sets it himself)" "$($P -c "select rolpassword is null from pg_authid where rolname='gv_billable_counter'")" "t"
check "counter login statement_timeout 2s" "$($P -c "select array_to_string(setconfig, ',') from pg_db_role_setting where setrole='gv_billable_counter'::regrole")" "statement_timeout=2s"
check "functions are security definer with fixed search_path" "$($P -c "select string_agg(prosecdef::text||':'||array_to_string(proconfig,','),' ' order by proname) from pg_proc where proname in ('gv_take_billable','gv_take_openai')")" "true:search_path=public true:search_path=public"
for r in anon authenticated service_role; do
  for q in "select count(*) from gv_openai_daily" "select count(*) from gv_billable_control" "select gv_take_openai()" "update gv_billable_control set openai_enabled=true"; do
    out=$($P -c "set role $r" -c "$q" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
    check "$r refused: $q" "$out" "denied"; done; done
for q in "select count(*) from gv_openai_daily" "update gv_billable_control set openai_enabled=true" "delete from gv_openai_daily" "create table public.x(i int)"; do
  out=$($C -c "$q" 2>&1); case "$out" in *"permission denied"*) out=denied;; esac
  check "gv_billable_counter refused: $q" "$out" "denied"; done

# The 9-per-day production allowance, under simultaneous requests, enforced twice
$P -c "update gv_billable_control set openai_enabled=true"
res=$(seq 1 40 | xargs -P 40 -I{} $C -c "select gv_take_openai()->>'ok'" | grep -c true)
check "40 simultaneous OpenAI requests -> exactly 9 granted" "$res" "9"
check "after 9 every request says limit, label production" "$(seq 1 5 | xargs -I{} $C -F'|' -c "select gv_take_openai()->>'reason', gv_take_openai()->>'environment'" | sort -u)" "limit|production"
check "the table itself rejects a 10th (second line of defence)" "$($P -c "update gv_openai_daily set used=10" 2>&1 | grep -c 'violates')" "1"
check "other providers still OFF while OpenAI is on" "$($C -c "select gv_take_billable('thecardapi')->>'reason'")" "disabled"
$P -c "update gv_billable_control set openai_enabled=false"
check "switching OpenAI off refuses the very next request" "$($C -c "select gv_take_openai()->>'reason'")" "disabled"

# Safety: refuses a database that already has a TEST counter
$P -c "create database testlike" >/dev/null
PT="psql -h $SOCK -U postgres -d testlike -X -A -t -q"
$PT -c "create table public.gv_billable_control (id boolean primary key default true, billable_enabled boolean, openai_enabled boolean, environment text); insert into public.gv_billable_control values (true,false,true,'isolated-test')"
check "refuses to run on a database labelled TEST (and changes nothing)" "$($PT -v ON_ERROR_STOP=1 -f "$DB/spend-counter-production.sql" 2>&1 | grep -c 'non-production spending counter')|$($PT -c "select count(*) from pg_class where relname='gv_openai_daily'")" "1|0"
check "rollback also refuses a TEST-labelled database" "$($PT -v ON_ERROR_STOP=1 -f "$DB/spend-counter-production-rollback.sql" 2>&1 | grep -c 'not the production spending counter')|$($PT -c "select environment from gv_billable_control")" "1|isolated-test"

# ChatGPT review 2026-12-13: an ALREADY EXISTING production counter
$P -c "update gv_billable_control set openai_enabled=true, billable_enabled=true"
check "re-install with an existing counter switched ON leaves BOTH switches OFF" "$(apply "$DB/spend-counter-production.sql")|$($P -F'|' -c "select openai_enabled, billable_enabled from gv_billable_control")" "ok|f|f"
check "the read-only preflight inspection runs and changes nothing" "$($P -v ON_ERROR_STOP=1 -f "$DB/production-preflight-inspect.sql" >/dev/null 2>&1 && echo ok)|$($P -F'|' -c "select openai_enabled, billable_enabled from gv_billable_control")" "ok|f|f"
check "preflight shows the existing switches and limits" "$($P -f "$DB/production-preflight-inspect.sql" | grep -c 'existing switches\|existing limits')" "8"
$P -c "create database olderprod" >/dev/null
PO="psql -h $SOCK -U postgres -d olderprod -X -A -t -q"
$PO -v ON_ERROR_STOP=1 -f "$HERE/00_supabase_like.sql" >/dev/null 2>&1
$PO -c "create table public.gv_openai_daily (day date primary key, used integer not null default 0 check (used between 0 and 60)); insert into public.gv_openai_daily values (current_date, 40)" >/dev/null
check "existing OpenAI table with a HIGHER limit: install stops and changes nothing" "$($PO -v ON_ERROR_STOP=1 -f "$DB/spend-counter-production.sql" 2>&1 | grep -c 'different limit')|$($PO -c "select count(*) from pg_class where relname='gv_billable_control'")|$($PO -c "select used from gv_openai_daily")" "1|0|40"
$P -c "create database powerful" >/dev/null
PW="psql -h $SOCK -U postgres -d powerful -X -A -t -q"
$PW -c "alter role gv_billable_counter createdb" >/dev/null
check "existing counter login with extra powers: install stops" "$($PW -v ON_ERROR_STOP=1 -f "$HERE/00_supabase_like.sql" >/dev/null 2>&1; $PW -v ON_ERROR_STOP=1 -f "$DB/spend-counter-production.sql" 2>&1 | grep -c 'different powers')" "1"
$P -c "alter role gv_billable_counter nocreatedb" >/dev/null
$P -c "grant select on public.gv_openai_daily to gv_billable_counter" >/dev/null
check "an unexpected extra privilege for the counter login: install stops, changes nothing" "$(apply "$DB/spend-counter-production.sql" | grep -c 'unexpected privileges')|$($P -c "select has_table_privilege('gv_billable_counter','public.gv_openai_daily','SELECT')")" "1|t"
$P -c "revoke select on public.gv_openai_daily from gv_billable_counter" >/dev/null
check "after removing it by hand, the install passes again" "$(apply "$DB/spend-counter-production.sql")" "ok"

# Duplicate-scan claims on top (the existing, already-tested file), then rollback order
check "database/scan-claims.sql applies on top of the production counter" "$(apply "$DB/scan-claims.sql")" "ok"
check "counter rollback refuses while claims still exist" "$($P -v ON_ERROR_STOP=1 -f "$DB/spend-counter-production-rollback.sql" 2>&1 | grep -c 'run database/scan-claims-rollback.sql first')|$($P -c "select count(*) from gv_billable_control")" "1|1"
check "claims rollback succeeds" "$(apply "$DB/scan-claims-rollback.sql")" "ok"
check "counter rollback succeeds" "$(apply "$DB/spend-counter-production-rollback.sql")" "ok"
check "rollback: nothing left (tables, functions, login)" "$($P -c "select (select count(*) from pg_class where relname like 'gv_%')||','||(select count(*) from pg_proc where proname like 'gv_%')||','||(select count(*) from pg_roles where rolname='gv_billable_counter')")" "0,0,0"
check "rollback a second time is harmless" "$(apply "$DB/spend-counter-production-rollback.sql")" "ok"
check "re-apply after rollback works (switches OFF again)" "$(apply "$DB/spend-counter-production.sql")|$($P -F'|' -c "select openai_enabled, billable_enabled from gv_billable_control")" "ok|f|f"

echo "----"; echo "production counter SQL tests: $pass passed, $fail failed (local throwaway PostgreSQL $($P -c 'show server_version'), no network)"
[ "$fail" = 0 ]
