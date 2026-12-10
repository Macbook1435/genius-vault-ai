// Cross-server duplicate-scan protection (owner safeguard 2026-12-09). PROPOSED; its database part
// (database/scan-claims.sql) is NOT applied, so until the owner approves it every scan is refused before any paid
// request or scan-allowance reservation ("fail closed"), exactly like the spending guard.
//
// Each scan gets a fingerprint: SHA-256 of the member, the exact photo bytes and any owner-entered details. One atomic
// claim per fingerprint in the shared database means a double tap, a retry, or the same photos arriving on two
// servers at the same moment produce ONE paid scan; the others are refused with nothing charged.
import { createHash, randomUUID } from "node:crypto";
import { CLAIM_LEASE_SECONDS } from "./scan-timing.js";

export const CLAIM_WINDOW_SECONDS = 600;  // the same exact scan again within 10 minutes needs the owner's yes
// v2 (2026-12-10): a claim has an OWNER TOKEN and a LEASE. Only an in-flight claim whose lease has expired can be taken
// over, and finish/release/renew act only with the current owner's token AND an unexpired lease (a replaced or
// expired owner changes nothing).
export { CLAIM_LEASE_SECONDS };
export const CLAIM_TIMEOUT_MS = 2500;

let store = null, overridden = false, factory = null, built = false;
export function setScanClaimStoreForTests(s) { store = s; overridden = true; }
export function setDefaultScanClaimFactory(fn) { factory = fn; built = false; if (!overridden) store = null; }
export function scanClaimStore() {
  if (!overridden && !built) { built = true; try { store = factory ? factory() : null; } catch { store = null; } }
  return store;
}

/** Fingerprint of one exact scan request. Buffers are hashed one by one; nothing else is kept. */
export function scanFingerprint({ memberId = null, images = [], details = {} } = {}) {
  const h = createHash("sha256");
  h.update("gv-scan-v1\0" + (memberId || "anonymous") + "\0");
  for (const b of images) h.update(b ? createHash("sha256").update(b).digest("hex") : "-").update("\0");
  const keys = Object.keys(details || {}).sort();
  h.update(JSON.stringify(keys.map((k) => [k, details[k] ?? null])));
  return h.digest("hex");
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("claim timeout")), ms))]);

const TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @returns {{ ok: boolean, reason: string|null, claim?: { fp: string, token: string }, scanLogId?: string|null, secondsAgo?: number }}
 * A granted claim always carries the owner token; without a valid token the claim is treated as refused (fail closed).
 */
export async function claimScan(fp, { allowRepeat = false } = {}) {
  const s = scanClaimStore();
  if (!s || typeof s.claimScan !== "function") return { ok: false, reason: "duplicate_protection_unavailable" };
  try {
    const r = await withTimeout(s.claimScan(fp, allowRepeat === true, CLAIM_WINDOW_SECONDS, CLAIM_LEASE_SECONDS), CLAIM_TIMEOUT_MS);
    if (!r || typeof r !== "object" || typeof r.ok !== "boolean") return { ok: false, reason: "duplicate_protection_error" };
    if (r.ok && !(typeof r.token === "string" && TOKEN_RE.test(r.token))) return { ok: false, reason: "duplicate_protection_error" };
    return { ok: r.ok, reason: r.reason ?? null, claim: r.ok ? { fp, token: r.token } : null,
      scanLogId: r.scan_log_id ?? null, secondsAgo: r.seconds_ago ?? null };
  } catch {
    return { ok: false, reason: "duplicate_protection_error" };
  }
}
const ownClaim = (c) => c && typeof c.fp === "string" && typeof c.token === "string" && TOKEN_RE.test(c.token);
/** @returns {Promise<boolean>} true only if THIS owner's in-flight claim was marked done. */
export async function finishScanClaim(claim, scanLogId = null) {
  if (!ownClaim(claim)) return false;
  try { return (await withTimeout(scanClaimStore()?.finishScan?.(claim.fp, claim.token, scanLogId), CLAIM_TIMEOUT_MS)) === true; }
  catch { return false; /* the claim then expires with its lease */ }
}
/** @returns {Promise<boolean>} true only if THIS owner's in-flight claim was given back. */
export async function releaseScanClaim(claim) {
  if (!ownClaim(claim)) return false;
  try { return (await withTimeout(scanClaimStore()?.releaseScan?.(claim.fp, claim.token), CLAIM_TIMEOUT_MS)) === true; }
  catch { return false; /* the claim then expires with its lease */ }
}
/** @returns {Promise<boolean>} true only if THIS owner still held an unexpired lease and it was extended. */
export async function renewScanClaim(claim, leaseSeconds = CLAIM_LEASE_SECONDS) {
  if (!ownClaim(claim)) return false;
  try { return (await withTimeout(scanClaimStore()?.renewScan?.(claim.fp, claim.token, leaseSeconds), CLAIM_TIMEOUT_MS)) === true; }
  catch { return false; }
}

/** In-memory stand-in with the same rules, for offline tests only (atomic within one process). */
export function memoryClaimStore(now = () => Date.now(), newToken = () => randomUUID()) {
  const rows = new Map();
  return {
    rows,
    async claimScan(fp, allowRepeat, windowS, leaseS) {
      if (!/^[0-9a-f]{64}$/.test(fp)) return { ok: false, reason: "bad_fingerprint" };
      if (!(windowS >= 0 && windowS <= 86400) || !(leaseS >= 30 && leaseS <= 600)) return { ok: false, reason: "bad_limits" };
      const r = rows.get(fp), t = now(), token = newToken();
      const grant = (reason) => { rows.set(fp, { status: "in_flight", token, claimedAt: t, leaseUntil: t + leaseS * 1000 }); return { ok: true, reason, token, lease_seconds: leaseS }; };
      if (!r) return grant(null);
      if (r.status === "in_flight" && r.leaseUntil > t) return { ok: false, reason: "in_flight" };
      if (r.status === "done" && t - r.finishedAt < windowS * 1000 && !allowRepeat)
        return { ok: false, reason: "recent_duplicate", scan_log_id: r.scanLogId ?? null, seconds_ago: Math.floor((t - r.finishedAt) / 1000) };
      return grant(r.status === "done" ? "repeat_confirmed" : "expired_lease_taken_over");
    },
    async finishScan(fp, token, scanLogId) {
      const r = rows.get(fp); if (r?.status !== "in_flight" || r.token !== token || !(r.leaseUntil > now())) return false;
      rows.set(fp, { ...r, status: "done", finishedAt: now(), scanLogId }); return true;
    },
    async releaseScan(fp, token) {
      const r = rows.get(fp); if (r?.status !== "in_flight" || r.token !== token || !(r.leaseUntil > now())) return false;
      rows.delete(fp); return true;
    },
    async renewScan(fp, token, leaseS) {
      const r = rows.get(fp), t = now();
      if (r?.status !== "in_flight" || r.token !== token || !(r.leaseUntil > t) || !(leaseS >= 30 && leaseS <= 600)) return false;
      rows.set(fp, { ...r, leaseUntil: t + leaseS * 1000 }); return true;
    },
  };
}
