// Cross-server duplicate-scan protection (owner safeguard 2026-12-09). PROPOSED; its database part
// (database/scan-claims.sql) is NOT applied, so until the owner approves it every scan is refused before any paid
// request or scan-allowance reservation ("fail closed"), exactly like the spending guard.
//
// Each scan gets a fingerprint: SHA-256 of the member, the exact photo bytes and any owner-entered details. One atomic
// claim per fingerprint in the shared database means a double tap, a retry, or the same photos arriving on two
// servers at the same moment produce ONE paid scan; the others are refused with nothing charged.
import { createHash } from "node:crypto";

export const CLAIM_WINDOW_SECONDS = 600;  // the same exact scan again within 10 minutes needs the owner's yes
export const CLAIM_STALE_SECONDS = 300;   // an in-flight claim older than 5 minutes (crashed function) can be retaken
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

/** @returns {{ ok: boolean, reason: string|null, scanLogId?: string|null, secondsAgo?: number }} */
export async function claimScan(fp, { allowRepeat = false } = {}) {
  const s = scanClaimStore();
  if (!s || typeof s.claimScan !== "function") return { ok: false, reason: "duplicate_protection_unavailable" };
  try {
    const r = await withTimeout(s.claimScan(fp, allowRepeat === true, CLAIM_WINDOW_SECONDS, CLAIM_STALE_SECONDS), CLAIM_TIMEOUT_MS);
    if (!r || typeof r !== "object" || typeof r.ok !== "boolean") return { ok: false, reason: "duplicate_protection_error" };
    return { ok: r.ok, reason: r.reason ?? null, scanLogId: r.scan_log_id ?? null, secondsAgo: r.seconds_ago ?? null };
  } catch {
    return { ok: false, reason: "duplicate_protection_error" };
  }
}
export async function finishScanClaim(fp, scanLogId = null) {
  try { await withTimeout(scanClaimStore()?.finishScan?.(fp, scanLogId), CLAIM_TIMEOUT_MS); } catch { /* claim then expires by the stale limit */ }
}
export async function releaseScanClaim(fp) {
  try { await withTimeout(scanClaimStore()?.releaseScan?.(fp), CLAIM_TIMEOUT_MS); } catch { /* claim then expires by the stale limit */ }
}

/** In-memory stand-in with the same rules, for offline tests only (atomic within one process). */
export function memoryClaimStore(now = () => Date.now()) {
  const rows = new Map();
  return {
    rows,
    async claimScan(fp, allowRepeat, windowS, staleS) {
      if (!/^[0-9a-f]{64}$/.test(fp)) return { ok: false, reason: "bad_fingerprint" };
      const r = rows.get(fp), t = now();
      if (!r) { rows.set(fp, { status: "in_flight", claimedAt: t }); return { ok: true, reason: null }; }
      if (r.status === "in_flight" && t - r.claimedAt < staleS * 1000) return { ok: false, reason: "in_flight" };
      if (r.status === "done" && t - r.finishedAt < windowS * 1000 && !allowRepeat)
        return { ok: false, reason: "recent_duplicate", scan_log_id: r.scanLogId ?? null, seconds_ago: Math.floor((t - r.finishedAt) / 1000) };
      rows.set(fp, { status: "in_flight", claimedAt: t });
      return { ok: true, reason: r.status === "done" ? "repeat_confirmed" : "stale_taken_over" };
    },
    async finishScan(fp, scanLogId) { const r = rows.get(fp); if (r?.status === "in_flight") rows.set(fp, { status: "done", finishedAt: now(), scanLogId }); },
    async releaseScan(fp) { if (rows.get(fp)?.status === "in_flight") rows.delete(fp); },
  };
}
