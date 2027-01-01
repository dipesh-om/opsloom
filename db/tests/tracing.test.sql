-- @feature platform
-- @description tracing write side (0002): trace_links/trace_keys wall and append-only grants, record prefix, trace-aware senders, purge and platform search functions, payload scrub
-- Run with: node scripts/db.mjs test tracing.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
select plan(36);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set quinn  '0190aaaa-0000-7000-8000-0000000000a1'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set tr1    '0190cccc-0000-7000-8000-000000000001'
\set tr2    '0190cccc-0000-7000-8000-000000000002'
\set tb     '0190dddd-0000-7000-8000-000000000001'
\set rw1    '0190dddd-0000-7000-8000-0000000000a1'
\set rw2    '0190dddd-0000-7000-8000-0000000000a2'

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
create function pg_temp.worker_conn() returns text language sql as $$
  select format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
                coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database());
$$;

-- fixtures (as the table owner)
insert into identity.users (id, email, email_verified, name) values (:'quinn', 'tracing-quinn@example.com', true, 'tracing-quinn') on conflict (id) do nothing;
insert into public.platform_members (user_id, role) values (:'quinn', 'platform_admin') on conflict (user_id) do update set role = excluded.role;
insert into public.trace_keys (workspace_id, trace_id, key_kind, local_key) values (:'ws_a', :'tr1', 'custom', 'invoice:INV-77');
insert into public.trace_links (workspace_id, trace_id, from_kind, from_id, to_kind, to_id, via)
values (:'ws_a', :'tr1', 'action', :'tr1', 'job', :'tr2', 'user');

-- ---- structure ----
select has_table('public', 'trace_links', 'trace_links exists');
select has_table('public', 'trace_keys', 'trace_keys exists');
select is((select count(*)::int from information_schema.columns
            where table_schema = 'public' and column_name = 'trace_id'
              and table_name in ('workflow_runs','events','jobs','integration_calls','inflow_runs','run_timers','run_history','audit_log')), 8,
  'trace_id is on the eight ledgers');
select has_column('public', 'jobs', 'payload_expired_at', 'jobs.payload_expired_at exists');

-- ---- tenant wall and append-only for wb_app ----
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.w1', (select count(*) from public.trace_links where workspace_id = :'ws_a')::text, true);
select set_config('t.w2', pg_temp.sqlstate_of(format(
  $$insert into public.trace_links (workspace_id, trace_id, from_kind, from_id, to_kind, to_id, via) values (%L, %L, 'action', %L, 'job', %L, 'user')$$,
  :'ws_a', :'tr2', :'tr2', :'tr1')), true);
select set_config('t.w3', pg_temp.sqlstate_of(format(
  $$insert into public.trace_links (workspace_id, trace_id, from_kind, from_id, to_kind, to_id, via) values (%L, %L, 'action', %L, 'job', %L, 'user')$$,
  :'globex', :'tr2', :'tr2', :'tr1')), true);
select set_config('t.w4', pg_temp.sqlstate_of('update public.trace_links set via = ''x'''), true);
select set_config('t.w5', pg_temp.sqlstate_of('delete from public.trace_links'), true);
select set_config('t.w6', pg_temp.sqlstate_of('delete from public.trace_keys'), true);
select set_config('t.w7', pg_temp.sqlstate_of('update public.trace_keys set local_key = ''x'''), true);
select set_config('t.w8', pg_temp.sqlstate_of(format(
  $$insert into public.trace_links (workspace_id, trace_id, from_kind, from_id, to_kind, to_id, via) values (%L, %L, 'action', %L, 'job', %L, 'user') on conflict do nothing$$,
  :'ws_a', :'tr1', :'tr1', :'tr2')), true);
select set_config('t.w9', pg_temp.sqlstate_of(format(
  $$insert into public.trace_links (workspace_id, trace_id, from_kind, from_id, to_kind, to_id, via) values (%L, %L, 'run', %L, 'row', %L, 'x')$$,
  :'ws_a', :'tr2', :'tr2', :'tr1')), true);
select set_config('t.w10', pg_temp.sqlstate_of(format(
  $$insert into public.trace_keys (workspace_id, trace_id, key_kind, local_key) values (%L, %L, 'record', 'x')$$, :'ws_a', :'tr2')), true);
reset role;
select is(current_setting('t.w1'), '1', 'a member sees the links of their own workspace');
select is(current_setting('t.w2'), 'ok', 'a member inserts a link in their workspace');
select is(current_setting('t.w3'), '42501', 'the tenant wall refuses a link in another workspace');
select is(current_setting('t.w4') || ',' || current_setting('t.w5'), '42501,42501', 'wb_app cannot update or delete trace_links');
select is(current_setting('t.w6') || ',' || current_setting('t.w7'), '42501,42501', 'wb_app cannot update or delete trace_keys');
select is(current_setting('t.w9'), '23514', 'a row link without to_table_id violates the check');
select is(current_setting('t.w10'), '23514', 'a record key without table and row violates the check');
select is(current_setting('t.w8'), 'ok', 'a duplicate edge with on conflict do nothing is a no-op');
select is((select count(*)::int from public.trace_links where workspace_id = :'ws_a' and trace_id = :'tr1'), 1, 'and adds no second edge');
select is((select count(*)::int from information_schema.role_table_grants
            where table_name in ('trace_links', 'trace_keys') and grantee in ('anon', 'authenticated', 'public')), 0,
  'anon and authenticated hold no grant on the trace tables');

-- ---- record prefix ----
insert into public.modules (workspace_id, id, key, name) values (:'ws_a', '0190ffff-0000-7000-8000-000000000001', 'tr_mod', 'Tracing');
insert into public.data_tables (workspace_id, module_id, key, name, physical_name, record_prefix)
values (:'ws_a', '0190ffff-0000-7000-8000-000000000001', 'tr_one', 'One', 'tr_one', 'ZZ');
select is(pg_temp.sqlstate_of(format($$insert into public.data_tables (workspace_id, module_id, key, name, physical_name, record_prefix)
  values (%L, '0190ffff-0000-7000-8000-000000000001', 'tr_two', 'Two', 'tr_two', 'ZZ')$$, :'ws_a')),
  '23505', 'a second table cannot take an existing prefix of its workspace');
select is((select is_nullable from information_schema.columns where table_name = 'data_tables' and column_name = 'record_prefix'), 'NO',
  'record_prefix is not null');

-- ---- senders ----
select private.wb_enqueue_once(:'ws_a', 'wb_jobs', 'tr_test', 'tr-test-1', '{"a":1}', now(), :'tr1', 'schedule');
select private.wb_enqueue_once(:'ws_a', 'wb_jobs', 'tr_test', 'tr-test-2', '{"a":2}');
select is((select trace_id::text from public.jobs where workspace_id = :'ws_a' and idempotency_key = 'tr-test-1'), :'tr1',
  'wb_enqueue_once stamps jobs.trace_id');
select is((select message ->> 'traceId' from public.queue_outbox where workspace_id = :'ws_a' and message ->> 'idempotencyKey' = 'tr-test-1'), :'tr1',
  'and the message envelope carries traceId');
select is((select count(*)::int from public.trace_links l join public.jobs j on j.workspace_id = l.workspace_id and j.id = l.to_id
            where l.trace_id = :'tr1' and j.idempotency_key = 'tr-test-1' and l.from_kind = 'action' and l.via = 'schedule'), 1,
  'a root link action -> job is written with the via');
select is((select (message ? 'traceId')::text || '/' || (select (j.trace_id is null)::text from public.jobs j where j.workspace_id = :'ws_a' and j.idempotency_key = 'tr-test-2')
            from public.queue_outbox where workspace_id = :'ws_a' and message ->> 'idempotencyKey' = 'tr-test-2'), 'false/true',
  'without a trace there is no traceId and no trace_id (the default is null)');

-- ---- purge function and platform search ----
select is(pg_temp.sqlstate_of(format($$select private.trace_purge_keys(%L, %L, null)$$, :'ws_a', :'tb')), '42501',
  'trace_purge_keys refuses a session that is not the workspace worker');
select is(
  (select r from extensions.dblink(pg_temp.worker_conn(), format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
       insert into public.trace_keys (workspace_id, trace_id, key_kind, table_id, row_id) values
         ('%1$s', '%2$s', 'record', '%3$s', '%4$s'), ('%1$s', '%2$s', 'record', '%3$s', '%5$s');
       select set_config('t.a', private.trace_purge_keys('%1$s', '%3$s', array['%4$s']::uuid[])::text, true);
       select set_config('t.b', (select count(*) from public.trace_keys where table_id = '%3$s')::text, true);
       select set_config('t.c', private.trace_purge_keys('%1$s', '%3$s', null)::text, true);
       select set_config('t.d', (select count(*) from public.trace_keys where table_id = '%3$s')::text, true);
       select concat_ws('|', current_setting('t.a'), current_setting('t.b'), current_setting('t.c'), current_setting('t.d'));$q$,
       :'ws_a', :'tr2', :'tb', :'rw1', :'rw2')) as t(r text)),
  '1|1|1|0', 'the worker purges keys by row ids, then the whole table');
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.p1', pg_temp.sqlstate_of(format($$select * from private.platform_trace_find('acme', 'invoice:INV-77')$$)), true);
select pg_temp.login(:'quinn');
select set_config('t.p2', (select count(*) from private.platform_trace_find('acme', 'invoice:INV-77'))::text, true);
select set_config('t.p3', (select count(*) from private.platform_trace_find('acme', 'invoice:NOPE'))::text, true);
reset role;
select is(current_setting('t.p1'), '42501', 'platform_trace_find refuses a non-platform user');
select is(current_setting('t.p2') || ',' || current_setting('t.p3'), '1,0', 'a platform admin finds the trace by custom key; an unknown key is empty');

-- ---- housekeeping scrub ----
insert into public.jobs (workspace_id, id, kind, queue, idempotency_key, payload, result, status, phase, updated_at)
values (:'ws_a', '0190eeee-0000-7000-8000-000000000001', 'old', 'wb_jobs', 'tr-old-1', '{"secret":1}', '{"r":1}', 'done', 'done', now() - interval '91 days'),
       (:'ws_a', '0190eeee-0000-7000-8000-000000000002', 'new', 'wb_jobs', 'tr-old-2', '{"keep":1}', '{"r":2}', 'done', 'done', now() - interval '1 day');
insert into public.queue_outbox (workspace_id, queue, state, message, created_at)
values (:'ws_a', 'wb_jobs', 'dead', '{"kind":"old","payload":{"secret":1}}', now() - interval '91 days');
select private.wb_housekeeping();
select is((select payload::text || '/' || coalesce(result::text, 'null') || '/' || (payload_expired_at is not null)::text
             from public.jobs where workspace_id = :'ws_a' and idempotency_key = 'tr-old-1'), '{}/null/true',
  'housekeeping scrubs a 91-day-old done job and stamps payload_expired_at');
select is((select payload::text || '/' || (payload_expired_at is null)::text from public.jobs where workspace_id = :'ws_a' and idempotency_key = 'tr-old-2'),
  '{"keep": 1}/true', 'a recent job keeps its payload');
select is((select (message ? 'payload')::text from public.queue_outbox where workspace_id = :'ws_a' and message ->> 'kind' = 'old'), 'false',
  'the outbox copy of an old dead payload is scrubbed');

select is(private.current_trace(), null, 'current_trace is null outside a traced transaction');
select set_config('wb.trace_id', '0190eeee-0000-7000-8000-0000000000aa', true);
select is(private.current_trace(), '0190eeee-0000-7000-8000-0000000000aa'::uuid, 'current_trace reads the transaction setting');

-- ---- column default under a traced transaction ----
select set_config('wb.trace_id', :'tr2', true);
insert into public.jobs (workspace_id, id, kind, queue, idempotency_key, payload) values (:'ws_a', '0190eeee-0000-7000-8000-000000000010', 'dflt', 'wb_jobs', 'tr-dflt-1', '{}');
insert into public.events (workspace_id, id, source, type) values (:'ws_a', '0190eeee-0000-7000-8000-000000000011', 'webhook', 'dflt');
select set_config('wb.trace_id', '', true);
insert into public.events (workspace_id, id, source, type) values (:'ws_a', '0190eeee-0000-7000-8000-000000000012', 'webhook', 'dflt');
select is((select count(*)::int from public.jobs where id = '0190eeee-0000-7000-8000-000000000010' and trace_id = :'tr2')
        + (select count(*)::int from public.events where id = '0190eeee-0000-7000-8000-000000000011' and trace_id = :'tr2'), 2,
  'a ledger insert in a traced transaction takes trace_id from the setting');
select is((select trace_id::text from public.events where id = '0190eeee-0000-7000-8000-000000000012'), null,
  'and an untraced one (empty setting) stays null');

-- ---- default record prefix ----
insert into public.data_tables (workspace_id, module_id, key, name, physical_name)
values (:'ws_a', '0190ffff-0000-7000-8000-000000000001', 'orders', 'Orders', 'orders'),
       (:'ws_a', '0190ffff-0000-7000-8000-000000000001', 'ordnance', 'Ordnance', 'ordnance');
select is((select string_agg(record_prefix, ',' order by record_prefix) from public.data_tables where key in ('orders', 'ordnance') and workspace_id = :'ws_a'), 'ORD,ORD2',
  'a table inserted without a prefix gets one from its key, and a clash takes a digit');

-- ---- reconcile, timers, schedule tick, syncs carry the trace ----
insert into public.jobs (workspace_id, id, kind, queue, idempotency_key, payload, trace_id, run_after)
values (:'ws_a', '0190eeee-0000-7000-8000-000000000020', 'recon', 'wb_jobs', 'tr-recon-1', '{}', :'tr1', now() - interval '1 minute');
select private.reconcile_jobs();
select is((select message ->> 'traceId' from public.queue_outbox where workspace_id = :'ws_a' and message ->> 'jobId' = '0190eeee-0000-7000-8000-000000000020' order by id desc limit 1), :'tr1',
  'reconcile_jobs re-sends a job with its traceId');

insert into public.workflows (workspace_id, id, key, name) values (:'ws_a', '0190eeee-0000-7000-8000-0000000000a0', 'tr_wf', 'Trace WF');
insert into public.workflow_versions (workspace_id, id, workflow_id, version) values (:'ws_a', '0190eeee-0000-7000-8000-0000000000a1', '0190eeee-0000-7000-8000-0000000000a0', 1);
insert into public.states (workspace_id, id, version_id, key, name, kind) values (:'ws_a', '0190eeee-0000-7000-8000-0000000000a2', '0190eeee-0000-7000-8000-0000000000a1', 'start', 'Start', 'initial');
insert into public.state_timers (workspace_id, id, version_id, state_id, key, after_minutes, action, transition_key)
values (:'ws_a', '0190eeee-0000-7000-8000-0000000000a5', '0190eeee-0000-7000-8000-0000000000a1', '0190eeee-0000-7000-8000-0000000000a2', 'nudge', 30, 'fire_transition', 'go');
insert into public.workflow_runs (workspace_id, id, run_no, workflow_id, version_id, current_state_id, trace_id)
values (:'ws_a', '0190eeee-0000-7000-8000-0000000000a3', 1, '0190eeee-0000-7000-8000-0000000000a0', '0190eeee-0000-7000-8000-0000000000a1', '0190eeee-0000-7000-8000-0000000000a2', :'tr1');
insert into public.run_timers (workspace_id, id, run_id, timer_id, due_at, trace_id)
values (:'ws_a', '0190eeee-0000-7000-8000-0000000000a4', '0190eeee-0000-7000-8000-0000000000a3', '0190eeee-0000-7000-8000-0000000000a5', now() - interval '1 minute', :'tr1');
select private.enqueue_due_timers();
select is((select j.trace_id::text || '/' || (select l.via from public.trace_links l where l.to_kind = 'job' and l.to_id = j.id and l.trace_id = :'tr1' limit 1)
             from public.jobs j where j.workspace_id = :'ws_a' and j.idempotency_key = 'timer:0190eeee-0000-7000-8000-0000000000a4'), :'tr1' || '/timer',
  'a due timer joins its run''s trace, via timer');

insert into public.invokers (workspace_id, id, workflow_id, kind, config)
values (:'ws_a', '0190eeee-0000-7000-8000-0000000000a6', '0190eeee-0000-7000-8000-0000000000a0', 'schedule', '{"cron": "*/5 * * * *"}');
select private.enqueue_invoker_tick('0190eeee-0000-7000-8000-0000000000a6', 1);
select is((select (j.trace_id is not null)::text || '/' || (select count(*)::text from public.trace_links l where l.to_id = j.id and l.via = 'schedule' and l.from_kind = 'action' and l.from_id = j.trace_id)
             from public.jobs j where j.workspace_id = :'ws_a' and j.idempotency_key like 'sched:0190eeee-0000-7000-8000-0000000000a6:%'), 'true/1',
  'a schedule tick mints its own trace with a root link');

-- ---- dead-letter scrub ----
insert into public.dead_letters (workspace_id, queue, source_queue, message, created_at)
values (:'ws_a', 'wb_dlq', 'wb_jobs', '{"message":{"kind":"old","payload":{"secret":1}}}', now() - interval '91 days');
select private.wb_housekeeping();
select is((select ((message -> 'message') ? 'payload')::text || '/' || coalesce((message -> 'message' ->> 'payloadExpired'), 'null') from public.dead_letters
            where workspace_id = :'ws_a' and message -> 'message' ->> 'kind' = 'old'), 'false/true',
  'housekeeping scrubs the payload of an old dead letter and marks it expired');

select * from finish();
rollback;
