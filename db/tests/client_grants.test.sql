-- @feature security
-- @description the client roles (authenticated, anon) read and write nothing on tenant tables; audit_log is append-only
-- Run with: node scripts/db.mjs test client_grants.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(6);

\set alice '11111111-1111-1111-1111-111111111111'
\set bob   '22222222-2222-2222-2222-222222222222'
\set carol '33333333-3333-3333-3333-333333333333'
\set zed   '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

-- Fixtures (as postgres).
insert into public.audit_log (workspace_id, actor_id, action) values (:'ws_a', :'alice', 'workspace.update');

-- 1
set local role authenticated;
select pg_temp.login(:'alice');
select throws_ok(
  format($$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'member')$$, :'ws_a', :'zed'),
  '42501', null, 'authenticated cannot insert into workspace_members');

-- 2
select set_config('t.auth_update', 'no error', true);
do $$ begin
  update public.audit_log set action = 'x';
exception when insufficient_privilege then perform set_config('t.auth_update', '42501', true);
end $$;
reset role;
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.app_update', 'no error', true);
select set_config('t.app_delete', 'no error', true);
do $$ begin
  update public.audit_log set action = 'x';
exception when insufficient_privilege then perform set_config('t.app_update', '42501', true);
end $$;
do $$ begin
  delete from public.audit_log;
exception when insufficient_privilege then perform set_config('t.app_delete', '42501', true);
end $$;
reset role;
select is(current_setting('t.auth_update') || ',' || current_setting('t.app_update') || ',' || current_setting('t.app_delete'),
          '42501,42501,42501',
          'audit_log is append-only: authenticated cannot update it; wb_app cannot update or delete it');

-- 3 (was: the client reads of notifications and profiles, removed with the client policies in CLEAN1-T5c)
set local role authenticated;
select pg_temp.login(:'carol');
select is(pg_temp.sqlstate_of('select count(*) from public.notifications') || ',' || pg_temp.sqlstate_of('select count(*) from public.profiles') || ',' || pg_temp.sqlstate_of('select count(*) from public.workspace_members'),
  '42501,42501,42501', 'authenticated reads nothing: no grant on notifications, profiles or workspace_members');
reset role;

-- 6
set local role anon;
select throws_ok('select count(*) from public.workspaces', '42501', null, 'anon selects nothing from workspaces (no grant)');
reset role;

-- 7
select is(has_function_privilege('authenticated', 'private.is_member(uuid)', 'execute'), false,
          'authenticated cannot execute private.is_member');

-- 8
set local role authenticated;
select pg_temp.login(:'carol');
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_comments (workspace_id, table_id, row_id, body) values (%L, %L, %L, 'x')$$, :'ws_a', gen_random_uuid(), gen_random_uuid()))
  || ',' || pg_temp.sqlstate_of(format($$update public.row_attachments set name = 'x' where workspace_id = %L$$, :'ws_a'))
  || ',' || pg_temp.sqlstate_of(format($$delete from public.row_assignees where workspace_id = %L$$, :'ws_a'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.row_followers (workspace_id, table_id, row_id, user_id) values (%L, %L, %L, %L)$$, :'ws_a', gen_random_uuid(), gen_random_uuid(), :'carol')),
  '42501,42501,42501,42501', 'authenticated cannot write row_comments, row_attachments, row_assignees or row_followers');

reset role;

select * from finish();
rollback;
