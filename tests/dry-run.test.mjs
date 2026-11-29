// Gate logic for the TEST-only scan dry run. No dependencies, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scanDryRunState, dryRunScanResult, PAID_PROVIDER_KEYS, DRY_RUN_SUPABASE_HOST } from '../api/_lib/dry-run.js';

const ok = Object.freeze({
  GV_SCAN_DRY_RUN: '1',
  VERCEL_ENV: 'preview',
  VERCEL_GIT_COMMIT_REF: 'test/pricing-gate',
  SUPABASE_URL: `https://${DRY_RUN_SUPABASE_HOST}`,
});

test('dry run is off by default', () => {
  for (const env of [{}, { ...ok, GV_SCAN_DRY_RUN: undefined }, { ...ok, GV_SCAN_DRY_RUN: 'true' }, { ...ok, GV_SCAN_DRY_RUN: '0' }]) {
    const s = scanDryRunState(env);
    assert.equal(s.active, false);
    assert.equal(s.refused, false);
  }
});

test('dry run activates only when every TEST gate passes', () => {
  assert.deepEqual(scanDryRunState(ok), { requested: true, active: true, refused: false, reason: 'active' });
  assert.equal(scanDryRunState({ ...ok, VERCEL_ENV: 'development' }).active, true);
});

test('production ignores the flag even when every other gate passes', () => {
  const s = scanDryRunState({ ...ok, VERCEL_ENV: 'production' });
  assert.equal(s.active, false);
  assert.equal(s.refused, false);
  assert.equal(s.reason, 'ignored_in_production');
});

test('an unknown environment, another branch or another database refuses (fails closed)', () => {
  const cases = [
    [{ ...ok, VERCEL_ENV: undefined }, 'unknown_environment'],
    [{ ...ok, VERCEL_ENV: 'Preview' }, 'unknown_environment'],
    [{ ...ok, VERCEL_GIT_COMMIT_REF: 'main' }, 'branch_not_allowed'],
    [{ ...ok, VERCEL_GIT_COMMIT_REF: undefined }, 'branch_not_allowed'],
    [{ ...ok, SUPABASE_URL: undefined }, 'database_not_isolated_test'],
    [{ ...ok, SUPABASE_URL: 'https://upvklqpoekudqifydmwr.supabase.co' }, 'database_not_isolated_test'],
    [{ ...ok, SUPABASE_URL: `https://${DRY_RUN_SUPABASE_HOST}.evil.example` }, 'database_not_isolated_test'],
    [{ ...ok, SUPABASE_URL: `http://${DRY_RUN_SUPABASE_HOST}` }, 'database_not_isolated_test'],
    [{ ...ok, SUPABASE_URL: `https://x@${DRY_RUN_SUPABASE_HOST}` }, 'database_not_isolated_test'],
    [{ ...ok, SUPABASE_URL: 'not a url' }, 'database_not_isolated_test'],
  ];
  for (const [env, reason] of cases) {
    const s = scanDryRunState(env);
    assert.equal(s.active, false, reason);
    assert.equal(s.refused, true, reason);
    assert.equal(s.reason, reason);
  }
});

test('any paid provider key refuses the dry run', () => {
  for (const key of PAID_PROVIDER_KEYS) {
    const s = scanDryRunState({ ...ok, [key]: 'placeholder' });
    assert.equal(s.refused, true, key);
    assert.equal(s.reason, 'paid_provider_key_present', key);
  }
  assert.equal(scanDryRunState({ ...ok, OPENAI_API_KEY: '  ' }).active, true, 'whitespace-only counts as empty');
});

test('the fixture is deterministic, labelled, untrusted and unpriced', () => {
  const a = dryRunScanResult(), b = dryRunScanResult();
  assert.deepEqual(a, b);
  assert.notEqual(a, b, 'a fresh object each call');
  assert.equal(a.dryRun.active, true);
  assert.equal(a.verification.trusted, false);
  assert.equal(a.market, null);
  assert.equal(a.comps.count, 0);
  for (const k of ['min', 'max', 'median', 'mean']) assert.equal(a.comps[k], null);
});
