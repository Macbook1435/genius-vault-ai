# Genius Vault paid scanning — implementation status

## Built
- `database/subscription-foundation.sql`: accounts, entitlements, scan usage, row-level security, atomic allowance reservation.
- Database schema is **not deployed**. No customer checkout or subscriptions are enabled.

## Before launch (required)
1. Provision Supabase project and run migration after reviewing policies.
2. Set up Stripe products/prices and Checkout in test mode.
3. Verify Stripe webhook signatures server-side and map customer identity securely. Only trusted webhooks may set entitlements.
4. Require a verified user session on every paid scan; never trust a browser-provided user ID or scan count.
5. Reserve a scan atomically before OpenAI work; define failure/refund rules and idempotency.
6. Store actual OpenAI usage and provider costs per scan; configure operational alerts and budget caps.
7. Block scanning if customer allowance or provider credits are exhausted; do not accept payment until service is ready.
8. Test signup, failed payment, renewal, cancellation, concurrent requests, and exhausted credits.

## Security note
`api/scan.js` always requires a signed-in account with a confirmed email and an explicit scan limit (2026-12-25, `scanAccess` in `api/_lib/subscriptions.js`). No setting turns this off. "Unlimited" entitlements are refused. Keep Stripe and Supabase service-role keys server-side only.

## Operational note
Customer payments and OpenAI API prepaid credits are separate. Provider automatic recharge must be enabled by the business owner in OpenAI API billing settings, with appropriate limits.

## Implementation added October 2026
- `api/_lib/subscriptions.js`: verifies Supabase bearer sessions, queries entitlements, reserves scan allowance.
- `api/scan.js`: always rejects unauthenticated requests and exhausted allowances **before** AI processing.
- `api/subscription-status.js`: reports remaining allowance.
- `api/public-config.js`: supplies public Supabase anon configuration when enabled.
- `api/create-checkout.js`: creates Stripe subscription Checkout sessions only for authenticated users.
- `api/stripe-webhook.js`: verifies Stripe signatures and updates entitlements from Stripe subscription state.
- `index.html`: gated member login, signup, scan balance, and checkout controls.

## Required private Vercel environment variables (not committed)
`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID`, `GV_PUBLIC_URL`, `GV_MONTHLY_SCAN_LIMIT`.

Switches, both off unless exactly `1` (owner approval needed for each): `GV_FREE_SCANS` (free scans for confirmed accounts without a plan) and `GV_CHECKOUT` (Stripe checkout, even when every Stripe key is present). `GV_REQUIRE_SUBSCRIPTION` is no longer read: sign-in is always required.

## Remaining launch blockers
- Set up external Stripe and Supabase accounts, deploy SQL migration, and enter secrets.
- Test checkout, webhook, cancellation, renewal, concurrent scans, provider-credit exhaustion, and authorization.
- Implement failed-scan allowance refunds and actual per-scan token-cost accounting before charging customers. The current reservation is charged even if the AI provider fails.
- Add Stripe webhook event idempotency / event ordering protections and subscription plan change rules.
- Configure provider auto-recharge and monthly spending limits separately in the provider billing dashboard.
- Do not claim payment readiness until those tests pass.

## Dollar cap on OpenAI ($1.00 per UTC day; proposed for production, NOT APPLIED there)
Before every OpenAI request the scanner reserves the most it can cost. The database refuses it if the day's total would pass $1.00, or if one request could cost more than $0.50. When OpenAI reports the real usage, the unused part is given back. The daily request limit and the on/off switch still apply.

- Code: `api/_lib/openai-cost.js` (prices), `api/_lib/spend-guard.js`, `api/_lib/spend-counter-pg.js`, `api/scan.js`. No new packages.
- On a production deployment the cap is always on, with no setting to forget. Elsewhere it is on when `GV_OPENAI_USD_CAP=on`.
- Database order (each step needs owner approval): `database/openai-usd-cap.sql`, then `database/openai-usd-cap-production.sql` (production only: leaves OpenAI off and removes the older route without a dollar check), then deploy the code. While the SQL is missing, every scan is refused.
- Undo: `database/openai-usd-cap-rollback.sql`. To just stop spending: `update public.gv_billable_control set openai_enabled = false;`
- Check spending: `select day, reserved_micro / 1000000.0 as usd_counted from public.gv_openai_daily_usd order by day desc;`
- Test, with no keys and no paid requests: `npm install --prefix api --no-save --no-package-lock`, then `node --test tests/openai-usd-cap.test.mjs tests/spend-guard.test.mjs`. With PostgreSQL installed: `bash tests/db/run-openai-usd-cap-sql-tests.sh`.
- Update `api/_lib/openai-cost.js` before changing models or when OpenAI's prices change. A model without a price is refused. CardSight and TheCardAPI are not covered; they stay off (`billable_enabled`).

## Unlimited membership plan (October 2026, proposed, NOT LIVE)
- Position Genius Vault with one competitively priced unlimited-scan monthly membership. A $7.99/month introductory price is a **proposal only**, not a configured Stripe price or public guarantee.
- "Unlimited" means no monthly scan-count quota for an active paid entitlement; never secretly downgrade to a large fixed scan count. The database supports this with `gv_entitlements.unlimited_scans` and `gv_reserve_scan` skips the quota only for such entitlements.
- (2026-12-25: the scanner refuses unlimited entitlements, so this plan cannot scan until that owner decision is changed.)
- `GV_UNLIMITED_SCANS=1` is a **server-only launch flag** allowing the verified Stripe webhook to issue the unlimited entitlement when the configured price matches. Do not enable it until business costs and abuse protections have been assessed.
- Legitimate customers may scan without a monthly count cap, subject to transparently disclosed service protections against scripted abuse, credential sharing, and excessive simultaneous requests. Never advertise truly unrestricted throughput if rate/concurrency restrictions apply.
- Continue recording scan usage for API cost monitoring, operational alerts, and capacity forecasting. Stripe customer charges do not automatically pay for OpenAI credits.
- The customer-facing preview must not present any plan as available for purchase yet. Do not enable `GV_CHECKOUT` or the unlimited flag before tests and explicit approval.
- Before launch: measure provider cost over a diverse test set, calculate break-even under heavy legitimate usage, test payment and cancellation handling, protect against automation without penalizing normal use, and configure spend alerts and a provider budget.
- Migration SQL must be applied in Supabase before enabling subscriptions. Existing installations must run the updated SQL to add the `unlimited_scans` column.
