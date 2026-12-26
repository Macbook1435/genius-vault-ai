// Sign-in before any scan (2026-12-25), offline: the real /api/scan handler with a fake AI and a fake sign-in database.
// A refused visitor must cause no photo upload parsing, duplicate claim, scan allowance, daily spending unit or AI call.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, scan, requests, sockets, fakes, spendTakes, claimStore, hostCalls, FAKE_DB_HOST } from "./helpers/scan-harness.mjs";
import statusHandler from "../api/subscription-status.js";
import configHandler from "../api/public-config.js";

const DB = { SUPABASE_URL: `https://${FAKE_DB_HOST}`, SUPABASE_ANON_KEY: "test-anon-placeholder",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-placeholder", GV_SCAN_LOG: "0" };
const ID = "00000000-0000-4000-8000-000000000001";
const USER = { id: ID, email: "tester@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" };
const PLAN = { status: "active", period_start: "2020-01-01T00:00:00Z", period_end: "2999-01-01T00:00:00Z", scan_limit: 10, unlimited_scans: false };
const RESERVE = "/rest/v1/rpc/gv_reserve_scan";

function use({ env = {}, user = USER, plan = null, reserve = true, used = 0 } = {}) {
  delete process.env.GV_FREE_SCANS;
  setup({ env: { ...DB, VERCEL_ENV: "preview", ...env }, supabase: async (url) => {
    if (url.pathname === "/auth/v1/user") return user || new Response("{}", { status: 401 });
    if (url.pathname === "/rest/v1/gv_entitlements") return plan === "error" ? new Response("{}", { status: 500 }) : plan ? [plan] : [];
    if (url.pathname === RESERVE) return reserve;
    if (url.pathname === "/rest/v1/rpc/gv_usage_count") return used;
    return new Response("{}", { status: 404 });
  } });
}
function assertNothingSpent() {
  assert.equal(fakes.visionCalls.length, 0, "no AI call");
  assert.deepEqual(spendTakes, [], "no daily spending unit");
  assert.equal(claimStore.rows.size, 0, "no duplicate-scan claim");
  assert.equal(hostCalls(FAKE_DB_HOST, RESERVE).length, 0, "no scan allowance reserved");
  assert.ok(requests.every((r) => r.host === FAKE_DB_HOST), "no provider contacted");
  assert.equal(sockets.length, 0);
}
async function call(handler, token = null) {
  const res = { statusCode: 200, body: null, headers: {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, setHeader(k, v) { this.headers[k] = v; }, end() { return this; } };
  await handler({ method: "GET", headers: token ? { authorization: "Bearer " + token } : {} }, res);
  return res;
}

test("a Vercel deployment always requires sign-in, even when GV_REQUIRE_SUBSCRIPTION is missing or mistyped", async () => {
  for (const VERCEL_ENV of ["production", "preview", "development"]) for (const flag of [undefined, "0", "true", ""]) {
    use({ env: { VERCEL_ENV, ...(flag === undefined ? {} : { GV_REQUIRE_SUBSCRIPTION: flag }) } });
    const res = await scan();
    assert.equal(res.statusCode, 401, `${VERCEL_ENV} / ${flag}`);
    assert.equal(res.body.code, "sign_in_required");
    assert.deepEqual(requests, []);
    assertNothingSpent();
  }
});

test("an invalid or expired session is refused", async () => {
  use({ user: null });
  assert.equal((await scan({ token: "bad" })).statusCode, 401);
  assertNothingSpent();
});

test("an unconfirmed email is refused, and nothing the user can edit counts as confirmation", async () => {
  for (const user of [
    { ...USER, email_confirmed_at: null },
    { ...USER, email_confirmed_at: undefined, user_metadata: { email_verified: true, email_confirmed_at: "2026-01-01T00:00:00Z" } },
    { ...USER, email_confirmed_at: undefined, confirmed_at: "2026-01-01T00:00:00Z", phone_confirmed_at: "2026-01-01T00:00:00Z" },
    { ...USER, email_confirmed_at: "not a date" },
    { ...USER, email: "" },
    { ...USER, is_anonymous: true },
  ]) {
    use({ user, plan: PLAN, env: { GV_FREE_SCANS: "1" } });
    const res = await scan({ token: "t" });
    assert.equal(res.statusCode, 403, JSON.stringify(user));
    assert.equal(res.body.code, "email_unconfirmed");
    assertNothingSpent();
  }
});

test("free scans are off by default: a confirmed account without a current plan never reaches the database's free allowance", async () => {
  const plans = [null, { ...PLAN, status: "canceled" }, { ...PLAN, status: "past_due" }, { ...PLAN, period_end: "2021-01-01T00:00:00Z" },
    { ...PLAN, period_start: "2998-01-01T00:00:00Z" }, { ...PLAN, period_end: null }];
  for (const GV_FREE_SCANS of [undefined, "0", "true", "yes"]) for (const plan of plans) {
    use({ plan, env: GV_FREE_SCANS === undefined ? {} : { GV_FREE_SCANS } });
    const res = await scan({ token: "t" });
    assert.equal(res.statusCode, 402); assert.equal(res.body.code, "no_active_plan");
    assertNothingSpent();
  }
});

test("if the account cannot be checked, the scan is refused", async () => {
  use({ plan: "error" });
  const res = await scan({ token: "t" });
  assert.equal(res.statusCode, 503); assert.equal(res.body.code, "account_check_unavailable");
  assertNothingSpent();
  use({ env: { SUPABASE_SERVICE_ROLE_KEY: "" } }); // e.g. a general preview, which has no admin key
  assert.equal((await scan({ token: "t" })).statusCode, 503);
  assertNothingSpent();
});

test("a confirmed account with a current plan scans, after one allowance is reserved", async () => {
  use({ plan: PLAN });
  const res = await scan({ token: "t" });
  assert.equal(res.statusCode, 200);
  assert.equal(hostCalls(FAKE_DB_HOST, RESERVE).length, 1);
  assert.ok(fakes.visionCalls.length > 0);
});

test("with GV_FREE_SCANS=1 the database decides, and its refusal still stops the scan before any AI", async () => {
  use({ env: { GV_FREE_SCANS: "1" }, reserve: false });
  const res = await scan({ token: "t" });
  assert.equal(res.statusCode, 402);
  assert.equal(hostCalls(FAKE_DB_HOST, RESERVE).length, 1);
  assert.equal(fakes.visionCalls.length, 0); assert.deepEqual(spendTakes, []);
  use({ env: { GV_FREE_SCANS: "1" } });
  assert.equal((await scan({ token: "t" })).statusCode, 200);
});

test("account status tells the truth: no plan, free scans on, unconfirmed, paid plan", async () => {
  use({});
  let b = (await call(statusHandler, "t")).body;
  assert.deepEqual([b.allowanceActive, b.freeScans, b.remaining, b.emailConfirmed], [false, false, 0, true]);
  use({ env: { GV_FREE_SCANS: "1" }, used: 1 });
  b = (await call(statusHandler, "t")).body;
  assert.deepEqual([b.allowanceActive, b.freeScans, b.limit, b.used, b.remaining], [true, true, 4, 1, 3]);
  use({ env: { GV_FREE_SCANS: "1" }, user: { ...USER, email_confirmed_at: null } });
  b = (await call(statusHandler, "t")).body;
  assert.deepEqual([b.allowanceActive, b.freeScans, b.emailConfirmed], [false, false, false]);
  use({ plan: PLAN, used: 4 });
  b = (await call(statusHandler, "t")).body;
  assert.deepEqual([b.allowanceActive, b.freeScans, b.limit, b.remaining], [true, false, 10, 6]);
  use({});
  assert.equal((await call(statusHandler)).statusCode, 401);
});

test("the page is told sign-in is on for every deployment, and never receives a private key", async () => {
  use({ env: { STRIPE_SECRET_KEY: "" } });
  const b = (await call(configHandler)).body;
  assert.equal(b.enabled, true); assert.equal(b.supabaseUrl, DB.SUPABASE_URL);
  assert.doesNotMatch(JSON.stringify(b), /test-service-placeholder/);
});
