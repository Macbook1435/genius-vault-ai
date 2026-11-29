// Drives the real api/scan.js handler for the TEST-only dry run with all
// network access blocked. Needs the API dependencies (CI installs them).
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Readable } from 'node:stream';
import { DRY_RUN_SUPABASE_HOST, PAID_PROVIDER_KEYS } from '../api/_lib/dry-run.js';

// --- Block every network path. fetch is answered only by the fake isolated DB below.
const sockets = [];
net.Socket.prototype.connect = function (...args) {
  sockets.push(args);
  throw new Error('Network blocked in dry-run tests');
};
const fetches = [];
let db = {};
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  fetches.push({ host: url.hostname, path: url.pathname, method: init.method || 'GET' });
  if (url.hostname !== DRY_RUN_SUPABASE_HOST) throw new Error('Blocked request to ' + url.hostname);
  const reply = db[url.pathname];
  if (reply === undefined) return new Response('{"message":"not found"}', { status: 404 });
  return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
};

const MANAGED = ['GV_SCAN_DRY_RUN', 'VERCEL_ENV', 'VERCEL_GIT_COMMIT_REF', 'SUPABASE_URL', 'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY', 'GV_REQUIRE_SUBSCRIPTION', 'GV_SCAN_LOG', ...PAID_PROVIDER_KEYS];
function useEnv(values) {
  for (const k of MANAGED) delete process.env[k];
  Object.assign(process.env, values);
  fetches.length = 0;
  sockets.length = 0;
  db = {};
}
const TEST_ENV = {
  GV_SCAN_DRY_RUN: '1', VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'test/pricing-gate',
  SUPABASE_URL: `https://${DRY_RUN_SUPABASE_HOST}`,
};
const MEMBER_ENV = { ...TEST_ENV, GV_REQUIRE_SUBSCRIPTION: '1',
  SUPABASE_ANON_KEY: 'test-anon-placeholder', SUPABASE_SERVICE_ROLE_KEY: 'test-service-placeholder' };

// The module must load with no OpenAI key at all (the client is created lazily).
useEnv({});
const { default: handler } = await import('../api/scan.js');

// Smallest file the scanner accepts as a JPEG (signature check only).
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 0x20)]);
function request({ token, photo = true } = {}) {
  const boundary = 'gvdryrunboundary';
  const parts = photo
    ? [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="front.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), JPEG, Buffer.from('\r\n')]
    : [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nno photo\r\n`)];
  const body = Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]);
  const req = Readable.from([body]);
  req.method = 'POST';
  req.headers = { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length),
    ...(token ? { authorization: 'Bearer ' + token } : {}) };
  return req;
}
function response() {
  return { statusCode: 200, body: null, headers: {},
    status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k] = v; }, end() { return this; } };
}
async function scan(opts) { const res = response(); await handler(request(opts), res); return res; }
const onlyIsolatedDb = () => fetches.every((f) => f.host === DRY_RUN_SUPABASE_HOST);

test('scan.js loads without an OpenAI key', () => assert.equal(typeof handler, 'function'));

test('active dry run returns the fixture with no network use', async () => {
  useEnv(TEST_ENV);
  const res = await scan();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.dryRun?.active, true);
  assert.equal(res.body.market, null);
  assert.equal(fetches.length, 0);
  assert.equal(sockets.length, 0);
});

test('production never activates the dry run', async () => {
  useEnv({ ...TEST_ENV, VERCEL_ENV: 'production' });
  const res = await scan();
  assert.equal(res.statusCode, 500, 'falls to the normal scanner, which has no key here');
  assert.match(res.body.results, /Missing OpenAI API key/);
  assert.equal(res.body.dryRun, undefined);
  assert.equal(fetches.length + sockets.length, 0);
});

test('a misconfigured dry run is refused before reading photos or calling anything', async () => {
  for (const env of [{ ...TEST_ENV, VERCEL_GIT_COMMIT_REF: 'main' }, { ...TEST_ENV, VERCEL_ENV: undefined },
    { ...TEST_ENV, SUPABASE_URL: 'https://upvklqpoekudqifydmwr.supabase.co' }, { ...TEST_ENV, OPENAI_API_KEY: 'sk-placeholder' }]) {
    useEnv(env);
    const res = await scan();
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.dryRun?.refused, true);
    assert.equal(fetches.length + sockets.length, 0);
  }
});

test('entitlement: signed-out dry run is rejected', async () => {
  useEnv(MEMBER_ENV);
  const res = await scan();
  assert.equal(res.statusCode, 401);
  assert.equal(fetches.length + sockets.length, 0);
});

test('entitlement: no allowance returns 402 and only the isolated DB is contacted', async () => {
  useEnv(MEMBER_ENV);
  db = { '/auth/v1/user': { id: '00000000-0000-4000-8000-000000000001' }, '/rest/v1/rpc/gv_reserve_scan': false };
  const res = await scan({ token: 'test-session' });
  assert.equal(res.statusCode, 402);
  assert.deepEqual(fetches.map((f) => f.path), ['/auth/v1/user', '/rest/v1/rpc/gv_reserve_scan']);
  assert.ok(onlyIsolatedDb());
  assert.equal(sockets.length, 0);
});

test('entitlement: an unlimited allowance gets the fixture with no provider calls', async () => {
  useEnv(MEMBER_ENV);
  db = { '/auth/v1/user': { id: '00000000-0000-4000-8000-000000000001' }, '/rest/v1/rpc/gv_reserve_scan': true };
  const res = await scan({ token: 'test-session' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.dryRun?.active, true);
  assert.deepEqual(fetches.map((f) => f.path), ['/auth/v1/user', '/rest/v1/rpc/gv_reserve_scan']);
  assert.ok(onlyIsolatedDb());
  assert.equal(sockets.length, 0);
});

test('a dry run with no photo is rejected without reserving a scan', async () => {
  useEnv(MEMBER_ENV);
  db = { '/auth/v1/user': { id: '00000000-0000-4000-8000-000000000001' }, '/rest/v1/rpc/gv_reserve_scan': true };
  const res = response();
  await handler(request({ token: 'test-session', photo: false }), res);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(fetches.map((f) => f.path), ['/auth/v1/user']);
});
