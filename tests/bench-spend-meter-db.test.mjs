// Database store for the benchmark spend meter (tools/benchmark/spend-meter-db.mjs). Offline only.
// Part A runs everywhere: a stand-in psql (tests/helpers/fake-psql.mjs) proves every doubtful answer fails closed
// and the whole benchmark stops. Part B runs only through tests/db/run-bench-spend-db-store-tests.sh, which
// starts a throwaway local PostgreSQL with the real meter (v1 + v2) and a restricted login whose password is read
// only from a temporary .pgpass file. No network, no keys, no real AI: providers are simulated.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { psqlStore, checkCaFile, ISOLATED_TEST_LABEL, ISOLATED_TEST_TARGET, ISOLATED_TEST_CA_FILE } from "../tools/benchmark/spend-meter-db.mjs";
import { createSpendMeter, memoryStore } from "../tools/benchmark/spend-meter.mjs";
import { runBenchmark } from "../tools/benchmark/run.mjs";
import { MODELS } from "../tools/benchmark/prices.mjs";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "helpers", "fake-psql.mjs");
// Public test-only CA certificate (no private key exists for it): lets Part A build the real verify-full connection string.
const TEST_CA = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "test-only-ca.crt");
const fakeStore = (mode, opts = {}) => psqlStore({ psqlPath: FAKE, caFile: TEST_CA, testOnlyEnv: { FAKE_PSQL_MODE: mode, ...(opts.env || {}) }, timeoutMs: opts.timeoutMs ?? 5000 });

const realistic = (p, req) => ({ inputTokens: Math.ceil(req.photos.length * MODELS[req.model].imageMax * 0.5 + req.task.length / 4), outputTokens: Math.ceil(req.maxOutputTokens * 0.7) });
function fakeProviders(usageFor = realistic) {
  const sent = { openai: 0, google: 0, anthropic: 0 };
  const make = (p) => async (req) => { sent[p]++; return { answer: { ok: true, card: req.card }, usage: usageFor(p, req) }; };
  return { sent, providers: { openai: make("openai"), google: make("google"), anthropic: make("anthropic") } };
}
const call = (model, over = {}) => ({ name: "identification", model, images: 2, prompt: "x".repeat(2000), maxOutputTokens: 1200, reasoningAllowance: 1000, ...over });
const cards = (n) => Array.from({ length: n }, (_, i) => ({ id: `card-${i + 1}`, photos: ["front", "back"] }));
const twoArms = [{ id: "A1", calls: [call("gpt-6-luna")] }, { id: "A3", calls: [call("gemini-3.8-flash")] }];

// ---------------- Part A: stand-in psql (runs everywhere, including CI) ----------------
test("A1. normal answers are passed through: refusal, grant, settlement", async () => {
  assert.deepEqual(await fakeStore("disabled").reserve("openai", 100), { ok: false, reason: "disabled" });
  assert.deepEqual(await fakeStore("granted").reserve("openai", 100), { ok: true, id: 7 });
  assert.deepEqual(await fakeStore("settled").settle(7, 1200), { ok: true, charged: 1200, overage: 0 });
});

test("A2. every malformed or unexpected answer is refused as unexpected_result (never treated as a grant)", async () => {
  const reserveModes = ["empty", "two_lines", "not_json", "array", "null_line", "no_ok", "ok_as_string", "id_zero", "id_fraction", "id_string", "extra_key", "odd_reason", "notice_noise"];
  for (const mode of reserveModes) {
    const meter = createSpendMeter(fakeStore(mode));
    assert.deepEqual(await meter.reserve("openai", 100), { ok: false, reason: "unexpected_result" }, mode);
  }
  for (const mode of ["negative_charge", "missing_overage", "granted", "two_lines", "not_json"]) {
    const meter = createSpendMeter(fakeStore(mode));
    assert.deepEqual(await meter.settle({ id: 7 }, 100), { ok: false, reason: "unexpected_result" }, mode);
  }
});

test("A3. cannot connect, psql missing, or timeout → meter_unavailable; error text from psql is never returned", async () => {
  for (const meter of [createSpendMeter(fakeStore("connect_fail")), createSpendMeter(psqlStore({ caFile: TEST_CA, psqlPath: "/nonexistent/psql", testOnlyEnv: { FAKE_PSQL_MODE: "disabled" } }))]) {
    const r = await meter.reserve("openai", 100);
    assert.deepEqual(r, { ok: false, reason: "meter_unavailable" });
    assert.ok(!JSON.stringify(r).includes("password"));
  }
  const t0 = Date.now();
  assert.deepEqual(await createSpendMeter(fakeStore("hang", { timeoutMs: 300 })).reserve("openai", 100), { ok: false, reason: "meter_unavailable" });
  assert.ok(Date.now() - t0 < 5000, "timeout is enforced");
});

test("A4. signed in as the wrong role → wrong_identity (the SQL never reaches the meter function)", async () => {
  assert.deepEqual(await createSpendMeter(fakeStore("wrong_identity")).reserve("openai", 100), { ok: false, reason: "wrong_identity" });
});

test("A4b. label missing, wrong or unreadable → wrong_database; the whole benchmark stops with nothing sent", async () => {
  assert.deepEqual(await createSpendMeter(fakeStore("wrong_database")).reserve("openai", 100), { ok: false, reason: "wrong_database" });
  assert.deepEqual(await createSpendMeter(fakeStore("wrong_database")).settle({ id: 7 }, 100), { ok: false, reason: "wrong_database" });
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(3), arms: twoArms, providers: fake.providers, meter: createSpendMeter(fakeStore("wrong_database")) });
  assert.deepEqual(fake.sent, { openai: 0, google: 0, anthropic: 0 });
  assert.deepEqual(out.incomplete, { A1: "wrong_database", A3: "wrong_database" });
  assert.equal(out.halted, "wrong_database");
});

test("A4c. every meter query checks login AND database label before the meter can be reached; label can't be injected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gvfake-")); const log = join(dir, "log"); writeFileSync(log, "");
  await fakeStore("disabled", { env: { FAKE_PSQL_LOG: log } }).reserve("openai", 100);
  await fakeStore("settled", { env: { FAKE_PSQL_LOG: log } }).settle(7, 100);
  const sqls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l).argv.at(-1));
  for (const sql of sqls) {
    const iWho = sql.indexOf("WRONG_IDENTITY"), iWhere = sql.indexOf("WRONG_DATABASE"), iMeter = sql.search(/gv_bench_(reserve|settle)\(/);
    assert.ok(iWho > 0 && iWhere > iWho && iMeter > iWhere, "order: who, then where, then the meter: " + sql);
    assert.ok(sql.includes(`obj_description(to_regclass('public.gv_bench_spend'), 'pg_class') is distinct from '${ISOLATED_TEST_LABEL}'`));
  }
  assert.equal(ISOLATED_TEST_LABEL, "gv-environment=isolated-test:wmnrbbhtbezrpcsxmzmx");
  assert.throws(() => psqlStore({ caFile: TEST_CA, expectLabel: "x' or '1'='1" }), /bad_expected_label/);
  assert.throws(() => psqlStore({ caFile: TEST_CA, expectLabel: "" }), /bad_expected_label/);
});

test("A5. bad inputs are refused before psql is ever started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gvfake-")); const log = join(dir, "log"); writeFileSync(log, "");
  const store = fakeStore("granted", { env: { FAKE_PSQL_LOG: log } });
  assert.deepEqual(await store.reserve("openai'); drop table x; --", 100), { ok: false, reason: "bad_provider" });
  assert.deepEqual(await store.reserve("openai", "100; select 1"), { ok: false, reason: "bad_amount" });
  assert.deepEqual(await store.reserve("openai", 1.5), { ok: false, reason: "bad_amount" });
  assert.deepEqual(await store.settle("1 or 1=1", 5), { ok: false, reason: "bad_reservation" });
  assert.deepEqual(await store.settle(1, "5; drop"), { ok: false, reason: "negative_cost" });
  assert.equal(readFileSync(log, "utf8"), "", "psql was not started for any bad input");
  for (const [over, code] of [[{ host: "evil host=other" }, /bad_target_host/], [{ user: "x' or '1" }, /bad_target_name/], [{ port: 0 }, /bad_target_port/], [{ sslmode: "allow" }, /bad_target_sslmode/], [{ sslmode: "require" }, /bad_target_sslmode/], [{ sslmode: "verify-ca" }, /bad_target_sslmode/], [{ sslmode: "disable" }, /bad_target_sslmode/], [{ host: "/tmp/socket-dir" }, /bad_target_host/]]) {
    assert.throws(() => psqlStore({ caFile: TEST_CA, target: { ...ISOLATED_TEST_TARGET, ...over } }), code);
  }
  assert.throws(() => psqlStore({ caFile: TEST_CA, expectUser: "x' or '1'='1" }), /bad_expected_user/);
});

test("A6. psql gets a CLEAN environment: no inherited PG* setting, no provider key, no PGPASSWORD; target fixed in code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gvfake-")); const log = join(dir, "log"); writeFileSync(log, "");
  const hostile = { PGPASSWORD: "hunter2-should-not-pass", PGHOSTADDR: "203.0.113.9", PGHOST: "evil.example", PGSERVICE: "evil", PGSERVICEFILE: "/tmp/evil", PGOPTIONS: "-c search_path=evil", PGPORT: "1", GV_BENCH_OPENAI_KEY: "test-openai-key-SHOULD-NOT-PASS" };
  const saved = Object.fromEntries(Object.keys(hostile).map((k) => [k, process.env[k]]));
  Object.assign(process.env, hostile);
  try { await psqlStore({ psqlPath: FAKE, caFile: TEST_CA, testOnlyEnv: { FAKE_PSQL_MODE: "disabled", FAKE_PSQL_LOG: log } }).reserve("openai", 100); }
  finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const rec = JSON.parse(readFileSync(log, "utf8").trim());
  assert.equal(rec.pgpassword, false);
  for (const k of rec.envKeys) assert.ok(["PATH", "HOME", "PGPASSFILE", "FAKE_PSQL_MODE", "FAKE_PSQL_LOG"].includes(k), `inherited: ${k}`);
  assert.ok(!JSON.stringify(rec).includes("hunter2") && !JSON.stringify(rec).includes("SHOULD-NOT-PASS") && !JSON.stringify(rec).includes("evil"));
  assert.equal(rec.argv[0], `host=aws-1-us-west-1.pooler.supabase.com port=5432 dbname=postgres user=gv_bench_runner.wmnrbbhtbezrpcsxmzmx sslmode=verify-full sslrootcert=${TEST_CA} connect_timeout=10`);
  assert.ok(rec.argv.every((a) => !/password/i.test(a)));
});

test("A9. TLS: the CA file must be a real certificate at an absolute path; anything else is refused before psql starts", () => {
  const dir = mkdtempSync(join(tmpdir(), "gvca-"));
  const write = (name, text) => { const f = join(dir, name); writeFileSync(f, text); return f; };
  const pem = readFileSync(TEST_CA, "utf8");
  for (const [caFile, code] of [
    [null, /bad_ca_file_path/], ["system", /bad_ca_file_path/], ["relative/ca.crt", /bad_ca_file_path/],
    [`${dir}/../x.crt`, /bad_ca_file_path/], [`${dir}/ca file.crt`, /bad_ca_file_path/], [`${dir}/ca.crt sslmode=disable`, /bad_ca_file_path/],
    [join(dir, "missing.crt"), /ca_file_missing/], [dir, /ca_file_not_a_certificate/],
    [write("empty.crt", ""), /ca_file_not_a_certificate/], [write("junk.crt", "hello"), /ca_file_not_a_certificate/],
    [write("withkey.crt", pem + "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n"), /ca_file_has_private_key/],
  ]) assert.throws(() => psqlStore({ caFile }), code, String(caFile));
  assert.equal(checkCaFile(TEST_CA), TEST_CA);
});

test("A10. TLS: by default the CA comes from ~/.gv-bench/supabase-ca-<test project>.crt; without it, nothing can start", async () => {
  const home = mkdtempSync(join(tmpdir(), "gvhome-")); const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.throws(() => psqlStore({ psqlPath: FAKE }), /ca_file_missing/, "no CA installed -> refused");
    mkdirSync(join(home, ".gv-bench")); copyFileSync(TEST_CA, join(home, ISOLATED_TEST_CA_FILE));
    const log = join(home, "log"); writeFileSync(log, "");
    await psqlStore({ psqlPath: FAKE, testOnlyEnv: { FAKE_PSQL_MODE: "disabled", FAKE_PSQL_LOG: log } }).reserve("openai", 100);
    assert.match(JSON.parse(readFileSync(log, "utf8").trim()).argv[0], new RegExp(`sslmode=verify-full sslrootcert=${home}/\\.gv-bench/supabase-ca-wmnrbbhtbezrpcsxmzmx\\.crt `));
  } finally { process.env.HOME = saved; }
});

test("A7. any meter fault stops the WHOLE benchmark (every arm), with zero requests sent", async () => {
  for (const mode of ["connect_fail", "wrong_identity", "wrong_database", "not_json"]) {
    const fake = fakeProviders();
    const out = await runBenchmark({ cards: cards(3), arms: twoArms, providers: fake.providers, meter: createSpendMeter(fakeStore(mode)) });
    assert.deepEqual(fake.sent, { openai: 0, google: 0, anthropic: 0 }, mode);
    const want = { connect_fail: "meter_unavailable", wrong_identity: "wrong_identity", wrong_database: "wrong_database", not_json: "unexpected_result" }[mode];
    assert.deepEqual(out.incomplete, { A1: want, A3: want }, mode);
    assert.equal(out.halted, want);
  }
});

test("A8. a settlement that fails or looks wrong stops the WHOLE benchmark after that one request", async () => {
  const mem = memoryStore({ caps: { openai: 3e6, google: 2e6, anthropic: 4e6, total: 15e6 }, enabled: { openai: true, google: true, anthropic: true, total: true } });
  const meter = createSpendMeter({ reserve: mem.reserve, settle: fakeStore("not_json").settle });
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(4), arms: twoArms, providers: fake.providers, meter });
  assert.equal(fake.sent.openai + fake.sent.google, 1);
  assert.deepEqual(out.incomplete, { A1: "settle_unexpected_result", A3: "settle_unexpected_result" });
});

// ---------------- Part B: real throwaway PostgreSQL (only via the wrapper script) ----------------
const SERVICEFILE = process.env.GV_BENCH_PGSERVICEFILE;
const skip = SERVICEFILE ? false : "run tests/db/run-bench-spend-db-store-tests.sh for the real-PostgreSQL part";
const dbEnv = (passfile = process.env.GV_BENCH_PGPASSFILE, extra = {}) => ({ PATH: process.env.PATH, PGSERVICEFILE: SERVICEFILE, PGPASSFILE: passfile, ...extra });
// The same TLS rules as the real runner: verify-full against the throwaway CA, host name "localhost" (loopback).
const LOCAL = () => ({ host: "localhost", port: Number(process.env.GV_BENCH_PG_PORT), dbname: "postgres", user: "gv_bench_runner", sslmode: "verify-full" });
const realStore = (opts = {}) => psqlStore({ target: { ...LOCAL(), ...(opts.target || {}) }, caFile: opts.caFile ?? process.env.GV_BENCH_CA_FILE, pgpassFile: opts.pgpassFile ?? process.env.GV_BENCH_PGPASSFILE });
const admin = (sql) => new Promise((res, rej) => execFile("psql", ["service=gv_bench_admin", "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-c", sql], { env: dbEnv() }, (e, out) => (e ? rej(e) : res(out.trim()))));
const books = async () => JSON.parse(await admin("select json_object_agg(provider, json_build_object('spent', spent_micro, 'reserved', reserved_micro, 'overage', overage_micro, 'enabled', enabled)) from gv_bench_spend"));
const ledger = async () => JSON.parse(await admin("select json_build_object('n', count(*), 'open', count(*) filter (where settled_at is null), 'charged', coalesce(sum(charged), 0)) from gv_bench_reservations"));
const reset = async (caps = {}) => {
  await admin("update gv_bench_spend set spent_micro = 0, reserved_micro = 0, overage_micro = 0, enabled = false");
  for (const [p, c] of Object.entries(caps)) await admin(`update gv_bench_spend set cap_micro = ${c} where provider = '${p}'`);
};
const PHASE1 = { openai: 3000000, google: 2000000, anthropic: 4000000, total: 15000000 };

test("B1. switches OFF (as applied): every reservation is refused by the real database and nothing changes", { skip }, async () => {
  await reset(PHASE1);
  const meter = createSpendMeter(realStore());
  for (const p of ["openai", "google", "anthropic"]) assert.deepEqual(await meter.reserve(p, 1), { ok: false, reason: "disabled" });
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(3), arms: twoArms, providers: fake.providers, meter });
  assert.deepEqual(fake.sent, { openai: 0, google: 0, anthropic: 0 });
  assert.deepEqual(out.incomplete, { A1: "disabled", A3: "disabled" });
  assert.equal(out.halted, null, "a normal refusal is not a meter fault");
  const b = await books();
  for (const p of Object.keys(b)) assert.deepEqual([b[p].spent, b[p].reserved, b[p].enabled], [0, 0, false]);
});

test("B2. full run through the real meter: books, ledger and log agree to the micro-dollar; nothing left reserved", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const before = await ledger();
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(5), arms: twoArms, providers: fake.providers, meter: createSpendMeter(realStore()) });
  assert.deepEqual(out.incomplete, {});
  assert.equal(fake.sent.openai, 5); assert.equal(fake.sent.google, 5);
  const b = await books(); const l = await ledger();
  const logged = (prov) => out.log.filter((e) => e.sent && MODELS[e.model].provider === prov).reduce((s, e) => s + e.charged, 0);
  assert.equal(b.openai.spent, logged("openai")); assert.equal(b.google.spent, logged("google"));
  assert.equal(b.total.spent, logged("openai") + logged("google"));
  assert.equal(l.charged - before.charged, b.total.spent);
  assert.equal(l.n - before.n, 10); assert.equal(l.open, 0);
  for (const p of Object.keys(b)) assert.equal(b[p].reserved, 0);
});

test("B3. caps enforced by the real database: requests stop at the cap and are never sent", { skip }, async () => {
  await reset({ ...PHASE1, google: 1000 }); await admin("update gv_bench_spend set enabled = true");
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(3), arms: twoArms, providers: fake.providers, meter: createSpendMeter(realStore()) });
  assert.equal(fake.sent.google, 0); assert.equal(out.incomplete.A3, "cap");
  assert.equal(fake.sent.openai, 3, "the other provider is unaffected");
  const b = await books(); assert.ok(b.google.spent + b.google.reserved <= 1000);
});

test("B4. overage: charged in full by the database, every switch goes OFF, and the run stops", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const huge = () => ({ inputTokens: 10_000_000, outputTokens: 10_000_000 });
  const fake = fakeProviders(huge);
  const out = await runBenchmark({ cards: cards(3), arms: [{ id: "A1", calls: [call("gpt-6-luna")] }, { id: "A3", calls: [call("gemini-3.8-flash")] }], providers: fake.providers, meter: createSpendMeter(realStore()) });
  const b = await books();
  assert.ok(b.openai.overage > 0); assert.equal(b.openai.spent, out.log.find((e) => e.sent).charged);
  for (const p of Object.keys(b)) assert.equal(b[p].enabled, false, `${p} switched off`);
  assert.equal(fake.sent.openai + fake.sent.google, 1, "nothing else sent after the overage");
});

test("B5. negative cost, unknown and duplicate settlements are refused by the database; books unchanged", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const meter = createSpendMeter(realStore());
  const r = await meter.reserve("anthropic", 50000); assert.equal(r.ok, true);
  assert.deepEqual(await meter.settle(r, -5), { ok: false, reason: "negative_cost" });
  assert.deepEqual(await meter.settle({ id: 999999999 }, 10), { ok: false, reason: "unknown_reservation" });
  assert.deepEqual(await meter.settle(r, 20000), { ok: true, charged: 20000, overage: 0 });
  assert.deepEqual(await meter.settle(r, 0), { ok: false, reason: "already_settled" });
  const b = await books(); assert.deepEqual([b.anthropic.spent, b.anthropic.reserved], [20000, 0]);
});

test("B6. 20 simultaneous reservations near the cap through separate psql connections never exceed it", { skip }, async () => {
  await reset({ ...PHASE1, google: 1_000_000 }); await admin("update gv_bench_spend set enabled = true");
  const meter = createSpendMeter(realStore());
  const rs = await Promise.all(Array.from({ length: 20 }, () => meter.reserve("google", 70_000)));
  assert.equal(rs.filter((r) => r.ok).length, 14); // 14 × 70,000 = 980,000 ≤ 1,000,000 < 15 × 70,000
  assert.ok(rs.filter((r) => !r.ok).every((r) => r.reason === "cap"));
  const b = await books(); assert.equal(b.google.reserved, 980_000);
  for (const r of rs.filter((x) => x.ok)) assert.equal((await meter.settle(r, null)).ok, true);
});

test("B7. connected as the ADMIN role: refused as wrong_identity and the meter function is never called", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const before = await ledger();
  const meter = createSpendMeter(realStore({ target: { user: "postgres" } }));
  assert.deepEqual(await meter.reserve("openai", 100), { ok: false, reason: "wrong_identity" });
  assert.deepEqual((await ledger()).n, before.n, "no reservation was created");
  assert.equal((await books()).openai.reserved, 0);
});

test("B8. password only from .pgpass: wrong .pgpass or a PGPASSWORD in the environment cannot sign in → meter_unavailable", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const wrong = createSpendMeter(realStore({ pgpassFile: process.env.GV_BENCH_PGPASSFILE_WRONG }));
  assert.deepEqual(await wrong.reserve("openai", 100), { ok: false, reason: "meter_unavailable" });
  process.env.PGPASSWORD = process.env.GV_BENCH_TEST_PASSWORD_FOR_LEAK_CHECK;
  try {
    const viaEnv = createSpendMeter(realStore({ pgpassFile: "/nonexistent/pgpass" }));
    assert.deepEqual(await viaEnv.reserve("openai", 100), { ok: false, reason: "meter_unavailable" }, "PGPASSWORD is not inherited, so even the right password in the environment is not used");
  } finally { delete process.env.PGPASSWORD; }
  assert.equal((await books()).openai.reserved, 0);
});

test("B9. database goes away in the middle of a run → whole benchmark stops; nothing sent after; books consistent", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const good = realStore(); const gone = realStore({ target: { port: Number(process.env.GV_BENCH_PG_PORT) === 65535 ? 65534 : Number(process.env.GV_BENCH_PG_PORT) + 1 } });
  let calls = 0;
  const flaky = { reserve: (p, a) => (++calls > 3 ? gone : good).reserve(p, a), settle: (id, a) => (calls > 3 ? gone : good).settle(id, a) };
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(5), arms: twoArms, providers: fake.providers, meter: createSpendMeter(flaky) });
  assert.equal(out.halted, "meter_unavailable");
  assert.deepEqual(out.incomplete, { A1: "meter_unavailable", A3: "meter_unavailable" });
  assert.equal(fake.sent.openai + fake.sent.google, 3);
  const b = await books(); const l = await ledger();
  assert.equal(b.total.reserved, 0); assert.equal(l.open, 0);
});

const runnerSql = (sql) => new Promise((res) => execFile("psql", ["service=gv_bench", "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-c", sql], { env: dbEnv() }, (e, out, err) => res(e ? `ERROR: ${err}` : out.trim())));
const setLabel = (text) => admin(text == null ? "comment on table public.gv_bench_spend is null" : `comment on table public.gv_bench_spend is '${text}'`);

test("B11. label MISSING, WRONG or for another project: refused as wrong_database, meter never called, nothing sent", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  try {
    for (const label of [null, "gv-environment=production", "gv-environment=isolated-test:aaaaaaaaaaaaaaaaaaaa", ISOLATED_TEST_LABEL + " "]) {
      await setLabel(label);
      const before = await ledger();
      const fake = fakeProviders();
      const out = await runBenchmark({ cards: cards(3), arms: twoArms, providers: fake.providers, meter: createSpendMeter(realStore()) });
      assert.equal(out.halted, "wrong_database", String(label));
      assert.deepEqual(fake.sent, { openai: 0, google: 0, anthropic: 0 }, String(label));
      assert.equal((await ledger()).n, before.n, "no reservation created: " + label);
      assert.equal((await books()).total.reserved, 0);
    }
  } finally { await setLabel(ISOLATED_TEST_LABEL); }
});

test("B12. label UNREADABLE (meter table gone from this database) → the run stops before any request", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  await admin("alter table public.gv_bench_spend rename to gv_bench_spend_hidden");
  try {
    const fake = fakeProviders();
    const out = await runBenchmark({ cards: cards(2), arms: twoArms, providers: fake.providers, meter: createSpendMeter(realStore()) });
    assert.ok(["wrong_database", "meter_unavailable"].includes(out.halted), out.halted);
    assert.deepEqual(fake.sent, { openai: 0, google: 0, anthropic: 0 });
  } finally { await admin("alter table public.gv_bench_spend_hidden rename to gv_bench_spend"); }
  assert.equal(await admin("select obj_description('public.gv_bench_spend'::regclass, 'pg_class')"), ISOLATED_TEST_LABEL);
});

test("B13. the restricted login cannot change, remove or fake the label", { skip }, async () => {
  for (const sql of [`comment on table public.gv_bench_spend is 'gv-environment=fake'`, "comment on table public.gv_bench_spend is null"]) {
    assert.match(await runnerSql(sql), /must be owner|permission denied/, sql);
  }
  assert.equal(await admin("select obj_description('public.gv_bench_spend'::regclass, 'pg_class')"), ISOLATED_TEST_LABEL, "label unchanged");
  // Spoof attempt in ONE runner session: hide the real label (as admin, beforehand) and put the right label on a
  // same-named TEMPORARY table. The guard looks up public.gv_bench_spend by schema, so the fake is ignored.
  await setLabel(null);
  try {
    const guard = `select case when obj_description(to_regclass('public.gv_bench_spend'), 'pg_class') is distinct from '${ISOLATED_TEST_LABEL}' then 'WRONG_DATABASE' else 'ACCEPTED' end`;
    const r = await runnerSql(`create temp table gv_bench_spend(x int); comment on table gv_bench_spend is '${ISOLATED_TEST_LABEL}'; ${guard}`);
    assert.ok(/WRONG_DATABASE/.test(r) || /permission denied/.test(r), r);
    assert.doesNotMatch(r, /ACCEPTED/);
  } finally { await setLabel(ISOLATED_TEST_LABEL); }
});

test("B14. with the correct label everything works as before (and gvcheck's label query returns it to the runner)", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  assert.equal(await runnerSql("select obj_description(to_regclass('public.gv_bench_spend'), 'pg_class')"), ISOLATED_TEST_LABEL);
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(2), arms: twoArms, providers: fake.providers, meter: createSpendMeter(realStore()) });
  assert.deepEqual(out.incomplete, {}); assert.equal(fake.sent.openai + fake.sent.google, 4);
});

test("B15. hostile inherited settings (PGHOSTADDR, PGHOST, PGPORT, PGSERVICE, PGOPTIONS) cannot redirect the store", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const hostile = { PGHOSTADDR: "203.0.113.9", PGHOST: "evil.example", PGPORT: "1", PGSERVICE: "nowhere", PGSERVICEFILE: "/nonexistent", PGOPTIONS: "-c search_path=evil", PGDATABASE: "evil", PGUSER: "postgres" };
  const saved = Object.fromEntries(Object.keys(hostile).map((k) => [k, process.env[k]]));
  Object.assign(process.env, hostile);
  try {
    const r = await createSpendMeter(realStore()).reserve("openai", 1000);
    assert.equal(r.ok, true, "still reached the intended database as the restricted login");
    assert.equal((await createSpendMeter(realStore()).settle(r, 0)).ok, true);
  } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await reset(PHASE1);
});

test("B16. TLS: a server certificate from the WRONG CA is refused (meter_unavailable); the run stops, nothing sent or reserved", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const before = await ledger();
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(2), arms: twoArms, providers: fake.providers, meter: createSpendMeter(realStore({ caFile: process.env.GV_BENCH_WRONG_CA_FILE })) });
  assert.equal(out.halted, "meter_unavailable"); assert.equal(fake.sent.openai + fake.sent.google, 0);
  assert.equal((await ledger()).n, before.n); assert.equal((await books()).total.reserved, 0);
});

test("B17. TLS: HOSTNAME mismatch is refused even with the right CA (127.0.0.1 is not the name on the certificate)", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const before = await ledger();
  assert.deepEqual(await createSpendMeter(realStore({ target: { host: "127.0.0.1" } })).reserve("openai", 100), { ok: false, reason: "meter_unavailable" });
  assert.equal((await ledger()).n, before.n);
});

test("B18. TLS: the restricted login cannot connect WITHOUT TLS at all (the server has no plain-text entry for it)", { skip }, async () => {
  const r = await new Promise((res) => execFile("psql", [`host=localhost port=${process.env.GV_BENCH_PG_PORT} dbname=postgres user=gv_bench_runner sslmode=disable connect_timeout=5`, "-X", "-A", "-t", "-c", "select 1"],
    { env: { PATH: process.env.PATH, PGPASSFILE: process.env.GV_BENCH_PGPASSFILE } }, (e, out, err) => res(e ? `ERROR: ${err}` : out.trim())));
  assert.match(r, /ERROR: .*(no pg_hba\.conf entry|SSL off)/s); assert.doesNotMatch(r, /^1$/m);
});

test("B10. the test password never appears in results, logs or the database server log", { skip }, async () => {
  await reset(PHASE1); await admin("update gv_bench_spend set enabled = true");
  const pw = process.env.GV_BENCH_TEST_PASSWORD_FOR_LEAK_CHECK; assert.ok(pw && pw.length >= 20);
  const fake = fakeProviders();
  const out = await runBenchmark({ cards: cards(2), arms: twoArms, providers: fake.providers, meter: createSpendMeter(realStore()) });
  assert.ok(!JSON.stringify(out).includes(pw));
  assert.ok(!readFileSync(process.env.GV_BENCH_PG_LOG, "utf8").includes(pw));
  await reset(PHASE1); // leave the throwaway database as applied: all OFF, nothing spent
});
