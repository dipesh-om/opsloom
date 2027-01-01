-- @feature platform-admin
-- @description per-workspace database roles (X2): role DDL only through wb_role_admin's functions, the hourly check fan-out, the console list, the drift gauge
-- Run with: node scripts/db.mjs test db_roles.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(37);

\set alice  '11111111-1111-1111-1111-111111111111'
\set vera   '19191919-1919-1919-1919-191919191919'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set sus    'cccccccc-0000-0000-0000-0000000000b1'
\set gone   'cccccccc-0000-0000-0000-0000000000b2'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.err_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

insert into identity.users (id, email, email_verified, name) values (:'vera', 'vera@example.com', true, 'vera') on conflict (id) do nothing;
insert into public.platform_members (user_id, role) values (:'vera', 'platform_viewer') on conflict (user_id) do update set role = excluded.role;
insert into public.workspaces (id, name, slug, key, owner_id, status, purge_after, status_changed_at) values
  (:'sus', 'Suspended', 'sus-ws', 'sus_ws', :'alice', 'suspended', null, now()),
  (:'gone', 'Gone', 'gone-ws', 'gone_ws', :'alice', 'deleting', now() + interval '1 day', now());

-- 1-3 the grants and the guard
select ok((select not rolcreaterole and not rolcanlogin and not rolsuper from pg_roles where rolname = 'wb_ddl')
      and (select rolcreaterole and not rolcanlogin and not rolsuper from pg_roles where rolname = 'wb_role_admin'),
  'wb_ddl holds no CREATEROLE; wb_role_admin is NOLOGIN with CREATEROLE only');
select is(private.db_role_name(:'ws_a'), 'wb_ws_acacacac000000000000000000000001', 'role name: wb_ws_ + the id as 32 hex digits');
select ok(has_function_privilege('wb_app', 'private.enqueue_db_role_checks()', 'execute')
      and not has_function_privilege('wb_app', 'private.db_role_check_run()', 'execute')
      and not has_function_privilege('authenticated', 'private.enqueue_db_role_checks()', 'execute')
      and not has_function_privilege('authenticated', 'private.platform_db_roles(text,uuid,int,uuid)', 'execute')
      and has_function_privilege('wb_app', 'private.platform_db_roles(text,uuid,int,uuid)', 'execute'),
  'the entry point and the list are for wb_app only; the fan-out itself is owner-only');

-- 4-9 the fan-out: one message per live workspace per hour
select set_config('t.deny', pg_temp.err_of($$select private.enqueue_db_role_checks()$$), true);
select set_config('t.run1', private.db_role_check_run()::text, true);
select set_config('t.run2', private.db_role_check_run()::text, true);
select is(current_setting('t.deny'), '42501:platform_forbidden', 'enqueue_db_role_checks refuses any session but the wb_service scheduler with empty claims');
select is(current_setting('t.run1') || ',' || current_setting('t.run2'), (select count(*)::text from public.workspaces where status in ('active', 'suspended')) || ',0',
  'the first run sends one message per active or suspended workspace, the second (same hour) none');
select is((select count(*)::int from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'db_roles.check' and workspace_id = :'sus'), 1, 'a suspended workspace is checked');
select is((select count(*)::int from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'db_roles.check' and workspace_id = :'gone'), 0, 'a deleting workspace is not');
select is((select message ->> 'idempotencyKey' from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'db_roles.check' and workspace_id = :'ws_a'),
  'db_roles.check:' || :'ws_a' || ':' || to_char(now() at time zone 'utc', 'YYYYMMDDHH24'), 'the key carries the workspace and the hour');
select is((select (message ->> 'jobId') = (message ->> 'idempotencyKey') and message ->> 'depth' = '0' and message -> 'rootRunId' = 'null'::jsonb
           from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'db_roles.check' and workspace_id = :'ws_a'),
  true, 'ledger-less message: key as job id, depth 0, no root run');
select ok((select max(available_at) - min(available_at) < interval '1 hour' from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'db_roles.check'),
  'the messages are spread over less than the hour');

-- 10-11 the gauge row
select ok(pg_get_functiondef('private.platform_scrape_stats()'::regprocedure) like '%db_role_drift%workspace_db_role_health%', 'platform_scrape_stats carries the db_role_drift row');
select ok(pg_get_functiondef('private.platform_scrape_stats()'::regprocedure) like '%session_user = ''wb_service''%', 'and is still wb_service-only');

-- 12-22 the console list
insert into public.workspace_db_role_health (workspace_id, role_name, schema_name, table_count, status, problems, checked_at)
values (:'ws_a', private.db_role_name(:'ws_a'), 'data_acme', 3, 'drifted', '[{"kind":"table_not_granted","object":"t","expected":"select","actual":"none"}]'::jsonb, now()),
       (:'globex', private.db_role_name(:'globex'), 'data_globex', 1, 'healthy', '[]'::jsonb, now());
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.l0', pg_temp.err_of($$select * from private.platform_db_roles(null, null, 50, null)$$), true);
select pg_temp.login(:'vera');
select set_config('t.l1', (select string_agg(workspace_slug || ':' || status, ',' order by workspace_id) from private.platform_db_roles(null, null, 50, null)), true);
select set_config('t.l2', (select string_agg(workspace_slug, ',') from private.platform_db_roles('unhealthy', null, 50, null)), true);
select set_config('t.l3', (select string_agg(workspace_slug, ',') from private.platform_db_roles('unknown', null, 50, null)), true);
select set_config('t.l4', (select string_agg(workspace_slug, ',' order by workspace_id) from private.platform_db_roles(null, :'ws_a', 50, null)), true);
select set_config('t.l5', (select count(*)::text from private.platform_db_roles(null, null, 1, null)), true);
select set_config('t.l6', (select status || ':' || workspace_slug from private.platform_db_roles(null, null, 50, :'gone')), true);
select set_config('t.l7', pg_temp.err_of($$select * from private.platform_db_roles('bogus', null, 50, null)$$), true);
select set_config('t.l8', (select table_count || ':' || role_name from private.platform_db_roles('drifted', null, 50, null)), true);
reset role;
select is(current_setting('t.l0'), '42501:platform_forbidden', 'the list needs a platform role');
select ok(current_setting('t.l1') like '%sus-ws:unknown%' and current_setting('t.l1') like '%:drifted%' and current_setting('t.l1') like '%:healthy%' and current_setting('t.l1') not like '%gone-ws%',
  'the list covers live workspaces only; never checked reads as unknown');
select is(current_setting('t.l2'), (select slug from public.workspaces where id = :'ws_a'), 'status=unhealthy is drifted, missing_role or error');
select ok(current_setting('t.l3') like '%sus-ws%' and current_setting('t.l3') not like '%gone-ws%', 'status=unknown lists the never-checked');
select ok(current_setting('t.l4') not like '%' || (select slug from public.workspaces where id = :'ws_a') || '%' and current_setting('t.l4') like '%sus-ws%', 'the cursor is a keyset by workspace id');
select is(current_setting('t.l5'), '1', 'the limit is applied');
select is(current_setting('t.l6'), 'unknown:gone-ws', 'p_ws narrows to one workspace of any status');
select is(current_setting('t.l7'), '22023:invalid_status', 'an unknown status is rejected');
select is(current_setting('t.l8'), '3:wb_ws_acacacac000000000000000000000001', 'the row carries the stored table count and the derived role name');

-- 22-23 nobody who can run tenant DDL can create a login role: wb_ddl and wb_app cannot create roles at all, and wb_service (which
-- can SET ROLE to wb_app and wb_ddl) reaches no role that can
create schema data_dbr_test authorization wb_ddl;
set local role wb_ddl;
select set_config('t.n1', pg_temp.err_of($$create role wb_evil login$$) || '|' || pg_temp.err_of($$create role wb_evil2 nologin$$), true);
reset role;
set local role wb_app;
select set_config('t.n2', pg_temp.err_of($$create role wb_evil3 login$$), true);
reset role;
select is(current_setting('t.n1'), '42501:permission denied to create role|42501:permission denied to create role', 'wb_ddl cannot create a login role, nor any role');
select ok(current_setting('t.n2') like '42501:%'
      and not exists (select 1 from pg_roles where rolname like 'wb\_evil%'), 'wb_app cannot create a login role');
select ok(not (select rolcreaterole or rolsuper or rolbypassrls from pg_roles where rolname = 'wb_service')
      and not pg_has_role('wb_service', 'wb_role_admin', 'member')
      and not pg_has_role('wb_service', 'wb_owner', 'member')
      and not pg_has_role('wb_app', 'wb_role_admin', 'member') and not pg_has_role('wb_ddl', 'wb_role_admin', 'member')
      and not exists (select 1 from pg_roles r where pg_has_role('wb_service', r.oid, 'member') and r.rolcreaterole and r.rolname <> 'wb_service'),
  'wb_service reaches no CREATEROLE role through membership (wb_app and wb_ddl are not CREATEROLE)');

-- 24-27 what the server does through DdlPool: role DDL via the definer functions, grants as wb_ddl
set local role wb_ddl;
select set_config('t.c1', pg_temp.err_of($$select private.ensure_ws_role('ffffffff-0000-0000-0000-000000000001')$$)
  || pg_temp.err_of($$select private.ensure_ws_role('ffffffff-0000-0000-0000-000000000001')$$), true);
select set_config('t.c3', pg_temp.err_of($$alter role wb_ws_ffffffff000000000000000000000001 login$$), true);
select set_config('t.c2', pg_temp.err_of($$grant usage on schema data_dbr_test to wb_ws_ffffffff000000000000000000000001$$)
  || pg_temp.err_of($$alter default privileges for role wb_ddl in schema data_dbr_test grant select, insert, update on tables to wb_ws_ffffffff000000000000000000000001$$)
  || pg_temp.err_of($$create table data_dbr_test.t_x (id int)$$), true);
reset role;
select is(current_setting('t.c1'), 'okok', 'wb_ddl creates a workspace role through ensure_ws_role (idempotent)');
select ok((select not rolcanlogin and not rolsuper and not rolcreaterole and not rolcreatedb and not rolreplication and not rolbypassrls and not rolinherit
           from pg_roles where rolname = 'wb_ws_ffffffff000000000000000000000001')
      and pg_get_userbyid((select proowner from pg_proc where proname = 'ensure_ws_role')) = 'wb_role_admin',
  'the role is NOLOGIN without any attribute; the function is owned by wb_role_admin');
select ok(current_setting('t.c3') like '42501:%', 'wb_ddl cannot alter the role it asked for (no login)');
select is(current_setting('t.c2'), 'okokok', 'and grants it usage and default privileges on a schema it owns');
select ok(has_schema_privilege('wb_ws_ffffffff000000000000000000000001', 'data_dbr_test', 'usage')
      and has_table_privilege('wb_ws_ffffffff000000000000000000000001', 'data_dbr_test.t_x', 'select, insert, update')
      and not has_table_privilege('wb_ws_ffffffff000000000000000000000001', 'data_dbr_test.t_x', 'delete')
      and not has_schema_privilege('wb_ws_ffffffff000000000000000000000001', 'identity', 'usage'),
  'a table created later is covered by the default privileges (no delete) and the role reaches no other schema');

-- 28a-b wb_ddl has no ADMIN or membership on a workspace role: it can neither grant it nor drop it; wb_owner is the only member of wb_role_admin
set local role wb_ddl;
select set_config('t.m1', pg_temp.err_of($$grant wb_ws_ffffffff000000000000000000000001 to wb_ddl$$), true);
select set_config('t.m2', pg_temp.err_of($$drop role wb_ws_ffffffff000000000000000000000001$$), true);
reset role;
select ok(current_setting('t.m1') like '42501:%' and current_setting('t.m2') like '42501:%', 'wb_ddl can neither grant nor drop a workspace role');
select is((select string_agg(m.rolname, ',' order by m.rolname) from pg_auth_members am join pg_roles r on r.oid = am.roleid join pg_roles m on m.oid = am.member where r.rolname = 'wb_role_admin'),
  'wb_owner', 'the only member of wb_role_admin is wb_owner');
select ok(not exists (select 1 from pg_auth_members am join pg_roles r on r.oid = am.roleid join pg_roles m on m.oid = am.member
                      where r.rolname like 'wb\_ws\_%' and m.rolname in ('wb_ddl', 'wb_app', 'wb_service', 'wb_owner') and (am.inherit_option or am.set_option)),
  'no workspace role grants SET or INHERIT to wb_ddl, wb_app, wb_service or wb_owner (createrole_self_grant is off in the definers)');
select ok((select bool_and(coalesce(p.proconfig, '{}') @> array['search_path=""', 'createrole_self_grant='])
           from pg_proc p where p.proname in ('ensure_ws_role', 'set_ws_role_nologin', 'drop_ws_role') and p.pronamespace = 'private'::regnamespace),
  'the role definers pin search_path and createrole_self_grant');

-- 28 only wb_ddl may call the role functions
select ok(has_function_privilege('wb_ddl', 'private.ensure_ws_role(uuid)', 'execute')
      and has_function_privilege('wb_ddl', 'private.set_ws_role_nologin(uuid)', 'execute')
      and has_function_privilege('wb_ddl', 'private.drop_ws_role(uuid)', 'execute')
      and not has_function_privilege('wb_app', 'private.ensure_ws_role(uuid)', 'execute')
      and not has_function_privilege('wb_app', 'private.drop_ws_role(uuid)', 'execute')
      and not has_function_privilege('authenticated', 'private.ensure_ws_role(uuid)', 'execute')
      and not has_function_privilege('public', 'private.set_ws_role_nologin(uuid)', 'execute'),
  'the role functions are executable by wb_ddl alone');

-- 29 repair resets a login flag, drop removes the role (the drift is made as wb_role_admin, the only role with ADMIN on it)
set local role wb_role_admin;
alter role wb_ws_ffffffff000000000000000000000001 login createrole;
reset role;
set local role wb_ddl;
select private.set_ws_role_nologin('ffffffff-0000-0000-0000-000000000001');
reset role;
select ok((select not rolcanlogin and not rolcreaterole from pg_roles where rolname = 'wb_ws_ffffffff000000000000000000000001'), 'set_ws_role_nologin resets login and createrole');

-- 30 no workspace role can log in; a null id is refused; drop removes the role
set local role wb_ddl;
select set_config('t.d1', pg_temp.err_of($$select private.ensure_ws_role(null)$$), true);
drop schema data_dbr_test cascade; -- the purge drops the schema first: a role still holding grants cannot be dropped
select private.drop_ws_role('ffffffff-0000-0000-0000-000000000001');
reset role;
select ok(current_setting('t.d1') <> 'ok'
      and not exists (select 1 from pg_roles where rolname like 'wb\_ws\_%' and (rolcanlogin or rolsuper or rolcreaterole or rolcreatedb or rolbypassrls))
      and not exists (select 1 from pg_roles where rolname = 'wb_ws_ffffffff000000000000000000000001'),
  'no workspace role can log in or holds an attribute; null is refused; drop_ws_role removes the role');

select is((select array_agg(distinct pg_get_userbyid(proowner)::text) from pg_proc
           where proname in ('ensure_ws_role', 'set_ws_role_nologin', 'drop_ws_role')), array['wb_role_admin'],
  'all three role functions are owned by wb_role_admin');

select * from finish();
rollback;
