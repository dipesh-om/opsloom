-- @feature platform
-- @description queue_outbox, dead_letters and private.queue_send (0022); the outbox is the only queue (no pgmq)
-- Run with: node scripts/db.mjs test queue_outbox.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(40);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'

create extension if not exists dblink with schema extensions;
create function pg_temp.worker_conn() returns text language sql as $$
  -- a wb_service login (the relay's and runner's own); pg_hba wants a password on the server's own address
  select format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
                coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database());
$$;

create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

-- ---- structure ----
select has_table('public', 'queue_outbox', 'queue_outbox exists');
select has_table('public', 'dead_letters', 'dead_letters exists');
select hasnt_table('private', 'queue_backend', 'there is no queue backend flag (pgmq purged)');
select has_function('private', 'queue_send', array['text', 'jsonb', 'integer'], 'private.queue_send exists');
select is((select array_agg(a.attname::text order by k.ord)
             from pg_index i
             cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
             join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
            where i.indrelid = 'public.queue_outbox'::regclass and i.indisprimary),
          array['workspace_id', 'id'], 'queue_outbox pk starts with workspace_id');
select is((select count(*)::int from pg_indexes
            where schemaname = 'public' and tablename = 'queue_outbox'
              and indexname in ('queue_outbox_dispatch_idx', 'queue_outbox_fairness_idx', 'queue_outbox_repair_idx',
                                'queue_outbox_job_idx', 'queue_outbox_retention_idx')),
          5, 'queue_outbox has the dispatch, fairness, repair, job and retention indexes');
select is(pg_temp.sqlstate_of(format(
  $$insert into public.queue_outbox (workspace_id, queue, message) values (%L, 'nope', '{}')$$, :'ws_a')), '23514',
  'queue_outbox.queue only accepts the known queues');
select ok(not has_function_privilege('anon', 'private.job_has_message(uuid, text, uuid, bigint)', 'execute')
          and not has_function_privilege('authenticated', 'private.job_has_message(uuid, text, uuid, bigint)', 'execute'),
          'job_has_message is not executable by anon or authenticated');
select ok((select relrowsecurity from pg_class where oid = 'public.queue_outbox'::regclass)
          and (select relrowsecurity from pg_class where oid = 'public.dead_letters'::regclass),
          'RLS is enabled on both tables');
select ok(not has_table_privilege('authenticated', 'public.queue_outbox', 'select')
          and not has_table_privilege('anon', 'public.dead_letters', 'select')
          and has_table_privilege('wb_app', 'public.queue_outbox', 'insert')
          and has_table_privilege('wb_app', 'public.dead_letters', 'update'),
          'grants: wb_app DML, no client access');
select ok(not has_function_privilege('authenticated', 'private.queue_send(text, jsonb, integer)', 'execute')
          and has_function_privilege('wb_app', 'private.queue_send(text, jsonb, integer)', 'execute'),
          'queue_send executes for wb_app only');

-- ---- state check ----
select is(pg_temp.sqlstate_of(format(
  $$insert into public.queue_outbox (workspace_id, queue, message, state) values (%L, 'wb_jobs', '{}', 'weird')$$,
  :'ws_a')), '23514', 'queue_outbox.state is checked');
select is(pg_temp.sqlstate_of(format(
  $$insert into public.dead_letters (workspace_id, queue, source_queue, message) values (%L, 'wb_jobs', 'wb_jobs', '{}')$$,
  :'ws_a')), '23514', 'dead_letters.queue is checked');

-- ---- queue_send ----
select is((select count(*) from pg_extension where extname in ('pgmq', 'pg_cron'))::int, 0, 'pgmq and pg_cron are not installed');
select private.queue_send('wb_jobs', jsonb_build_object('workspaceId', :'ws_a', 'kind', 'x',
  'jobId', 'aaaaaaaa-0000-0000-0000-0000000000f1'), 90);
select private.queue_send('inflow_jobs', jsonb_build_object('workspaceId', :'ws_a', 'kind', 'inflow.page', 'jobId', ''), 0);
select is((select job_id::text || '|' || state || '|' || generation || '|' || (available_at > now() + interval '80 seconds')
             from public.queue_outbox where queue = 'wb_jobs'),
          'aaaaaaaa-0000-0000-0000-0000000000f1|pending|0|true',
          'outbox row with job_id, pending, generation 0 and delayed available_at');
select is((select workspace_id::text || '|' || coalesce(job_id::text, 'null') || '|' || (available_at <= now())
             from public.queue_outbox where queue = 'inflow_jobs'),
          :'ws_a' || '|null|true', 'ledger-less message has no job_id and is available now');
select is((select message ->> 'kind' from public.queue_outbox where queue = 'wb_jobs'), 'x', 'the message is stored whole');
select is(pg_temp.sqlstate_of($$select private.queue_send('wb_platform', '{"kind":"platform.x"}', 0)$$), '22023',
          'a message without workspaceId is refused');
select is(pg_temp.sqlstate_of($$select private.queue_send('wb_platform', '{"workspaceId":"nope"}', 0)$$), '22023',
          'a malformed workspaceId is refused');
select set_config('t.eo', private.wb_enqueue_once(:'ws_a', 'wb_jobs', 'k', 'qo:2', '{}')::text, true);
select ok(current_setting('t.eo') is not null and current_setting('t.eo') <> '',
          'wb_enqueue_once returns non-null');
select ok((select msg_id is null from public.jobs where workspace_id = :'ws_a' and idempotency_key = 'qo:2')
          and exists (select 1 from public.queue_outbox o join public.jobs j on j.id = o.job_id and j.workspace_id = o.workspace_id
                       where j.idempotency_key = 'qo:2'),
          'jobs.msg_id stays null and the outbox row carries the job id');
select ok(private.wb_enqueue_once(:'ws_a', 'wb_jobs', 'k', 'qo:2', '{}') is null, 'a repeated key is still a no-op');
update public.jobs set status = 'done', phase = 'done' where workspace_id = :'ws_a' and idempotency_key = 'qo:1';
select is(private.reconcile_jobs(), 0, 'reconcile_jobs does not re-send a job that has an outbox row');

-- ---- reap_stale_inflow_runs and enqueue_due_syncs ----
insert into public.modules (id, workspace_id, key, name) values ('01900000-0000-7000-8000-0000000f0001', :'ws_a', 'qo_probe', 'QO probe');
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name)
values ('01900000-0000-7000-8000-0000000f0002', :'ws_a', '01900000-0000-7000-8000-0000000f0001', 'qo_probe', 'QO probe',
        'qo_probe');
insert into public.inflow_connections (id, workspace_id, connector_key, name)
values ('01900000-0000-7000-8000-0000000f0003', :'ws_a', 'rest', 'QO REST');
insert into public.inflow_syncs (id, workspace_id, table_id, connection_id, name, stream, trigger, schedule_cron, enabled, next_run_at) values
  ('01900000-0000-7000-8000-0000000f0011', :'ws_a', '01900000-0000-7000-8000-0000000f0002', '01900000-0000-7000-8000-0000000f0003', 'stale',  'items', 'manual', null, true, null),
  ('01900000-0000-7000-8000-0000000f0012', :'ws_a', '01900000-0000-7000-8000-0000000f0002', '01900000-0000-7000-8000-0000000f0003', 'queued', 'items', 'manual', null, true, null),
  ('01900000-0000-7000-8000-0000000f0013', :'ws_a', '01900000-0000-7000-8000-0000000f0002', '01900000-0000-7000-8000-0000000f0003', 'due',    'items', 'schedule', '* * * * *', true, now() - interval '1 minute');
insert into public.inflow_runs (id, workspace_id, sync_id, trigger, status, created_at, started_at, last_progress_at) values
  ('01900000-0000-7000-8000-0000000f0021', :'ws_a', '01900000-0000-7000-8000-0000000f0011', 'manual', 'running', now() - interval '2 hours', now() - interval '2 hours', now() - interval '20 minutes'),
  ('01900000-0000-7000-8000-0000000f0022', :'ws_a', '01900000-0000-7000-8000-0000000f0012', 'manual', 'running', now() - interval '2 hours', now() - interval '2 hours', now() - interval '20 minutes');
-- run ...22 still has a live outbox message (the page it waits for); run ...21 has none
select private.queue_send('inflow_jobs', jsonb_build_object('workspaceId', :'ws_a', 'kind', 'inflow.page', 'jobId', '',
  'payload', jsonb_build_object('syncId', '01900000-0000-7000-8000-0000000f0012', 'runId', '01900000-0000-7000-8000-0000000f0022', 'pageNo', 1)), 0);
select private.reap_stale_inflow_runs();
select ok((select status = 'failed' and error like 'stale_run%' from public.inflow_runs where id = '01900000-0000-7000-8000-0000000f0021'),
          'a stale run with no outbox message is reaped');
select is((select count(*)::int from public.queue_outbox where queue = 'inflow_jobs' and message ->> 'kind' = 'inflow.reaped'
            and message #>> '{payload,runId}' = '01900000-0000-7000-8000-0000000f0021' and state = 'pending'),
          1, 'the reaped message lands in the outbox');
select is((select status from public.inflow_runs where id = '01900000-0000-7000-8000-0000000f0022'), 'running',
          'a stale run with a live outbox message is not reaped');
select private.enqueue_due_syncs();
select is((select count(*)::int from public.inflow_runs where sync_id = '01900000-0000-7000-8000-0000000f0013' and status = 'queued'), 1,
          'enqueue_due_syncs creates the queued run');
select is((select count(*)::int from public.queue_outbox o join public.inflow_runs r on r.workspace_id = o.workspace_id
            where r.sync_id = '01900000-0000-7000-8000-0000000f0013' and o.queue = 'inflow_jobs' and o.job_id is null
              and o.state = 'pending' and o.message ->> 'kind' = 'inflow.page' and o.message #>> '{payload,runId}' = r.id::text),
          1, 'enqueue_due_syncs writes the page-0 outbox row');
select is((select count(*)::int from pg_tables where schemaname = 'public' and tablename in ('queue_ready', 'queue_depth_samples', 'worker_leases')), 0,
          'the pgmq-era flag, sample and lease tables are gone');

-- ---- tenant wall ----
insert into public.queue_outbox (workspace_id, queue, message) values (:'globex', 'wb_jobs', '{"workspaceId":"x"}');
insert into public.dead_letters (workspace_id, queue, source_queue, message) values
  (:'ws_a', 'wb_dlq', 'wb_events', '{}'), (:'globex', 'wb_dlq', 'wb_events', '{}');
set local role wb_app;
select set_config('request.jwt.claims', json_build_object('sub', :'zed', 'role', 'authenticated')::text, true);
select set_config('t.w1', (select count(*) from public.queue_outbox where workspace_id = :'ws_a')::text, true);
select set_config('t.w2', (select count(*) from public.dead_letters where workspace_id = :'ws_a')::text, true);
select set_config('t.w3', pg_temp.sqlstate_of(format(
  $$insert into public.queue_outbox (workspace_id, queue, message) values (%L, 'wb_jobs', '{}')$$, :'ws_a')), true);
select set_config('t.w4', pg_temp.sqlstate_of(format(
  $$insert into public.dead_letters (workspace_id, queue, source_queue, message) values (%L, 'wb_dlq', 'wb_jobs', '{}')$$, :'ws_a')), true);
select set_config('t.w5', (select count(*) from public.queue_outbox)::text, true);
reset role;
select is(current_setting('t.w1'), '0', 'zed (Globex) sees no Acme outbox rows');
select is(current_setting('t.w2') || '|' || current_setting('t.w5'), '0|1', 'zed (Globex) sees no Acme dead letters, and exactly her own outbox row');
select is(current_setting('t.w3') || '|' || current_setting('t.w4'), '42501|42501', 'zed (Globex) cannot write either table in Acme');

-- ---- retention ----
insert into public.queue_outbox (workspace_id, queue, message, state, created_at, dispatched_at, consumed_at) values
  (:'ws_a', 'wb_jobs', '{"t":"old-consumed"}',  'consumed',   now() - interval '3 days', now() - interval '3 days', now() - interval '2 days'),
  (:'ws_a', 'wb_jobs', '{"t":"old-cancelled"}', 'cancelled',  now() - interval '3 days', null, null),
  (:'ws_a', 'wb_jobs', '{"t":"new-consumed"}',  'consumed',   now() - interval '1 hour', now() - interval '1 hour', now() - interval '1 hour'),
  (:'ws_a', 'wb_jobs', '{"t":"old-pending"}',   'pending',    now() - interval '3 days', null, null),
  (:'ws_a', 'wb_jobs', '{"t":"old-dispatched"}','dispatched', now() - interval '3 days', now() - interval '3 days', null),
  (:'ws_a', 'wb_jobs', '{"t":"old-dead"}',      'dead',       now() - interval '3 days', now() - interval '3 days', null);
select private.wb_housekeeping();
select is((select string_agg(message ->> 't', ',' order by message ->> 't') from public.queue_outbox where message ? 't'),
          'new-consumed,old-dead,old-dispatched,old-pending',
          'wb_housekeeping deletes only consumed and cancelled rows older than 24 h');

-- ---- reconcile_jobs re-sends a job with no outbox row ----
insert into public.jobs (workspace_id, kind, queue, idempotency_key, payload)
values (:'ws_a', 'k', 'wb_jobs', 'qo:rc', '{}');
select private.reconcile_jobs();
select ok(exists (select 1 from public.queue_outbox o join public.jobs j on j.id = o.job_id and j.workspace_id = o.workspace_id
                   where j.workspace_id = :'ws_a' and j.idempotency_key = 'qo:rc' and o.state = 'pending'),
          'reconcile_jobs re-sends a job with no message through the outbox');

-- ---- the relay's and runner's definer helpers (claims '{}' sees no tenant row through tenant_wall) ----
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'private' and p.proname in ('queue_outbox_claim', 'queue_outbox_mark_dispatched', 'queue_outbox_state')
              and p.prosecdef and p.proconfig @> array['search_path=""']),
          3, 'claim, mark_dispatched and state are security definer with search_path ''''');
select ok(not has_function_privilege('anon', 'private.queue_outbox_claim(text, double precision, integer)', 'execute')
          and not has_function_privilege('authenticated', 'private.queue_outbox_claim(text, double precision, integer)', 'execute')
          and not has_function_privilege('anon', 'private.queue_outbox_mark_dispatched(uuid[], uuid[], integer[])', 'execute')
          and not has_function_privilege('authenticated', 'private.queue_outbox_mark_dispatched(uuid[], uuid[], integer[])', 'execute')
          and not has_function_privilege('anon', 'private.queue_outbox_state(uuid, uuid)', 'execute')
          and not has_function_privilege('authenticated', 'private.queue_outbox_state(uuid, uuid)', 'execute'),
          'anon and authenticated cannot execute the outbox helpers');
select ok(has_function_privilege('wb_app', 'private.queue_outbox_claim(text, double precision, integer)', 'execute')
          and has_function_privilege('wb_app', 'private.queue_outbox_mark_dispatched(uuid[], uuid[], integer[])', 'execute')
          and has_function_privilege('wb_app', 'private.queue_outbox_state(uuid, uuid)', 'execute'),
          'wb_app can execute the outbox helpers');
-- a login that is not wb_service (this session is postgres) gets nothing and writes nothing, though pending rows exist
select ok(exists (select 1 from public.queue_outbox where state = 'pending' and queue = 'wb_jobs'), 'fixture: pending rows exist');
select is((select (select count(*) from private.queue_outbox_claim('wb_jobs', 100000, 100))::text || '|'
                  || (select private.queue_outbox_mark_dispatched(array_agg(workspace_id), array_agg(id), array_agg(generation))
                        from public.queue_outbox where state = 'pending' and queue = 'wb_jobs')::text || '|'
                  || (select count(*) from private.queue_outbox_state(:'ws_a', (select id from public.queue_outbox limit 1)))::text),
          '0|0|0', 'the helpers do nothing for a login that is not wb_service');
-- as the real relay: wb_service login, role wb_app, claims '{}' (everything in one remote transaction, rolled back by dblink)
select is(
  (select r from extensions.dblink(pg_temp.worker_conn(), format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{}', true);
       select private.queue_send('wb_maintenance', jsonb_build_object('workspaceId', '%1$s', 'kind', 'qo_claim', 'jobId', ''), 0);
       select set_config('t.id',  (select c.id::text from private.queue_outbox_claim('wb_maintenance', 60, 1000) c where c.message ->> 'kind' = 'qo_claim'), true);
       select set_config('t.n',   (select count(*) from private.queue_outbox_claim('wb_maintenance', 60, 1000) c where c.message ->> 'kind' = 'qo_claim')::text, true);
       select set_config('t.s1',  private.queue_outbox_mark_dispatched(array['%1$s']::uuid[], array[current_setting('t.id')]::uuid[], array[5])::text, true);
       select set_config('t.s2',  (select state || '/' || generation from private.queue_outbox_state('%1$s', current_setting('t.id')::uuid)), true);
       select set_config('t.m1',  private.queue_outbox_mark_dispatched(array['%1$s']::uuid[], array[current_setting('t.id')]::uuid[], array[0])::text, true);
       select set_config('t.s3',  (select state || '/' || generation from private.queue_outbox_state('%1$s', current_setting('t.id')::uuid)), true);
       select set_config('t.m2',  private.queue_outbox_mark_dispatched(array['%1$s']::uuid[], array[current_setting('t.id')]::uuid[], array[0])::text, true);
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
       update public.queue_outbox set state = 'pending', generation = generation + 1, dispatched_at = null
        where workspace_id = '%1$s' and id = current_setting('t.id')::uuid;
       select set_config('request.jwt.claims', '{}', true);
       select set_config('t.m3',  private.queue_outbox_mark_dispatched(array['%1$s']::uuid[], array[current_setting('t.id')]::uuid[], array[0])::text, true);
       select concat_ws('|', current_setting('t.n'), current_setting('t.s1'), current_setting('t.s2'), current_setting('t.m1'),
                        current_setting('t.s3'), current_setting('t.m2'), current_setting('t.m3'),
                        (select state || '/' || generation from private.queue_outbox_state('%1$s', current_setting('t.id')::uuid)));$q$,
       :'ws_a')) as t(r text)),
  '1|0|pending/0|1|dispatched/0|0|0|pending/1',
  'wb_app with empty claims claims one row, marks it dispatched; a stale or repeated generation marks nothing and a replayed (newer) row is not overwritten');

select * from finish();
rollback;
