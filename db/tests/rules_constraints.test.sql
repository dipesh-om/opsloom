-- @feature rules
-- @description rules tables: key format, one draft, immutable published versions, usages, compare reports, tenant wall
-- Run with: node scripts/db.mjs test db/tests/rules_constraints.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(38);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set mod    '01900000-0000-7000-8000-0000000a0001'
\set tbl    '01900000-0000-7000-8000-0000000a0002'
\set rule   '01900000-0000-7000-8000-0000000b0001'
\set rule2  '01900000-0000-7000-8000-0000000b0002'
\set grule  '01900000-0000-7000-8000-0000000b00f1'
\set vpub   '01900000-0000-7000-8000-0000000b0011'
\set vret   '01900000-0000-7000-8000-0000000b0012'
\set vdraft '01900000-0000-7000-8000-0000000b0013'
\set vpub2  '01900000-0000-7000-8000-0000000b0021'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

-- SQLSTATE raised by a statement, or 'ok'.
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

-- Rows a statement touched.
create function pg_temp.rows_of(p_sql text) returns text language plpgsql as $$
declare n bigint;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n::text;
end $$;

-- Fixture (postgres): rule R in Acme with v1 published, v2 retired, v3 a draft; rule R2 with a published v1;
-- a rule in Globex; a table for the compare report.
insert into public.modules (id, workspace_id, key, name) values (:'mod', :'ws_a', 'rules_probe', 'Probe');
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name)
values (:'tbl', :'ws_a', :'mod', 'rules_probe', 'Probe', 'rules_probe');
insert into public.rules (workspace_id, id, key, name, kind)
values (:'ws_a', :'rule', 'travel_allowance', 'Travel allowance', 'expression'),
       (:'ws_a', :'rule2', 'billable_km', 'Billable km', 'expression'),
       (:'globex', :'grule', 'travel_allowance', 'Travel allowance', 'expression');
insert into public.rule_versions (workspace_id, id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash, published_at)
values (:'ws_a', :'vpub', :'rule', 1, 'published', '2026-01-01', '{}', '{}', '{"var":"x"}', '{"type":"number"}', '[]', 'h1', now()),
       (:'ws_a', :'vret', :'rule', 2, 'retired', '2026-02-01', '{}', '{}', '{"var":"x"}', '{"type":"number"}', '[]', 'h2', now()),
       (:'ws_a', :'vdraft', :'rule', null, 'draft', null, '{}', '{}', '{"var":"x"}', '{"type":"number"}', '[]', 'h3', null),
       (:'ws_a', :'vpub2', :'rule2', 1, 'published', '2026-01-01', '{}', '{}', '{"var":"x"}', '{"type":"number"}', '[]', 'h4', now());

-- 1
select has_table('public', 'rules', 'rules table');
select has_table('public', 'rule_versions', 'rule_versions table');
select has_table('public', 'rule_usages', 'rule_usages table');
select has_table('public', 'rule_compare_reports', 'rule_compare_reports table');

-- 5 key format
select is(
  pg_temp.sqlstate_of(format($$insert into public.rules (workspace_id, key, name, kind) values (%L, 'Bad', 'x', 'expression')$$, :'ws_a'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.rules (workspace_id, key, name, kind) values (%L, 'a', 'x', 'expression')$$, :'ws_a'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.rules (workspace_id, key, name, kind) values (%L, 'ok_key1', 'x', 'expression')$$, :'ws_a')),
  '23514,23514,ok', 'rule key matches ^[a-z][a-z0-9_]{1,40}$');
-- 6 unique key per workspace, same key allowed in another workspace
select throws_ok(
  format($$insert into public.rules (workspace_id, key, name, kind) values (%L, 'travel_allowance', 'dup', 'expression')$$, :'ws_a'),
  '23505', null, 'a rule key is unique per workspace (the same key exists in Globex)');
-- 7 kind
select throws_ok(
  format($$insert into public.rules (workspace_id, key, name, kind) values (%L, 'bad_kind', 'x', 'sheet')$$, :'ws_a'),
  '23514', null, 'kind is one of the four');

-- 8 one draft per rule
select throws_ok(
  format($$insert into public.rule_versions (workspace_id, rule_id, status, inputs, params, body, output, tests, content_hash)
           values (%L, %L, 'draft', '{}', '{}', '{}', '{"type":"number"}', '[]', 'x')$$, :'ws_a', :'rule'),
  '23505', null, 'a rule has at most one draft');
-- 9 draft has no version number; non-draft has one
select is(
  pg_temp.sqlstate_of(format($$insert into public.rule_versions (workspace_id, rule_id, version_no, status, inputs, params, body, output, tests, content_hash)
           values (%L, %L, 5, 'draft', '{}', '{}', '{}', '{"type":"number"}', '[]', 'x')$$, :'ws_a', :'rule2'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.rule_versions (workspace_id, rule_id, status, effective_from, inputs, params, body, output, tests, content_hash)
           values (%L, %L, 'published', '2026-01-01', '{}', '{}', '{}', '{"type":"number"}', '[]', 'x')$$, :'ws_a', :'rule2')),
  '23514,23514', 'the version number is null exactly on the draft');
-- 10 published needs an effective date
select throws_ok(
  format($$insert into public.rule_versions (workspace_id, rule_id, version_no, status, inputs, params, body, output, tests, content_hash)
           values (%L, %L, 7, 'published', '{}', '{}', '{}', '{"type":"number"}', '[]', 'x')$$, :'ws_a', :'rule2'),
  '23514', null, 'a published version needs effective_from');
-- 11 unique version number per rule
select throws_ok(
  format($$insert into public.rule_versions (workspace_id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash)
           values (%L, %L, 1, 'published', '2026-03-01', '{}', '{}', '{}', '{"type":"number"}', '[]', 'x')$$, :'ws_a', :'rule'),
  '23505', null, 'version numbers are unique per rule');
-- 12 composite FK: a version cannot point at another workspace's rule
select throws_ok(
  format($$insert into public.rule_versions (workspace_id, rule_id, status, inputs, params, body, output, tests, content_hash)
           values (%L, %L, 'draft', '{}', '{}', '{}', '{"type":"number"}', '[]', 'x')$$, :'globex', :'rule2'),
  '23503', null, 'rule_versions.rule_id must belong to the same workspace');

-- 13 immutable
select throws_ok(
  format($$update public.rule_versions set body = '{}' where workspace_id = %L and id = %L$$, :'ws_a', :'vpub'),
  'PT409', 'not_draft', 'the body of a published version cannot change');
-- 14
select throws_ok(
  format($$update public.rule_versions set effective_from = '2026-05-05' where workspace_id = %L and id = %L$$, :'ws_a', :'vpub'),
  'PT409', 'not_draft', 'the effective date of a published version cannot change');
-- 15 no-op updates are fine; a draft is editable
select lives_ok(
  format($$update public.rule_versions set body = '{"var":"y"}' where workspace_id = %L and id = %L$$, :'ws_a', :'vdraft'),
  'a draft can be edited');
-- 16 publish: draft to published stamps the row
select lives_ok(
  format($$update public.rule_versions set status = 'published', version_no = 3, effective_from = '2026-06-01', published_at = now() where workspace_id = %L and id = %L$$, :'ws_a', :'vdraft'),
  'a draft can be published');
-- 17 published to retired is allowed, nothing else changes
select lives_ok(
  format($$update public.rule_versions set status = 'retired' where workspace_id = %L and id = %L$$, :'ws_a', :'vpub'),
  'a published version can be retired (status only)');
-- 18
select throws_ok(
  format($$update public.rule_versions set status = 'published' where workspace_id = %L and id = %L$$, :'ws_a', :'vret'),
  'PT409', 'not_draft', 'a retired version stays retired');
-- 19 retire with another change is refused
select throws_ok(
  format($$update public.rule_versions set status = 'retired', body = '{}' where workspace_id = %L and id = %L$$, :'ws_a', :'vpub2'),
  'PT409', 'not_draft', 'retiring cannot change anything else');
-- 20 delete of a non-draft row is refused
select throws_ok(
  format($$delete from public.rule_versions where workspace_id = %L and id = %L$$, :'ws_a', :'vpub2'),
  'PT409', 'not_draft', 'a published version cannot be deleted');

-- 21 usages: follows is pinned_version_no is null
select is(
  pg_temp.sqlstate_of(format($$insert into public.rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows, pinned_version_no)
    values (%L, %L, 'column', gen_random_uuid(), 'calc', true, 2)$$, :'ws_a', :'rule'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows, pinned_version_no)
    values (%L, %L, 'column', gen_random_uuid(), 'calc', false, null)$$, :'ws_a', :'rule'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows, pinned_version_no)
    values (%L, %L, 'dashboard', gen_random_uuid(), 'calc', true, null)$$, :'ws_a', :'rule'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows, pinned_version_no)
    values (%L, %L, 'column', '01900000-0000-7000-8000-0000000c0001', 'calc', false, 1)$$, :'ws_a', :'rule')),
  '23514,23514,23514,ok', 'a usage follows exactly when it has no pin, and has a known consumer kind');
-- 22 unique usage
select throws_ok(
  format($$insert into public.rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows, pinned_version_no)
    values (%L, %L, 'column', '01900000-0000-7000-8000-0000000c0001', 'calc', true, null)$$, :'ws_a', :'rule'),
  '23505', null, 'one usage per consumer path and rule');
-- 23 a rule with usages cannot be deleted
select throws_ok(
  format($$delete from public.rules where workspace_id = %L and id = %L$$, :'ws_a', :'rule'),
  '23503', null, 'a rule with usages cannot be deleted (on delete restrict)');

-- 24 compare reports
select is(
  pg_temp.sqlstate_of(format($$insert into public.rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status)
    values (%L, %L, 'fuel', %L, 1, 'building')$$, :'ws_a', :'tbl', :'rule'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status)
    values (%L, %L, 'fuel', %L, 1, 'done')$$, :'ws_a', :'tbl', :'rule'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status)
    values (%L, %L, 'fuel', %L, 1, 'ready')$$, :'globex', :'tbl', :'grule')),
  'ok,23514,23503', 'compare reports have a status, and their table and rule belong to the workspace');

-- 25 permission catalog and entity_workspace
select results_eq(
  $$select key from public.permission_catalog where position between 18 and 19 order by position desc$$,
  $$values ('publish_rules'::text), ('manage_rules'::text)$$, 'permission catalog has manage_rules, publish_rules at 18 and 19');

-- 25b deleting a rule (and so, in a workspace purge, its published versions) cascades through the version lock
select lives_ok(
  format($$delete from public.rules where workspace_id = %L and id = %L$$, :'ws_a', :'rule2'),
  'a rule without usages can be deleted with its published versions (cascade passes the lock)');

-- 26-31 (wb_app): the tenant wall. Alice belongs to Acme only.
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.ws', coalesce(private.entity_workspace('rules', :'rule')::text, 'null') || ','
  || coalesce(private.entity_workspace('rule_versions', :'vpub')::text, 'null') || ','
  || coalesce(private.entity_workspace('rules', :'grule')::text, 'null'), true);
select set_config('t.own', (select count(*) from public.rules)::text || ',' || (select count(*) from public.rule_versions)::text, true);
select set_config('t.ins', pg_temp.sqlstate_of(format(
  $$insert into public.rules (workspace_id, key, name, kind) values (%L, 'sneaky', 'x', 'expression')$$, :'globex')), true);
select pg_temp.login(:'zed');
select set_config('t.zed', (select count(*) from public.rules where workspace_id = :'ws_a')::text || ','
  || (select count(*) from public.rule_versions where workspace_id = :'ws_a')::text || ','
  || (select count(*) from public.rule_usages where workspace_id = :'ws_a')::text || ','
  || (select count(*) from public.rule_compare_reports where workspace_id = :'ws_a')::text, true);
select set_config('request.jwt.claims', '', true);
reset role;
set local role authenticated;
select pg_temp.login(:'alice');
select set_config('t.client', pg_temp.sqlstate_of('select count(*) from public.rules'), true);
reset role;

-- 32-41 (wb_app, alice in Acme): attacks on the version lock and the wall. vpub is retired by now (17); vret retired.
\set gver '01900000-0000-7000-8000-0000000b00f2'
\set vpub3 '01900000-0000-7000-8000-0000000b0031'
\set vpub4 '01900000-0000-7000-8000-0000000b0041'
insert into public.rule_versions (workspace_id, id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash, published_at)
values (:'globex', :'gver', :'grule', 1, 'published', '2026-01-01', '{}', '{}', '{"var":"x"}', '{"type":"number"}', '[]', 'g1', now()),
       (:'ws_a', :'vpub3', :'rule', 4, 'published', '2026-07-01', '{}', '{}', '{"var":"x"}', '{"type":"number"}', '[]', 'h5', now()),
       (:'ws_a', :'vpub4', :'rule', 5, 'published', '2026-08-01', '{}', '{}', '{"var":"x"}', '{"type":"number"}', '[]', 'h6', now());
set local role wb_app;
select pg_temp.login(:'alice');
-- a delete issued from inside another trigger (pg_trigger_depth() = 2) is not a cascade: a temp table any role can create
create temp table rules_probe_boom (id uuid);
create function pg_temp.rules_probe_boom() returns trigger language plpgsql as $$
begin
  delete from public.rule_versions where id = new.id;
  return new;
end $$;
create trigger rules_probe_boom after insert on pg_temp.rules_probe_boom for each row execute function pg_temp.rules_probe_boom();
select set_config('t.boom', pg_temp.sqlstate_of(format($$insert into pg_temp.rules_probe_boom values (%L)$$, :'vpub4')), true);
select set_config('t.upd', concat_ws(',',
  pg_temp.sqlstate_of(format($$update public.rule_versions set rule_id = (select id from public.rules where key = 'ok_key1') where id = %L$$, :'vpub3')),
  pg_temp.sqlstate_of(format($$update public.rule_versions set version_no = 9 where id = %L$$, :'vpub3')),
  pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'draft', version_no = null, effective_from = null where id = %L$$, :'vpub3')),
  pg_temp.sqlstate_of(format($$update public.rule_versions set params = '{"p":{"type":"number","value":1}}' where id = %L$$, :'vpub3')),
  pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'retired', effective_from = '2030-01-01' where id = %L$$, :'vpub3')),
  pg_temp.sqlstate_of(format($$update public.rule_versions set workspace_id = %L where id = %L$$, :'globex', :'vpub3')),
  pg_temp.sqlstate_of(format($$delete from public.rule_versions where id = %L$$, :'vret')),
  pg_temp.sqlstate_of('truncate public.rule_versions')), true);
select set_config('t.cross', concat_ws(',',
  pg_temp.rows_of(format($$update public.rule_versions set body = '{}' where id = %L$$, :'gver')),
  pg_temp.rows_of(format($$delete from public.rules where id = %L$$, :'grule')),
  pg_temp.sqlstate_of(format($$insert into public.rule_versions (workspace_id, rule_id, status, inputs, params, body, output, tests, content_hash)
    values (%L, %L, 'draft', '{}', '{}', '{}', '{"type":"number"}', '[]', 'x')$$, :'globex', :'grule')),
  pg_temp.sqlstate_of(format($$insert into public.rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows)
    values (%L, %L, 'column', gen_random_uuid(), 'calc', true)$$, :'ws_a', :'grule')),
  pg_temp.sqlstate_of(format($$insert into public.rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status)
    values (%L, %L, 'fuel', %L, 1, 'building')$$, :'globex', :'tbl', :'grule'))), true);
select set_config('request.jwt.claims', '', true);
reset role;

select is(current_setting('t.boom'), 'PT409', 'a published version cannot be deleted from inside another trigger (only a real cascade passes)');
select is(current_setting('t.upd'), 'PT409,PT409,PT409,PT409,PT409,PT409,PT409,42501',
  'wb_app cannot move, renumber, un-publish, re-param, re-date, re-home, delete or truncate a non-draft version');
select is(current_setting('t.cross'), '0,0,42501,23503,42501', 'alice cannot touch Globex versions, rules, usages or reports');
select is((select count(*) from public.rule_versions where id in (:'vpub3', :'vpub4', :'gver', :'vret')), 4::bigint, 'the attacked versions are all still there');
-- a workspace purge (the owner deletes the workspace) cascades through the lock
select lives_ok(format($$delete from public.workspaces where id = %L$$, :'globex'), 'deleting a workspace removes its published versions');
select is((select count(*) from public.rule_versions where workspace_id = :'globex'), 0::bigint, 'nothing of Globex is left');

select is(current_setting('t.ws'), :'ws_a' || ',' || :'ws_a' || ',null', 'entity_workspace resolves rule and rule_version for members only');
select is(current_setting('t.own'), '2,3', 'alice sees only Acme rules and versions (rule2 and its version are gone)');
select is(current_setting('t.ins'), '42501', 'alice cannot insert a rule into Globex');
select is(current_setting('t.zed'), '0,0,0,0', 'zed (Globex) sees none of Acme rules, versions, usages or reports');
select is(current_setting('t.client'), '42501', 'clients (authenticated) cannot read the rule tables');
select is(
  (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname in ('rules', 'rule_versions', 'rule_usages', 'rule_compare_reports') and c.relrowsecurity),
  4::bigint, 'RLS is enabled on all four tables');

select * from finish();
rollback;
