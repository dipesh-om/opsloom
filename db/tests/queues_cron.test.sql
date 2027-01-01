-- @feature platform
-- @description rate buckets and housekeeping of 0007 (pgmq / pg_cron purged; schedules are app-side)
-- Run with: node scripts/db.mjs test queues_cron.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(3);

\set alice  '11111111-1111-1111-1111-111111111111'
\set carol  '33333333-3333-3333-3333-333333333333'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'

-- Fixtures (as postgres, the table owner).
insert into public.rate_buckets (workspace_id, bucket_key, tokens, updated_at) values
  (:'ws_a', 'idle',  5, now() - interval '2 days'),
  (:'ws_a', 'fresh', 5, now());
with c as (insert into public.connectors (workspace_id, key, name, base_url)
           values (:'ws_a', 'qc_probe', 'Probe', 'https://example.test') returning id),
     o as (insert into public.connector_operations (workspace_id, connector_id, key, name)
           select :'ws_a', id, 'ping', 'Ping' from c returning id)
insert into public.integration_rate (workspace_id, actor_id, operation_id, window_start, count)
select :'ws_a', :'alice', o.id, w.ws, 1
from o cross join (values (now() - interval '2 hours'), (date_trunc('minute', now()))) as w(ws);

-- 1
select is((select count(*) from pg_extension where extname in ('pgmq', 'pg_cron'))::int, 0, 'pgmq and pg_cron are not installed');
-- 7
select col_is_pk('public', 'rate_buckets', array['workspace_id', 'bucket_key'],
  'rate_buckets pk (workspace_id, bucket_key)');
-- 12
select private.wb_housekeeping();
select is(
  (select count(*) from public.integration_rate where workspace_id = :'ws_a')
  || ' | ' || (select string_agg(bucket_key, ',') from public.rate_buckets where workspace_id = :'ws_a'),
  '1 | fresh',
  'wb_housekeeping removes old rate windows and idle buckets, and keeps live ones');

select * from finish();
rollback;
