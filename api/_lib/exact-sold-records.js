// Every sold record must match the exact card and parallel before it can contribute to a price
// (pricing safety v3, ChatGPT safeguard 2). Pure; no network.
import { saleBucket } from "../cardsight.js";

// CardSight records: the provider tag (when present) AND the title-based bucket must both point to the
// exact parallel; graded/unclear titles ("skip") never count. A record tagged to another card never counts.
export function exactCardsightRecords(records, { cardId, parallelId, parallels = [], cardIsAuto = false } = {}) {
  if (!cardId || !parallelId) return [];
  return (records || []).filter((r) => {
    if (r?.card_id && r.card_id !== cardId) return false;
    // Provider tag: absent is allowed (the title decides); present must be this exact parallel ("null" = base).
    const tag = r?.parallel_id == null ? null : String(r.parallel_id);
    if (tag !== null && tag !== String(parallelId)) return false;
    return saleBucket(r, parallels, { raw: true, cardIsAuto }) === parallelId;
  });
}

// TheCardAPI records: the title audit must name player, card number, set and year, and for a parallel
// also the parallel name; for a numbered card also the print run.
export function exactCardApiRecords(items, { parallelName, numberedTo } = {}) {
  const need = ["Player", "Card number", "Set", "Year"];
  const isBase = !parallelName || /^(base|none|null)$/i.test(String(parallelName));
  if (!isBase) need.push("Parallel");
  if (Number(numberedTo) > 0) need.push("Print run");
  return (items || []).filter((i) => i?.match?.matched === true
    && need.every((f) => (i.match.matchedFields || []).includes(f)));
}
