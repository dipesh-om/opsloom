-- @feature security
-- @description platform helpers assert rank inside Postgres; non-members get 42501, viewers cannot mutate
-- Run with: node scripts/db.mjs test rls_platform.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
select plan(95);

\set alice  '11111111-1111-1111-1111-111111111111'
\set carol  '33333333-3333-3333-3333-333333333333'
\set pat    '17171717-1717-1717-1717-171717171717'
\set quinn  '18181818-1818-1818-1818-181818181818'
\set vera   '19191919-1919-1919-1919-191919191919'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
-- 'ok' or '<sqlstate>:<message>'
create function pg_temp.err_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

-- rows returned by platform_scrape_stats() in a real wb_service login (a second connection, rolled back) under the given claims
create function pg_temp.scrape_rows_as_service(p_claims text) returns text language plpgsql as $$
begin
  return (select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', %L, true);
       select count(*)::text from private.platform_scrape_stats()$q$, p_claims)) as t(r text));
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

insert into identity.users (id, email, email_verified, name)
select t.id, t.name || '@example.com', true, t.name
from (values (:'pat'::uuid, 'pat'), (:'quinn'::uuid, 'quinn'), (:'vera'::uuid, 'vera')) as t(id, name)
on conflict (id) do nothing;
insert into public.platform_members (user_id, role)
values (:'pat', 'platform_owner'), (:'quinn', 'platform_admin'), (:'vera', 'platform_viewer')
on conflict (user_id) do update set role = excluded.role;
-- quinn is also an ordinary member of Globex (to see the workspace-side audit row of a platform action)
insert into public.workspace_members (workspace_id, user_id, role) values (:'globex', :'quinn', 'member');
-- a live grant of quinn on Acme, to watch the role change revoke it
insert into public.platform_access_grants (workspace_id, id, user_id, reason, created_at, expires_at)
values (:'ws_a', '0190aaaa-0000-7000-8000-0000000000a1', :'quinn', 'fixture grant for the role change', now(), now() + interval '1 hour');
insert into public.jobs (workspace_id, kind, queue, idempotency_key, payload, last_error)
values (:'globex', 'invoke', 'wb_jobs', 'rls-platform-1', '{"secret":"payload-value"}', 'PT409: row value alice@example.com clashed');

-- ---------------------------------------------------------------------------
-- A. alice: a workspace owner, no platform role
-- ---------------------------------------------------------------------------
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.a1', pg_temp.err_of($$select * from private.platform_workspaces(null, null, null, 50)$$), true);
select set_config('t.a2', pg_temp.err_of($$select * from private.platform_jobs(null, null, null, null, null, 50)$$), true);
select set_config('t.a3', pg_temp.err_of($$select private.platform_audit('platform.test', 'test', null, null, 'r', '{}', 'req', null)$$), true);
select set_config('t.a4', pg_temp.err_of($$select private.platform_audit('denied.platform.workspaces.list', 'route', null, null, 'r', '{}', 'req', 'alice:denied:1')$$), true);
select set_config('t.a5', pg_temp.err_of($$select private.platform_audit('denied.platform.workspaces.list', 'route', null, null, 'r', '{}', 'req', 'alice:denied:1')$$), true);
select set_config('t.a6', pg_temp.err_of($$select private.platform_audit('denied.platform.workspaces.list', 'route', null, null, 'r', '{}', 'req', null)$$), true);
select set_config('t.a7', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'suspended', 'r', null)$$, :'globex')), true);
select set_config('t.a8', pg_temp.err_of($$select private.platform_set_member('17171717-1717-1717-1717-171717171717', 'platform_owner')$$), true);
select pg_temp.login(:'carol');
select set_config('t.a9', pg_temp.err_of($$select private.platform_audit('denied.platform.workspaces.list', 'route', null, null, 'r', '{"bucket":"x","count":50}', 'req', 'alice:denied:1')$$), true);
reset role;
-- 1-3
select is(current_setting('t.a1'), '42501:platform_forbidden', 'non-platform user: 42501 (workspaces)');
select is(current_setting('t.a2'), '42501:platform_forbidden', 'non-platform user: 42501 (jobs)');
select is(left(current_setting('t.a3'), 5), '42501', 'a non-platform user cannot write a platform audit row');
-- 4-6 denied attempts by non-members are audited, coalesced by key
select is(current_setting('t.a4') || ',' || current_setting('t.a5'), 'ok,ok', 'denied.platform.* audit rows are accepted from non-members');
select is((select count(*)::int || ':' || max(data ->> 'count') from public.platform_audit_log where data ->> 'bucket' = :'alice' || ':denied.platform.workspaces.list:alice:denied:1'),
  '1:2', 'a repeated denied attempt bumps data.count on one row (bucket is actor:action:key)');
select is(current_setting('t.a9') || ',' || (select count(*)::int || ':' || max(data ->> 'count') from public.platform_audit_log where data ->> 'bucket' = :'alice' || ':denied.platform.workspaces.list:alice:denied:1'),
  'ok,1:2', 'another actor using the same coalesce key (and a forged bucket/count) cannot touch the first actor''s bucket');
select is(left(current_setting('t.a6'), 5), '22023', 'a denied.platform.* row without a coalesce key is refused');
-- 7-8
select is(left(current_setting('t.a7'), 5), '42501', 'non-platform user cannot suspend');
select is(left(current_setting('t.a8'), 5), '42501', 'non-platform user cannot set a platform member');

-- ---------------------------------------------------------------------------
-- B. vera: platform_viewer
-- ---------------------------------------------------------------------------
set local role wb_app;
select pg_temp.login(:'vera');
select set_config('t.b1', (select count(*) from private.platform_workspaces(null, null, null, 50))::text, true);
select set_config('t.b2', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'suspended', 'r', null)$$, :'globex')), true);
select set_config('t.b3', (select count(*) from public.audit_log)::text, true);
select set_config('t.b4', pg_temp.err_of(format($$select private.platform_grant_access(%L, 'reading the workspace', null, 60, false)$$, :'globex')), true);
select set_config('t.b5', pg_temp.err_of($$select private.platform_audit('platform.test', 'test', null, null, 'viewer note', '{}', 'req', null)$$), true);
select set_config('t.b6', pg_temp.err_of($$select * from private.platform_members_list(null)$$), true);
select set_config('t.b7', pg_temp.err_of($$select * from private.platform_user_lookup('carol@example.com')$$), true);
select set_config('t.b8', (select count(*) from private.platform_audit_list(null, null, null, null, 50))::text, true);
select set_config('t.b9', (select count(*) from private.platform_access_grants_list(null, null, null, 50, null))::text, true);
select set_config('t.b10', pg_temp.err_of(format($$select private.platform_workspace_detail(%L)$$, :'globex')), true);
reset role;
-- 9-18
select ok(current_setting('t.b1')::int >= 2, 'viewer lists workspaces');
select is(left(current_setting('t.b2'), 5), '42501', 'viewer cannot suspend');
select is(current_setting('t.b3'), '0', 'viewer sees zero workspace audit rows (no membership, no grant)');
select is(left(current_setting('t.b4'), 5), '42501', 'viewer cannot request break-glass');
select is(current_setting('t.b5'), 'ok', 'a platform member (even a viewer) may write a platform audit row');
select is(current_setting('t.b6'), 'ok', 'a viewer may list platform members');
select is(left(current_setting('t.b7'), 5), '42501', 'user lookup needs the owner');
select ok(current_setting('t.b8')::int >= 1, 'a viewer reads the platform audit');
select ok(current_setting('t.b9')::int >= 1, 'a viewer lists access grants');
select is(current_setting('t.b10'), 'ok', 'a viewer reads the workspace detail');

-- ---------------------------------------------------------------------------
-- C. quinn: platform_admin (not owner)
-- ---------------------------------------------------------------------------
set local role wb_app;
select pg_temp.login(:'quinn');
select set_config('t.c1', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'deleting', 'r', now() + interval '1 day')$$, :'globex')), true);
select set_config('t.c2', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'suspended', 'maintenance window', null)$$, :'globex')), true);
reset role;
select set_config('t.c3b', (select status || '|' || status_reason || '|' || status_changed_by::text || '|' || (status_changed_at is not null)::text
                            from public.workspaces where id = :'globex'), true);
set local role wb_app;
select pg_temp.login(:'quinn');
select set_config('t.c4', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'active', 'done', null)$$, :'globex')), true);
select set_config('t.c5', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'deleting', 'r', now() + interval '1 day')$$, :'globex')), true);
select set_config('t.c6', pg_temp.err_of($$select private.platform_set_member('19191919-1919-1919-1919-191919191919', 'platform_admin')$$), true);
select set_config('t.c7', pg_temp.err_of($$select private.platform_remove_member('19191919-1919-1919-1919-191919191919')$$), true);
-- the workspace-side row: quinn is a Globex member, so the helper also writes platform.<action> to audit_log
select set_config('t.c8', private.platform_audit('test.both', 'test', 'x', :'globex', 'admin note', '{"a":1}', 'req-both')::text, true);
select set_config('t.c9', private.platform_audit('test.platform_only', 'test', 'x', :'globex', 'admin note', '{}', 'req-po', null, false)::text, true);
select set_config('t.c10', (select string_agg(action || '/' || actor_id::text || '/' || (data ->> 'a'), ',' order by action) from public.audit_log
                            where workspace_id = :'globex' and action like 'platform.%'), true);
select set_config('t.c11', private.platform_audit('platform.member.set', 'platform_member', 'x', :'ws_a', 'admin note', '{}', 'req-nm')::text, true);
reset role;
-- 19-23
select is(left(current_setting('t.c1'), 5), '42501', 'admin cannot delete (owner only)');
select is(current_setting('t.c2'), 'ok', 'admin may suspend');
select is(current_setting('t.c3b'), 'suspended|maintenance window|' || :'quinn' || '|true', 'suspend records reason, actor and time');
select is(current_setting('t.c4'), 'ok', 'admin may resume');
select is(left(current_setting('t.c5'), 5), '42501', 'admin cannot delete an active workspace either (owner only, checked first)');
-- 24-25
select is(left(current_setting('t.c6'), 5) || ',' || left(current_setting('t.c7'), 5), '42501,42501', 'admin cannot manage platform members');
select is(current_setting('t.c10'), 'platform.test.both/' || :'quinn' || '/1',
  'a workspace member''s platform action also writes platform.<action> to the workspace audit_log (not with p_workspace_row false)');
-- 26
select is((select count(*)::int from public.audit_log where workspace_id = :'ws_a' and action like 'platform.%'), 0, 'no workspace audit row when the caller is not a member of the workspace (silently skipped)');
select is((select string_agg(action, ',' order by action) from public.platform_audit_log
           where request_id in ('req-both', 'req-po', 'req-nm')), 'platform.member.set,test.both,test.platform_only',
  'the platform audit rows keep the caller''s action names');
select is((select actor_id::text || '/' || actor_email || '/' || workspace_slug from public.platform_audit_log where request_id = 'req-both'),
  :'quinn' || '/quinn@example.com/globex-test', 'the platform audit row snapshots actor email and workspace slug');

-- ---------------------------------------------------------------------------
-- D. worker and queue claims
-- ---------------------------------------------------------------------------
set local role wb_app;
select set_config('request.jwt.claims', '{}', true);
select set_config('t.d1', coalesce(private.platform_role(), 'null'), true);
select set_config('t.d2', concat_ws(',',
  left(pg_temp.err_of($$select * from private.platform_workspaces(null, null, null, 5)$$), 5),
  left(pg_temp.err_of(format($$select private.platform_workspace_detail(%L)$$, :'globex')), 5),
  left(pg_temp.err_of($$select * from private.platform_jobs(null, null, null, null, null, 5)$$), 5),
  left(pg_temp.err_of($$select * from private.platform_queue_stats(100)$$), 5),
  left(pg_temp.err_of($$select * from private.platform_cron_status()$$), 5),
  left(pg_temp.err_of($$select * from private.platform_system_counts()$$), 5),
  left(pg_temp.err_of($$select * from private.platform_dlq('wb_dlq', null, null, 5)$$), 5),
  left(pg_temp.err_of($$select * from private.platform_members_list(null)$$), 5),
  left(pg_temp.err_of($$select * from private.platform_user_lookup('a@b.c')$$), 5),
  left(pg_temp.err_of($$select * from private.platform_audit_list(null, null, null, null, 5)$$), 5),
  left(pg_temp.err_of($$select * from private.platform_access_grants_list(null, null, null, 5, null)$$), 5)), true);
select set_config('request.jwt.claims', format('{"role":"wb_worker","workspace_id":"%s"}', :'globex'), true);
select set_config('t.d3', concat_ws(',',
  left(pg_temp.err_of($$select * from private.platform_workspaces(null, null, null, 5)$$), 5),
  left(pg_temp.err_of(format($$select private.platform_workspace_detail(%L)$$, :'globex')), 5),
  left(pg_temp.err_of($$select * from private.platform_jobs(null, null, null, null, null, 5)$$), 5),
  left(pg_temp.err_of($$select * from private.platform_queue_stats(100)$$), 5),
  left(pg_temp.err_of($$select * from private.platform_cron_status()$$), 5),
  left(pg_temp.err_of($$select * from private.platform_system_counts()$$), 5),
  left(pg_temp.err_of($$select * from private.platform_dlq('inflow_dlq', null, null, 5)$$), 5)), true);
select set_config('t.d4', left(pg_temp.err_of($$select private.platform_audit('platform.workspace.purged', 'workspace', null, null, null, '{}', 'req', null)$$), 5), true);
select set_config('t.d5', left(pg_temp.err_of(format($$select private.platform_audit('platform.something.else', 'workspace', null, %L, null, '{}', 'req', null)$$, :'globex')), 5), true);
select set_config('t.d6', left(pg_temp.err_of(format($$select private.platform_audit('platform.workspace.purged', 'workspace', null, %L, null, '{}', 'req', null)$$, :'globex')), 5), true);
select set_config('t.d7', left(pg_temp.err_of(format($$select private.platform_audit('platform.workspace.purged', 'workspace', null, %L, null, '{}', 'req', null)$$, :'ws_a')), 5), true);
reset role;
-- 29-35
select is(current_setting('t.d1'), 'null', 'no platform role without auth.uid()');
select is(current_setting('t.d2'), repeat('42501,', 10) || '42501', 'every platform read helper refuses {} claims (withQueue)');
select is(current_setting('t.d3'), repeat('42501,', 6) || '42501', 'every platform read helper refuses worker claims');
select is(current_setting('t.d4'), '42501', 'a system action without a workspace is refused under worker claims');
select is(current_setting('t.d5'), '42501', 'a worker may not write an action outside the named system actions');
select is(current_setting('t.d6'), '42501', 'the named system actions need the wb_service session as well (postgres here)');
select is(current_setting('t.d7'), '42501', 'the system action for another workspace is refused');
select is(pg_temp.scrape_rows_as_service('{}')::int > 0, true, 'platform_scrape_stats: the wb_service session with empty claims gets rows (the break-glass count at least)');
select is(pg_temp.scrape_rows_as_service('{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}'), '0', 'platform_scrape_stats: wb_service with user claims gets no rows');
select is(pg_temp.scrape_rows_as_service('{"role":"wb_worker","workspace_id":"bbbbbbbb-0000-0000-0000-000000000001"}'), '0', 'platform_scrape_stats: wb_service with worker claims gets no rows');
select ok(has_function_privilege('wb_app', 'private.platform_scrape_stats()', 'execute')
      and not has_function_privilege('anon', 'private.platform_scrape_stats()', 'execute')
      and not has_function_privilege('authenticated', 'private.platform_scrape_stats()', 'execute')
      and (select count(*) from private.platform_scrape_stats()) = 0,
  'platform_scrape_stats: only wb_app may execute, and any session that is not a wb_service login (postgres here) gets no rows');

-- ---------------------------------------------------------------------------
-- E. owner: pat. Lifecycle transitions
-- ---------------------------------------------------------------------------
set local role wb_app;
select pg_temp.login(:'pat');
select set_config('t.e1', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'deleting', 'r', now() + interval '1 day')$$, :'globex')), true);
select set_config('t.e2', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'suspended', 'maintenance window', null)$$, :'globex')), true);
select set_config('t.e3', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'deleting', 'closing the account', now() - interval '1 day')$$, :'globex')), true);
select set_config('t.e4', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'deleting', 'closing the account', now() + interval '3 days')$$, :'globex')), true);
select set_config('t.e4b', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'active', 'closing the account', null)$$, :'globex')), true);
select set_config('t.e5', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'suspended', 'restore it', null)$$, :'globex')), true);
select set_config('t.e6', pg_temp.err_of('select private.platform_set_workspace_status(''00000000-0000-7000-8000-000000000000'', ''suspended'', ''r'', null)'), true);
select set_config('t.e7', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'bogus', 'r', null)$$, :'ws_a')), true);
select set_config('t.e8', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'active', 'all clear', null)$$, :'globex')), true);
reset role;
select is(current_setting('t.e1'), 'PT409:invalid_workspace_transition', 'owner: active -> deleting is not a transition (suspend first)');
select is(current_setting('t.e2'), 'ok', 'owner: active -> suspended');
select is(left(current_setting('t.e3'), 5), '22023', 'deleting needs a purge_after in the future');
select is(current_setting('t.e4'), 'ok', 'owner: suspended -> deleting with purge_after');
select is(current_setting('t.e4b'), 'PT409:invalid_workspace_transition', 'owner: deleting -> active is not a transition (restore goes to suspended)');
select is(current_setting('t.e5'), 'ok', 'owner: deleting -> suspended (restore) before purge_after');
select is(current_setting('t.e6'), 'PT404:not_found', 'unknown workspace: PT404 not_found');
select is(left(current_setting('t.e7'), 5), '22023', 'unknown status: 22023');
select is(current_setting('t.e8'), 'ok', 'owner: suspended -> active');
select is((select status || ',' || (purge_after is null)::text || ',' || coalesce(status_reason, 'null') from public.workspaces where id = :'globex'),
  'active,true,null', 'after the restore and the resume purge_after and the reason are cleared');
update public.workspaces set status = 'deleting', purge_after = now() - interval '1 hour' where id = :'globex';
set local role wb_app;
select pg_temp.login(:'pat');
select set_config('t.e9', pg_temp.err_of(format($$select private.platform_set_workspace_status(%L, 'suspended', 'too late to restore', null)$$, :'globex')), true);
reset role;
select is(current_setting('t.e9'), 'PT409:purge_started', 'a restore after purge_after is refused: purge_started');
update public.workspaces set status = 'active', purge_after = null where id = :'globex';

-- ---------------------------------------------------------------------------
-- F. members (owner only), roles and the revoke of live grants
-- ---------------------------------------------------------------------------
set local role wb_app;
select pg_temp.login(:'pat');
select set_config('t.f1', pg_temp.err_of(format($$select private.platform_set_member(%L, 'platform_admin')$$, :'vera')), true);
select set_config('t.f2', pg_temp.err_of($$select private.platform_set_member('00000000-0000-7000-8000-000000000000', 'platform_admin')$$), true);
select set_config('t.f3', left(pg_temp.err_of(format($$select private.platform_set_member(%L, 'platform_boss')$$, :'vera')), 5), true);
select set_config('t.f4', pg_temp.err_of(format($$select private.platform_set_member(%L, 'platform_admin')$$, :'pat')), true);
select set_config('t.f5', pg_temp.err_of(format($$select private.platform_remove_member(%L)$$, :'pat')), true);
select set_config('t.f6', pg_temp.err_of(format($$select private.platform_set_member(%L, 'platform_viewer')$$, :'quinn')), true);
select set_config('t.f7', (select count(*) from private.platform_members_list(null))::text, true);
select set_config('t.f8', (select dto ->> 'email' || '/' || (dto ->> 'role') from private.platform_members_list(:'vera') ), true);
select set_config('t.f9', (select count(*) from private.platform_user_lookup('CAROL@example.com'))::text || ','
                       || (select count(*) from private.platform_user_lookup('car'))::text, true);
select set_config('t.f10', (select (dto ->> 'workspaceCount') || '/' || coalesce(dto ->> 'platformRole', 'null') from private.platform_user_lookup('quinn@example.com')), true);
reset role;
select is(current_setting('t.f1'), 'ok', 'owner: set a member role');
select is(current_setting('t.f2'), 'PT404:not_found', 'set_member: no such profile is PT404 not_found');
select is(current_setting('t.f3'), '22023', 'set_member: an unknown role is 22023');
select is(current_setting('t.f4'), 'PT409:last_platform_owner', 'the last owner cannot demote itself');
select is(current_setting('t.f5'), 'PT409:last_platform_owner', 'the last owner cannot be removed');
select is(current_setting('t.f6'), 'ok', 'owner: demote quinn to viewer');
select is((select role from public.platform_members where user_id = :'vera'), 'platform_admin', 'vera is now an admin');
select is((select revoke_reason || '/' || revoked_by::text from public.platform_access_grants where id = '0190aaaa-0000-7000-8000-0000000000a1'),
  'platform_role_changed/' || :'pat', 'demoting to viewer revoked the live grants in the same transaction');
select ok(current_setting('t.f7')::int >= 3, 'platform_members_list lists the members');
select is(current_setting('t.f8'), 'vera@example.com/platform_admin', 'platform_members_list can filter one member');
select is(current_setting('t.f9'), '1,0', 'user lookup is exact-email only (case-insensitive)');
select is(current_setting('t.f10'), '1/platform_viewer', 'user lookup returns the workspace count and the platform role');

-- set_member applies the lookup's account filter: unverified accounts are PT404 not_found (the 'banned' and 'deleted' names are historical)
reset role;
insert into identity.users (id, email, email_verified, name) values
  ('5a000000-0000-4000-8000-000000000001', 'unconfirmed@example.com', false, 'unconfirmed'),
  ('5a000000-0000-4000-8000-000000000002', 'banned@example.com', false, 'banned'),
  ('5a000000-0000-4000-8000-000000000003', 'deleted@example.com', false, 'deleted');
set local role wb_app;
select pg_temp.login(:'pat');
select set_config('t.s2a', pg_temp.err_of($$select * from private.platform_set_member('5a000000-0000-4000-8000-000000000001', 'platform_viewer')$$), true);
select set_config('t.s2b', pg_temp.err_of($$select * from private.platform_set_member('5a000000-0000-4000-8000-000000000002', 'platform_viewer')$$), true);
select set_config('t.s2c', pg_temp.err_of($$select * from private.platform_set_member('5a000000-0000-4000-8000-000000000003', 'platform_viewer')$$), true);
select set_config('t.s2d', (select count(*)::text from private.platform_user_lookup('unconfirmed@example.com'))
  || (select count(*)::text from private.platform_user_lookup('banned@example.com'))
  || (select count(*)::text from private.platform_user_lookup('deleted@example.com')), true);
reset role;
select is(current_setting('t.s2a'), 'PT404:not_found', 'set_member: an unconfirmed account is not_found');
select is(current_setting('t.s2b'), 'PT404:not_found', 'set_member: a banned account is not_found');
select is(current_setting('t.s2c'), 'PT404:not_found', 'set_member: a deleted account is not_found');
select is(current_setting('t.s2d'), '000', 'the lookup shows none of the three either');

-- an EXISTING member whose account went bad can still be demoted; a banned non-member still cannot be granted
reset role;
insert into public.platform_members (user_id, role) values ('5a000000-0000-4000-8000-000000000002', 'platform_admin');
set local role wb_app;
select pg_temp.login(:'pat');
select set_config('t.s2e', pg_temp.err_of($$select * from private.platform_set_member('5a000000-0000-4000-8000-000000000002', 'platform_viewer')$$), true);
reset role;
select is(current_setting('t.s2e') || ',' || (select role from public.platform_members where user_id = '5a000000-0000-4000-8000-000000000002'),
  'ok,platform_viewer', 'set_member: a banned existing admin is demoted to viewer');
delete from public.platform_members where user_id = '5a000000-0000-4000-8000-000000000002';
set local role wb_app;
select pg_temp.login(:'pat');
select set_config('t.s2f', pg_temp.err_of($$select * from private.platform_set_member('5a000000-0000-4000-8000-000000000002', 'platform_viewer')$$), true);
reset role;
select is(current_setting('t.s2f'), 'PT404:not_found', 'set_member: a banned non-member still cannot be granted');

-- remove: quinn comes back as admin with a live grant; removing the member revokes it
update public.platform_members set role = 'platform_admin' where user_id = :'quinn';
insert into public.platform_access_grants (workspace_id, id, user_id, reason, created_at, expires_at)
values (:'ws_a', '0190aaaa-0000-7000-8000-0000000000a2', :'quinn', 'second fixture grant here', now(), now() + interval '1 hour');
set local role wb_app;
select pg_temp.login(:'pat');
select set_config('t.f11', pg_temp.err_of(format($$select private.platform_remove_member(%L)$$, :'quinn')), true);
reset role;
select is(current_setting('t.f11'), 'ok', 'owner: remove a member');
select is((select (select count(*) from public.platform_members where user_id = :'quinn')::text || ',' || revoke_reason
           from public.platform_access_grants where id = '0190aaaa-0000-7000-8000-0000000000a2'), '0,platform_role_changed',
  'removing a member revokes the live grants');
insert into public.platform_members (user_id, role) values (:'quinn', 'platform_admin');

-- ---------------------------------------------------------------------------
-- G. grants: platform_grant_access
-- ---------------------------------------------------------------------------
insert into public.workspaces (id, name, slug, key, owner_id, status, purge_after, status_changed_at)
values ('cccccccc-0000-0000-0000-0000000000a1', 'Deleting one', 'deleting-one', 'deleting_one', :'alice', 'deleting', now() + interval '1 day', now());
set local role wb_app;
select pg_temp.login(:'quinn');
select set_config('t.g1', private.platform_grant_access(:'ws_a', 'reading the workspace', 'TICKET-1', 60)::text, true);
select set_config('t.g2', pg_temp.err_of(format($$select private.platform_grant_access(%L, 'reading it a second time', null, 60)$$, :'ws_a')), true);
select set_config('t.g3', left(pg_temp.err_of(format($$select private.platform_grant_access(%L, 'reading the workspace', null, 5)$$, :'globex')), 5), true);
select set_config('t.g4', left(pg_temp.err_of(format($$select private.platform_grant_access(%L, 'reading the workspace', null, 300)$$, :'globex')), 5), true);
select set_config('t.g5', pg_temp.err_of($$select private.platform_grant_access('00000000-0000-7000-8000-000000000000', 'reading the workspace', null, 60)$$), true);
select set_config('t.g6', pg_temp.err_of($$select private.platform_grant_access('cccccccc-0000-0000-0000-0000000000a1', 'reading the workspace', null, 60)$$), true);
select set_config('t.g8', left(pg_temp.err_of(format($$select private.platform_grant_access(%L, 'short', null, 60)$$, :'globex')), 5), true);
select set_config('t.g7', private.platform_grant_access(:'globex', 'reading with hidden columns', null, 120, true)::text, true);
reset role;
select is(current_setting('t.g2'), 'PT409:grant_active', 'a second live grant for the same admin and workspace: PT409 grant_active');
select is(current_setting('t.g3') || ',' || current_setting('t.g4'), '22023,22023', 'a grant lasts 15 to 240 minutes');
select is(current_setting('t.g5'), 'PT404:not_found', 'grant on an unknown workspace: PT404');
select is(current_setting('t.g6'), 'PT409:workspace_deleting', 'no grant on a deleting workspace');
select is(current_setting('t.g8'), '23514', 'the reason needs 10 characters (check constraint)');
select is((select user_id::text || '/' || scope || '/' || ticket || '/' || include_hidden || '/'
                 || (expires_at - created_at = interval '60 minutes')::text || '/' || (include_hidden_requested_at is null)::text
           from public.platform_access_grants where id = current_setting('t.g1')::uuid),
  :'quinn' || '/read/TICKET-1/none/true/true', 'the grant is for auth.uid(), read scope, no hidden flag by default');
select is((select include_hidden || '/' || (include_hidden_requested_at is not null)::text
           from public.platform_access_grants where id = current_setting('t.g7')::uuid), 'pending/true',
  'requesting hidden columns at creation starts the grant at pending');

-- the workspace side sees the grants of its own workspace (holder email included); strangers do not
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.h1', (select count(*) filter (where dto ->> 'state' = 'active') || '/' || min(dto ->> 'userEmail') filter (where dto ->> 'state' = 'active') from private.workspace_platform_access(:'ws_a', null, 50, null)), true);
select set_config('t.h2', pg_temp.err_of(format($$select * from private.workspace_platform_access(%L, null, 50, null)$$, :'globex')), true);
reset role;
select is(current_setting('t.h1'), '1/quinn@example.com', 'a workspace member lists the platform access grants of the workspace (holder email included)');
select is(left(current_setting('t.h2'), 5), '42501', 'a non-member cannot list the grants of another workspace');

-- ---------------------------------------------------------------------------
-- G. profiles.email is user-writable and never trusted: snapshots, lists and lookups use identity.users.email
-- ---------------------------------------------------------------------------
update public.profiles set email = 'pat@example.com' where id = :'vera';   -- vera claims pat's address on her profile
update public.profiles set email = 'vera@example.com' where id = :'carol';
set local role wb_app;
select pg_temp.login(:'vera');
select set_config('t.s1', (select private.platform_audit('test.spoof', 'workspace', null, null, null, '{}', 'req-spoof', null, false))::text, true);
select pg_temp.login(:'pat');
select set_config('t.s2', (select count(*) || '/' || min(dto ->> 'userId') from private.platform_user_lookup('pat@example.com')), true);
select set_config('t.s3', (select count(*)::text from private.platform_user_lookup('carol@example.com')), true);
select set_config('t.s4', (select dto ->> 'email' from private.platform_members_list(:'vera')), true);
select set_config('t.s5', (select dto ->> 'userId' from private.platform_user_lookup('vera@example.com')), true);
reset role;
select is((select actor_email from public.platform_audit_log where request_id = 'req-spoof'), 'vera@example.com',
  'the audit snapshot copies identity.users.email, not the profile email vera set to pat''s address');
select is(current_setting('t.s2'), '1/' || :'pat', 'lookup by pat''s address finds pat, not vera who wrote it on her profile');
select is(current_setting('t.s3'), '1', 'lookup by carol''s real auth address still finds carol despite her profile email');
select is(current_setting('t.s4'), 'vera@example.com', 'the members list shows identity.users.email, not the profile email');
select is(current_setting('t.s5'), :'vera', 'lookup by vera''s address finds vera (identity), not carol who wrote it on her profile');
-- unverified accounts are not found (identity.users has no banned or deleted state)
update identity.users set email_verified = false where id = :'carol';
set local role wb_app;
select pg_temp.login(:'pat');
select set_config('t.s6', (select count(*)::text from private.platform_user_lookup('carol@example.com')), true);
reset role;
select is(current_setting('t.s6'), '0', 'an unconfirmed account is not found by lookup');

-- owner email: identity.users.email is shown and searched, a spoofed profile email is neither
insert into public.workspaces (id, name, slug, key, owner_id) values ('cccccccc-0000-0000-0000-000000000009', 'Spoof Co', 'spoof-co', 'spoof_co', :'vera');
update public.profiles set email = 'spoof@example.org' where id = :'vera';
set local role wb_app;
select pg_temp.login(:'pat');
select set_config('t.o1', (select count(*)::text from private.platform_workspaces('spoof@example.org', null, null, 50)), true);
select set_config('t.o2', (select count(*) || '/' || min(owner_email) from private.platform_workspaces('VERA@example.com', null, null, 50)), true);
select set_config('t.o3', (select owner_email from private.platform_workspaces('spoof-co', null, null, 50)), true);
reset role;
select is(current_setting('t.o1'), '0', 'a platform viewer''s email search does not find the profile email a user set');
select is(current_setting('t.o2'), '1/vera@example.com', 'the email search finds the workspace by the real auth email, case-insensitively');
select is(current_setting('t.o3'), 'vera@example.com', 'the workspace list shows the auth email as owner_email, not the profile email');

-- ---------------------------------------------------------------------------
-- H. 0005 policies altered in 0030: normal sessions unchanged, a wb_platform claim gets no member/owner path
-- ---------------------------------------------------------------------------
create function pg_temp.login_platform(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated', 'wb_platform', 'true')::text, true);
$$;
update public.workspaces set allowed_email_domains = '{example.com}' where id = :'globex';
set local role wb_app;
select pg_temp.login(:'quinn');
select set_config('t.p1', pg_temp.err_of($$insert into public.workspaces (id, name, slug, key, owner_id) values ('cccccccc-0000-0000-0000-00000000000a', 'Quinn Co', 'quinn-co', 'quinn_co', '18181818-1818-1818-1818-181818181818')$$), true);
select set_config('t.p2', pg_temp.err_of($$insert into public.workspace_members (workspace_id, user_id, role) values ('cccccccc-0000-0000-0000-00000000000a', '18181818-1818-1818-1818-181818181818', 'owner')$$), true);
select set_config('t.p3', (select count(*)::text from public.workspaces where id = 'cccccccc-0000-0000-0000-00000000000a'), true);
select set_config('t.p4', pg_temp.err_of(format($$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'member')$$, :'globex', :'vera')), true);
reset role;
-- the same user with the platform claim, without the membership (so only the owner path could show the row)
delete from public.workspace_members where workspace_id = 'cccccccc-0000-0000-0000-00000000000a';
set local role wb_app;
select pg_temp.login_platform(:'quinn');
select set_config('t.p5', (select count(*)::text from public.workspaces where owner_id = '18181818-1818-1818-1818-181818181818'), true);
select set_config('t.p6', left(pg_temp.err_of($$insert into public.workspace_members (workspace_id, user_id, role) values ('cccccccc-0000-0000-0000-00000000000a', '18181818-1818-1818-1818-181818181818', 'owner')$$), 5), true);
select pg_temp.login_platform(:'pat');
select set_config('t.p7', left(pg_temp.err_of(format($$insert into public.workspace_members (workspace_id, user_id, role) values (%L, %L, 'member')$$, :'globex', :'pat')), 5), true);
reset role;
select is(current_setting('t.p1') || ',' || current_setting('t.p2') || ',' || current_setting('t.p3'), 'ok,ok,1',
  'a normal session still creates a workspace, bootstraps its owner membership and reads it back');
select is(current_setting('t.p4'), 'ok', 'a normal session still joins a workspace through an allowed email domain');
select is(current_setting('t.p5'), '0', 'workspaces_owner_read: a wb_platform session cannot read its own workspace through the owner path');
select is(current_setting('t.p6'), '42501', 'members_bootstrap_owner: a wb_platform session cannot insert its owner membership');
select is(current_setting('t.p7'), '42501', 'members_join: a wb_platform session cannot join a workspace through an allowed domain');
select is((select count(*)::int from public.workspace_members where workspace_id = 'cccccccc-0000-0000-0000-00000000000a' or (user_id = :'pat' and workspace_id = :'globex')), 0,
  'no membership row was created for the platform sessions');

select * from finish();
rollback;
