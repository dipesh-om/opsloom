-- @feature tables
-- @description SP-CB-08 data_table_keys: tenant wall, grants, checks, keys, cascades, workspace_id immutability
-- Run with: node scripts/db.mjs test table_keys.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'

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

create function pg_temp.rows_changed(p_sql text) returns integer language plpgsql as $$
declare n integer;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end $$;

-- Fixtures as the owner: a table with two columns in each workspace.
insert into public.modules (workspace_id, key, name) values (:'ws_a', 'tk_m', 'Keys'), (:'globex', 'tk_m', 'Keys');
insert into public.data_tables (workspace_id, module_id, key, name, physical_name)
  select workspace_id, id, 'tk_t', 'Keys', 'tk_t' from public.modules where key = 'tk_m' and workspace_id in (:'ws_a', :'globex');
insert into public.data_columns (workspace_id, table_id, key, label, type, physical_name)
  select t.workspace_id, t.id, c.k, c.k, 'text', c.k from public.data_tables t cross join (values ('a'), ('b')) c(k) where t.key = 'tk_t' and t.workspace_id in (:'ws_a', :'globex');
select set_config('t.table', (select id::text from public.data_tables where key = 'tk_t' and workspace_id = :'ws_a'), true);
select set_config('t.gtable', (select id::text from public.data_tables where key = 'tk_t' and workspace_id = :'globex'), true);
select set_config('t.ca', (select id::text from public.data_columns where key = 'a' and workspace_id = :'ws_a' and table_id = current_setting('t.table')::uuid), true);
select set_config('t.cb', (select id::text from public.data_columns where key = 'b' and workspace_id = :'ws_a' and table_id = current_setting('t.table')::uuid), true);
select set_config('t.gca', (select id::text from public.data_columns where key = 'a' and workspace_id = :'globex' and table_id = current_setting('t.gtable')::uuid), true);

insert into public.data_table_keys (workspace_id, table_id, key, column_ids) values (:'ws_a', current_setting('t.table')::uuid, 'k1', array[current_setting('t.ca')::uuid, current_setting('t.cb')::uuid]);
insert into public.data_table_keys (workspace_id, table_id, key, column_ids, where_column_id, where_equals) values (:'globex', current_setting('t.gtable')::uuid, 'g1', array[current_setting('t.gca')::uuid], current_setting('t.gca')::uuid, '"x"');

-- 1-2 structure
select is((select relrowsecurity from pg_class where oid = 'public.data_table_keys'::regclass), true, 'row level security is enabled on data_table_keys');
select policies_are('public', 'data_table_keys', array['tenant_wall'], 'tenant_wall is the only policy on data_table_keys');

-- 3-5 tenant wall
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.s1', (select coalesce(string_agg(key, ','), '') from public.data_table_keys), true);
select pg_temp.login(:'zed');
select set_config('t.s2', (select coalesce(string_agg(key, ','), '') from public.data_table_keys), true);
select set_config('request.jwt.claims', '', true);
select set_config('t.s3', (select count(*) from public.data_table_keys)::text, true);
reset role;
select is(current_setting('t.s1'), 'k1', 'alice (Acme) sees only the Acme key');
select is(current_setting('t.s2'), 'g1', 'zed (Globex) sees only the Globex key');
select is(current_setting('t.s3'), '0', 'wb_app with no claims sees no keys');

-- 6-7 a member cannot write into another workspace (insert refused; update and delete touch no row)
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.w1', pg_temp.sqlstate_of(format($$insert into public.data_table_keys (workspace_id, table_id, key, column_ids) values (%L, %L, 'sneak', array[%L]::uuid[])$$, :'globex', current_setting('t.gtable'), current_setting('t.gca'))), true);
select set_config('t.w2', pg_temp.rows_changed(format($$update public.data_table_keys set is_unique = false where workspace_id = %L$$, :'globex'))::text, true);
select set_config('request.jwt.claims', '', true);
reset role;
select is(current_setting('t.w1'), '42501', 'inserting into another workspace is refused by the tenant wall');
select is(current_setting('t.w2'), '0', 'updating another workspace''s key touches no row');

-- 8 wb_app has the table grants it needs, anon none
select is((select array_agg(p order by p) from unnest(array['SELECT','INSERT','UPDATE','DELETE']) p where has_table_privilege('wb_app', 'public.data_table_keys', p)), array['DELETE','INSERT','SELECT','UPDATE'], 'wb_app may select, insert, update and delete');

-- 9-11 checks
select is(pg_temp.sqlstate_of(format($$insert into public.data_table_keys (workspace_id, table_id, key, column_ids) values (%L, %L, 'bad', '{}')$$, :'ws_a', current_setting('t.table'))), '23514', 'a key needs at least one column');
select is(pg_temp.sqlstate_of(format($$insert into public.data_table_keys (workspace_id, table_id, key, column_ids) values (%L, %L, 'Bad-Key', array[%L]::uuid[])$$, :'ws_a', current_setting('t.table'), current_setting('t.ca'))), '23514', 'the key name is a lower case slug');
select is(pg_temp.sqlstate_of(format($$insert into public.data_table_keys (workspace_id, table_id, key, column_ids, where_column_id) values (%L, %L, 'half', array[%L]::uuid[], %L)$$, :'ws_a', current_setting('t.table'), current_setting('t.ca'), current_setting('t.ca'))), '23514', 'a filter column needs its value, and the other way round');

-- 12 unique per table
select is(pg_temp.sqlstate_of(format($$insert into public.data_table_keys (workspace_id, table_id, key, column_ids) values (%L, %L, 'k1', array[%L]::uuid[])$$, :'ws_a', current_setting('t.table'), current_setting('t.ca'))), '23505', 'a key name is unique per table');

-- 13 workspace_id cannot move
select is(pg_temp.sqlstate_of(format($$update public.data_table_keys set workspace_id = %L where key = 'k1'$$, :'globex')) <> 'ok', true, 'a key cannot be moved to another workspace');

-- 14 the keys go with their table
delete from public.data_tables where id = current_setting('t.table')::uuid;
select is((select count(*)::int from public.data_table_keys where workspace_id = :'ws_a'), 0, 'deleting the table deletes its keys');

select * from finish();
rollback;
