-- PROPOSED v3 for the benchmark spend meter: a label that names the database it lives in, so the runner can prove
-- it is talking to the ISOLATED TEST project before every meter call (ChatGPT review, 2026-12-03).
-- The label is the comment on public.gv_bench_spend:
--   * anyone can READ it (pg_description), so the restricted runner can check it without any new grant;
--   * only the table's OWNER (the admin) can CHANGE it, so gv_bench_runner cannot write, replace or remove it;
--   * it changes no data, no permissions, and no behaviour of the meter functions.
-- The runner (tools/benchmark/spend-meter-db.mjs) refuses to call the meter unless this exact text is present.
-- Tested only on a throwaway local PostgreSQL. Applying it to the isolated test DB needs Gary's separate approval.
-- Rollback:  comment on table public.gv_bench_spend is null;
comment on table public.gv_bench_spend is 'gv-environment=isolated-test:wmnrbbhtbezrpcsxmzmx';
