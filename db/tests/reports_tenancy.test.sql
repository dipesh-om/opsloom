-- @feature reports
-- @description reports tables (RLS, tenant wall), wb_ddl report_refresh policies, one active refresh, enqueue_due_reports, report_source_changed, cron, housekeeping trim
-- Run with: node scripts/db.mjs test reports_tenancy.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(49);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set mod    '01900000-0000-7000-8000-0000000e0001'
\set tbl    '01900000-0000-7000-8000-0000000e0002'
\set col    '01900000-0000-7000-8000-0000000e0003'
\set wf     '01900000-0000-7000-8000-0000000e0004'
\set ver    '01900000-0000-7000-8000-0000000e0005'
\set run    '01900000-0000-7000-8000-0000000e0006'
\set gwf    '01900000-0000-7000-8000-0000000e00f4'
\set gver   '01900000-0000-7000-8000-0000000e00f5'
\set grun   '01900000-0000-7000-8000-0000000e00f6'
\set r_due    '01900000-0000-7000-8000-0000000e0101'
\set r_active '01900000-0000-7000-8000-0000000e0102'
\set r_later  '01900000-0000-7000-8000-0000000e0103'
\set r_dirty  '01900000-0000-7000-8000-0000000e0104'
\set r_draft  '01900000-0000-7000-8000-0000000e0105'
\set r_src    '01900000-0000-7000-8000-0000000e0106'
\set r_plain  '01900000-0000-7000-8000-0000000e0107'
\set r_trim   '01900000-0000-7000-8000-0000000e0108'
\set r_young '01900000-0000-7000-8000-0000000e0109'
\set r_recent '01900000-0000-7000-8000-0000000e010a'
\set r_reap1 '01900000-0000-7000-8000-0000000e010b'
\set r_reap2 '01900000-0000-7000-8000-0000000e010c'
\set r_reap3 '01900000-0000-7000-8000-0000000e010d'
\set r_glob   '01900000-0000-7000-8000-0000000e01f1'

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

-- Fixtures (as postgres). Acme: workflow run with history and a table with a column; Globex: a run with history.
insert into public.modules (id, workspace_id, key, name) values (:'mod', :'ws_a', 'rp_probe', 'Probe');
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name)
values (:'tbl', :'ws_a', :'mod', 'rp_probe', 'Probe', 'rp_probe');
insert into public.data_columns (id, workspace_id, table_id, key, label, type, physical_name)
values (:'col', :'ws_a', :'tbl', 'region', 'Region', 'text', 'region');
insert into public.workflows (id, workspace_id, key, name) values (:'wf', :'ws_a', 'rp_wf', 'W'), (:'gwf', :'globex', 'rp_wf', 'W');
insert into public.workflow_versions (id, workspace_id, workflow_id, version) values (:'ver', :'ws_a', :'wf', 1), (:'gver', :'globex', :'gwf', 1);
insert into public.workflow_runs (id, workspace_id, run_no, workflow_id, version_id, status)
values (:'run', :'ws_a', 1, :'wf', :'ver', 'completed'), (:'grun', :'globex', 1, :'gwf', :'gver', 'completed');
insert into public.run_history (workspace_id, run_id, kind) values (:'ws_a', :'run', 'start'), (:'globex', :'grun', 'start');

insert into public.reports (id, workspace_id, key, name, definition, source_table_ids, status, schedule_cron, next_refresh_at,
                            refresh_on_change, debounce_seconds, dirty_since, last_refresh_at)
values
  (:'r_due',    :'ws_a', 'due',    'Due',    '{}', array[:'tbl']::uuid[], 'ready', '0 * * * *', now() - interval '1 minute', false, 300, null, now() - interval '1 hour'),
  (:'r_active', :'ws_a', 'active', 'Active', '{}', '{}', 'ready', '0 * * * *', now() - interval '1 minute', false, 300, null, now() - interval '1 hour'),
  (:'r_later',  :'ws_a', 'later',  'Later',  '{}', '{}', 'ready', '0 * * * *', now() + interval '1 hour', false, 300, null, now() - interval '1 hour'),
  (:'r_dirty',  :'ws_a', 'dirty',  'Dirty',  '{}', '{}', 'ready', null, null, true, 60, now() - interval '10 minutes', now() - interval '1 hour'),
  (:'r_draft',  :'ws_a', 'draftd', 'Draft',  '{}', '{}', 'draft', '0 * * * *', now() - interval '1 minute', false, 300, null, null),
  (:'r_src',    :'ws_a', 'src',    'Src',    '{}', array[:'tbl']::uuid[], 'ready', null, null, true, 300, null, null),
  (:'r_plain',  :'ws_a', 'plain',  'Plain',  '{}', array[:'tbl']::uuid[], 'ready', null, null, false, 300, null, null),
  (:'r_young',  :'ws_a', 'young',  'Young',  '{}', '{}', 'ready', null, null, true, 60, now() - interval '10 seconds', now() - interval '1 hour'),
  (:'r_recent', :'ws_a', 'recent', 'Recent', '{}', '{}', 'ready', null, null, true, 60, now() - interval '10 minutes', now() - interval '1 minute'),
  (:'r_reap1',  :'ws_a', 'reap1',  'Reap1',  '{}', '{}', 'ready', '0 * * * *', null, false, 300, null, now() - interval '1 hour'),
  (:'r_reap2',  :'ws_a', 'reap2',  'Reap2',  '{}', '{}', 'ready', null, null, true, 60, null, now() - interval '1 hour'),
  (:'r_reap3',  :'ws_a', 'reap3',  'Reap3',  '{}', '{}', 'ready', null, null, false, 300, null, now() - interval '1 hour'),
  (:'r_glob',   :'globex', 'glob',   'Glob',   '{}', array[:'tbl']::uuid[], 'ready', null, null, true, 300, null, null);
update public.reports set live_definition = jsonb_build_object('measures', jsonb_build_array(jsonb_build_object('ref', 'j1.' || :'col')))
 where id = :'r_due';
insert into public.report_access (workspace_id, report_id, role_key, actions) values (:'ws_a', :'r_due', 'member', '{view}'), (:'globex', :'r_glob', 'member', '{view}');
insert into public.report_measure_overrides (workspace_id, report_id, measure_key, role_key, k_min, created_by)
values (:'ws_a', :'r_due', 'm1', 'member', 5, :'alice'), (:'globex', :'r_glob', 'm1', 'member', 5, :'zed');
insert into public.report_refreshes (workspace_id, report_id, trigger, status, created_at, started_at)
values (:'ws_a', :'r_reap1', 'schedule', 'queued', now() - interval '20 minutes', null),
       (:'ws_a', :'r_reap2', 'change', 'running', now() - interval '30 minutes', now() - interval '20 minutes'),
       (:'ws_a', :'r_reap3', 'schedule', 'running', now() - interval '30 minutes', now() - interval '1 minute');
insert into public.report_refreshes (workspace_id, report_id, trigger, status)
values (:'ws_a', :'r_active', 'manual', 'running'), (:'globex', :'r_glob', 'manual', 'succeeded');

-- 1-4 structure: RLS, tenant_wall, keep_workspace_id on all four tables
select is((select count(*)::int from pg_class where relnamespace = 'public'::regnamespace and relrowsecurity
            and relname in ('reports', 'report_access', 'report_measure_overrides', 'report_refreshes')), 4, 'RLS is enabled on all four report tables');
select is((select count(*)::int from pg_policy p join pg_class c on c.oid = p.polrelid
            where c.relnamespace = 'public'::regnamespace and p.polname = 'tenant_wall' and p.polcmd = '*'
              and c.relname in ('reports', 'report_access', 'report_measure_overrides', 'report_refreshes')), 4, 'each has a tenant_wall policy for all commands');
select is((select count(*)::int from pg_trigger t join pg_class c on c.oid = t.tgrelid
            where c.relnamespace = 'public'::regnamespace and t.tgname = 'keep_workspace_id' and t.tgenabled = 'O'
              and c.relname in ('reports', 'report_access', 'report_measure_overrides', 'report_refreshes')), 4, 'each has the keep_workspace_id trigger');
select is((select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
            where grantee = 'wb_app' and table_schema = 'public' and table_name = 'reports'),
          'DELETE,INSERT,SELECT,UPDATE', 'wb_app has select, insert, update, delete and nothing more on reports');
select is((select count(*)::int from information_schema.role_table_grants
            where grantee in ('anon', 'authenticated', 'PUBLIC') and table_schema = 'public'
              and table_name in ('reports', 'report_access', 'report_measure_overrides', 'report_refreshes')), 0, 'no client access to the report tables');

-- 6-8 the tenant wall as wb_app: alice (Acme only)
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.own', (select count(*) from public.reports)::text, true);
select set_config('t.cross', ((select count(*) from public.reports where workspace_id = :'globex')
  + (select count(*) from public.report_access where workspace_id = :'globex')
  + (select count(*) from public.report_measure_overrides where workspace_id = :'globex')
  + (select count(*) from public.report_refreshes where workspace_id = :'globex'))::text, true);
select set_config('t.refsx', (select count(*) from private.report_column_refs where workspace_id = :'globex')::text, true);
select set_config('t.ins', pg_temp.sqlstate_of(format($$insert into public.reports (workspace_id, key, name, definition) values (%L, 'intruder', 'X', '{}')$$, :'globex')), true);
reset role;
select is(current_setting('t.own')::int, 12, 'wb_app sees the twelve reports of its own workspace');
select is(current_setting('t.cross')::int, 0, 'a cross-tenant select on all four tables returns 0');
select is(current_setting('t.refsx')::int, 0, 'report_column_refs shows nothing of another workspace');
select is(current_setting('t.ins'), '42501', 'a cross-tenant insert is refused');

-- 9-13 wb_ddl: report_refresh policies keyed on wb.report_ws
select is((select string_agg(c.relname, ',' order by c.relname) from pg_policy p join pg_class c on c.oid = p.polrelid
            where p.polname = 'report_refresh' and p.polcmd = 'r' and p.polroles = array['wb_ddl'::regrole::oid]),
          'run_history,states,workflow_runs', 'report_refresh is a select policy for wb_ddl only on run_history, workflow_runs and states');
set local role wb_ddl;
select set_config('t.u', (select count(*) from public.run_history)::text || ',' || (select count(*) from public.workflow_runs)::text, true);
select set_config('wb.report_ws', :'ws_a', true);
select set_config('t.a', (select count(*) from public.run_history)::text || ',' || (select count(*) from public.run_history where workspace_id = :'globex')
  || ',' || (select count(*) from public.workflow_runs)::text, true);
select set_config('wb.report_ws', :'globex', true);
select set_config('t.b', (select count(*) from public.run_history where workspace_id = :'ws_a')::text || ',' || (select count(*) from public.run_history)::text, true);
select set_config('wb.report_ws', '', true);
select set_config('t.c', (select count(*) from public.run_history)::text || ',' || (select count(*) from public.workflow_runs)::text || ',' || (select count(*) from public.states)::text, true);
select set_config('wb.report_ws', 'not-a-uuid', true);
select set_config('t.bad', pg_temp.sqlstate_of('select count(*) from public.run_history'), true);
reset role;
select is(current_setting('t.a'), '1,0,1', 'with wb.report_ws = Acme, wb_ddl sees Acme''s history and runs and none of Globex''s');
select is(current_setting('t.b'), '0,1', 'with wb.report_ws = Globex, it sees only Globex''s');
select is(current_setting('t.u'), '0,0', 'with wb.report_ws never set (null), wb_ddl sees nothing');
select is(current_setting('t.c'), '0,0,0', 'with wb.report_ws empty, it sees nothing');
select is(current_setting('t.bad'), '22P02', 'a malformed wb.report_ws fails closed (error, no rows)');
select ok(has_function_privilege('wb_ddl', 'private.is_member(uuid)', 'execute'), 'wb_ddl may execute private.is_member (the wrapper view)');
select is((select count(*)::int from information_schema.role_table_grants where grantee = 'wb_ddl' and table_schema = 'public'
             and table_name in ('run_history', 'workflow_runs', 'states') and privilege_type <> 'SELECT'), 0, 'wb_ddl has select only on the three tables');

-- 15 the partial unique index: one queued or running refresh per report
select is(pg_temp.sqlstate_of(format($$insert into public.report_refreshes (workspace_id, report_id, trigger, status) values (%L, %L, 'manual', 'queued')$$, :'ws_a', :'r_active'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.report_refreshes (workspace_id, report_id, trigger, status) values (%L, %L, 'manual', 'succeeded')$$, :'ws_a', :'r_active')),
  '23505,ok', 'report_refreshes_one_active refuses a second queued row, and a finished row is fine');
select is(pg_temp.sqlstate_of(format($$insert into public.reports (workspace_id, key, name, definition) values (%L, 'due', 'Dup', '{}')$$, :'ws_a'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.reports (workspace_id, key, name, definition) values (%L, 'a__b', 'Bad', '{}')$$, :'ws_a'))
  || ',' || pg_temp.sqlstate_of(format($$insert into public.reports (workspace_id, key, name, definition) values (%L, 'due', 'Other ws', '{}')$$, :'globex')),
  '23505,23514,ok', 'a live key is unique per workspace, keys with __ are refused');

-- 17-24 enqueue_due_reports
select is(private.enqueue_due_reports(), 2, 'two reports were due: the scheduled one and the dirty one (not the active, later or draft ones)');
select is((select next_refresh_at is null from public.reports where id = :'r_due'), true, 'the due report''s next_refresh_at is nulled');
select is((select trigger || ',' || status from public.report_refreshes where report_id = :'r_due'), 'schedule,queued', 'a queued schedule refresh was inserted');
select is((select count(*)::int from public.report_refreshes where report_id = :'r_active' and status = 'queued'), 0, 'a report with an active refresh is skipped');
select is((select next_refresh_at is not null from public.reports where id = :'r_active'), true, 'and keeps its next_refresh_at');
select is((select count(*)::int from public.report_refreshes where report_id in (:'r_later', :'r_draft')), 0, 'not-yet-due and draft reports are not enqueued');
select is((select count(*)::int from public.report_refreshes where report_id in (:'r_young', :'r_recent', :'r_plain')), 0,
          'a report dirty for less than its debounce, or refreshed less than 5 minutes ago, is not enqueued');
select is((select f.trigger || ',' || (r.dirty_since is null)::text from public.report_refreshes f
             join public.reports r on r.workspace_id = f.workspace_id and r.id = f.report_id
            where f.report_id = :'r_dirty'), 'change,true', 'a dirty report past its debounce gets a change refresh and loses dirty_since');
-- the sends go through private.queue_send, so they land in the outbox
select is((select count(*)::int from public.queue_outbox where queue = 'wb_maintenance' and message ->> 'kind' = 'refresh_report'
              and message ->> 'workspaceId' = :'ws_a' and message ->> 'idempotencyKey' like 'refresh_report:%'), 2,
          'each refresh sent a refresh_report message to the outbox');
select is(private.enqueue_due_reports(), 0, 'a second tick finds nothing to do');

-- 26-29 report_source_changed (called by a member, as the data-table triggers do)
set local role wb_app;
select pg_temp.login(:'alice');
select private.report_source_changed(:'ws_a', :'tbl');
reset role;
select is((select dirty_since is not null from public.reports where id = :'r_src'), true, 'report_source_changed marks a refresh_on_change report dirty');
select is((select dirty_since is null from public.reports where id = :'r_plain'), true, 'a report without refresh_on_change is untouched');
update public.reports set dirty_since = '2020-01-01 00:00:00+00' where id = :'r_src';
set local role wb_app;
select pg_temp.login(:'alice');
select private.report_source_changed(:'ws_a', :'tbl');
reset role;
select is((select dirty_since from public.reports where id = :'r_src'), '2020-01-01 00:00:00+00'::timestamptz, 'an already dirty report keeps its first dirty_since (set once)');
set local role wb_app;
select pg_temp.login(:'alice');
select private.report_source_changed(:'globex', :'tbl');
reset role;
select is((select dirty_since is null from public.reports where id = :'r_glob'), true, 'alice calling with the Globex id cannot dirty Globex''s reports');
select is(pg_temp.sqlstate_of(format($$update public.reports set workspace_id = %L where id = %L$$, :'globex', :'r_plain')), 'PT409', 'keep_workspace_id: a report cannot change workspace');
set local role wb_app;
select pg_temp.login(:'zed');
select private.report_source_changed(:'ws_a', :'tbl');
reset role;
select is((select dirty_since from public.reports where id = :'r_src'), '2020-01-01 00:00:00+00'::timestamptz, 'a non-member call is a no-op');
select ok((select p.prosecdef and coalesce(p.proconfig, '{}') @> array['search_path=""'] from pg_proc p
            where p.oid = 'private.report_source_changed(uuid,uuid)'::regprocedure)
      and (select p.prosecdef and coalesce(p.proconfig, '{}') @> array['search_path=""'] from pg_proc p
            where p.oid = 'private.enqueue_due_reports()'::regprocedure), 'both functions are security definer with search_path = ""');
select ok(not has_function_privilege('anon', 'private.report_source_changed(uuid,uuid)', 'execute')
      and not has_function_privilege('authenticated', 'private.report_source_changed(uuid,uuid)', 'execute'), 'grants: no client roles on report_source_changed');
select ok(has_function_privilege('wb_app', 'private.enqueue_due_reports()', 'execute')
      and not has_function_privilege('anon', 'private.enqueue_due_reports()', 'execute')
      and not has_function_privilege('authenticated', 'private.enqueue_due_reports()', 'execute')
      and not has_function_privilege('wb_ddl', 'private.enqueue_due_reports()', 'execute')
      and not has_function_privilege('public', 'private.enqueue_due_reports()', 'execute'),
  'grants: wb_app (the withQueue role of the scheduler handler) may run the scan; anon, authenticated, wb_ddl and public may not');

select is(pg_temp.sqlstate_of(format($$insert into public.data_tables (workspace_id, module_id, key, name, physical_name) values (%L, %L, 'r_trips', 'T', 'r_trips')$$, :'ws_a', :'mod')),
  '23514', 'a table key starting with r_ is refused (it would collide with a report object)');

-- 37 housekeeping keeps the last 100 finished refreshes per report (and never trims queued or running ones)
insert into public.report_refreshes (workspace_id, report_id, trigger, status, created_at)
select :'ws_a', :'r_due', 'manual', 'succeeded', now() - make_interval(secs => g) from generate_series(1, 120) g;
update public.report_refreshes set status = 'failed' where report_id = :'r_due' and status = 'queued';
select private.wb_housekeeping();
select is((select count(*)::int from public.report_refreshes where report_id = :'r_due'), 100, 'wb_housekeeping trims a report to its last 100 refreshes');
select is((select count(*)::int from public.report_refreshes where report_id = :'r_active' and status = 'running'), 1, 'an active refresh is never trimmed');
select is((select string_agg(f.status || ':' || coalesce(f.error ->> 'code', '-'), ',' order by f.report_id)
             from public.report_refreshes f where f.report_id in (:'r_reap1', :'r_reap2', :'r_reap3')),
  'failed:refresh_stale,failed:refresh_stale,running:-',
  'the reaper fails refreshes queued or running over 15 minutes and leaves a fresh one alone');
select is((select (next_refresh_at is not null)::text || ',' || failures_in_row from public.reports where id = :'r_reap1'), 'true,1', 'a reaped schedule refresh restores next_refresh_at and counts a failure');
select is((select (dirty_since is not null)::text || ',' || failures_in_row from public.reports where id = :'r_reap2'), 'true,1', 'a reaped change refresh restores dirty_since');
select is((select failures_in_row from public.reports where id = :'r_reap3'), 0, 'a fresh running refresh''s report is untouched');
update public.report_refreshes set status = 'queued', created_at = now() - interval '1 hour', finished_at = null where report_id = :'r_reap1';
update public.reports set failures_in_row = 2, updated_at = '2020-01-01 00:00:00+00' where id = :'r_reap1';
select private.wb_housekeeping();
select is((select status || ',' || failures_in_row || ',' || (next_refresh_at is null)::text from public.reports where id = :'r_reap1'), 'failed,3,true', 'the third consecutive reaped failure stops the report and its schedule');
select is((select updated_at from public.reports where id = :'r_reap1'), '2020-01-01 00:00:00+00'::timestamptz, 'system writers do not bump updated_at');

-- 39-40 catalog, entity_workspace, report_column_refs
select is((select array_agg(key order by position) from public.permission_catalog
            where position >= (select position from public.permission_catalog where key = 'publish_rules')
              and position <= (select position from public.permission_catalog where key = 'manage_reports')),
  array['publish_rules', 'manage_reports'], 'manage_reports follows publish_rules in the catalog');
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.ew', private.entity_workspace('reports', :'r_due')::text || ',' || coalesce(private.entity_workspace('reports', :'r_glob')::text, 'null'), true);
select set_config('t.refs', (select string_agg(coalesce(table_id::text, '-') || '/' || coalesce(column_id::text, '-'), ',' order by column_id nulls first)
  from private.report_column_refs where report_id = :'r_due'), true);
reset role;
select is(current_setting('t.ew') || ' | ' || current_setting('t.refs'),
  :'ws_a' || ',null | ' || :'tbl' || '/-,' || :'tbl' || '/' || :'col',
  'entity_workspace knows reports; report_column_refs lists the source table and the columns of live_definition (tenant-walled)');

select * from finish();
rollback;
