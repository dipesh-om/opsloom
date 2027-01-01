-- @feature integrations
-- @description ledger core (CE-L1): zero-sum entries, immutability, exact reversal, derived cache, no-negative, tenant wall
-- Run with: node scripts/db.mjs test ledger_core.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(91);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set e1  '01900000-0000-7000-8000-0000000e0001'
\set e2  '01900000-0000-7000-8000-0000000e0002'
\set e3  '01900000-0000-7000-8000-0000000e0003'
\set e4  '01900000-0000-7000-8000-0000000e0004'
\set e5  '01900000-0000-7000-8000-0000000e0005'
\set e6  '01900000-0000-7000-8000-0000000e0006'
\set e7  '01900000-0000-7000-8000-0000000e0007'
\set e8  '01900000-0000-7000-8000-0000000e0008'
\set ext '01900000-0000-7000-8000-0000000a0001'
\set oeq '01900000-0000-7000-8000-0000000a0004'
\set drv '01900000-0000-7000-8000-0000000a0002'
\set hub '01900000-0000-7000-8000-0000000a0003'
\set bpay '01900000-0000-7000-8000-0000000b0001'
\set bneg '01900000-0000-7000-8000-0000000b0002'
\set bold '01900000-0000-7000-8000-0000000b0003'
\set bsys '01900000-0000-7000-8000-0000000b0004'
\set busd '01900000-0000-7000-8000-0000000b0005'
\set barc '01900000-0000-7000-8000-0000000b0006'
\set dws  'dddddddd-0000-0000-0000-0000000000d1'
\set svcws 'dddddddd-0000-0000-0000-0000000000d2'
\set e9  '01900000-0000-7000-8000-0000000e0009'
\set e10 '01900000-0000-7000-8000-0000000e0010'
\set e11 '01900000-0000-7000-8000-0000000e0011'
\set e12 '01900000-0000-7000-8000-0000000e0012'
\set e13 '01900000-0000-7000-8000-0000000e0013'
\set e14 '01900000-0000-7000-8000-0000000e0014'
\set e15 '01900000-0000-7000-8000-0000000e0015'
\set e16 '01900000-0000-7000-8000-0000000e0016'
\set e17 '01900000-0000-7000-8000-0000000e0017'
\set e18 '01900000-0000-7000-8000-0000000e0018'
\set e19 '01900000-0000-7000-8000-0000000e0019'
\set e20 '01900000-0000-7000-8000-0000000e0020'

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
-- one entry with its lines, then the commit-time checks forced: pg_temp.post(id, key, kind, reverses, historical, source, '{account|bucket|amount}')
create function pg_temp.post(p_id uuid, p_key text, p_kind text, p_reverses uuid, p_hist bool, p_source jsonb, p_lines text[]) returns void language plpgsql as $$
declare l text; parts text[];
begin
  insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at, reverses, historical, source, transfer_group)
  values ('acacacac-0000-0000-0000-000000000001', p_id, p_kind, p_key, 'h', now(), p_reverses, p_hist, p_source, case when p_kind = 'transfer' then gen_random_uuid() end);
  foreach l in array p_lines loop
    parts := string_to_array(l, '|');
    insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency, tag)
    values ('acacacac-0000-0000-0000-000000000001', p_id, parts[1]::uuid, parts[2]::uuid, parts[3]::bigint, coalesce(nullif(parts[4], ''), 'INR'), nullif(parts[5], ''));
  end loop;
  set constraints all immediate;
  set constraints all deferred;
end $$;
-- the same inside a savepoint: 'ok' or 'sqlstate:message' (a failed attempt leaves nothing behind)
create function pg_temp.attempt(p_id uuid, p_key text, p_kind text, p_reverses uuid, p_hist bool, p_source jsonb, p_lines text[]) returns text language plpgsql as $$
begin
  perform pg_temp.post(p_id, p_key, p_kind, p_reverses, p_hist, p_source, p_lines);
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

-- connection string for a second session that can become wb_service (the fixtures of this transaction are invisible to it)
create function pg_temp.svc_conn() returns text language sql as $$
  select format('host=%s port=%s dbname=%s user=wb_test_admin password=wb_test_local', coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database());
$$;
-- the exception detail of a failing statement
create function pg_temp.detail_of(p_sql text) returns text language plpgsql as $$
declare d text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics d = pg_exception_detail;
  return d;
end $$;
-- a reversal and its target in ONE statement, the reversal first: the row trigger cannot copy the target's historical flag
create function pg_temp.reversal_first_same_statement(p_rev uuid, p_target uuid, p_drv uuid, p_ext uuid, p_bucket uuid) returns text language plpgsql as $$
begin
  insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at, reverses, historical) values
    ('acacacac-0000-0000-0000-000000000001', p_rev, 'reversal', 'kr-' || p_rev, 'h', now(), p_target, false),
    ('acacacac-0000-0000-0000-000000000001', p_target, 'posting', 'kx-' || p_target, 'h', now(), null, true);
  insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency) values
    ('acacacac-0000-0000-0000-000000000001', p_rev, p_drv, p_bucket, 1000, 'INR'), ('acacacac-0000-0000-0000-000000000001', p_rev, p_ext, p_bucket, -1000, 'INR'),
    ('acacacac-0000-0000-0000-000000000001', p_target, p_drv, p_bucket, -1000, 'INR'), ('acacacac-0000-0000-0000-000000000001', p_target, p_ext, p_bucket, 1000, 'INR');
  set constraints all immediate;
  set constraints all deferred;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

-- Fixture: system account @external, driver and hub accounts, a no-negative bucket, an allow-negative bucket, an archived bucket.
insert into public.ledger_accounts (workspace_id, id, key, label, system) values
  (:'ws_a', :'ext', '@external', 'External', true),
  (:'ws_a', :'drv', 'driver_1', 'Driver 1', false),
  (:'ws_a', :'hub', 'hub_1', 'Hub 1', false),
  (:'ws_a', :'oeq', '@opening_equity', 'Opening equity', true)
  on conflict (workspace_id, key) do update set id = excluded.id;
insert into public.ledger_buckets (workspace_id, id, key, label, currency, allow_negative) values
  (:'ws_a', :'bpay', 'payable', 'Payable', 'INR', false),
  (:'ws_a', :'bneg', 'refunds', 'Refunds', 'INR', true),
  (:'ws_a', :'bsys', 'sysonly', 'System only', 'INR', true),
  (:'ws_a', :'busd', 'usd', 'Dollars', 'USD', false),
  (:'ws_a', :'barc', 'tobearchived', 'To be archived', 'INR', true);
insert into public.ledger_buckets (workspace_id, id, key, label, currency, allow_negative, archived_at) values
  (:'ws_a', :'bold', 'old', 'Old', 'INR', true, now());

-- 1-3 a balanced entry posts; the cache and seq follow
select is(pg_temp.attempt(:'e1', 'k1', 'posting', null, false, '{}', array[:'ext' || '|' || :'bpay' || '|-1000', :'drv' || '|' || :'bpay' || '|1000']), 'ok', 'a balanced two-line entry posts');
select is((select balance_minor from public.ledger_balances where account_id = :'drv' and bucket_id = :'bpay'), 1000::bigint, 'the cache holds the sum of the lines');
select is((select seq from public.ledger_entries where id = :'e1'), 1::bigint, 'the first entry of a workspace gets seq 1');

-- 4-6 commit-time invariants
select matches(pg_temp.attempt(:'e2', 'k2', 'posting', null, false, '{}', array[:'ext' || '|' || :'bpay' || '|-500', :'drv' || '|' || :'bpay' || '|400']), '^PT409:ledger_unbalanced', 'lines that do not sum to zero are refused');
select matches(pg_temp.attempt(:'e2', 'k2', 'posting', null, false, '{}', array[:'drv' || '|' || :'bpay' || '|0']), '^23514:', 'a zero-amount line is refused');
select matches(pg_temp.attempt(:'e2', 'k2', 'posting', null, false, '{}', array[]::text[]), '^PT409:ledger_entry_lines', 'an entry with no lines is refused at commit');

-- 7-11 no-negative: system accounts exempt, refund entries (kind refund) exempt, "must not get worse"
select matches(pg_temp.attempt(:'e2', 'k2', 'posting', null, false, '{}', array[:'drv' || '|' || :'bpay' || '|-1500', :'ext' || '|' || :'bpay' || '|1500']), '^PT409:ledger_insufficient', 'a debit that takes a no-negative balance below zero is refused');
select is((select balance_minor from public.ledger_balances where account_id = :'ext' and bucket_id = :'bpay'), -1000::bigint, 'the system account went negative without being refused');
select is(pg_temp.attempt(:'e3', 'k3', 'posting', null, false, '{}', array[:'drv' || '|' || :'bneg' || '|-300', :'ext' || '|' || :'bneg' || '|300']), 'ok', 'an allow-negative bucket may go below zero');
select is(pg_temp.attempt(:'e4', 'refund:k4', 'refund', null, false, '{}', array[:'hub' || '|' || :'bpay' || '|-200', :'ext' || '|' || :'bpay' || '|200']), 'ok', 'a refund entry (kind refund) is exempt from no-negative on every leg');
select matches(pg_temp.attempt(:'e6', 'k4b', 'posting', null, false, '{"kind":"refund"}', array[:'hub' || '|' || :'bpay' || '|-200', :'ext' || '|' || :'bpay' || '|200']), '^PT409:ledger_insufficient', 'a posting whose source says refund is no longer exempt: the exemption is the entry kind');
select is(pg_temp.attempt(:'e5', 'k5', 'posting', null, false, '{}', array[:'hub' || '|' || :'bpay' || '|100', :'ext' || '|' || :'bpay' || '|-100']), 'ok', 'a line that improves a negative balance is allowed');
select matches(pg_temp.attempt(:'e6', 'k6', 'posting', null, false, '{}', array[:'hub' || '|' || :'bpay' || '|-50', :'ext' || '|' || :'bpay' || '|50']), '^PT409:ledger_insufficient', 'a line that makes a negative balance worse is refused');

-- 12-16 exact reversal
select is(pg_temp.attempt(:'e6', 'k6', 'reversal', :'e1', false, '{}', array[:'ext' || '|' || :'bpay' || '|1000', :'drv' || '|' || :'bpay' || '|-1000']), 'ok', 'the exact negation of an entry posts as its reversal');
select is((select balance_minor from public.ledger_balances where account_id = :'drv' and bucket_id = :'bpay'), 0::bigint, 'an entry and its reversal net to zero');
select matches(pg_temp.attempt(:'e7', 'k7', 'reversal', :'e1', false, '{}', array[:'ext' || '|' || :'bpay' || '|1000', :'drv' || '|' || :'bpay' || '|-1000']), '^23505:', 'an entry can be reversed only once');
select matches(pg_temp.attempt(:'e7', 'k7', 'reversal', :'e6', false, '{}', array[:'ext' || '|' || :'bpay' || '|-1000', :'drv' || '|' || :'bpay' || '|1000']), '^PT409:ledger_reversal_of_reversal', 'a reversal cannot be reversed');
select matches(pg_temp.attempt(:'e7', 'k7', 'reversal', :'e3', false, '{}', array[:'ext' || '|' || :'bneg' || '|-299', :'drv' || '|' || :'bneg' || '|299']), '^PT409:ledger_reversal_mismatch', 'a reversal that is not the exact negation is refused');
select matches(pg_temp.attempt(:'e7', 'k7', 'posting', :'e3', false, '{}', array[:'ext' || '|' || :'bneg' || '|-300', :'drv' || '|' || :'bneg' || '|300']), '^23514:', 'only a reversal entry may carry reverses');

-- 17-20 idempotency key, immutability
select matches(pg_temp.attempt(:'e7', 'k1', 'posting', null, false, '{}', array[:'ext' || '|' || :'bpay' || '|-1', :'drv' || '|' || :'bpay' || '|1']), '^23505:', 'an idempotency key is unique per workspace');
select matches(pg_temp.sqlstate_of(format($$update public.ledger_entries set reason = 'x' where id = %L$$, :'e1')), '^PT409:ledger_immutable', 'an entry cannot be updated');
select matches(pg_temp.sqlstate_of(format($$delete from public.ledger_lines where entry_id = %L$$, :'e1')), '^PT409:ledger_immutable', 'lines cannot be deleted');
-- a plain TRUNCATE is stopped by the foreign key from ledger_drift_reviews before the trigger; CASCADE reaches the trigger
select matches(pg_temp.sqlstate_of('truncate public.ledger_lines'), '^(PT409:ledger_immutable|0A000)', 'lines cannot be truncated');
select matches(pg_temp.sqlstate_of('truncate public.ledger_lines cascade'), '^PT409:ledger_immutable', 'nor with CASCADE');

-- 21-23 line rules
select matches(pg_temp.attempt(:'e7', 'k7', 'posting', null, false, '{}', array[:'ext' || '|' || :'bpay' || '|-5|USD', :'drv' || '|' || :'bpay' || '|5|USD']), '^PT409:ledger_currency', 'a line whose currency differs from its bucket is refused');
select matches(pg_temp.attempt(:'e7', 'k7', 'posting', null, false, '{}', array[:'ext' || '|' || :'bold' || '|-5', :'drv' || '|' || :'bold' || '|5']), '^PT409:ledger_bucket_archived', 'an archived bucket takes no new postings');
select matches(pg_temp.attempt(:'e7', 'k7', 'posting', null, false, '{}', array[:'ext' || '|' || :'bpay' || '|-5||opening_drift', :'drv' || '|' || :'bpay' || '|5||opening_drift']), '^PT409:ledger_drift_tag', 'the opening_drift tag is refused outside an opening entry');

-- 24 transfer pair
select matches(pg_temp.sqlstate_of(format($$insert into public.ledger_entries (workspace_id, kind, idempotency_key, request_hash, effective_at) values (%L, 'transfer', 'kt', 'h', now())$$, :'ws_a')), '^23514:', 'a transfer carries its transfer_group');

-- 25 historical entries are stored but never touch the cache
select is(pg_temp.attempt(:'e8', 'hist:k8', 'posting', null, true, '{}', array[:'ext' || '|' || :'bneg' || '|-500', :'drv' || '|' || :'bneg' || '|500']), 'ok', 'a historical entry posts');
select is((select balance_minor from public.ledger_balances where account_id = :'drv' and bucket_id = :'bneg'), -300::bigint, 'and does not change the balance');

-- 26-28 bucket rules
select matches(pg_temp.sqlstate_of(format($$update public.ledger_buckets set key = 'renamed' where id = %L$$, :'bpay')), '^PT409:ledger_bucket_in_use', 'a bucket key is fixed once a line uses it');
select matches(pg_temp.sqlstate_of(format($$delete from public.ledger_buckets where id = %L$$, :'bold')), '^PT409:ledger_immutable', 'a bucket is archived, never deleted');
select matches(pg_temp.sqlstate_of(format($$update public.ledger_buckets set allow_negative = false where id = %L$$, :'bneg')), '^PT409:ledger_negative_balances', 'a bucket cannot become no-negative while a balance is below zero');

-- 40-44 a reversal never escapes its checks, whatever the insert order
select matches(pg_temp.attempt(:'e9', 'k9', 'reversal', :'e10', false, '{}', array[:'ext' || '|' || :'bneg' || '|1000', :'drv' || '|' || :'bneg' || '|-1000']), '^23503:', 'a reversal inserted before its target is refused (the foreign key is immediate)');
select is(pg_temp.reversal_first_same_statement(:'e9', :'e10', :'drv', :'ext', :'bneg'), 'PT409:ledger_reversal_historical', 'a reversal inserted before a historical target in one statement is refused at commit');
select is(pg_temp.attempt(:'e9', 'hist:k9', 'posting', null, true, '{}', array[:'ext' || '|' || :'bsys' || '|-700', :'drv' || '|' || :'bsys' || '|700']), 'ok', 'a historical posting on a second bucket');
select is(pg_temp.attempt(:'e10', 'k10', 'reversal', :'e9', false, '{}', array[:'ext' || '|' || :'bsys' || '|700', :'drv' || '|' || :'bsys' || '|-700']), 'ok', 'its reversal posts');
select is((select historical from public.ledger_entries where id = :'e10') and (select balance_minor from public.ledger_balances where account_id = :'drv' and bucket_id = :'bsys') is null, true, 'the reversal of a historical entry is itself historical and leaves the balance untouched');

set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.app_rev1', pg_temp.attempt(:'e17', 'k17', 'reversal', :'e18', false, '{}', array[:'ext' || '|' || :'bneg' || '|1000', :'drv' || '|' || :'bneg' || '|-1000']), true);
select set_config('t.app_rev2', pg_temp.reversal_first_same_statement(:'e19', :'e20', :'drv', :'ext', :'bneg'), true);
select set_config('t.app_replay', pg_temp.sqlstate_of(format($$insert into public.ledger_entries (workspace_id, kind, idempotency_key, request_hash, effective_at) values (%L, 'posting', 'k1', 'h', now())$$, :'ws_a')), true);
reset role;
select matches(current_setting('t.app_rev1'), '^23503:', 'as wb_app: a reversal inserted before its target is refused');
select is(current_setting('t.app_rev2'), 'PT409:ledger_reversal_historical', 'as wb_app: a reversal inserted first in one statement is refused at commit');
select is(current_setting('t.app_replay'), '23505:ledger_idempotency_replay', 'as wb_app: a replayed key is refused before it takes a seq');

-- 45-47 idempotency: a replay burns no seq
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_entries (workspace_id, kind, idempotency_key, request_hash, effective_at) values (%L, 'posting', 'k1', 'h', now())$$, :'ws_a')), '23505:ledger_idempotency_replay', 'a replayed idempotency key is refused before it takes a seq');
select is((select max(seq) from public.ledger_entries where workspace_id = :'ws_a'), (select count(*) from public.ledger_entries where workspace_id = :'ws_a'), 'seq has no gaps after refused replays and failed posts');
select is((select last_seq from public.ledger_counters where workspace_id = :'ws_a'), (select max(seq) from public.ledger_entries where workspace_id = :'ws_a'), 'and the counter equals the highest seq');

-- 48-51 per-currency balance, line count
select matches(pg_temp.attempt(:'e11', 'k11', 'posting', null, false, '{}', array[:'drv' || '|' || :'bneg' || '|5']), '^PT409:ledger_entry_lines', 'a single non-zero line is refused');
select is(pg_temp.attempt(:'e11', 'k11', 'posting', null, false, '{}', array[:'ext' || '|' || :'busd' || '|-5|USD', :'drv' || '|' || :'busd' || '|5|USD', :'ext' || '|' || :'bneg' || '|-7', :'drv' || '|' || :'bneg' || '|7']), 'ok', 'an entry balanced in each currency posts');
select matches(pg_temp.attempt(:'e12', 'k12', 'posting', null, false, '{}', array[:'ext' || '|' || :'busd' || '|-5|USD', :'drv' || '|' || :'busd' || '|5|USD', :'ext' || '|' || :'bneg' || '|-3', :'drv' || '|' || :'bneg' || '|2']), '^PT409:ledger_unbalanced', 'an entry unbalanced in one currency is refused');
select matches(pg_temp.attempt(:'e12', 'k12', 'posting', null, false, '{}', array[:'ext' || '|' || :'busd' || '|-5|USD', :'drv' || '|' || :'bneg' || '|5']), '^PT409:ledger_unbalanced', 'amounts of different currencies never offset each other');

-- 52 lines cannot join an entry that is not part of this transaction
select matches(pg_temp.sqlstate_of(format($$insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency) values (%L, gen_random_uuid(), %L, %L, 1, 'INR')$$, :'ws_a', :'drv', :'bneg')), '^PT409:ledger_entry_closed', 'a line for an entry that is not in this transaction is refused');

-- 53 a bucket archived after use can still take its reversals
select is(pg_temp.attempt(:'e12', 'k12', 'posting', null, false, '{}', array[:'ext' || '|' || :'barc' || '|-40', :'drv' || '|' || :'barc' || '|40']), 'ok', 'a posting on a bucket that is archived later');
update public.ledger_buckets set archived_at = now() where id = :'barc';
select is(pg_temp.attempt(:'e13', 'k13', 'reversal', :'e12', false, '{}', array[:'ext' || '|' || :'barc' || '|40', :'drv' || '|' || :'barc' || '|-40']), 'ok', 'its reversal still posts on the archived bucket');

-- 55-56 the opening drift tag, positive case
insert into public.ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values (:'ws_a', 'refunds', array['refunds']);
select is(pg_temp.attempt(:'e14', 'open:hub_1:1', 'opening', null, false, '{}', array[:'hub' || '|' || :'bneg' || '|-40||opening_drift', :'oeq' || '|' || :'bneg' || '|40']), 'ok', 'an opening entry may carry opening_drift lines in the settlement bucket');

-- 57-58 account and bucket identity freeze once used
select matches(pg_temp.sqlstate_of(format($$update public.ledger_accounts set key = 'renamed' where id = %L$$, :'drv')), '^PT409:ledger_account_in_use', 'an account key is fixed once a line uses it');
select matches(pg_temp.sqlstate_of(format($$update public.ledger_buckets set currency = 'USD' where id = %L$$, :'bpay')), '^PT409:ledger_bucket_in_use', 'a bucket currency is fixed once a line uses it');

-- 59-62 flipping a bucket to no-negative: system accounts do not count, others are named, the force path is service-only and logged
select is(pg_temp.attempt(:'e16', 'k16', 'posting', null, false, '{}', array[:'ext' || '|' || :'bsys' || '|-50', :'drv' || '|' || :'bsys' || '|50']), 'ok', 'a posting that leaves only the system account negative');
select is(pg_temp.sqlstate_of(format($$update public.ledger_buckets set allow_negative = false where id = %L$$, :'bsys')), 'ok', 'a bucket whose only negative balance is a system account can become no-negative');
select is(pg_temp.detail_of(format($$update public.ledger_buckets set allow_negative = false where id = %L$$, :'bneg')), 'driver_1, hub_1', 'the refusal names the accounts below zero');
select set_config('wb.ledger_force', '1', true);
select matches(pg_temp.sqlstate_of(format($$update public.ledger_buckets set allow_negative = false where id = %L$$, :'bneg')), '^PT409:ledger_negative_balances', 'setting the old force flag no longer bypasses the guard');
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.app_force', pg_temp.sqlstate_of(format($$select private.ledger_force_no_negative(%L, %L, %L, 'because')$$, :'ws_a', :'bneg', :'alice')), true);
select set_config('t.app_counter', pg_temp.sqlstate_of(format($$insert into public.ledger_counters (workspace_id, last_seq) values (%L, 5)$$, :'dws')), true);
select set_config('t.app_balance', pg_temp.sqlstate_of(format($$insert into public.ledger_balances (workspace_id, account_id, bucket_id, balance_minor, line_count, last_seq) values (%L, %L, %L, 1, 1, 1)$$, :'ws_a', :'hub', :'bsys')), true);
select set_config('t.app_post', pg_temp.attempt(:'e15', 'k15', 'posting', null, false, '{}', array[:'ext' || '|' || :'bpay' || '|-10', :'hub' || '|' || :'bpay' || '|10']), true);
reset role;
select matches(current_setting('t.app_force'), '^42501:platform_forbidden', 'an ordinary wb_app session cannot call the force function');
select matches(current_setting('t.app_counter'), '^42501:', 'wb_app cannot write the counter');
select matches(current_setting('t.app_balance'), '^42501:', 'wb_app cannot insert into the balance cache');
select is(current_setting('t.app_post'), 'ok', 'a balanced entry posts as wb_app under the tenant wall');
-- the way the service calls it: its own connection (session wb_service, no claims, role wb_app) with a throwaway workspace
select set_config('t.svc_force', (select r from extensions.dblink(pg_temp.svc_conn(),
    format($q$begin;
      insert into public.workspaces (id, name, slug, key, owner_id) values (%1$L, 'Ledger svc probe', 'ledger-svc-probe', 'ledger_svc_probe', %2$L);
      insert into public.ledger_accounts (workspace_id, id, key, label) values (%1$L, '01900000-0000-7000-8000-0000000f0001', 'a', 'A'), (%1$L, '01900000-0000-7000-8000-0000000f0002', 'b', 'B');
      insert into public.ledger_buckets (workspace_id, id, key, label, allow_negative) values (%1$L, '01900000-0000-7000-8000-0000000f0003', 'x', 'X', true);
      insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at) values (%1$L, '01900000-0000-7000-8000-0000000f0004', 'posting', 'p1', 'h', now());
      insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency) values
        (%1$L, '01900000-0000-7000-8000-0000000f0004', '01900000-0000-7000-8000-0000000f0001', '01900000-0000-7000-8000-0000000f0003', -5, 'INR'),
        (%1$L, '01900000-0000-7000-8000-0000000f0004', '01900000-0000-7000-8000-0000000f0002', '01900000-0000-7000-8000-0000000f0003', 5, 'INR');
      update public.ledger_balances set balance_minor = balance_minor + 7 where account_id = '01900000-0000-7000-8000-0000000f0002';
      set session authorization wb_service; set local role wb_app;
      select set_config('request.jwt.claims', '', true);
      select private.ledger_force_no_negative(%1$L, '01900000-0000-7000-8000-0000000f0003', %2$L, 'cleared by the service');
      select set_config('t.rebuilt', private.ledger_rebuild_balances(%1$L)::text, true);
      reset role; reset session authorization;
      select (select allow_negative::text from public.ledger_buckets where id = '01900000-0000-7000-8000-0000000f0003') || ',' ||
             (select count(*)::text from public.ledger_force_log where actor = %2$L) || ',' || current_setting('t.rebuilt')$q$, :'svcws', :'alice')) as t(r text) limit 1), true);
select is(current_setting('t.svc_force'), 'false,1,1', 'called as the service: force switches the bucket and logs it, rebuild reports the one corrupted row');
-- a bucket of ANOTHER workspace, visible in that session: named with the wrong workspace id it must be refused and left alone
select set_config('t.svc_wrong', (select r from extensions.dblink(pg_temp.svc_conn(),
    format($q$begin;
      insert into public.workspaces (id, name, slug, key, owner_id) values (%1$L, 'Ledger svc A', 'ledger-svc-a', 'ledger_svc_a', %3$L), (%2$L, 'Ledger svc B', 'ledger-svc-b', 'ledger_svc_b', %3$L);
      insert into public.ledger_buckets (workspace_id, id, key, label, allow_negative) values (%2$L, '01900000-0000-7000-8000-0000000f0013', 'x', 'X', true);
      set session authorization wb_service; set local role wb_app;
      select set_config('request.jwt.claims', '', true);
      do $d$ begin
        perform private.ledger_force_no_negative(%1$L, '01900000-0000-7000-8000-0000000f0013', %3$L, 'wrong workspace');
        perform set_config('t.err', 'no error', true);
      exception when others then perform set_config('t.err', sqlerrm, true); end $d$;
      reset role; reset session authorization;
      select current_setting('t.err') || ',' || (select allow_negative::text from public.ledger_buckets where id = '01900000-0000-7000-8000-0000000f0013') || ',' ||
             (select count(*)::text from public.ledger_force_log where workspace_id in (%1$L, %2$L))$q$, :'svcws', 'dddddddd-0000-0000-0000-0000000000d3', :'alice')) as t(r text) limit 1), true);
select is(split_part(current_setting('t.svc_wrong'), ',', 1), 'ledger_bucket_not_found', 'forcing a bucket that belongs to another workspace is refused');
select is(split_part(current_setting('t.svc_wrong'), ',', 2), 'true', 'and leaves that bucket alone');
select is(split_part(current_setting('t.svc_wrong'), ',', 3), '0', 'with no log row in either workspace');

-- 66 workspace purge takes the ledger with it
insert into public.workspaces (id, name, slug, key, owner_id) values (:'dws', 'Ledger purge probe', 'ledger-purge-probe', 'ledger_purge_probe', :'alice');
insert into public.ledger_accounts (workspace_id, id, key, label) values (:'dws', '01900000-0000-7000-8000-0000000d0001', 'a', 'A'), (:'dws', '01900000-0000-7000-8000-0000000d0002', 'b', 'B');
insert into public.ledger_buckets (workspace_id, id, key, label) values (:'dws', '01900000-0000-7000-8000-0000000d0003', 'x', 'X');
insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at) values (:'dws', '01900000-0000-7000-8000-0000000d0004', 'posting', 'p1', 'h', now());
insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency) values
  (:'dws', '01900000-0000-7000-8000-0000000d0004', '01900000-0000-7000-8000-0000000d0001', '01900000-0000-7000-8000-0000000d0003', -5, 'INR'),
  (:'dws', '01900000-0000-7000-8000-0000000d0004', '01900000-0000-7000-8000-0000000d0002', '01900000-0000-7000-8000-0000000d0003', 5, 'INR');
delete from public.workspaces where id = :'dws';
select is((select count(*)::int from public.ledger_lines where workspace_id = :'dws') + (select count(*)::int from public.ledger_entries where workspace_id = :'dws') + (select count(*)::int from public.ledger_balances where workspace_id = :'dws'), 0, 'deleting a workspace removes its ledger rows');

-- 29-31 derived balances: the cache is the sum of the lines, and can be rebuilt
select is((select count(*)::int from (
  select account_id, bucket_id, sum(l.amount_minor) s from public.ledger_lines l join public.ledger_entries e on e.workspace_id = l.workspace_id and e.id = l.entry_id
   where not e.historical group by 1, 2) x
  full join public.ledger_balances b using (account_id, bucket_id) where coalesce(x.s, 0) <> coalesce(b.balance_minor, 0)), 0, 'the cache equals the sum of the non-historical lines everywhere');
select is((select sum(balance_minor)::bigint from public.ledger_balances where workspace_id = :'ws_a'), 0::bigint, 'the workspace trial balance is zero');
update public.ledger_balances set balance_minor = balance_minor + 7 where account_id = :'hub' and bucket_id = :'bpay';
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.app_rebuild', pg_temp.sqlstate_of(format($$select private.ledger_rebuild_balances(%L)$$, :'ws_a')), true);
reset role;
select matches(current_setting('t.app_rebuild'), '^42501:platform_forbidden', 'an ordinary wb_app session cannot rebuild the cache');
select is(private.ledger_rebuild_balances_core(:'ws_a'), 1, 'rebuild reports the one corrupted row');
select is((select balance_minor from public.ledger_balances where account_id = :'hub' and bucket_id = :'bpay'), -90::bigint, 'and restores it from the lines');

-- 32-35 tenant wall and grants (wb_app): values captured under the role, asserted after reset
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.alice_sees', (select count(*)::text from public.ledger_entries) || ',' || (select count(*)::text from public.ledger_balances), true);
select set_config('t.alice_upd_bal', pg_temp.sqlstate_of(format($$update public.ledger_balances set balance_minor = 1 where account_id = %L$$, :'drv')), true);
select set_config('t.alice_upd_entry', pg_temp.sqlstate_of(format($$update public.ledger_entries set reason = 'x' where id = %L$$, :'e1')), true);
select pg_temp.login(:'zed');
select set_config('t.zed_sees', (select count(*)::text from public.ledger_entries) || ',' || (select count(*)::text from public.ledger_lines), true);
select set_config('t.zed_insert', pg_temp.sqlstate_of(format($$insert into public.ledger_accounts (workspace_id, key, label) values (%L, 'sneaky', 'x')$$, :'ws_a')), true);
reset role;
select is(current_setting('t.alice_sees'), (select count(*)::text from public.ledger_entries) || ',' || (select count(*)::text from public.ledger_balances), 'a member sees the workspace entries and balances');
select matches(current_setting('t.alice_upd_bal'), '^42501:', 'wb_app cannot write the balance cache directly');
select matches(current_setting('t.alice_upd_entry'), '^42501:', 'wb_app has no UPDATE on entries');
select is(current_setting('t.zed_sees') || ' ' || current_setting('t.zed_insert'), '0,0 42501:new row violates row-level security policy for table "ledger_accounts"', 'a user outside the workspace sees nothing and cannot write');


-- 75-77 the commit-time check runs once per entry and line count (not once per line), and never lets a later line escape it
\set e21 '01900000-0000-7000-8000-0000000e0021'
create function pg_temp.late_line(p_id uuid, p_ext uuid, p_drv uuid, p_bucket uuid) returns text language plpgsql as $$
begin
  insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at) values ('acacacac-0000-0000-0000-000000000001', p_id, 'posting', 'late-' || p_id, 'h', now());
  insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency) values
    ('acacacac-0000-0000-0000-000000000001', p_id, p_ext, p_bucket, -100, 'INR'), ('acacacac-0000-0000-0000-000000000001', p_id, p_drv, p_bucket, 100, 'INR');
  set constraints all immediate;
  set constraints all deferred;
  -- the entry was checked and memoised at two lines; a third line must be checked again
  insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency) values ('acacacac-0000-0000-0000-000000000001', p_id, p_drv, p_bucket, 50, 'INR');
  set constraints all immediate;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;
select is(pg_temp.late_line(:'e21', :'ext', :'drv', :'bpay'), 'PT409:ledger_unbalanced', 'a line added after a passed check is checked again');
select pg_temp.post(:'e20', 'memo-1', 'posting', null, false, '{}', array[:'ext' || '|' || :'bpay' || '|-10', :'drv' || '|' || :'bpay' || '|10', :'ext' || '|' || :'bpay' || '|-5', :'hub' || '|' || :'bpay' || '|5']);
select is((select memo_lines from public.ledger_counters where workspace_id = :'ws_a' and memo_entry = :'e20' and memo_txid = pg_current_xact_id()), 4, 'a four-line entry is memoised once on the workspace counter, at its line count');
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.app_memo', pg_temp.sqlstate_of(format($$update public.ledger_counters set memo_lines = 4 where workspace_id = %L$$, :'ws_a')), true);
reset role;
select matches(current_setting('t.app_memo'), '^42501:', 'wb_app cannot write the memo');

-- 78-80 ledger_settings names only buckets that exist in the workspace
select is(pg_temp.sqlstate_of(format($$update public.ledger_settings set settlement_bucket_key = 'nope', outstanding_bucket_keys = array['nope'] where workspace_id = %L$$, :'ws_a')), 'PT409:ledger_settings_bucket_unknown', 'a settlement key naming no bucket is refused');
select is(pg_temp.sqlstate_of(format($$update public.ledger_settings set outstanding_bucket_keys = array['refunds', 'ghost'] where workspace_id = %L$$, :'ws_a')), 'PT409:ledger_settings_bucket_unknown', 'an outstanding key naming no bucket is refused');
select is(pg_temp.sqlstate_of(format($$update public.ledger_settings set outstanding_bucket_keys = array['refunds', 'payable'] where workspace_id = %L$$, :'ws_a')), 'ok', 'existing bucket keys are accepted');


-- 81-89 settings guard (insert and update paths, NULLs, size, archived, rename/archive, cross-workspace) and the entry date range
\set xws '\'dddddddd-0000-0000-0000-0000000000d3\''
insert into public.workspaces (id, name, slug, key, owner_id) values ('dddddddd-0000-0000-0000-0000000000d3', 'Ledger other', 'ledger-other', 'ledger_other', :'zed');
insert into public.ledger_buckets (workspace_id, key, label) values ('dddddddd-0000-0000-0000-0000000000d3', 'secretkey', 'Secret');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values (%L, 'nope', array['nope'])$$, 'dddddddd-0000-0000-0000-0000000000d3')), 'PT409:ledger_settings_bucket_unknown', 'the insert path is guarded too');
select is(pg_temp.sqlstate_of(format($$update public.ledger_settings set outstanding_bucket_keys = array['refunds', null] where workspace_id = %L$$, :'ws_a')), 'PT409:ledger_settings_keys_invalid', 'a NULL element is refused');
select is(pg_temp.sqlstate_of(format($$update public.ledger_settings set outstanding_bucket_keys = (select array_agg('refunds'::text) from generate_series(1, 51)) where workspace_id = %L$$, :'ws_a')), 'PT409:ledger_settings_keys_invalid', 'more than 50 keys are refused');
select is(pg_temp.sqlstate_of(format($$update public.ledger_settings set outstanding_bucket_keys = array['refunds', 'old'] where workspace_id = %L$$, :'ws_a')), 'PT409:ledger_settings_bucket_unknown', 'an archived bucket cannot be named');
insert into public.ledger_buckets (workspace_id, id, key, label) values (:'ws_a', '01900000-0000-7000-8000-0000000b0007', 'tmp1', 'Temp');
update public.ledger_settings set outstanding_bucket_keys = array['refunds', 'tmp1'] where workspace_id = :'ws_a';
select is(pg_temp.sqlstate_of(format($$update public.ledger_buckets set key = 'tmp2' where id = %L$$, '01900000-0000-7000-8000-0000000b0007')), 'PT409:ledger_bucket_in_settings', 'a bucket the settings name cannot be renamed');
select is(pg_temp.sqlstate_of(format($$update public.ledger_buckets set archived_at = now() where id = %L$$, '01900000-0000-7000-8000-0000000b0007')), 'PT409:ledger_bucket_in_settings', 'nor archived');
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.xws', pg_temp.sqlstate_of(format($$insert into public.ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values (%L, 'secretkey', array['secretkey'])$$, 'dddddddd-0000-0000-0000-0000000000d3')) || ' | ' || pg_temp.sqlstate_of(format($$insert into public.ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values (%L, 'nokey', array['nokey'])$$, 'dddddddd-0000-0000-0000-0000000000d3')), true);
reset role;
select is(current_setting('t.xws'), '42501:new row violates row-level security policy for table "ledger_settings" | 42501:new row violates row-level security policy for table "ledger_settings"', 'a member of another workspace gets the same answer whether or not the bucket key exists there');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_entries (workspace_id, kind, idempotency_key, request_hash, effective_at) values (%L, 'posting', 'future', 'h', now() + interval '1 hour')$$, :'ws_a')), 'PT409:ledger_effective_at_range', 'an entry dated an hour ahead is refused by the database');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_entries (workspace_id, kind, idempotency_key, request_hash, effective_at) values (%L, 'posting', 'ancient', 'h', timestamptz '1999-12-31 23:59:59+00')$$, :'ws_a')) || ' ' || pg_temp.sqlstate_of(format($$insert into public.ledger_entries (workspace_id, kind, idempotency_key, request_hash, effective_at, historical) values (%L, 'posting', 'hist:1999', 'h', timestamptz '1999-12-31 23:59:59+00', true)$$, :'ws_a')), 'PT409:ledger_effective_at_range ok', 'a live entry before 2000 is refused; a historical one is not');

select * from finish();
