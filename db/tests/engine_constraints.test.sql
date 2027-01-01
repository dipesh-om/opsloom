-- @feature engine
-- @description 0003 engine invariants: locked published graphs, one draft, one initial state, cron enqueue helpers, wb_enqueue_once
-- Run with: node scripts/db.mjs test engine_constraints.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(44);

\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set wf     '01900000-0000-7000-8000-00000000d001'
\set v1     '01900000-0000-7000-8000-00000000d101'
\set v2     '01900000-0000-7000-8000-00000000d102'
\set s1a    '01900000-0000-7000-8000-00000000d201'
\set s1b    '01900000-0000-7000-8000-00000000d202'
\set s2a    '01900000-0000-7000-8000-00000000d203'
\set s2b    '01900000-0000-7000-8000-00000000d204'
\set t1     '01900000-0000-7000-8000-00000000d301'
\set t2     '01900000-0000-7000-8000-00000000d302'
\set tm1    '01900000-0000-7000-8000-00000000d401'
\set run    '01900000-0000-7000-8000-00000000d501'
\set rtdue  '01900000-0000-7000-8000-00000000d601'
\set rtfut  '01900000-0000-7000-8000-00000000d602'
\set rtcan  '01900000-0000-7000-8000-00000000d603'
\set rtpre  '01900000-0000-7000-8000-00000000d604'
\set inv    '01900000-0000-7000-8000-00000000d701'

-- Fixture (as postgres): workflow W in Acme; v1 built as a draft, then published; v2 draft.
insert into public.workflows (workspace_id, id, key, name) values (:'ws_a', :'wf', 'eng_w', 'Engine W');
insert into public.workflow_versions (workspace_id, id, workflow_id, version) values (:'ws_a', :'v1', :'wf', 1);
insert into public.states (workspace_id, id, version_id, key, name, kind) values
  (:'ws_a', :'s1a', :'v1', 'start', 'Start', 'initial'),
  (:'ws_a', :'s1b', :'v1', 'done', 'Done', 'final');
insert into public.transitions (workspace_id, id, version_id, key, name, from_state_id, to_state_id) values
  (:'ws_a', :'t1', :'v1', 'go', 'Go', :'s1a', :'s1b');
insert into public.state_timers (workspace_id, id, version_id, state_id, key, after_minutes, action, transition_key) values
  (:'ws_a', :'tm1', :'v1', :'s1a', 'nudge', 30, 'fire_transition', 'go');
update public.workflow_versions set status = 'published', published_at = now() where workspace_id = :'ws_a' and id = :'v1';
update public.workflows set published_version_id = :'v1' where workspace_id = :'ws_a' and id = :'wf';
insert into public.workflow_versions (workspace_id, id, workflow_id, version) values (:'ws_a', :'v2', :'wf', 2);
insert into public.states (workspace_id, id, version_id, key, name, kind) values
  (:'ws_a', :'s2a', :'v2', 'start', 'Start', 'initial'),
  (:'ws_a', :'s2b', :'v2', 'done', 'Done', 'final');
insert into public.transitions (workspace_id, id, version_id, key, name, from_state_id, to_state_id) values
  (:'ws_a', :'t2', :'v2', 'go', 'Go', :'s2a', :'s2b');

insert into public.workflow_runs (workspace_id, id, run_no, workflow_id, version_id, current_state_id)
values (:'ws_a', :'run', 1, :'wf', :'v1', :'s1a');
insert into public.run_timers (workspace_id, id, run_id, timer_id, due_at, status) values
  (:'ws_a', :'rtdue', :'run', :'tm1', now() - interval '1 minute', 'pending'),
  (:'ws_a', :'rtfut', :'run', :'tm1', now() + interval '1 hour', 'pending'),
  (:'ws_a', :'rtcan', :'run', :'tm1', now() - interval '1 minute', 'cancelled');
insert into public.invokers (workspace_id, id, workflow_id, kind, config) values
  (:'ws_a', :'inv', :'wf', 'schedule', '{"cron": "*/5 * * * *", "payload": {"x": 1}}');
insert into public.events (workspace_id, source, type) values (:'ws_a', 'webhook', 'webhook');

-- Messages on wb_jobs carrying one idempotency key. (Function results are captured with set_config before
-- asserting: a subquery in the calling statement would not see the function's writes.)
create function pg_temp.msgs(p_key text) returns bigint language sql as $$
  select count(*) from public.queue_outbox where queue = 'wb_jobs' and message ->> 'idempotencyKey' = p_key;
$$;
create function pg_temp.jobs_with(p_key text) returns bigint language sql as $$
  select count(*) from public.jobs where workspace_id = 'acacacac-0000-0000-0000-000000000001' and idempotency_key = p_key;
$$;

-- ---------------------------------------------------------------------------
-- Locked published graphs, one draft, one initial state, checks
-- ---------------------------------------------------------------------------
-- 1
select throws_ok(
  $$insert into public.states (workspace_id, version_id, key, name) values (:'ws_a', :'v1', 'extra', 'Extra')$$,
  'PT409', 'workflow_locked', 'inserting a state into a published version raises workflow_locked');
-- 2
select throws_ok(
  $$update public.transitions set name = 'Go now' where workspace_id = :'ws_a' and id = :'t1'$$,
  'PT409', 'workflow_locked', 'updating a transition of a published version raises workflow_locked');
select lives_ok(
  $$update public.transitions set name = 'Go now' where workspace_id = :'ws_a' and id = :'t2'$$,
  'updating a transition of a draft version succeeds');
-- 1b (delete path, state_timers)
select throws_ok(
  $$delete from public.state_timers where workspace_id = :'ws_a' and id = :'tm1'$$,
  'PT409', 'workflow_locked', 'deleting a state timer of a published version raises workflow_locked');
-- 1c (direct delete of a published state is not a cascade; moving a draft row into a published version is an edit)
select throws_ok(
  $$delete from public.states where workspace_id = :'ws_a' and id = :'s1b'$$,
  'PT409', 'workflow_locked', 'deleting a state of a published version directly raises workflow_locked');
select throws_ok(
  $$update public.transitions set version_id = :'v1', key = 'go_moved' where workspace_id = :'ws_a' and id = :'t2'$$,
  'PT409', 'workflow_locked', 'moving a draft transition into a published version raises workflow_locked');
-- 3
select throws_ok(
  $$insert into public.workflow_versions (workspace_id, workflow_id, version) values (:'ws_a', :'wf', 3)$$,
  '23505', null, 'a second draft version of one workflow violates the one-draft unique');
-- 4
select throws_ok(
  $$insert into public.states (workspace_id, version_id, key, name, kind) values (:'ws_a', :'v2', 'start2', 'Start 2', 'initial')$$,
  '23505', null, 'a second initial state in one version violates the one-initial unique');
-- 5
select throws_ok(
  $$insert into public.state_timers (workspace_id, version_id, state_id, key, after_minutes, action)
    values (:'ws_a', :'v2', :'s2a', 'zero', 0, 'notify')$$,
  '23514', null, 'state_timers.after_minutes = 0 violates the after_minutes > 0 check');

-- ---------------------------------------------------------------------------
-- private.wb_enqueue_once (Rev 7b F5)
-- ---------------------------------------------------------------------------
-- 15a
select has_function('private', 'wb_enqueue_once', array['uuid', 'text', 'text', 'text', 'jsonb', 'timestamp with time zone', 'uuid', 'text', 'text', 'uuid'],
  'wb_enqueue_once defined in 0003 (F5)');
-- 15b
select set_config('t.eo1', coalesce(private.wb_enqueue_once(:'ws_a', 'wb_jobs', 'notify', 'eo:1', '{}')::text, ''), true);
select ok(
  current_setting('t.eo1') <> ''
  and pg_temp.jobs_with('eo:1') = 1
  and pg_temp.msgs('eo:1') = 1
  and (select message from public.queue_outbox where queue = 'wb_jobs' and message ->> 'idempotencyKey' = 'eo:1')
      = (select jsonb_build_object('workspaceId', j.workspace_id, 'kind', 'notify', 'jobId', j.id, 'idempotencyKey', 'eo:1',
                                   'depth', 0, 'rootRunId', null, 'payload', '{}'::jsonb)
         from public.jobs j where j.workspace_id = :'ws_a' and j.idempotency_key = 'eo:1'),
  'first call inserts and sends');
-- 15c
select set_config('t.eo1b', coalesce(private.wb_enqueue_once(:'ws_a', 'wb_jobs', 'notify', 'eo:1', '{}')::text, ''), true);
select ok(
  current_setting('t.eo1b') = ''
  and pg_temp.jobs_with('eo:1') = 1 and pg_temp.msgs('eo:1') = 1,
  'second call sends nothing');
-- 15d
select private.wb_enqueue_once(:'ws_a', 'wb_jobs', 'notify', 'eo:2', '{}', now() + interval '60 seconds');
select ok(
  (select available_at from public.queue_outbox where message ->> 'idempotencyKey' = 'eo:2') >= now() + interval '59 seconds',
  'run_after delays the message');
-- 15e
select ok(
  not has_function_privilege('authenticated', 'private.wb_enqueue_once(uuid,text,text,text,jsonb,timestamptz,uuid,text,text,uuid)', 'execute')
  and not has_function_privilege('anon', 'private.wb_enqueue_once(uuid,text,text,text,jsonb,timestamptz,uuid,text,text,uuid)', 'execute')
  and has_function_privilege('wb_app', 'private.wb_enqueue_once(uuid,text,text,text,jsonb,timestamptz,uuid,text,text,uuid)', 'execute'),
  'not callable by clients');

-- ---------------------------------------------------------------------------
-- Invoker tick (Task 1 #6, Task 16b #20)
-- ---------------------------------------------------------------------------
select set_config('t.tick1', coalesce(private.enqueue_invoker_tick(:'inv')::text, ''), true);
select set_config('t.tick2', coalesce(private.enqueue_invoker_tick(:'inv')::text, ''), true);
-- 6
select ok(
  (select count(*) from public.jobs
    where workspace_id = :'ws_a' and kind = 'invoke' and idempotency_key like 'sched:' || :'inv' || ':%') = 1
  and (select count(*) from public.queue_outbox
        where queue = 'wb_jobs' and message ->> 'kind' = 'invoke' and message ->> 'idempotencyKey' like 'sched:' || :'inv' || ':%') = 1
  and (select idempotency_key from public.jobs where workspace_id = :'ws_a' and kind = 'invoke')
      = 'sched:' || :'inv' || ':' || (floor(extract(epoch from now()) / 60))::bigint,
  'enqueue_invoker_tick twice in one minute: one sched:<invoker>:<epoch minute> jobs row and one wb_jobs message');
-- 20
select ok(
  current_setting('t.tick1') <> '' and current_setting('t.tick2') = '',
  'invoker tick sends only when inserted');

-- ---------------------------------------------------------------------------
-- Due timers (Task 1 #7, Task 16b #16–19)
-- ---------------------------------------------------------------------------
select set_config('t.sweep1', private.enqueue_due_timers()::text, true);
select set_config('t.sweep2', private.enqueue_due_timers()::text, true);
-- 16
select is(current_setting('t.sweep1'), '1', 'due timer enqueued');
-- 7
select ok(
  (select array_agg(idempotency_key) from public.jobs where workspace_id = :'ws_a' and kind = 'timer')
    = array['timer:' || :'rtdue']
  and (select status from public.run_timers where workspace_id = :'ws_a' and id = :'rtfut') = 'pending'
  and (select status from public.run_timers where workspace_id = :'ws_a' and id = :'rtcan') = 'cancelled',
  'enqueue_due_timers enqueues exactly the pending due timer (not the future one, not the cancelled one) with key timer:<id>');
-- 17
select is(current_setting('t.sweep2'), '0', 'second call returns 0');
-- 18
select ok(
  pg_temp.msgs('timer:' || :'rtdue') = 1 and pg_temp.jobs_with('timer:' || :'rtdue') = 1
  and (select status from public.run_timers where workspace_id = :'ws_a' and id = :'rtdue') = 'enqueued',
  'one job, one message, timer enqueued');
-- 19
insert into public.run_timers (workspace_id, id, run_id, timer_id, due_at, status)
values (:'ws_a', :'rtpre', :'run', :'tm1', now() - interval '2 minutes', 'pending');
insert into public.jobs (workspace_id, kind, queue, idempotency_key) values (:'ws_a', 'timer', 'wb_jobs', 'timer:' || :'rtpre');
select set_config('t.sweep3', private.enqueue_due_timers()::text, true);
select ok(
  current_setting('t.sweep3') = '0'
  and pg_temp.msgs('timer:' || :'rtpre') = 0 and pg_temp.jobs_with('timer:' || :'rtpre') = 1
  and (select status from public.run_timers where workspace_id = :'ws_a' and id = :'rtpre') = 'enqueued',
  'send only when inserted');

-- ---------------------------------------------------------------------------
-- schedule helpers (Task 1 #8): pg_cron is purged; the helpers are no-ops (S2 SystemSchedulers schedules app-side)
-- ---------------------------------------------------------------------------
select lives_ok($$select private.schedule_invoker('00000000-0000-0000-0000-000000000000', '*/5 * * * *', now())$$,
  'schedule_invoker on an unknown invoker is a callable no-op (scheduling is app-side)');
select lives_ok($$select private.unschedule_invoker('00000000-0000-0000-0000-000000000000')$$,
  'unschedule_invoker is a callable no-op');

-- ---------------------------------------------------------------------------
-- Grants and tenant wall (Task 1 #9, #10)
-- ---------------------------------------------------------------------------
-- 9
select ok(
  not has_function_privilege('authenticated', 'private.enqueue_invoker_tick(uuid,bigint)', 'execute')
  and not has_function_privilege('anon', 'private.webhook_invoker(uuid)', 'execute')
  and has_function_privilege('wb_app', 'private.webhook_invoker(uuid)', 'execute')
  and has_function_privilege('wb_app', 'private.enqueue_invoker_tick(uuid,bigint)', 'execute'),
  'enqueue_invoker_tick and webhook_invoker are not executable by authenticated/anon, only by wb_app');
-- 10
select set_config('t.ws_a_rows',
  ((select count(*) from public.jobs where workspace_id = :'ws_a')
   + (select count(*) from public.events where workspace_id = :'ws_a')
   + (select count(*) from public.workflow_runs where workspace_id = :'ws_a'))::text, true);
set local role wb_app;
select set_config('request.jwt.claims', json_build_object('sub', :'zed', 'role', 'authenticated')::text, true);
select set_config('t.globex_sees',
  ((select count(*) from public.jobs where workspace_id = :'ws_a')
   + (select count(*) from public.events where workspace_id = :'ws_a')
   + (select count(*) from public.workflow_runs where workspace_id = :'ws_a'))::text, true);
select set_config('request.jwt.claims', json_build_object('sub', '16161616-1616-1616-1616-161616161616', 'role', 'authenticated')::text, true);
select set_config('t.ws_a_sees',
  ((select count(*) from public.jobs where workspace_id = :'ws_a')
   + (select count(*) from public.events where workspace_id = :'ws_a')
   + (select count(*) from public.workflow_runs where workspace_id = :'ws_a'))::text, true);
select set_config('request.jwt.claims', '', true);
reset role;
select ok(
  current_setting('t.ws_a_rows')::int > 0 and current_setting('t.globex_sees') = '0',
  'wb_app with Globex claims sees 0 jobs / events / workflow_runs rows of Acme');
select is(current_setting('t.ws_a_sees'), current_setting('t.ws_a_rows'),
  'control: wb_app with Acme member claims sees all of those Acme rows');

-- ---------------------------------------------------------------------------
-- Task 6b: private.reconcile_jobs() (N's 0007 body; D's rules, 02 §2 Rev 7 reconcile)
-- ---------------------------------------------------------------------------
-- flush what earlier assertions left without a message (rtpre's job above), so the counts below are exact.
-- Fragile: reconcile_jobs walks candidates with for update skip locked, so under concurrent writers a locked row is
-- skipped and this flush (and the exact counts after it) can miss it; fine here, the transaction is private.
select private.reconcile_jobs();
-- 11
insert into public.jobs (workspace_id, id, kind, queue, idempotency_key, phase, status, run_after)
values (:'ws_a', '01900000-0000-7000-8000-00000000d801', 'webhook', 'wb_jobs', 'rec:pending', 'pending', 'pending', now() - interval '5 minutes');
select is(private.reconcile_jobs(), 1, 'pending job without a message is re-enqueued');
select is((select count(*)::int from public.queue_outbox where message ->> 'jobId' = '01900000-0000-7000-8000-00000000d801'), 1,
  'the re-enqueued job has exactly one message');
-- 12
select is(private.reconcile_jobs(), 0, 're-enqueued once: the second run touches nothing');
-- 13
insert into public.jobs (workspace_id, id, kind, queue, idempotency_key, phase, status, run_after, updated_at)
values (:'ws_a', '01900000-0000-7000-8000-00000000d802', 'connector', 'wb_jobs', 'rec:stale', 'in_flight', 'pending', now() - interval '4 minutes', now() - interval '4 minutes'),
       (:'ws_a', '01900000-0000-7000-8000-00000000d803', 'connector', 'wb_jobs', 'rec:fresh', 'in_flight', 'pending', now() - interval '10 seconds', now() - interval '10 seconds');
select is(private.reconcile_jobs(), 1, 'reconcile_jobs touches only the stale in_flight job');
select ok(
  (select phase from public.jobs where id = '01900000-0000-7000-8000-00000000d802') = 'reconcile'
  and (select count(*) from public.queue_outbox where message ->> 'jobId' = '01900000-0000-7000-8000-00000000d802') = 1
  and (select phase from public.jobs where id = '01900000-0000-7000-8000-00000000d803') = 'in_flight'
  and (select count(*) from public.queue_outbox where message ->> 'jobId' = '01900000-0000-7000-8000-00000000d803') = 0,
  'stale in_flight -> reconcile with one message; an in_flight row updated 10 s ago is untouched');
-- 14
select ok(not has_function_privilege('authenticated', 'private.reconcile_jobs()', 'execute')
  and not has_function_privilege('anon', 'private.reconcile_jobs()', 'execute')
  and not has_function_privilege('public', 'private.reconcile_jobs()', 'execute'),
  'private.reconcile_jobs() is not executable by authenticated, anon or public');

-- 15 (Rev 7 H4, Task 7b)
select hasnt_column('public', 'workflows', 'run_counter', 'run_no comes from a sequence');

-- (Task 12b, Rev 5/5a) effects and start checks are arrays of at most 10 items
select throws_ok(
  $$update public.transitions set commit_effects = '{}' where workspace_id = :'ws_a' and id = :'t2'$$,
  '23514', null, 'transitions.commit_effects must be a JSON array');
select throws_ok(
  $$update public.transitions set commit_effects = (select jsonb_agg(i) from generate_series(1, 11) i) where workspace_id = :'ws_a' and id = :'t2'$$,
  '23514', null, 'transitions.commit_effects holds at most 10 effects');
select lives_ok(
  $$update public.transitions set commit_effects = (select jsonb_agg(i) from generate_series(1, 10) i) where workspace_id = :'ws_a' and id = :'t2'$$,
  'ten effects are fine');
select throws_ok(
  $$update public.workflow_versions set start_checks = '"x"' where workspace_id = :'ws_a' and id = :'v2'$$,
  '23514', null, 'workflow_versions.start_checks must be a JSON array');
select throws_ok(
  $$update public.workflow_versions set start_effects = '{}' where workspace_id = :'ws_a' and id = :'v2'$$,
  '23514', null, 'workflow_versions.start_effects must be a JSON array');
select throws_ok(
  $$update public.workflow_versions set start_effects = (select jsonb_agg(i) from generate_series(1, 11) i) where workspace_id = :'ws_a' and id = :'v2'$$,
  '23514', null, 'workflow_versions.start_effects holds at most 10 effects');
select has_column('public', 'table_workflows', 'start_effects', 'table_workflows.start_effects exists');
select is(
  (select count(*)::int from pg_constraint where conrelid = 'public.table_workflows'::regclass
     and conname in ('table_workflows_start_checks_array', 'table_workflows_start_effects_check')),
  2, 'table_workflows carries the start_checks array check and the start_effects array-and-size check');

-- Track D: the ledger indexes behind `SqlPreCallLedger.findReusable` and the run FK
select has_index('public', 'integration_calls', 'integration_calls_run_idx', array['workspace_id', 'run_id'], 'integration_calls has an index on the run FK columns');
select ok(
  (select indexdef ~ '\(workspace_id, run_id, created_at DESC\) WHERE \(context = ''pre_call''::text\)' from pg_indexes
    where schemaname = 'public' and indexname = 'integration_calls_pre_call_idx'),
  'integration_calls has the partial pre_call reuse index (workspace_id, run_id, created_at desc)');

-- ---------------------------------------------------------------------------
-- Cascades are not blocked by the lock (a published graph goes away with its workspace)
-- ---------------------------------------------------------------------------
select lives_ok(
  $$delete from public.workspaces where id = :'ws_a'$$,
  'deleting a workspace cascades through a published graph without workflow_locked');

select * from finish();
rollback;
