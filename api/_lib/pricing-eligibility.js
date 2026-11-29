// Pricing eligibility (pricing safety v3, conditions E1–E7). Pure; no network.
// The AI verification status is only the first condition: an AI reading four identifiers does not
// prove the exact physical card and parallel.
import { scanAuditAdvisory } from "./scan-audit-advisory.js";

const norm = (v) => String(v ?? "").toLowerCase().replace(/^#/, "").replace(/[^a-z0-9]/g, "");
const lastName = (v) => String(v ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).pop() || "";

// Step 2 of the scan order: local checks only. Must pass before ANY catalog-verification (class V)
// or pricing (class P) request is made.
export function localPricingChecks({ verificationStatus, scan } = {}) {
  const reasons = [];
  if (verificationStatus !== "verified") reasons.push(`identity_${verificationStatus || "unknown"}`); // E1
  const audit = scanAuditAdvisory({ scan });
  for (const issue of audit.issues) {
    if (issue.code === "physical_parallel_unverified") continue; // decided later by E4
    reasons.push(issue.code); // E2: conflicts or missing visible evidence
  }
  return { pass: reasons.length === 0, reasons };
}

// Full decision after the catalog-verification lookups. Returns the gate input for exactPricingGate.
export function pricingEligibility({
  verificationStatus, scan, catalogConfigured,
  details,            // { status: "matched"|..., match: { id, name, number } }
  photoMatchCardId,   // CardSight photo match id, or null
  parallel,           // { mode: "base"|"parallel"|other, fieldStatus, pidStatus, catalogParallel: { id, numberedTo } | null,
                      //   base: { noFinishSeen, checkSaysBase, catalogHasBaseLookalike } }
  serial,             // { serialNumber, numberedTo, confirmed }
} = {}) {
  const local = localPricingChecks({ verificationStatus, scan });
  const reasons = [...local.reasons];
  if (catalogConfigured !== true) reasons.push("catalog_unavailable"); // E7

  // E3: exactly one catalog card, agreeing with the printed player and number.
  const m = details?.status === "matched" ? details.match : null;
  if (!m?.id) reasons.push("catalog_card_not_unique");
  else {
    const printedNumber = scan?.evidence?.cardNumberText ?? scan?.cardNumber;
    const printedPlayer = scan?.evidence?.playerNameText ?? scan?.player;
    if (norm(m.number) !== norm(printedNumber)) reasons.push("catalog_number_mismatch");
    if (!lastName(printedPlayer) || !String(m.name || "").toLowerCase().includes(lastName(printedPlayer))) reasons.push("catalog_player_mismatch");
    if (photoMatchCardId && photoMatchCardId !== m.id) reasons.push("photo_match_disagrees");
  }

  // E4: parallel.
  let mode = "unresolved", parallelId = null, parallelMatched = false, catalogNumberedTo;
  if (parallel?.mode === "base") {
    const b = parallel.base || {};
    if (b.noFinishSeen === true && b.checkSaysBase === true && b.catalogHasBaseLookalike === false) {
      mode = "base"; parallelId = "null"; catalogNumberedTo = 0;
    } else reasons.push("base_not_proven");
  } else if (parallel?.mode === "parallel") {
    const confirmedTwice = parallel.fieldStatus === "confirmed" && parallel.pidStatus === "confirmed";
    if (confirmedTwice && parallel.catalogParallel?.id) {
      mode = "parallel"; parallelId = parallel.catalogParallel.id; parallelMatched = true;
      catalogNumberedTo = Number(parallel.catalogParallel.numberedTo) || 0;
    } else reasons.push("parallel_not_confirmed_twice");
  } else reasons.push("parallel_unresolved");

  const gateInput = {
    identityTrusted: reasons.length === 0, // E1–E3 and E7 all held (E4–E6 are checked by the gate itself)
    catalogAvailable: catalogConfigured === true,
    mode, parallelId, parallelMatched, catalogNumberedTo,
    numberedTo: serial?.numberedTo ?? null,
    serialNumber: serial?.serialNumber ?? null,
    serialVerified: serial?.confirmed === true, // E5: second serial read confirmed
  };
  return { eligible: reasons.length === 0, reasons, gateInput };
}
