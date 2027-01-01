-- @feature rules
-- @description rules tables: a member of another workspace reads, changes and moves nothing of the four rules tables; entity_workspace and the report index
-- Run with: node scripts/db.mjs test db/tests/rules_cross_tenant.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set mod    '01900000-0000-7000-8000-0000000c0001'
\set tbl    '01900000-0000-7000-8000-0000000c0002'
\set rule   '01900000-0000-7000-8000-0000000d0001'
\set ver    '01900000-0000-7000-8000-0000000d0011'
\set usage  '01900000-0000-7000-8000-0000000d0021'
\set report '01900000-0000-7000-8000-0000000d0031'
\set gmod   '01900000-0000-7000-8000-0000000c00f1'
\set gtbl   '01900000-0000-7000-8000-0000000c00f2'
\set grule  '01900000-0000-7000-8000-0000000d00f1'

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
create function pg_temp.rows_of(p_sql text) returns bigint language plpgsql as $$
declare n bigint;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end $$;

-- fixtures as the table owner: a rule with a published version, a usage and a report in Acme; a rule in Globex
insert into public.modules (workspace_id, id, key, name) values (:'ws_a', :'mod', 'rct_mod', 'Mod'), (:'globex', :'gmod', 'rct_gmod', 'GMod');
insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name)
values (:'ws_a', :'tbl', :'mod', 'rct_tbl', 'T', 'rct_tbl'), (:'globex', :'gtbl', :'gmod', 'rct_gtbl', 'GT', 'rct_gtbl');
insert into public.rules (workspace_id, id, key, name, kind) values (:'ws_a', :'rule', 'rct_rule', 'R', 'expression'), (:'globex', :'grule', 'rct_grule', 'GR', 'expression');
insert into public.rule_versions (workspace_id, id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash, published_at)
values (:'ws_a', :'ver', :'rule', 1, 'published', '2026-01-01', '{}', '{}', '{"var":"x"}', '{"type":"number"}', '[]', 'h1', now());
insert into public.rule_usages (workspace_id, id, rule_id, consumer_kind, consumer_id, consumer_path, follows)
values (:'ws_a', :'usage', :'rule', 'column', gen_random_uuid(), 'calc', true);
insert into public.rule_compare_reports (workspace_id, id, table_id, column_key, rule_id, version_no, status)
values (:'ws_a', :'report', :'tbl', 'fuel', :'rule', 1, 'building');

-- zed owns Globex only
set local role wb_app;
select pg_temp.login(:'zed');
select set_config('t.read', concat_ws(',',
  (select count(*) from public.rules where id = :'rule'),
  (select count(*) from public.rule_versions where id = :'ver'),
  (select count(*) from public.rule_usages where id = :'usage'),
  (select count(*) from public.rule_compare_reports where id = :'report')), true);
select set_config('t.upd', concat_ws(',',
  pg_temp.rows_of(format($$update public.rules set name = 'zed' where id = %L$$, :'rule')),
  pg_temp.rows_of(format($$update public.rule_versions set body = '{}' where id = %L$$, :'ver')),
  pg_temp.rows_of(format($$update public.rule_usages set follows = follows where id = %L$$, :'usage')),
  pg_temp.rows_of(format($$update public.rule_compare_reports set status = 'signed_off' where id = %L$$, :'report'))), true);
select set_config('t.del', concat_ws(',',
  pg_temp.rows_of(format($$delete from public.rules where id = %L$$, :'rule')),
  pg_temp.rows_of(format($$delete from public.rule_usages where id = %L$$, :'usage')),
  pg_temp.rows_of(format($$delete from public.rule_compare_reports where id = %L$$, :'report'))), true);
-- inserting into Acme: the wall refuses (42501)
select set_config('t.ins', concat_ws(',',
  pg_temp.sqlstate_of(format($$insert into public.rules (workspace_id, key, name, kind) values (%L, 'zedrule', 'x', 'expression')$$, :'ws_a')),
  pg_temp.sqlstate_of(format($$insert into public.rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows) values (%L, %L, 'column', gen_random_uuid(), 'calc', true)$$, :'ws_a', :'rule')),
  pg_temp.sqlstate_of(format($$insert into public.rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status) values (%L, %L, 'fuel', %L, 1, 'building')$$, :'ws_a', :'tbl', :'rule'))), true);
-- inserting into Globex with Acme's rule or table: the composite foreign keys refuse (23503)
select set_config('t.fk', concat_ws(',',
  pg_temp.sqlstate_of(format($$insert into public.rule_usages (workspace_id, rule_id, consumer_kind, consumer_id, consumer_path, follows) values (%L, %L, 'column', gen_random_uuid(), 'calc', true)$$, :'globex', :'rule')),
  pg_temp.sqlstate_of(format($$insert into public.rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status) values (%L, %L, 'fuel', %L, 1, 'building')$$, :'globex', :'gtbl', :'rule')),
  pg_temp.sqlstate_of(format($$insert into public.rule_compare_reports (workspace_id, table_id, column_key, rule_id, version_no, status) values (%L, %L, 'fuel', %L, 1, 'building')$$, :'globex', :'tbl', :'grule'))), true);
-- moving an own row into Acme
select set_config('t.move', concat_ws(',',
  pg_temp.sqlstate_of(format($$update public.rules set workspace_id = %L where id = %L$$, :'ws_a', :'grule'))), true);
select set_config('t.ew', concat_ws(',',
  coalesce(private.entity_workspace('rules', :'rule')::text, 'null'),
  coalesce(private.entity_workspace('rule_versions', :'ver')::text, 'null'),
  pg_temp.sqlstate_of(format($$select private.entity_workspace('rule_usages', %L)$$, :'usage')),
  pg_temp.sqlstate_of(format($$select private.entity_workspace('rule_compare_reports', %L)$$, :'report'))), true);
select set_config('request.jwt.claims', '', true);
reset role;

select is(current_setting('t.read'), '0,0,0,0', 'zed reads none of Acme rules, versions, usages or reports');
select is(current_setting('t.upd'), '0,0,0,0', 'zed updates none of them');
select is(current_setting('t.del'), '0,0,0', 'zed deletes none of them');
select is(current_setting('t.ins'), '42501,42501,42501', 'zed cannot insert a rule, usage or report into Acme');
select is(current_setting('t.fk'), '23503,23503,23503', 'a Globex usage or report cannot point at a Acme rule or table (composite FKs)');
select is(current_setting('t.move'), 'PT409', 'zed cannot move his rule into Acme (workspace_id is immutable)');
select is(current_setting('t.ew'), 'null,null,22023,22023', 'entity_workspace resolves rules and versions for members only; usages and reports are not routable by bare id');
select is((select count(*) from public.rules where id = :'rule'), 1::bigint, 'the Acme rule is untouched');
select is((select name from public.rules where id = :'rule'), 'R', 'its name is unchanged');
select is((select status from public.rule_compare_reports where id = :'report'), 'building', 'the report is unchanged');
select is((select count(*) from public.rule_usages where id = :'usage'), 1::bigint, 'the usage is still there');
select is((select count(*) from public.rule_versions where id = :'ver' and body = '{"var":"x"}'::jsonb), 1::bigint, 'the version body is unchanged');
select is(
  (select pg_get_indexdef(i.indexrelid) from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = 'rule_compare_reports_rule_idx'),
  'CREATE INDEX rule_compare_reports_rule_idx ON public.rule_compare_reports USING btree (workspace_id, rule_id)',
  'rule_compare_reports has the (workspace_id, rule_id) index');
select is(
  (select count(*) from pg_policies where schemaname = 'public' and tablename in ('rules', 'rule_versions', 'rule_usages', 'rule_compare_reports') and policyname = 'tenant_wall'),
  4::bigint, 'each rules table has the tenant_wall policy');

select * from finish();
rollback;
