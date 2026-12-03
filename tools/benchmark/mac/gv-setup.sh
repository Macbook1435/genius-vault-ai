#!/bin/bash
# One-time setup on Gary's Mac so the restricted test-database login never needs the long command again.
# Run it by typing:   bash ~/Downloads/gv-setup.sh
# It creates three things, all in your home folder and NOT in the project:
#   ~/.pg_service.conf  - the connection details (isolated test project only), under the name "gv_bench"
#   ~/.pgpass           - the restricted login's password, readable only by you (permission 600)
#   ~/.zshrc            - two short commands:  gvtest  (opens the test database)  and  gvcheck  (runs the 5 checks)
# It asks for the password with hidden typing and never prints, logs or sends it anywhere.
# It only knows the ISOLATED TEST project (wmnrbbhtbezrpcsxmzmx). It has nothing for production.
set -euo pipefail
PSQL="${GV_PSQL:-/opt/homebrew/opt/libpq/bin/psql}"
HOST="aws-1-us-west-1.pooler.supabase.com"
PORT="5432"
DB="postgres"
USERNAME="gv_bench_runner.wmnrbbhtbezrpcsxmzmx"
SERVICE_FILE="$HOME/.pg_service.conf"
PASS_FILE="$HOME/.pgpass"
RC_FILE="$HOME/.zshrc"

[ -x "$PSQL" ] || { echo "Stopped: psql isn't at $PSQL. (Install with: brew install libpq)"; exit 1; }

# Owner-only from the moment a file exists (fix after ChatGPT's security review, 2026-12-03):
# - umask 077: every file this script creates starts as rw------- (owner only) BEFORE anything is written to it;
# - temporary files get unpredictable names (mktemp), in the same folder so the final move is a single step;
# - if the script stops early for any reason, every temporary file is deleted (trap), so no copy of the
#   password can be left behind, and the password variables are cleared.
umask 077
TMPS=()
cleanup() {
  local f
  for f in "${TMPS[@]+"${TMPS[@]}"}"; do rm -f "$f"; done
  PW=""; ESC=""
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
newtmp() {
  local t
  t=$(mktemp "$1.XXXXXXXX") || { echo "Stopped: could not create a temporary file."; exit 1; }
  chmod 600 "$t"
  printf '%s' "$t"
}

# 1. Connection details (replace only our own [gv_bench] section; leave anything else in the file alone)
[ -e "$SERVICE_FILE" ] || : > "$SERVICE_FILE"
T=$(newtmp "$SERVICE_FILE"); TMPS+=("$T")
awk 'BEGIN{skip=0} /^\[/{skip=($0=="[gv_bench]")} !skip' "$SERVICE_FILE" > "$T"
cat >> "$T" <<EOF
[gv_bench]
host=$HOST
port=$PORT
dbname=$DB
user=$USERNAME
sslmode=require
EOF
mv -f "$T" "$SERVICE_FILE"; chmod 600 "$SERVICE_FILE"

# 2. Password, typed or pasted at a hidden prompt (nothing shows; that's normal)
printf 'Paste the gv bench runner password (nothing will show), then press Return: '
IFS= read -rs PW; echo
[ -n "$PW" ] || { echo "Stopped: no password entered. Nothing was saved."; exit 1; }
ESC=$(printf '%s' "$PW" | sed -e 's/\\/\\\\/g' -e 's/:/\\:/g')   # printf is built in: never on a command line
[ -e "$PASS_FILE" ] || : > "$PASS_FILE"
chmod 600 "$PASS_FILE"
T=$(newtmp "$PASS_FILE"); TMPS+=("$T")                            # created owner-only and empty, THEN written
PREFIX="$HOST:$PORT:$DB:$USERNAME:"
awk -v p="$PREFIX" 'index($0, p) != 1' "$PASS_FILE" > "$T"          # keep every other saved login; drop our old line
printf '%s%s\n' "$PREFIX" "$ESC" >> "$T"
mv -f "$T" "$PASS_FILE"; chmod 600 "$PASS_FILE"
PW=""; ESC=""

# 3. Short commands (replace our own block only; written through the existing file so its permissions stay)
[ -e "$RC_FILE" ] || : > "$RC_FILE"
T=$(newtmp "$RC_FILE"); TMPS+=("$T")
awk '/^# >>> genius vault test shortcuts >>>/{skip=1} !skip; /^# <<< genius vault test shortcuts <<</{skip=0}' "$RC_FILE" > "$T"
cat >> "$T" <<'EOF'
# >>> genius vault test shortcuts >>>
# Isolated TEST database only, as the restricted login. Password comes from ~/.pgpass (never typed here).
alias gvtest='/opt/homebrew/opt/libpq/bin/psql service=gv_bench'
gvcheck() {
  /opt/homebrew/opt/libpq/bin/psql service=gv_bench -X -q <<'SQL'
\echo '1) Who am I? (expect gv_bench_runner twice)'
select session_user, current_user;
\echo '2) Try to become admin (expect: permission denied)'
set role postgres;
\echo '3) Call the meter with a made-up receipt number (expect: unknown_reservation; changes nothing)'
select gv_bench_settle(0, 0);
\echo '4) Try to read the spending table (expect: permission denied)'
select count(*) from gv_bench_spend;
\echo '5) Which database is this? (expect: gv-environment=isolated-test:wmnrbbhtbezrpcsxmzmx)'
select obj_description(to_regclass('public.gv_bench_spend'), 'pg_class') as database_label;
SQL
}
# <<< genius vault test shortcuts <<<
EOF
cat "$T" > "$RC_FILE"
rm -f "$T"

echo "Done. Close this Terminal window, open a new one, and type:  gvcheck"
