-- @feature rows
-- @description generic row triggers keep version, updated_*, search_text and row_history on every write path
-- Run with: node scripts/db.mjs test row_invariant_triggers.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(20);

\set alice  '11111111-1111-1111-1111-111111111111'
\set carol  '33333333-3333-3333-3333-333333333333'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set tbl    '0190aaaa-0000-7000-8000-000000000001'
\set row1   '0190aaaa-0000-7000-8000-0000000000f1'
\set run1   '0190aaaa-0000-7000-8000-0000000000e1'
\set sync1  '0190aaaa-0000-7000-8000-0000000000e2'
-- The generated table is CREATED by this file (the only place its schema and physical name are spelled); every later
-- statement refers to it through :trel. Since Task 8 the physical name is the key and the schema is data_<workspace key>.
\set dschema 'data_acme'
\set pname   'trig_tbl'
\set trel    'data_acme.trig_tbl'

-- SQLSTATE raised by a statement, or 'ok'.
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

-- Fixtures (as postgres): metadata rows, then the generated table (as wb_ddl, the data_<ws> owner) shaped like
-- spec §2.4 with the two generic triggers attached the way TablesService does.
insert into public.modules (workspace_id, id, key, name)
values (:'ws_a', '0190aaaa-0000-7000-8000-0000000000a1', 'trig_mod', 'Trigger module');
insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name)
values (:'ws_a', :'tbl', '0190aaaa-0000-7000-8000-0000000000a1', 'trig_tbl', 'Trigger table',
        :'pname');

set local role wb_ddl;
create table :trel (
  id uuid primary key,
  row_no bigint not null unique,
  created_at timestamptz not null default now(), created_by uuid,
  updated_at timestamptz not null default now(), updated_by uuid,
  version int not null default 1,
  archived_at timestamptz,
  search_text text,
  _external_key text, _source_id uuid, _row_hash text, _last_seen_sync_run uuid,
  c_a text, c_b numeric, c_m text[],
  c_d text, -- a soft-deleted column: absent from cfg.keys and cfg.search
  region text, -- Task 6: a live column whose name does not start with c_ (a stored physical name); listed in cfg.keys
  n_0190aaaa000070008000000000000009 text, -- a shadow column: never in cfg.keys
  d_0190aaaa000070008000000000000008 text  -- a tombstoned column: never in cfg.keys
);
create trigger wb_row_before before insert or update
  on :trel
  for each row execute function private.row_before_write(
    '{"ws":"acacacac-0000-0000-0000-000000000001","table":"0190aaaa-0000-7000-8000-000000000001","search":["c_a","c_m"],"keys":{"c_a":"name","c_b":"amount","c_m":"tags","region":"region"}}');
create trigger wb_row_after after insert or update
  on :trel
  for each row execute function private.row_after_write(
    '{"ws":"acacacac-0000-0000-0000-000000000001","table":"0190aaaa-0000-7000-8000-000000000001","search":["c_a","c_m"],"keys":{"c_a":"name","c_b":"amount","c_m":"tags","region":"region"}}');
grant usage on schema :dschema to wb_app;
grant select, insert, update on :trel to wb_app;
reset role;

create view pg_temp.r as
  select * from :trel
  where id = '0190aaaa-0000-7000-8000-0000000000f1';
create view pg_temp.h as
  select * from public.row_history where table_id = '0190aaaa-0000-7000-8000-000000000001';

-- Insert as wb_app (carol, a Acme member), origin ui. created_at/updated_at are set in the past so the
-- update below can show updated_at moving (now() is constant inside this transaction).
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('wb.origin', 'ui', true), set_config('wb.actor', :'carol', true);
insert into :trel
  (id, row_no, c_a, c_b, c_m, created_at, updated_at)
values (:'row1', 1, 'Acme', 1, '{north,south}', now() - interval '1 minute', now() - interval '1 minute');
reset role;

-- 1
select is((select created_by || ',' || updated_by || ',' || version from pg_temp.r),
  :'carol' || ',' || :'carol' || ',1',
  'insert sets created_by = updated_by = wb.actor and version 1');

-- 2
select is((select search_text from pg_temp.r), 'Acme north south',
  'insert sets search_text from the search columns, arrays joined by spaces');

-- 3
select ok((select count(*) = 1 and bool_and(origin = 'ui' and actor_id = :'carol'
                  and changes @> '[{"column":"name","old":null,"new":"Acme"}]'
                  and changes @> '[{"column":"amount","old":null,"new":1}]'
                  and changes @> '[{"column":"tags","old":null,"new":["north","south"]}]'
                  and jsonb_array_length(changes) = 3)
           from pg_temp.h),
  'insert writes one row_history row (origin ui) listing every non-null column by key');
delete from public.row_history where table_id = :'tbl';

-- Update c_b 1 -> 2 as alice.
set local role wb_app;
select set_config('wb.actor', :'alice', true);
update :trel set c_b = 2 where id = :'row1';
reset role;

-- 4
select is((select version || ',' || (updated_at > created_at) || ',' || updated_by || ',' || created_by from pg_temp.r),
  '2,true,' || :'alice' || ',' || :'carol',
  'an update of a c_* column bumps version and sets updated_at / updated_by (created_by kept)');

-- 5
select is((select array_agg(changes) from pg_temp.h), array['[{"column":"amount","old":1,"new":2}]'::jsonb],
  'the update writes one history row with only the changed column');
delete from public.row_history where table_id = :'tbl';

-- 6 (2.0 equals 2 as jsonb: unchanged)
set local role wb_app;
update :trel set c_b = 2.0 where id = :'row1';
reset role;
select is((select version || ',' || (select count(*) from pg_temp.h) from pg_temp.r), '2,0',
  'an update that sets a column to an equal value changes neither version nor history');

-- 7
set local role wb_app;
update :trel set search_text = 'recomputed' where id = :'row1';
reset role;
select is((select version || ',' || search_text || ',' || (select count(*) from pg_temp.h) from pg_temp.r), '2,recomputed,0',
  'a maintenance update of search_text only leaves version, search_text and history alone');

-- 8
set local role wb_app;
update :trel set archived_at = now() where id = :'row1';
reset role;
select is((select version::text || ' ' || (select array_agg(changes)::text from pg_temp.h) from pg_temp.r),
  (select '3 ' || array[jsonb_build_array(jsonb_build_object('column', '_archived', 'old', null, 'new', to_jsonb(archived_at)))]::text
   from pg_temp.r),
  'archiving bumps version and records {column: _archived, old, new}');
delete from public.row_history where table_id = :'tbl';

-- 9
set local role wb_app;
select set_config('wb.run_id', :'run1', true), set_config('wb.sync_run_id', :'sync1', true), set_config('wb.origin', 'workflow', true);
update :trel set c_a = 'Acme Two' where id = :'row1';
reset role;
select is((select string_agg(run_id || ',' || sync_run_id || ',' || origin || ',' || (select search_text from pg_temp.r), ';') from pg_temp.h),
  :'run1' || ',' || :'sync1' || ',workflow,Acme Two north south',
  'wb.run_id / wb.sync_run_id / wb.origin are copied to row_history and search_text is recomputed');
delete from public.row_history where table_id = :'tbl';

-- 10
set local role wb_app;
select set_config('wb.run_id', '', true), set_config('wb.sync_run_id', '', true), set_config('wb.origin', '', true);
update :trel set c_b = 3 where id = :'row1';
reset role;
select is((select string_agg(origin || ',' || coalesce(run_id::text, 'null') || ',' || coalesce(sync_run_id::text, 'null'), ';') from pg_temp.h),
  'api,null,null',
  'an empty wb.origin records origin api; empty run ids record null');

-- 11
set local role wb_app;
select set_config('wb.origin', 'bogus', true);
select set_config('t.bogus', pg_temp.sqlstate_of(format(
  'update %s set c_b = 4 where id = %L', :'trel', :'row1')), true);
reset role;
select is(current_setting('t.bogus'), '23514', 'an unknown wb.origin fails the row_history origin check');

-- 12
delete from public.row_history where table_id = :'tbl';
set local role wb_app;
select set_config('wb.origin', 'ui', true);
update :trel set c_d = 'gone', c_b = 5 where id = :'row1';
reset role;
select is((select array_agg(changes) from pg_temp.h), array['[{"column":"amount","old":3,"new":5}]'::jsonb],
  'history skips c_* columns absent from cfg.keys (soft-deleted columns)');

-- 13
select is(
  private.row_search_text('{"search":["c_a"]}', '{"c_a":"x"}') || '|'
    || private.row_search_text('{"search":["c_m","c_n","c_a","c_z"]}', '{"c_a":"x","c_n":null,"c_m":["p","q"],"c_b":"hidden"}') || '|'
    || length(private.row_search_text('{"search":["c_a"]}', jsonb_build_object('c_a', repeat('a', 20000)))) || '|'
    || coalesce(private.row_search_text('{"search":[]}', '{"c_a":"x"}'), 'null'),
  'x|p q x|10000|null',
  'row_search_text joins the search columns in order, skips nulls and other columns, caps at 10000 chars');

-- 14 (Task 6): a column named outside the c_ pattern is a user column because cfg.keys lists it
delete from public.row_history where table_id = :'tbl';
create temp table v0 as select version from pg_temp.r;
set local role wb_app;
select set_config('wb.origin', 'ui', true);
update :trel set region = 'emea' where id = :'row1';
reset role;
select is((select (version - (select version from v0))::text || ',' || (select array_agg(changes)::text from pg_temp.h) from pg_temp.r),
  '1,' || array['[{"column":"region","old":null,"new":"emea"}]'::jsonb]::text,
  'a column listed in cfg.keys but not named c_* bumps version and writes history');

-- 15 (Task 6): shadow and tombstoned columns are not keys
delete from public.row_history where table_id = :'tbl';
create temp table v1 as select version from pg_temp.r;
set local role wb_app;
update :trel set n_0190aaaa000070008000000000000009 = 'x', d_0190aaaa000070008000000000000008 = 'y' where id = :'row1';
reset role;
select is((select (version - (select version from v1))::text || ',' || (select count(*) from pg_temp.h) from pg_temp.r), '0,0',
  'updating an n_<hex> shadow column or a d_<hex> column bumps no version and writes no history');

-- 16 (Task 6): a shadow column changing next to a key records only the key, and the version moves by exactly one
create temp table v16 as select version from pg_temp.r;
set local role wb_app;
update :trel set n_0190aaaa000070008000000000000009 = 'z', region = 'apac' where id = :'row1';
reset role;
select is((select array_agg(changes) from pg_temp.h)::text || ',' || (select (version - (select version from v16))::text from pg_temp.r),
  array['[{"column":"region","old":"emea","new":"apac"}]'::jsonb]::text || ',1',
  'history lists only cfg.keys columns when a shadow column changes in the same statement, and the version moves by exactly 1');

-- 17 (Task 6): a c_* column that is NOT in cfg.keys no longer counts as a user column
delete from public.row_history where table_id = :'tbl';
create temp table v2 as select version from pg_temp.r;
set local role wb_app;
update :trel set c_d = 'again' where id = :'row1';
reset role;
select is((select (version - (select version from v2))::text || ',' || (select count(*) from pg_temp.h) from pg_temp.r), '0,0',
  'a c_* column absent from cfg.keys bumps nothing (membership in cfg.keys decides, not the prefix)');

-- 18 (Task 8, review gap): the inflow fixed columns are not user columns: they bump nothing and write no history
delete from public.row_history where table_id = :'tbl';
create temp table v3 as select version from pg_temp.r;
set local role wb_app;
update :trel set _row_hash = 'h1', _source_id = gen_random_uuid() where id = :'row1';
reset role;
select is((select (version - (select version from v3))::text || ',' || (select count(*) from pg_temp.h) from pg_temp.r), '0,0',
  'a change to _row_hash or _source_id bumps no version and writes no history');

-- 19 (Task 8, review gap): an INSERT that writes a key not named c_* lists it in history under its key
delete from public.row_history where table_id = :'tbl';
set local role wb_app;
insert into :trel (id, row_no, c_a, region) values ('0190aaaa-0000-7000-8000-0000000000f2', 2, 'Two', 'apac');
reset role;
select ok((select count(*) = 1 and bool_and(changes @> '[{"column":"region","old":null,"new":"apac"}]'
                  and changes @> '[{"column":"name","old":null,"new":"Two"}]' and jsonb_array_length(changes) = 2)
           from pg_temp.h where row_id = '0190aaaa-0000-7000-8000-0000000000f2'),
  'an INSERT writing a non-c_ key lists it in row_history');

-- 20 (Task 8, review gap): a non-c_ name in cfg.search recomputes search_text
set local role wb_ddl;
drop trigger wb_row_before on :trel;
create trigger wb_row_before before insert or update
  on :trel
  for each row execute function private.row_before_write(
    '{"ws":"acacacac-0000-0000-0000-000000000001","table":"0190aaaa-0000-7000-8000-000000000001","search":["c_a","region"],"keys":{"c_a":"name","c_b":"amount","c_m":"tags","region":"region"}}');
reset role;
set local role wb_app;
update :trel set region = 'zulu' where id = '0190aaaa-0000-7000-8000-0000000000f2';
reset role;
select is((select search_text from :trel where id = '0190aaaa-0000-7000-8000-0000000000f2'), 'Two zulu',
  'a non-c_ name in cfg.search is part of search_text, recomputed when it changes');

select * from finish();
rollback;
