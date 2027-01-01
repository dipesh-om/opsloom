-- =============================================================================
-- db/bootstrap.sql: runs once per new, EMPTY database, as the postgres superuser of a plain Postgres 17.
-- Spec: docs/superpowers/specs/2026-10-03-supabase-reduction-design.md §13.3-§13.4.
--
-- psql-style variables (scripts/db.mjs fills them; `psql -v name=value` works too). No password is in git:
--   :'wb_owner_password'  :'wb_service_password'  :'wb_auth_password'
-- wb_app, wb_ddl, anon, authenticated and service_role are NOLOGIN (they get no password). No password is ever
-- set on PUBLIC. Roles that already exist are kept as they are (cluster-wide); the schemas below fail on a
-- non-empty database.
-- =============================================================================

-- Roles --------------------------------------------------------------------
-- Roles are cluster-wide and survive `drop database`, so each is created only if absent and an existing role
-- keeps its password (a re-bootstrap after a purge must not break running servers; the flag day rotates).
select set_config('wb.pw_owner', :'wb_owner_password', false),
       set_config('wb.pw_service', :'wb_service_password', false),
       set_config('wb.pw_auth', :'wb_auth_password', false);
do $$
begin
  -- wb_owner owns every schema, table and security-definer helper; it is the migration role. Owners bypass RLS
  -- and no table uses FORCE ROW LEVEL SECURITY, so the helpers behave as under Supabase's postgres role.
  if not exists (select 1 from pg_roles where rolname = 'wb_owner') then
    execute format('create role wb_owner login createrole noinherit password %L', current_setting('wb.pw_owner'));
  end if;
  -- Tenant DML runs as wb_app under RLS; wb_ddl owns the data_<ws> schemas.
  if not exists (select 1 from pg_roles where rolname = 'wb_app') then create role wb_app nologin; end if;
  -- wb_ddl owns the data_<ws> schemas and grants on them to the per-workspace roles. It does NOT hold CREATEROLE: wb_service can SET ROLE
  -- to it, and CREATEROLE would let that session create login roles. The roles themselves (wb_ws_<id hex>, NOLOGIN; 0001_init,
  -- Track X2) are created and dropped by SECURITY DEFINER functions owned by wb_role_admin, a NOLOGIN role that holds CREATEROLE and
  -- nothing else, that nobody can SET ROLE to except the migration role (to own the functions) and that those functions run as.
  if not exists (select 1 from pg_roles where rolname = 'wb_ddl') then create role wb_ddl nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'wb_role_admin') then create role wb_role_admin nologin createrole noinherit; end if;
  -- The only runtime login: switches per transaction to wb_app or wb_ddl, NOINHERIT so a bare session holds
  -- none of their privileges.
  if not exists (select 1 from pg_roles where rolname = 'wb_service') then
    execute format('create role wb_service login noinherit password %L', current_setting('wb.pw_service'));
  end if;
  -- Identity service login (schema `identity`, added later by the identity migration).
  if not exists (select 1 from pg_roles where rolname = 'wb_auth') then
    execute format('create role wb_auth login noinherit password %L', current_setting('wb.pw_auth'));
  end if;
  -- anon, authenticated and service_role are NOLOGIN, have no members and hold no grants or policies in the init file. They stay only because tests name them and the JWT `role` claim uses the name 'authenticated'.
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
end $$;
select set_config('wb.pw_owner', '', false), set_config('wb.pw_service', '', false), set_config('wb.pw_auth', '', false);
grant wb_app, wb_ddl to wb_service;
-- identity.users.email is extensions.citext: the identity pool needs both schemas on its path.
alter role wb_auth set search_path = identity, extensions;
-- The migration role must SET ROLE to these to create data_<ws> schemas `authorization wb_ddl` and for pgTAP.
grant wb_app, wb_ddl, wb_role_admin to wb_owner;
-- Run by a CREATEROLE non-superuser (Cloud SQL's `postgres`, a cloudsqlsuperuser member): on PG16+ it holds only ADMIN on the roles it
-- created, but `alter database ... owner to wb_owner` and the migrations' `set role wb_owner` need SET. Grant it for the bootstrap
-- (scripts/db.mjs revokes the grants again after the migrations, or when they fail). A true superuser needs nothing: no grant, nothing
-- changes. The `with set true, inherit false` options exist from PG16; a non-superuser on an older server is not supported (Cloud SQL runs 17).
do $$
begin
  if not (select rolsuper from pg_roles where rolname = current_user) and current_setting('server_version_num')::int >= 160000 then
    execute format('grant wb_owner, wb_app, wb_ddl, wb_role_admin to %I with set true, inherit false', current_user);
  end if;
end $$;

-- Database ------------------------------------------------------------------
-- Nobody but the owner and the service roles connects; PUBLIC may not create objects in public.
do $$
begin
  execute format('revoke all on database %I from public', current_database());
  execute format('grant connect, temporary on database %I to wb_owner, wb_service, wb_auth, wb_app, wb_ddl', current_database());
  execute format('grant create on database %I to wb_owner, wb_ddl', current_database());   -- wb_ddl: create schema data_<ws> authorization wb_ddl (workspace DDL runs as wb_ddl)
end $$;
revoke create on schema public from public;
-- Ownership moves to wb_owner at the END of this file (see "Ownership"): until then the caller stays the database owner, so a
-- CREATEROLE non-superuser (Cloud SQL's `postgres`) can still create the schemas, extensions and function below.

-- Schemas -------------------------------------------------------------------
create schema extensions;
create schema private;
create schema auth;
grant usage on schema extensions to public; -- pgcrypto/pg_trgm functions
revoke all on schema private from public;

-- Extensions ----------------------------------------------------------------
-- Created here because only a superuser may; the migrations' `create extension if not exists` then no-ops.
create extension if not exists pgcrypto with schema extensions;
create extension if not exists pg_trgm with schema extensions;
create extension if not exists citext with schema extensions; -- identity.users.email
-- Query statistics for the live latency work. Works without the preload library; the
-- extensions.pg_stat_statements view only answers once shared_preload_libraries has it (ops/postgres/wb-postgres-live.service).
create extension if not exists pg_stat_statements with schema extensions;

-- auth.uid() shim -----------------------------------------------------------
-- Same contract as Supabase's: the `sub` claim the server sets with set_config('request.jwt.claims', ...)
-- (DbService), so every RLS policy stays valid without GoTrue. The `auth` schema holds nothing else.
create function auth.uid() returns uuid
language sql stable
as $$
  select nullif(
    coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
    ), ''
  )::uuid
$$;
revoke all on function auth.uid() from public;
grant usage on schema auth to wb_app, wb_ddl, wb_service, anon, authenticated, service_role;
grant execute on function auth.uid() to wb_app, wb_ddl, anon, authenticated, service_role;

-- Ownership -----------------------------------------------------------------
-- Last, because it takes the caller's own rights away (alter database ... owner to makes the caller stop being pg_database_owner,
-- which owns `public`, and loses its CREATE on the database; a schema it no longer owns it can no longer even look into). So: the
-- function first (its new owner needs CREATE on schema auth, which the schema's owner holds anyway), then the schemas, the
-- database last. Needs SET on wb_owner: a superuser has it, a CREATEROLE non-superuser got it above.
grant create on schema auth to wb_owner;
alter function auth.uid() owner to wb_owner;
alter schema public owner to wb_owner;
alter schema extensions owner to wb_owner;
alter schema private owner to wb_owner;
alter schema auth owner to wb_owner;
do $$ begin execute format('alter database %I owner to wb_owner', current_database()); end $$;
-- A CREATEROLE non-superuser (Cloud SQL's `postgres`) ignores neither CONNECT nor ownership: after the revoke from public it could not
-- even connect to the database it built, and the flag day's checks and password rotation connect as that login. Granted by wb_owner,
-- the new owner, because a grant made to the old owner before the change would have moved to wb_owner with the ownership.
do $$
declare caller text := current_user;
begin
  if not (select rolsuper from pg_roles where rolname = caller) and current_setting('server_version_num')::int >= 160000 then
    set role wb_owner;
    execute format('grant connect on database %I to %I', current_database(), caller);
    reset role;
  end if;
end $$;
