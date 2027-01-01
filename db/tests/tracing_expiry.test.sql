-- @feature platform
-- @description tracing Q6 (0003): events.payload and integration_calls.inputs/output are scrubbed at 90 days and marked payload_expired_at
-- Run with: node scripts/db.mjs test tracing_expiry.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

\set ws_a 'acacacac-0000-0000-0000-000000000001'

insert into public.events (workspace_id, id, source, type, depth, origin, payload, created_at, trace_id) values
  (:'ws_a', '0190eeee-0000-7000-8000-0000000000e1', 'webhook', 'webhook', 0, '{}', '{"secret":1}', now() - interval '91 days', '0190eeee-0000-7000-8000-0000000000f1'),
  (:'ws_a', '0190eeee-0000-7000-8000-0000000000e2', 'webhook', 'webhook', 0, '{}', '{"secret":2}', now() - interval '1 day', null),
  (:'ws_a', '0190eeee-0000-7000-8000-0000000000e3', 'webhook', 'webhook', 0, '{}', '{"secret":3}', now() - interval '89 days', null),
  (:'ws_a', '0190eeee-0000-7000-8000-0000000000e4', 'webhook', 'webhook', 0, '{}', '{"secret":4}', now() - interval '90 days 1 minute', null);
insert into public.trace_links (workspace_id, trace_id, from_kind, from_id, to_kind, to_id, via)
values (:'ws_a', '0190eeee-0000-7000-8000-0000000000f1', 'action', '0190eeee-0000-7000-8000-0000000000f1', 'event', '0190eeee-0000-7000-8000-0000000000e1', 'webhook');
insert into public.integration_calls (workspace_id, id, context, inputs, ok, output, created_at, error, status_code, trace_id) values
  (:'ws_a', '0190eeee-0000-7000-8000-0000000000c1', 'test', '{"a":1}', true, '{"b":2}', now() - interval '91 days', 'boom', 502, '0190eeee-0000-7000-8000-0000000000f1'),
  (:'ws_a', '0190eeee-0000-7000-8000-0000000000c2', 'test', '{"a":1}', true, '{"b":2}', now() - interval '1 day', null, null, null);

select private.wb_expire_trace_payloads();
create temp table first_pass as select 'e' k, id, payload_expired_at from public.events where payload_expired_at is not null
  union all select 'c', id, payload_expired_at from public.integration_calls where payload_expired_at is not null;
select pg_sleep(0.01);
select private.wb_expire_trace_payloads();

select is((select payload::text || '/' || (payload_expired_at is not null)::text from public.events where id = '0190eeee-0000-7000-8000-0000000000e1'),
  '{}/true', 'an event older than 90 days has its payload scrubbed and marked expired');
select is((select payload::text || '/' || (payload_expired_at is null)::text from public.events where id = '0190eeee-0000-7000-8000-0000000000e2'),
  '{"secret": 2}/true', 'a recent event is left alone');
select is((select (inputs is null and output is null and payload_expired_at is not null)::text from public.integration_calls where id = '0190eeee-0000-7000-8000-0000000000c1'),
  'true', 'a connector call older than 90 days has inputs and output scrubbed and marked expired');
select is((select (inputs is not null and output is not null and payload_expired_at is null)::text from public.integration_calls where id = '0190eeee-0000-7000-8000-0000000000c2'),
  'true', 'a recent connector call is left alone');

select is((select count(*)::int from first_pass f join (select 'e' k, id, payload_expired_at from public.events union all select 'c', id, payload_expired_at from public.integration_calls) n
             using (k, id) where n.payload_expired_at is distinct from f.payload_expired_at), 0, 'a second call leaves payload_expired_at unchanged');
select is((select (error = 'boom' and status_code = 502 and trace_id = '0190eeee-0000-7000-8000-0000000000f1')::text from public.integration_calls where id = '0190eeee-0000-7000-8000-0000000000c1'),
  'true', 'a scrubbed connector call keeps error, status_code and trace_id');
select is((select (origin = '{}' and trace_id = '0190eeee-0000-7000-8000-0000000000f1')::text from public.events where id = '0190eeee-0000-7000-8000-0000000000e1'),
  'true', 'a scrubbed event keeps origin and trace_id');
select is((select count(*)::int from public.trace_links where to_id = '0190eeee-0000-7000-8000-0000000000e1'), 1, 'the trace link of a scrubbed event stays');
select is((select (payload_expired_at is null)::text from public.events where id = '0190eeee-0000-7000-8000-0000000000e3'), 'true', 'an event 89 days old is kept');
select is((select (payload_expired_at is not null)::text from public.events where id = '0190eeee-0000-7000-8000-0000000000e4'), 'true', 'an event just over 90 days old expires');
select is((select has_function_privilege('public', 'private.wb_expire_trace_payloads()', 'execute')::text || '/' || has_function_privilege('wb_app', 'private.wb_expire_trace_payloads()', 'execute')::text),
  'false/true', 'no EXECUTE for PUBLIC, wb_app has it');
select is((select (prosecdef and proconfig = array['search_path=""'])::text from pg_proc where oid = 'private.wb_expire_trace_payloads()'::regprocedure),
  'true', 'the expiry function is security definer with an empty search_path');

select * from finish();
rollback;
