// Offline harness for calling the real api/scan.js handler (pricing safety v3, stage 2b).
// - OpenAI, formidable and jimp are replaced by fakes (loader hooks), so no AI or upload parser runs.
// - Every network socket is blocked. fetch() answers only from per-test fake routes keyed by host,
//   and every request is recorded, so tests can prove which paid hosts were (not) contacted.
// - Provider keys are placeholders; nothing here can reach a real provider.
import { register } from "node:module";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fakes, measurements } from "./fake-state.mjs";
import { setSpendStoreForTests } from "../../api/_lib/spend-guard.js";
import { resetIdLookupCacheForTests } from "../../api/_lib/identity-year-lookup.js";
import { setScanClaimStoreForTests, memoryClaimStore } from "../../api/_lib/scan-claims.js";

register("./scan-hooks.mjs", import.meta.url);

export { fakes };
export const requests = [];
export const sockets = [];
net.Socket.prototype.connect = function (...a) { sockets.push(a); throw new Error("Network blocked in scan handler tests"); };
let routes = {};
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
  requests.push({ host: url.hostname, path: url.pathname, query: Object.fromEntries(url.searchParams), method: init.method || "GET" });
  const route = routes[url.hostname];
  if (!route) throw new Error("Blocked request to " + url.hostname);
  const out = await route(url, init);
  if (out instanceof Response) return out;
  return new Response(JSON.stringify(out ?? {}), { status: 200, headers: { "content-type": "application/json" } });
};

// A tiny file with a real JPEG signature (the handler checks magic bytes, not just the MIME type).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gv-scan-test-"));
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60)]);
export function photo(name, buffer = jpeg) {
  const filepath = path.join(dir, name + ".jpg");
  fs.writeFileSync(filepath, buffer);
  return { filepath, size: buffer.length, mimetype: "image/jpeg", originalFilename: name + ".jpg" };
}

// Fill a JSON schema with "nothing seen" answers: null where allowed, false, "", [], "unknown" enums.
export function schemaFill(schema) {
  if (!schema) return null;
  const types = [].concat(schema.type || []);
  if (types.includes("null")) return null;
  if (schema.enum) return schema.enum.includes("unknown") ? "unknown" : schema.enum[0];
  if (types.includes("object")) {
    const o = {};
    for (const [k, v] of Object.entries(schema.properties || {})) o[k] = schemaFill(v);
    return o;
  }
  if (types.includes("array")) return Array.from({ length: schema.minItems || 0 }, () => schemaFill(schema.items));
  if (types.includes("boolean")) return false;
  if (types.includes("number") || types.includes("integer")) return 0;
  return "";
}

// Fake isolated-TEST database host name only; answered by a per-test route, never contacted.
export const FAKE_DB_HOST = "wmnrbbhtbezrpcsxmzmx.supabase.co";
const MANAGED = ["OPENAI_VISION_MODEL", "OPENAI_TIEBREAK_MODEL", "OPENAI_REASONING_EFFORT", "OPENAI_API_KEY", "SPECIAL_API_KEY", "CARDSIGHT_API_KEY", "THECARDAPI_KEY", "EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET",
  "SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "GV_REQUIRE_SUBSCRIPTION", "GV_PIPELINE", "GV_SCAN_DEBUG_LOG",
  "VERCEL_ENV", "GV_SCAN_LOG", "GV_SPEND_ENVIRONMENT", "GV_SPEND_COUNTER_PASSWORD"];
// Spending guard (2026-12-08): by default every scenario gets a stand-in daily counter that allows everything and
// records each take, so the older tests keep their meaning. Pass `spend: null` for "no counter configured" (the real
// state today), or your own { take(kind) } to test switched off / limit / errors.
export const spendTakes = [];
export const allowAllCounter = () => ({ take: async (kind) => { spendTakes.push(kind); return { ok: true, reason: null, environment: "isolated-test" }; } });
// Reset everything between scenarios. `answers[name]` is merged over the schema fill for that vision call
// (or is a function (params, n) => answer). `cardsight` / `cardapi` are host route handlers (or omitted = blocked).
// Duplicate-scan claims (2026-12-09): each scenario gets a fresh in-memory claim store with the database's rules
// (pass `claims: null` for "not configured", or your own store). `routes` adds extra fake hosts (e.g. a manufacturer page).
export let claimStore = null;
export function setup({ env = {}, answers = {}, cardsight = null, cardapi = null, supabase = null, spend = "allow", claims = "memory", hosts = {} } = {}) {
  for (const k of MANAGED) delete process.env[k];
  Object.assign(process.env, { OPENAI_API_KEY: "offline-placeholder", GV_SPEND_ENVIRONMENT: "isolated-test", ...env });
  spendTakes.length = 0;
  resetIdLookupCacheForTests(); // each test starts with no remembered ID lookups (2026-12-09)
  claimStore = claims === "memory" ? memoryClaimStore() : claims;
  setScanClaimStoreForTests(claimStore);
  setSpendStoreForTests(spend === "allow" ? allowAllCounter() : spend);
  requests.length = 0; sockets.length = 0; fakes.visionCalls.length = 0; fakes.usage = null;
  routes = {};
  if (cardsight) routes["api.cardsight.ai"] = cardsight;
  if (cardapi) routes["www.thecardapi.com"] = cardapi;
  if (supabase) routes[FAKE_DB_HOST] = supabase;
  Object.assign(routes, hosts);
  const counts = {};
  fakes.vision = async (name, params) => {
    counts[name] = (counts[name] || 0) + 1;
    const a = answers[name];
    const base = schemaFill(params.response_format.json_schema.schema);
    if (typeof a === "function") return a(base, counts[name], params);
    return a === undefined ? base : deepMerge(base, a);
  };
}
function deepMerge(base, over) {
  if (over === null || typeof over !== "object" || Array.isArray(over) || base === null || typeof base !== "object") return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? deepMerge(base[k], v) : v;
  return out;
}

const BILLABLE = new Set(["api.cardsight.ai", "www.thecardapi.com"]);
// Write the per-scan measurement when asked (offline only; nothing is sent anywhere).
if (process.env.GV_OPENAI_MEASURE_FILE) {
  process.on("exit", () => fs.writeFileSync(process.env.GV_OPENAI_MEASURE_FILE,
    JSON.stringify({ openaiClientOptions: fakes.openaiClientOptions, scans: measurements }, null, 1)));
}
let handler = null;
// `images` (optional): real JPEG bytes per file name, for tests that need real crops (2026-12-12).
export async function scan({ files = ["front", "back"], fields = {}, token = null, images = {} } = {}) {
  handler ||= (await import("../../api/scan.js")).default;
  fakes.form = { fields, files: Object.fromEntries(files.map((f) => [f, photo(f, images[f])])) };
  const res = { statusCode: 200, body: null, headers: {},
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k] = v; }, end() { return this; } };
  const v0 = fakes.visionCalls.length, r0 = requests.length;
  const caller = (new Error().stack.split("\n").find((l) => /\.test\.mjs:\d+/.test(l)) || "").match(/([\w.-]+\.test\.mjs):(\d+)/);
  await handler({ method: "POST", headers: token ? { authorization: "Bearer " + token } : {} }, res);
  measurements.push({ file: caller?.[1] || null, line: caller ? Number(caller[2]) : null, status: res.statusCode,
    openai: fakes.visionCalls.slice(v0), billable: requests.slice(r0).filter((r) => BILLABLE.has(r.host)).map((r) => r.host + r.path) });
  return res;
}
export const hostCalls = (host, pathPrefix = "") => requests.filter((r) => r.host === host && r.path.startsWith(pathPrefix));
