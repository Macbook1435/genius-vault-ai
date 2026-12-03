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
  // Reservation ledger (v2, mirrors tests/db/bench_spend_v2_settle_fix.sql): settle takes only the reservation ID
  // and the actual cost; provider and reserved amount come from the ledger; each reservation settles exactly once.
  const ledger = new Map();
  let nextId = 1;
  let chain = Promise.resolve();
  const locked = (fn) => (chain = chain.then(fn, fn));
  return {
    rows, ledger,
    setEnabled: (k, on) => locked(() => { rows[k].enabled = on; }),
    reserve: (provider, amount) => locked(() => {
      if (!PROVIDERS.includes(provider)) return { ok: false, reason: "bad_provider" };
      if (!Number.isInteger(amount) || amount <= 0) return { ok: false, reason: "bad_amount" };
      const t = rows.total, r = rows[provider];
      if (!r.enabled || !t.enabled) return { ok: false, reason: "disabled" };
      if (r.spent + r.reserved + amount > r.cap || t.spent + t.reserved + amount > t.cap) return { ok: false, reason: "cap" };
      r.reserved += amount; t.reserved += amount;
      const id = nextId++;
      ledger.set(id, { provider, amount, settled: false });
      return { ok: true, id };
    }),
    settle: (id, actual) => locked(() => {
      if (!Number.isInteger(id)) return { ok: false, reason: "bad_reservation" };
      if (actual != null && (!Number.isInteger(actual) || actual < 0)) return { ok: false, reason: "negative_cost" };
      const v = ledger.get(id);
      if (!v) return { ok: false, reason: "unknown_reservation" };
      if (v.settled) return { ok: false, reason: "already_settled" };
      const charge = actual == null ? v.amount : actual;               // full actual cost, never capped
      const over = actual == null ? 0 : Math.max(actual - v.amount, 0);
      for (const x of [rows[v.provider], rows.total]) { x.reserved -= v.amount; x.spent += charge; x.overage += over; }
      v.settled = true; v.charged = charge;
      if (over > 0) for (const k of Object.keys(rows)) rows[k].enabled = false; // stop the entire benchmark
      return { ok: true, charged: charge, overage: over };
    }),
  };
}

// Failures that mean the METER itself can't be trusted, or isn't the isolated test meter (not a normal refusal like
// "cap" or "disabled"). The runner
// stops the WHOLE benchmark on any of these (run.mjs), not just one arm.
export const METER_FAULTS = Object.freeze(["meter_unavailable", "wrong_identity", "wrong_database", "unexpected_result"]);
const faultOf = (e) => (METER_FAULTS.includes(e?.code) ? e.code : "meter_unavailable");
const isMicro = (v) => Number.isSafeInteger(v) && v >= 0;

export function createSpendMeter(store) {
  return {
    async reserve(provider, amount) {
      if (!Number.isInteger(amount) || amount <= 0) return { ok: false, reason: "bad_amount" };
      let r;
      try { r = await store.reserve(provider, amount); } catch (e) { return { ok: false, reason: faultOf(e) }; } // fail closed
      if (r && r.ok === true && Number.isSafeInteger(r.id) && r.id > 0) return { ok: true, id: r.id, provider, amount };
      if (r && r.ok === false && typeof r.reason === "string" && r.reason) return { ok: false, reason: r.reason };
      return { ok: false, reason: "unexpected_result" };
    },
    // Settles by reservation ID only; the store decides provider and amount from its own ledger.
    async settle(reservation, actual) {
      let r;
      try { r = await store.settle(reservation.id, actual); } catch (e) { return { ok: false, reason: faultOf(e) }; }
      if (r && r.ok === true && isMicro(r.charged) && isMicro(r.overage ?? 0)) return { ok: true, charged: r.charged, overage: r.overage ?? 0 };
      if (r && r.ok === false && typeof r.reason === "string" && r.reason) return { ok: false, reason: r.reason };
      return { ok: false, reason: "unexpected_result" };
    },
  };
}
