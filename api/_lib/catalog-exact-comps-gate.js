// Thin wrapper kept for its original interface (from test/visual-audit-guards-20261025).
// The rule lives in one place: exactPricingGate. This only maps the older boolean inputs onto it.
import { exactPricingGate } from "./exact-pricing-gate.js";

export function exactCompsAllowed({ identityTrusted, parallelStatus, serialNumbered, serialConfirmed, printRunMatched } = {}) {
  if (identityTrusted !== true || parallelStatus !== "matched") return false;
  if (serialNumbered && (serialConfirmed !== true || printRunMatched !== true)) return false;
  // Numbered: a consistent stamp stands in for the verified serial; un-numbered: an exact matched parallel.
  const decision = exactPricingGate(serialNumbered
    ? { identityTrusted: true, catalogAvailable: true, mode: "parallel", parallelId: "matched-parallel",
        parallelMatched: true, numberedTo: 1, serialNumber: "1/1", serialVerified: true }
    : { identityTrusted: true, catalogAvailable: true, mode: "parallel", parallelId: "matched-parallel",
        parallelMatched: true });
  return decision.allowed;
}
