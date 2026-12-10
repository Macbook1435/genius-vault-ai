// Connects the spending guard to the shared daily counter in the isolated TEST database (counter v2 section 4,
// option C). DRAFT for the combined approval package (2026-12-08); inactive unless every setting below exists.
//
// - Logs in ONLY as the restricted role gv_billable_counter, which can do nothing but run gv_take_billable /
//   gv_take_openai (no table access, 2 s statement timeout, connection limit 5).
// - Target is pinned in code to the isolated TEST project's session pooler; only the password comes from settings.
// - TLS: full certificate AND host name verification against Supabase's CA certificate (public), never weaker.
// - Any problem (no settings, no CA, cannot connect, slow, error) is a refusal: the guard sends nothing.
import { SUPABASE_TEST_CA_PEM } from "../_data/supabase-ca-wmnrbbhtbezrpcsxmzmx.js";

export const TEST_COUNTER_TARGET = Object.freeze({
  host: "aws-1-us-west-1.pooler.supabase.com",
  port: 5432,
  database: "postgres",
  user: "gv_billable_counter.wmnrbbhtbezrpcsxmzmx", // pooler user name = role + "." + project
});

function readCa(ca) {
  const pem = ca === undefined ? SUPABASE_TEST_CA_PEM : ca;
  if (typeof pem !== "string" || /PRIVATE KEY/.test(pem) || !/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/.test(pem)) return null;
  return pem;
}

// Returns a counter { take(kind) } or null (= no counter: every paid request refused).
// env.GV_SPEND_COUNTER_PASSWORD: the restricted login's password (set only on the test branch Preview).
export function counterFromEnv(env = process.env, { target = TEST_COUNTER_TARGET, ca = undefined, loadPg = () => import("pg") } = {}) {
  const password = env.GV_SPEND_COUNTER_PASSWORD;
  if (typeof password !== "string" || !password) return null;
  const pem = readCa(ca);
  if (!pem) return null;
  let pool = null;
  let poolPromise = null; // created ONCE even if several requests arrive together (found by test P3, 2026-12-08)
  const getPool = () => (poolPromise ||= (async () => {
    const { default: pg } = await loadPg();
    pool = new pg.Pool({
      host: target.host, port: target.port, database: target.database, user: target.user, password,
      ssl: { ca: pem, rejectUnauthorized: true, servername: target.host }, // verify-full: chain + host name
      // The login allows 5 connections in total (role connection limit), so each function instance holds at most ONE,
      // released after 1 s idle. More than 5 instances counting at the same moment -> refused (fail closed: paused).
      max: 1, idleTimeoutMillis: 1000, connectionTimeoutMillis: 2000, statement_timeout: 2000, query_timeout: 2500,
      application_name: "gv-spend-guard",
    });
    pool.on("error", () => {}); // an idle connection dropping must never crash the function
    return pool;
  })().catch((e) => { poolPromise = null; throw e; }));
  return {
    async close() { const p = poolPromise ? await poolPromise.catch(() => null) : null; poolPromise = null; pool = null; if (p) await p.end().catch(() => {}); },
    async take(kind) {
      const sql = kind === "openai" ? "select public.gv_take_openai() as r"
        : kind === "cardsight" || kind === "thecardapi" ? "select public.gv_take_billable($1) as r" : null;
      if (!sql) return { ok: false, reason: "bad_kind" };
      const p = await getPool();
      const out = await p.query(sql, kind === "openai" ? [] : [kind]);
      const r = out?.rows?.[0]?.r;
      return r && typeof r === "object" ? r : { ok: false, reason: "malformed" };
    },
    // Duplicate-scan claims (database/scan-claims.sql, PROPOSED 2026-12-09): same restricted login, same pool.
    // v2 (2026-12-10): owner token + lease. finish/release/renew send the token; the database changes the claim only
    // when it matches the current owner, and answers true/false.
    async claimScan(fp, allowRepeat, windowS, leaseS) {
      const p = await getPool();
      const out = await p.query("select public.gv_claim_scan($1, $2, $3, $4) as r", [fp, allowRepeat === true, windowS, leaseS]);
      const r = out?.rows?.[0]?.r;
      return r && typeof r === "object" ? r : { ok: false, reason: "malformed" };
    },
    async finishScan(fp, token, scanLogId) {
      const p = await getPool();
      const out = await p.query("select public.gv_finish_scan($1, $2::uuid, $3::uuid) as r", [fp, token, scanLogId || null]);
      return out?.rows?.[0]?.r === true;
    },
    async releaseScan(fp, token) {
      const p = await getPool();
      const out = await p.query("select public.gv_release_scan_claim($1, $2::uuid) as r", [fp, token]);
      return out?.rows?.[0]?.r === true;
    },
    async renewScan(fp, token, leaseS) {
      const p = await getPool();
      const out = await p.query("select public.gv_renew_scan_claim($1, $2::uuid, $3) as r", [fp, token, leaseS]);
      return out?.rows?.[0]?.r === true;
    },
  };
}
