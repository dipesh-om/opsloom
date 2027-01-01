-- @feature integrations
-- @description ledger down_payment entry kind (CE-L2): dp: key both ways, down_payment bucket only, credits only, exact reversal
-- Run with: node scripts/db.mjs test ledger_down_payment.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set ext  '01900000-0000-7000-8000-0000000a0001'
\set drv  '01900000-0000-7000-8000-0000000a0002'
\set bdp  '01900000-0000-7000-8000-0000000b0001'
\set bpay '01900000-0000-7000-8000-0000000b0002'
\set d1 '01900000-0000-7000-8000-0000000e0001'
\set d2 '01900000-0000-7000-8000-0000000e0002'
\set d3 '01900000-0000-7000-8000-0000000e0003'
\set d4 '01900000-0000-7000-8000-0000000e0004'
\set d5 '01900000-0000-7000-8000-0000000e0005'
\set d6 '01900000-0000-7000-8000-0000000e0006'
\set d7 '01900000-0000-7000-8000-0000000e0007'
\set d8 '01900000-0000-7000-8000-0000000e0008'
\set d9 '01900000-0000-7000-8000-0000000e0009'

create function pg_temp.post(p_id uuid, p_key text, p_kind text, p_reverses uuid, p_hist bool, p_lines text[]) returns void language plpgsql as $$
declare l text; parts text[];
begin
  insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at, reverses, historical, source)
  values ('acacacac-0000-0000-0000-000000000001', p_id, p_kind, p_key, 'h', now(), p_reverses, p_hist, '{}');
  foreach l in array p_lines loop
    parts := string_to_array(l, '|');
    insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency)
    values ('acacacac-0000-0000-0000-000000000001', p_id, parts[1]::uuid, parts[2]::uuid, parts[3]::bigint, coalesce(nullif(parts[4], ''), 'INR'));
  end loop;
  set constraints all immediate;
  set constraints all deferred;
end $$;
create function pg_temp.attempt(p_id uuid, p_key text, p_kind text, p_reverses uuid, p_hist bool, p_lines text[]) returns text language plpgsql as $$
begin
  perform pg_temp.post(p_id, p_key, p_kind, p_reverses, p_hist, p_lines);
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

insert into public.ledger_accounts (workspace_id, id, key, label, system) values
  (:'ws_a', :'ext', '@external', 'External', true),
  (:'ws_a', :'drv', 'customer_1', 'Customer 1', false)
  on conflict (workspace_id, key) do update set id = excluded.id;
insert into public.ledger_buckets (workspace_id, id, key, label, currency, allow_negative) values
  (:'ws_a', :'bdp', 'down_payment', 'Down payment', 'INR', false),
  (:'ws_a', :'bpay', 'payable', 'Payable', 'INR', false);

select is(pg_temp.attempt(:'d1', 'dp:r1', 'down_payment', null, false, array[:'ext' || '|' || :'bdp' || '|-5000', :'drv' || '|' || :'bdp' || '|5000']), 'ok', 'a down payment lands: dp: key, down_payment bucket, credit to the ordinary account');
select is(pg_temp.attempt(:'d2', 'k-plain', 'down_payment', null, false, array[:'ext' || '|' || :'bdp' || '|-5000', :'drv' || '|' || :'bdp' || '|5000']), 'PT409:ledger_down_payment_key', 'a down payment needs a dp: key');
select is(pg_temp.attempt(:'d3', 'dp:r2', 'posting', null, false, array[:'ext' || '|' || :'bpay' || '|-5000', :'drv' || '|' || :'bpay' || '|5000']), 'PT409:ledger_down_payment_key', 'dp: is reserved: a posting cannot take it');
select is(pg_temp.attempt(:'d4', 'dp:r3', 'down_payment', null, false, array[:'ext' || '|' || :'bpay' || '|-5000', :'drv' || '|' || :'bpay' || '|5000']), 'PT409:ledger_down_payment_shape', 'a down payment touches only the down_payment bucket');
select is(pg_temp.attempt(:'d5', 'dp:r4', 'down_payment', null, true, array[:'ext' || '|' || :'bdp' || '|-5000', :'drv' || '|' || :'bdp' || '|5000']), 'PT409:ledger_down_payment_shape', 'a down payment is never historical');
select is(pg_temp.attempt(:'d6', 'dp:r5', 'down_payment', null, false, array[:'ext' || '|' || :'bdp' || '|5000', :'drv' || '|' || :'bdp' || '|-5000']), 'PT409:ledger_down_payment_shape', 'a down payment cannot debit an ordinary account');
select is(pg_temp.attempt(:'d7', 'r-dp1', 'reversal', :'d1', false, array[:'ext' || '|' || :'bdp' || '|5000', :'drv' || '|' || :'bdp' || '|-5000']), 'ok', 'a down payment is reversed by the exact negation (a reversal entry)');
select pg_temp.post(:'d9', 'dp:r6', 'down_payment', null, false, array[:'ext' || '|' || :'bdp' || '|-3000', :'drv' || '|' || :'bdp' || '|3000']);
select is(pg_temp.attempt(:'d8', 'r-dp2', 'reversal', :'d9', false, array[:'ext' || '|' || :'bdp' || '|2000', :'drv' || '|' || :'bdp' || '|-2000']), 'PT409:ledger_reversal_mismatch', 'a partial reversal of a down payment is refused');
select is((select balance_minor from public.ledger_balances where workspace_id = :'ws_a' and account_id = :'drv' and bucket_id = :'bdp'), 3000::bigint, 'the reversed down payment nets to zero, the second one still stands');
select is((select balance_minor from public.ledger_balances where workspace_id = :'ws_a' and account_id = :'drv' and bucket_id = :'bpay'), null, 'no other bucket was touched');

select throws_ok(format($$update public.ledger_buckets set allow_negative = true where workspace_id = %L and id = %L$$, :'ws_a', :'bdp'), '23514', null, 'the down_payment bucket cannot allow negative balances');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e0010', 'dp:r7', 'down_payment', null, false, array[:'ext' || '|' || :'bdp' || '|-5', :'ext' || '|' || :'bdp' || '|5']), 'PT409:ledger_down_payment_shape', 'a down payment needs at least one ordinary account credited (an all-system entry is refused)');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e0011', 'dp:r8', 'down_payment', null, false, array[:'ext' || '|' || :'bdp' || '|-5|USD', :'drv' || '|' || :'bdp' || '|5|USD']), 'PT409:ledger_currency', 'a down payment in another currency than the bucket is refused');

select * from finish();
rollback;
