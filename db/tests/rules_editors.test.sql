-- @feature rules
-- @description rules hardening: a draft's editors only grow and include whoever changed its content, reset with a new draft, frozen once published; a compare report's creator is fixed; tenant wall
-- Run with: node scripts/db.mjs test db/tests/rules_editors.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

\set alice  '11111111-1111-1111-1111-111111111111'
\set bob    '22222222-2222-2222-2222-222222222222'
\set carol  '33333333-3333-3333-3333-333333333333'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set mod    '01900000-0000-7000-8000-0000000e0001'
\set tbl    '01900000-0000-7000-8000-0000000e0002'
\set rule   '01900000-0000-7000-8000-0000000e0011'
\set vd     '01900000-0000-7000-8000-0000000e0021'
\set vd2    '01900000-0000-7000-8000-0000000e0022'
\set report '01900000-0000-7000-8000-0000000e0031'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;
create function pg_temp.rows_of(p_sql text) returns bigint language plpgsql as $$
declare n bigint;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end $$;
create function pg_temp.eds(p_id uuid) returns text language sql as $$
  select coalesce((select string_agg(e::text, ',' order by e) from public.rule_versions v, unnest(v.editors) e where v.id = p_id), '');
$$;

insert into public.modules (workspace_id, id, key, name) values (:'ws_a', :'mod', 'edt_mod', 'Mod');
insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name) values (:'ws_a', :'tbl', :'mod', 'edt_tbl', 'T', 'edt_tbl');
insert into public.rules (workspace_id, id, key, name, kind) values (:'ws_a', :'rule', 'edt_rule', 'R', 'expression');

-- 1 the column exists with an empty default
select is((select pg_get_expr(d.adbin, d.adrelid) from pg_attrdef d join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
  where d.adrelid = 'public.rule_versions'::regclass and a.attname = 'editors'), '''{}''::uuid[]', 'rule_versions.editors defaults to the empty array');

set local role wb_app;
select pg_temp.login(:'alice');
-- 2 an insert that names no editor still records its author (wb_app cannot hide the first edit)
insert into public.rule_versions (workspace_id, id, rule_id, status, inputs, params, body, output, tests, content_hash, edited_by)
  values (:'ws_a', :'vd', :'rule', 'draft', '{}', '{}', '1', '{"type":"number"}', '[]', 'h1', :'alice');
select set_config('t.r1', (pg_temp.eds(:'vd'))::text, true);

-- 3 a real edit by bob that forgets to record him still records him
update public.rule_versions set body = '2', content_hash = 'h2', edited_by = :'bob' where id = :'vd';
select set_config('t.r2', (pg_temp.eds(:'vd'))::text, true);

-- 4 an update that changes no content adds nobody (carol re-saved the same hash)
update public.rule_versions set edited_by = :'carol' where id = :'vd';
select set_config('t.r3', (pg_temp.eds(:'vd'))::text, true);

-- 5 attack: shrink the editors, or replace them with a decoy, while changing content
update public.rule_versions set body = '3', content_hash = 'h3', edited_by = :'alice', editors = '{}' where id = :'vd';
select set_config('t.r4', (pg_temp.eds(:'vd'))::text, true);
update public.rule_versions set editors = array[:'carol'::uuid] where id = :'vd';
select set_config('t.r5', (pg_temp.eds(:'vd'))::text, true);

-- 6 attack: duplicates collapse
update public.rule_versions set body = '4', content_hash = 'h4', edited_by = :'alice', editors = array[:'alice'::uuid, :'alice'::uuid] where id = :'vd';
select set_config('t.r6', (cardinality((select editors from public.rule_versions where id = :'vd')))::text, true);

-- 7 publish with the service mark: the editors travel with the version unchanged
select set_config('wb.rule_publish', :'vd', true);
update public.rule_versions set status = 'published', version_no = 1, effective_from = '2026-01-01', published_at = now(), published_by = :'alice' where id = :'vd';
select set_config('t.r7', (pg_temp.eds(:'vd'))::text, true);

-- 8 attack: a published version's editors cannot be rewritten, emptied or extended by wb_app
select set_config('t.r8', (pg_temp.sqlstate_of(format($$update public.rule_versions set editors = '{}' where id = %L$$, :'vd')))::text, true);
select set_config('t.r9', (pg_temp.sqlstate_of(format($$update public.rule_versions set editors = editors || %L::uuid where id = %L$$, :'zed', :'vd')))::text, true);
select set_config('t.r10', (pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'retired', editors = '{}' where id = %L$$, :'vd')))::text, true);
select set_config('t.r11', (pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'retired' where id = %L$$, :'vd')))::text, true);

-- 9 the next draft is a new row that starts over with its own author (the reset)
insert into public.rule_versions (workspace_id, id, rule_id, status, inputs, params, body, output, tests, content_hash, edited_by)
  values (:'ws_a', :'vd2', :'rule', 'draft', '{}', '{}', '5', '{"type":"number"}', '[]', 'h5', :'carol');
select set_config('t.r12', (pg_temp.eds(:'vd2'))::text, true);
select set_config('request.jwt.claims', '', true);
reset role;
select is(current_setting('t.r1'), (:'alice')::text, 'a new draft starts with its author as the only editor');
select is(current_setting('t.r2'), (concat_ws(',', :'alice', :'bob'))::text, 'a content change adds its editor even if the writer forgot to');
select is(current_setting('t.r3'), (concat_ws(',', :'alice', :'bob'))::text, 'an update with the same content hash adds no editor');
select is(current_setting('t.r4'), (concat_ws(',', :'alice', :'bob'))::text, 'editors cannot be emptied');
select is(current_setting('t.r5'), (concat_ws(',', :'alice', :'bob', :'carol'))::text, 'editors cannot be replaced, only grown (a decoy is added, nobody removed)');
select is(current_setting('t.r6'), (3)::text, 'duplicate editors collapse');
select is(current_setting('t.r7'), (concat_ws(',', :'alice', :'bob', :'carol'))::text, 'publishing keeps the editors');
select is(current_setting('t.r8'), ('PT409:not_draft')::text, 'a published version''s editors are frozen (emptied)');
select is(current_setting('t.r9'), ('PT409:not_draft')::text, 'a published version''s editors are frozen (extended)');
select is(current_setting('t.r10'), ('PT409:not_draft')::text, 'retiring cannot rewrite the editors');
select is(current_setting('t.r11'), ('ok')::text, 'retiring on its own still works');
select is(current_setting('t.r12'), (:'carol')::text, 'a new draft does not inherit the editors of the version before');

-- 10 tenant wall: a Globex user can neither read nor change another workspace's editors
set local role wb_app;
select pg_temp.login(:'zed');
select set_config('t.r13', ((select count(*) from public.rule_versions where id = :'vd2'))::text, true);
select set_config('t.r14', (pg_temp.rows_of(format($$update public.rule_versions set body = '9', content_hash = 'h9', edited_by = %L where id = %L$$, :'zed', :'vd2')))::text, true);
select set_config('request.jwt.claims', '', true);
reset role;
select is(current_setting('t.r13'), (0::bigint)::text, 'a foreign member sees no draft, so no editors');
select is(current_setting('t.r14'), (0::bigint)::text, 'a foreign member updates nothing');
select is(pg_temp.eds(:'vd2'), :'carol', 'and the editors are untouched');

-- 11 compare reports: created_by is nullable (older reports), settable at the start, then fixed
insert into public.rule_compare_reports (workspace_id, id, table_id, column_key, rule_id, version_no, status)
  values (:'ws_a', :'report', :'tbl', 'fuel', :'rule', 1, 'building');
select is((select created_by from public.rule_compare_reports where id = :'report'), null, 'a report without a recorded creator keeps null');
set local role wb_app;
select pg_temp.login(:'alice');
update public.rule_compare_reports set created_by = :'alice' where id = :'report';
select set_config('t.r15', (pg_temp.sqlstate_of(format($$update public.rule_compare_reports set created_by = %L where id = %L$$, :'bob', :'report')))::text, true);
select set_config('t.r16', (pg_temp.sqlstate_of(format($$update public.rule_compare_reports set created_by = null where id = %L$$, :'report')))::text, true);
select set_config('request.jwt.claims', '', true);
reset role;
select is(current_setting('t.r15'), ('PT409:creator_locked')::text, 'wb_app cannot change who started a report');
select is(current_setting('t.r16'), ('PT409:creator_locked')::text, 'nor clear it');

select * from finish();
rollback;
