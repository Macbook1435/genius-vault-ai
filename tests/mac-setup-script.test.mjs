// Offline regression tests for tools/benchmark/mac/gv-setup.sh (ChatGPT security review, 2026-12-03): the password
// file and its temporary copy must be owner-only from creation, temporary names must be unpredictable, and nothing
// may be left behind if the script stops early. Runs the real script with bash in a throwaway home folder, with a
// stand-in psql (never connects) and a wrapper around `mv` that records each file's permissions at the moment it
// is moved into place (i.e. after the password was written into it). The parent umask is 022, like a normal Mac.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = process.env.GV_SETUP_SCRIPT || join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "benchmark", "mac", "gv-setup.sh");
const PW = "Tst-9xQ:r\\Lm2-Zp7Wv4-K8nB"; // contains ':' and '\' to check escaping; test-only value
const PREFIX = "aws-1-us-west-1.pooler.supabase.com:5432:postgres:gv_bench_runner.wmnrbbhtbezrpcsxmzmx:";
const TEST_CA = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "test-only-ca.crt"); // public, no key
const CA_DEST = ".gv-bench/supabase-ca-wmnrbbhtbezrpcsxmzmx.crt";
const mode = (p) => (statSync(p).mode & 0o777).toString(8);

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), "gvhome-")); const bin = join(home, "_bin"); mkdirSync(bin);
  writeFileSync(join(bin, "psql"), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, "psql"), 0o755);
  // mv wrapper: log "<mode> <destination name>", optionally fail for one destination, else do the real move.
  writeFileSync(join(bin, "mv"), `#!/bin/bash
src="\${@: -2:1}"; dst="\${@: -1}"
m=$(stat -c %a "$src" 2>/dev/null || stat -f %Lp "$src")
echo "$m $(basename "$dst")" >> "$MV_LOG"
if [ -n "\${FAKE_MV_FAIL:-}" ] && [ "$(basename "$dst")" = "$FAKE_MV_FAIL" ]; then exit 1; fi
exec /bin/mv "$@"
`); chmodSync(join(bin, "mv"), 0o755);
  return { home, bin, log: join(home, "_mv.log") };
}
function runSetup(sb, { input = PW + "\n", env = {}, killAfterPrompt = false, ca = TEST_CA } = {}) {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", `umask 022; exec bash "${SCRIPT}"`], {
      env: { PATH: `${sb.bin}:/usr/bin:/bin`, HOME: sb.home, GV_PSQL: join(sb.bin, "psql"), MV_LOG: sb.log, ...(ca ? { GV_CA_FILE: ca } : {}), ...env },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; if (killAfterPrompt && /Paste the gv bench runner password|already saved/.test(out)) child.kill("SIGTERM"); });
    child.stderr.on("data", (d) => { out += d; });
    child.on("close", (code, signal) => resolve({ code, signal, out }));
    if (!killAfterPrompt) child.stdin.end(input);
  });
}
const leftovers = (home) => readdirSync(home).filter((f) => /^\.(pgpass|pg_service\.conf|zshrc)\..+/.test(f) || /\.tmp$/.test(f));
const filesContaining = (home, s) => readdirSync(home, { recursive: true }).filter((f) => { try { return readFileSync(join(home, f), "utf8").includes(s); } catch { return false; } });

test("S1. under a normal umask (022), the password temp file is owner-only (600) when written; final files are 600", async () => {
  const sb = sandbox();
  const r = await runSetup(sb);
  assert.equal(r.code, 0, r.out);
  const moves = readFileSync(sb.log, "utf8").trim().split("\n").map((l) => l.split(" "));
  const pg = moves.find(([, d]) => d === ".pgpass");
  assert.ok(pg, "the password file was moved into place");
  assert.equal(pg[0], "600", "temporary password copy must be 600 at the moment it holds the password");
  for (const [m] of moves) assert.equal(m, "600");
  assert.equal(mode(join(sb.home, ".pgpass")), "600");
  assert.equal(mode(join(sb.home, ".pg_service.conf")), "600");
  assert.deepEqual(leftovers(sb.home), []);
  assert.ok(!r.out.includes(PW) && !r.out.includes("9xQ"), "password never printed");
});

test("S2. temporary names are unpredictable (mktemp), never the old fixed '.pgpass.tmp'", () => {
  const src = readFileSync(SCRIPT, "utf8");
  assert.ok(!/\.tmp"/.test(src), "no fixed .tmp names");
  assert.match(src, /mktemp "\$1\.XXXXXXXX"/);
  assert.match(src, /^umask 077$/m);
  assert.match(src, /^trap cleanup EXIT$/m);
});

test("S3. password line written correctly (':' and '\\' escaped), other saved logins kept, loose 644 file tightened to 600", async () => {
  const sb = sandbox();
  writeFileSync(join(sb.home, ".pgpass"), "otherhost:5432:db:someone:keepme\n" + PREFIX + "old-password\n"); chmodSync(join(sb.home, ".pgpass"), 0o644);
  const r = await runSetup(sb); assert.equal(r.code, 0, r.out);
  const lines = readFileSync(join(sb.home, ".pgpass"), "utf8").trim().split("\n");
  assert.deepEqual(lines, ["otherhost:5432:db:someone:keepme", PREFIX + "Tst-9xQ\\:r\\\\Lm2-Zp7Wv4-K8nB"]);
  assert.equal(mode(join(sb.home, ".pgpass")), "600");
});

test("S4. failure right before the password file is moved into place: non-zero exit, no temp copy left, password nowhere on disk", async () => {
  const sb = sandbox();
  const r = await runSetup(sb, { env: { FAKE_MV_FAIL: ".pgpass" } });
  assert.notEqual(r.code, 0);
  assert.deepEqual(leftovers(sb.home), []);
  assert.deepEqual(filesContaining(sb.home, "9xQ"), [], "no file anywhere in the home folder holds the password");
});

test("S5. failure while writing the shortcuts (after the password is saved): no temp files left", async () => {
  const sb = sandbox();
  mkdirSync(join(sb.home, ".zshrc")); // a folder where the file should be → the shortcut step fails
  const r = await runSetup(sb);
  assert.notEqual(r.code, 0);
  assert.deepEqual(leftovers(sb.home), []);
  assert.equal(mode(join(sb.home, ".pgpass")), "600");
});

test("S6. stopped at the password prompt (Ctrl-C / closed window) or no password typed: nothing left behind, no password file", async () => {
  for (const opts of [{ killAfterPrompt: true }, { input: "\n" }]) {
    const sb = sandbox();
    const r = await runSetup(sb, opts);
    assert.notEqual(r.code, 0);
    assert.deepEqual(leftovers(sb.home), []);
    assert.equal(existsSync(join(sb.home, ".pgpass")), false);
  }
});

test("S7. safe to run twice; only its own blocks are replaced; other settings kept", async () => {
  const sb = sandbox();
  writeFileSync(join(sb.home, ".zshrc"), "export KEEP_ME=1\n"); chmodSync(join(sb.home, ".zshrc"), 0o644);
  writeFileSync(join(sb.home, ".pg_service.conf"), "[other]\nhost=x\n\n[gv_bench]\nhost=OLD\n");
  assert.equal((await runSetup(sb)).code, 0); assert.equal((await runSetup(sb)).code, 0);
  const rc = readFileSync(join(sb.home, ".zshrc"), "utf8");
  assert.equal(rc.match(/>>> genius vault test shortcuts >>>/g).length, 1);
  assert.match(rc, /export KEEP_ME=1/);
  assert.equal(mode(join(sb.home, ".zshrc")), "644", ".zshrc keeps its own permissions");
  const svc = readFileSync(join(sb.home, ".pg_service.conf"), "utf8");
  assert.match(svc, /\[other\]\nhost=x/); assert.equal(svc.match(/\[gv_bench\]/g).length, 1); assert.doesNotMatch(svc, /OLD/);
  assert.match(svc, new RegExp(`user=gv_bench_runner\\.wmnrbbhtbezrpcsxmzmx\\nsslmode=verify-full\\nsslrootcert=${sb.home}/\\.gv-bench/supabase-ca-wmnrbbhtbezrpcsxmzmx\\.crt\\n`));
  assert.doesNotMatch(svc, /sslmode=(require|prefer|allow|disable|verify-ca)\b/);
  assert.equal(readFileSync(join(sb.home, ".pgpass"), "utf8").trim().split("\n").length, 1);
  assert.deepEqual(leftovers(sb.home), []);
});

test("S8. isolated test project only: no production host, no other project ID, gvcheck never reserves money", () => {
  const src = readFileSync(SCRIPT, "utf8");
  assert.ok(src.includes("wmnrbbhtbezrpcsxmzmx"));
  assert.ok(!/gv_bench_reserve/.test(src), "gvcheck must not reserve");
  assert.ok(!/PGPASSWORD|password=/i.test(src.replace(/^#.*$/gm, "")), "no password on any command line or in the environment");
  const projectIds = [...new Set(src.match(/\b[a-z]{20}\b/g) || [])];
  assert.deepEqual(projectIds, ["wmnrbbhtbezrpcsxmzmx"], "the only project reference is the isolated test project");
});

test("S9. TLS: no CA certificate, or a file that isn't one (or holds a private key) → stops BEFORE anything is changed", async () => {
  const sb0 = sandbox();
  const junk = join(sb0.home, "junk.crt"); writeFileSync(junk, "not a certificate\n");
  const withKey = join(sb0.home, "withkey.crt"); writeFileSync(withKey, readFileSync(TEST_CA, "utf8") + "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n");
  for (const ca of [null, junk, withKey, join(sb0.home, "missing.crt")]) {
    const sb = sandbox();
    const r = await runSetup(sb, { ca });
    assert.notEqual(r.code, 0, String(ca));
    assert.match(r.out, /Stopped: .*(CA certificate is needed|not a certificate file)/s);
    assert.doesNotMatch(r.out, /Paste the gv bench runner password/, "the password is never asked for");
    for (const f of [".pgpass", ".pg_service.conf", CA_DEST]) assert.equal(existsSync(join(sb.home, f)), false, f);
    assert.deepEqual(leftovers(sb.home), []);
  }
});

test("S10. TLS: the CA is installed owner-only; a re-run keeps it and keeps the saved password when Return is pressed", async () => {
  const sb = sandbox();
  assert.equal((await runSetup(sb)).code, 0);
  assert.equal(readFileSync(join(sb.home, CA_DEST), "utf8"), readFileSync(TEST_CA, "utf8"));
  assert.equal(mode(join(sb.home, CA_DEST)), "600"); assert.equal(mode(join(sb.home, ".gv-bench")), "700");
  const before = readFileSync(join(sb.home, ".pgpass"), "utf8");
  const r = await runSetup(sb, { ca: null, input: "\n" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Using the CA certificate already installed/); assert.match(r.out, /Kept the saved password/);
  assert.equal(readFileSync(join(sb.home, ".pgpass"), "utf8"), before);
  assert.deepEqual(leftovers(sb.home), []);
  assert.ok(!r.out.includes("9xQ"));
});
