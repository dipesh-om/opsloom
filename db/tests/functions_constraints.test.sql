-- @feature functions
-- @description 0002 functions invariants: one draft, immutable published versions, append-only results
-- Run with: node scripts/db.mjs test functions_constraints.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set fn     '01900000-0000-7000-8000-0000000f0001'
\set v1     '01900000-0000-7000-8000-0000000f0011'
\set v2     '01900000-0000-7000-8000-0000000f0012'
\set res    '01900000-0000-7000-8000-0000000f0021'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

-- SQLSTATE raised by a statement, or 'ok'. wb_app has no usage on the extensions schema (pgTAP), so
-- values seen under that role are captured with set_config and asserted after `reset role`.
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

-- Fixture (postgres): function F in Acme with v1 published (and pointed to by published_version_id), v2 draft,
-- and one recorded result of v1.
insert into public.functions (workspace_id, id, key, name, published_version_id)
values (:'ws_a', :'fn', 'order_total', 'Order total', :'v1');
insert into public.function_versions (workspace_id, id, function_id, version, status, code, published_at)
values (:'ws_a', :'v1', :'fn', 1, 'published', '(input) => ({ total: 1 })', now()),
       (:'ws_a', :'v2', :'fn', 2, 'draft', '(input) => ({ total: 2 })', null);
insert into public.function_results (workspace_id, id, function_version_id, inputs_hash, output, context)
values (:'ws_a', :'res', :'v1', 'h1', '{"total": 1}', 'check');

-- 1
select throws_ok(
  format($$insert into public.function_versions (workspace_id, function_id, version) values (%L, %L, 3)$$, :'ws_a', :'fn'),
  '23505', null, 'a function has at most one draft version');

-- 2
select throws_ok(
  format($$update public.function_versions set code = 'x' where workspace_id = %L and id = %L$$, :'ws_a', :'v1'),
  'PT409', 'not_draft', 'the code of a published version cannot change');

-- 3
select lives_ok(
  format($$update public.function_versions set status = 'archived' where workspace_id = %L and id = %L$$, :'ws_a', :'v1'),
  'a published version can be archived');

-- 3b
select throws_ok(
  format($$update public.function_versions set status = 'published' where workspace_id = %L and id = %L$$, :'ws_a', :'v1'),
  'PT409', 'not_draft', 'an archived version cannot be republished');

-- 4
select lives_ok(
  format($$update public.function_versions set code = 'x' where workspace_id = %L and id = %L$$, :'ws_a', :'v2'),
  'a draft version can be edited');

-- 5 (wb_app, alice's claims): function_results is append-only
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.upd', pg_temp.sqlstate_of(format(
  $$update public.function_results set output = '{}' where workspace_id = %L and id = %L$$, :'ws_a', :'res')), true);
select set_config('t.del', pg_temp.sqlstate_of(format(
  $$delete from public.function_results where workspace_id = %L and id = %L$$, :'ws_a', :'res')), true);
-- 7 (wb_app, zed's claims): the tenant wall hides Acme's functions
select pg_temp.login(:'zed');
select set_config('t.zed', (select count(*) from public.functions where workspace_id = :'ws_a')::text, true);
select set_config('request.jwt.claims', '', true);
reset role;

select is(current_setting('t.upd'), '42501', 'wb_app cannot update function_results');
select is(current_setting('t.del'), '42501', 'wb_app cannot delete function_results');

-- 6
select throws_ok(
  format($$insert into public.function_versions (workspace_id, function_id, version, status, tests)
           values (%L, %L, 3, 'archived', '{}')$$, :'ws_a', :'fn'),
  '23514', null, 'function_versions.tests must be a JSON array');

-- 6b
select throws_ok(
  format($$insert into public.function_versions (workspace_id, function_id, version, status, input_schema)
           values (%L, %L, 3, 'archived', '[]')$$, :'ws_a', :'fn'),
  '23514', null, 'function_versions.input_schema must be a JSON object');

-- 6c
select throws_ok(
  format($$insert into public.function_versions (workspace_id, function_id, version, status)
           values (%L, %L, 0, 'archived')$$, :'ws_a', :'fn'),
  '23514', null, 'function_versions.version starts at 1');

-- 6d: the published pointer must be a version of the same function (checked immediately here; deferred otherwise)
set constraints public.functions_published_version_fkey immediate;
select throws_ok(
  format($$insert into public.functions (workspace_id, key, name, published_version_id) values (%L, 'other', 'Other', %L)$$,
         :'ws_a', :'v1'),
  '23503', null, 'functions.published_version_id must be a version of the same function');
set constraints public.functions_published_version_fkey deferred;

-- 7
select is(current_setting('t.zed'), '0', 'zed (Globex) sees no functions of Acme');

select * from finish();
rollback;
