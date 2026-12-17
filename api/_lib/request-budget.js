// Per-scan request caps and a daily paid-pricing ceiling (pricing safety v3). No network.
// Class V = catalog verification (confirms identity). Class P = paid pricing (sold prices).
export const SCAN_CAPS = Object.freeze({
  "V:findByDetails": 2,   // lookup + one retry without year/set
  "V:cardInfo": 1,        // parallel list for the matched card
  "V:yearLookup": 1,      // ID only: one exact lookup to settle a copyright-only release year (never pricing)
  "I:checklistPage": 1,   // identification: open the owner's official manufacturer checklist page once (free page; not CardSight, not pricing)
  "P:cardsightSold": 1,
  "P:thecardapiSold": 1,
  "P:ebaySold": 0,        // removed: unverifiable title matching
  "P:ebayActive": 0,      // removed from the scan
});

export function createScanBudget(caps = SCAN_CAPS) {
  const used = Object.create(null);
  const refused = [];
  return {
    // Synchronous check-and-increment: safe within one request (JavaScript runs one step at a time).
    take(kind) {
      const cap = Object.prototype.hasOwnProperty.call(caps, kind) ? caps[kind] : 0; // unknown kinds: refused
      const n = used[kind] || 0;
      if (n >= cap) { refused.push(kind); return false; }
      used[kind] = n + 1;
      return true;
    },
    counts(prefix) {
      return Object.entries(used).filter(([k]) => !prefix || k.startsWith(prefix)).reduce((s, [, n]) => s + n, 0);
    },
    snapshot() { return { used: { ...used }, refused: [...refused] }; },
  };
}

// Daily paid-pricing ceiling across all scans. Must be atomic across simultaneous scans, so it needs a
// shared store with an atomic "take" (e.g. a database function). Until one is approved and configured,
// this fails CLOSED: no paid pricing at all (identification still works).
// store: { take(kind, n, limit) -> Promise<boolean> } — must increment only if the result stays within limit.
export async function takeDailyPricing(store, kind, { limit } = {}) {
  if (!store || typeof store.take !== "function") return { allowed: false, reason: "daily_budget_unavailable" };
  if (!Number.isSafeInteger(limit) || limit < 1) return { allowed: false, reason: "daily_budget_not_set" };
  try {
    const ok = await store.take(kind, 1, limit);
    return ok === true ? { allowed: true, reason: null } : { allowed: false, reason: "daily_budget_reached" };
  } catch {
    return { allowed: false, reason: "daily_budget_error" };
  }
}

// Shared store for the daily ceiling. None is configured until an atomic database function is approved,
// so takeDailyPricing fails closed (no paid pricing). Tests install a fake atomic store.
let store = null;
export const DAILY_PRICING_LIMIT = 200;
export function dailyPricingStore() { return store; }
export function setDailyPricingStoreForTests(s) { store = s; }
