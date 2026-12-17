// Production preparation (2026-12-13, Gary-approved offline step 1): which database the spending counter uses.
// TEST behaviour must be unchanged; production must fail closed unless every production setting is right, and must
// never be able to reach the TEST database. Offline: nothing connects anywhere.
import test from "node:test";
import assert from "node:assert/strict";
import { counterTargetFromEnv, counterFromEnv, TEST_COUNTER_TARGET, TEST_PROJECT_REF } from "../api/_lib/spend-counter-pg.js";
import { SUPABASE_TEST_CA_PEM } from "../api/_data/supabase-ca-wmnrbbhtbezrpcsxmzmx.js";

const loadPg = async () => { throw new Error("must not connect in this test"); };
const PROD = Object.freeze({
  VERCEL_ENV: "production",
  GV_SPEND_ENVIRONMENT: "production",
  GV_SPEND_COUNTER_PROJECT: "abcdefghijklmnopqrst",
  GV_SPEND_COUNTER_POOLER_HOST: "aws-0-us-east-1.pooler.supabase.com",
  GV_SPEND_COUNTER_CA_PEM: SUPABASE_TEST_CA_PEM, // any valid public certificate shape; the real one comes from Gary
  GV_SPEND_COUNTER_PASSWORD: "not-a-real-password",
});

test("TEST behaviour unchanged: any non-production environment uses the pinned TEST target and TEST CA", () => {
  for (const env of [{}, { GV_SPEND_ENVIRONMENT: "isolated-test" }, { GV_SPEND_ENVIRONMENT: "" }, { GV_SPEND_ENVIRONMENT: "Production" }]) {
    const r = counterTargetFromEnv(env);
    assert.equal(r.target, TEST_COUNTER_TARGET, JSON.stringify(env));
    assert.equal(r.ca, undefined, "undefined = the TEST CA file in api/_data");
  }
  assert.notEqual(counterFromEnv({ GV_SPEND_ENVIRONMENT: "isolated-test", GV_SPEND_COUNTER_PASSWORD: "x" }, { loadPg }), null);
});

test("production with every setting: production project, its pooler, its CA, restricted counter login", () => {
  const r = counterTargetFromEnv(PROD);
  assert.deepEqual({ ...r.target }, { host: "aws-0-us-east-1.pooler.supabase.com", port: 5432, database: "postgres", user: "gv_billable_counter.abcdefghijklmnopqrst" });
  assert.ok(Object.isFrozen(r.target));
  assert.equal(r.ca, SUPABASE_TEST_CA_PEM);
  assert.notEqual(counterFromEnv(PROD, { loadPg }), null, "a counter object (nothing connects until the first paid request)");
});

test("production refuses (no counter = every paid request refused) when any setting is missing or wrong", () => {
  const bad = {
    "no project": { GV_SPEND_COUNTER_PROJECT: undefined },
    "project too short": { GV_SPEND_COUNTER_PROJECT: "abc" },
    "project with capitals": { GV_SPEND_COUNTER_PROJECT: "ABCDEFGHIJKLMNOPQRST" },
    "project injection": { GV_SPEND_COUNTER_PROJECT: "abcdefghijklmnopqrs;" },
    "the TEST project": { GV_SPEND_COUNTER_PROJECT: TEST_PROJECT_REF },
    "no host": { GV_SPEND_COUNTER_POOLER_HOST: undefined },
    "host not a Supabase pooler": { GV_SPEND_COUNTER_POOLER_HOST: "evil.example.com" },
    "host lookalike": { GV_SPEND_COUNTER_POOLER_HOST: "aws-0-us-east-1.pooler.supabase.com.evil.com" },
    "no CA": { GV_SPEND_COUNTER_CA_PEM: undefined },
    "CA not a certificate": { GV_SPEND_COUNTER_CA_PEM: "hello" },
    "CA with a private key": { GV_SPEND_COUNTER_CA_PEM: SUPABASE_TEST_CA_PEM + "\n-----BEGIN PRIVATE KEY-----\nAA\n-----END PRIVATE KEY-----\n" },
  };
  for (const [label, change] of Object.entries(bad)) {
    const env = { ...PROD, ...change };
    for (const k of Object.keys(change)) if (change[k] === undefined) delete env[k];
    assert.equal(counterTargetFromEnv(env), null, label);
    assert.equal(counterFromEnv(env, { loadPg }), null, `${label}: no counter`);
  }
});

test("a production deployment never uses the TEST counter, even with TEST settings copied over", () => {
  for (const which of [undefined, "isolated-test", ""]) {
    const env = { VERCEL_ENV: "production", GV_SPEND_COUNTER_PASSWORD: "x", ...(which === undefined ? {} : { GV_SPEND_ENVIRONMENT: which }) };
    assert.equal(counterTargetFromEnv(env), null, `VERCEL_ENV=production with GV_SPEND_ENVIRONMENT=${which}`);
    assert.equal(counterFromEnv(env, { loadPg }), null);
  }
  assert.notEqual(counterTargetFromEnv(PROD), null, "with the production settings it works");
  assert.equal(counterTargetFromEnv({ VERCEL_ENV: "preview", GV_SPEND_ENVIRONMENT: "isolated-test" }).target, TEST_COUNTER_TARGET, "TEST preview unchanged");
});

test("a CA pasted as one line with \\n escapes is accepted (Vercel setting format)", () => {
  const oneLine = SUPABASE_TEST_CA_PEM.replace(/\n/g, "\\n");
  const r = counterTargetFromEnv({ ...PROD, GV_SPEND_COUNTER_CA_PEM: oneLine });
  assert.equal(r.ca, SUPABASE_TEST_CA_PEM);
});

test("a TEST, preview or local run can never use the production counter, even with every production setting", () => {
  for (const vercelEnv of ["preview", "development", "", "Production", undefined]) {
    const env = { ...PROD };
    if (vercelEnv === undefined) delete env.VERCEL_ENV; else env.VERCEL_ENV = vercelEnv;
    assert.equal(counterTargetFromEnv(env), null, `VERCEL_ENV=${vercelEnv}`);
    assert.equal(counterFromEnv(env, { loadPg }), null, `VERCEL_ENV=${vercelEnv}: no counter, every paid request refused`);
  }
});
