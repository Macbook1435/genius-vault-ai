-- TEST ONLY (isolated project wmnrbbhtbezrpcsxmzmx). Record of migration 20261223170251 "test_openai_limit_20_dec23",
-- copied from the TEST database: 20 OpenAI requests on UTC day 2026-12-23 only, 9 on every other day.
-- It changed the function but NOT the table's own limit, so request 10 failed. Fixed by 32_openai_dec23_table_limit_fix.sql.
do $$ begin if not exists(select 1 from public.gv_billable_control where id and environment='isolated-test' and not billable_enabled and not openai_enabled) or (now() at time zone 'utc')::date <> date '2026-12-23' then raise exception 'test safety precondition failed'; end if; end $$;
CREATE OR REPLACE FUNCTION public.gv_take_openai()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare c record; ok boolean; d date := (now() at time zone 'utc')::date;
  lim constant int := case when (now() at time zone 'utc')::date = date '2026-12-23' then 20 else 9 end;
begin
  select openai_enabled, environment into c from public.gv_billable_control where id for share;
  if not found or not c.openai_enabled then
    return jsonb_build_object('ok', false, 'reason', 'disabled', 'environment', c.environment);
  end if;
  insert into public.gv_openai_daily as o (day, used) values (d, 1)
  on conflict (day) do update set used = o.used + 1 where o.used + 1 <= lim
  returning true into ok;
  return jsonb_build_object('ok', coalesce(ok, false),
    'reason', case when ok then null else 'limit' end, 'environment', c.environment);
end $function$;
