// Database store for the benchmark spend meter: every reserve/settle is ONE call to the meter functions in the
// isolated test database (gv_bench_reserve / gv_bench_settle, v2 = tests/db/bench_spend_v2_settle_fix.sql), made
// with the `psql` client as the restricted login gv_bench_runner. Fail closed in every doubtful case:
//   - psql missing, cannot connect, times out, exits non-zero      -> throws code "meter_unavailable"
//   - connected as any role other than the expected restricted one -> the meter function is NOT called (the SQL
//     CASE only reaches it when session_user matches) and the call throws code "wrong_identity"
//   - connected to any database whose label is missing, different or unreadable -> the meter function is NOT
//     called and the call throws code "wrong_database". The label is the comment on public.gv_bench_spend
//     (tests/db/bench_spend_v3_environment_label.sql): readable by anyone, changeable only by the table owner, so
//     the restricted login cannot set or fake it. Looked up schema-qualified, so a same-named temporary table
//     cannot stand in for it. (Added after ChatGPT's review, 2026-12-03.)
//   - anything other than exactly one well-formed meter answer       -> throws code "unexpected_result"
// createSpendMeter() turns these into refusals, and the runner then stops the WHOLE benchmark (run.mjs).
//
// No secrets here. The connection target is fixed in code (ISOLATED_TEST_TARGET) and the password comes only from
// ~/.pgpass (mode 600, outside the repository). This module never receives, passes, prints or logs a password: psql
// gets a clean environment (nothing inherited), runs without a shell, and its error text is discarded.
//
// Known limitation (same as the v1 plan, section 6): if a reserve times out AFTER the database granted it, the
// money stays reserved and the request is never sent (over-reserved = safe). If a settle times out, whether it
// was recorded is unknown, so the benchmark stops and the ledger is reconciled by hand before anything resumes.
import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROVIDERS } from "./prices.mjs";

const RESERVE_KEYS = new Set(["ok", "id", "reason"]);
const REASONS = new Set(["disabled", "cap", "bad_provider", "bad_amount", "not_configured", "negative_cost",
  "unknown_reservation", "already_settled", "bad_reservation"]);
const isId = (v) => Number.isSafeInteger(v) && v > 0;
const isMicro = (v) => Number.isSafeInteger(v) && v >= 0;
const fail = (code) => Object.assign(new Error(code), { code });

export const ISOLATED_TEST_LABEL = "gv-environment=isolated-test:wmnrbbhtbezrpcsxmzmx";

// The ONLY database the paid runner may use: the isolated test project through Supabase's session pooler, as the
// restricted login (this host + user were proven by Gary's real sign-in and gvcheck 5/5 on 2026-12-03, including
// the database label). Fixed here in code: the runner no longer reads ~/.pg_service.conf or any PG* environment
// setting, so neither an edited service file nor an inherited variable (PGHOST, PGHOSTADDR, PGSERVICE, PGOPTIONS,
// ...) can redirect it (ChatGPT review, 2026-12-03).
export const ISOLATED_TEST_TARGET = Object.freeze({
  host: "aws-1-us-west-1.pooler.supabase.com", port: 5432, dbname: "postgres",
  user: "gv_bench_runner.wmnrbbhtbezrpcsxmzmx", sslmode: "verify-full",
});

// TLS (Gary's 221eb46 required verify-full; completed 2026-12-08 at Gary's approval): the server certificate AND
// hostname are verified against ONE explicitly named CA file: Supabase's CA certificate for this project, downloaded
// by Gary from the dashboard (Database Settings > SSL Configuration) and installed by gv-setup.sh. Never "system",
// never libpq's default ~/.postgresql/root.crt, never a weaker mode. A missing, unreadable or non-certificate file,
// or one that holds a private key, is refused before psql starts. A wrong CA or a hostname mismatch makes psql
// fail, which is meter_unavailable: the whole benchmark stops with nothing sent.
export const ISOLATED_TEST_CA_FILE = ".gv-bench/supabase-ca-wmnrbbhtbezrpcsxmzmx.crt"; // under the user's home folder

export function checkCaFile(caFile) {
  if (typeof caFile !== "string" || !/^\/[A-Za-z0-9._\/-]{1,300}$/.test(caFile) || caFile.split("/").includes("..")) throw fail("bad_ca_file_path");
  let st, pem;
  try { st = lstatSync(caFile); } catch { throw fail("ca_file_missing"); }
  if (!st.isFile() || st.size === 0 || st.size > 65536) throw fail("ca_file_not_a_certificate");
  try { pem = readFileSync(caFile, "utf8"); } catch { throw fail("ca_file_missing"); }
  if (/PRIVATE KEY/.test(pem)) throw fail("ca_file_has_private_key");
  if (!/-----BEGIN CERTIFICATE-----[A-Za-z0-9+\/=\s]+-----END CERTIFICATE-----/.test(pem)) throw fail("ca_file_not_a_certificate");
  return caFile;
}

function conninfo(t, caFile) {
  if (!t || typeof t !== "object") throw fail("bad_target");
  if (!/^[A-Za-z0-9._\/-]{1,200}$/.test(String(t.host))) throw fail("bad_target_host");
  if (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535) throw fail("bad_target_port");
  if (!/^[A-Za-z0-9_.]{1,100}$/.test(String(t.dbname)) || !/^[A-Za-z0-9_.]{1,100}$/.test(String(t.user))) throw fail("bad_target_name");
  if (t.sslmode !== "verify-full") throw fail("bad_target_sslmode");
  if (String(t.host).startsWith("/")) throw fail("bad_target_host"); // a Unix socket has no TLS: verify-full needs a host name
  return `host=${t.host} port=${t.port} dbname=${t.dbname} user=${t.user} sslmode=verify-full sslrootcert=${checkCaFile(caFile)} connect_timeout=10`;
}

// pgpassFile: where the password is read from (default: libpq's ~/.pgpass via HOME). testOnlyEnv: extra variables
// for the offline stand-in psql ONLY; the start command never passes it.
// caFile: the CA certificate (default ~/.gv-bench/supabase-ca-wmnrbbhtbezrpcsxmzmx.crt).
export function psqlStore({ psqlPath = "psql", target = ISOLATED_TEST_TARGET, caFile = process.env.HOME ? join(process.env.HOME, ISOLATED_TEST_CA_FILE) : null, pgpassFile = null, expectUser = "gv_bench_runner", expectLabel = ISOLATED_TEST_LABEL, timeoutMs = 15000, testOnlyEnv = null } = {}) {
  const conn = conninfo(target, caFile);
  if (!/^[a-z_][a-z0-9_]*$/.test(expectUser)) throw fail("bad_expected_user");
  if (!/^[A-Za-z0-9=:._-]+$/.test(expectLabel || "")) throw fail("bad_expected_label");
  // psql gets a CLEAN environment built from scratch: nothing inherited (no PG* settings, no provider API keys,
  // no PGPASSWORD). Only PATH, and either PGPASSFILE or HOME so libpq can find the password file.
  const childEnv = { PATH: process.env.PATH || "/usr/bin:/bin" };
  if (pgpassFile) childEnv.PGPASSFILE = String(pgpassFile); else if (process.env.HOME) childEnv.HOME = process.env.HOME;
  if (testOnlyEnv) for (const [k, v] of Object.entries(testOnlyEnv)) if (/^FAKE_PSQL_[A-Z_]+$/.test(k)) childEnv[k] = String(v);
  // Values below are validated integers / allow-listed names before they are put into SQL, so nothing outside
  // the allow-list can reach the query text.
  // Checked in order, inside ONE query, before the meter function can be reached: who we are, then where we are.
  // A missing table or comment gives NULL, and NULL "is distinct from" the label, so it counts as the wrong database.
  const guarded = (fnCall) => `select case when session_user is distinct from '${expectUser}' then 'WRONG_IDENTITY' ` +
    `when obj_description(to_regclass('public.gv_bench_spend'), 'pg_class') is distinct from '${expectLabel}' then 'WRONG_DATABASE' ` +
    `else (${fnCall})::text end`;

  function run(sql) {
    return new Promise((resolve, reject) => {
      execFile(psqlPath, [conn, "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-c", sql],
        { env: childEnv, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true },
        (err, stdout) => {
          if (err) return reject(fail("meter_unavailable")); // stderr deliberately dropped: never logged or returned
          const lines = String(stdout).split("\n").map((s) => s.trim()).filter(Boolean);
          if (lines.length === 1 && lines[0] === "WRONG_IDENTITY") return reject(fail("wrong_identity"));
          if (lines.length === 1 && lines[0] === "WRONG_DATABASE") return reject(fail("wrong_database"));
          if (lines.length !== 1) return reject(fail("unexpected_result"));
          let v; try { v = JSON.parse(lines[0]); } catch { return reject(fail("unexpected_result")); }
          if (!v || typeof v !== "object" || Array.isArray(v) || typeof v.ok !== "boolean") return reject(fail("unexpected_result"));
          resolve(v);
        });
    });
  }

  return {
    async reserve(provider, amount) {
      if (!PROVIDERS.includes(provider)) return { ok: false, reason: "bad_provider" };
      if (!isId(amount)) return { ok: false, reason: "bad_amount" };
      const v = await run(guarded(`public.gv_bench_reserve('${provider}', ${amount})`));
      if (Object.keys(v).some((k) => !RESERVE_KEYS.has(k))) throw fail("unexpected_result");
      if (v.ok === true) { if (!isId(v.id) || "reason" in v) throw fail("unexpected_result"); return { ok: true, id: v.id }; }
      if (!REASONS.has(v.reason)) throw fail("unexpected_result");
      return { ok: false, reason: v.reason };
    },
    async settle(id, actual) {
      if (!isId(id)) return { ok: false, reason: "bad_reservation" };
      if (actual != null && !Number.isSafeInteger(actual)) return { ok: false, reason: "negative_cost" };
      const v = await run(guarded(`public.gv_bench_settle(${id}, ${actual == null ? "null" : actual})`));
      if (v.ok === true) {
        if (!isMicro(v.charged) || !isMicro(v.overage) || Object.keys(v).length !== 3) throw fail("unexpected_result");
        return { ok: true, charged: v.charged, overage: v.overage };
      }
      if (!REASONS.has(v.reason) || Object.keys(v).length !== 2) throw fail("unexpected_result");
      return { ok: false, reason: v.reason };
    },
  };
}
