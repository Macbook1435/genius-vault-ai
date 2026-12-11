// Product year by player + traits from complete published checklists, for cards whose number cannot be read
// (2026-12-11, reviewer direction: fix product-year identification for all cards with reliable checklist evidence).
// Offline: real Resurgence data loaded from tools/checklists/cardlists, plus synthetic products for the general rule.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localPlayerYearLookup, lookupReleaseYear } from "../api/_lib/identity-year-lookup.js";
import { PRODUCTS } from "../api/_data/checklists/index.js";
import { readCardList } from "../tools/checklists/card-list.mjs";

const RES = { brand: "TOPPS", set: "Resurgence Football", copyrightYear: 2025 };
const bucky = (over = {}) => ({ ...RES, player: "BUCKY IRVING", autograph: true, rookie: true, memorabilia: false, ...over });

test("real data: Bucky Irving, rookie non-relic autograph, © 2025 → 2024 Resurgence Rookie Signatures (RRS-BI)", () => {
  const r = localPlayerYearLookup(bucky(), PRODUCTS);
  assert.equal(r.status, "matched", JSON.stringify(r));
  assert.equal(r.year, 2024);
  assert.equal(r.card.number, "RRS-BI");
  assert.equal(r.card.set, "Resurgence Rookie Signatures");
  assert.match(r.card.listSource, /^https:\/\/www\.tcdb\.com\//);
  // what it searched: the non-relic rookie autograph sets of both editions, and no relic sets
  assert.deepEqual(r.searched.sort(), ["2024-topps-resurgence-football/rookie_auto", "2025-topps-resurgence-football/neon_initiates", "2025-topps-resurgence-football/rookie_auto"]);
});
test("real data: the opposite case — a 2025 rookie (Ashton Jeanty) with the same traits → 2025", () => {
  const r = localPlayerYearLookup(bucky({ player: "Ashton Jeanty" }), PRODUCTS);
  assert.equal(r.status, "matched"); assert.equal(r.year, 2025);
});
test("real data: rookie NOT read → the 2025 veteran autographs (Bucky Irving #94) could hold it, no list on file → no decision", () => {
  const r = localPlayerYearLookup(bucky({ rookie: undefined }), PRODUCTS);
  assert.equal(r.status, "no_complete_local_list");
  assert.ok(r.missing.includes("2025-topps-resurgence-football/base_auto"), JSON.stringify(r.missing));
});
test("real data: read as a veteran (rookie false) or as a relic → sets without complete lists → no decision", () => {
  assert.equal(localPlayerYearLookup(bucky({ rookie: false }), PRODUCTS).status, "no_complete_local_list");
  assert.equal(localPlayerYearLookup(bucky({ memorabilia: true }), PRODUCTS).status, "no_complete_local_list");
  assert.equal(localPlayerYearLookup(bucky({ memorabilia: undefined }), PRODUCTS).status, "no_complete_local_list");
});
test("real data: a player in neither edition's lists → no_match (nothing invented)", () => {
  assert.equal(localPlayerYearLookup(bucky({ player: "Someone Notreal" }), PRODUCTS).status, "no_match");
});
test("real data: © 2024 → the 2023 edition is not registered → no decision", () => {
  assert.equal(localPlayerYearLookup(bucky({ copyrightYear: 2024 }), PRODUCTS).status, "no_complete_local_list");
});
test("names: full name only — last name, first name or a longer name do not match", () => {
  for (const player of ["IRVING", "Bucky", "Bucky Irvingson"]) assert.notEqual(localPlayerYearLookup(bucky({ player }), PRODUCTS).status, "matched", player);
  assert.equal(localPlayerYearLookup(bucky({ player: "Bucky Irving Jr." }), PRODUCTS).status, "matched", "suffixes are ignored, as everywhere");
});
test("other brands or sets never borrow these lists", () => {
  assert.equal(localPlayerYearLookup(bucky({ brand: "Panini" }), PRODUCTS).status, "no_complete_local_list");
  assert.equal(localPlayerYearLookup(bucky({ set: "Chrome" }), PRODUCTS).status, "no_complete_local_list");
});

// ---------- general rule on synthetic products ----------
const sub = (id, o) => ({ id, label: id, numberFormats: [{ regex: "^X-\\d+$" }], ...o });
const prod = (year, subsets) => ({ id: `p${year}`, year, brand: "Acme", brandAliases: [], product: "Volt", label: `${year} Acme Volt`, subsets });
const full = (cards) => ({ cards: cards.map(([number, player]) => ({ number, player })), cardsComplete: true });
const want = (o = {}) => ({ player: "Pat Doe", brand: "Acme", set: "Volt", copyrightYear: 2025, autograph: true, rookie: true, memorabilia: false, ...o });
test("synthetic: the player in BOTH years' candidate lists → ambiguous", () => {
  const P = [prod(2024, [sub("ra", { auto: true, rookie: true, relic: false, ...full([["X-1", "Pat Doe"]]) })]),
    prod(2025, [sub("ra", { auto: true, rookie: true, relic: false, ...full([["X-9", "Pat Doe"]]) })])];
  const r = localPlayerYearLookup(want(), P);
  assert.equal(r.status, "ambiguous"); assert.deepEqual([...new Set(r.candidates.map((c) => c.year))].sort(), [2024, 2025]);
});
test("synthetic: one candidate set without a complete list → no decision, even if another list has the player", () => {
  const P = [prod(2024, [sub("ra", { auto: true, rookie: true, relic: false, ...full([["X-1", "Pat Doe"]]) })]),
    prod(2025, [sub("ra", { auto: true, rookie: true, relic: false, cards: [], cardsComplete: false })])];
  assert.equal(localPlayerYearLookup(want(), P).status, "no_complete_local_list");
});
test("synthetic: a set whose relic status is unknown stays a candidate for a non-relic card", () => {
  const P = [prod(2024, [sub("ra", { auto: true, rookie: true, relic: false, ...full([["X-1", "Pat Doe"]]) })]),
    prod(2025, [sub("mystery", { auto: true, rookie: true })])]; // relic unknown, no list
  const r = localPlayerYearLookup(want(), P);
  assert.equal(r.status, "no_complete_local_list"); assert.deepEqual(r.missing, ["p2025/mystery"]);
});
test("synthetic: only the © year registered (year before missing) → no decision", () => {
  const P = [prod(2025, [sub("ra", { auto: true, rookie: true, relic: false, ...full([["X-1", "Pat Doe"]]) })])];
  assert.equal(localPlayerYearLookup(want(), P).status, "no_complete_local_list");
});
test("synthetic: a later edition than the © year is never considered", () => {
  const P = [prod(2024, [sub("ra", { auto: true, rookie: true, relic: false, ...full([["X-1", "Pat Doe"]]) })]),
    prod(2025, [sub("ra", { auto: true, rookie: true, relic: false, ...full([["X-2", "Other"]]) })]),
    prod(2026, [sub("ra", { auto: true, rookie: true, relic: false, ...full([["X-3", "Pat Doe"]]) })])];
  const r = localPlayerYearLookup(want(), P);
  assert.equal(r.status, "matched"); assert.equal(r.year, 2024);
});
test("lookupReleaseYear: no number → never calls the catalog, even when it is available", async () => {
  let called = 0;
  const r = await lookupReleaseYear(bucky({ number: null }), { fetchCards: async () => { called++; return []; } });
  assert.equal(r.status, "matched"); assert.equal(r.year, 2024); assert.equal(called, 0);
});
test("lookupReleaseYear: owner redemption evidence still comes first", async () => {
  const r = await lookupReleaseYear(bucky({ number: null }), { evidence: { kind: "redemption", text: "2024 Topps Resurgence Football" } });
  assert.equal(r.status, "matched"); assert.equal(r.source, "redemption"); assert.equal(r.year, 2024);
});

// ---------- list completeness (tools/checklists/build.mjs readCardList) ----------
const tmp = (body) => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cl-")), "l.txt"); fs.writeFileSync(f, body); return f; };
const S = { numberFormats: [{ regex: "^RRS-[A-Z]{2,5}$" }] };
test("card list: complete only with https source, exact stated count, no duplicates, numbers in format", () => {
  const ok = readCardList(tmp("SOURCE: https://x.example/list\nSTATED_COUNT: 2\nRRS-AA | A One\nRRS-BB | B Two\n"), S);
  assert.equal(ok.cardsComplete, true);
  const short = readCardList(tmp("SOURCE: https://x.example/list\nSTATED_COUNT: 3\nRRS-AA | A One\nRRS-BB | B Two\n"), S);
  assert.equal(short.cardsComplete, false); assert.match(short.cardsProblems.join(), /holds 2 cards, source states 3/);
  assert.equal(readCardList(tmp("SOURCE: https://x.example/l\nSTATED_COUNT: 2\nRRS-AA | A\nRRS-AA | B\n"), S).cardsComplete, false);
  assert.equal(readCardList(tmp("SOURCE: https://x.example/l\nSTATED_COUNT: 1\n101 | A\n"), S).cardsComplete, false);
  assert.equal(readCardList(tmp("SOURCE: http://x.example/l\nSTATED_COUNT: 1\nRRS-AA | A\n"), S).cardsComplete, false);
  assert.equal(readCardList(tmp("STATED_COUNT: 1\nRRS-AA | A\n"), S).cardsComplete, false);
});
test("shipped lists: every loaded list is complete and matches its stated count", () => {
  const loaded = PRODUCTS.flatMap((p) => p.subsets.filter((s) => s.cards).map((s) => ({ id: `${p.id}/${s.id}`, s })));
  assert.equal(loaded.length, 3);
  for (const { id, s } of loaded) { assert.equal(s.cardsComplete, true, id); assert.equal(s.cards.length, s.cardsStatedCount, id); }
});
