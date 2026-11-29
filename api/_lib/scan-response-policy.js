// Final response policy (backstop): suggestions and user choices never verify a physical copy.
// Pure and non-mutating. Based on test/visual-audit-guards-20261025; adapted for pricing safety v3:
// prices survive ONLY when the response carries pricingDecision.allowed === true from exactPricingGate
// and the identity has no conflicts. Without that decision it keeps the original strict behaviour
// (all sold prices blanked, parallel unconfirmed).
import { scanAuditAdvisory } from "./scan-audit-advisory.js";
const keys = ["player", "year", "set", "cardNumber", "parallel", "serial"];
export function reconcileScanResponse(input) {
  const audit = scanAuditAdvisory({ scan: input.scan, catalogIdentity: input.catalogIdentity });
  const identityConflict = audit.issues.some((x) => /(?:player|number).*conflict/.test(x.code));
  const identityIncomplete = audit.issues.some((x) => x.code === "incomplete_visible_evidence");
  const identityBlocked = identityConflict || identityIncomplete;
  const priced = input.pricingDecision?.allowed === true && !identityBlocked;
  const pipeline = (original) => {
    if (!original) return original;
    const fields = { ...original.fields };
    if (!priced) {
      fields.parallel = { ...fields.parallel, value: fields.parallel?.value ?? input.scan?.parallel ?? null,
        status: "unconfirmed", basis: "Catalog/photo candidate only; physical parallel has not been independently verified." };
    }
    if (identityBlocked) for (const key of ["player", "year", "set", "cardNumber"]) {
      fields[key] = { ...fields[key], status: "unconfirmed", basis: "Visible identity evidence is missing or conflicting; manual review required." };
    }
    const unconfirmed = keys.filter((key) => fields[key]?.status !== "confirmed");
    return { ...original, fields, unconfirmed, allConfirmed: unconfirmed.length === 0 };
  };
  const blockedSales = { count: 0, min: null, max: null, median: null, mean: null, items: [],
    status: "exact_match_unverified", error: "Exact card and parallel not verified; no sold-price estimate." };
  const verification = { ...input.verification,
    identityStatus: identityBlocked ? "needs_review" : input.verification?.status || "needs_review",
    status: input.verification?.status === "rejected" ? "rejected" : priced ? input.verification?.status : "needs_review",
    parallelId: { ...input.verification?.parallelId, status: priced ? input.verification?.parallelId?.status : "unconfirmed" },
    approvalAllowed: false, autoApproved: false };
  const output = { ...input, verification,
    confidence: verification.status === "rejected" ? "rejected" : priced ? input.confidence : "needs review",
    visualAudit: audit, pipeline: pipeline(input.pipeline),
    // The picker never carries prices or a selection; other versions are names only.
    parallelPicker: input.parallelPicker ? { ...input.parallelPicker, needsPick: false, selectedId: null,
      reason: "Other versions of this card are listed for reference only. Choosing one does not verify your card or load prices." } : null };
  if (!priced) {
    output.comps = { ...input.comps, ...blockedSales };
    output.market = { ...input.market, sold: { ...input.market?.sold, ...blockedSales, kind: "sold", source: "verification_gate" } };
    output.soldComps = { ...input.soldComps, summary: "No verified sold-price estimate." };
    output.readoutSummary = identityBlocked
      ? "Identification needs review: visible identity evidence is missing or conflicting."
      : "Card candidate identified; exact card and parallel need verification before any price is shown.";
  }
  if (identityBlocked) { output.confidence = "needs review"; output.alternates = []; }
  if (input.v2) output.v2 = { ...input.v2, pipeline: pipeline(input.v2.pipeline), pipelineV1: pipeline(input.v2.pipelineV1),
    parallel: priced ? input.v2.parallel : { ...input.v2.parallel, status: "unconfirmed", verified: false } };
  return output;
}
