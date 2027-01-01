-- @feature integrations
-- @description FF2: private.enqueue_secrets_rewraps fans out one secrets.rewrap per workspace that holds a DEK, once a day, scheduler session only
-- Run with: node scripts/db.mjs test secrets_rewrap_fanout.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(8);

\set alice  '11111111-1111-1111-1111-111111111111'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set gone   'cccccccc-0000-0000-0000-0000000000c2'

create function pg_temp.msg_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlerrm;
end $$;

insert into public.workspaces (id, name, slug, key, owner_id, status, purge_after, status_changed_at)
values (:'gone', 'Gone', 'gone-rewrap', 'gone_rewrap', :'alice', 'deleting', now() + interval '1 day', now());
-- acme and the deleting workspace hold a DEK; globex does not
delete from private.secrets where workspace_id in (:'ws_a', :'globex', :'gone');
delete from private.workspace_keys where workspace_id in (:'ws_a', :'globex', :'gone');
insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name)
values (:'ws_a', 1, '\x01', 'old-kek'), (:'gone', 1, '\x01', 'old-kek');

select ok(has_function_privilege('wb_app', 'private.enqueue_secrets_rewraps()', 'execute')
      and not has_function_privilege('wb_app', 'private.secrets_rewrap_run()', 'execute')
      and not has_function_privilege('authenticated', 'private.enqueue_secrets_rewraps()', 'execute'),
  'the entry point is for wb_app only; the fan-out itself is owner-only');
select is(pg_temp.msg_of($$select private.enqueue_secrets_rewraps()$$), 'platform_forbidden', 'refuses any session but the wb_service scheduler');

select set_config('t.expect', (select count(*) from public.workspaces w where exists (select 1 from private.workspace_keys k where k.workspace_id = w.id))::text, true);
select set_config('t.run1', private.secrets_rewrap_run()::text, true);
select set_config('t.run2', private.secrets_rewrap_run()::text, true);

select is(current_setting('t.run1') || ',' || current_setting('t.run2'), current_setting('t.expect') || ',0', 'one message per workspace holding a DEK, then none the same day');
select is((select count(*)::int from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'secrets.rewrap' and workspace_id = :'ws_a'), 1, 'the workspace with a DEK gets a secrets.rewrap');
select is((select count(*)::int from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'secrets.rewrap' and workspace_id = :'globex'), 0, 'a workspace without a DEK does not');
select is((select count(*)::int from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'secrets.rewrap' and workspace_id = :'gone'), 1, 'a deleting workspace does too: it can be restored in its grace period');
select is((select message ->> 'idempotencyKey' from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'secrets.rewrap' and workspace_id = :'ws_a'),
  'secrets.rewrap:' || :'ws_a' || ':' || to_char(now() at time zone 'utc', 'YYYYMMDD'), 'the key carries the workspace and the day');
select is((select (message ->> 'jobId') = (message ->> 'idempotencyKey') and message ->> 'depth' = '0' and message -> 'rootRunId' = 'null'::jsonb
           from public.queue_outbox where queue = 'wb_platform' and message ->> 'kind' = 'secrets.rewrap' and workspace_id = :'ws_a'),
  true, 'ledger-less message: key as job id, depth 0, no root run');

select * from finish();
rollback;
