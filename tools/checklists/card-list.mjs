import fs from "fs";
import { fitsFormat } from "../../api/_lib/card-number.js";

// Per-card lists (2026-12-11): tools/checklists/cardlists/<product id>.<subset id>.txt, header lines
// "SOURCE: https://…", "STATED_COUNT: N", then one "NUMBER | PLAYER" line per card, copied from the source.
// A list counts as COMPLETE only when it holds exactly the stated number of cards, no number twice, and every number
// fits the subset's card-number format. Anything else is kept for reference but never used to decide a year.
export function readCardList(file, subset) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const head = (k) => (lines.find((l) => l.startsWith(k + ":")) || "").slice(k.length + 1).trim();
  const cards = lines.filter((l) => l.includes(" | ")).map((l) => { const [number, player] = l.split(" | ").map((x) => x.trim()); return { number, player }; });
  const stated = Number(head("STATED_COUNT"));
  const numbers = cards.map((c) => c.number.toUpperCase());
  const problems = [];
  if (!/^https:\/\//.test(head("SOURCE"))) problems.push("no https SOURCE");
  if (!Number.isInteger(stated) || stated <= 0) problems.push("no STATED_COUNT");
  else if (cards.length !== stated) problems.push(`holds ${cards.length} cards, source states ${stated}`);
  if (new Set(numbers).size !== numbers.length) problems.push("a card number appears twice");
  const bad = cards.filter((c) => !c.player || !fitsFormat(c.number, subset.numberFormats));
  if (bad.length) problems.push(`${bad.length} card number(s) do not fit the subset format (e.g. ${bad[0].number})`);
  return { cards, cardsComplete: problems.length === 0, cardsSource: head("SOURCE"), cardsStatedCount: stated || null, ...(problems.length ? { cardsProblems: problems } : {}) };
}
