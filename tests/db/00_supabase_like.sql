-- Local stand-in only: recreates the Supabase roles and default grants VERIFIED (read-only) on the isolated test DB, 2026-11-29 18:50 ET.
-- Local stand-in for the Supabase defaults VERIFIED on the isolated test DB (18:50 ET): roles + default grants.
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
