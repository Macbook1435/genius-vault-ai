// Sold comps for one CardSight card + one parallel the user picked ("null" = base).
// GET /api/parallel-comps?cardId=<uuid>&parallelId=<uuid|null>
// GET /api/parallel-comps?cardId=<uuid>&options=1  -> the parallels listed for that card (for the picker)
import { cardsightConfigured, cardsightSoldComps, cardsightCardInfo, parallelOptions, takeCardsightCalls } from "./cardsight.js";
import { recordScanCorrection, countApiCalls } from "./_lib/scan-log.js";
import { authenticatedUser, subscriptionsEnabled } from "./_lib/subscriptions.js";
import { scanDryRunState } from "./_lib/dry-run.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function handler(req, res) {
  try {
    if (req.method !== "GET") return res.status(405).json({ error: "Use GET." });
    // Temporary security block: production has no sign-in enforcement yet, so this paid
    // CardSight lookup is refused there unless GV_PRICE_LOOKUPS=1 is set deliberately.
    if (process.env.VERCEL_ENV === "production" && process.env.GV_PRICE_LOOKUPS !== "1") {
      return res.status(503).json({ error: "Sold-price lookups are temporarily unavailable." });
    }
    // Sold prices are a paid lookup: never during the TEST dry run (on or misconfigured).
    const dryRun = scanDryRunState(process.env);
    if (dryRun.active || dryRun.refused) {
      return res.status(503).json({ error: "Sold-price lookups are off during the TEST dry run.", dryRun: { reason: dryRun.reason } });
    }
    // Same sign-in rule as the scanner: when enforcement is on, signed-out requests stop here.
    if (subscriptionsEnabled() && !(await authenticatedUser(req))) {
      return res.status(401).json({ error: "Sign in to load sold prices." });
    }
    if (!cardsightConfigured()) return res.status(503).json({ error: "Sold-price source is not connected." });
    const cardId = String(req.query.cardId || "");
    const parallelId = String(req.query.parallelId || "null");
    if (!UUID.test(cardId) || !(parallelId === "null" || UUID.test(parallelId))) {
      return res.status(400).json({ error: "Invalid card or parallel." });
    }
    // The parallel must belong to this card (never price a parallel from another card).
    let parallelName = "Base";
    const info = await cardsightCardInfo(cardId);
    const list = info.parallels;
    const logId = String(req.query.logId || "");
    if (String(req.query.options || "") === "1") {
      await Promise.all([logId ? recordScanCorrection(logId, { versionCardId: cardId }) : null, countApiCalls("cardsight", takeCardsightCalls())]);
      return res.status(200).json({ cardId, options: parallelOptions(list, cardId), cardIsAuto: info.isAuto });
    }
    if (parallelId !== "null") {
      const p = list.find((x) => x && x.id === parallelId);
      if (!p) return res.status(400).json({ error: "That parallel is not listed for this card." });
      parallelName = p.name;
    }
    const sold = await cardsightSoldComps(cardId, { parallelId, parallels: list, cardIsAuto: info.isAuto });
    await Promise.all([logId ? recordScanCorrection(logId, { cardId, parallelId, parallelName, count: sold.count, median: sold.median }) : null, countApiCalls("cardsight", takeCardsightCalls())]);
    return res.status(200).json({ cardId, parallelId, parallelName, count: sold.count, min: sold.min, median: sold.median,
      mean: sold.mean, coverage: sold.coverage, coverageNote: sold.coverageNote, warnings: sold.warnings, fetchedAt: sold.fetchedAt, latestSaleDate: sold.latestSaleDate,
      max: sold.max, items: sold.items, source: sold.source, considered: sold.considered, period: sold.period, autoTitledCount: (sold.autoTitled || []).length, autoTitled: (sold.autoTitled || []).slice(0, 15), cardIsAuto: info.isAuto });
  } catch (e) {
    console.error("parallel-comps error:", e);
    return res.status(502).json({ error: "Could not load sold prices right now. Try again shortly." });
  }
}
