// Scores a serial-compare results file against an answer key written by Gary from the PHYSICAL cards.
// Run only AFTER compare.mjs has finished: the comparison never sees the key.
// key.json: { "<card id>": { "numbered": true, "serial": "35/49" }, "<id>": { "numbered": false, "serial": null } }
// Outcome per card and version: correct | wrong (a confirmed serial that is not the printed one, or ANY serial on an
// unnumbered card) | unconfirmed | missing (no result). PASS for a version requires ZERO wrong.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export function scoreRun(results, key) {
  const out = { old: { correct: 0, wrong: 0, unconfirmed: 0, missing: 0 }, new: { correct: 0, wrong: 0, unconfirmed: 0, missing: 0 }, cards: [] };
  for (const card of results.cards || []) {
    const k = key[card.id];
    if (!k) throw new Error(`no answer key entry for card ${card.id}`);
    const row = { id: card.id, numbered: Boolean(k.numbered) };
    for (const v of ["old", "new"]) {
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
  for (const v of ["old", "new"]) out[v].pass = out[v].wrong === 0 && out[v].missing === 0;
  out.newBetter = out.new.pass && out.new.correct > out.old.correct;
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const [resultsFile, keyFile] = process.argv.slice(2);
  if (!resultsFile || !keyFile) { console.error("usage: score.mjs results.json key.json"); process.exit(2); }
  const s = scoreRun(JSON.parse(fs.readFileSync(resultsFile, "utf8")), JSON.parse(fs.readFileSync(keyFile, "utf8")));
  console.log(JSON.stringify(s, null, 1));
  process.exit(s.new.pass ? 0 : 1);
}
