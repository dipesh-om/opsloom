-- @feature security
-- @description platform queue/job/DLQ helpers: rank asserted in Postgres, metadata only, replay reads stay server-side
-- Run with: node scripts/db.mjs test platform_jobs.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

\set alice  '11111111-1111-1111-1111-111111111111'
\set pat    '17171717-1717-1717-1717-171717171717'
\set quinn  '18181818-1818-1818-1818-181818181818'
\set vera   '19191919-1919-1919-1919-191919191919'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.err_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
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

insert into public.jobs (id, workspace_id, kind, queue, idempotency_key, payload)
values ('0190bbbb-0000-7000-8000-000000000001', :'globex', 'invoke', 'wb_jobs', 'pj-1', '{}');
insert into public.queue_outbox (workspace_id, queue, message)
select t.ws, 'wb_jobs', jsonb_build_object('workspaceId', t.ws, 'kind', 'invoke', 'jobId', '', 'idempotencyKey', 'pj-depth-' || t.ws || g, 'depth', 0, 'payload', '{}'::jsonb)
from (values (:'ws_a'::uuid, 50), (:'globex'::uuid, 70)) as t(ws, n), generate_series(1, t.n) g;
insert into public.dead_letters (workspace_id, queue, source_queue, message, error, subscriber)
values (:'globex', 'wb_dlq', 'wb_events', jsonb_build_object('queue', 'wb_events', 'attempts', 5, 'deadAt', now(), 'error', 'boom', 'subscriber', 'collab.follows',
  'message', jsonb_build_object('workspaceId', :'globex', 'kind', 'row.created', 'idempotencyKey', 'k1', 'depth', 0, 'payload', '{"secret":"S"}'::jsonb)),
  'boom', 'collab.follows');

create temp table pj_ids as select (select id from public.dead_letters where queue = 'wb_dlq' limit 1) as good,
  '00000000-0000-7000-8000-0000000000aa'::uuid as bad;
grant select on pj_ids to wb_app;

set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.a', concat_ws(',',
  left(pg_temp.err_of($$select * from private.platform_queue_workspaces('wb_jobs', 5)$$), 5),
  left(pg_temp.err_of($$select * from private.platform_job_targets('{}')$$), 5),
  left(pg_temp.err_of($$select * from private.platform_dlq_message('wb_dlq', '00000000-0000-7000-8000-000000000001')$$), 5),
  left(pg_temp.err_of($$select private.platform_dlq_archive('wb_dlq', '00000000-0000-7000-8000-000000000001')$$), 5)), true);
select pg_temp.login(:'vera');
select set_config('t.v', concat_ws(',',
  left(pg_temp.err_of($$select * from private.platform_queue_workspaces('wb_jobs', 5)$$), 5),
  left(pg_temp.err_of($$select * from private.platform_job_targets('{}')$$), 5),
  left(pg_temp.err_of($$select * from private.platform_dlq_message('wb_dlq', '00000000-0000-7000-8000-000000000001')$$), 5),
  left(pg_temp.err_of($$select private.platform_dlq_archive('wb_dlq', '00000000-0000-7000-8000-000000000001')$$), 5)), true);
select set_config('t.vdepth', (select string_agg(workspace_slug || ':' || depth, ',' order by depth desc) from private.platform_queue_workspaces('wb_jobs', 5)), true);
select pg_temp.login(:'quinn');
select set_config('t.q_bad_queue', left(pg_temp.err_of($$select * from private.platform_queue_workspaces('wb_dlq', 5)$$), 5), true);
select set_config('t.q_bad_dlq', left(pg_temp.err_of($$select * from private.platform_dlq_message('wb_jobs', '00000000-0000-7000-8000-000000000001')$$), 5), true);
select set_config('t.q_targets', (select count(*)::int || ':' || coalesce(max(workspace_status), '-') from private.platform_job_targets(array['0190bbbb-0000-7000-8000-000000000001'::uuid, '0190bbbb-0000-7000-8000-0000000000ff'])), true);
select set_config('t.q_msg', (select m.workspace_id::text || '|' || (m.message ->> 'kind') || '|' || m.subscriber || '|' || m.workspace_status
  from pj_ids i, private.platform_dlq_message('wb_dlq', i.good, true) m), true);
select set_config('t.q_bad_msg', (select count(*)::int from pj_ids i, private.platform_dlq_message('wb_dlq', i.bad) m)::text, true);
select set_config('t.q_archive', (select private.platform_dlq_archive('wb_dlq', good, 'discarded')::text from pj_ids) || ',' || (select private.platform_dlq_archive('wb_dlq', good, 'discarded')::text from pj_ids), true);
reset role;

select is(current_setting('t.a'), '42501,42501,42501,42501', 'a non-platform user is refused by every queue/job/DLQ helper');
select is(current_setting('t.v'), 'ok,42501,42501,42501', 'a viewer reads queue depths but cannot read job targets, dead-letter messages or archive');
select is(current_setting('t.vdepth'), 'globex-test:70,acme:50', 'queue_workspaces lists workspaces by live depth, deepest first');
select is(current_setting('t.q_bad_queue'), '22023', 'queue_workspaces refuses a DLQ name');
select is(current_setting('t.q_bad_dlq'), '22023', 'dlq_message refuses a work queue name');
select is(current_setting('t.q_targets'), '1:active', 'job_targets returns known jobs with their workspace status; an unknown id is absent');
select is(current_setting('t.q_msg'), :'globex' || '|row.created|collab.follows|active', 'dlq_message returns the workspace, inner message, subscriber and status');
select is(current_setting('t.q_bad_msg'), '0', 'an unknown dead letter id is not found');
select is(current_setting('t.q_archive'), 'true,false', 'dlq_archive archives once, then reports it gone');
select is((select count(*)::int from private.platform_dlq('wb_dlq', null, null, 50)), 0, 'the discarded dead letter left the open list');
select is((select count(*)::int from public.dead_letters d join pj_ids i on i.good = d.id where d.discarded_at is not null), 1, 'and is marked discarded');
select is((select count(*)::int from pg_proc p where p.pronamespace = 'private'::regnamespace
  and p.proname in ('platform_queue_workspaces', 'platform_job_targets', 'platform_dlq_message', 'platform_dlq_archive') and p.prosecdef), 4, 'the four helpers are security definer');

select * from finish();
rollback;
