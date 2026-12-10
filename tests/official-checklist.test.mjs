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
