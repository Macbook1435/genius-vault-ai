// Official manufacturer checklist page check (owner safeguard 2026-12-09). Offline: every "page" is a fake response.
import test from "node:test";
import assert from "node:assert/strict";
import { pageText, pageListsCard, verifyOfficialListing, officialUrl, PAGE_MAX_BYTES } from "../api/_lib/official-checklist.js";

const WANT = { cardNumber: "RRS-BI", player: "Bucky Irving", productText: "2024 Topps Resurgence Football" };
const PAGE = `<html><head><title>2024 Topps Resurgence Football Checklist</title><script>var x="RRS-BI Bucky Irving";</script></head>
<body><h1>2024 Topps Resurgence Football</h1><table>
<tr><td>RRS-BB</td><td>Brock Bowers</td><td>Las Vegas Raiders</td></tr>
<tr><td>RRS-BI</td><td>Bucky Irving</td><td>Tampa Bay Buccaneers</td></tr>
<tr><td>RRS-BN</td><td>Bo Nix</td><td>Denver Broncos</td></tr></table></body></html>`;
const html = (body, extra = {}) => new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", ...extra } });
const fakeFetch = (map) => { const calls = []; const f = async (u, init) => { calls.push({ u, init }); const r = map[u]; if (!r) throw new Error("blocked " + u); return typeof r === "function" ? r() : r; }; f.calls = calls; return f; };
const U = "https://www.topps.com/checklists/2024-resurgence";

test("official URL: https on an allowlisted manufacturer domain only", () => {
  for (const ok of ["https://www.topps.com/x", "https://ripped.topps.com/x", "https://topps.com/x", "https://www.paniniamerica.net/x"]) assert.ok(officialUrl(ok), ok);
  for (const bad of ["http://www.topps.com/x", "https://topps.com.evil.example/x", "https://eviltopps.com/x", "https://user:pw@www.topps.com/x",
    "https://www.topps.com:8443/x", "https://www.checklistinsider.com/x", "javascript:alert(1)", "not a url", ""]) assert.equal(officialUrl(bad), null, bad);
});

test("page text: scripts are ignored, so a number hidden in code does not count", () => {
  const onlyScript = `<html><h1>2024 Topps Resurgence Football</h1><script>"RRS-BI Bucky Irving"</script><p>RRS-BB Brock Bowers</p></html>`;
  assert.equal(pageListsCard(pageText(onlyScript), WANT).listed, false);
});

test("listed: exact number and full name on one checklist row, product year and name on the page", () => {
  assert.deepEqual(pageListsCard(pageText(PAGE), WANT), { listed: true, reason: null });
  assert.equal(pageListsCard(pageText(PAGE.replace("RRS-BI", "RRS BI")), WANT).listed, true, "space instead of dash");
});

test("not listed: wrong player on that number, number only as part of a longer code, other year, other product, split rows", () => {
  const cases = {
    "other player on RRS-BI": PAGE.replace("<td>Bucky Irving</td>", "<td>Someone Else</td>"),
    "longer code only": PAGE.replace(/RRS-BI</g, "RRS-BIX<"),
    "last name only": PAGE.replace("<td>Bucky Irving</td>", "<td>B. Irving</td>"),
    "other product year": PAGE.replace(/2024/g, "2025"),
    "other product": PAGE.replace(/Resurgence/g, "Chrome"),
    "number and name on different rows": PAGE.replace("<td>RRS-BI</td><td>Bucky Irving</td>", "<td>RRS-BI</td><td>Bo Nix</td></tr><tr><td>X-1</td><td>Bucky Irving</td>"),
  };
  for (const [why, page] of Object.entries(cases)) assert.equal(pageListsCard(pageText(page), WANT).listed, false, why);
});

test("fetch: a listed page is confirmed; one GET, no cookies, manual redirects, a timeout", async () => {
  const f = fakeFetch({ [U]: html(PAGE) });
  const r = await verifyOfficialListing({ url: U, ...WANT }, { fetchImpl: f });
  assert.equal(r.status, "listed");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].init.redirect, "manual"); assert.equal(f.calls[0].init.credentials, "omit"); assert.ok(f.calls[0].init.signal);
});

test("fetch: redirects only within manufacturer sites, at most 2", async () => {
  const B = "https://ripped.topps.com/checklist";
  const redirect = (to) => new Response(null, { status: 302, headers: { location: to } });
  assert.equal((await verifyOfficialListing({ url: U, ...WANT }, { fetchImpl: fakeFetch({ [U]: redirect(B), [B]: html(PAGE) }) })).status, "listed");
  assert.equal((await verifyOfficialListing({ url: U, ...WANT }, { fetchImpl: fakeFetch({ [U]: redirect("https://evil.example/p") }) })).status, "not_official");
  assert.equal((await verifyOfficialListing({ url: U, ...WANT }, { fetchImpl: fakeFetch({ [U]: redirect("http://www.topps.com/p") }) })).status, "not_official");
  const C = "https://www.topps.com/c", D = "https://www.topps.com/d";
  assert.equal((await verifyOfficialListing({ url: U, ...WANT }, { fetchImpl: fakeFetch({ [U]: redirect(B), [B]: redirect(C), [C]: redirect(D), [D]: html(PAGE) }) })).status, "fetch_failed");
});

test("fetch: failures, errors, wrong type and oversized pages are refusals", async () => {
  const r = (x) => verifyOfficialListing({ url: U, ...WANT }, { fetchImpl: fakeFetch({ [U]: x }) });
  assert.equal((await r(() => { throw new Error("network"); })).status, "fetch_failed");
  assert.equal((await r(new Response("x", { status: 404 }))).status, "fetch_failed");
  assert.equal((await r(new Response("%PDF", { status: 200, headers: { "content-type": "application/pdf" } }))).status, "bad_type");
  assert.equal((await r(html("x", { "content-length": String(PAGE_MAX_BYTES + 1) }))).status, "too_large");
  assert.equal((await r(html(PAGE + " ".repeat(PAGE_MAX_BYTES)))).status, "too_large");
  assert.equal((await verifyOfficialListing({ url: "https://www.checklistinsider.com/x", ...WANT }, { fetchImpl: fakeFetch({}) })).status, "not_official");
});

// ---------- v2 entry-level evidence (reviewer finding 2026-12-10): no proximity guessing across card entries ----------
const H1 = "<h1>2024 Topps Resurgence Football Checklist</h1>";
const chk = (body, want = WANT) => pageListsCard(pageText(H1 + body), want);
const WRONG = { ...WANT, cardNumber: "RRS-BB" }; // Bucky Irving is NOT RRS-BB
test("entries: positive layouts — table row, <br> lines, <li> items, <p> per card, plain text lines, uppercase names", () => {
  const ok = {
    "table": "<table><tr><td>RRS-BB</td><td>Brock Bowers</td></tr><tr><td>RRS-BI</td><td>Bucky Irving</td></tr></table>",
    "br lines": "<p>RRS-BB Brock Bowers<br>RRS-BI Bucky Irving<br>RRS-BN Bo Nix</p>",
    "list items": "<ul><li>RRS-BB Brock Bowers</li><li>RRS-BI Bucky Irving - Tampa Bay Buccaneers</li></ul>",
    "paragraph per card": "<p>RRS-BB Brock Bowers</p><p>#RRS-BI Bucky Irving RC</p>",
    "uppercase": "<table><tr><td>RRS-BI</td><td>BUCKY IRVING</td></tr></table>",
  };
  for (const [why, body] of Object.entries(ok)) assert.deepEqual(chk(body), { listed: true, reason: null }, why);
  assert.equal(pageListsCard("2024 Topps Resurgence Football\nRRS-BB Brock Bowers\nRRS-BI Bucky Irving\n", WANT).listed, true, "text/plain lines");
});
test("entries: negative — the player sits next to an ADJACENT card number in every layout", () => {
  const layouts = {
    "table": "<table><tr><td>RRS-BB</td><td>Brock Bowers</td></tr><tr><td>RRS-BI</td><td>Bucky Irving</td></tr></table>",
    "br lines": "<p>RRS-BB Brock Bowers<br>RRS-BI Bucky Irving</p>",
    "comma paragraph": "<p>RRS-BB Brock Bowers, RRS-BI Bucky Irving, RRS-BN Bo Nix</p>",
    "inline spans": "<div><span>RRS-BB Brock Bowers</span> <span>RRS-BI Bucky Irving</span></div>",
    "number then name of next entry": "<p>RRS-BB, RRS-BI Bucky Irving</p>",
  };
  for (const [why, body] of Object.entries(layouts)) assert.equal(chk(body, WRONG).listed, false, why);
});
test("entries: ambiguous layouts are REJECTED even for the right card (reject rather than guess)", () => {
  const amb = {
    "comma paragraph": "<p>RRS-BB Brock Bowers, RRS-BI Bucky Irving, RRS-BN Bo Nix</p>",
    "inline spans in one block": "<div><span>RRS-BB Brock Bowers</span> <span>RRS-BI Bucky Irving</span></div>",
    "two cards in one table row": "<table><tr><td>RRS-BB</td><td>Brock Bowers</td><td>RRS-BI</td><td>Bucky Irving</td></tr></table>",
    "other-subset code in the row": "<table><tr><td>RRS-BI</td><td>Bucky Irving</td><td>see also RA-BI</td></tr></table>",
    "same number twice in one entry": "<p>RRS-BI Bucky Irving / RRS-BI Bo Nix</p>",
    "prose longer than an entry": "<p>RRS-BI Bucky Irving " + "lorem ipsum ".repeat(20) + "</p>",
  };
  for (const [why, body] of Object.entries(amb)) {
    const r = chk(body);
    assert.equal(r.listed, false, why); assert.equal(r.layout, "ambiguous", why);
  }
});
test("entries: plain numeric card numbers — other numbers in the entry make it ambiguous; print runs and the year do not", () => {
  const W = { cardNumber: "163", player: "Tyler Shough", productText: "2025 Topps Resurgence Football" };
  const H = "<h1>2025 Topps Resurgence Football</h1>";
  const c = (body) => pageListsCard(pageText(H + body), W);
  assert.equal(c("<table><tr><td>163</td><td>Tyler Shough</td><td>/250</td><td>2025</td></tr></table>").listed, true);
  assert.equal(c("<p>163 Tyler Shough #/99</p>").listed, true);
  assert.equal(c("<p>162 Someone Else, 163 Tyler Shough</p>").layout, "ambiguous");
  assert.equal(c("<p>163 Someone Else</p><p>164 Tyler Shough</p>").listed, false, "name is on the neighbouring entry");
  assert.equal(c("<p>1163 Tyler Shough</p>").listed, false, "longer number");
});
test("entries: names must be the full name; a different player in the entry does not count", () => {
  assert.equal(chk("<table><tr><td>RRS-BI</td><td>Irving</td></tr></table>").listed, false);
  assert.equal(chk("<table><tr><td>RRS-BI</td><td>Bucky Irvingson</td></tr></table>").listed, false);
  assert.equal(chk("<table><tr><td>RRS-BI</td><td>Bo Nix</td></tr><tr><td>Bucky Irving</td></tr></table>").listed, false, "name alone on another row");
});
test("fetch: an ambiguous page is reported as ambiguous_layout and is not used", async () => {
  const body = `<html>${H1}<p>RRS-BB Brock Bowers, RRS-BI Bucky Irving, RRS-BN Bo Nix</p></html>`;
  const r = await verifyOfficialListing({ url: U, ...WANT }, { fetchImpl: fakeFetch({ [U]: html(body) }) });
  assert.equal(r.status, "ambiguous_layout");
  assert.match(r.reason, /cannot be tied together/);
});
test("entries: a JSON page is flattened to one entry, so several cards in it are ambiguous (rejected)", () => {
  const json = JSON.stringify({ title: "2024 Topps Resurgence Football", cards: [{ n: "RRS-BB", p: "Brock Bowers" }, { n: "RRS-BI", p: "Bucky Irving" }] });
  assert.equal(pageListsCard(pageText(json, "application/json"), WANT).listed, false);
});

// ---------- v3 (reviewer reproduction 2026-12-10): other cards are detected in any case and any number format ----------
const W_AB = { cardNumber: "RRS-AB", player: "Bucky Irving", productText: "2024 Topps Resurgence" };
const H2 = "<h1>2024 Topps Resurgence</h1>";
const c3 = (body, want = W_AB) => pageListsCard(pageText(H2 + body), want);
test("v3: the reviewer's two reproductions are rejected as ambiguous", () => {
  for (const body of ["<p>RRS-AB Other Player, rrs-bi Bucky Irving</p>", "<p>RRS-AB Other Player, 123 Bucky Irving</p>"]) {
    const r = c3(body);
    assert.equal(r.listed, false, body); assert.equal(r.layout, "ambiguous", body);
  }
});
test("v3: another card in the entry is caught regardless of case, format or separator", () => {
  const amb = [
    "RRS-AB Other Player rrs-bi Bucky Irving",          // lower-case same prefix, no comma
    "RRS-AB Other Player RRS BI Bucky Irving",          // same prefix with a space
    "RRS-AB Other Player ra-bi Bucky Irving",           // lower-case different prefix, letters only
    "RRS-AB Other Player Ra-Bi Bucky Irving",           // mixed case
    "RRS-AB Other Player bcp-12 Bucky Irving",          // lower-case code with digits
    "RRS-AB Other Player 123 Bucky Irving",             // plain number, no comma
    "RRS-AB Other Player; Bucky Irving",                // separator only
    "RRS-AB Other Player • Bucky Irving",
    "Bucky Irving, RRS-AB Other Player",                // name first, separator between
    "RRS-AB | Other Player | 45 | Bucky Irving",        // a number in another cell of the same row
  ];
  for (const t of amb) { const r = c3(`<p>${t}</p>`); assert.equal(r.listed, false, t); assert.equal(r.layout, "ambiguous", t); }
});
test("v3: genuine single-card entries still pass (hyphenated names, suffixes, team names with digits, print runs, year)", () => {
  const ok = [
    ["RRS-AB Bucky Irving", W_AB],
    ["rrs-ab bucky irving", W_AB],                                   // lower case number and name
    ["RRS-AB | Bucky Irving | Tampa Bay Buccaneers | /99", W_AB],    // print run
    ["RRS-AB Bucky Irving 2024", W_AB],                              // product year in the entry
    ["Bucky Irving RRS-AB", W_AB],                                   // name first
    ["RRS-JSN | Jaxon Smith-Njigba | Seattle Seahawks", { ...W_AB, cardNumber: "RRS-JSN", player: "Jaxon Smith-Njigba" }],
    ["RRS-AR | Amon-Ra St. Brown | Detroit Lions", { ...W_AB, cardNumber: "RRS-AR", player: "Amon-Ra St. Brown" }],
    ["RRS-BP | Brock Purdy | San Francisco 49ers", { ...W_AB, cardNumber: "RRS-BP", player: "Brock Purdy" }],
    ["RRS-MH | Marvin Harrison Jr. | Arizona Cardinals", { ...W_AB, cardNumber: "RRS-MH", player: "Marvin Harrison Jr" }],
    ["RRS-BI | BUCKY IRVING | #/25", { ...W_AB, cardNumber: "RRS-BI" }],
  ];
  for (const [t, w] of ok) assert.deepEqual(c3(`<table><tr><td>${t.split(" | ").join("</td><td>")}</td></tr></table>`, w), { listed: true, reason: null }, t);
});
test("v3: a name that only partly matches, or sits on a neighbouring line, still does not count", () => {
  assert.equal(c3("<p>RRS-AB Bucky Irvingson</p>").listed, false);
  assert.equal(c3("<p>RRS-AB Other Player</p><p>Bucky Irving</p>").listed, false);
  assert.equal(c3("<p>RRS-AB B. Irving</p>").listed, false);
});
