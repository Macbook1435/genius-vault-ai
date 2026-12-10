// Reviewer safeguards 2026-12-10, offline: claim owner tokens + leases (api/_lib/scan-claims.js, in-memory store with
// the database's rules), the spending guard's paid-request deadline and stop switch, and the scan time-limit margins.
// No network, no database, no AI.
import test from "node:test";
import assert from "node:assert/strict";
import { claimScan, finishScanClaim, releaseScanClaim, renewScanClaim, memoryClaimStore, setScanClaimStoreForTests,
  CLAIM_LEASE_SECONDS } from "../api/_lib/scan-claims.js";
import { createSpendGuard } from "../api/_lib/spend-guard.js";
import * as T from "../api/_lib/scan-timing.js";

const FP = "a".repeat(64);
let clock = 0;
const store = () => { clock = 0; const s = memoryClaimStore(() => clock); setScanClaimStoreForTests(s); return s; };
const lease = CLAIM_LEASE_SECONDS * 1000;

test("O1. a granted claim carries a unique owner token; a second claim while the lease is valid is refused", async () => {
  store();
  const a = await claimScan(FP);
  assert.equal(a.ok, true); assert.match(a.claim.token, /^[0-9a-f-]{36}$/);
  clock = lease - 1;
  assert.equal((await claimScan(FP)).reason, "in_flight");
});
test("O2. after the lease expires a new owner takes over with a DIFFERENT token; the old owner can no longer finish, release or renew", async () => {
  const s = store();
  const a = (await claimScan(FP)).claim;
  clock = lease + 1;
  const b = await claimScan(FP);
  assert.equal(b.ok, true); assert.equal(b.reason, "expired_lease_taken_over"); assert.notEqual(b.claim.token, a.token);
  assert.equal(await finishScanClaim(a, null), false, "old owner cannot finish");
  assert.equal(await releaseScanClaim(a), false, "old owner cannot release");
  assert.equal(await renewScanClaim(a), false, "old owner cannot renew");
  const row = s.rows.get(FP);
  assert.equal(row.status, "in_flight"); assert.equal(row.token, b.claim.token, "new owner's claim untouched");
  assert.equal((await claimScan(FP)).reason, "in_flight", "a third scan is still refused");
  assert.equal(await finishScanClaim(b.claim, null), true, "the current owner can finish");
});
test("O3. the earlier probe's sequence (takeover, then old owner fails and releases) no longer opens a third scan", async () => {
  store();
  const a = (await claimScan(FP)).claim;
  clock = lease + 1_000; const b = await claimScan(FP); assert.equal(b.ok, true);
  clock += 1_000; assert.equal(await releaseScanClaim(a), false);
  clock += 1_000; assert.equal((await claimScan(FP)).reason, "in_flight");
});
test("O4. renew: the current owner extends an unexpired lease; an expired lease cannot be revived even by its own token", async () => {
  const s = store();
  const a = (await claimScan(FP)).claim;
  clock = lease - 1_000;
  assert.equal(await renewScanClaim(a), true);
  assert.equal(s.rows.get(FP).leaseUntil, clock + lease);
  clock = s.rows.get(FP).leaseUntil; // exactly at expiry
  assert.equal(await renewScanClaim(a), false, "expired: must stop, not come back");
  assert.equal(await renewScanClaim(a, 10), false, "lease length outside 30–600 s is refused");
});
test("O5. finish/release/renew without a valid token do nothing and never reach the store", async () => {
  let calls = 0;
  setScanClaimStoreForTests({ finishScan: async () => { calls++; return true; }, releaseScan: async () => { calls++; return true; }, renewScan: async () => { calls++; return true; } });
  for (const c of [null, FP, { fp: FP }, { fp: FP, token: "not-a-uuid" }]) {
    assert.equal(await finishScanClaim(c), false); assert.equal(await releaseScanClaim(c), false); assert.equal(await renewScanClaim(c), false);
  }
  assert.equal(calls, 0);
});
test("O6. a store that grants without a token, or answers malformed, is a refusal (fail closed)", async () => {
  for (const answer of [{ ok: true }, { ok: true, token: "x" }, { ok: "yes" }, null]) {
    setScanClaimStoreForTests({ claimScan: async () => answer });
    const r = await claimScan(FP);
    assert.equal(r.ok, false); assert.equal(r.reason, "duplicate_protection_error");
  }
});
test("O7. finished scan: duplicate within the window refused; owner-confirmed repeat gets a new token", async () => {
  store();
  const a = (await claimScan(FP)).claim;
  assert.equal(await finishScanClaim(a, null), true);
  assert.equal((await claimScan(FP)).reason, "recent_duplicate");
  const r = await claimScan(FP, { allowRepeat: true });
  assert.equal(r.reason, "repeat_confirmed"); assert.notEqual(r.claim.token, a.token);
  assert.equal(await finishScanClaim(a, null), false, "the first owner's token is dead");
});

// ---------- spending guard: deadline and stop ----------
const okCounter = () => { const taken = []; return { taken, take: async (k) => { taken.push(k); return { ok: true, reason: null, environment: "isolated-test" }; } }; };
test("G1. before the deadline a paid request is allowed; at or after it, refused WITHOUT taking any unit", async () => {
  let now = 0; const c = okCounter();
  const g = createSpendGuard({ counter: c, expectEnvironment: "isolated-test", deadlineAt: 30_000, now: () => now });
  assert.equal((await g.take("openai", "A:openai")).allowed, true);
  now = 30_000;
  assert.deepEqual(await g.take("openai", "A:openai"), { allowed: false, reason: "scan_deadline" });
  assert.equal(c.taken.length, 1, "no daily unit taken for the refused request");
  assert.equal(g.snapshot().attempts["A:openai"], 1, "no per-scan unit taken either");
});
test("G2. deadline reached WHILE the daily counter was answering → nothing is sent", async () => {
  let now = 0;
  const counter = { take: async () => { now = 31_000; return { ok: true, reason: null, environment: "isolated-test" }; } };
  const g = createSpendGuard({ counter, expectEnvironment: "isolated-test", deadlineAt: 30_000, now: () => now });
  assert.deepEqual(await g.take("cardsight", "A:cardsight-price"), { allowed: false, reason: "scan_deadline" });
});
test("G3. stop(): after the claim is finished or released, no further paid request; also if stopped while the counter answered", async () => {
  const g = createSpendGuard({ counter: okCounter(), expectEnvironment: "isolated-test" });
  g.stop("claim_finished");
  assert.deepEqual(await g.take("openai", "A:openai"), { allowed: false, reason: "claim_finished" });
  let g2; const counter = { take: async () => { g2.stop("claim_released"); return { ok: true, reason: null, environment: "isolated-test" }; } };
  g2 = createSpendGuard({ counter, expectEnvironment: "isolated-test" });
  assert.deepEqual(await g2.take("openai", "A:openai"), { allowed: false, reason: "claim_released" });
});
test("G4. no deadline given → behaviour unchanged (existing callers)", async () => {
  const g = createSpendGuard({ counter: okCounter(), expectEnvironment: "isolated-test" });
  assert.equal((await g.take("openai", "A:openai")).allowed, true);
});

// ---------- time-limit margins ----------
test("T1. last possible paid activity ends before the function limit, which ends before the claim lease (with margin)", () => {
  const r = T.assertTimingInvariants();
  assert.equal(r.lastPaidActivityMs, T.PAID_REQUEST_DEADLINE_MS + T.MAX_PAID_REQUEST_TIMEOUT_MS);
  assert.ok(r.lastPaidActivityMs + T.SAFETY_MARGIN_MS <= r.functionLimitMs);
  assert.ok(r.functionLimitMs + T.SAFETY_MARGIN_MS <= r.leaseMs);
  assert.ok(T.FUNCTION_MAX_DURATION_S <= 300, "Hobby plan maximum");
  assert.equal(T.MAX_PAID_REQUEST_TIMEOUT_MS, 25_000);
});
test("T2. limits that would let a lease expire during a running scan are rejected", () => {
  const base = { FUNCTION_MAX_DURATION_S: 60, PAID_REQUEST_DEADLINE_MS: 30_000, MAX_PAID_REQUEST_TIMEOUT_MS: 25_000, CLAIM_LEASE_SECONDS: 120, SAFETY_MARGIN_MS: 5_000 };
  assert.throws(() => T.assertTimingInvariants({ ...base, CLAIM_LEASE_SECONDS: 60 }), /lease/);
  assert.throws(() => T.assertTimingInvariants({ ...base, PAID_REQUEST_DEADLINE_MS: 40_000 }), /function limit/);
  assert.throws(() => T.assertTimingInvariants({ ...base, FUNCTION_MAX_DURATION_S: 301, CLAIM_LEASE_SECONDS: 600 }), /300 s/);
});

test("O8. expired but NOT yet replaced: the owner can no longer finish or release; the row is left for takeover", async () => {
  const s = store();
  const a = (await claimScan(FP)).claim;
  clock = lease; // exactly at expiry
  assert.equal(await finishScanClaim(a, null), false, "expired owner cannot finish");
  assert.equal(await releaseScanClaim(a), false, "expired owner cannot release");
  const row = s.rows.get(FP);
  assert.equal(row.status, "in_flight"); assert.equal(row.token, a.token, "row unchanged");
  const b = await claimScan(FP);
  assert.equal(b.reason, "expired_lease_taken_over");
});
test("O9. one millisecond before expiry the owner can still finish (and release)", async () => {
  store();
  const a = (await claimScan(FP)).claim; clock = lease - 1;
  assert.equal(await finishScanClaim(a, null), true);
  const fp2 = "b".repeat(64); clock = 0;
  const b = (await claimScan(fp2)).claim; clock = lease - 1;
  assert.equal(await releaseScanClaim(b), true);
});
