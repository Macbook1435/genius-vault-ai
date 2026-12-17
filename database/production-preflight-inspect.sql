-- READ-ONLY inspection of a database BEFORE database/spend-counter-production.sql is applied (2026-12-13).
-- Changes nothing (SELECT only, inside a read-only transaction). Run it on the project that production's settings name,
-- after confirming that project's identity (see the step-2 checklist), and review every row before approving the SQL.
begin transaction read only;
-- 1. Which project / database this is (compare with production's SUPABASE_URL project reference).
select 'identity' as section, current_database() as database, current_user as connected_as, version() as server;
-- 2. Every existing Genius Vault object (tables, functions, the counter login).
select 'gv tables' as section, n.nspname || '.' || c.relname as object, c.relkind as kind, c.relrowsecurity as row_security
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relname like 'gv\_%' order by 2;
select 'gv functions' as section, p.oid::regprocedure::text as object, p.prosecdef as security_definer, p.proconfig as settings
  from pg_proc p where p.proname like 'gv\_%' order by 2;
select 'counter login' as section, rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication,
       rolinherit, rolconnlimit from pg_roles where rolname = 'gv_billable_counter';
-- 3. If a counter already exists: its switches, label, limits and today's usage.
-- (dynamic queries: on a database without a counter these simply show nothing instead of failing)
select 'existing switches' as section, case when to_regclass('public.gv_billable_control') is null then 'no counter table'
  else query_to_xml('select * from public.gv_billable_control', false, false, '')::text end as rows;
select 'usage, last 3 days' as section, case when to_regclass('public.gv_openai_daily') is null then 'no OpenAI daily table'
  else query_to_xml('select * from public.gv_openai_daily order by day desc limit 3', false, false, '')::text end as rows;
select 'existing limits' as section, conrelid::regclass::text as table_name, pg_get_constraintdef(oid) as rule
  from pg_constraint where conrelid in (select oid from pg_class where relname in ('gv_openai_daily', 'gv_billable_daily', 'gv_billable_control'))
   and contype = 'c' order by 2, 3;
-- 4. Who can use the counter objects (owner excluded).
select 'privileges' as section, c.relname as object, a.grantee::regrole::text as grantee, a.privilege_type
  from pg_class c cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
  where c.relname like 'gv\_%' and a.grantee <> c.relowner and a.grantee <> 0
union all
select 'privileges', p.oid::regprocedure::text, case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end, a.privilege_type
  from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  where p.proname like 'gv\_%' and a.grantee <> p.proowner order by 1, 2, 3;
commit;
