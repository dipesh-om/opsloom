-- @feature integrations
-- @description ledger history import (CE-L2): hist: keys, 1970 floor, reversal of imported history before and after the cut-over, ledger batches carry no table
-- Run with: node scripts/db.mjs test ledger_history.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set alice '11111111-1111-1111-1111-111111111111'
\set ext '01900000-0000-7000-8000-0000000c0001'
\set drv '01900000-0000-7000-8000-0000000c0002'
\set bpay '01900000-0000-7000-8000-0000000c0003'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;
-- one 10-unit entry driver/external with the commit-time checks forced; 'ok' or 'sqlstate:message'
create function pg_temp.attempt(p_id uuid, p_key text, p_reverses uuid, p_hist bool, p_at timestamptz, p_sign int default 1) returns text language plpgsql as $$
begin
  insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at, reverses, historical)
  values ('acacacac-0000-0000-0000-000000000001', p_id, case when p_reverses is null then 'posting' else 'reversal' end, p_key, 'h', p_at, p_reverses, p_hist);
  insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency) values
    ('acacacac-0000-0000-0000-000000000001', p_id, '01900000-0000-7000-8000-0000000c0002', '01900000-0000-7000-8000-0000000c0003', 10 * p_sign, 'INR'),
    ('acacacac-0000-0000-0000-000000000001', p_id, '01900000-0000-7000-8000-0000000c0001', '01900000-0000-7000-8000-0000000c0003', -10 * p_sign, 'INR');
  set constraints all immediate;
  set constraints all deferred;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

insert into public.ledger_accounts (workspace_id, id, key, label, system) values
  (:'ws_a', :'ext', '@hext', 'External', true),
  (:'ws_a', :'drv', 'hist_driver', 'Driver', false);
insert into public.ledger_buckets (workspace_id, id, key, label, currency, allow_negative) values (:'ws_a', :'bpay', 'hist_payable', 'Payable', 'INR', false);

-- a hist: key is a historical entry, and only that
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c1001', 'hist:a', null, true, now() - interval '30 days'), 'ok', 'a historical entry with a hist: key is stored');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c1002', 'plain-1', null, true, now() - interval '30 days'), 'PT409:ledger_historical_key', 'a historical entry needs a hist: key');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c1003', 'hist:b', null, false, now()), 'PT409:ledger_historical_key', 'a live entry cannot take a hist: key');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c1004', 'live-1', null, false, now()), 'ok', 'a normal live posting is unaffected');

-- the floor: 1970
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c1005', 'hist:old', null, true, timestamptz '1969-12-31 23:59:59+00'), 'PT409:ledger_effective_at_range', 'a historical entry before 1970 is refused');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c1006', 'hist:epoch', null, true, timestamptz '1970-01-01 00:00:00+00'), 'ok', 'and 1970-01-01 is the first day allowed');

-- reversal of imported history: allowed (and historical) until the cut-over, refused after it
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c2001', 'hrev-1', '01900000-0000-7000-8000-0000000c1001', true, now(), -1), 'ok', 'before the cut-over a historical entry can be reversed');
select is((select historical from public.ledger_entries where id = '01900000-0000-7000-8000-0000000c2001'), true, 'and the reversal is historical');
insert into public.ledger_settings (workspace_id, cutover_at) values (:'ws_a', now() - interval '1 minute') on conflict (workspace_id) do update set cutover_at = excluded.cutover_at;
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c2002', 'hrev-2', '01900000-0000-7000-8000-0000000c1006', true, now(), -1), 'PT409:history_after_cutover', 'after the cut-over a historical entry cannot be reversed');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c2003', 'live-rev', '01900000-0000-7000-8000-0000000c1004', false, now(), -1), 'ok', 'a live entry still can');

-- a ledger batch has no table, every other kind has one (the check fires before the foreign keys)
select matches(pg_temp.sqlstate_of(format($q$insert into public.migration_batches (workspace_id, key, kind, table_id, api_key_id, window_id, source) values (%L, 'bk1', 'ledger', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 's')$q$, :'ws_a')), '^23514:.*migration_batches', 'a ledger batch with a table is refused');
select matches(pg_temp.sqlstate_of(format($q$insert into public.migration_batches (workspace_id, key, kind, table_id, api_key_id, window_id, source) values (%L, 'bk2', 'rows', null, gen_random_uuid(), gen_random_uuid(), 's')$q$, :'ws_a')), '^23514:.*migration_batches', 'a rows batch without a table is refused');

-- as the role the service runs as
set local role wb_app;
select pg_temp.login(:'alice');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c2004', 'hrev-3', '01900000-0000-7000-8000-0000000c1006', true, now(), -1), 'PT409:history_after_cutover', 'wb_app: a historical entry cannot be reversed after the cut-over');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000c1007', 'plain-2', null, true, now() - interval '1 day'), 'PT409:ledger_historical_key', 'wb_app: a historical entry needs a hist: key');
reset role;

select * from finish();
