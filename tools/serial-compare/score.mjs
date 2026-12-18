// Scores a serial-compare results file against an answer key written by Gary from the PHYSICAL cards.
// Run only AFTER compare.mjs has finished: the comparison never sees the key.
// key.json: { "<card id>": { "numbered": true, "serial": "35/49" }, "<id>": { "numbered": false, "serial": null } }
// Outcome per card and version: correct | wrong (a confirmed serial that is not the printed one, or ANY serial on an
// unnumbered card) | unconfirmed | missing (no result). PASS for a version requires ZERO wrong.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

// Versions come from the results file (2026-12-12: "old" and "h3"; earlier files: "old" and "new").
export function scoreRun(results, key) {
  const versions = results.versions || ["old", "new"];
  // Baseline: "old" when present; for the model-migration run (["h3", "h3_gpt6"]) it is today's pair, "h3".
  // A single-version run (new readers only) has no baseline in the file: it is compared with an earlier run by hand.
  const baseline = versions.length === 1 ? null : versions.includes("old") ? "old" : versions[0];
  const candidate = versions.length === 1 ? versions[0] : versions.find((v) => v !== baseline);
  const out = { versions, cards: [] };
  for (const v of versions) out[v] = { correct: 0, wrong: 0, unconfirmed: 0, missing: 0 };
  for (const card of results.cards || []) {
    const k = key[card.id];
    if (!k) throw new Error(`no answer key entry for card ${card.id}`);
    const row = { id: card.id, numbered: Boolean(k.numbered) };
    for (const v of versions) {
      const r = card.versions?.[v];
      let outcome;
      if (!r || r.skipped) outcome = "missing";
      else if (!r.serial) outcome = "unconfirmed";
      else if (!k.numbered) outcome = "wrong";
      else outcome = r.serial === k.serial ? "correct" : "wrong";
      out[v][outcome] += 1;
      row[v] = outcome;
    }
    out.cards.push(row);
  }
  for (const v of versions) out[v].pass = out[v].wrong === 0 && out[v].missing === 0;
  // The candidate must pass AND be at least as accurate as the baseline (same correct count, zero wrong).
  out.baseline = baseline;
  out.candidate = candidate;
  out.candidateAtLeastAsGood = baseline ? out[candidate].pass && out[candidate].correct >= out[baseline].correct : null;
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const [resultsFile, keyFile] = process.argv.slice(2);
  if (!resultsFile || !keyFile) { console.error("usage: score.mjs results.json key.json"); process.exit(2); }
  const s = scoreRun(JSON.parse(fs.readFileSync(resultsFile, "utf8")), JSON.parse(fs.readFileSync(keyFile, "utf8")));
  console.log(JSON.stringify(s, null, 1));
  process.exit(s[s.candidate].pass ? 0 : 1);
}
