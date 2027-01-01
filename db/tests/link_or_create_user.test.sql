-- @feature security
-- @description private.link_or_create_user: the gate is in the database (migration caller re-checked live with worker claims, platform admin on a suspended workspace, operator login), grants, empty setting, gate 1 creates the stand-in address only, nothing created on refusal
-- Run with: node scripts/db.mjs test link_or_create_user.test.sql   (expects the seed; the probes run in an uncommitted remote transaction)
-- The suite runs as wb_owner, and gate 3 lets that login through: every call is made on a second connection (wb_test_admin, then
-- `set session authorization wb_service`, `set local role wb_app`, as the server opens a session), as in email_settings.test.sql.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
select plan(41);

-- rx runs statements on the remote connection (one transaction, never committed); rq answers one text; t reads a setting the remote set
create function pg_temp.rx(p_sql text) returns void language plpgsql as $$
begin
  perform extensions.dblink_exec('c', p_sql);
end $$;
create function pg_temp.rq(p_sql text) returns text language sql as $$
  select r from extensions.dblink('c', p_sql) as t(r text);
$$;
create function pg_temp.t(p_name text) returns text language sql as $$
  select pg_temp.rq(format('select current_setting(%L)', p_name));
$$;
select extensions.dblink_connect('c', format('host=%s port=%s dbname=%s user=wb_test_admin password=wb_test_local',
  coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database())) is not null as connected;
select extensions.dblink_exec('c', 'begin');

-- wb_app has no usage on the extensions schema (pgTAP): every answer is captured as a string and asserted outside the role.
-- The helpers run the function and answer `outcome:matched_by:has_id` or `sqlstate:message`; a phone is never in the answer.
select pg_temp.rx($q$
create function pg_temp.link(p_ws uuid, p_phone text, p_id uuid default null) returns text language plpgsql as $f$
declare r record;
begin
  select * into r from private.link_or_create_user(p_ws, p_phone, null, 'Test Person', p_id);
  return r.outcome || ':' || coalesce(r.matched_by, '') || ':' || coalesce((r.user_id is not null)::text, '');
exception when others then
  return sqlstate || ':' || sqlerrm;
end $f$;
create function pg_temp.link_email(p_ws uuid, p_email text) returns text language plpgsql as $f$
declare r record;
begin
  select * into r from private.link_or_create_user(p_ws, null, p_email, 'Test Person');
  return r.outcome || ':' || coalesce(r.matched_by, '');
exception when others then
  return sqlstate || ':' || sqlerrm;
end $f$;
create function pg_temp.link_both(p_ws uuid, p_phone text, p_email text) returns text language plpgsql as $f$
declare r record;
begin
  select * into r from private.link_or_create_user(p_ws, p_phone, p_email, 'Test Person');
  return r.outcome || ':' || coalesce(r.matched_by, '');
exception when others then
  return sqlstate || ':' || sqlerrm;
end $f$;
create function pg_temp.as_service(p_claims text) returns void language plpgsql as $f$
begin
  perform set_config('request.jwt.claims', p_claims, true);
end $f$;
-- fixtures as the admin: a migration key for Acme made by its owner, the principal, an open window opened by the owner,
-- a key with another scope, a second workspace of its own (to see which lock a call takes: a refusal rolls its lock back), and a platform admin
insert into public.api_keys (workspace_id, id, name, key_prefix, key_hash, scopes, expires_at, created_by) values
  ('acacacac-0000-0000-0000-000000000001', '01900000-0000-7000-8000-0000000fb001',  'Migration', 'mmmmmmmmmm', decode(repeat('ab', 32), 'hex'), array['migration:write'], now() + interval '2 days', '11111111-1111-1111-1111-111111111111'),
  ('acacacac-0000-0000-0000-000000000001', '01900000-0000-7000-8000-0000000fb002', 'Rows',      'rrrrrrrrrr', decode(repeat('cd', 32), 'hex'), array['rows:read'],       now() + interval '2 days', '11111111-1111-1111-1111-111111111111');
insert into public.migration_principals (workspace_id) values ('acacacac-0000-0000-0000-000000000001');
insert into public.migration_windows (workspace_id, opened_by, expires_at) values ('acacacac-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', now() + interval '1 day');
insert into public.workspaces (id, name, slug, key, owner_id) values ('acacacac-0000-0000-0000-0000000000bb', 'Lock test', 'lock-test', 'lock_test', '11111111-1111-1111-1111-111111111111');
insert into public.workspace_members (workspace_id, user_id, role) values ('acacacac-0000-0000-0000-0000000000bb', '11111111-1111-1111-1111-111111111111', 'owner');
insert into public.api_keys (workspace_id, id, name, key_prefix, key_hash, scopes, expires_at, created_by) values
  ('acacacac-0000-0000-0000-0000000000bb', '01900000-0000-7000-8000-0000000fb0bb', 'Migration', 'bbbbbbbbbb', decode(repeat('ef', 32), 'hex'), array['migration:write'], now() + interval '2 days', '11111111-1111-1111-1111-111111111111');
insert into public.migration_principals (workspace_id) values ('acacacac-0000-0000-0000-0000000000bb');
insert into public.migration_windows (workspace_id, opened_by, expires_at) values ('acacacac-0000-0000-0000-0000000000bb', '11111111-1111-1111-1111-111111111111', now() + interval '1 day');
insert into public.platform_members (user_id, role) values ('33333333-3333-3333-3333-333333333333', 'platform_admin');
$q$);

-- 1-2 grants: wb_app may execute; PUBLIC may not
select is(has_function_privilege('wb_app', 'private.link_or_create_user(uuid,text,text,text,uuid)', 'execute'), true, 'wb_app can execute the function');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = 'private.link_or_create_user(uuid,text,text,text,uuid)'::regprocedure and a.grantee = 0), 0, 'PUBLIC has no execute on the function');

-- 3-8 refusals, as the real roles (the server logs in as wb_service and sets wb_app): no gate at all, the empty setting, a bad setting
select pg_temp.rx($q$
set session authorization wb_service;
set local role wb_app;
select pg_temp.as_service(json_build_object('sub', '11111111-1111-1111-1111-111111111111', 'role', 'authenticated')::text);
select set_config('t.r1', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000001'), true);
select set_config('wb.migration_key', '', true);
select set_config('t.r2', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000001'), true);
select set_config('wb.migration_key', 'not-a-uuid', true);
select set_config('t.r3', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000001'), true);
select set_config('wb.migration_key', '01900000-0000-7000-8000-0000000fb002', true);
select set_config('t.r4', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000001'), true);
select set_config('wb.migration_key', '01900000-0000-7000-8000-0000000fb001', true);
select set_config('t.r5', pg_temp.link('bbbbbbbb-0000-0000-0000-000000000001', '+919000000001'), true);
select pg_temp.as_service(json_build_object('role', 'wb_worker', 'workspace_id', 'acacacac-0000-0000-0000-000000000001')::text);
select set_config('wb.migration_key', '', true);
select set_config('t.r6', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000001'), true);
reset role;
reset session authorization;
$q$);
select is(pg_temp.t('t.r1'), '42501:link_user_forbidden', 'a plain member session with no migration key is refused');
select is(pg_temp.t('t.r2'), '42501:link_user_forbidden', 'an empty wb.migration_key is refused with 42501, not 22P02');
select is(pg_temp.t('t.r3'), '42501:link_user_forbidden', 'a wb.migration_key that is not a uuid is refused with 42501');
select is(pg_temp.t('t.r4'), '42501:link_user_forbidden', 'a key with another scope is refused');
select is(pg_temp.t('t.r5'), '42501:link_user_forbidden', 'the Acme migration key does not open Globex');
select is(pg_temp.t('t.r6'), '42501:link_user_forbidden', 'a worker session with no key is refused');
select is(pg_temp.rq($$select count(*)::text from identity.users where phone_number = '+919000000001'$$), '0', 'every refusal left no user behind');

-- 10-14 the live key with an open window is allowed; p_id is ignored through this gate; the person has no accounts, sessions or codes
select pg_temp.rx($q$
set session authorization wb_service;
set local role wb_app;
select pg_temp.as_service(json_build_object('role', 'wb_worker', 'workspace_id', 'acacacac-0000-0000-0000-000000000001')::text);
select set_config('wb.migration_key', '01900000-0000-7000-8000-0000000fb001', true);
select set_config('t.a1', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000002', '01900000-0000-7000-8000-0000000fc001'), true);
select set_config('t.a2', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000002'), true);
reset role;
reset session authorization;
$q$);
select is(pg_temp.t('t.a1'), 'created::true', 'the live migration key with an open window creates a person');
select is(pg_temp.t('t.a2'), 'linked:phone:true', 'the same phone again is linked, matched by phone');
select is(pg_temp.rq($$select count(*)::text from identity.users where id = '01900000-0000-7000-8000-0000000fc001'$$), '0', 'p_id is ignored through the migration gate');
select is(pg_temp.rq($$select (select count(*) from identity.accounts a where a.user_id = u.id) + (select count(*) from identity.sessions s where s.user_id = u.id) + (select count(*) from identity.two_factors t where t.user_id = u.id)
             from identity.users u where u.phone_number = '+919000000002'$$), '0', 'the created person has no account, session or factor');
select is(pg_temp.rq($$select count(*)::text from identity.security_events e join identity.users u on u.id = e.user_id where u.phone_number = '+919000000002' and e.kind = 'created_by_gate'$$), '1', 'one created_by_gate event, holding only the user id');

-- 15-27 account planting: through gate 1 a real address nobody proved is never stored (the person gets the stand-in address), a person with no phone
-- is refused, an address alone never links, a session that only sets the key (a member, another workspace's worker, a worker with a sub) is refused
select pg_temp.rx($q$
set session authorization wb_owner;
select set_config('wb.migration_key', '', true), set_config('request.jwt.claims', '{}', true);
select set_config('t.x0', pg_temp.link_email('acacacac-0000-0000-0000-000000000001', 'existing.person@corp.test'), true);
reset session authorization;
set session authorization wb_service;
set local role wb_app;
select pg_temp.as_service(json_build_object('role', 'wb_worker', 'workspace_id', 'acacacac-0000-0000-0000-000000000001')::text);
select set_config('wb.migration_key', '01900000-0000-7000-8000-0000000fb001', true);
select set_config('t.x1', pg_temp.link_both('acacacac-0000-0000-0000-000000000001', '+919000000010', 'victim@corp.test'), true);
select set_config('t.x2', pg_temp.link_email('acacacac-0000-0000-0000-000000000001', 'someone.else@corp.test'), true);
select set_config('t.x3', pg_temp.link_email('acacacac-0000-0000-0000-000000000001', 'Existing.Person@corp.test'), true);
select set_config('t.x3b', pg_temp.link_both('acacacac-0000-0000-0000-000000000001', '+919000000013', 'existing.person@corp.test'), true);
select set_config('t.x3c', pg_temp.link_both('acacacac-0000-0000-0000-000000000001', '+919000000010', 'victim@corp.test'), true);
select pg_temp.as_service(json_build_object('sub', '11111111-1111-1111-1111-111111111111', 'role', 'authenticated')::text);
select set_config('t.x4', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000011'), true);
select pg_temp.as_service(json_build_object('role', 'wb_worker', 'workspace_id', 'bbbbbbbb-0000-0000-0000-000000000001')::text);
select set_config('t.x5', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000011'), true);
select pg_temp.as_service(json_build_object('role', 'wb_worker', 'workspace_id', 'acacacac-0000-0000-0000-000000000001', 'sub', '11111111-1111-1111-1111-111111111111')::text);
select set_config('t.x6', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000011'), true);
select pg_temp.as_service(json_build_object('role', 'wb_worker', 'workspace_id', 'acacacac-0000-0000-0000-0000000000bb')::text);
select set_config('wb.migration_key', '01900000-0000-7000-8000-0000000fb0bb', true);
select set_config('t.x7', pg_temp.link('acacacac-0000-0000-0000-0000000000bb', '+919000000012'), true);
reset role;
reset session authorization;
$q$);
select is(pg_temp.t('t.x1'), 'created:', 'gate 1 with a phone and a real email creates the person');
select is(pg_temp.rq($$select email::text from identity.users where phone_number = '+919000000010'$$), 'p919000000010@phone.invalid', 'the created person has the stand-in address, not the real one');
select is(pg_temp.rq($$select count(*)::text from identity.users where email = 'victim@corp.test'$$), '0', 'no row carries the real address given at gate 1 (the planting scenario)');
select is(pg_temp.t('t.x2'), 'refused:no_phone', 'gate 1 refuses a person with only an email that matches nobody');
select is(pg_temp.rq($$select count(*)::text from identity.users where email = 'someone.else@corp.test'$$), '0', 'the refused email-only person left no user');
select is(pg_temp.t('t.x0') || ' ' || pg_temp.t('t.x3'), 'created: refused:email_only', 'gate 1 does not link an email-only person to an existing user');
select is(pg_temp.t('t.x3b'), 'refused:email_only', 'a NEW phone with an email of an existing user is not linked to that user either (no consent)');
select is(pg_temp.t('t.x3c'), 'linked:phone', 'a phone that matches links (the real email is not looked at as a match when the stand-in user has none)');
select is(pg_temp.rq($$select count(*)::text from identity.users where phone_number = '+919000000013'$$), '0', 'the refused new-phone person left no user');
select is(pg_temp.t('t.x4'), '42501:link_user_forbidden', 'a member session with the live key set is refused (its claims are not a worker''s claims)');
select is(pg_temp.t('t.x5'), '42501:link_user_forbidden', 'a worker of another workspace with the key set is refused');
select is(pg_temp.t('t.x6'), '42501:link_user_forbidden', 'a worker claim that carries a sub is refused');
select is((select p.prosecdef and p.proowner = 'wb_owner'::regrole and p.proconfig = array['search_path=""'] from pg_proc p where p.oid = 'private.link_or_create_user(uuid,text,text,text,uuid)'::regprocedure), true, 'the function is SECURITY DEFINER, owned by wb_owner, with an empty search_path');
select is((select count(*)::int from pg_roles r where has_function_privilege(r.oid, 'private.link_or_create_user(uuid,text,text,text,uuid)', 'execute') and r.rolname not in ('wb_app', 'wb_owner') and not r.rolsuper), 0, 'no login or role other than wb_app (and the owner) can execute it');
select is(pg_temp.rq($$select count(*)::text from pg_locks l where l.locktype = 'advisory' and l.mode = 'ShareLock' and l.granted and l.pid = pg_backend_pid()
             and l.classid::bigint = ((hashtext('wb.migration:acacacac-0000-0000-0000-0000000000bb')::bigint >> 32) & 4294967295) and l.objid::bigint = (hashtext('wb.migration:acacacac-0000-0000-0000-0000000000bb')::bigint & 4294967295)$$), '1',
          'a successful call holds the shared migration lock of its workspace until the transaction ends');
select is(pg_temp.t('t.x7'), 'created::true', 'the second workspace''s own key and window work for its own worker');

-- 28-30 the live re-check: a closed window, a window whose opener is no longer an owner, a revoked key
select pg_temp.rx($q$
update public.migration_windows set closed_at = now() where workspace_id = 'acacacac-0000-0000-0000-000000000001';
set session authorization wb_service;
set local role wb_app;
select pg_temp.as_service(json_build_object('role', 'wb_worker', 'workspace_id', 'acacacac-0000-0000-0000-000000000001')::text);
select set_config('wb.migration_key', '01900000-0000-7000-8000-0000000fb001', true);
select set_config('t.c1', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000003'), true);
reset role;
reset session authorization;
update public.migration_windows set closed_at = null where workspace_id = 'acacacac-0000-0000-0000-000000000001';
update public.workspace_members set role = 'member' where workspace_id = 'acacacac-0000-0000-0000-000000000001' and user_id = '11111111-1111-1111-1111-111111111111';
set session authorization wb_service;
set local role wb_app;
select pg_temp.as_service(json_build_object('role', 'wb_worker', 'workspace_id', 'acacacac-0000-0000-0000-000000000001')::text);
select set_config('wb.migration_key', '01900000-0000-7000-8000-0000000fb001', true);
select set_config('t.c2', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000003'), true);
reset role;
reset session authorization;
update public.workspace_members set role = 'owner' where workspace_id = 'acacacac-0000-0000-0000-000000000001' and user_id = '11111111-1111-1111-1111-111111111111';
update public.api_keys set revoked_at = now(), revoked_reason = 'test' where id = '01900000-0000-7000-8000-0000000fb001';
set session authorization wb_service;
set local role wb_app;
select pg_temp.as_service(json_build_object('role', 'wb_worker', 'workspace_id', 'acacacac-0000-0000-0000-000000000001')::text);
select set_config('wb.migration_key', '01900000-0000-7000-8000-0000000fb001', true);
select set_config('t.c3', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000003'), true);
reset role;
reset session authorization;
$q$);
select is(pg_temp.t('t.c1'), '42501:link_user_forbidden', 'a closed window refuses');
select is(pg_temp.t('t.c2'), '42501:link_user_forbidden', 'a window whose opener (and key creator) is no longer an owner refuses');
select is(pg_temp.t('t.c3'), '42501:link_user_forbidden', 'a revoked key refuses');

-- 31-35 gate 2: a platform admin, on a suspended workspace only; p_id honoured
select pg_temp.rx($q$
set session authorization wb_service;
set local role wb_app;
select pg_temp.as_service(json_build_object('sub', '33333333-3333-3333-3333-333333333333', 'role', 'authenticated')::text);
select set_config('wb.migration_key', '', true);
select set_config('t.p1', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000004'), true);
reset role;
reset session authorization;
update public.workspaces set status = 'suspended' where id = 'acacacac-0000-0000-0000-000000000001';
set session authorization wb_service;
set local role wb_app;
select pg_temp.as_service(json_build_object('sub', '33333333-3333-3333-3333-333333333333', 'role', 'authenticated')::text);
select set_config('t.p2', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000004', '01900000-0000-7000-8000-0000000fc002'), true);
select pg_temp.as_service(json_build_object('sub', '11111111-1111-1111-1111-111111111111', 'role', 'authenticated')::text);
select set_config('t.p3', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000005'), true);
reset role;
reset session authorization;
$q$);
select is(pg_temp.t('t.p1'), '42501:link_user_forbidden', 'a platform admin on an ACTIVE workspace is refused');
select is(pg_temp.t('t.p2'), 'created::true', 'a platform admin on a SUSPENDED workspace is allowed');
select is(pg_temp.rq($$select count(*)::text from identity.users where id = '01900000-0000-7000-8000-0000000fc002' and phone_number = '+919000000004'$$), '1', 'p_id is honoured through the platform-admin gate');
select is(pg_temp.t('t.p3'), '42501:link_user_forbidden', 'an ordinary owner on a suspended workspace is still refused');

-- 36-38 gate 3: the operator login (session_user), never a route session; the email lookup ignores case (citext)
select pg_temp.rx($q$
set session authorization wb_owner;
select set_config('wb.migration_key', '', true), set_config('request.jwt.claims', '{}', true);
select set_config('t.o1', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000006', '01900000-0000-7000-8000-0000000fc003'), true);
select set_config('t.e1', pg_temp.link_email('acacacac-0000-0000-0000-000000000001', 'Case.Test@Example.test'), true);
select set_config('t.e2', pg_temp.link_email('acacacac-0000-0000-0000-000000000001', 'CASE.TEST@EXAMPLE.TEST'), true);
reset session authorization;
$q$);
select is(pg_temp.t('t.o1'), 'created::true', 'the operator login wb_owner is allowed');
select is(pg_temp.rq($$select count(*)::text from identity.users where id = '01900000-0000-7000-8000-0000000fc003'$$), '1', 'p_id is honoured through the operator gate');
select is(pg_temp.t('t.e1') || ' ' || pg_temp.t('t.e2'), 'created: linked:email', 'an email-only person is created by the operator, and the same address in another case links');

-- 39 the wb_service login on its own is refused too: only wb_app has execute
select pg_temp.rx($q$
set session authorization wb_service;
select set_config('t.s1', pg_temp.link('acacacac-0000-0000-0000-000000000001', '+919000000007'), true);
reset session authorization;
$q$);
select is(pg_temp.t('t.s1') like '42501:%', true, 'wb_service on its own (no wb_app role, no key) cannot even execute it');

select extensions.dblink_disconnect('c');
select * from finish();
rollback;
