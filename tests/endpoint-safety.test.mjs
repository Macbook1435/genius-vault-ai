// Endpoint safety: /api/generate is gone, and /api/parallel-comps (a paid CardSight
// lookup) needs sign-in when enforcement is on.
// All network access is blocked; only a fake isolated-DB host answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
const DRY_RUN_SUPABASE_HOST = 'wmnrbbhtbezrpcsxmzmx.supabase.co'; // fake isolated DB host only
const PAID_PROVIDER_KEYS = ['OPENAI_API_KEY','SPECIAL_API_KEY','CARDSIGHT_API_KEY','THECARDAPI_KEY','EBAY_CLIENT_ID','EBAY_CLIENT_SECRET','STRIPE_SECRET_KEY'];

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

// Changed by pricing safety v3 (for review): was "signed in with no CardSight key stops at 503".
// The endpoint is retired, so a signed-in request now gets 410 even WITH a CardSight key, and no paid host is asked.
test('parallel-comps: signed in gets 410 (retired) with no paid request, even with a CardSight key', async () => {
  for (const extra of [{}, { CARDSIGHT_API_KEY: 'cs-placeholder' }]) {
    useEnv({ ...DB, GV_REQUIRE_SUBSCRIPTION: '1', ...extra });
    db = { '/auth/v1/user': { id: '00000000-0000-4000-8000-000000000001' } };
    for (const query of [{ cardId: CARD, options: '1' }, { cardId: CARD, parallelId: 'null' }]) {
      const res = await comps({ token: 'test-session', query });
      assert.equal(res.statusCode, 410);
      assert.ok(noPaidHost(), JSON.stringify(fetches));
    }
  }
});

test('parallel-comps: enforcement off still gets 410 and contacts nothing', async () => {
  useEnv({ CARDSIGHT_API_KEY: 'cs-placeholder' });
  const res = await comps({ query: { cardId: CARD, parallelId: 'null' } });
  assert.equal(res.statusCode, 410);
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
