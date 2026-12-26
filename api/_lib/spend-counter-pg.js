// Connects the spending guard to the shared daily counter in the isolated TEST database (counter v2 section 4,
// option C). DRAFT for the combined approval package (2026-12-08); inactive unless every setting below exists.
//
// - Logs in ONLY as the restricted role gv_billable_counter, which can do nothing but run gv_take_billable /
//   gv_take_openai (no table access, 2 s statement timeout, connection limit 5).
// - TEST target is pinned in code to the isolated TEST project's session pooler; only the password comes from settings.
//   (2026-12-13) A production target exists only when every production setting is present: counterTargetFromEnv.
// - TLS: full certificate AND host name verification against Supabase's CA certificate (public), never weaker.
// - Any problem (no settings, no CA, cannot connect, slow, error) is a refusal: the guard sends nothing.
import { SUPABASE_TEST_CA_PEM } from "../_data/supabase-ca-wmnrbbhtbezrpcsxmzmx.js";

export const TEST_COUNTER_TARGET = Object.freeze({
  host: "aws-1-us-west-1.pooler.supabase.com",
  port: 5432,
  database: "postgres",
  user: "gv_billable_counter.wmnrbbhtbezrpcsxmzmx", // pooler user name = role + "." + project
});

export const TEST_PROJECT_REF = "wmnrbbhtbezrpcsxmzmx";

// Which counter database to use (2026-12-13, production preparation, Gary-approved offline step 1).
// - Any environment other than "production" keeps the TEST target and TEST CA exactly as before.
// - "production" needs ALL of: GV_SPEND_COUNTER_PROJECT (the production project's 20-letter reference),
//   GV_SPEND_COUNTER_POOLER_HOST (its Supabase session pooler host) and GV_SPEND_COUNTER_CA_PEM (the public CA
//   certificate from that project's database settings). Missing, malformed, or the TEST project -> null = no counter,
//   so every paid request is refused (fail closed). Production can never be pointed at the TEST database, and a
//   production deployment (VERCEL_ENV=production) gets no counter at all unless GV_SPEND_ENVIRONMENT is "production";
//   and the production counter is used ONLY by a production deployment (any other VERCEL_ENV, or none, gets no counter).
// The database also answers with its own environment label, which the guard checks against GV_SPEND_ENVIRONMENT.
export function counterTargetFromEnv(env = process.env) {
  const which = typeof env.GV_SPEND_ENVIRONMENT === "string" ? env.GV_SPEND_ENVIRONMENT.trim() : "";
  // A production deployment (Vercel sets VERCEL_ENV) may only ever use the production counter.
  if (env.VERCEL_ENV === "production" && which !== "production") return null;
  if (which !== "production") return { target: TEST_COUNTER_TARGET, ca: undefined };
  // And the reverse (ChatGPT review 2026-12-13): only a production deployment may use the production counter. A TEST,
  // preview or local run with GV_SPEND_ENVIRONMENT=production gets no counter at all (every paid request refused).
  if (env.VERCEL_ENV !== "production") return null;
  const ref = typeof env.GV_SPEND_COUNTER_PROJECT === "string" ? env.GV_SPEND_COUNTER_PROJECT.trim() : "";
  const host = typeof env.GV_SPEND_COUNTER_POOLER_HOST === "string" ? env.GV_SPEND_COUNTER_POOLER_HOST.trim() : "";
  const pem = typeof env.GV_SPEND_COUNTER_CA_PEM === "string" ? env.GV_SPEND_COUNTER_CA_PEM.replace(/\\n/g, "\n") : "";
  if (!/^[a-z]{20}$/.test(ref) || ref === TEST_PROJECT_REF) return null;
  if (!/^aws-[0-9]+-[a-z]{2}-[a-z]+-[0-9]+\.pooler\.supabase\.com$/.test(host)) return null;
  if (!readCa(pem)) return null;
  return { target: Object.freeze({ host, port: 5432, database: "postgres", user: `gv_billable_counter.${ref}` }), ca: pem };
}

function readCa(ca) {
  const pem = ca === undefined ? SUPABASE_TEST_CA_PEM : ca;
  if (typeof pem !== "string" || /PRIVATE KEY/.test(pem) || !/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/.test(pem)) return null;
  return pem;
}

// Returns a counter { take(kind) } or null (= no counter: every paid request refused).
// env.GV_SPEND_COUNTER_PASSWORD: the restricted login's password (set only where a counter is approved).
// target/ca given explicitly (tests) are used as given; otherwise they come from counterTargetFromEnv(env).
// env.GV_OPENAI_USD_CAP === "on" (2026-12-17, offline): every OpenAI take goes through the daily DOLLAR cap
// (database/openai-usd-cap.sql) with the request's worst-case reservation; without a valid reservation it is refused.
// Any other value: unchanged behaviour (request limit only), EXCEPT on a production deployment, where the dollar cap is
// always on (2026-12-26): a missing setting can never mean "no dollar cap". Without the SQL every request is refused.
export function counterFromEnv(env = process.env, { target = undefined, ca = undefined, loadPg = () => import("pg") } = {}) {
  const usdCap = env.GV_OPENAI_USD_CAP === "on" || env.VERCEL_ENV === "production";
  const password = env.GV_SPEND_COUNTER_PASSWORD;
  if (typeof password !== "string" || !password) return null;
  if (target === undefined) {
    const chosen = counterTargetFromEnv(env);
    if (!chosen) return null;
    target = chosen.target;
    if (ca === undefined) ca = chosen.ca;
  }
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
    usdCap,
    async take(kind, opts = {}) {
      let sql, args;
      if (kind === "openai" && usdCap) {
        const m = opts?.reserveMicroUsd;
        if (!Number.isInteger(m) || m < 1 || m > 500000) return { ok: false, reason: "no_reservation" };
        sql = "select public.gv_take_openai_usd($1::bigint) as r"; args = [m];
      } else if (kind === "openai") { sql = "select public.gv_take_openai() as r"; args = []; }
      else if (kind === "cardsight" || kind === "thecardapi") { sql = "select public.gv_take_billable($1) as r"; args = [kind]; }
      else return { ok: false, reason: "bad_kind" };
      const p = await getPool();
      const out = await p.query(sql, args);
      const r = out?.rows?.[0]?.r;
      return r && typeof r === "object" ? r : { ok: false, reason: "malformed" };
    },
    async settleOpenaiUsd(reservation, actualMicroUsd) {
      if (!usdCap || !/^[0-9a-f-]{36}$/.test(String(reservation)) || !Number.isInteger(actualMicroUsd) || actualMicroUsd < 0) return false;
      const p = await getPool();
      const out = await p.query("select public.gv_settle_openai_usd($1::uuid, $2::bigint) as r", [reservation, actualMicroUsd]);
      return out?.rows?.[0]?.r === true;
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
