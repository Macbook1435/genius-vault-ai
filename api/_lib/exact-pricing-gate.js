// Single authoritative pricing decision (pricing safety v3). Pure; no network.
// Ported from test/cardlists-license-coverage-audit-20261010 (exact-pricing-gate.mjs) as one ESM file,
// plus the v2/v3 missed-stamp checks (catalogNumberedTo).
//
// identityTrusted must come from pricing eligibility (see pricing-eligibility.js), never from the
// AI verification status alone.
export function exactPricingGate({ identityTrusted, mode, parallelId, numberedTo, serialNumber,
  serialVerified = false, parallelMatched = false, catalogAvailable = false, catalogNumberedTo } = {}) {
  if (identityTrusted !== true) return { allowed: false, reason: "identity_unverified" };
  if (catalogAvailable !== true) return { allowed: false, reason: "catalog_unavailable" };
  if (mode !== "base" && mode !== "parallel") return { allowed: false, reason: "parallel_unresolved" };
  // Missed or invented stamp (checked only when the caller knows the catalog parallel's print run).
  if (catalogNumberedTo !== undefined) {
    const catalogRun = Number(catalogNumberedTo) || 0;
    if (catalogRun > 0 && !serialNumber) return { allowed: false, reason: "serial_missed" };
    if (catalogRun === 0 && (serialNumber || numberedTo)) return { allowed: false, reason: "serial_on_unnumbered_parallel" };
    if (catalogRun > 0 && Number(numberedTo) !== catalogRun) return { allowed: false, reason: "serial_stamp_mismatch" };
  }
  const stamped = Boolean(numberedTo || serialNumber);
  if (stamped) {
    if (!numberedTo || !serialNumber || serialVerified !== true) return { allowed: false, reason: "serial_unverified" };
    const stamp = String(serialNumber).trim().match(/^(\d{1,6})\s*\/\s*(\d{1,6})$/);
    const numerator = stamp ? Number(stamp[1]) : NaN;
    const denominator = stamp ? Number(stamp[2]) : NaN;
    if (!stamp || !Number.isSafeInteger(Number(numberedTo)) || Number(numberedTo) < 1
      || numerator < 1 || numerator > denominator || denominator !== Number(numberedTo)) {
      return { allowed: false, reason: "serial_stamp_mismatch" };
    }
    if (mode !== "parallel" || parallelMatched !== true || !parallelId || parallelId === "null") {
      return { allowed: false, reason: "numbered_parallel_unverified" };
    }
  } else if (mode === "parallel" && (parallelMatched !== true || !parallelId || parallelId === "null")) {
    return { allowed: false, reason: "parallel_unverified" };
  } else if (mode === "base" && parallelId !== "null") {
    return { allowed: false, reason: "base_identifier_mismatch" };
  }
  return { allowed: true, reason: null };
}

// Runs the paid request only when the gate allows it; otherwise the request function is never called.
export async function requestExactSales(input, request) {
  const decision = exactPricingGate(input);
  if (!decision.allowed) return { decision, called: false, result: null };
  if (typeof request !== "function") throw new TypeError("request must be a function");
  return { decision, called: true, result: await request() };
}
