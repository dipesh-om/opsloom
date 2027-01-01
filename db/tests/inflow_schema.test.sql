-- @feature inflow
-- @description 0006 behaviour: one active run per sync, secret helpers are service-only (ciphertext only), due syncs enqueue once
-- Run with: node scripts/db.mjs test inflow_schema.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
-- dblink opens a second connection that logs in as wb_service, the only session under which worker claims
-- count (private.is_member). Created inside this transaction, so rolled back. The remote transaction is
-- never committed: it is rolled back when dblink closes the connection, so no secret or DEK row survives.
create extension if not exists dblink with schema extensions;
select plan(24);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set module '01900000-0000-7000-8000-0000000e0001'
\set tbl    '01900000-0000-7000-8000-0000000e0002'
\set conn   '01900000-0000-7000-8000-0000000e0003'
\set s_man  '01900000-0000-7000-8000-0000000e0010'
\set s_due  '01900000-0000-7000-8000-0000000e0011'
\set s_fut  '01900000-0000-7000-8000-0000000e0012'
\set s_off  '01900000-0000-7000-8000-0000000e0013'
\set s_r1   '01900000-0000-7000-8000-0000000e0021'
\set s_r2   '01900000-0000-7000-8000-0000000e0022'
\set s_r3   '01900000-0000-7000-8000-0000000e0023'
\set s_r4   '01900000-0000-7000-8000-0000000e0024'
\set s_r5   '01900000-0000-7000-8000-0000000e0025'
\set s_r6   '01900000-0000-7000-8000-0000000e0026'
\set r1     '01900000-0000-7000-8000-0000000e0031'
\set r2     '01900000-0000-7000-8000-0000000e0032'
\set r3     '01900000-0000-7000-8000-0000000e0033'
\set r4     '01900000-0000-7000-8000-0000000e0034'
\set r5     '01900000-0000-7000-8000-0000000e0035'
\set r6     '01900000-0000-7000-8000-0000000e0036'

create function pg_temp.worker_conn() returns text language sql as $$
  -- the server's own network address: pg_hba requires a password (scram) there, which dblink needs
  select format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
                coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database());
$$;

-- Fixtures written as postgres (table owner).
insert into public.modules (id, workspace_id, key, name) values (:'module', :'ws_a', 'inflow_probe', 'Inflow probe');
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name)
values (:'tbl', :'ws_a', :'module', 'inflow_probe', 'Inflow probe', 'inflow_probe');
insert into public.inflow_connections (id, workspace_id, connector_key, name)
values (:'conn', :'ws_a', 'rest', 'Probe REST');
insert into public.inflow_syncs (id, workspace_id, table_id, connection_id, name, stream, trigger, schedule_cron, enabled, next_run_at)
values (:'s_man', :'ws_a', :'tbl', :'conn', 'manual',   'items', 'manual',   null,        true,  null),
       (:'s_due', :'ws_a', :'tbl', :'conn', 'due',      'items', 'schedule', '* * * * *', true,  now() - interval '1 minute'),
       (:'s_fut', :'ws_a', :'tbl', :'conn', 'future',   'items', 'schedule', '* * * * *', true,  now() + interval '1 hour'),
       (:'s_off', :'ws_a', :'tbl', :'conn', 'disabled', 'items', 'schedule', '* * * * *', false, now() - interval '1 minute');

-- 1
insert into public.inflow_runs (workspace_id, sync_id, trigger, status) values (:'ws_a', :'s_man', 'manual', 'running');
select throws_ok(
  format($$insert into public.inflow_runs (workspace_id, sync_id, trigger, status) values (%L, %L, 'manual', 'running')$$,
         :'ws_a', :'s_man'),
  '23505', null, 'one active run per sync');

-- 2
select throws_ok(
  format($$insert into public.inflow_syncs (workspace_id, table_id, connection_id, name, stream, trigger, schedule_cron)
           values (%L, %L, %L, 'no cron', 'items', 'schedule', null)$$, :'ws_a', :'tbl', :'conn'),
  '23514', null, 'schedule syncs need a cron');

-- 3
select is(has_function_privilege('authenticated', 'private.inflow_secret_get(uuid,text)', 'execute'), false,
          'clients cannot read inflow secrets');

-- 4  put, rotate (a new row id each put; one row per name), get — as wb_app with worker claims for Acme
select is(
  (select r from extensions.dblink(pg_temp.worker_conn(), format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
       select private.workspace_key_create('%1$s', 1, '\x01', 'test:v1');
       select set_config('t.id1', private.inflow_secret_put('%1$s', 'api_key', gen_random_uuid(), 1, decode('000000000000000000000001', 'hex'), convert_to('first-value' || repeat('~', 16), 'utf8'))::text, true);
       select set_config('t.id2', private.inflow_secret_put('%1$s', 'api_key', gen_random_uuid(), 1, decode('000000000000000000000001', 'hex'), convert_to('rotated-value' || repeat('~', 16), 'utf8'))::text, true);
       select (current_setting('t.id1') <> current_setting('t.id2'))::text || ':'
              || ((private.inflow_secret_get('%1$s', 'api_key')).id = current_setting('t.id2')::uuid)::text || ':'
              || convert_from(substr((private.inflow_secret_get('%1$s', 'api_key')).ciphertext, 1, 13), 'utf8');$q$, :'ws_a')
   ) as t(r text)),
  'true:true:rotated-value',
  'round trip: each put takes a new row id, a get returns the latest row and its ciphertext');

-- 5  a Globex worker cannot read a Acme secret (written in the same remote transaction under Acme claims)
select throws_ok(
  format($f$select * from extensions.dblink(%L, %L) as t(r text)$f$, pg_temp.worker_conn(), format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
       select private.workspace_key_create('%1$s', 1, '\x01', 'test:v1');
       select private.inflow_secret_put('%1$s', 'api_key', gen_random_uuid(), 1, decode('000000000000000000000001', 'hex'), convert_to('acme-only' || repeat('~', 16), 'utf8'));
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%2$s"}', true);
       select private.inflow_secret_get('%1$s', 'api_key');$q$, :'ws_a', :'globex')),
  '42501', null, 'cross-tenant secret read refused');

-- 6
select is(private.enqueue_due_syncs(), 1, 'only due enabled schedule syncs');

-- 7
select is(private.enqueue_due_syncs(), 0, 'no double enqueue');

-- 8
select is(
  (select string_agg(concat_ws('|', m.message ->> 'kind', m.message ->> 'workspaceId', m.message #>> '{payload,syncId}',
                               (m.message #>> '{payload,runId}') = r.id::text, m.message #>> '{payload,pageNo}',
                               m.message ->> 'idempotencyKey' = r.id::text || ':page:0',
                               m.message ->> 'jobId' = '', m.message ->> 'depth',
                               jsonb_typeof(m.message -> 'rootRunId')), ',')
     from (select message from public.queue_outbox where queue = 'inflow_jobs') m
     left join public.inflow_runs r on r.sync_id = :'s_due' and r.status = 'queued' and r.trigger = 'schedule'),
  'inflow.page|' || :'ws_a' || '|' || :'s_due' || '|t|0|t|t|0|null',
  'message shape');

-- 10 delete removes the secret; a later get returns null (same remote, never-committed transaction)
select is(
  (select r from extensions.dblink(pg_temp.worker_conn(), format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
       select private.workspace_key_create('%1$s', 1, '\x01', 'test:v1');
       select private.inflow_secret_put('%1$s', 'to_delete', gen_random_uuid(), 1, decode('000000000000000000000001', 'hex'), convert_to('v' || repeat('~', 16), 'utf8'));
       select private.inflow_secret_delete('%1$s', 'to_delete');
       select coalesce((private.inflow_secret_get('%1$s', 'to_delete')).id::text, '<null>');$q$, :'ws_a')
   ) as t(r text)),
  '<null>',
  'delete removes the secret');

-- 11 a secret needs a name (a null name would create an unnamed, unreachable secret on every put)
select throws_ok(
  format($f$select * from extensions.dblink(%L, %L) as t(r text)$f$, pg_temp.worker_conn(), format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
       select private.workspace_key_create('%1$s', 1, '\x01', 'test:v1');
       select private.inflow_secret_put('%1$s', null, gen_random_uuid(), 1, decode('000000000000000000000001', 'hex'), convert_to('v' || repeat('~', 16), 'utf8'))::text;$q$, :'ws_a')),
  '22023', null, 'secret name required');

-- 12 page rows always carry a status (the Task 8 fence)
select throws_ok(
  format($$insert into public.inflow_run_pages (workspace_id, run_id, page_no, status)
           select workspace_id, id, 0, null from public.inflow_runs where sync_id = %L$$, :'s_man'),
  '23502', null, 'page status is not null');

-- 13 run history and detail read through covering indexes
select is(
  (select count(*)::int from pg_indexes where schemaname = 'public'
    and indexname in ('inflow_runs_sync_id_idx', 'inflow_run_errors_run_idx')),
  2, 'run history and run error indexes exist');

-- 14 the history index is (workspace_id, sync_id, id desc)
select ok(
  (select indexdef from pg_indexes where schemaname = 'public' and indexname = 'inflow_runs_sync_id_idx') like '%(workspace_id, sync_id, id DESC)',
  'history index is keyed for newest first');

-- Task 11b: the reaper (Rev 7 H9; Rev 7b F6; review: reaped only when no message for the run is left in the outbox).
-- One sync per run (a sync has one active run). Every assertion is on a fixture run or on the fixture workspace,
-- never on the function's global return value.
insert into public.inflow_syncs (id, workspace_id, table_id, connection_id, name, stream, trigger)
select v.id::uuid, :'ws_a', :'tbl', :'conn', 'reap ' || v.id, 'items', 'manual'
  from (values (:'s_r1'), (:'s_r2'), (:'s_r3'), (:'s_r4'), (:'s_r5'), (:'s_r6')) v(id);

-- the message a live run would have queued (delay in seconds)
create function pg_temp.queue_page(run uuid, sync uuid, delay int) returns void language sql as $$
  select private.queue_send('inflow_jobs', jsonb_build_object('workspaceId', :'ws_a'::text, 'kind', 'inflow.page', 'jobId', '',
    'idempotencyKey', run::text || ':page:1', 'depth', 0, 'rootRunId', null,
    'payload', jsonb_build_object('syncId', sync, 'runId', run, 'pageNo', 1)), delay);
$$;

-- fixtures: r1 lost its messages 20 min ago; r2 progressed 5 min ago; r4 queued 20 min ago with page 0 lost;
-- r5 queued now; r3 paused, re-sent 30 s ago, no message; r6 progress 30 min ago but its next page is delayed 1 h
insert into public.inflow_runs (id, workspace_id, sync_id, trigger, status, created_at, started_at, last_progress_at) values
  (:'r1', :'ws_a', :'s_r1', 'manual', 'running', now() - interval '20 minutes', now() - interval '20 minutes', null),
  (:'r2', :'ws_a', :'s_r2', 'manual', 'running', now() - interval '2 hours', now() - interval '2 hours', now() - interval '5 minutes'),
  (:'r3', :'ws_a', :'s_r3', 'manual', 'paused',  now() - interval '20 minutes', now() - interval '20 minutes', now() - interval '30 seconds'),
  (:'r4', :'ws_a', :'s_r4', 'manual', 'queued',  now() - interval '20 minutes', null, null),
  (:'r5', :'ws_a', :'s_r5', 'manual', 'queued',  now(), null, null),
  (:'r6', :'ws_a', :'s_r6', 'manual', 'running', now() - interval '2 hours', now() - interval '2 hours', now() - interval '30 minutes');
select pg_temp.queue_page(:'r6', :'s_r6', 3600);
create temp table reap1 as select private.reap_stale_inflow_runs() as n;

-- 15 a running run with no progress for 20 min and no message left is failed with a stale_run error
select ok((select status = 'failed' and error like 'stale_run%' and finished_at is not null from public.inflow_runs where id = :'r1'),
          'a stale run with no message left is reaped');
-- 16 one inflow.reaped message carrying the run and its sync
select is((select count(*)::int from public.queue_outbox
            where message ->> 'kind' = 'inflow.reaped' and message #>> '{payload,runId}' = :'r1'
              and message #>> '{payload,syncId}' = :'s_r1' and message ->> 'idempotencyKey' = :'r1' || ':reaped'),
          1, 'reap enqueues the reschedule job');
-- 18 reaped once
select private.reap_stale_inflow_runs();
select is((select count(*)::int from public.queue_outbox where message ->> 'kind' = 'inflow.reaped' and message #>> '{payload,runId}' = :'r1'),
          1, 'a second reap does not reap the run again');
-- 19 progress resets the clock
select is((select status from public.inflow_runs where id = :'r2'), 'running', 'progress resets the clock');
-- 20 a queued run whose page-0 message was lost is reaped (clock: created_at); one created now is not
select is((select status from public.inflow_runs where id = :'r4'), 'failed', 'lost page-0 message: a 20 min old queued run is reaped');
select is((select status from public.inflow_runs where id = :'r5'), 'queued', 'a queued run created now is not reaped');
-- 21 (F6) a paused run whose last pause re-send was 30 s ago is not reaped, however old its start
select is((select status from public.inflow_runs where id = :'r3'), 'paused', 'a run paused by capacity for 20 min is not reaped');
-- 22 a run waiting on a delayed retry (message delayed 1 h) is not reaped although last_progress_at is 30 min old
select is((select status from public.inflow_runs where id = :'r6'), 'running', 'a run with a delayed message is not reaped');
-- 23 a paused run that stopped re-sending 16 min ago and has a delayed message is not reaped; without the message it is
update public.inflow_runs set last_progress_at = now() - interval '16 minutes' where id = :'r3';
select pg_temp.queue_page(:'r3', :'s_r3', 3600);
create temp table reap2 as select private.reap_stale_inflow_runs() as n;
select is((select status from public.inflow_runs where id = :'r3'), 'paused', 'a paused run with its message still queued is not reaped');
delete from public.queue_outbox where message #>> '{payload,runId}' = :'r3';
create temp table reap3 as select private.reap_stale_inflow_runs() as n;
select is((select status from public.inflow_runs where id = :'r3'), 'failed', 'a pause that stopped re-sending (no message) is reaped');
-- 24 not callable by clients
select is(has_function_privilege('authenticated', 'private.reap_stale_inflow_runs()', 'execute')
          or has_function_privilege('anon', 'private.reap_stale_inflow_runs()', 'execute'), false,
          'clients cannot call the reaper');

select * from finish();
rollback;
