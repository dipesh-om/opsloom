-- @feature engine
-- @description 0025 invoker due-scan: invokers.next_run_at, schedule_invoker(p_next), enqueue_due_invokers, tick minute and scheduledFor, scheduler_runs
-- Run with: node scripts/db.mjs test invoker_due_scan.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(26);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set wf     '01900000-0000-7000-8000-00000000e001'
\set inv1   '01900000-0000-7000-8000-00000000e701'
\set inv2   '01900000-0000-7000-8000-00000000e702'
\set inv3   '01900000-0000-7000-8000-00000000e703'

create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

insert into public.workflows (workspace_id, id, key, name) values (:'ws_a', :'wf', 'due_w', 'Due W');
insert into public.invokers (workspace_id, id, workflow_id, kind, config) values
  (:'ws_a', :'inv1', :'wf', 'schedule', '{"cron": "*/5 * * * *", "payload": {"x": 1}}'),
  (:'ws_a', :'inv2', :'wf', 'schedule', '{"cron": "0 9 * * *"}'),
  (:'ws_a', :'inv3', :'wf', 'schedule', '{"cron": "*/5 * * * *"}');

-- ---- structure ----
select has_column('public', 'invokers', 'next_run_at', 'invokers.next_run_at exists');
select is((select pg_get_expr(i.indpred, i.indrelid) from pg_index i where i.indexrelid = 'public.invokers_due_idx'::regclass),
          $$((kind = 'schedule'::text) AND enabled AND (next_run_at IS NOT NULL))$$, 'invokers_due_idx is partial on schedule and enabled');
select has_function('private', 'schedule_invoker', array['uuid', 'text', 'timestamp with time zone'], 'schedule_invoker(uuid, text, timestamptz)');
select has_function('private', 'enqueue_due_invokers', 'enqueue_due_invokers exists');
select has_function('private', 'enqueue_invoker_tick', array['uuid', 'bigint'], 'enqueue_invoker_tick(uuid, bigint)');
select hasnt_function('private', 'schedule_invoker', array['uuid', 'text'], 'the old 2-arg schedule_invoker is replaced, not overloaded');
select ok(not has_function_privilege('authenticated', 'private.enqueue_due_invokers()', 'execute')
          and not has_function_privilege('anon', 'private.schedule_invoker(uuid,text,timestamptz)', 'execute')
          and has_function_privilege('wb_app', 'private.enqueue_due_invokers()', 'execute')
          and has_function_privilege('wb_app', 'private.schedule_invoker(uuid,text,timestamptz)', 'execute')
          and has_function_privilege('wb_app', 'private.enqueue_invoker_tick(uuid,bigint)', 'execute'),
          'the invoker functions are executable by wb_app only');

-- ---- schedule / unschedule ----
select private.schedule_invoker(:'inv1', '*/5 * * * *', now() + interval '2 minutes');
select ok((select next_run_at from public.invokers where id = :'inv1') > now() + interval '1 minute',
          'schedule_invoker stores next_run_at');
select private.schedule_invoker(:'inv2', '0 9 * * *', '2030-01-01T03:30:00Z');
select is((select next_run_at from public.invokers where id = :'inv2'), '2030-01-01T03:30:00Z'::timestamptz, 'schedule_invoker stores the given instant');
select is(pg_temp.sqlstate_of($$select private.schedule_invoker('01900000-0000-7000-8000-00000000e702', '0 9 * * *')$$), '22023',
          'a null p_next is refused with 22023');
select private.unschedule_invoker(:'inv1');
select private.unschedule_invoker(:'inv1');  -- idempotent
select ok((select next_run_at is null from public.invokers where id = :'inv1'), 'unschedule_invoker clears next_run_at (twice is a no-op)');

-- ---- tick: minute key and scheduledFor ----
select set_config('t.m', floor(extract(epoch from timestamptz '2026-03-01T04:15:30Z') / 60)::bigint::text, true);
select set_config('t.a', coalesce(private.enqueue_invoker_tick(:'inv1', current_setting('t.m')::bigint)::text, ''), true);
select set_config('t.b', coalesce(private.enqueue_invoker_tick(:'inv1', current_setting('t.m')::bigint)::text, ''), true);
select ok(current_setting('t.a') <> '' and current_setting('t.b') = ''
          and (select count(*) from public.jobs where workspace_id = :'ws_a' and kind = 'invoke'
                and idempotency_key = 'sched:' || :'inv1' || ':' || current_setting('t.m')) = 1,
          'a tick for one minute inserts once, keyed sched:<id>:<given epoch minute>');
select is((select payload ->> 'scheduledFor' from public.jobs where workspace_id = :'ws_a' and kind = 'invoke'
            and idempotency_key = 'sched:' || :'inv1' || ':' || current_setting('t.m')),
          '2026-03-01T04:15:00Z', 'the tick payload carries scheduledFor (the slot minute, UTC ISO)');
select is((select payload -> 'payload' from public.jobs where workspace_id = :'ws_a' and kind = 'invoke'
            and idempotency_key = 'sched:' || :'inv1' || ':' || current_setting('t.m')),
          '{"x": 1}'::jsonb, 'the tick payload still carries config.payload');
select set_config('t.c', coalesce(private.enqueue_invoker_tick(:'inv3')::text, ''), true);
select ok(current_setting('t.c') <> ''
          and (select not (payload ? 'scheduledFor') from public.jobs where workspace_id = :'ws_a' and kind = 'invoke'
                and idempotency_key = 'sched:' || :'inv3' || ':' || floor(extract(epoch from now()) / 60)::bigint),
          'the 1-arg tick keys on the current minute and has no scheduledFor');

-- ---- due scan ----
delete from public.jobs where workspace_id = :'ws_a' and kind in ('invoke', 'invoker.reschedule');
update public.invokers set next_run_at = now() - interval '7 minutes 20 seconds' where id = :'inv1';  -- overdue
update public.invokers set next_run_at = now() + interval '1 hour' where id = :'inv2';                -- not due
update public.invokers set next_run_at = null where id = :'inv3';                                     -- unscheduled
select set_config('t.m1', floor(extract(epoch from (select next_run_at from public.invokers where id = :'inv1')) / 60)::bigint::text, true);
select set_config('t.n', private.enqueue_due_invokers()::text, true);
select is(current_setting('t.n'), '1', 'enqueue_due_invokers fires only the due row');
select ok((select count(*) from public.jobs where workspace_id = :'ws_a' and kind = 'invoke'
            and idempotency_key = 'sched:' || :'inv1' || ':' || current_setting('t.m1')) = 1
          and (select count(*) from public.jobs where workspace_id = :'ws_a' and kind = 'invoke') = 1,
          'the tick is keyed by the SCHEDULED minute (not the scan minute)');
select ok((select next_run_at is null from public.invokers where id = :'inv1')
          and (select next_run_at is not null from public.invokers where id = :'inv2'),
          'next_run_at is cleared for the fired row only');
select is((select payload ->> 'invokerId' from public.jobs where workspace_id = :'ws_a' and kind = 'invoker.reschedule'
            and idempotency_key = 'invoker.reschedule:' || :'inv1' || ':' || current_setting('t.m1')),
          :'inv1', 'an invoker.reschedule job (wb_jobs) is enqueued for the fired row');
select ok((select payload ->> 'after' is not null and queue = 'wb_jobs' from public.jobs
            where workspace_id = :'ws_a' and kind = 'invoker.reschedule'),
          'the reschedule job is on wb_jobs and carries `after`');
select ok(exists (select 1 from public.queue_outbox where workspace_id = :'ws_a' and queue = 'wb_jobs'
                   and message ->> 'kind' = 'invoker.reschedule'),
          'bullmq mode: the reschedule message went through queue_send into the outbox');

-- re-scan: nothing is due (next_run_at is null until the reschedule job sets it) and nothing duplicates
select is(private.enqueue_due_invokers(), 0, 'a re-scan fires nothing');
-- a disabled invoker is skipped even when due
update public.invokers set enabled = false, next_run_at = now() - interval '1 minute' where id = :'inv2';
select is(private.enqueue_due_invokers(), 0, 'a disabled invoker is not scanned');

-- ---- scheduler_runs ----
select has_table('public', 'scheduler_runs', 'scheduler_runs exists');
select ok(not has_table_privilege('authenticated', 'public.scheduler_runs', 'select')
          and not has_table_privilege('anon', 'public.scheduler_runs', 'select')
          and has_table_privilege('wb_app', 'public.scheduler_runs', 'insert')
          and (select relrowsecurity from pg_class where oid = 'public.scheduler_runs'::regclass)
          and not exists (select 1 from pg_attribute where attrelid = 'public.scheduler_runs'::regclass and attname = 'workspace_id'),
          'scheduler_runs is global: RLS on, wb_app only, no client access');
select is(pg_temp.sqlstate_of($$insert into public.scheduler_runs (job, last_status) values ('wb_due_invokers', 'weird')$$), '23514',
          'scheduler_runs.last_status is checked');

select * from finish();
rollback;
