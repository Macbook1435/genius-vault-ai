// Shared offline scenario builders, copied from tests/scan-pricing-pathways.test.mjs (that file keeps its own copy).
// ---------- Vision answers (what the fake AI "reads" on the card) ----------
export function card({ player = "Mason Graham", printedName = "MASON GRAHAM", number = "BCP-1", printedNumber = number,
  checkNumber = printedNumber, strongNumber = checkNumber, parallel = "Red Refractor", parallelText = parallel, color = "red", finish = "plain_refractor",
  serial = "3/5", numberedTo = 5, checkSerials = [serial, serial], yearText = "2025", copyright = "© 2025 The Topps Company, Inc.",
  setText = "Bowman Chrome", autograph = false, tiebreak = null } = {}) {
  const slash = (s) => (s ? [{ text: s, location: "front bottom right", kind: "stamped_serial" }] : []);
  const serialRead = (s) => ({ slashTexts: slash(s), stampedSerial: s, stampedSerialSide: s ? "front" : null, stampedSerialAppearance: s ? "foil" : null });
  const answers = {
    sports_card_identification: { player, year: 2025, brand: "Bowman", set: "Bowman Chrome Prospects", cardNumber: number,
      parallel, serialNumber: serial, numberedTo: serial ? numberedTo : null, autograph, notes: "", matchScore: 0.95,
      evidence: { playerNameText: printedName, cardNumberText: printedNumber, setOrBrandText: setText, yearText,
        copyrightLineText: copyright, serialNumberText: serial, parallelText } },
    combined_check: { cardNumberText: checkNumber, productName: "Bowman Chrome", parallelName: parallelText, playerNameText: printedName,
      brandNameText: "Bowman", parallelColor: color, parallelFinish: finish, ...serialRead(checkSerials[0]) },
    strong_check: { cardNumberText: strongNumber, copyrightYearText: yearText, playerNameText: printedName, ...serialRead(checkSerials[1]) },
  };
  if (tiebreak) answers.parallel_tiebreak = tiebreak;
  return answers;
}
export const baseCard = (over = {}) => card({ parallel: null, parallelText: null, color: null, finish: "no_shine", serial: null, ...over });

// ---------- Fake CardSight (catalog + pricing), answered offline ----------
export const CARD1 = { id: "card-1", name: "Mason Graham", number: "BCP-1", releaseYear: 2025, releaseName: "Bowman Chrome", setName: "Prospects", attributes: [] };
export const RED = { id: "red-id", name: "Red Refractor", numberedTo: 5 };
export const GOLD = { id: "gold-id", name: "Gold Refractor", numberedTo: 50 };
export const ORANGE = { id: "orange-id", name: "Orange Refractor", numberedTo: 25 };
const day = (n) => new Date(Date.UTC(2026, 10, 20 - n)).toISOString();
const sale = (n, title, price, parallel_id, card_id = "card-1") =>
  ({ title, price, parallel_id, card_id, listing_type: "auction", url: `https://www.ebay.com/itm/${100000 + n}`, date: day(n) });
const T = "2025 Bowman Chrome Mason Graham BCP-1";
// Sales the fake catalog holds for card-1. Only the exact parallel's raw sales may ever be priced.
const SALES = {
  "red-id": [sale(1, `${T} Red Refractor 3/5`, 500, "red-id"), sale(2, `${T} Red Refractor 1/5`, 520, "red-id"),
    sale(3, `${T} Gold Refractor /50`, 80, "red-id") /* tag says red, title says gold: must be excluded */],
  untagged: [sale(4, `${T} Red Refractor /5`, 480, null), sale(5, `${T} Gold Refractor 12/50`, 90, null),
    sale(6, `${T} Orange Refractor /25`, 150, null), sale(7, `${T}`, 12, null), sale(8, `${T} Red Refractor /5`, 9999, "red-id", "card-2")],
  "null": [sale(9, `${T}`, 10, "null"), sale(10, `${T} Prospect`, 14, "null"), sale(11, `${T} Gold Refractor 7/50`, 30, "null") /* tagged base, title names a catalog parallel: not base */],
};
export function catalog({ identify = null, cards = [CARD1], parallels = [RED, GOLD, ORANGE], info = null, sales = SALES, fail = {} } = {}) {
  return async (url) => {
    const p = url.pathname;
    if (fail[p]) return new Response("{}", { status: 500 });
    if (p === "/v1/identify/card") return { detections: identify ? [{ card: identify }] : [] };
    if (p === "/v1/catalog/cards") return { cards };
    if (p.startsWith("/v1/catalog/cards/")) {
      const c = cards.find((x) => x.id === decodeURIComponent(p.split("/").pop())) || {};
      return info || { releaseName: c.releaseName, setName: c.setName, attributes: c.attributes || [], parallels };
    }
    if (p === "/v1/pricing/search") return { results: [] };
    if (p.startsWith("/v1/pricing/")) {
      const pid = url.searchParams.get("parallel_id");
      const records = pid === null ? [...sales.untagged, ...sales["null"], ...sales["red-id"]] : sales[pid] || [];
      return { card: { name: CARD1.name, number: CARD1.number, set: { year: 2025, release: "Bowman Chrome" } }, raw: { records } };
    }
    return new Response("{}", { status: 404 });
  };
}

// A correct atomic daily store (stands in for the database function that is not approved yet).
export function dailyStore(limit = 200) { let used = 0; return { take: async (_k, n, max) => (used + n <= Math.min(max, limit) ? ((used += n), true) : false), used: () => used }; }
