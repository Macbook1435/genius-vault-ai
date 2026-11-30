// Blocking spend meter for the real-card benchmark. It does not warn: it REFUSES.
// - Before every request: reserve that request's worst-case cost. Refused (never sent) if the provider's cap or the
//   total cap would be passed, if the provider's or the total kill switch is off, or if the meter cannot be reached.
// - After the request: replace the reservation by the actual cost (missing/unknown usage = the full reservation).
//   If the actual cost is ever LARGER than the reservation (the worst-case estimate was wrong), the FULL actual
//   cost is charged to that provider and to the total (even past a cap, so the real spend is never hidden), the
//   overage is also recorded separately for the report, and the WHOLE benchmark stops: every provider's switch
//   and the total switch go OFF. (Fixed after ChatGPT's review of 38da502, 2026-11-30.)
// The store must apply each reserve/settle atomically. memoryStore() does it with a lock for the offline tests;
// tests/db/bench_spend.sql does the same in PostgreSQL with row locks (one row per provider plus "total").
import { PROVIDERS } from "./prices.mjs";

export function memoryStore({ caps, enabled = {} }) {
  const rows = {};
  for (const k of [...PROVIDERS, "total"]) rows[k] = { cap: caps[k] ?? 0, spent: 0, reserved: 0, overage: 0, enabled: enabled[k] ?? false };
  let chain = Promise.resolve();
  const locked = (fn) => (chain = chain.then(fn, fn));
  return {
    rows,
    setEnabled: (k, on) => locked(() => { rows[k].enabled = on; }),
    reserve: (provider, amount) => locked(() => {
      const t = rows.total, r = rows[provider];
      if (!r) return { ok: false, reason: "bad_provider" };
      if (!r.enabled || !t.enabled) return { ok: false, reason: "disabled" };
      if (r.spent + r.reserved + amount > r.cap || t.spent + t.reserved + amount > t.cap) return { ok: false, reason: "cap" };
      r.reserved += amount; t.reserved += amount;
      return { ok: true };
    }),
    settle: (provider, reserved, actual) => locked(() => {
      const t = rows.total, r = rows[provider];
      const charge = actual == null ? reserved : actual;             // full actual cost, never capped
      const over = actual == null ? 0 : Math.max(actual - reserved, 0);
      for (const x of [r, t]) { x.reserved -= reserved; x.spent += charge; x.overage += over; }
      if (over > 0) for (const k of Object.keys(rows)) rows[k].enabled = false; // stop the entire benchmark
      return { charged: charge, overage: over };
    }),
  };
}

export function createSpendMeter(store) {
  return {
    async reserve(provider, amount) {
      if (!Number.isInteger(amount) || amount <= 0) return { ok: false, reason: "bad_amount" };
      try {
        const r = await store.reserve(provider, amount);
        return r && r.ok === true ? { ok: true, provider, amount } : { ok: false, reason: r?.reason || "refused" };
      } catch {
        return { ok: false, reason: "meter_unavailable" }; // fail closed
      }
    },
    async settle(reservation, actual) {
      return store.settle(reservation.provider, reservation.amount, actual);
    },
  };
}
