-- @feature data-model
-- @description foundation constraints and invariant triggers
-- Run with: node scripts/db.mjs test constraints.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

\set alice '11111111-1111-1111-1111-111111111111'
\set bob   '22222222-2222-2222-2222-222222222222'
\set carol '33333333-3333-3333-3333-333333333333'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'

-- SQLSTATE raised by a statement, or 'ok' (lets one assertion cover several statements).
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

-- 1
select throws_ok(
  format($$update public.workspace_members set workspace_id = %L where workspace_id = %L and user_id = %L$$, :'globex', :'ws_a', :'carol'),
  'PT409', 'workspace_immutable', 'workspace_id of a tenant row cannot be rewritten');

-- 2
select throws_ok(
  format($$update public.workspace_members set role = 'owner' where workspace_id = %L and user_id = %L$$, :'ws_a', :'bob'),
  '23505', null, 'a workspace has exactly one owner');

-- 3
select throws_ok(
  format($$update public.workspaces set max_invoke_depth = 51 where id = %L$$, :'ws_a'),
  '23514', null, 'max_invoke_depth is limited to 1-50');

-- 4
select is(
  pg_temp.sqlstate_of(format($$update public.workspaces set slug = 'Bad Slug' where id = %L$$, :'ws_a')) || ','
    || pg_temp.sqlstate_of(format($$update public.workspaces set slug = %L where id = %L$$, repeat('a', 49), :'ws_a')),
  '23514,23514',
  'slug must be 1-48 lowercase letters, digits or dashes');

-- 5
select set_config('t.u1', private.uuid_v7()::text, true);
select set_config('t.u2', private.uuid_v7()::text, true);
select is(
  substring(current_setting('t.u1') from 15 for 1) || ',' || (current_setting('t.u1')::uuid < current_setting('t.u2')::uuid)::text,
  '7,true',
  'private.uuid_v7() returns version 7 ids and consecutive calls are ordered');

-- 6
insert into identity.users (id, email, name) values
  ('abababab-0000-0000-0000-000000000001', 'with.name@example.com', 'Named Person'),
  ('abababab-0000-0000-0000-000000000002', 'no.name@example.com', '');
select is(
  (select array_agg(full_name order by id) from public.profiles
    where id in ('abababab-0000-0000-0000-000000000001', 'abababab-0000-0000-0000-000000000002')),
  array['Named Person', 'no.name'],
  'an identity user gets a profile: full_name from name, else the email local part');

-- 7
select pg_temp.login(:'bob');
select set_config('t.bob', private.has_permission(:'ws_a', 'manage_tables')::text, true);
select pg_temp.login(:'carol');
select set_config('t.carol_before', private.has_permission(:'ws_a', 'manage_tables')::text, true);
update public.workspace_roles set permissions = permissions || '{manage_tables}' where workspace_id = :'ws_a' and key = 'member';
select set_config('t.carol_after', private.has_permission(:'ws_a', 'manage_tables')::text, true);
select is(current_setting('t.bob') || ',' || current_setting('t.carol_before') || ',' || current_setting('t.carol_after'),
          'true,false,true',
          'has_permission: admins hold every permission; members hold their roles'' permissions');

-- 8
select throws_ok(
  format($$insert into public.workspace_roles (workspace_id, key, name) values (%L, 'Admin!', 'Bad key')$$, :'ws_a'),
  '23514', null, 'workspace_roles keys match ^[a-z][a-z0-9_]{1,40}$');

-- 9 (Track 0 review) a UUID-shaped slug would be read as an id by private.resolve_workspace.
select throws_ok(
  format($$update public.workspaces set slug = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b' where id = %L$$, :'ws_a'),
  '23514', null, 'slug cannot be UUID-shaped');

-- 10 (Track 0 review) the catalog seed matches @wb/types PERMISSION_KEYS (packages/types/src/permissions.ts), in order.
select is(
  (select array_agg(key order by position) from public.permission_catalog),
  array['manage_workspace', 'invite_members', 'manage_members', 'manage_roles', 'manage_access', 'manage_modules',
        'manage_tables', 'design_workflows', 'publish_workflows', 'manage_forms', 'manage_functions',
        'manage_integrations', 'manage_inflow', 'view_inflow_runs', 'monitor_runs', 'view_audit', 'export_data', 'manage_rules', 'publish_rules', 'manage_reports',
        'ledger_read', 'ledger_read_owned', 'ledger_post', 'ledger_request_manual', 'ledger_approve_manual', 'ledger_manage_buckets', 'ledger_manage_settings', 'unmask_data', 'migration_overdue_manage', 'run_inflow_import'],
  'permission_catalog keys by position equal the 30 PERMISSION_KEYS');

-- 11 (Track 0 review) can_join's email domain is the part after the last '@'.
insert into identity.users (id, email, email_verified) values
  ('abababab-0000-0000-0000-000000000003', 'mallory@evil.example@victim.example', true);
update public.workspaces set allowed_email_domains = '{evil.example}' where id = :'globex';
select pg_temp.login('abababab-0000-0000-0000-000000000003');
select set_config('t.evil', private.can_join(:'globex')::text, true);
update public.workspaces set allowed_email_domains = '{victim.example}' where id = :'globex';
select is(current_setting('t.evil') || ',' || private.can_join(:'globex')::text, 'false,true',
          'can_join matches the domain after the last @ (mallory@evil.example@victim.example is victim.example)');

-- 12 (Track 0 review) wb_app updates only full_name, email and avatar_url of profiles (K's PATCH /v1/profile).
set local role wb_app;  -- wb_app cannot see pgTAP (schema extensions): collect, then assert as postgres
select pg_temp.login(:'alice');
select set_config('t.profile_updates',
  pg_temp.sqlstate_of(format($$update public.profiles set full_name = 'A', email = 'a@example.com', avatar_url = null where id = %L$$, :'alice')) || ','
    || pg_temp.sqlstate_of(format($$update public.profiles set created_at = now() where id = %L$$, :'alice')) || ','
    || pg_temp.sqlstate_of(format($$update public.profiles set id = id where id = %L$$, :'alice')),
  true);
reset role;
select is(current_setting('t.profile_updates'), 'ok,42501,42501',
  'wb_app may update profiles.full_name/email/avatar_url but not created_at or id');

-- 13-20 (track A Task 1) data_tables / data_columns metadata checks. Fixtures as postgres.
insert into public.modules (workspace_id, id, key, name)
values (:'ws_a', '0190bbbb-0000-7000-8000-0000000000a1', 'cons_mod', 'Constraints module');
insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name)
values (:'ws_a', '0190bbbb-0000-7000-8000-000000000001', '0190bbbb-0000-7000-8000-0000000000a1', 'cons_tbl', 'Constraints',
        'cons_tbl');

-- Inserts one data_columns row into the fixture table (physical name = key, as the service stores it).
create function pg_temp.add_col(p_key text, p_type text, p_extra text default '', p_extra_vals text default '') returns text
language plpgsql as $$
declare
  v_id uuid := private.uuid_v7();
begin
  return pg_temp.sqlstate_of(format(
    'insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name%s) values (%L, %L, %L, %L, %L, %L, %L%s)',
    p_extra, 'acacacac-0000-0000-0000-000000000001', v_id, '0190bbbb-0000-7000-8000-000000000001', p_key, p_key, p_type,
    p_key, p_extra_vals));
end $$;

-- 13
select is(pg_temp.add_col('Bad', 'text') || ',' || pg_temp.add_col('9lives', 'text') || ',' || pg_temp.add_col('good_key', 'text'),
  '23514,23514,ok', 'data_columns.key matches ^[a-z][a-z0-9_]{0,62}$');

-- 14 (Rev 7 H10) the DB checks only the shape of a type; membership in COLUMN_TYPES is the service's job.
select is(pg_temp.add_col('bad_type', 'Bad Type') || ',' || pg_temp.add_col('formula_col', 'formula'),
  '23514,ok', 'data_columns.type must look like a type key (a registered type such as formula needs no migration)');

-- 15
select is(pg_temp.add_col('idx_done', 'text', ', index_status', ', ''done''') || ',' || pg_temp.add_col('idx_pending', 'text', ', index_status', ', ''pending'''),
  '23514,ok', 'data_columns.index_status is pending, building, ready or failed');

-- 16 (Rev 7 H4)
select hasnt_column('public', 'data_tables', 'row_counter', 'data_tables has no row_counter (row_no comes from s_<table>)');

-- 17
select is(pg_temp.add_col('text_with_wf', 'text', ', status_workflow_id', ', ''0190bbbb-0000-7000-8000-0000000000c1''') || ','
    || pg_temp.add_col('link_no_target', 'link') || ','
    || pg_temp.add_col('text_with_target', 'text', ', link_table_id', ', ''0190bbbb-0000-7000-8000-000000000001''') || ','
    || pg_temp.add_col('link_ok', 'link', ', link_table_id', ', ''0190bbbb-0000-7000-8000-000000000001'''),
  '23514,23514,23514,ok',
  'status_workflow_id only on a status column; link_table_id set exactly when type = link');

-- 18
select is(pg_temp.add_col('name', 'text') || ',' || pg_temp.add_col('name', 'text'),
  'ok,23505', 'two live columns of a table cannot share a key');

-- 19
update public.data_columns set physical_name = 'd_' || replace(id::text, '-', ''), deleted_at = now()
where table_id = '0190bbbb-0000-7000-8000-000000000001' and key = 'name';
select is(pg_temp.add_col('name', 'text'), 'ok', 'a deleted column''s key can be reused by a new live column');

-- 20 physical names are the keys (live) or the column's own tombstone (deleted).
select is(
  pg_temp.sqlstate_of($$update public.data_tables set physical_name = 'users' where id = '0190bbbb-0000-7000-8000-000000000001'$$) || ','
    || pg_temp.sqlstate_of($$update public.data_columns set physical_name = 'c_x' where table_id = '0190bbbb-0000-7000-8000-000000000001' and key = 'good_key'$$) || ','
    || pg_temp.add_col('row_no_meta', 'auto_number', '', '') || ','
    || pg_temp.sqlstate_of($$update public.data_columns set physical_name = 'row_no' where table_id = '0190bbbb-0000-7000-8000-000000000001' and key = 'row_no_meta'$$),
  '23514,23514,ok,23514',
  'a physical name is the key (data_tables.physical_name = key, live data_columns.physical_name = key)');

-- 22 (Task 9) a deleted column carries its own d_<hex>; another column's hex, or a live name, is rejected.
select is(
  pg_temp.sqlstate_of($$update public.data_columns set deleted_at = now(), physical_name = 'd_' || replace(id::text, '-', '') where table_id = '0190bbbb-0000-7000-8000-000000000001' and key = 'good_key'$$) || ','
    || pg_temp.sqlstate_of($$update public.data_columns set deleted_at = now(), physical_name = (select 'd_' || replace(id::text, '-', '') from public.data_columns where table_id = '0190bbbb-0000-7000-8000-000000000001' and key = 'formula_col') where table_id = '0190bbbb-0000-7000-8000-000000000001' and key = 'link_ok'$$) || ','
    || pg_temp.sqlstate_of($$update public.data_columns set physical_name = 'other' where table_id = '0190bbbb-0000-7000-8000-000000000001' and key = 'link_ok'$$) || ','
    || pg_temp.sqlstate_of($$update public.data_columns set deleted_at = now() where table_id = '0190bbbb-0000-7000-8000-000000000001' and key = 'link_ok'$$),
  'ok,23514,23514,23514',
  'a deleted column is stored under its own d_<hex>; a live one under its key');

-- 23 (Task 9) (table_id, physical_name) is unique, and a live user key cannot use a fixed or generated name.
select is(
  pg_temp.sqlstate_of($$insert into public.data_columns (workspace_id, id, table_id, key, label, type, physical_name) select workspace_id, private.uuid_v7(), table_id, 'dup_pn', 'x', 'text', physical_name from public.data_columns where table_id = '0190bbbb-0000-7000-8000-000000000001' and key = 'name' and deleted_at is null$$) || ','
    || pg_temp.add_col('n_abc', 'text') || ',' || pg_temp.add_col('r_abc', 'text') || ',' || pg_temp.add_col('_hidden', 'text') || ','
    || pg_temp.add_col('version', 'text') || ',' || pg_temp.add_col('fine_key', 'text'),
  '23514,23514,23514,23514,23514,ok',
  'physical_name is unique per table; generated prefixes and fixed names are not live keys');

-- 21 (track B Task 13) one shared default per table; the personal default is per owner
create function pg_temp.add_view(p_scope text, p_owner uuid, p_default boolean) returns text
language plpgsql as $$
begin
  return pg_temp.sqlstate_of(format(
    'insert into public.table_views (workspace_id, table_id, name, scope, owner_id, is_default) values (%L, %L, %L, %L, %L, %L)',
    'acacacac-0000-0000-0000-000000000001', '0190bbbb-0000-7000-8000-000000000001', 'v', p_scope, p_owner, p_default));
end $$;
select is(pg_temp.add_view('shared', null, true) || ',' || pg_temp.add_view('shared', null, true) || ',' || pg_temp.add_view('shared', null, false) || ','
    || pg_temp.add_view('personal', :'carol', true) || ',' || pg_temp.add_view('personal', :'bob', true) || ',' || pg_temp.add_view('personal', :'carol', true),
  'ok,23505,ok,ok,ok,23505',
  'a table has one shared default view, and one personal default per owner');

-- 22 (track B Task 13) a shared view has no owner, a personal view has one
select is(pg_temp.add_view('shared', :'carol', false) || ',' || pg_temp.add_view('personal', null, false) || ',' || pg_temp.add_view('personal', :'carol', false),
  '23514,23514,ok', 'views: scope shared iff owner_id is null');

-- 23 (track A Task 1) a table key follows the key pattern (0018)
select is(
  pg_temp.sqlstate_of($$insert into public.data_tables (workspace_id, id, module_id, key, name, physical_name)
    values ('acacacac-0000-0000-0000-000000000001', '0190bbbb-0000-7000-8000-000000000099', '0190bbbb-0000-7000-8000-0000000000a1',
            'Bad Key', 'Bad', 'Bad Key')$$),
  '23514', 'a table key that breaks ^[a-z][a-z0-9_]{0,62}$ is rejected (data_tables_key_check)');

select * from finish();
rollback;
