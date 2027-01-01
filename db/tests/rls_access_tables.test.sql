-- @feature security
-- @description tenant wall on 0005 tables and workspace bootstrap policies
-- Run with: node scripts/db.mjs test rls_access_tables.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

\set alice  '11111111-1111-1111-1111-111111111111'
\set bob    '22222222-2222-2222-2222-222222222222'
\set carol  '33333333-3333-3333-3333-333333333333'
\set dave   '44444444-4444-4444-4444-444444444444'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set newws  '01900000-0000-7000-8000-00000000b000'
\set zedws  '01900000-0000-7000-8000-00000000b00f'
\set mod    '01900000-0000-7000-8000-00000000b001'
\set tbl    '01900000-0000-7000-8000-00000000b002'
\set col    '01900000-0000-7000-8000-00000000b003'
\set wf     '01900000-0000-7000-8000-00000000b004'
\set inv    '01900000-0000-7000-8000-00000000b005'

-- wb_app has no usage on the extensions schema (pgTAP): values are captured under the role with set_config and
-- asserted after `reset role`.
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

create function pg_temp.access_rows(ws uuid) returns text language sql as $$
  select (select count(*) from public.table_access where workspace_id = ws) || ','
      || (select count(*) from public.module_access where workspace_id = ws) || ','
      || (select count(*) from public.column_access where workspace_id = ws) || ','
      || (select count(*) from public.workflow_access where workspace_id = ws) || ','
      || (select count(*) from public.state_column_locks where workspace_id = ws) || ','
      || (select count(*) from public.workspace_attributes where workspace_id = ws)
$$;

-- Fixtures (as postgres): one row in every 0005 tenant table of Acme (the seed has 2 workspace_attributes).
insert into public.modules (id, workspace_id, key, name) values (:'mod', :'ws_a', 'rls_probe', 'Probe');
-- physical_name matches A's `data_tables_physical_name_check` / `data_columns_physical_name_check` (0004 Task 1):
-- t_<32 hex>, c_<32 hex> — the table/column id with its dashes removed, same as A's `tableName`/`columnName`.
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name)
values (:'tbl', :'ws_a', :'mod', 'rls_probe', 'Probe', 'rls_probe');
insert into public.data_columns (id, workspace_id, table_id, key, label, type, physical_name)
values (:'col', :'ws_a', :'tbl', 'region', 'Region', 'text', 'region');
insert into public.workflows (id, workspace_id, key, name) values (:'wf', :'ws_a', 'rls_probe', 'Probe');
insert into public.table_access (workspace_id, table_id, role_key, actions) values (:'ws_a', :'tbl', 'member', '{view}');
insert into public.module_access (workspace_id, module_id, role_key, actions) values (:'ws_a', :'mod', 'member', '{view}');
insert into public.column_access (workspace_id, table_id, column_id, role_key, level)
values (:'ws_a', :'tbl', :'col', 'member', 'read');
insert into public.workflow_access (workspace_id, workflow_id, role_key, can_start) values (:'ws_a', :'wf', 'member', true);
insert into public.state_column_locks (workspace_id, workflow_id, state_key, column_id, level)
values (:'ws_a', :'wf', 'done', :'col', 'read');
-- A pending invitation for carol in Globex (test 8).
insert into public.workspace_invitations (id, workspace_id, email, token_hash, invited_by)
values (:'inv', :'globex', 'carol@example.com', encode(sha256('tok-globex-carol'::bytea), 'hex'), :'zed');

set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.c1', pg_temp.access_rows(:'ws_a'), true);
select pg_temp.login(:'zed');
select set_config('t.z1', pg_temp.access_rows(:'ws_a'), true);
select set_config('t.z2', pg_temp.sqlstate_of(format(
  $$insert into public.table_access (workspace_id, table_id, role_key, actions) values (%L, %L, 'admin', '{view}')$$,
  :'ws_a', :'tbl')), true);
reset role;

-- 1
select is(current_setting('t.c1') || ';' || current_setting('t.z1'), '1,1,1,1,1,2;0,0,0,0,0,0',
          'carol sees the Acme access rows; zed (Globex) sees none of table/module/column/workflow access, locks, attributes');
-- 2
select is(current_setting('t.z2'), '42501', 'zed cannot insert table_access into Acme');

-- 3  permission_catalog: read-only reference data
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.p1', (select count(*) from public.permission_catalog)::text, true);
select set_config('t.p2', pg_temp.sqlstate_of(
  $$insert into public.permission_catalog (key, label, description, group_key, position) values ('x', 'X', 'X', 'x', 99)$$), true);
reset role;
select is(current_setting('t.p1') || ',' || current_setting('t.p2'), '30,42501',
          'permission_catalog is readable by wb_app (30 rows) and not writable');

-- 4  workspaces_create: any signed-in user creates a workspace they own
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.w1', pg_temp.sqlstate_of(format(
  $$insert into public.workspaces (id, name, slug, key, owner_id) values (%L, 'Zed''s', 'zeds-by-carol', 'zeds_by_carol', %L)$$, :'zedws', :'zed')), true);
select set_config('t.w2', pg_temp.sqlstate_of(format(
  $$insert into public.workspaces (id, name, slug, key, owner_id) values (%L, 'Carol Co', 'carol-co', 'carol_co', %L)$$, :'newws', :'carol')), true);
reset role;
select is(current_setting('t.w1') || ',' || current_setting('t.w2'), '42501,ok',
          'carol cannot create a workspace owned by zed; she can create one she owns');

-- 5  members_bootstrap_owner: the owner of a workspace adds themselves as its owner
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.m1', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'owner')$$, :'newws', :'bob')), true);
select set_config('t.m2', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'member')$$, :'newws', :'bob')), true);
select set_config('t.m3', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'owner')$$, :'newws', :'carol')), true);
select set_config('t.m4', private.is_member(:'newws')::text, true);
reset role;
select is(current_setting('t.m1') || ',' || current_setting('t.m2') || ',' || current_setting('t.m3') || ',' || current_setting('t.m4'),
          '42501,42501,ok,true',
          'before her membership carol cannot add another user to her new workspace; she adds herself as owner');

-- 6  bootstrap owner needs workspaces.owner_id = caller: no owner row in a workspace she does not own
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.o1', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'owner')$$, :'globex', :'carol')), true);
select set_config('t.o2', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'member')$$, :'globex', :'carol')), true);
reset role;
select is(current_setting('t.o1') || ',' || current_setting('t.o2'), '42501,42501',
          'carol cannot join Globex as owner or as member without an invitation or an allowed domain');

-- 7  members_join via a pending invitation (wb.invitation_id): member yes, owner never
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('wb.invitation_id', :'inv', true);
select set_config('t.i1', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'owner')$$, :'globex', :'carol')), true);
select set_config('t.i2', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'member')$$, :'globex', :'carol')), true);
select set_config('wb.invitation_id', '', true);
reset role;
select is(current_setting('t.i1') || ',' || current_setting('t.i2'), '42501,ok',
          'with a pending invitation carol joins Globex as member; never as owner');

-- 8  members_join via allowed_email_domains; another user's row cannot be inserted through it
update public.workspaces set allowed_email_domains = '{example.com}' where id = :'globex';
set local role wb_app;
select pg_temp.login(:'dave');
select set_config('t.d1', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'member')$$, :'globex', :'alice')), true);
select set_config('t.d2', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'member')$$, :'globex', :'dave')), true);
reset role;
select is(current_setting('t.d1') || ',' || current_setting('t.d2'), '42501,ok',
          'a confirmed allowed-domain user joins Globex as member but cannot add someone else');

-- 9
update public.workspace_members set status = 'suspended' where workspace_id = :'ws_a' and user_id = :'carol';
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.s1', pg_temp.access_rows(:'ws_a'), true);
reset role;
select is(current_setting('t.s1'), '0,0,0,0,0,0', 'suspended carol sees no Acme access rows or workspace_attributes');

select * from finish();
rollback;
