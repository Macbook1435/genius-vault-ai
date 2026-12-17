// Stage one (model migration, Phase A): the 15 saved live readings in test/fixtures replay offline through
// pipeline v2 without errors, and their results match the recorded baseline (tests/replay-baseline.json).
// No AI, network or database. Before this test existed, test/replay.mjs crashed on the first fixture
// (a checklist "subset not established" answer was read as a match) and nothing noticed, because it was not in CI.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { runPipelineV2 } from "../api/_lib/pipeline-v2.js";

const dir = new URL("../test/fixtures/", import.meta.url).pathname;
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
const baseline = JSON.parse(fs.readFileSync(new URL("./replay-baseline.json", import.meta.url), "utf8"));
const replay = async (f) => {
  const fx = JSON.parse(fs.readFileSync(dir + f, "utf8"));
  return runPipelineV2({ scan: fx.scanV1, raw: fx.raw, verification: fx.verification, serialImage: fx.serialImage, tiebreak: null });
};
const shape = (r) => ({
  cardNumber: r.scan.cardNumber ?? null, parallel: r.scan.parallel ?? null,
  subset: r.subset ? { id: r.subset.id, status: r.subset.status } : null,
  fields: Object.fromEntries(Object.entries(r.pipeline.fields).map(([k, v]) => [k, { value: v.value, status: v.status }])),
});

test("all 15 saved live readings are present", () => {
  assert.equal(files.length, 15, files.join(", "));
  assert.deepEqual(Object.keys(baseline).sort(), files);
});

for (const f of files) {
  test(`replay ${f}: runs without error and matches the baseline`, async () => {
    const r = await replay(f);
    assert.deepEqual(shape(r), baseline[f]);
  });
}

test("an undecided checklist subset is reported as not established, and the parallel is never confirmed", async () => {
  let seen = 0;
  for (const f of files) {
    const r = await replay(f);
    if (r.subset && r.subset.id === null) {
      seen++;
      assert.match(r.subset.status, /^(attribute_unknown|evidence_conflict)$/, f);
      assert.notEqual(r.pipeline.fields.parallel.status, "confirmed", f);
      assert.match(r.pipeline.fields.parallel.basis, /subset not established/i, f);
    }
  }
  assert.ok(seen >= 1, "at least one saved reading exercises the undecided-subset case (the Jaxson Dart cards do)");
});

test("missing detail check (no 'combined' read) never confirms a base card", async () => {
  // Take saved readings, drop the detail check, and replay: missing evidence must not become "Base, confirmed".
  for (const f of files) {
    const fx = JSON.parse(fs.readFileSync(dir + f, "utf8"));
    const raw = { ...(fx.raw || {}), combined: null };
    const r = await runPipelineV2({ scan: fx.scanV1, raw, verification: fx.verification, serialImage: fx.serialImage, tiebreak: null });
    const p = r.pipeline.fields.parallel;
    assert.ok(!(p.value === "Base" && p.status === "confirmed"), `${f}: base confirmed without the detail check`);
  }
});
