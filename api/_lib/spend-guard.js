// Spending guard (counter v4 + OpenAI guard v2 designs, implemented 2026-12-08, TEST only, Gary-approved).
// EVERY paid request - each CardSight, TheCardAPI and OpenAI attempt, retries included - must take, BEFORE it is
// sent:
//   1. a per-scan attempt unit (fixed caps below; never refunded), and
//   2. a daily unit from the shared, atomic database counter (gv_take_billable / gv_take_openai: kill switch that
//      starts OFF, hard daily limits enforced by the database itself).
// Fail closed: no guard for this request, no counter configured, counter switched off, limit reached, slow or
// failed counter, an unexpected answer, or the wrong environment = the request is NOT sent.
// The counter can only ever say "no"; it never turns anything on.
import { AsyncLocalStorage } from "node:async_hooks";

// Per-scan attempt caps. Measured offline 2026-12-08 over 64 harness scans (no network): most OpenAI requests in one
// scan = 9 (serial close-up path), CardSight verification = 3 (4 possible: photo match + 2 lookups + card info),
// CardSight pricing pages = 8, TheCardAPI = 1. Cap = that maximum + 2 for retries (OpenAI guard v2 section 2);
// TheCardAPI has no retries.
export const ATTEMPT_CAPS = Object.freeze({
  "A:openai": 11,
  "A:cardsight-verify": 6,
  "A:cardsight-price": 10,
  "A:thecardapi": 1,
});
export const DAILY_KINDS = Object.freeze(["cardsight", "thecardapi", "openai"]);
export const STORE_TIMEOUT_MS = 2000;

// The shared daily counter. NONE is configured until the database objects, the restricted counter login and its
// connection setting are each approved (counter v2 section 4, option C). Until then every paid request is refused.
let store = null;
export function spendStore() { return store; }
export function setSpendStoreForTests(s) { store = s; }
// The real counter (api/_lib/spend-counter-pg.js) is built once from the deployment's settings; null if any is missing.
let defaultFactory = null;
let defaultCounter;
export function setDefaultCounterFactory(fn) { defaultFactory = fn; defaultCounter = undefined; }
function resolveCounter() {
  if (store) return store;
  if (defaultCounter === undefined) { try { defaultCounter = defaultFactory ? defaultFactory() : null; } catch { defaultCounter = null; } }
  return defaultCounter;
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error("timeout")), ms); })])
    .finally(() => clearTimeout(t));
}

// expectEnvironment: the database answer must name this environment (e.g. "isolated-test"), so a TEST deployment
// can never be counted by a different database. Unset = refused.
// deadlineAt (2026-12-10): epoch ms after which this scan may not START any paid request (api/_lib/scan-timing.js).
// stop(reason): once a scan's duplicate-scan claim is finished, released or lost, no further paid request is allowed.
// Both are checked before any unit is taken, so a refused request costs nothing.
export function createSpendGuard({ caps = ATTEMPT_CAPS, counter = resolveCounter(), expectEnvironment = process.env.GV_SPEND_ENVIRONMENT,
  deadlineAt = null, now = () => Date.now() } = {}) {
  const used = Object.create(null);
  const log = [];
  let stopped = null;
  const deny = (kind, attemptKind, reason) => { log.push({ kind, attemptKind, allowed: false, reason }); return { allowed: false, reason }; };
  return {
    stop(reason = "scan_stopped") { if (!stopped) stopped = String(reason); },
    get stoppedReason() { return stopped; },
    // opts.reserveMicroUsd (OpenAI dollar cap, 2026-12-17): the request's worst-case cost, handed to the counter.
    async take(kind, attemptKind, opts = undefined) {
      if (stopped) return deny(kind, attemptKind, stopped);
      if (deadlineAt !== null && !(now() < deadlineAt)) return deny(kind, attemptKind, "scan_deadline");
      if (!DAILY_KINDS.includes(kind)) return deny(kind, attemptKind, "unknown_kind");
      const cap = Object.prototype.hasOwnProperty.call(caps, attemptKind) ? caps[attemptKind] : 0;
      const n = used[attemptKind] || 0;
      if (n >= cap) return deny(kind, attemptKind, "scan_attempt_cap");
      used[attemptKind] = n + 1; // taken before the daily check; never refunded
      if (!counter || typeof counter.take !== "function") return deny(kind, attemptKind, "daily_counter_unavailable");
      const env = typeof expectEnvironment === "string" ? expectEnvironment.trim() : "";
      if (!env) return deny(kind, attemptKind, "spend_environment_not_set");
      let r;
      try { r = await withTimeout(Promise.resolve().then(() => (opts === undefined ? counter.take(kind) : counter.take(kind, opts))), STORE_TIMEOUT_MS); }
      catch { return deny(kind, attemptKind, "daily_counter_error"); }
      if (!r || typeof r !== "object" || r.ok !== true) {
        const reason = r?.reason === "disabled" ? "daily_counter_disabled" : r?.reason === "limit" ? "daily_limit_reached"
          : r?.reason === "usd_limit" ? "daily_usd_limit_reached" : r?.reason === "no_reservation" || r?.reason === "bad_reservation" ? "usd_reservation_refused"
          : "daily_counter_refused";
        return deny(kind, attemptKind, reason);
      }
      if (r.environment !== env) return deny(kind, attemptKind, "daily_counter_wrong_environment");
      // The counter answer took time: re-check so a scan stopped or out of time meanwhile sends nothing (the unit stays taken).
      if (stopped) return deny(kind, attemptKind, stopped);
      if (deadlineAt !== null && !(now() < deadlineAt)) return deny(kind, attemptKind, "scan_deadline");
      log.push({ kind, attemptKind, allowed: true, reason: null, reservedMicroUsd: Number.isInteger(r.reserved_micro) ? r.reserved_micro : null });
      // The answer keeps its old shape; the dollar reservation id is added only when the counter gave one.
      return typeof r.reservation === "string" ? { allowed: true, reason: null, reservation: r.reservation } : { allowed: true, reason: null };
    },
    // Gives back the unspent part of one dollar reservation after OpenAI reported its usage. Best effort: a failure
    // only leaves the full worst case counted (errs toward stopping early). Never allows anything.
    async settle(reservation, actualMicroUsd) {
      if (typeof reservation !== "string" || !Number.isInteger(actualMicroUsd) || actualMicroUsd < 0) return false;
      if (!counter || typeof counter.settleOpenaiUsd !== "function") return false;
      try { return (await withTimeout(Promise.resolve().then(() => counter.settleOpenaiUsd(reservation, actualMicroUsd)), STORE_TIMEOUT_MS)) === true; }
      catch { return false; }
    },
    snapshot() {
      return { attempts: { ...used }, sent: log.filter((x) => x.allowed).length,
        reservedMicroUsd: log.reduce((a, x) => a + (Number.isInteger(x.reservedMicroUsd) ? x.reservedMicroUsd : 0), 0),
        refused: log.filter((x) => !x.allowed).map((x) => `${x.attemptKind}:${x.reason}`) };
    },
  };
}

// One guard per scan, carried through every await of that scan (safe with simultaneous scans in one instance).
const context = new AsyncLocalStorage();
export function runWithSpendGuard(guard, fn) { return context.run(guard, fn); }
export function currentSpendGuard() { return context.getStore() || null; }

// Called immediately before each paid request is sent. Throws (code "spend_refused") so the request is not sent.
// Returns the guard's answer (with the dollar reservation id when the dollar cap is on).
export async function requireSpend(kind, attemptKind, opts = undefined) {
  const g = currentSpendGuard();
  const r = g ? await g.take(kind, attemptKind, opts) : { allowed: false, reason: "no_spend_guard" };
  if (!r.allowed) {
    const e = new Error(`Paid request not sent (${r.reason}).`);
    e.code = "spend_refused"; e.reason = r.reason;
    throw e;
  }
  return r;
}
