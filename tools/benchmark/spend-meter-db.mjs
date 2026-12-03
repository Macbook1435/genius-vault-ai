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
// No secrets here. The connection comes from a psql service name (default "gv_bench", defined in
// ~/.pg_service.conf on Gary's Mac) and the password from ~/.pgpass (mode 600, outside the repository). This module
// never receives, passes, prints or logs a password: PGPASSWORD is removed from the child's environment, psql runs
// without a shell (no command line is ever built from strings), and error details from psql are discarded rather
// than returned or logged.
//
// Known limitation (same as the v1 plan, section 6): if a reserve times out AFTER the database granted it, the
// money stays reserved and the request is never sent (over-reserved = safe). If a settle times out, whether it
// was recorded is unknown, so the benchmark stops and the ledger is reconciled by hand before anything resumes.
import { execFile } from "node:child_process";
import { PROVIDERS } from "./prices.mjs";

const RESERVE_KEYS = new Set(["ok", "id", "reason"]);
const REASONS = new Set(["disabled", "cap", "bad_provider", "bad_amount", "not_configured", "negative_cost",
  "unknown_reservation", "already_settled", "bad_reservation"]);
const isId = (v) => Number.isSafeInteger(v) && v > 0;
const isMicro = (v) => Number.isSafeInteger(v) && v >= 0;
const fail = (code) => Object.assign(new Error(code), { code });

export const ISOLATED_TEST_LABEL = "gv-environment=isolated-test:wmnrbbhtbezrpcsxmzmx";

export function psqlStore({ psqlPath = "psql", service = "gv_bench", expectUser = "gv_bench_runner", expectLabel = ISOLATED_TEST_LABEL, timeoutMs = 15000, env = process.env } = {}) {
  if (!/^[A-Za-z0-9_]+$/.test(service)) throw fail("bad_service");
  if (!/^[a-z_][a-z0-9_]*$/.test(expectUser)) throw fail("bad_expected_user");
  if (!/^[A-Za-z0-9=:._-]+$/.test(expectLabel || "")) throw fail("bad_expected_label");
  const childEnv = { ...env };
  delete childEnv.PGPASSWORD; // the password may only come from ~/.pgpass, never from the environment
  // Values below are validated integers / allow-listed names before they are put into SQL, so nothing outside
  // the allow-list can reach the query text.
  // Checked in order, inside ONE query, before the meter function can be reached: who we are, then where we are.
  // A missing table or comment gives NULL, and NULL "is distinct from" the label, so it counts as the wrong database.
  const guarded = (fnCall) => `select case when session_user is distinct from '${expectUser}' then 'WRONG_IDENTITY' ` +
    `when obj_description(to_regclass('public.gv_bench_spend'), 'pg_class') is distinct from '${expectLabel}' then 'WRONG_DATABASE' ` +
    `else (${fnCall})::text end`;

  function run(sql) {
    return new Promise((resolve, reject) => {
      execFile(psqlPath, [`service=${service}`, "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-c", sql],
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
