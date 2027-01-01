-- @feature platform
-- @description private.repair_outbox / repair_outbox_candidates (0028): stale dispatched rows reset to pending, generation+1, once
-- Run with: node scripts/db.mjs test queue_repair.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
select plan(7);

\set ws_a 'acacacac-0000-0000-0000-000000000001'

create function pg_temp.worker_conn() returns text language sql as $$
  select format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
                coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database());
$$;

-- ---- structure ----
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'private' and p.proname in ('repair_outbox', 'repair_outbox_candidates')
              and p.prosecdef and p.proconfig @> array['search_path=""']),
          2, 'both repair functions are security definer with search_path ''''');
select ok(not has_function_privilege('anon', 'private.repair_outbox(integer, integer, uuid[], uuid[], integer[])', 'execute')
          and not has_function_privilege('authenticated', 'private.repair_outbox(integer, integer, uuid[], uuid[], integer[])', 'execute')
          and not has_function_privilege('anon', 'private.repair_outbox_candidates(integer, integer)', 'execute')
          and not has_function_privilege('authenticated', 'private.repair_outbox_candidates(integer, integer)', 'execute'),
          'anon and authenticated cannot execute the repair functions');
select ok(has_function_privilege('wb_app', 'private.repair_outbox(integer, integer, uuid[], uuid[], integer[])', 'execute')
          and has_function_privilege('wb_app', 'private.repair_outbox_candidates(integer, integer)', 'execute'),
          'wb_app can execute the repair functions');

-- ---- the gate: this session is not wb_service, so it reads and repairs nothing ----
insert into public.queue_outbox (workspace_id, queue, message, state, dispatched_at) values
  (:'ws_a', 'wb_jobs', '{"t":"qr-gate"}', 'dispatched', now() - interval '1 hour');
select is((select count(*)::int from private.repair_outbox_candidates(300, 100)), 0, 'a non wb_service login sees no candidates');
select is(private.repair_outbox(300, 100, array[:'ws_a']::uuid[], array[gen_random_uuid()], array[0]), 0, 'a non wb_service login repairs nothing');
select is((select state || '/' || generation from public.queue_outbox where message ->> 't' = 'qr-gate'), 'dispatched/0',
          'the row is untouched');

-- ---- as the real worker (wb_service login, wb_app role, claims '{}'); one remote transaction, rolled back ----
select is(
  (select r from extensions.dblink(pg_temp.worker_conn(), format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{}', true);
       select private.queue_send('wb_jobs', jsonb_build_object('workspaceId', '%1$s', 'kind', 'qr', 'jobId', '', 't', 'stale'), 0);
       select private.queue_send('wb_jobs', jsonb_build_object('workspaceId', '%1$s', 'kind', 'qr', 'jobId', '', 't', 'fresh'), 0);
       select private.queue_send('wb_jobs', jsonb_build_object('workspaceId', '%1$s', 'kind', 'qr', 'jobId', '', 't', 'pending'), 0);
       select private.queue_send('wb_jobs', jsonb_build_object('workspaceId', '%1$s', 'kind', 'qr', 'jobId', '', 't', 'consumed'), 0);
       select private.queue_send('wb_jobs', jsonb_build_object('workspaceId', '%1$s', 'kind', 'qr', 'jobId', '', 't', 'dead'), 0);
       select private.queue_send('wb_jobs', jsonb_build_object('workspaceId', '%1$s', 'kind', 'qr', 'jobId', '', 't', 'cancelled'), 0);
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
       update public.queue_outbox set state = 'dispatched', dispatched_at = now() - interval '1 hour' where message ->> 't' = 'stale' and message ->> 'kind' = 'qr';
       update public.queue_outbox set state = 'dispatched', dispatched_at = now() where message ->> 't' = 'fresh' and message ->> 'kind' = 'qr';
       update public.queue_outbox set state = 'consumed', dispatched_at = now() - interval '1 hour', consumed_at = now() where message ->> 't' = 'consumed' and message ->> 'kind' = 'qr';
       update public.queue_outbox set state = 'dead', dispatched_at = now() - interval '1 hour' where message ->> 't' = 'dead' and message ->> 'kind' = 'qr';
       update public.queue_outbox set state = 'cancelled', dispatched_at = now() - interval '1 hour' where message ->> 't' = 'cancelled' and message ->> 'kind' = 'qr';
       select set_config('t.stale', (select id::text from public.queue_outbox where message ->> 't' = 'stale' and message ->> 'kind' = 'qr'), true);
       select set_config('request.jwt.claims', '{}', true);
       select set_config('t.c', (select count(*) from private.repair_outbox_candidates(300, 100) c where c.id = current_setting('t.stale')::uuid)::text, true);
       select set_config('t.l', (select count(*) from private.repair_outbox_candidates(300, 0))::text, true);
       select set_config('t.f', private.repair_outbox(300, 100, array['%1$s']::uuid[], array[current_setting('t.stale')]::uuid[], array[7])::text, true);
       select set_config('t.n1', private.repair_outbox(300, 100, array['%1$s']::uuid[], array[current_setting('t.stale')]::uuid[], array[0])::text, true);
       select set_config('t.n2', private.repair_outbox(300, 100, array['%1$s']::uuid[], array[current_setting('t.stale')]::uuid[], array[0])::text, true);
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
       select set_config('t.a1', (select message ->> '_wbAttempts' from public.queue_outbox where id = current_setting('t.stale')::uuid), true);
       -- the job vanished again: dispatch it at generation 1, age it, repair again; every repair counts an attempt
       update public.queue_outbox set state = 'dispatched', dispatched_at = now() - interval '1 hour' where id = current_setting('t.stale')::uuid;
       select set_config('request.jwt.claims', '{}', true);
       select set_config('t.n3', private.repair_outbox(300, 100, array['%1$s']::uuid[], array[current_setting('t.stale')]::uuid[], array[1])::text, true);
       -- non-empty claims: a wb_service login that is tenant-scoped gets nothing
       select set_config('request.jwt.claims', '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}', true);
       select set_config('t.g', ((select count(*) from private.repair_outbox_candidates(0, 100)) + private.repair_outbox(0, 100, array['%1$s']::uuid[], array[current_setting('t.stale')]::uuid[], array[1]))::text, true);
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
       select set_config('t.a2', (select message ->> '_wbAttempts' from public.queue_outbox where id = current_setting('t.stale')::uuid), true);
       select concat_ws('|', current_setting('t.c'), current_setting('t.l'), current_setting('t.f'), current_setting('t.n1'), current_setting('t.n2'), current_setting('t.a1'), current_setting('t.n3'), current_setting('t.g'), current_setting('t.a2'),
                        (select string_agg(message ->> 't' || ':' || state || '/' || generation, ',' order by message ->> 't')
                           from public.queue_outbox where message ->> 'kind' = 'qr'));$q$,
       :'ws_a')) as t(r text)),
  '1|0|0|1|0|1|1|0|2|cancelled:cancelled/0,consumed:consumed/0,dead:dead/0,fresh:dispatched/0,pending:pending/0,stale:pending/2',
  'wb_service sees one stale candidate; a wrong generation repairs nothing; the stale row is reset once (generation+1) and a second run repairs nothing; each repair counts one attempt and a tenant-scoped login gets nothing; fresh, pending, consumed, dead and cancelled rows are untouched');
select * from finish();
rollback;
