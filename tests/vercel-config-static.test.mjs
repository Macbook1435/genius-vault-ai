// Vercel reads each function's `export const config = { ... }` WITHOUT running the code, and accepts only literal
// values (2026-12-10: `maxDuration: FUNCTION_MAX_DURATION_S` failed the build with "Unhandled type: Identifier",
// while Node and every offline test were fine). This test reads the source the same way: every value in every
// api/*.js config block must be a literal, and scan.js's maxDuration must equal the timing module's limit.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { FUNCTION_MAX_DURATION_S } from "../api/_lib/scan-timing.js";

const LITERAL = /^(?:-?\d+(?:\.\d+)?|true|false|null|"[^"]*"|'[^']*')$/;
function configBlock(src) {
  const i = src.indexOf("export const config");
  if (i < 0) return null;
  const open = src.indexOf("{", i); let depth = 0, j = open;
  for (; j < src.length; j++) { if (src[j] === "{") depth++; else if (src[j] === "}" && --depth === 0) break; }
  return src.slice(open, j + 1).replace(/\/\/[^\n]*/g, "");
}
function values(block) { // every "key: value" whose value is not itself an object
  return [...block.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*([^,{}\n]+?)\s*(?=[,}\n])/g)].map((m) => ({ key: m[1], value: m[2].trim() }));
}
test("every api/*.js config block holds only literal values (what Vercel's static reader accepts)", () => {
  const files = readdirSync(new URL("../api/", import.meta.url)).filter((f) => f.endsWith(".js"));
  let checked = 0;
  for (const f of files) {
    const block = configBlock(readFileSync(new URL(`../api/${f}`, import.meta.url), "utf8"));
    if (!block) continue;
    for (const { key, value } of values(block)) { assert.match(value, LITERAL, `${f}: config.${key} = ${value} is not a literal`); checked++; }
  }
  assert.ok(checked > 0);
});
test("api/scan.js maxDuration is the literal 60 and matches the timing module", () => {
  const block = configBlock(readFileSync(new URL("../api/scan.js", import.meta.url), "utf8"));
  const v = values(block).find((x) => x.key === "maxDuration");
  assert.ok(v, "maxDuration present");
  assert.equal(Number(v.value), FUNCTION_MAX_DURATION_S);
});
test("the check catches the 2026-12-10 build failure", () => {
  const bad = configBlock("export const config = {\n  api: { bodyParser: false },\n  maxDuration: FUNCTION_MAX_DURATION_S,\n};");
  assert.ok(values(bad).some((x) => !LITERAL.test(x.value)));
});
