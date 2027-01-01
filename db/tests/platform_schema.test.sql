-- @feature platform-admin
-- @description platform tables, lifecycle columns, helpers, queue, cron tick and grants (02 §12.1)
-- Run with: node scripts/db.mjs test platform_schema.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
-- plain Postgres has no Supabase roles: service_role is a Supabase role; give it the grants Supabase's default privileges would
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
end $$;
grant usage on schema public to service_role;
grant select, insert, update, delete on public.workspaces to service_role;
select plan(64);

\set alice  '11111111-1111-1111-1111-111111111111'
\set pat    '17171717-1717-1717-1717-171717171717'
\set quinn  '18181818-1818-1818-1818-181818181818'
\set vera   '19191919-1919-1919-1919-191919191919'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set purgeme 'cccccccc-0000-0000-0000-0000000000a1'
\set purgelater 'cccccccc-0000-0000-0000-0000000000a2'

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

-- 'ok' or the error message
create function pg_temp.msg_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlerrm;
end $$;
create function pg_temp.rows_of(p_sql text) returns int language plpgsql as $$
declare n int;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end $$;
-- a statement as the wb_service login with worker claims for p_ws (a second connection, rolled back); 'ok:<result>' or '<sqlstate>:<message>'
create function pg_temp.as_worker(p_ws uuid, p_sql text) returns text language plpgsql as $$
begin
  return 'ok:' || (select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
       %s$q$, p_ws, p_sql)) as t(r text));
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

-- Fixtures (as postgres): pat, quinn and vera are not in seed.sql until Track X1 Task 3 adds them.
insert into identity.users (id, email, email_verified, name)
select t.id, t.name || '@example.com', true, t.name
from (values (:'pat'::uuid, 'pat'), (:'quinn'::uuid, 'quinn'), (:'vera'::uuid, 'vera')) as t(id, name)
on conflict (id) do nothing;
insert into public.platform_members (user_id, role)
values (:'pat', 'platform_owner'), (:'quinn', 'platform_admin'), (:'vera', 'platform_viewer')
on conflict (user_id) do update set role = excluded.role;

-- 1-5 tables
select has_table('public', 'platform_members', 'platform_members exists');
select has_table('public', 'platform_audit_log', 'platform_audit_log exists');
select has_table('public', 'platform_ticks', 'platform_ticks exists');
select has_table('public', 'platform_access_grants', 'platform_access_grants exists');
select has_table('public', 'workspace_db_role_health', 'workspace_db_role_health exists');

-- 6-8 lifecycle columns
select col_default_is('public', 'workspaces', 'status', 'active', 'workspaces.status defaults to active');
select throws_ok($$update public.workspaces set purge_after = now() where status = 'active'$$, '23514', null,
  'purge_after only while deleting');
select throws_ok($$update public.workspaces set status = 'deleting' where slug = 'globex-test'$$, '23514', null,
  'deleting needs purge_after');

-- 9-14 platform audit is append-only (a row is inserted first: the row triggers fire per row)
insert into public.platform_audit_log (actor_id, action, target_type, request_id) values (:'pat', 'test.row', 'test', 'r1');
insert into public.platform_audit_log (action, target_type, request_id, data)
values ('test.bucket', 'test', 'r2', '{"bucket":"b1","count":1}');
select throws_ok($$update public.platform_audit_log set action = 'x'$$, 'P0001', null, 'platform audit is append-only (update)');
select throws_ok($$delete from public.platform_audit_log$$, 'P0001', null, 'platform audit is append-only (delete)');
select throws_ok($$truncate public.platform_audit_log$$, 'P0001', null, 'platform audit is append-only (truncate)');
select throws_ok($$truncate public.platform_members$$, 'P0001', null, 'platform members cannot be truncated (zero owners without a row trigger)');
select lives_ok($$update public.platform_audit_log set data = jsonb_set(data, '{count}', '2') where data ->> 'bucket' = 'b1'$$,
  'a coalesced row may raise data.count');
select throws_ok($$update public.platform_audit_log set action = 'y' where data ->> 'bucket' = 'b1'$$, 'P0001', null,
  'a coalesced row may change nothing else');
select throws_ok($$update public.platform_audit_log set data = jsonb_set(data, '{count}', '1') where data ->> 'bucket' = 'b1'$$,
  'P0001', null, 'a coalesced row may not lower data.count');

-- 15-16 no direct access: not for wb_app, anon or authenticated, on any of the three global tables
select is((select count(*)::int
           from unnest(array['anon', 'authenticated', 'wb_app']) r,
                unnest(array['public.platform_members', 'public.platform_audit_log', 'public.platform_ticks']) t,
                unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) p
           where has_table_privilege(r, t, p)), 0,
  'anon, authenticated and wb_app hold no privilege on the three global platform tables');
select is((select count(*)::int from pg_class c
           where c.oid in ('public.platform_members'::regclass, 'public.platform_audit_log'::regclass, 'public.platform_ticks'::regclass)
             and c.relrowsecurity
             and not exists (select 1 from pg_policy p where p.polrelid = c.oid)), 3,
  'RLS is on for the three global tables, with no policy');

-- 17-20 helpers: security definer, not for clients, granted to wb_app (except the two internal ones)
select ok(not has_function_privilege('authenticated', 'private.platform_workspaces(text,text,text,integer)', 'execute')
      and not has_function_privilege('anon', 'private.platform_workspaces(text,text,text,integer)', 'execute'),
  'clients cannot call platform helpers');
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'private' and p.proname like 'platform\_%' and not p.prosecdef), 0, 'every platform helper is security definer');
select is((select count(*)::int from unnest(array[
    'private.platform_role()', 'private.platform_rank(text)', 'private.platform_assert(text)',
    'private.platform_audit(text,text,text,uuid,text,jsonb,text,text,boolean)',
    'private.platform_workspaces(text,text,text,integer)', 'private.platform_workspace_detail(uuid)',
    'private.platform_jobs(uuid,text,text,text,text,integer)', 'private.platform_queue_stats(integer)',
    'private.platform_cron_status()',
    'private.platform_system_counts()', 'private.platform_scrape_stats()',
    'private.platform_dlq(text,uuid,uuid,integer)',
    'private.platform_queue_workspaces(text,integer)', 'private.platform_job_targets(uuid[])',
    'private.platform_dlq_message(text,uuid,boolean)', 'private.platform_dlq_archive(text,uuid,text)',
    'private.platform_set_workspace_status(uuid,text,text,timestamptz)',
    'private.platform_member_prepare(uuid)', 'private.platform_set_member(uuid,text)', 'private.platform_remove_member(uuid)',
    'private.platform_grant_access(uuid,text,text,integer,boolean)', 'private.platform_request_hidden(uuid,uuid)',
    'private.platform_decide_hidden(uuid,uuid,text,text,text)', 'private.platform_revoke_access(uuid,uuid,text,text)',
    'private.platform_grant_expiry_process(uuid,uuid)',
    'private.break_glass_grant(uuid)', 'private.platform_purge_batch(uuid,regclass,integer)',
    'private.platform_purge_workspace(uuid)', 'private.platform_members_list(uuid)',
    'private.platform_user_lookup(text)', 'private.platform_audit_list(text,text,text,text,integer,timestamp with time zone)',
    'private.platform_access_grants_list(text,text,text,integer,uuid)',
    'private.workspace_platform_access(uuid,text,integer,uuid)',
    'private.platform_outbox_backlog(text,integer)', 'private.platform_workspace_usage(uuid)'
  ]) s where to_regprocedure(s) is not null and has_function_privilege('wb_app', to_regprocedure(s), 'execute')), 35,
  'all 35 platform helpers exist and wb_app may execute them');
select ok(not has_function_privilege('wb_app', 'private.platform_audit_insert(uuid,text,text,text,uuid,text,jsonb,text,text)', 'execute'),
  'the internal audit writer is not executable by wb_app');
select ok(to_regprocedure('private.platform_lock_owners()') is not null
      and not has_function_privilege('wb_app', 'private.platform_lock_owners()', 'execute'),
  'the owner-lock helper exists and is not executable by wb_app');

-- 21 rank matrix (the TypeScript PLATFORM_PERMISSION_MIN_ROLE maps each permission to one of these three minimum roles)
select pg_temp.login(:'pat');
select set_config('t.rank_pat', concat_ws(',', private.platform_rank('platform_viewer'), private.platform_rank('platform_admin'),
  private.platform_rank('platform_owner'), private.platform_rank('bogus')), true);
select pg_temp.login(:'quinn');
select set_config('t.rank_quinn', concat_ws(',', private.platform_rank('platform_viewer'), private.platform_rank('platform_admin'),
  private.platform_rank('platform_owner'), private.platform_rank('bogus')), true);
select pg_temp.login(:'vera');
select set_config('t.rank_vera', concat_ws(',', private.platform_rank('platform_viewer'), private.platform_rank('platform_admin'),
  private.platform_rank('platform_owner'), private.platform_rank('bogus')), true);
select pg_temp.login(:'alice');
select set_config('t.rank_alice', concat_ws(',', private.platform_rank('platform_viewer'), private.platform_rank('platform_admin'),
  private.platform_rank('platform_owner'), private.platform_rank('bogus')), true);
select set_config('request.jwt.claims', '{}', true);
select set_config('t.rank_none', concat_ws(',', private.platform_rank('platform_viewer'), private.platform_role()), true);
select is(current_setting('t.rank_pat') || '|' || current_setting('t.rank_quinn') || '|' || current_setting('t.rank_vera') || '|'
       || current_setting('t.rank_alice') || '|' || current_setting('t.rank_none'),
  't,t,t,f|t,t,f,f|t,f,f,f|f,f,f,f|f',
  'platform_rank orders viewer < admin < owner; no role, no claims or an unknown minimum role is never enough');

-- 22-24 last owner
select throws_ok($$delete from public.platform_members where role = 'platform_owner'$$, 'PT409', 'last_platform_owner', 'cannot delete the last owner');
select throws_ok($$update public.platform_members set role = 'platform_admin' where role = 'platform_owner'$$, 'PT409', 'last_platform_owner', 'cannot demote the last owner');
select throws_ok($$insert into public.platform_access_grants (workspace_id, user_id, reason, expires_at)
  values ('acacacac-0000-0000-0000-000000000001', '18181818-1818-1818-1818-181818181818', 'long enough reason', now() + interval '5 hours')$$,
  '23514', null, 'grant longer than 240 minutes refused');

-- 25-26 grant constraints
select throws_ok($$insert into public.platform_access_grants (workspace_id, user_id, reason, expires_at)
  values ('acacacac-0000-0000-0000-000000000001', '18181818-1818-1818-1818-181818181818', 'too short', now() + interval '1 hour')$$,
  '23514', null, 'grant reason needs 10 characters');
select throws_ok($$insert into public.platform_access_grants (workspace_id, user_id, reason, expires_at, include_hidden)
  values ('acacacac-0000-0000-0000-000000000001', '18181818-1818-1818-1818-181818181818', 'long enough reason', now() + interval '1 hour', 'maybe')$$,
  '23514', null, 'include_hidden is one of none, pending, approved, refused');

-- 27 every FK to public.workspaces is on delete cascade (the purge deletes the workspaces row and relies on it)
select is((select coalesce(string_agg(c.conrelid::regclass::text, ','), '') from pg_constraint c
           where c.contype = 'f' and c.confrelid = 'public.workspaces'::regclass and c.confdeltype <> 'c'), '',
  'every foreign key to public.workspaces is on delete cascade');

-- 28 the keep_workspace_id trigger and the tenant wall on the two tenant tables
select is((select count(*)::int from pg_trigger t
           where t.tgname = 'keep_workspace_id' and t.tgrelid in ('public.platform_access_grants'::regclass, 'public.workspace_db_role_health'::regclass))
        + (select count(*)::int from pg_policy p
           where p.polname = 'tenant_wall' and p.polrelid in ('public.platform_access_grants'::regclass, 'public.workspace_db_role_health'::regclass)), 4,
  'both tenant tables have keep_workspace_id and tenant_wall');

-- 29-31 wb_app cannot move a workspace through its lifecycle; it can still edit the other columns
select is(private.workspace_schema_name(:'ws_a'), 'data_acme',
  'workspace_schema_name is the one place that knows the schema name (data_<key>)');
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.life1', pg_temp.sqlstate_of(format($$update public.workspaces set status = 'suspended' where id = %L$$, :'ws_a')), true);
select set_config('t.life2', pg_temp.sqlstate_of(format($$update public.workspaces set purge_after = now() where id = %L$$, :'ws_a')), true);
select set_config('t.life3', pg_temp.sqlstate_of(format($$update public.workspaces set name = name where id = %L$$, :'ws_a')), true);
reset role;
select is(current_setting('t.life1') || ',' || current_setting('t.life2'), '42501,42501',
  'an owner under wb_app cannot change status or purge_after directly');
select is(current_setting('t.life3'), 'ok', 'the other workspace columns stay editable under wb_app');

-- 29b lifecycle guard is an allow-list on INSERT and UPDATE: wb_app and service_role cannot start or move a workspace
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.li1', pg_temp.msg_of($$insert into public.workspaces (name, slug, key, owner_id, status, purge_after) values ('X1', 'x1-del', 'x1_del', '11111111-1111-1111-1111-111111111111', 'deleting', now() + interval '1 day')$$)
  || '/' || pg_temp.msg_of($$insert into public.workspaces (name, slug, key, owner_id, status_reason) values ('X2', 'x2-reason', 'x2_reason', '11111111-1111-1111-1111-111111111111', 'sneaky')$$), true);
select set_config('t.li2', pg_temp.msg_of($$insert into public.workspaces (name, slug, key, owner_id) values ('X3', 'x3-plain', 'x3_plain', '11111111-1111-1111-1111-111111111111')$$), true);
reset role;
set local role service_role;
select set_config('t.li3', pg_temp.msg_of(format($$update public.workspaces set status = 'suspended' where id = %L$$, :'ws_a'))
  || '/' || pg_temp.msg_of(format($$update public.workspaces set name = name where id = %L$$, :'ws_a'))
  || '/' || pg_temp.msg_of($$insert into public.workspaces (id, name, slug, key, owner_id, status, purge_after) values (gen_random_uuid(), 'X4', 'x4-del', 'x4_del', '11111111-1111-1111-1111-111111111111', 'deleting', now() + interval '1 day')$$), true);
reset role;
select is(current_setting('t.li1'), 'workspace_lifecycle_is_platform_only/workspace_lifecycle_is_platform_only',
  'wb_app cannot insert a workspace that is deleting or carries a status reason');
select is(current_setting('t.li2'), 'ok', 'wb_app can still insert an ordinary (active) workspace');
-- service_role no longer has BYPASSRLS (baseline): it sees no workspace rows, so its updates touch nothing (the update guard is
-- covered above under wb_app) and the insert guard still refuses a deleting workspace.
select is(current_setting('t.li3'), 'ok/ok/workspace_lifecycle_is_platform_only',
  'service_role cannot insert a deleting workspace; without BYPASSRLS its updates reach no rows');
select pg_temp.login(:'quinn');
set local role wb_app;
select set_config('t.li4', pg_temp.msg_of(format($$select private.platform_set_workspace_status(%L, 'suspended', 'probe', null)$$, :'ws_a')), true);
reset role;
select set_config('t.li5', (select status from public.workspaces where id = :'ws_a'), true);
set local role wb_app;
select set_config('t.li6', pg_temp.msg_of(format($$select private.platform_set_workspace_status(%L, 'active', null, null)$$, :'ws_a')), true);
reset role;
select is(current_setting('t.li4') ||',' || current_setting('t.li5') || ',' || current_setting('t.li6') || ',' || (select status from public.workspaces where id = :'ws_a'),
  'ok,suspended,ok,active', 'the platform helper (a definer, running as the table owner) still moves a workspace through its lifecycle');

-- 29b2 a deleting workspace: transitions are judged first; the owner is asked only for the restore (deleting -> suspended)
update public.workspaces set status = 'deleting', status_reason = 'gone', purge_after = now() + interval '1 day' where id = :'ws_a';
select pg_temp.login(:'quinn');
set local role wb_app;
select set_config('t.dl1', pg_temp.msg_of(format($$select private.platform_set_workspace_status(%L, 'active', null, null)$$, :'ws_a')), true);
select set_config('t.dl2', pg_temp.msg_of(format($$select private.platform_set_workspace_status(%L, 'suspended', 'restore', null)$$, :'ws_a')), true);
reset role;
select is(current_setting('t.dl1'), 'invalid_workspace_transition', 'an admin resuming a deleting workspace gets the transition error, not missing_permission');
select pg_temp.login(:'pat');
set local role wb_app;
select set_config('t.dl3', pg_temp.msg_of(format($$select private.platform_set_workspace_status(%L, 'suspended', 'restore', null)$$, :'ws_a')), true);
reset role;
select is(current_setting('t.dl2') || ',' || current_setting('t.dl3') || ',' || (select status from public.workspaces where id = :'ws_a'),
  'platform_forbidden,ok,suspended', 'restoring a deleting workspace is the platform owner''s: an admin is refused, the owner restores it');
update public.workspaces set status = 'active', status_reason = null where id = :'ws_a';

-- 29c service_role holds nothing on the two new tenant tables, like the other global tables
select ok(not has_table_privilege('service_role', 'public.platform_access_grants', 'select')
      and not has_table_privilege('service_role', 'public.workspace_db_role_health', 'select')
      and not has_table_privilege('service_role', 'public.workspace_db_role_health', 'insert')
      and not has_table_privilege('service_role', 'public.platform_access_grants', 'update'),
  'service_role has no privilege on platform_access_grants and workspace_db_role_health');

-- 29d workspace_db_role_health is written only under worker claims for its workspace, not by any member
insert into public.workspace_db_role_health (workspace_id, role_name, schema_name) values (:'ws_a', 'role_x', 'schema_x');
set local role wb_app;
select pg_temp.login(:'alice');   -- the owner of Acme
select set_config('t.hl1', left(pg_temp.msg_of(format($$insert into public.workspace_db_role_health (workspace_id, role_name, schema_name) values (%L, 'r', 's')$$, :'globex')), 40), true);
select set_config('t.hl2', pg_temp.rows_of(format($$update public.workspace_db_role_health set status = 'healthy' where workspace_id = %L$$, :'ws_a'))::text, true);
select set_config('t.hl3', (select count(*) from public.workspace_db_role_health where workspace_id = :'ws_a')::text, true);
reset role;
select is(current_setting('t.hl1') || '/' || current_setting('t.hl2') || '/' || current_setting('t.hl3') || '/'
          || (select status from public.workspace_db_role_health where workspace_id = :'ws_a'),
  'new row violates row-level security poli/0/1/unknown',
  'a plain member can read the health row but neither insert nor update one');
select is(pg_temp.as_worker(:'globex', $$with i as (insert into public.workspace_db_role_health (workspace_id, role_name, schema_name) values ('bbbbbbbb-0000-0000-0000-000000000001', 'r', 's') returning 1) select count(*)::text from i$$)
       || ',' || pg_temp.as_worker(:'globex', $$with u as (update public.workspace_db_role_health set status = 'healthy' where workspace_id = 'bbbbbbbb-0000-0000-0000-000000000001' returning 1) select count(*)::text from u$$),
  'ok:1,ok:0', 'worker claims for the workspace pass the insert policy (the insert is rolled back with its connection: update 0 rows)');
select is(left(pg_temp.as_worker(:'ws_a', $$with i as (insert into public.workspace_db_role_health (workspace_id, role_name, schema_name) values ('bbbbbbbb-0000-0000-0000-000000000001', 'r', 's') returning 1) select count(*)::text from i$$), 5),
  '42501', 'worker claims of another workspace cannot write the row');

-- 29e error classification: SQLSTATEs, http statuses and catalog codes only; free text is 'other'
select is((select string_agg(private.platform_error_code(t.e), ',' order by t.n) from (values
    (1, 'PT409: row clashed'), (2, '23505'), (3, 'http_502'), (4, 'forbidden: nope'), (5, 'ABCDE hello there'),
    (6, 'some_free_text_here: with a secret'), (7, 'Connection refused'), (8, 'invalid_cursor'), (9, 'ECONNREFUSED connect')) as t(n, e)),
  'PT409,23505,http_502,forbidden,other,other,other,invalid_cursor,other',
  'platform_error_code keeps only SQLSTATE, http_<status> and catalog codes; free text becomes other');

-- 32-34 the wb_platform queue (a queue_outbox queue), the tick's grant and the claim's status gate
select ok((select pg_get_constraintdef(c.oid) like '%wb_platform%' from pg_constraint c
           where c.conrelid = 'public.queue_outbox'::regclass and c.contype = 'c' and pg_get_constraintdef(c.oid) like '%wb_jobs%'),
  'queue_outbox accepts wb_platform');
select ok(has_function_privilege('wb_app', 'private.enqueue_platform_ticks()', 'execute')
      and not has_function_privilege('authenticated', 'private.enqueue_platform_ticks()', 'execute'),
  'the scheduler tick is executable by wb_app and not by clients');
select ok((select pg_get_functiondef('private.queue_outbox_claim(text,double precision,integer)'::regprocedure)) like '%wb_platform%'
      and (select pg_get_functiondef('private.queue_outbox_claim(text,double precision,integer)'::regprocedure)) like '%status = ''active''%'
      and (select pg_get_functiondef('private.queue_outbox_claim(text,double precision,integer)'::regprocedure)) like '%session_user = ''wb_service''%',
  'queue_outbox_claim skips non-active workspaces except for wb_platform, and is still wb_service only');

-- 35-36 audit indexes (the three of §12.1.2 plus the partial unique bucket index)
select is((select count(*)::int from pg_indexes where schemaname = 'public' and tablename = 'platform_audit_log'
             and indexname <> 'platform_audit_log_pkey'), 4, 'platform_audit_log has its four secondary indexes');
select throws_ok($$insert into public.platform_audit_log (action, target_type, request_id, data)
                   values ('test.bucket', 'test', 'r3', '{"bucket":"b1","count":1}')$$, '23505', null, 'a coalesce bucket is unique');

-- 37-45 enqueue_platform_ticks: one grant_expired per expired unprocessed grant, one purge_workspace per due workspace
insert into public.workspaces (id, name, slug, key, owner_id, status, purge_after, status_changed_at) values
  (:'purgeme', 'Purge me', 'purge-me', 'purge_me', :'alice', 'deleting', now() - interval '1 hour', now() - interval '2 hours'),
  (:'purgelater', 'Purge later', 'purge-later', 'purge_later', :'alice', 'deleting', now() + interval '1 day', now() - interval '2 hours');
insert into public.platform_access_grants (workspace_id, id, user_id, reason, created_at, expires_at)
values (:'globex', '0190aaaa-0000-7000-8000-0000000000e1', :'quinn', 'expired for the tick test', now() - interval '2 hours', now() - interval '1 hour');
insert into public.platform_access_grants (workspace_id, id, user_id, reason, created_at, expires_at, expiry_processed_at)
values (:'globex', '0190aaaa-0000-7000-8000-0000000000e2', :'quinn', 'already processed grant', now() - interval '3 hours', now() - interval '2 hours', now() - interval '1 hour');
insert into public.platform_access_grants (workspace_id, id, user_id, reason, created_at, expires_at)
values (:'globex', '0190aaaa-0000-7000-8000-0000000000e3', :'quinn', 'still live grant here', now(), now() + interval '1 hour');
insert into public.platform_ticks (key, sent_at) values ('old.tick', now() - interval '8 days'), ('new.tick', now() - interval '1 day');
select set_config('t.tickdeny', pg_temp.msg_of($$select private.enqueue_platform_ticks()$$), true);
select set_config('t.tick1', private.platform_tick_run()::text, true);
select set_config('t.tick2', private.platform_tick_run()::text, true);
select is(current_setting('t.tickdeny'), 'platform_forbidden', 'enqueue_platform_ticks refuses any session but the wb_service scheduler');
select is(left((select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    $q$begin; set local role wb_app; select private.enqueue_platform_ticks()::text$q$) as t(r text) limit 1), 0), '',
  'wb_service with no claims passes the caller check (its own connection does not see this transaction''s fixtures)');
select is(current_setting('t.tick1') || ',' || current_setting('t.tick2'), '2,0', 'the tick sends two messages, then nothing (dedup)');
select is((select string_agg(message ->> 'kind', ',' order by message ->> 'kind') from public.queue_outbox where queue = 'wb_platform'
           and message ->> 'workspaceId' in (:'globex', :'purgeme', :'purgelater')),
  'platform.grant_expired,platform.purge_workspace', 'one grant_expired and one purge_workspace (not for a future purge_after, a processed or a live grant)');
select is((select message ->> 'idempotencyKey' from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'platform.grant_expired'
           and message ->> 'workspaceId' = :'globex'), 'platform.grant_expired:0190aaaa-0000-7000-8000-0000000000e1', 'grant_expired key');
select is((select message -> 'payload' ->> 'grantId' from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'platform.grant_expired'
           and message ->> 'workspaceId' = :'globex'), '0190aaaa-0000-7000-8000-0000000000e1', 'grant_expired payload carries the grant id');
select is((select message ->> 'idempotencyKey' from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'platform.purge_workspace'
           and message ->> 'workspaceId' = :'purgeme'),
  'platform.purge_workspace:' || :'purgeme' || ':' || to_char(now() at time zone 'utc', 'YYYYMMDD'), 'purge_workspace key carries the day');
select is((select (message ->> 'jobId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-' and message ->> 'depth' = '0' and message -> 'rootRunId' = 'null'::jsonb
           from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'platform.purge_workspace' and message ->> 'workspaceId' = :'purgeme'),
  true, 'platform messages are ledger-less: a non-GUID jobId, depth 0, no root run');
select is((select count(*)::int from public.queue_outbox where queue = 'wb_platform' and state = 'pending' and workspace_id in (:'globex', :'purgeme')), 2,
  'the tick writes one pending outbox row for each of the two workspaces');
select is((select count(*)::int from public.jobs where workspace_id in (:'globex', :'purgeme')), 0, 'no jobs ledger row is written');
select is((select string_agg(key, ',' order by key) from public.platform_ticks where key in ('old.tick', 'new.tick')), 'new.tick',
  'ticks older than seven days are deleted');


-- 50 is_member keeps branches (a) and (b)
select ok((select pg_get_functiondef('private.is_member(uuid)'::regprocedure)) like '%m.status = ''active''%'
      and (select pg_get_functiondef('private.is_member(uuid)'::regprocedure)) like '%wb_worker%'
      and (select pg_get_functiondef('private.is_member(uuid)'::regprocedure)) like '%wb_bg%',
  'is_member has the member, the worker and the break-glass branch');

-- 51-52 workspace_db_role_health: wb_app select, insert, update; platform_access_grants: select only
select ok(has_table_privilege('wb_app', 'public.workspace_db_role_health', 'select, insert, update')
      and not has_table_privilege('wb_app', 'public.workspace_db_role_health', 'delete'),
  'wb_app may select, insert and update workspace_db_role_health');
select ok(has_table_privilege('wb_app', 'public.platform_access_grants', 'select')
      and not has_table_privilege('wb_app', 'public.platform_access_grants', 'insert')
      and not has_table_privilege('wb_app', 'public.platform_access_grants', 'update')
      and not has_table_privilege('wb_app', 'public.platform_access_grants', 'delete')
      and not has_table_privilege('authenticated', 'public.platform_access_grants', 'select'),
  'wb_app only reads platform_access_grants; writes go through the helpers');

-- 64 platform_grant_expiry_process: worker claims for p_ws and the wb_service session only (here: postgres, with worker claims)
set local role wb_app;
select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"bbbbbbbb-0000-0000-0000-000000000001"}', true);
select set_config('t.ex1', pg_temp.sqlstate_of($$select * from private.platform_grant_expiry_process('bbbbbbbb-0000-0000-0000-000000000001', '0190aaaa-0000-7000-8000-0000000000a1')$$), true);
reset role;
select is(current_setting('t.ex1'), '42501', 'platform_grant_expiry_process needs the wb_service session, not just worker claims');

select * from finish();
rollback;
