// TEST-only scan dry run: returns a fixed fixture instead of calling any provider,
// so the sign-in and scan-allowance path can be tested at zero cost.
//
// Off unless GV_SCAN_DRY_RUN=1. Never active in production: there the flag is
// ignored and the normal scanner runs. Outside production the flag only takes
// effect when every gate below passes; if any gate fails the scan is refused
// (fail closed) rather than falling through to a real, paid scan.

// The only branch and database the dry run may run against.
export const DRY_RUN_BRANCHES = Object.freeze(["test/pricing-gate"]);
export const DRY_RUN_SUPABASE_HOST = "wmnrbbhtbezrpcsxmzmx.supabase.co"; // Genius Vault Isolated Test

// Every provider key that can cost money. All must be empty during a dry run, so
// even a bug in the dry-run path has no credentials to spend.
export const PAID_PROVIDER_KEYS = Object.freeze([
  "OPENAI_API_KEY", "SPECIAL_API_KEY", "CARDSIGHT_API_KEY", "THECARDAPI_KEY",
  "EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET", "STRIPE_SECRET_KEY",
]);

const set = (v) => String(v ?? "").trim() !== "";

function isolatedDatabase(url) {
  try {
    const u = new URL(String(url || ""));
    return u.protocol === "https:" && u.hostname === DRY_RUN_SUPABASE_HOST && !u.port && !u.username && !u.password;
  } catch {
    return false;
  }
}

// Returns { requested, active, refused, reason }.
export function scanDryRunState(env = process.env) {
  const requested = env.GV_SCAN_DRY_RUN === "1";
  const off = (reason) => ({ requested, active: false, refused: false, reason });
  const refuse = (reason) => ({ requested, active: false, refused: true, reason });
  if (!requested) return off("not_requested");
  if (env.VERCEL_ENV === "production") return off("ignored_in_production");
  if (!["preview", "development"].includes(env.VERCEL_ENV)) return refuse("unknown_environment");
  if (!DRY_RUN_BRANCHES.includes(env.VERCEL_GIT_COMMIT_REF)) return refuse("branch_not_allowed");
  if (!isolatedDatabase(env.SUPABASE_URL)) return refuse("database_not_isolated_test");
  const paid = PAID_PROVIDER_KEYS.filter((k) => set(env[k]));
  if (paid.length) return refuse("paid_provider_key_present");
  return { requested, active: true, refused: false, reason: "active" };
}

// Fixed result. Clearly labelled, never trusted, never priced.
export function dryRunScanResult() {
  return {
    results: "Dry run completed. No card was identified and no provider was called.",
    dryRun: { active: true, note: "TEST fixture only. Not a real identification or price." },
    scanLogId: null,
    scan: {
      player: "DRY RUN TEST FIXTURE", year: null, brand: null, set: null, cardNumber: null,
      parallel: null, rookie: false, team: null, serialNumber: null, numberedTo: null,
      autograph: false, memorabilia: false, notes: "Dry run: no image was analysed.",
    },
    confidence: "low",
    verification: { status: "needs_review", trusted: false, rejected: [], note: "Dry run fixture." },
    comps: { min: null, max: null, median: null, mean: null, count: 0, items: [], source: null,
      status: "dry_run", error: "Dry run: no sold-price lookup was made." },
    market: null,
    parallelPicker: null,
    versionPicker: null,
    alternates: [],
    readoutSummary: "Dry run: TEST fixture returned without identifying the card.",
  };
}
