# Genius Vault AI — Shared AI Handoff

Updated: 2026-11-28 | Author: ChatGPT

## Permanent owner rules
- TEST only: branch `test/pricing-gate`, Vercel Preview, Supabase Genius Vault Isolated Test.
- Never guess card identity, prices, configuration, or test results.
- Obtain explicit owner approval before code, configuration, database, deployment or billing changes. No paid API calls or production changes.
- Never record secrets or passwords here. Verify branch and database before work.
- Verified-only pricing: likely/unverified identities must not trigger pricing calls or estimates; numbered cards require exact parallel and serial evidence. Verify implementation before claiming success.

## Verified state
- Before this documentation commit, GitHub TEST branch head and READY Vercel preview matched `4c29e8910276d03404f0a460a05f12e25e46f2fd` (deployment metadata references PR #37, scanner load fix and TheCardAPI search widening).
- Isolated Supabase project is active and healthy; 23 public tables listed with RLS enabled and zero rows at inspection. One auth user existed, initially unconfirmed. With owner approval and exact email match, ChatGPT confirmed that TEST user's email; password unchanged. Login success not yet verified.
- Vercel branch-only Preview variables exist for SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, CARDSIGHT_API_KEY and OPENAI_API_KEY. Service role is protected; actual credential match unverified. Comments indicate paid CardSight/OpenAI keys intentionally empty; actual values and other paid providers not verified.
- No account/entitlement records or scan logs at inspection. Unlimited TEST access not configured.

## Next steps (pending owner approval for changes)
1. Verify login on TEST preview and confirm runtime uses isolated database.
2. Inspect entitlement implementation and propose safe TEST-only setup without billing.
3. Verify all paid API restrictions before any scan.
4. Review verified-only pricing across legacy/shadow/primary and run safe fixture tests.
5. Claude: report latest merge SHA, target branch, changes and test evidence; attribution and merge details not independently confirmed yet.

## Coordination protocol
Both assistants should read this file and check current branch HEAD before starting. Record intended scope and avoid concurrent edits to the same files. Owner assigns tasks and approves mutations; this file is not authorization. Append dated handoffs with assistant name, branch/SHA, files touched, actual tests/results, blockers, next action and approval status. Do not overwrite the other assistant's notes; re-read before writing. Do not merge to production. Documentation commits may trigger automatic preview builds. No direct live communication between assistants is established.
