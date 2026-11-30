-- v2 §4 option C role, as proposed (local only; no password needed with local trust auth).
create role gv_billable_counter login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 5;
alter role gv_billable_counter set statement_timeout = '2s';
grant usage on schema public to gv_billable_counter;
grant execute on function public.gv_take_billable(text) to gv_billable_counter;
grant execute on function public.gv_take_openai() to gv_billable_counter;
