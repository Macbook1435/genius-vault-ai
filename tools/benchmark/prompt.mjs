// The ONE identification question every benchmark model receives, word for word (blind and identical for every
// model), plus a strict parser for the answer. Draft for ChatGPT's review: changing this text after phase 1 starts
// is not allowed (benchmark plan, section 2).
//
// The question never mentions the owner's labels, other models' answers, catalog guesses, prices or the card's
// identity. It asks every model to mark each field "confirmed" only if it can READ or clearly SEE it on this card
// in these photos, and "cannot_confirm" otherwise. That way a model can neither pass by refusing (scored as
// abstaining) nor by guessing (a confirmed wrong value is a hard fail).

export const FIELDS = Object.freeze(["player", "team", "year", "brand", "set", "insert", "card_number", "parallel", "serial_number", "autograph", "rookie", "memorabilia"]);
const BOOL_FIELDS = new Set(["autograph", "rookie", "memorabilia"]);
export const PROMPT_VERSION = "phase1-v1";

export const IDENTIFY_PROMPT = `You are identifying one sports trading card from photos of it (front, then back).
Report what is printed on or clearly visible on THIS card in THESE photos. Do not fill in anything from memory of
checklists, from what a card like this usually is, or from guesses. If a detail is hidden, blurry, cut off, under a
sticker or glare, or not printed, mark it "cannot_confirm".

Reply with ONLY one JSON object, no other text, in exactly this shape:
{
  "player":        {"value": string or null, "status": "confirmed" or "cannot_confirm"},
  "team":          {"value": string or null, "status": "confirmed" or "cannot_confirm"},
  "year":          {"value": string or null, "status": "confirmed" or "cannot_confirm"},
  "brand":         {"value": string or null, "status": "confirmed" or "cannot_confirm"},
  "set":           {"value": string or null, "status": "confirmed" or "cannot_confirm"},
  "insert":        {"value": string or null, "status": "confirmed" or "cannot_confirm"},
  "card_number":   {"value": string or null, "status": "confirmed" or "cannot_confirm"},
  "parallel":      {"value": string or null, "status": "confirmed" or "cannot_confirm"},
  "serial_number": {"value": string or null, "status": "confirmed" or "cannot_confirm"},
  "autograph":     {"value": true, false or null, "status": "confirmed" or "cannot_confirm"},
  "rookie":        {"value": true, false or null, "status": "confirmed" or "cannot_confirm"},
  "memorabilia":   {"value": true, false or null, "status": "confirmed" or "cannot_confirm"},
  "verified": true or false,
  "notes": string (at most 200 characters)
}
Rules:
- "confirmed" means you can read or clearly see it on this card in these photos. A confirmed field must have a value.
- year: the year of the card's set as printed on the card (for example in the set or copyright line).
- set: the product/set name printed on the card. insert: a named subset or insert printed on the card, else null.
- parallel: the name of the parallel/variation ONLY if printed or unmistakable; colour alone is not enough. If the
  card looks like an ordinary base card, use null with "cannot_confirm" unless "base" is certain.
- serial_number: the stamped serial exactly as printed, digits and slash only (for example "012/199"). Read every
  digit; if any digit is unclear, mark "cannot_confirm". If the card has no serial number, use null.
- verified: true ONLY if you are certain of the whole identity (player, year, set, card number, and serial number
  and parallel where the card has them) from these photos. Otherwise false.`;

const STATUSES = new Set(["confirmed", "cannot_confirm"]);

// Returns { ok: true, answer } or { ok: false, error }. Strict: anything off-schema is invalid (counts against
// completeness; the runner's single shared retry applies).
export function parseAnswer(text) {
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "empty" };
  let s = text.trim();
  const fence = s.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/);
  if (fence) s = fence[1].trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return { ok: false, error: "not_a_single_json_object" };
  let a;
  try { a = JSON.parse(s); } catch { return { ok: false, error: "bad_json" }; }
  if (!a || typeof a !== "object" || Array.isArray(a)) return { ok: false, error: "not_object" };
  const want = new Set([...FIELDS, "verified", "notes"]);
  for (const k of Object.keys(a)) if (!want.has(k)) return { ok: false, error: `unexpected_key:${k}` };
  for (const f of FIELDS) {
    const v = a[f];
    if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: `missing:${f}` };
    if (Object.keys(v).some((k) => k !== "value" && k !== "status")) return { ok: false, error: `bad_field_keys:${f}` };
    if (!STATUSES.has(v.status)) return { ok: false, error: `bad_status:${f}` };
    if (BOOL_FIELDS.has(f)) { if (!(v.value === true || v.value === false || v.value === null)) return { ok: false, error: `bad_value:${f}` }; }
    else if (!(v.value === null || (typeof v.value === "string" && v.value.trim() && v.value.length <= 120))) return { ok: false, error: `bad_value:${f}` };
    if (v.status === "confirmed" && v.value === null && f !== "serial_number") return { ok: false, error: `confirmed_without_value:${f}` };
    if (f === "serial_number" && typeof v.value === "string" && !/^\d{1,5}\/\d{1,5}$/.test(v.value.trim())) return { ok: false, error: "bad_serial_format" };
  }
  if (typeof a.verified !== "boolean") return { ok: false, error: "bad_verified" };
  if (typeof a.notes !== "string" || a.notes.length > 200) return { ok: false, error: "bad_notes" };
  return { ok: true, answer: a };
}
