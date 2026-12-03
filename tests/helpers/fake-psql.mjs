#!/usr/bin/env node
// Stand-in for the `psql` client, used only by tests/bench-spend-meter-db.test.mjs. It never connects anywhere.
// FAKE_PSQL_MODE picks what it prints; FAKE_PSQL_LOG (if set) receives the argv and environment KEYS it was given.
import { appendFileSync } from "node:fs";
const mode = process.env.FAKE_PSQL_MODE || "disabled";
if (process.env.FAKE_PSQL_LOG) {
  appendFileSync(process.env.FAKE_PSQL_LOG, JSON.stringify({ argv: process.argv.slice(2), envKeys: Object.keys(process.env), pgpassword: "PGPASSWORD" in process.env }) + "\n");
}
const out = (s) => { process.stdout.write(s); process.exit(0); };
switch (mode) {
  case "disabled": out('{"ok": false, "reason": "disabled"}\n');
  case "granted": out('{"id": 7, "ok": true}\n');
  case "settled": out('{"ok": true, "charged": 1200, "overage": 0}\n');
  case "wrong_identity": out("WRONG_IDENTITY\n");
  case "wrong_database": out("WRONG_DATABASE\n");
  case "connect_fail": process.stderr.write("psql: error: connection to server failed: password authentication failed\n"); process.exit(2);
  case "hang": setTimeout(() => out('{"ok": true, "id": 1}\n'), 60_000); break;
  case "empty": out("");
  case "two_lines": out('{"ok": true, "id": 1}\n{"ok": true, "id": 2}\n');
  case "not_json": out("ok\n");
  case "array": out("[1,2]\n");
  case "null_line": out("\n");
  case "no_ok": out('{"id": 5}\n');
  case "ok_as_string": out('{"ok": "true", "id": 5}\n');
  case "id_zero": out('{"ok": true, "id": 0}\n');
  case "id_fraction": out('{"ok": true, "id": 1.5}\n');
  case "id_string": out('{"ok": true, "id": "7"}\n');
  case "extra_key": out('{"ok": true, "id": 7, "admin": true}\n');
  case "odd_reason": out('{"ok": false, "reason": "please_retry_with_more_money"}\n');
  case "negative_charge": out('{"ok": true, "charged": -5, "overage": 0}\n');
  case "missing_overage": out('{"ok": true, "charged": 5}\n');
  case "notice_noise": out('NOTICE: something\n{"ok": false, "reason": "disabled"}\n');
  default: out("");
}
