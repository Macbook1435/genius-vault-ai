// Endpoint safety: /api/generate is gone, and /api/parallel-comps (a paid CardSight
// lookup) needs sign-in when enforcement is on and is refused during the TEST dry run.
// All network access is blocked; only a fake isolated-DB host answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { DRY_RUN_SUPABASE_HOST, PAID_PROVIDER_KEYS } from '../api/_lib/dry-run.js';

const sockets = [];
net.Socket.prototype.connect = function (...args) {
  sockets.push(args);
  throw new Error('Network blocked in endpoint safety tests');
};
const fetches = [];
let db = {};
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  fetches.push({ host: url.hostname, path: url.pathname, method: init.method || 'GET' });
  if (url.hostname !== DRY_RUN_SUPABASE_HOST) throw new Error('Blocked request to ' + url.hostname);
  const reply = db[url.pathname];
  if (reply === undefined) return new Response('{"message":"not found"}', { status: 401 });
  return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
};

const MANAGED = ['GV_SCAN_DRY_RUN', 'VERCEL_ENV', 'VERCEL_GIT_COMMIT_REF', 'SUPABASE_URL', 'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY', 'GV_REQUIRE_SUBSCRIPTION', 'GV_PRICE_LOOKUPS', ...PAID_PROVIDER_KEYS];
function useEnv(values) {
  for (const k of MANAGED) delete process.env[k];
  Object.assign(process.env, values);
  fetches.length = 0;
  sockets.length = 0;
  db = {};
}
const DB = { SUPABASE_URL: `https://${DRY_RUN_SUPABASE_HOST}`, SUPABASE_ANON_KEY: 'test-anon-placeholder',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-placeholder' };
const DRY_RUN_ENV = { ...DB, GV_SCAN_DRY_RUN: '1', VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'test/pricing-gate',
  GV_REQUIRE_SUBSCRIPTION: '1' };
const CARD = '11111111-1111-4111-8111-111111111111';

useEnv({});
const { default: handler } = await import('../api/parallel-comps.js');

function response() {
  return { statusCode: 200, body: null, headers: {},
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k] = v; }, end() { return this; } };
}
async function comps({ token, query = { cardId: CARD, options: '1' } } = {}) {
  const res = response();
  await handler({ method: 'GET', query, headers: token ? { authorization: 'Bearer ' + token } : {} }, res);
  return res;
}
const noPaidHost = () => fetches.every((f) => f.host === DRY_RUN_SUPABASE_HOST) && sockets.length === 0;

test('/api/generate no longer exists and nothing in the app calls it', () => {
  assert.equal(existsSync(new URL('../api/generate.js', import.meta.url)), false);
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /\/api\/generate/);
});

test('parallel-comps: active dry run is refused with no network use, even with a CardSight key', async () => {
  useEnv(DRY_RUN_ENV);
  let res = await comps({ token: 'test-session' });
  assert.equal(res.statusCode, 503);
  assert.equal(fetches.length + sockets.length, 0);
  // A key present makes the dry run "refused" (misconfigured): still no lookup.
  useEnv({ ...DRY_RUN_ENV, CARDSIGHT_API_KEY: 'cs-placeholder' });
  res = await comps({ token: 'test-session' });
  assert.equal(res.statusCode, 503);
  assert.equal(fetches.length + sockets.length, 0);
});

test('parallel-comps: signed out is rejected before any CardSight request', async () => {
  useEnv({ ...DB, GV_REQUIRE_SUBSCRIPTION: '1', CARDSIGHT_API_KEY: 'cs-placeholder' });
  const res = await comps();
  assert.equal(res.statusCode, 401);
  assert.equal(fetches.length + sockets.length, 0);
});

test('parallel-comps: an invalid session is rejected; only the isolated DB is asked', async () => {
  useEnv({ ...DB, GV_REQUIRE_SUBSCRIPTION: '1', CARDSIGHT_API_KEY: 'cs-placeholder' });
  const res = await comps({ token: 'bad-session' });
  assert.equal(res.statusCode, 401);
  assert.ok(fetches.length >= 1 && noPaidHost(), JSON.stringify(fetches));
});

test('parallel-comps: signed in with no CardSight key stops at 503, no paid request', async () => {
  useEnv({ ...DB, GV_REQUIRE_SUBSCRIPTION: '1' });
  db = { '/auth/v1/user': { id: '00000000-0000-4000-8000-000000000001' } };
  const res = await comps({ token: 'test-session' });
  assert.equal(res.statusCode, 503);
  assert.ok(noPaidHost(), JSON.stringify(fetches));
});

test('parallel-comps: production dry-run flag is ignored (no dry-run refusal); production block applies', async () => {
  useEnv({ ...DRY_RUN_ENV, VERCEL_ENV: 'production', CARDSIGHT_API_KEY: 'cs-placeholder', GV_PRICE_LOOKUPS: '1' });
  const res = await comps();
  assert.equal(res.statusCode, 401, 'with lookups re-enabled, sign-in still applies');
  assert.equal(fetches.length + sockets.length, 0);
});

test('parallel-comps: blocked in production unless GV_PRICE_LOOKUPS=1, before any network use', async () => {
  useEnv({ ...DB, VERCEL_ENV: 'production', CARDSIGHT_API_KEY: 'cs-placeholder' });
  const res = await comps({ token: 'test-session' });
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /temporarily unavailable/);
  assert.equal(fetches.length + sockets.length, 0);
});

test('deploy excludes internal files and the old Express server', () => {
  assert.equal(existsSync(new URL('../server.js', import.meta.url)), false, 'server.js removed');
  const ignore = readFileSync(new URL('../.vercelignore', import.meta.url), 'utf8').split('\n').map((l) => l.trim());
  for (const entry of ['tests/', 'database/', '.github/', 'AI_HANDOFF.md', 'SUBSCRIPTIONS.md', 'server.js', 'tools/', 'test/']) {
    assert.ok(ignore.includes(entry), `.vercelignore must list ${entry}`);
  }
});

test('every internal planning document in the repo root is excluded from deploys', async () => {
  const { readdirSync } = await import('node:fs');
  const ignore = readFileSync(new URL('../.vercelignore', import.meta.url), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  // .vercelignore uses gitignore-style patterns; only exact names and a trailing "*" + suffix are used here.
  const excluded = (name) => ignore.some((p) => p === name
    || (p.includes('*') && name.startsWith(p.slice(0, p.indexOf('*'))) && name.endsWith(p.slice(p.indexOf('*') + 1))));
  const internal = readdirSync(new URL('..', import.meta.url)).filter((f) => /\.md$/i.test(f) && f !== 'README.md');
  assert.ok(internal.includes('MASTER_INVENTORY.md'), 'sanity: planning docs found');
  for (const f of internal) assert.ok(excluded(f), `${f} must be listed in .vercelignore so it is never served`);
  for (const f of ['PRICING_SAFETY_PROPOSAL.md', 'PRICING_SAFETY_PROPOSAL_v2.md', 'PRICING_SAFETY_PROPOSAL_v3.md']) {
    assert.ok(excluded(f), `${f} must be excluded`);
  }
});
