-- @feature tenancy
-- @description RLS tenant wall on foundation tables for wb_app sessions
-- Run with: node scripts/db.mjs test rls_tenant_wall.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
-- dblink opens a second connection that logs in as wb_service (line 6): `set session authorization`
-- needs a superuser, which the test role is not. Created inside this transaction, so rolled back.
create extension if not exists dblink with schema extensions;
select plan(16);

\set alice '11111111-1111-1111-1111-111111111111'
\set bob   '22222222-2222-2222-2222-222222222222'
\set carol '33333333-3333-3333-3333-333333333333'
\set zed   '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set probe  '01900000-0000-7000-8000-00000000abcd'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

-- Fixtures written as postgres (table owner) before switching roles.
insert into public.audit_log (workspace_id, actor_id, action, target_type, target_id)
values (:'ws_a', :'alice', 'workspace.update', 'workspace', :'ws_a');
insert into public.notifications (workspace_id, user_id, kind, title)
values (:'ws_a', :'alice', 'mention', 'Acme only');

-- wb_app has no usage on the extensions schema (pgTAP): values are captured under the role with
-- set_config and asserted after `reset role`.
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.l1', (select coalesce(string_agg(id::text, ','), '') from public.workspaces), true);
select set_config('t.l2', (select count(*) from public.workspace_members where workspace_id = :'globex')::text, true);
select set_config('t.l4', pg_temp.sqlstate_of(format(
  $$insert into public.workspace_roles (workspace_id, key, name) values (%L, 'sneaky', 'Sneaky')$$, :'globex')), true);
select pg_temp.login(:'zed');
select set_config('t.l3', ((select count(*) from public.audit_log where workspace_id = :'ws_a')
                          + (select count(*) from public.notifications where workspace_id = :'ws_a'))::text, true);
select set_config('request.jwt.claims', '', true);
select set_config('t.l5', (select count(*) from public.workspace_members)::text, true);
reset role;

-- 1
select is(current_setting('t.l1'), :'ws_a', 'carol (Acme member) sees exactly one workspace row: Acme');
-- 2
select is(current_setting('t.l2'), '0', 'carol sees no workspace_members rows of Globex');
-- 3
select is(current_setting('t.l3'), '0', 'zed sees no audit_log or notifications rows of Acme');
-- 4
select is(current_setting('t.l4'), '42501', 'carol cannot insert into workspace_roles of Globex');
-- 5
select is(current_setting('t.l5'), '0', 'wb_app with no claims sees no workspace_members rows');

-- 6  a real wb_service login (session_user = wb_service), switching to wb_app with worker claims
select is(
  (select r from extensions.dblink(
     -- the server's own network address: pg_hba requires a password (scram) there, which dblink needs
     format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
            coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
     format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
       select string_agg(distinct workspace_id::text, ',') || ':' || count(*) from public.workspace_members;$q$, :'ws_a')
   ) as t(r text)),
  :'ws_a' || ':13',
  'worker claims under session_user wb_service see the Acme members only');

-- 7  same worker claims, but the session is not wb_service
set local role wb_app;
select set_config('request.jwt.claims', format('{"role":"wb_worker","workspace_id":"%s"}', :'ws_a'), true);
select set_config('t.as_wb_app', (select count(*) from public.workspace_members)::text, true);
reset role;
select is(current_setting('t.as_wb_app'), '0',
          'worker claims outside a wb_service session (wb_app under another session user) see no rows');

-- 8
update public.workspace_members set status = 'suspended' where workspace_id = :'ws_a' and user_id = :'carol';
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.l8', private.is_member(:'ws_a')::text || ','
  || (select count(*) from public.workspace_members) || ','
  || (select count(*) from public.workspaces), true);
reset role;
select is(current_setting('t.l8'), 'false,0,0', 'suspended carol: is_member(acme) is false and no rows are visible');

-- 9-12  private.resolve_workspace / private.membership_status (TenantGuard: suspended → 403, foreign → 404)
set local role wb_app;
select pg_temp.login(:'carol');   -- still suspended in Acme (test 8)
select set_config('t.r9', coalesce(private.resolve_workspace('acme')::text, 'null') || ','
  || coalesce(private.resolve_workspace(:'ws_a')::text, 'null'), true);
select set_config('t.r10', coalesce(private.membership_status(:'ws_a'), 'null'), true);
select set_config('t.r11', coalesce(private.resolve_workspace('globex-test')::text, 'null') || ','
  || coalesce(private.resolve_workspace(:'globex')::text, 'null') || ','
  || coalesce(private.resolve_workspace('00000000-0000-7000-8000-000000000000')::text, 'null') || ','
  || coalesce(private.resolve_workspace('no-such-slug')::text, 'null'), true);
select pg_temp.login(:'alice');
select set_config('t.r12', coalesce(private.membership_status(:'ws_a'), 'null') || ','
  || coalesce(private.membership_status(:'globex'), 'null'), true);
reset role;
-- 9
select is(current_setting('t.r9'), :'ws_a' || ',' || :'ws_a',
          'resolve_workspace: a suspended member still resolves Acme by slug and by id');
-- 10
select is(current_setting('t.r10'), 'suspended', 'membership_status: suspended carol in Acme is suspended');
-- 11
select is(current_setting('t.r11'), 'null,null,null,null',
          'resolve_workspace: a foreign workspace (slug or id) and unknown segments resolve to null');
-- 12
select is(current_setting('t.r12'), 'active,null', 'membership_status: alice is active in Acme and null in Globex');

-- 13-16  private.entity_workspace (TenantGuard on @TenantFrom entity routes: suspended → 403, foreign → 404)
insert into public.modules (id, workspace_id, key, name) values (:'probe', :'ws_a', 'tenant_probe', 'Probe');
set local role wb_app;
select pg_temp.login(:'carol');   -- still suspended in Acme
select set_config('t.e13', coalesce(private.entity_workspace('modules', :'probe')::text, 'null'), true);
select pg_temp.login(:'zed');
select set_config('t.e14', coalesce(private.entity_workspace('modules', :'probe')::text, 'null') || ','
  || coalesce(private.entity_workspace('modules', '00000000-0000-7000-8000-000000000000')::text, 'null'), true);
select set_config('t.e15', pg_temp.sqlstate_of(format($$select private.entity_workspace(%L, %L)$$, 'workspace_members', :'probe'))
  || ',' || pg_temp.sqlstate_of(format($$select private.entity_workspace(%L, %L)$$, 'modules t; select 1 --', :'probe'))
  || ',' || pg_temp.sqlstate_of(format($$select private.entity_workspace(%L, %L)$$, 'workspaces', :'ws_a')), true);
select set_config('request.jwt.claims', '', true);
select set_config('t.e16', coalesce(private.entity_workspace('modules', :'probe')::text, 'null'), true);
reset role;
-- 13
select is(current_setting('t.e13'), :'ws_a', 'entity_workspace: a suspended member still resolves a Acme entity');
-- 14
select is(current_setting('t.e14'), 'null,null', 'entity_workspace: a foreign entity and an unknown id resolve to null');
-- 15
select is(current_setting('t.e15'), '22023,22023,22023',
          'entity_workspace: tables outside the allow-list (incl. injection attempts and workspaces) raise 22023');
-- 16
select is(current_setting('t.e16'), 'null', 'entity_workspace: without claims nothing resolves');

select * from finish();
rollback;
