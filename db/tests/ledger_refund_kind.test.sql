-- @feature integrations
-- @description ledger refund entry kind (SP-CB-10): refund: key both ways, live and not a reversal, exempt from no-negative
-- Run with: node scripts/db.mjs test ledger_refund_kind.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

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
  (:'ws_a', :'bpay', 'payable', 'Payable', 'INR', false);

select is(pg_temp.attempt(:'d1', 'refund:r1', 'refund', null, false, array[:'drv' || '|' || :'bpay' || '|-5000', :'ext' || '|' || :'bpay' || '|5000']), 'ok', 'a refund lands even though the payer has no balance (no-negative does not apply to the refund kind)');
select is(pg_temp.attempt(:'d2', 'k-plain-neg', 'posting', null, false, array[:'drv' || '|' || :'bpay' || '|-5000', :'ext' || '|' || :'bpay' || '|5000']), 'PT409:ledger_insufficient', 'a plain posting that takes the payer further negative is refused');
select is(pg_temp.attempt(:'d3', 'k-plain-refund', 'refund', null, false, array[:'drv' || '|' || :'bpay' || '|-1', :'ext' || '|' || :'bpay' || '|1']), 'PT409:ledger_refund_key', 'a refund needs a refund: key');
select is(pg_temp.attempt(:'d4', 'refund:r2', 'posting', null, false, array[:'ext' || '|' || :'bpay' || '|-1', :'drv' || '|' || :'bpay' || '|1']), 'PT409:ledger_refund_key', 'refund: is reserved: a posting cannot take it');
select is(pg_temp.attempt(:'d5', 'refund:r3', 'refund', null, true, array[:'drv' || '|' || :'bpay' || '|-1', :'ext' || '|' || :'bpay' || '|1']), 'PT409:ledger_refund_shape', 'a refund is never historical');
select is(pg_temp.attempt(:'d6', 'refund:r4', 'reversal', :'d1', false, array[:'ext' || '|' || :'bpay' || '|-5000', :'drv' || '|' || :'bpay' || '|5000']), 'PT409:ledger_refund_key', 'a reversal cannot take a refund: key either');
select is(pg_temp.attempt(:'d7', 'refundfail:r1', 'reversal', :'d1', false, array[:'ext' || '|' || :'bpay' || '|-5000', :'drv' || '|' || :'bpay' || '|5000']), 'ok', 'the reversal of a refund takes its own refundfail: key');

select * from finish();
rollback;
