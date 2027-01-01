-- @feature data-model
-- @description objects removed as dead in the cleanup (evidence in the CLEAN1-T5 PRs); they must not come back
-- Run with: node scripts/db.mjs test dead_objects.test.sql
-- The product has no Supabase and no PostgREST: the server reaches the database only as wb_app / wb_service, and browsers go through the
-- server API and its socket.io gateway. So the client roles anon and authenticated hold no policy, grant or helper in this schema.
begin;
create extension if not exists pgtap with schema extensions;
select plan(26);

-- policies to authenticated (the seven client_* policies, and the authenticated half of the permission_catalog read_all policy)
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'notifications' and policyname = 'client_read'), 0::bigint, 'notifications client_read removed: no client reads the database');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'notifications' and policyname = 'client_update_own'), 0::bigint, 'notifications client_update_own removed');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'notifications' and policyname = 'client_delete_own'), 0::bigint, 'notifications client_delete_own removed');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'profiles' and policyname = 'client_read'), 0::bigint, 'profiles client_read removed');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'workspace_members' and policyname = 'client_read'), 0::bigint, 'workspace_members client_read removed');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'workspace_roles' and policyname = 'client_read'), 0::bigint, 'workspace_roles client_read removed');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'workspaces' and policyname = 'client_read'), 0::bigint, 'workspaces client_read removed');
select is((select roles::text from pg_policies where schemaname = 'public' and tablename = 'permission_catalog' and policyname = 'read_all'), '{wb_app}', 'permission_catalog read_all is for wb_app only');
select is_empty($$select tablename || '.' || policyname from pg_policies where roles && array['anon', 'authenticated']::name[] or 'public' = any (roles)$$,
  'no policy applies to anon, authenticated or PUBLIC');

-- schema usage: no explicit grant to a client role (public keeps the default PUBLIC usage; that is Postgres, not this file)
select is_empty($$select n.nspname || ' ' || x.privilege_type from pg_namespace n cross join lateral aclexplode(n.nspacl) x
                  where n.nspname in ('public', 'private') and x.grantee in ('anon'::regrole, 'authenticated'::regrole)$$,
  'no schema grant to anon or authenticated on public or private');
select is(has_schema_privilege('authenticated', 'private', 'usage'), false, 'authenticated has no usage on schema private');
select is(has_schema_privilege('anon', 'private', 'usage'), false, 'anon has no usage on schema private');

-- the helper only the removed profiles policy called
select hasnt_function('private', 'is_teammate', array['uuid'], 'private.is_teammate removed: only the removed profiles client_read policy called it');

-- table and column grants to the client roles
select is((select string_agg(t || ' ' || r, ', ' order by t, r) from unnest(array['notifications', 'permission_catalog', 'profiles', 'workspace_members', 'workspace_roles', 'workspaces']) t,
            unnest(array['anon', 'authenticated']) r where has_table_privilege(r, 'public.' || t, 'select, insert, update, delete')), null,
  'anon and authenticated hold no table privilege on the six formerly client-readable tables');
select is(has_any_column_privilege('authenticated', 'public.workspaces', 'select'), false, 'authenticated has no column select on workspaces');
select is(has_any_column_privilege('authenticated', 'public.notifications', 'update'), false, 'authenticated has no column update on notifications');
select is(has_table_privilege('authenticated', 'public.notifications', 'delete'), false, 'authenticated cannot delete notifications');
select is(has_table_privilege('authenticated', 'public.profiles', 'select'), false, 'authenticated cannot select profiles');
select is(has_table_privilege('authenticated', 'public.workspace_members', 'select'), false, 'authenticated cannot select workspace_members');
select is(has_table_privilege('authenticated', 'public.workspace_roles', 'select'), false, 'authenticated cannot select workspace_roles');
select is(has_table_privilege('authenticated', 'public.permission_catalog', 'select'), false, 'authenticated cannot select permission_catalog');
select is(has_table_privilege('wb_app', 'public.permission_catalog', 'select'), true, 'wb_app still reads the permission catalog');

-- catch-all: nothing in public or private grants anything to a client role
select is_empty($$select c.oid::regclass::text from pg_class c cross join lateral aclexplode(c.relacl) a
                  where c.relnamespace in ('public'::regnamespace, 'private'::regnamespace) and c.relacl is not null
                    and a.grantee in ('anon'::regrole, 'authenticated'::regrole)$$, 'no table grants to anon or authenticated');
select is_empty($$select p.oid::regprocedure::text from pg_proc p cross join lateral aclexplode(p.proacl) a
                  where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace) and p.proacl is not null
                    and a.grantee in ('anon'::regrole, 'authenticated'::regrole)$$, 'no function grants to anon or authenticated');
select is_empty($$select c.oid::regclass::text || '.' || a.attname from pg_attribute a join pg_class c on c.oid = a.attrelid cross join lateral aclexplode(a.attacl) x
                  where c.relnamespace in ('public'::regnamespace, 'private'::regnamespace) and a.attacl is not null
                    and x.grantee in ('anon'::regrole, 'authenticated'::regrole)$$, 'no column grants to anon or authenticated');

-- tables removed as dead (T5a)
select hasnt_table('public', 'inflow_connector_types', 'inflow_connector_types removed: the registry is served from code, no reader and no writer');

select * from finish();
rollback;
