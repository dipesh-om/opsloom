-- @feature data-model
-- @description 0020 readable names: data_tables.schema_version and private.assert_schema_version (Track A Task 3)
-- Run with: node scripts/db.mjs test readable_names.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(27);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set mod    '01900000-0000-7000-8000-00000000f001'
\set tbl    '01900000-0000-7000-8000-00000000f002'
\set nope   '01900000-0000-7000-8000-00000000f0ff'

insert into public.modules (id, workspace_id, key, name) values (:'mod', :'ws_a', 'rn_probe', 'Probe');
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name)
values (:'tbl', :'ws_a', :'mod', 'rn_probe', 'Probe', 'rn_probe');

-- 1-3 the column
select has_column('public', 'data_tables', 'schema_version', 'data_tables has schema_version');
select col_not_null('public', 'data_tables', 'schema_version', 'schema_version is not null');
select is((select schema_version from public.data_tables where id = :'tbl'), 1::bigint, 'schema_version defaults to 1');

-- 4-8 the function
select has_function('private', 'assert_schema_version', array['uuid', 'bigint'], 'private.assert_schema_version(uuid, bigint) exists');
select ok(
  (select p.prosecdef and p.provolatile = 's' and p.proparallel = 'r' and coalesce(p.proconfig, '{}') @> array['search_path=""']
     from pg_proc p where p.oid = 'private.assert_schema_version(uuid,bigint)'::regprocedure),
  'assert_schema_version is security definer, stable, parallel restricted, search_path = ""');
select function_privs_are('private', 'assert_schema_version', array['uuid', 'bigint'], 'wb_app', array['EXECUTE'], 'wb_app may execute it');
select ok(
  not has_function_privilege('anon', 'private.assert_schema_version(uuid,bigint)', 'execute')
  and not has_function_privilege('authenticated', 'private.assert_schema_version(uuid,bigint)', 'execute'),
  'anon and authenticated may not execute it');
select ok(not has_function_privilege('service_role', 'private.assert_schema_version(uuid,bigint)', 'execute'),
  'service_role may not execute it');

-- 9-10 as wb_app with no membership context (no jwt claims), the way the server calls it
create function pg_temp.as_wb_app(p_sql text) returns text language plpgsql as $$
declare v text;
begin
  set local role wb_app;
  perform set_config('request.jwt.claims', '', true);
  begin
    execute p_sql into v;
  exception when others then
    v := 'err ' || sqlstate || ' ' || sqlerrm;
  end;
  reset role;
  return v;
end $$;
select is(pg_temp.as_wb_app(format($$select private.assert_schema_version(%L, 1)$$, :'tbl')), 'true',
  'wb_app without a membership context: matching version returns true');
select is(pg_temp.as_wb_app(format($$select private.assert_schema_version(%L, 2)$$, :'tbl')), 'err WB001 schema_changed',
  'wb_app without a membership context: wrong version raises WB001');

-- 11-13 behaviour
select is(private.assert_schema_version(:'tbl', 1), true, 'matching version returns true');
select throws_ok(format($$select private.assert_schema_version(%L, 2)$$, :'tbl'), 'WB001', 'schema_changed', 'wrong version raises WB001');
select throws_ok(format($$select private.assert_schema_version(%L, 1)$$, :'nope'), 'WB001', 'schema_changed', 'unknown table raises WB001');

-- 14-16 no leak: no detail, no version in the message
create function pg_temp.err_of(p_sql text) returns text language plpgsql as $$
declare v_msg text; v_detail text; v_hint text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics v_msg = message_text, v_detail = pg_exception_detail, v_hint = pg_exception_hint;
  return v_msg || '|' || coalesce(v_detail, '') || '|' || coalesce(v_hint, '');
end $$;
select is(pg_temp.err_of(format($$select private.assert_schema_version(%L, 7)$$, :'tbl')), 'schema_changed||',
  'the error carries no detail or hint');
select throws_like(format($$select private.assert_schema_version(%L, 7)$$, :'tbl'), '%schema_changed', 'the message is the fixed word');
select matches(pg_temp.err_of(format($$select private.assert_schema_version(%L, 7)$$, :'nope')), '^schema_changed\|\|$', 'an unknown table leaks nothing either');

-- 17-18 schema_version never decreases (WB003)
update public.data_tables set schema_version = 3 where id = :'tbl';
select throws_ok(format($$update public.data_tables set schema_version = 2 where id = %L$$, :'tbl'), 'WB003', 'schema_version_cannot_decrease', 'a decrease of schema_version raises WB003');
select lives_ok(format($$update public.data_tables set schema_version = 3, name = 'Probe 2' where id = %L$$, :'tbl'), 'an unchanged schema_version is allowed');

-- 19-29 Task 4: workspaces.key, hidden from members
select col_not_null('public', 'workspaces', 'key', 'workspaces.key is not null');
select is((select key from public.workspaces where id = :'ws_a'), 'acme', 'the seed key of Acme');
select throws_ok(format($$update public.workspaces set key = 'renamed' where id = %L$$, :'ws_a'), '42501', 'workspace key is immutable', 'updating key throws 42501');
select lives_ok(format($$update public.workspaces set key = key, name = 'Acme Field Services' where id = %L$$, :'ws_a'), 'a no-op key update is allowed');
select throws_ok(format($$insert into public.workspaces (id, name, slug, key, owner_id) values (gen_random_uuid(), 'P', 'p-x', 'pg_x', '11111111-1111-1111-1111-111111111111')$$), '23514', null, 'key pg_x violates the check');
select throws_ok(format($$insert into public.workspaces (id, name, slug, key, owner_id) values (gen_random_uuid(), 'P', 'p-y', 'supabase_x', '11111111-1111-1111-1111-111111111111')$$), '23514', null, 'key supabase_x violates the check');
select throws_ok(format($$insert into public.workspaces (id, name, slug, key, owner_id) values (gen_random_uuid(), 'P', 'p-z', 'acme', '11111111-1111-1111-1111-111111111111')$$), '23505', null, 'a duplicate key violates the unique constraint');
-- key is hidden from clients: the client roles hold no grant on workspaces (CLEAN1-T5c)
select ok(
  not has_column_privilege('anon', 'public.workspaces', 'key', 'select') and not has_column_privilege('authenticated', 'public.workspaces', 'key', 'update')
  and has_column_privilege('wb_app', 'public.workspaces', 'key', 'select'),
  'anon has no access to key, authenticated cannot write it, wb_app reads it');
set local role authenticated;
select throws_ok($$select key from public.workspaces$$, '42501', null, 'authenticated cannot read workspaces.key');
reset role;

select * from finish();
rollback;
