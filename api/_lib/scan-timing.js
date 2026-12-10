// Scan time limits (owner/reviewer safeguard 2026-12-10). One place for every limit, so the safety margin between them
// can be checked by a test (tests/scan-timing.test.mjs).
//
// Vercel: this project is on the Hobby plan, where a function may run at most 300 s (Vercel docs, "Configuring Maximum
// Duration for Vercel Functions", read 2026-12-10). api/scan.js sets its own, shorter limit (FUNCTION_MAX_DURATION_S),
// so the platform stops a scan long before its duplicate-scan claim could expire.
//
// The rule that matters: a scan may START a paid request only before PAID_REQUEST_DEADLINE_MS (counted from when the
// scan began, which is before it claims), and every paid request gives up after at most MAX_PAID_REQUEST_TIMEOUT_MS.
// So the last moment a scan can still be talking to a paid provider is deadline + longest timeout, and that must end
// before both the function limit and the claim lease. A running scan therefore can never be overtaken while it is
// still allowed to spend.
export const FUNCTION_MAX_DURATION_S = 60;       // api/scan.js config.maxDuration
export const PAID_REQUEST_DEADLINE_MS = 30_000;  // no new paid request after 30 s of scanning
export const OPENAI_TIMEOUT_MS = 25_000;         // each OpenAI request (no automatic retries)
export const CARDSIGHT_TIMEOUT_MS = 25_000;      // api/cardsight.js
export const THECARDAPI_TIMEOUT_MS = 5_000;      // api/_lib/cardapi-sales.js default
export const MAX_PAID_REQUEST_TIMEOUT_MS = Math.max(OPENAI_TIMEOUT_MS, CARDSIGHT_TIMEOUT_MS, THECARDAPI_TIMEOUT_MS);
export const CLAIM_LEASE_SECONDS = 120;          // duplicate-scan claim lease
export const SAFETY_MARGIN_MS = 5_000;

/** Throws if the limits no longer leave the safety margin. Called by the tests and once when the scanner loads. */
export function assertTimingInvariants(t = {
  FUNCTION_MAX_DURATION_S, PAID_REQUEST_DEADLINE_MS, MAX_PAID_REQUEST_TIMEOUT_MS, CLAIM_LEASE_SECONDS, SAFETY_MARGIN_MS,
}) {
  const lastPaidActivity = t.PAID_REQUEST_DEADLINE_MS + t.MAX_PAID_REQUEST_TIMEOUT_MS;
  if (lastPaidActivity + t.SAFETY_MARGIN_MS > t.FUNCTION_MAX_DURATION_S * 1000)
    throw new Error("scan timing: paid requests could still run when the function limit is reached");
  if (t.FUNCTION_MAX_DURATION_S * 1000 + t.SAFETY_MARGIN_MS > t.CLAIM_LEASE_SECONDS * 1000)
    throw new Error("scan timing: the claim lease could expire while the function is still running");
  if (t.FUNCTION_MAX_DURATION_S > 300) throw new Error("scan timing: above the Hobby plan's 300 s maximum");
  return { lastPaidActivityMs: lastPaidActivity, functionLimitMs: t.FUNCTION_MAX_DURATION_S * 1000, leaseMs: t.CLAIM_LEASE_SECONDS * 1000 };
}
