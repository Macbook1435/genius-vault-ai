-- Copied verbatim from the PROPOSED SQL on branch test/pricing-gate (counter v3 / OpenAI guard v1 / counter v4, commits d9ce243, ef43464). NOT applied to any Supabase database.
select kind, object, case when grantee = 0 then 'PUBLIC' else pg_get_userbyid(grantee) end as grantee, privilege_type
from (
  select 'table' as kind, c.relname as object, a.grantee, a.privilege_type
  from pg_class c cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
  where c.oid in ('public.gv_billable_daily'::regclass, 'public.gv_billable_control'::regclass)
  union all
  select 'function', p.oid::regprocedure::text, a.grantee, a.privilege_type
  from pg_proc p cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  where p.oid = 'public.gv_take_billable(text)'::regprocedure
) x order by 1, 2, 3, 4;
