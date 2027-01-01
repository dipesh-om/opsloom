-- @feature rules
-- @description rules: calc/check columns, the recompute origin and row_history.rule_ref written from wb.rule_ref
-- Run with: node scripts/db.mjs test db/tests/rules_calc.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(34);

\set carol  '33333333-3333-3333-3333-333333333333'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set tbl    '0190aaaa-0000-7000-8000-0000000000c1'
\set col    '0190aaaa-0000-7000-8000-0000000000c2'
\set row1   '0190aaaa-0000-7000-8000-0000000000c3'

create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

-- 1-4 the new columns exist with the right shape
select col_type_is('public', 'data_columns', 'calc', 'jsonb', 'data_columns.calc is jsonb');
select col_type_is('public', 'data_columns', 'calc_status', 'text', 'data_columns.calc_status is text');
select is((select is_nullable || ',' || column_default from information_schema.columns
           where table_schema = 'public' and table_name = 'data_columns' and column_name = 'calc_hidden_override'),
  'NO,false', 'calc_hidden_override is not null default false');
select is((select is_nullable || ',' || column_default from information_schema.columns
           where table_schema = 'public' and table_name = 'data_tables' and column_name = 'checks'),
  $$NO,'[]'::jsonb$$, 'data_tables.checks is not null default []');

select col_type_is('public', 'data_columns', 'calc_run', 'uuid', 'data_columns.calc_run is uuid (the backfill run that owns the column)');
select col_type_is('public', 'data_columns', 'calc_cursor', 'uuid', 'data_columns.calc_cursor is uuid (the last row id that run finished)');

-- Fixture (postgres): a table, a column, and a generated table with both triggers.
insert into public.modules (workspace_id, id, key, name)
values (:'ws_a', '0190aaaa-0000-7000-8000-0000000000c0', 'calc_mod', 'Calc module');
insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name)
values (:'ws_a', :'tbl', '0190aaaa-0000-7000-8000-0000000000c0', 'calc_tbl', 'Calc table',
        'calc_tbl');
insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name, position)
values (:'ws_a', :'col', :'tbl', 'a', 'A', 'text', 'a', 1);

-- 5-7 calc_status check, defaults
select is(pg_temp.sqlstate_of(format($$update public.data_columns set calc_status = 'bogus' where id = %L$$, :'col')),
  '23514', 'calc_status accepts only computing, ready, failed');
select is(pg_temp.sqlstate_of(format($$update public.data_columns set calc_status = 'computing' where id = %L$$, :'col')),
  'ok', 'calc_status computing is accepted');
select is((select calc is null and not calc_hidden_override from public.data_columns where id = :'col'), true,
  'a plain column has no calc and no override');
select is((select data_type || ',' || is_nullable from information_schema.columns
           where table_schema = 'public' and table_name = 'data_columns' and column_name = 'calc_override_reads'),
  'ARRAY,YES', 'calc_override_reads is a nullable text[] (0016)');


set local role wb_ddl;
create table data_acme.calc_tbl (
  id uuid primary key,
  row_no bigint not null unique,
  created_at timestamptz not null default now(), created_by uuid,
  updated_at timestamptz not null default now(), updated_by uuid,
  version int not null default 1,
  archived_at timestamptz,
  search_text text,
  _external_key text, _source_id uuid, _row_hash text, _last_seen_sync_run uuid,
  _rule_issues jsonb,
  a text
);
create trigger wb_row_before before insert or update
  on data_acme.calc_tbl
  for each row execute function private.row_before_write(
    '{"ws":"acacacac-0000-0000-0000-000000000001","table":"0190aaaa-0000-7000-8000-0000000000c1","search":["a"],"keys":{"a":"a"}}');
create trigger wb_row_after after insert or update
  on data_acme.calc_tbl
  for each row execute function private.row_after_write(
    '{"ws":"acacacac-0000-0000-0000-000000000001","table":"0190aaaa-0000-7000-8000-0000000000c1","search":["a"],"keys":{"a":"a"}}');
grant usage on schema data_acme to wb_app;
grant select, insert, update on data_acme.calc_tbl to wb_app;
reset role;

create view pg_temp.h as select * from public.row_history where table_id = '0190aaaa-0000-7000-8000-0000000000c1';

-- 8 ui write: no rule_ref
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('wb.origin', 'ui', true), set_config('wb.actor', :'carol', true);
insert into data_acme.calc_tbl (id, row_no, a)
values (:'row1', 1, 'x');
reset role;
select is((select count(*) || ',' || bool_and(rule_ref is null) from pg_temp.h), '1,true',
  'a write without wb.rule_ref leaves row_history.rule_ref null');
delete from public.row_history where table_id = :'tbl';

-- 9-10 recompute write with wb.rule_ref
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('wb.origin', 'recompute', true), set_config('wb.rule_ref', '{"key":"travel_allowance","versionNo":2}', true);
update data_acme.calc_tbl set a = 'y' where id = :'row1';
reset role;
select is((select origin from pg_temp.h), 'recompute', 'row_history accepts origin recompute');
select is((select rule_ref from pg_temp.h), '{"key":"travel_allowance","versionNo":2}'::jsonb,
  'wb.rule_ref is copied into row_history.rule_ref');
delete from public.row_history where table_id = :'tbl';

-- 11 an empty wb.rule_ref counts as none
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('wb.rule_ref', '', true);
update data_acme.calc_tbl set a = 'z' where id = :'row1';
reset role;
select is((select rule_ref is null from pg_temp.h), true, 'an empty wb.rule_ref gives a null rule_ref');
delete from public.row_history where table_id = :'tbl';

-- 15-16 malformed / non-object wb.rule_ref drops provenance and the write still succeeds
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('wb.origin', 'recompute', true), set_config('wb.rule_ref', '{not json', true);
update data_acme.calc_tbl set a = 'm1' where id = :'row1';
reset role;
select is((select count(*) || ',' || bool_and(rule_ref is null) from pg_temp.h), '1,true',
  'a malformed wb.rule_ref gives a null rule_ref and the write succeeds');
delete from public.row_history where table_id = :'tbl';

set local role wb_app;
select pg_temp.login(:'carol');
select set_config('wb.rule_ref', '[1,2]', true);
update data_acme.calc_tbl set a = 'm2' where id = :'row1';
reset role;
select is((select count(*) || ',' || bool_and(rule_ref is null) from pg_temp.h), '1,true',
  'a non-object wb.rule_ref gives a null rule_ref and the write succeeds');
delete from public.row_history where table_id = :'tbl';

-- 17 an INSERT carries rule_ref
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('wb.origin', 'recompute', true), set_config('wb.rule_ref', '{"key":"k2","versionNo":1}', true);
insert into data_acme.calc_tbl (id, row_no, a)
values ('0190aaaa-0000-7000-8000-0000000000e2', 2, 'ins');
reset role;
select is((select rule_ref from pg_temp.h where row_id = '0190aaaa-0000-7000-8000-0000000000e2'),
  '{"key":"k2","versionNo":1}'::jsonb, 'an INSERT carries rule_ref');
delete from public.row_history where table_id = :'tbl';

-- 18 function attributes survive
select is((select p.prosecdef::text || ',' || coalesce(p.proconfig[1], '')
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'private' and p.proname = 'row_after_write'),
  'false,search_path=""', 'row_after_write stays security invoker with an empty search_path');

-- 19 every pre-existing origin is still accepted
create temp table pg_temp.o_ok (origin text, ok boolean);
do $$
declare o text;
begin
  foreach o in array array['ui', 'api', 'workflow', 'inflow', 'import'] loop
    perform set_config('wb.origin', o, true);
    perform set_config('wb.rule_ref', '', true);
    update data_acme.calc_tbl set a = 'o_' || o where id = '0190aaaa-0000-7000-8000-0000000000e2';
  end loop;
end $$;
select is((select string_agg(origin, ',' order by origin) from public.row_history where table_id = :'tbl'),
  'api,import,inflow,ui,workflow', 'ui, api, workflow, inflow and import origins are still accepted');
delete from public.row_history where table_id = :'tbl';
select set_config('wb.origin', '', true), set_config('wb.rule_ref', '', true);

-- 22-25 _rule_issues is not a c_ column: it never bumps the version, never reaches row_history, and rides along on a real change
update data_acme.calc_tbl set a = 'base' where id = '0190aaaa-0000-7000-8000-0000000000e2';
delete from public.row_history where table_id = :'tbl';
create temp table pg_temp.v0 as select version from data_acme.calc_tbl where id = '0190aaaa-0000-7000-8000-0000000000e2';
update data_acme.calc_tbl
   set _rule_issues = '[{"kind":"calc","key":"a","code":"missing_input","message":"m","at":"2026-01-01T00:00:00.000Z"}]'
 where id = '0190aaaa-0000-7000-8000-0000000000e2';
select is((select t.version = (select version from pg_temp.v0) from data_acme.calc_tbl t where t.id = '0190aaaa-0000-7000-8000-0000000000e2'),
  true, 'an update that only sets _rule_issues does not bump the version');
select is((select count(*) from public.row_history where table_id = :'tbl'), 0::bigint, 'and writes no history row');
update data_acme.calc_tbl
   set a = 'with issues', _rule_issues = null where id = '0190aaaa-0000-7000-8000-0000000000e2';
select is((select t.version = (select version + 1 from pg_temp.v0) from data_acme.calc_tbl t where t.id = '0190aaaa-0000-7000-8000-0000000000e2'),
  true, 'a c_ change with _rule_issues in the same statement is one version bump');
select is((select jsonb_array_length(changes) || ',' || (changes -> 0 ->> 'column') from public.row_history where table_id = :'tbl'),
  '1,a', 'and one history row naming only the real column, never _rule_issues');
delete from public.row_history where table_id = :'tbl';

-- 26-31 wb.skip_history names ONE column: only that column going from null to a value skips history (Task 49)
update data_acme.calc_tbl set a = null where id = '0190aaaa-0000-7000-8000-0000000000e2';
delete from public.row_history where table_id = :'tbl';
select set_config('wb.origin', 'recompute', true), set_config('wb.skip_history', 'a', true);
create temp table pg_temp.v1 as select version from data_acme.calc_tbl where id = '0190aaaa-0000-7000-8000-0000000000e2';
update data_acme.calc_tbl set a = 'filled' where id = '0190aaaa-0000-7000-8000-0000000000e2';
select is((select count(*) from public.row_history where table_id = :'tbl'), 0::bigint, 'skip_history a: a null -> value of a writes no history row');
select is((select t.version = (select version + 1 from pg_temp.v1) from data_acme.calc_tbl t where t.id = '0190aaaa-0000-7000-8000-0000000000e2'),
  true, 'and the version still moves');
update data_acme.calc_tbl set a = 'changed' where id = '0190aaaa-0000-7000-8000-0000000000e2';
select is((select count(*) from public.row_history where table_id = :'tbl'), 1::bigint, 'skip_history a: a change of a column that already held a value is recorded');
delete from public.row_history where table_id = :'tbl';
update data_acme.calc_tbl set a = null where id = '0190aaaa-0000-7000-8000-0000000000e2';
delete from public.row_history where table_id = :'tbl';
update data_acme.calc_tbl set a = 'filled again', archived_at = now() where id = '0190aaaa-0000-7000-8000-0000000000e2';
select is((select count(*) from public.row_history where table_id = :'tbl'), 1::bigint, 'skip_history a: null -> value together with another change is recorded');
update data_acme.calc_tbl set archived_at = null where id = '0190aaaa-0000-7000-8000-0000000000e2';
update data_acme.calc_tbl set a = null where id = '0190aaaa-0000-7000-8000-0000000000e2';
delete from public.row_history where table_id = :'tbl';
select set_config('wb.skip_history', 'c_other', true);
update data_acme.calc_tbl set a = 'not the skipped one' where id = '0190aaaa-0000-7000-8000-0000000000e2';
select is((select count(*) from public.row_history where table_id = :'tbl'), 1::bigint, 'skip_history naming another column records the change');
select set_config('wb.skip_history', '', true);
update data_acme.calc_tbl set a = null where id = '0190aaaa-0000-7000-8000-0000000000e2';
delete from public.row_history where table_id = :'tbl';
update data_acme.calc_tbl set a = 'recorded' where id = '0190aaaa-0000-7000-8000-0000000000e2';
select is((select count(*) from public.row_history where table_id = :'tbl'), 1::bigint, 'an empty skip_history records the history row');
delete from public.row_history where table_id = :'tbl';

-- 20-21 shape checks
select is(pg_temp.sqlstate_of(format($$update public.data_tables set checks = '{}' where id = %L$$, :'tbl')), '23514',
  'tables.checks must be a json array');
select is(pg_temp.sqlstate_of(format($$insert into public.row_history (workspace_id, table_id, row_id, origin, rule_ref)
  values (%L, %L, %L, 'recompute', '[]')$$, :'ws_a', :'tbl', :'row1')), '23514', 'row_history.rule_ref must be a json object');

-- 12 other origins still rejected
select is(pg_temp.sqlstate_of(format($$insert into public.row_history (workspace_id, table_id, row_id, origin)
  values (%L, %L, %L, 'bogus')$$, :'ws_a', :'tbl', :'row1')), '23514', 'an unknown origin is still refused');

-- 13 checks stays a jsonb value
update public.data_tables set checks = '[{"key":"k","expr":{"op":"gt","args":[1,0]},"message":"m"}]' where id = :'tbl';
select is((select checks from public.data_tables where id = :'tbl'), '[{"key":"k","expr":{"op":"gt","args":[1,0]},"message":"m"}]'::jsonb, 'tables.checks stores the check list');

-- 14
select is(pg_temp.sqlstate_of(format($$update public.data_tables set checks = null where id = %L$$, :'tbl')), '23502',
  'tables.checks is never null');

select * from finish();
rollback;
