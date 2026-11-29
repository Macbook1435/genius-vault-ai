// Retired by pricing safety v3. Prices are shown only for the exact verified card and parallel, inside
// /api/scan (one gated request). Looking up other versions or parallels from the picker is no longer
// offered, so this endpoint never contacts the catalog or any pricing provider.
// The earlier picker-pricing code is preserved in git history (main @ b311e74, api/parallel-comps.js).
import { authenticatedUser, subscriptionsEnabled } from "./_lib/subscriptions.js";

export default async function handler(req, res) {
  try {
    if (req.method !== "GET") return res.status(405).json({ error: "Use GET." });
    // Kept in front (defence in depth): production block and sign-in check, unchanged.
    if (process.env.VERCEL_ENV === "production" && process.env.GV_PRICE_LOOKUPS !== "1") {
      return res.status(503).json({ error: "Sold-price lookups are temporarily unavailable." });
    }
    if (subscriptionsEnabled() && !(await authenticatedUser(req))) {
      return res.status(401).json({ error: "Sign in to load sold prices." });
    }
    return res.status(410).json({ error: "Price lookups for other versions are not available. Prices are shown only for the exact verified card in the scan." });
  } catch (e) {
    console.error("parallel-comps error:", e);
    return res.status(502).json({ error: "Could not complete this request." });
  }
}
