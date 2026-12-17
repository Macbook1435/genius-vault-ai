// The spending guard's database counter connector against a THROWAWAY local PostgreSQL (run via
// tests/db/run-spend-counter-pg-tests.sh): exact counter SQL, restricted login, TLS verify-full on loopback only.
// Skipped when not run by the wrapper.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { counterFromEnv } from "../api/_lib/spend-counter-pg.js";
import { createSpendGuard } from "../api/_lib/spend-guard.js";

const E = process.env;
const skip = !E.GV_COUNTER_PG_PORT && "run via tests/db/run-spend-counter-pg-tests.sh";
const pw = () => fs.readFileSync(E.GV_COUNTER_PW_FILE, "utf8");
const ca = () => fs.readFileSync(E.GV_COUNTER_CA_FILE, "utf8");
const LOCAL = () => ({ host: "localhost", port: Number(E.GV_COUNTER_PG_PORT), database: "postgres", user: "gv_billable_counter" });
// pg is installed under api/ (the app's package list), so resolve it from there.
const pgFromApi = createRequire(new URL("../api/package.json", import.meta.url))("pg");
const loadPg = async () => ({ default: pgFromApi });
const counter = (o = {}) => track(counterFromEnv({ GV_SPEND_COUNTER_PASSWORD: o.password ?? pw() }, { target: { ...LOCAL(), ...(o.target || {}) }, ca: o.ca ?? ca(), loadPg }));
function track(c) { if (c) opened.push(c); return c; }
const admin = (sql) => new Promise((res, rej) => execFile("psql", ["-h", E.GV_COUNTER_ADMIN_SOCKET, "-p", E.GV_COUNTER_PG_PORT, "-U", "postgres", "-d", "postgres", "-X", "-A", "-t", "-q", "-c", sql],
  { env: { PATH: E.PATH } }, (e, out, err) => (e ? rej(new Error(err)) : res(out.trim()))));
const reset = async (on = false) => { await admin("truncate gv_billable_daily, gv_openai_daily"); await admin(`update gv_billable_control set billable_enabled = ${on}, openai_enabled = ${on}`); };
const opened = [];
// every counter made in a test is closed afterwards (the login allows 5 connections)
test.afterEach(async () => {
  await Promise.all(opened.splice(0).map((c) => c.close()));
  for (let i = 0; i < 60; i++) { // wait until the server has really let go of the login's connections
    if ((await admin("select count(*) from pg_stat_activity where usename = 'gv_billable_counter'")) === "0") return;
    await new Promise((r) => setTimeout(r, 50));
  }
});
const guard = (c) => createSpendGuard({ counter: c, expectEnvironment: "isolated-test", caps: { "A:x": 1000 } });

test("P1. switches start OFF: the real counter answers 'disabled'; the guard refuses (nothing would be sent)", { skip }, async () => {
  await reset(false);
  const c = counter();
  assert.deepEqual(await c.take("cardsight"), { ok: false, reason: "disabled", environment: "isolated-test" });
  assert.deepEqual(await c.take("openai"), { ok: false, reason: "disabled", environment: "isolated-test" });
  assert.equal((await guard(c).take("openai", "A:x")).reason, "daily_counter_disabled");
});

test("P2. switches ON: one unit granted, answer names the isolated test environment; the guard allows", { skip }, async () => {
  await reset(true);
  const c = counter();
  assert.deepEqual(await c.take("cardsight"), { ok: true, reason: null, environment: "isolated-test" });
  assert.deepEqual(await guard(c).take("openai", "A:x"), { allowed: true, reason: null });
  assert.equal(await admin("select used || ',' || cardsight || ',' || thecardapi from gv_billable_daily"), "1,1,0");
  assert.equal(await admin("select used from gv_openai_daily"), "1");
});

test("P3. 30 simultaneous CardSight/TheCardAPI takes → exactly 20 granted (shared daily limit), the rest 'limit'", { skip }, async () => {
  await reset(true);
  const cs = Array.from({ length: 4 }, () => counter()); // four instances at once (the login allows 5 connections)
  const out = await Promise.all(Array.from({ length: 30 }, (_, i) => cs[i % 4].take(i % 3 ? "cardsight" : "thecardapi")));
  assert.equal(out.filter((r) => r.ok === true).length, 20);
  assert.ok(out.filter((r) => r.ok !== true).every((r) => r.reason === "limit"));
  assert.equal(await admin("select used, cardsight + thecardapi from gv_billable_daily"), "20|20");
});

test("P4. 70 simultaneous OpenAI takes → exactly 60 granted; OpenAI and CardSight limits are separate", { skip }, async () => {
  await reset(true);
  const cs = Array.from({ length: 4 }, () => counter());
  const out = await Promise.all(Array.from({ length: 70 }, (_, i) => cs[i % 4].take("openai")));
  assert.equal(out.filter((r) => r.ok === true).length, 60);
  assert.equal((await counter().take("cardsight")).ok, true, "CardSight still has its own units");
});

test("P5. kill switch turned OFF part-way: every later take is refused", { skip }, async () => {
  await reset(true);
  const c = counter();
  assert.equal((await c.take("openai")).ok, true);
  await admin("update gv_billable_control set billable_enabled = false, openai_enabled = false");
  assert.equal((await c.take("openai")).reason, "disabled");
  assert.equal((await guard(c).take("cardsight", "A:x")).reason, "daily_counter_disabled");
});

test("P6. wrong password, wrong CA, host-name mismatch, server down → errors → the guard refuses; nothing crashes", { skip }, async () => {
  await reset(true);
  for (const [label, c] of [
    ["wrong password", counter({ password: "not-the-password" })],
    ["wrong CA", counter({ ca: fs.readFileSync(E.GV_COUNTER_WRONG_CA_FILE, "utf8") })],
    ["host-name mismatch (127.0.0.1 is not on the certificate)", counter({ target: { host: "127.0.0.1" } })],
    ["nothing listening", counter({ target: { port: Number(E.GV_COUNTER_PG_PORT) === 65535 ? 65534 : Number(E.GV_COUNTER_PG_PORT) + 1 } })],
  ]) {
    assert.equal((await guard(c).take("openai", "A:x")).reason, "daily_counter_error", label);
  }
  assert.equal(await admin("select coalesce(sum(used), 0) from gv_openai_daily"), "0", "no unit was counted by a refused connection");
});

test("P7. missing settings → no counter at all (every paid request refused)", { skip }, () => {
  assert.equal(counterFromEnv({}, { ca: ca(), loadPg }), null, "no password setting");
  assert.equal(counterFromEnv({ GV_SPEND_COUNTER_PASSWORD: "x" }, { ca: "not a certificate", loadPg }), null, "bad CA");
  assert.equal(counterFromEnv({ GV_SPEND_COUNTER_PASSWORD: "x" }, { ca: ca() + "-----BEGIN PRIVATE KEY-----\nAA\n-----END PRIVATE KEY-----\n", loadPg }), null, "CA file with a key");
  // The real Supabase CA (Supabase Root 2021 CA, SHA-256 80:70:25:AD:...:E6:CA:FA) is now in api/_data: with the
  // password setting present a counter is built (it connects only when a paid request asks for a unit).
  assert.notEqual(counterFromEnv({ GV_SPEND_COUNTER_PASSWORD: "x" }, { loadPg }), null, "Supabase CA file in api/_data");
});

test("P8. the restricted login can only run the counter: reading or changing the tables is refused", { skip }, async () => {
  const pg = pgFromApi;
  const client = new pg.Client({ ...LOCAL(), password: pw(), ssl: { ca: ca(), rejectUnauthorized: true, servername: "localhost" } });
  await client.connect();
  try {
    for (const sql of ["select * from gv_billable_daily", "select * from gv_openai_daily", "update gv_billable_control set billable_enabled = true",
      "insert into gv_billable_daily (day) values (current_date + 1)"]) {
      await assert.rejects(client.query(sql), /permission denied/, sql);
    }
    assert.equal((await client.query("select current_setting('statement_timeout') as t")).rows[0].t, "2s");
  } finally { await client.end(); }
});

test("P9. a 6th simultaneous instance is refused by the login's connection limit → the guard refuses (fail closed)", { skip }, async () => {
  await reset(true);
  const { default: pg } = await loadPg();
  const held = [];
  try {
    for (let i = 0; i < 5; i++) { const cl = new pg.Client({ ...LOCAL(), password: pw(), ssl: { ca: ca(), rejectUnauthorized: true, servername: "localhost" } }); await cl.connect(); held.push(cl); }
    assert.equal((await guard(counter()).take("openai", "A:x")).reason, "daily_counter_error");
  } finally { await Promise.all(held.map((c) => c.end())); }
  assert.equal(await admin("select coalesce(sum(used), 0) from gv_openai_daily"), "0");
});


test("P10. many takes arriving together on one instance still use ONE connection", { skip }, async () => {
  await reset(true);
  const c = counter();
  const out = await Promise.all(Array.from({ length: 10 }, () => c.take("openai")));
  assert.ok(out.every((r) => r.ok === true));
  assert.equal(await admin("select count(*) from pg_stat_activity where usename = 'gv_billable_counter'"), "1");
});

test("P11. TEST-day cap: lowered to 9 → 15 simultaneous OpenAI takes give EXACTLY 9; table rule also holds; login rights unchanged", { skip }, async () => {
  await reset(true);
  await new Promise((res, rej) => execFile("psql", ["-h", E.GV_COUNTER_ADMIN_SOCKET, "-p", E.GV_COUNTER_PG_PORT, "-U", "postgres", "-d", "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", E.GV_COUNTER_CAP9_SQL],
    { env: { PATH: E.PATH } }, (e, o, err) => (e ? rej(new Error(err)) : res())));
  const cs = Array.from({ length: 3 }, () => counter());
  const out = await Promise.all(Array.from({ length: 15 }, (_, i) => cs[i % 3].take("openai")));
  assert.equal(out.filter((r) => r.ok === true).length, 9);
  assert.ok(out.filter((r) => r.ok !== true).every((r) => r.reason === "limit"));
  assert.equal(await admin("select used from gv_openai_daily"), "9");
  await assert.rejects(admin("update gv_openai_daily set used = 10"), /gv_openai_daily_used_check/, "the table itself refuses a 10th");
  assert.equal(await admin("select has_function_privilege('gv_billable_counter', 'public.gv_take_openai()', 'EXECUTE')::text || has_function_privilege('anon', 'public.gv_take_openai()', 'EXECUTE')::text"), "truefalse");
});

// ---------- Duplicate-scan claims through the real connector (database/scan-claims.sql, PROPOSED 2026-12-09) ----------
test("D1. claims through the restricted login over TLS (v2 tokens): one winner, duplicates refused, finish/release need the token", { skip }, async () => {
  await admin("truncate gv_scan_claims");
  const fp = "c".repeat(64);
  const a = counter(), b = counter(); // two "servers", each with its own pool
  const both = await Promise.all([a.claimScan(fp, false, 600, 120), b.claimScan(fp, false, 600, 120)]);
  assert.deepEqual(both.map((r) => r.ok).sort(), [false, true], JSON.stringify(both));
  assert.equal(both.find((r) => !r.ok).reason, "in_flight");
  const win = both.find((r) => r.ok); assert.match(win.token, /^[0-9a-f-]{36}$/);
  const other = "00000000-0000-4000-8000-000000000000";
  assert.equal(await b.finishScan(fp, other, null), false, "wrong token cannot finish");
  assert.equal(await b.releaseScan(fp, other), false, "wrong token cannot release");
  assert.equal(await b.renewScan(fp, other, 120), false, "wrong token cannot renew");
  assert.equal(await a.renewScan(fp, win.token, 120), true);
  assert.equal(await a.finishScan(fp, win.token, null), true);
  assert.equal((await b.claimScan(fp, false, 600, 120)).reason, "recent_duplicate");
  const again = await b.claimScan(fp, true, 600, 120);
  assert.equal(again.ok, true); assert.notEqual(again.token, win.token);
  assert.equal(await a.releaseScan(fp, win.token), false, "the first owner's token is dead");
  assert.equal(await b.releaseScan(fp, again.token), true);
  assert.equal(await admin(`select count(*) from gv_scan_claims where fingerprint = '${fp}'`), "0");
});
test("D3. expired lease taken over by another server: the old owner's finish/release/renew change nothing", { skip }, async () => {
  await admin("truncate gv_scan_claims");
  const fp = "d".repeat(64);
  const a = counter(), b = counter();
  const first = await a.claimScan(fp, false, 600, 120);
  await admin(`update gv_scan_claims set lease_until = now() - interval '1 second' where fingerprint = '${fp}'`);
  const second = await b.claimScan(fp, false, 600, 120);
  assert.equal(second.reason, "expired_lease_taken_over");
  assert.equal(await a.finishScan(fp, first.token, null), false);
  assert.equal(await a.releaseScan(fp, first.token), false);
  assert.equal(await a.renewScan(fp, first.token, 120), false);
  assert.equal(await admin(`select status || ':' || (owner_token = '${second.token}')::text from gv_scan_claims where fingerprint = '${fp}'`), "in_flight:true");
});
test("D4. expired lease, not replaced: the owner's finish and release over TLS change nothing", { skip }, async () => {
  await admin("truncate gv_scan_claims");
  const fp = "e".repeat(64);
  const a = counter();
  const first = await a.claimScan(fp, false, 600, 120);
  await admin(`update gv_scan_claims set lease_until = now() - interval '1 second' where fingerprint = '${fp}'`);
  assert.equal(await a.finishScan(fp, first.token, null), false);
  assert.equal(await a.releaseScan(fp, first.token), false);
  assert.equal(await admin(`select status || ':' || (owner_token = '${first.token}')::text from gv_scan_claims where fingerprint = '${fp}'`), "in_flight:true");
});
test("D2. the restricted login still cannot read or change the claims table directly", { skip }, async () => {
  const pgc = new pgFromApi.Client({ ...LOCAL(), password: pw(), ssl: { ca: ca(), rejectUnauthorized: true, servername: "localhost" } });
  await pgc.connect();
  try {
    await assert.rejects(pgc.query("select count(*) from gv_scan_claims"), /permission denied/);
    await assert.rejects(pgc.query("delete from gv_scan_claims"), /permission denied/);
  } finally { await pgc.end(); }
});
