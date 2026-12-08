#!/bin/bash
# One-time setup on Gary's Mac so the restricted test-database login never needs the long command again.
# Run it by typing:   bash ~/Downloads/gv-setup.sh ~/Downloads/prod-ca-2021.crt
#   (the second part is Supabase's CA certificate for the TEST project, downloaded from its dashboard:
#    Database Settings > SSL Configuration > Download certificate. It is public, not a password.)
# It creates four things, all in your home folder and NOT in the project:
#   ~/.gv-bench/supabase-ca-wmnrbbhtbezrpcsxmzmx.crt - that CA certificate, so every connection fully verifies the
#                         server's certificate AND name (sslmode=verify-full). Added 2026-12-08 (Gary's 221eb46).
#   ~/.pg_service.conf  - the connection details (isolated test project only), under the name "gv_bench"
#   ~/.pgpass           - the restricted login's password, readable only by you (permission 600). If a password is
#                         already saved, just press Return at the prompt to keep it.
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
CA_DIR="$HOME/.gv-bench"
CA_DEST="$CA_DIR/supabase-ca-wmnrbbhtbezrpcsxmzmx.crt"
CA_SRC="${1:-${GV_CA_FILE:-}}"

[ -x "$PSQL" ] || { echo "Stopped: psql isn't at $PSQL. (Install with: brew install libpq)"; exit 1; }

# 0. CA certificate, checked BEFORE anything else is changed. A certificate only: never a file with a private key.
ca_ok() { [ -f "$1" ] && [ -s "$1" ] && [ "$(wc -c < "$1")" -le 65536 ] && grep -q -- "-----BEGIN CERTIFICATE-----" "$1" && ! grep -q "PRIVATE KEY" "$1"; }
if [ -n "$CA_SRC" ]; then
  ca_ok "$CA_SRC" || { echo "Stopped: $CA_SRC is not a certificate file (or it contains a private key). Nothing was changed."; exit 1; }
elif ca_ok "$CA_DEST"; then
  echo "Using the CA certificate already installed."
else
  echo "Stopped: the Supabase CA certificate is needed. Download it from the TEST project's dashboard"
  echo "(Database Settings > SSL Configuration > Download certificate), then run:"
  echo "  bash ~/Downloads/gv-setup.sh ~/Downloads/prod-ca-2021.crt"
  echo "Nothing was changed."; exit 1
fi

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

# 1a. Install the CA certificate (same-folder temp file, then a single move)
if [ -n "$CA_SRC" ]; then
  mkdir -p "$CA_DIR"; chmod 700 "$CA_DIR"
  T=$(newtmp "$CA_DEST"); TMPS+=("$T")
  cat "$CA_SRC" > "$T"
  mv -f "$T" "$CA_DEST"; chmod 600 "$CA_DEST"
  if command -v openssl >/dev/null 2>&1; then
    echo "Installed the CA certificate. Its SHA-256 fingerprint (for the record; public, not secret):"
    openssl x509 -in "$CA_DEST" -noout -fingerprint -sha256 2>/dev/null || echo "  (could not read the fingerprint)"
  else echo "Installed the CA certificate."; fi
fi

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
sslmode=verify-full
sslrootcert=$CA_DEST
EOF
mv -f "$T" "$SERVICE_FILE"; chmod 600 "$SERVICE_FILE"

# 2. Password, typed or pasted at a hidden prompt (nothing shows; that's normal)
PREFIX="$HOST:$PORT:$DB:$USERNAME:"
HAVE_PW=no; [ -f "$PASS_FILE" ] && awk -v p="$PREFIX" 'index($0, p) == 1 {f=1} END {exit !f}' "$PASS_FILE" && HAVE_PW=yes
if [ "$HAVE_PW" = yes ]; then
  printf 'A password is already saved. Press Return to keep it, or paste a new one (nothing will show): '
else
  printf 'Paste the gv bench runner password (nothing will show), then press Return: '
fi
IFS= read -rs PW; echo
if [ -z "$PW" ] && [ "$HAVE_PW" = yes ]; then
  echo "Kept the saved password."
else
[ -n "$PW" ] || { echo "Stopped: no password entered. Nothing was saved."; exit 1; }
ESC=$(printf '%s' "$PW" | sed -e 's/\\/\\\\/g' -e 's/:/\\:/g')   # printf is built in: never on a command line
[ -e "$PASS_FILE" ] || : > "$PASS_FILE"
chmod 600 "$PASS_FILE"
T=$(newtmp "$PASS_FILE"); TMPS+=("$T")                            # created owner-only and empty, THEN written
awk -v p="$PREFIX" 'index($0, p) != 1' "$PASS_FILE" > "$T"          # keep every other saved login; drop our old line
printf '%s%s\n' "$PREFIX" "$ESC" >> "$T"
mv -f "$T" "$PASS_FILE"; chmod 600 "$PASS_FILE"
fi
PW=""; ESC=""

# 3. Short commands (replace our own block only; written through the existing file so its permissions stay)
[ -e "$RC_FILE" ] || : > "$RC_FILE"
T=$(newtmp "$RC_FILE"); TMPS+=("$T")
awk '/^# >>> genius vault test shortcuts >>>/{skip=1} !skip; /^# <<< genius vault test shortcuts <<</{skip=0}' "$RC_FILE" > "$T"
cat >> "$T" <<'EOF'
# >>> genius vault test shortcuts >>>
# Isolated TEST database only, as the restricted login. Password comes from ~/.pgpass (never typed here).
# Every connection is sslmode=verify-full against the installed Supabase CA (set in ~/.pg_service.conf).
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
