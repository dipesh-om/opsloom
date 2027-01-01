-- @feature platform
-- @description Rev 7/7b: jobs phases, request_idempotency (ws, actor, key), event_deliveries by idempotency key, D's once-only enqueue, reconcile_jobs, housekeeping
-- Run with: node scripts/db.mjs test rev7_hardening.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(32);

\set alice   '11111111-1111-1111-1111-111111111111'
\set carol   '33333333-3333-3333-3333-333333333333'
\set ws_a  'acacacac-0000-0000-0000-000000000001'
\set globex  'bbbbbbbb-0000-0000-0000-000000000001'
\set initech 'cccccccc-0000-0000-0000-00000000013a'

create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

-- A third workspace for the repair case. Only the seed workspaces' jobs and flags are cleared (rolled back): other
-- workspaces' rows (a concurrent integration run's) are never locked by a delete here, so the reconcile/repair
-- assertions look at this file's rows, not at global counts.
insert into public.workspaces (id, name, slug, key, owner_id) values (:'initech', 'Initech 13a', 'initech-13a', 'initech_13a', :'alice');
delete from public.jobs where workspace_id in (:'ws_a', :'globex', :'initech');

-- ---------------------------------------------------------------------------
-- 1–2 jobs columns (Rev 7 H1, Rev 7b F8)
-- ---------------------------------------------------------------------------
select col_has_check('public', 'jobs', 'phase', 'jobs.phase has a check constraint');
select is(pg_temp.sqlstate_of(format(
  $q$insert into public.jobs (workspace_id, kind, queue, idempotency_key, phase) values (%L, 'notify', 'wb_jobs', 'bogus-phase', 'bogus')$q$,
  :'ws_a')), '23514', 'phase ''bogus'' is refused (23514)');
select has_column('public', 'jobs', 'request_hash', 'jobs.request_hash');
select col_default_is('public', 'jobs', 'attempt', '0', 'jobs.attempt defaults to 0');
select has_column('public', 'jobs', 'dead_reason', 'jobs.dead_reason');

-- ---------------------------------------------------------------------------
-- 3–5 table shapes (Rev 7b F4, F9, F1)
-- ---------------------------------------------------------------------------
select col_is_pk('public', 'request_idempotency', array['workspace_id', 'actor_id', 'key'],
  'request_idempotency pk (workspace_id, actor_id, key)');
select hasnt_column('public', 'request_idempotency', 'route', 'request_idempotency has no route column (F4)');
select is(pg_temp.sqlstate_of(format(
  $q$insert into public.request_idempotency (workspace_id, actor_id, key, request_hash, status) values (%L, %L, 'short', 'h', 'in_progress')$q$,
  :'ws_a', :'alice')), '23514', 'an idempotency key of ''short'' is refused (23514)');
select col_is_pk('public', 'event_deliveries', array['workspace_id', 'idempotency_key', 'subscriber'],
  'event_deliveries pk (workspace_id, idempotency_key, subscriber)');
select hasnt_column('public', 'event_deliveries', 'msg_id', 'event_deliveries has no msg_id column (F9)');

-- Fixtures for 8 (Globex rows in every new table, as postgres).
insert into public.request_idempotency (workspace_id, actor_id, key, request_hash, status)
  values (:'globex', :'alice', 'globex-key-1', 'h', 'done');
insert into public.event_deliveries (workspace_id, idempotency_key, subscriber) values (:'globex', 'evt-1', 'd.initiators');

-- wb_app has no usage on the extensions schema (pgTAP): values are captured under the role with set_config.
set local role wb_app;
select set_config('request.jwt.claims', json_build_object('role', 'wb_worker', 'workspace_id', :'ws_a')::text, true);
select set_config('request.jwt.claims', json_build_object('sub', :'carol', 'role', 'authenticated')::text, true);
select set_config('t.carol_sees',
  (select count(*) from public.request_idempotency where workspace_id = :'globex') || ','
  || (select count(*) from public.event_deliveries where workspace_id = :'globex'), true);
select set_config('request.jwt.claims', '', true);
reset role;

-- 8
select is(current_setting('t.carol_sees'), '0,0',
  'carol sees none of Globex''s request_idempotency / event_deliveries rows');

-- ---------------------------------------------------------------------------
-- 9–10 D's private.wb_enqueue_once (0003, Rev 7b F5): N only exercises it. Until D's 0003 body is merged the
-- function does not exist and 9 is skipped; 0007 must never define it (10).
-- ---------------------------------------------------------------------------
create function pg_temp.enqueue_once_checks() returns setof text language plpgsql as $$
declare
  first_id bigint;
  second_id bigint;
  before_n bigint;
  after_n bigint;
begin
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'private' and p.proname = 'wb_enqueue_once') then
    return next skip('D''s private.wb_enqueue_once (0003) is not merged yet', 2);
    return;
  end if;
  execute $q$select private.wb_enqueue_once('acacacac-0000-0000-0000-000000000001', 'wb_jobs', 'timer', 'k1-13a', '{}'::jsonb)$q$
    into first_id;
  return next ok(first_id is not null and exists (select 1 from public.queue_outbox
                   where workspace_id = 'acacacac-0000-0000-0000-000000000001' and queue = 'wb_jobs' and state = 'pending'),
    'wb_enqueue_once returns non-null and writes a pending outbox row');
  select count(*) into before_n from public.queue_outbox;
  execute $q$select private.wb_enqueue_once('acacacac-0000-0000-0000-000000000001', 'wb_jobs', 'timer', 'k1-13a', '{}'::jsonb)$q$
    into second_id;
  select count(*) into after_n from public.queue_outbox;
  return next ok(second_id is null and after_n = before_n, 'a second identical wb_enqueue_once returns null and sends nothing');
end $$;
select * from pg_temp.enqueue_once_checks();
select cmp_ok((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
               where n.nspname = 'private' and p.proname = 'wb_enqueue_once'), '<=', 1,
  'at most one private.wb_enqueue_once (D''s 0003; 0007 defines none)');
delete from public.jobs where workspace_id = :'ws_a';
delete from public.queue_outbox where workspace_id = :'ws_a';

-- ---------------------------------------------------------------------------
-- 11 reconcile_jobs (a): pending/failed past run_after with no outbox message → re-sent through the outbox
-- ---------------------------------------------------------------------------
insert into public.jobs (workspace_id, id, kind, queue, msg_id, status, run_after, idempotency_key, depth, root_run_id, payload)
values (:'ws_a', '01900000-0000-7000-8000-000000013a01', 'notify', 'wb_jobs', 2147483000, 'failed',
        now() - interval '1 minute', 'rc-lost-1', 1, null, '{"x": 1}');
select cmp_ok(private.reconcile_jobs(), '>=', 1, 'reconcile_jobs re-sends a failed job whose message is gone (counts it)');
select is(
  (select m.message from public.queue_outbox m where m.job_id = '01900000-0000-7000-8000-000000013a01'),
  jsonb_build_object('workspaceId', :'ws_a', 'kind', 'notify', 'jobId', '01900000-0000-7000-8000-000000013a01',
                     'idempotencyKey', 'rc-lost-1', 'depth', 1, 'rootRunId', null, 'payload', '{"x": 1}'::jsonb),
  'the re-sent message is the QueueMessage built from the jobs row');
select private.reconcile_jobs();
select is(
  (select count(*)::int from public.queue_outbox m where m.job_id = '01900000-0000-7000-8000-000000013a01'),
  1, 'a second reconcile_jobs leaves the re-sent job alone (one message)');

-- ---------------------------------------------------------------------------
-- 12 reconcile_jobs (b): in_flight older than visibility timeout × 3 (180 s) → reconcile
-- ---------------------------------------------------------------------------
insert into public.jobs (workspace_id, id, kind, queue, status, phase, idempotency_key, updated_at) values
  (:'ws_a', '01900000-0000-7000-8000-000000013a02', 'connector', 'wb_jobs', 'pending', 'in_flight', 'rc-stale', now() - interval '4 minutes'),
  (:'ws_a', '01900000-0000-7000-8000-000000013a03', 'connector', 'wb_jobs', 'pending', 'in_flight', 'rc-fresh', now() - interval '1 minute');
select private.reconcile_jobs();
select is(
  (select string_agg(idempotency_key || '=' || phase, ',' order by idempotency_key) from public.jobs
   where id in ('01900000-0000-7000-8000-000000013a02', '01900000-0000-7000-8000-000000013a03')),
  'rc-fresh=in_flight,rc-stale=reconcile',
  'reconcile_jobs moves a 4-minute-old in_flight job to reconcile and leaves a 1-minute-old one');
delete from public.jobs where workspace_id = :'ws_a';

-- ---------------------------------------------------------------------------
-- 14–15 wb_housekeeping
-- ---------------------------------------------------------------------------
insert into public.request_idempotency (workspace_id, actor_id, key, request_hash, status, created_at) values
  (:'ws_a', :'alice', 'old-key-13a', 'h', 'done', now() - interval '25 hours'),
  (:'ws_a', :'alice', 'new-key-13a', 'h', 'done', now() - interval '1 hour');
insert into public.jobs (workspace_id, id, kind, queue, msg_id, status, run_after, idempotency_key) values
  (:'ws_a', '01900000-0000-7000-8000-000000013a04', 'notify', 'wb_jobs', null, 'pending', now() - interval '1 minute', 'hk-lost');
create or replace function private.reap_stale_inflow_runs() returns integer
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform set_config('t.reaped', 'called', true);
  return 0;
end $$;
select private.wb_housekeeping();
select is((select string_agg(key, ',' order by key) from public.request_idempotency where workspace_id = :'ws_a'),
  'new-key-13a', 'wb_housekeeping deletes a 25-hour-old request_idempotency row and keeps a 1-hour-old one');
select is(current_setting('t.reaped', true), 'called', 'wb_housekeeping calls private.reap_stale_inflow_runs()');
select ok(exists (select 1 from public.queue_outbox m where m.job_id = '01900000-0000-7000-8000-000000013a04'),
  'wb_housekeeping calls private.reconcile_jobs() (a pending job without a message is re-sent)');

-- ---------------------------------------------------------------------------
-- wb_housekeeping steps are independent (review item 6): one failing step must not roll back the others
-- ---------------------------------------------------------------------------
insert into public.rate_buckets (workspace_id, bucket_key, tokens, updated_at) values
  (:'ws_a', 'hk-idle', 5, now() - interval '2 days'), (:'ws_a', 'hk-fresh', 5, now());
insert into public.request_idempotency (workspace_id, actor_id, key, request_hash, status, created_at) values
  (:'ws_a', :'alice', 'old-key-hk2', 'h', 'done', now() - interval '25 hours');
insert into public.event_deliveries (workspace_id, idempotency_key, subscriber, status, updated_at) values
  (:'ws_a', 'hk-evt-old', 'sub', 'done', now() - interval '8 days'), (:'ws_a', 'hk-evt-new', 'sub', 'done', now());
insert into public.jobs (workspace_id, id, kind, queue, msg_id, status, run_after, idempotency_key) values
  (:'ws_a', '01900000-0000-7000-8000-000000013a05', 'notify', 'wb_jobs', null, 'pending', now() - interval '1 minute', 'hk-lost-2');
create or replace function private.reap_stale_inflow_runs() returns integer
language plpgsql volatile security definer set search_path = '' as $$
begin
  raise exception 'reaper broke';
end $$;
select lives_ok($$select private.wb_housekeeping()$$, 'wb_housekeeping does not raise when reap_stale_inflow_runs fails');
select is(
  (select string_agg(bucket_key, ',' order by bucket_key) from public.rate_buckets where workspace_id = :'ws_a' and bucket_key like 'hk-%')
  || ' | ' || (select count(*) from public.request_idempotency where workspace_id = :'ws_a' and key = 'old-key-hk2')
  || ' | ' || (select string_agg(idempotency_key, ',' order by idempotency_key) from public.event_deliveries where workspace_id = :'ws_a' and idempotency_key like 'hk-evt-%'),
  'hk-fresh | 0 | hk-evt-new',
  'the other steps'' effects (bucket, idempotency and event_deliveries expiry) survive a failing reaper');
select ok(exists (select 1 from public.queue_outbox m where m.job_id = '01900000-0000-7000-8000-000000013a05'),
  'reconcile_jobs still ran after the reaper failed');
-- the other way round: reconcile_jobs fails, the reaper (a working stub) and the expiries still run
create or replace function private.reap_stale_inflow_runs() returns integer
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform set_config('t.reaped2', 'called', true);
  return 0;
end $$;
create or replace function private.reconcile_jobs() returns integer
language plpgsql volatile security definer set search_path = '' as $$
begin
  raise exception 'reconcile broke';
end $$;
insert into public.request_idempotency (workspace_id, actor_id, key, request_hash, status, created_at) values
  (:'ws_a', :'alice', 'old-key-hk3', 'h', 'done', now() - interval '25 hours');
select lives_ok($$select private.wb_housekeeping()$$, 'wb_housekeeping does not raise when reconcile_jobs fails');
select ok(current_setting('t.reaped2', true) = 'called'
          and not exists (select 1 from public.request_idempotency where workspace_id = :'ws_a' and key = 'old-key-hk3'),
  'the reaper and the expiries still ran after reconcile_jobs failed');

-- ---------------------------------------------------------------------------
-- private.queue_paused_workspaces (the /metrics gauge's read of the outbox) answers only to the service login (session_user
-- wb_service) with claims '{}'. This file runs as `postgres` (session_user is not wb_service; it cannot SET SESSION
-- AUTHORIZATION), so it proves the negative side for every claims shape: nothing is listed. The wb_service positive
-- control and the claims-dimension negatives under the real service login are covered by an integration spec.
-- ---------------------------------------------------------------------------
insert into public.queue_outbox (workspace_id, queue, message) select :'ws_a', 'wb_jobs', '{}'::jsonb from generate_series(1, 12);

create function pg_temp.sec_probe(p_claims text) returns text language plpgsql as $$
declare
  paused int;
begin
  execute 'set local role wb_app';
  perform set_config('request.jwt.claims', p_claims, true);
  select count(*) into paused from private.queue_paused_workspaces(10) where queue = 'wb_jobs';
  perform set_config('request.jwt.claims', '', true);
  reset role;
  return paused::text;
end $$;

select is(pg_temp.sec_probe('{"sub": "33333333-3333-3333-3333-333333333333", "role": "authenticated"}'), '0',
  'user claims: queue_paused_workspaces returns no rows');
select is(pg_temp.sec_probe('{"role": "wb_worker", "workspace_id": "acacacac-0000-0000-0000-000000000001"}'), '0',
  'worker claims: the same helper lists nothing');
select is(pg_temp.sec_probe('{}'), '0',
  'claims {} but not the wb_service login: nothing either (both conditions are required)');
select ok(not has_function_privilege('anon', 'private.queue_paused_workspaces(bigint)', 'execute')
      and not has_function_privilege('authenticated', 'private.queue_paused_workspaces(bigint)', 'execute'),
  'anon and authenticated cannot execute queue_paused_workspaces');

-- private.queue_outbox_depths (the gauge's read of the outbox) is gated the same way: no rows for anyone but wb_service.
insert into public.queue_outbox (workspace_id, queue, message) values (:'ws_a', 'wb_jobs', '{}'::jsonb);
create function pg_temp.depths_probe(p_claims text) returns bigint language plpgsql as $$
declare n bigint;
begin
  execute 'set local role wb_app';
  perform set_config('request.jwt.claims', p_claims, true);
  select count(*) into n from private.queue_outbox_depths();
  perform set_config('request.jwt.claims', '', true);
  reset role;
  return n;
end $$;
select is(pg_temp.depths_probe('{}'), 0::bigint, 'claims {} but not the wb_service login: queue_outbox_depths returns nothing');
select is(pg_temp.depths_probe('{"sub": "33333333-3333-3333-3333-333333333333", "role": "authenticated"}'), 0::bigint,
  'user claims: queue_outbox_depths returns nothing');

select * from finish();
rollback;
