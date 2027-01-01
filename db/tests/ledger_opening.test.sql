-- @feature integrations
-- @description ledger openings (CE-L1 slice 4a): shape, generation keys, one live opening per account, cut-over refusal, atomic recompute
-- Run with: node scripts/db.mjs test ledger_opening.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(61);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set alice '11111111-1111-1111-1111-111111111111'
\set zed '99999999-9999-9999-9999-999999999999'
\set ext '01900000-0000-7000-8000-0000000a0001'
\set oeq '01900000-0000-7000-8000-0000000a0004'
\set d1  '01900000-0000-7000-8000-0000000a0011'
\set d2  '01900000-0000-7000-8000-0000000a0012'
\set d3  '01900000-0000-7000-8000-0000000a0013'
\set d4  '01900000-0000-7000-8000-0000000a0014'
\set d5  '01900000-0000-7000-8000-0000000a0015'
\set bpay '01900000-0000-7000-8000-0000000b0001'
\set bneg '01900000-0000-7000-8000-0000000b0002'

create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;
-- one entry with its lines, then the commit-time checks forced: pg_temp.post(id, key, kind, reverses, historical, '{account|bucket|amount[|currency|tag]}')
create function pg_temp.post(p_id uuid, p_key text, p_kind text, p_reverses uuid, p_hist bool, p_lines text[]) returns void language plpgsql as $$
declare l text; parts text[];
begin
  insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at, reverses, historical, source)
  values ('acacacac-0000-0000-0000-000000000001', p_id, p_kind, p_key, 'h', now(), p_reverses, p_hist, '{}');
  foreach l in array p_lines loop
    parts := string_to_array(l, '|');
    insert into public.ledger_lines (workspace_id, entry_id, account_id, bucket_id, amount_minor, currency, tag)
    values ('acacacac-0000-0000-0000-000000000001', p_id, parts[1]::uuid, parts[2]::uuid, parts[3]::bigint, coalesce(nullif(parts[4], ''), 'INR'), nullif(parts[5], ''));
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
-- the exact negation of an entry's lines, as the lines array of its reversal
create function pg_temp.negated(p_entry uuid) returns text[] language sql as $$
  select array_agg(account_id || '|' || bucket_id || '|' || (-amount_minor) order by id) from public.ledger_lines where entry_id = p_entry;
$$;
create function pg_temp.live_openings(p_account uuid) returns int language sql as $$
  select count(*)::int from public.ledger_entries o
   where o.kind = 'opening' and exists (select 1 from public.ledger_lines l where l.entry_id = o.id and l.account_id = p_account)
     and not exists (select 1 from public.ledger_entries r where r.reverses = o.id);
$$;
create function pg_temp.bal(p_account uuid, p_bucket uuid) returns bigint language sql as $$
  select coalesce((select balance_minor from public.ledger_balances where account_id = p_account and bucket_id = p_bucket), 0);
$$;

insert into public.ledger_accounts (workspace_id, id, key, label, system) values
  (:'ws_a', :'ext', '@external', 'External', true),
  (:'ws_a', :'oeq', '@opening_equity', 'Opening equity', true),
  (:'ws_a', :'d1', 'd1', 'D1', false),
  (:'ws_a', :'d2', 'd2', 'D2', false),
  (:'ws_a', :'d3', 'd3', 'D3', false),
  (:'ws_a', :'d4', 'd4', 'D4', false),
  (:'ws_a', :'d5', 'd5', 'D5', false)
  on conflict (workspace_id, key) do update set id = excluded.id;
insert into public.ledger_buckets (workspace_id, id, key, label, allow_negative) values
  (:'ws_a', :'bpay', 'payable', 'Payable', false),
  (:'ws_a', :'bneg', 'refunds', 'Refunds', true);

-- 1-3 a well-formed opening posts; the equity account takes the other side
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e1001', 'open:d1:1', 'opening', null, false, array[:'d1' || '|' || :'bpay' || '|1000', :'oeq' || '|' || :'bpay' || '|-1000']), 'ok', 'an opening against @opening_equity posts');
select is(pg_temp.bal(:'d1', :'bpay'), 1000::bigint, 'the account balance is the opening');
select is(pg_temp.live_openings(:'d1'), 1, 'and it is the live opening');

-- 4-10 shape
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e1002', 'open:d2:1', 'opening', null, false, array[:'d2' || '|' || :'bpay' || '|5', :'d2' || '|' || :'bneg' || '|-5']), 'PT409:ledger_opening_shape', 'no @opening_equity line: refused');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e1003', 'open:d2:1', 'opening', null, false, array[:'d2' || '|' || :'bpay' || '|5', :'d3' || '|' || :'bpay' || '|-5']), 'PT409:ledger_opening_shape', 'two ordinary accounts: refused');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e1004', 'open:d2:1', 'opening', null, false, array[:'d2' || '|' || :'bpay' || '|5', :'ext' || '|' || :'bpay' || '|-5']), 'PT409:ledger_opening_shape', 'another system account: refused');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e1005', 'open:d2:1', 'opening', null, true, array[:'d2' || '|' || :'bpay' || '|5', :'oeq' || '|' || :'bpay' || '|-5']), 'PT409:ledger_opening_shape', 'a historical opening: refused');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e1006', 'open:d2:1', 'opening', null, false, array[:'d2' || '|' || :'bpay' || '|10', :'oeq' || '|' || :'bneg' || '|-10']), 'PT409:ledger_opening_shape', 'each bucket must balance on its own');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e1007', 'open:d3:1', 'opening', null, false, array[:'d2' || '|' || :'bpay' || '|5', :'oeq' || '|' || :'bpay' || '|-5']), 'PT409:ledger_opening_key', 'the key names the account of the lines');
select is(pg_temp.sqlstate_of(format($$select pg_temp.post(%L, %L, 'opening', null, false, array[%L, %L])$$, '01900000-0000-7000-8000-0000000e1008', 'open:d2:01', :'d2' || '|' || :'bpay' || '|5', :'oeq' || '|' || :'bpay' || '|-5')), 'PT409:ledger_opening_key', 'a generation is a plain positive number');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e1009', 'open:d2:x', 'opening', null, false, array[:'d2' || '|' || :'bpay' || '|5', :'oeq' || '|' || :'bpay' || '|-5']), 'PT409:ledger_opening_key', 'not a number: refused');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e100a', 'open:d2:1', 'posting', null, false, array[:'d2' || '|' || :'bpay' || '|5', :'ext' || '|' || :'bpay' || '|-5']), 'PT409:ledger_opening_key', 'only an opening can take an open: key');

-- 11-12 a negative outstanding needs a bucket that allows it
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e100b', 'open:d2:1', 'opening', null, false, array[:'d2' || '|' || :'bpay' || '|-50', :'oeq' || '|' || :'bpay' || '|50']), 'PT409:opening_negative_balance', 'negative in a no-negative bucket: refused');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e100c', 'open:d2:1', 'opening', null, false, array[:'d2' || '|' || :'bneg' || '|-50', :'oeq' || '|' || :'bneg' || '|50']), 'ok', 'negative in an allow_negative bucket: posts');

-- 13-14 generations and the single live opening
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e100d', 'open:d1:2', 'opening', null, false, array[:'d1' || '|' || :'bpay' || '|7', :'oeq' || '|' || :'bpay' || '|-7']), 'PT409:ledger_opening_duplicate', 'a second live opening of the account: refused at commit');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e100e', 'open:d1:3', 'opening', null, false, array[:'d1' || '|' || :'bpay' || '|7', :'oeq' || '|' || :'bpay' || '|-7']), 'PT409:ledger_opening_generation', 'a skipped generation: refused');

-- 15-18 recompute: the reversal of the old and the next generation in one transaction
create function pg_temp.recompute(p_rev uuid, p_old uuid, p_new uuid, p_key text, p_lines text[]) returns text language plpgsql as $$
begin
  perform pg_temp.post(p_rev, 'rev-' || p_rev, 'reversal', p_old, false, pg_temp.negated(p_old));
  perform pg_temp.post(p_new, p_key, 'opening', null, false, p_lines);
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;
select is(pg_temp.recompute('01900000-0000-7000-8000-0000000e2001', '01900000-0000-7000-8000-0000000e1001', '01900000-0000-7000-8000-0000000e2002', 'open:d1:2', array[:'d1' || '|' || :'bpay' || '|1250', :'oeq' || '|' || :'bpay' || '|-1250']), 'ok', 'reverse generation 1 and post generation 2 together');
select is(pg_temp.bal(:'d1', :'bpay'), 1250::bigint, 'the balance moved from 1000 to 1250 with no gap');
select is(pg_temp.live_openings(:'d1'), 1, 'exactly one live opening (generation 2)');
-- the new generation is refused (two ordinary accounts): the reversal of generation 2 must not survive either
select is(pg_temp.recompute('01900000-0000-7000-8000-0000000e2003', '01900000-0000-7000-8000-0000000e2002', '01900000-0000-7000-8000-0000000e2004', 'open:d1:3', array[:'d1' || '|' || :'bpay' || '|9', :'d4' || '|' || :'bpay' || '|-9']), 'PT409:ledger_opening_shape', 'a recompute whose new opening is refused fails');
select is(pg_temp.live_openings(:'d1') || ':' || pg_temp.bal(:'d1', :'bpay') || ':' || (select count(*) from public.ledger_entries where reverses = '01900000-0000-7000-8000-0000000e2002'), '1:1250:0', 'and nothing of it remains: generation 2 live, balance unchanged, no reversal');

-- 19-20 a reversal alone is allowed (no live opening); the next generation then posts
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e2005', 'rev-e2005', 'reversal', '01900000-0000-7000-8000-0000000e2002', false, pg_temp.negated('01900000-0000-7000-8000-0000000e2002')), 'ok', 'reversing an opening alone is allowed');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e2006', 'open:d1:3', 'opening', null, false, array[:'d1' || '|' || :'bpay' || '|1300', :'oeq' || '|' || :'bpay' || '|-1300']), 'ok', 'generation 3 posts after it');

-- 21-22 accounts are independent
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e2007', 'open:d4:1', 'opening', null, false, array[:'d4' || '|' || :'bpay' || '|40', :'oeq' || '|' || :'bpay' || '|-40']), 'ok', 'another account has its own generation 1');
select is(pg_temp.live_openings(:'d1') + pg_temp.live_openings(:'d4'), 2, 'each has one live opening');

-- drift reviews: a side table keyed by drift line, one per line, immutable, and only for an opening_drift line
insert into public.ledger_settings (workspace_id, settlement_bucket_key, outstanding_bucket_keys) values (:'ws_a', 'payable', '{payable}') on conflict (workspace_id) do update set settlement_bucket_key = 'payable', outstanding_bucket_keys = '{payable}';
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e6001', 'open:d5:1', 'opening', null, false, array[:'d5' || '|' || :'bpay' || '|100', :'d5' || '|' || :'bpay' || '|20||opening_drift', :'oeq' || '|' || :'bpay' || '|-120']), 'ok', 'an opening with a drift line posts');
create function pg_temp.review(p_line uuid) returns text language plpgsql as $$
begin
  insert into public.ledger_drift_reviews (workspace_id, line_id, reviewed_by, note) values ('acacacac-0000-0000-0000-000000000001', p_line, '01900000-0000-7000-8000-0000000ffff1', 'checked');
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;
select is(pg_temp.review((select id from public.ledger_lines where entry_id = '01900000-0000-7000-8000-0000000e6001' and tag is null and account_id = :'d5')), 'PT409:ledger_drift_line', 'a line that is not a drift line cannot be reviewed');
select is(pg_temp.review((select id from public.ledger_lines where entry_id = '01900000-0000-7000-8000-0000000e6001' and tag = 'opening_drift')), 'ok', 'a drift line can');
select is(pg_temp.review((select id from public.ledger_lines where entry_id = '01900000-0000-7000-8000-0000000e6001' and tag = 'opening_drift')), '23505:duplicate key value violates unique constraint "ledger_drift_reviews_line_key"', 'once per line');
select is(pg_temp.sqlstate_of($q$update public.ledger_drift_reviews set note = 'changed'$q$), 'PT409:ledger_immutable', 'a review is never changed');
select is(pg_temp.sqlstate_of($q$delete from public.ledger_drift_reviews$q$), 'PT409:ledger_immutable', 'nor deleted');

-- the same table as wb_app: the tenant wall, the grants, and the invoker guard that cannot see another workspace's line
create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
set local role wb_app;
select pg_temp.login(:'alice');
select is((select count(*)::int from public.ledger_drift_reviews), 1, 'a member sees their workspace''s review');
select is(pg_temp.sqlstate_of(format($q$insert into public.ledger_drift_reviews (workspace_id, line_id, reviewed_by, note) values (%L, %L, %L, 'x')$q$, :'globex', (select id from public.ledger_lines where entry_id = '01900000-0000-7000-8000-0000000e6001' and tag = 'opening_drift'), :'alice')), 'PT409:ledger_drift_line', 'a member cannot file a review into a workspace they are not in (the guard cannot see the line there)');
select is(pg_temp.sqlstate_of(format($q$update public.ledger_drift_reviews set note = 'changed' where workspace_id = %L$q$, :'ws_a')), '42501:permission denied for table ledger_drift_reviews', 'wb_app cannot UPDATE');
select is(pg_temp.sqlstate_of(format($q$delete from public.ledger_drift_reviews where workspace_id = %L$q$, :'ws_a')), '42501:permission denied for table ledger_drift_reviews', 'nor DELETE');
select pg_temp.login(:'zed');
select is((select count(*)::int from public.ledger_drift_reviews), 0, 'another workspace''s member sees none of them');
select is(pg_temp.sqlstate_of(format($q$insert into public.ledger_drift_reviews (workspace_id, line_id, reviewed_by, note) values (%L, %L, %L, 'x')$q$, :'ws_a', (select id from public.ledger_lines where entry_id = '01900000-0000-7000-8000-0000000e6001' and tag = 'opening_drift'), :'zed')), 'PT409:ledger_drift_line', 'nor file one into the first workspace (the line is hidden from them)');
select is((select count(*)::int from public.ledger_lines where entry_id = '01900000-0000-7000-8000-0000000e6001'), 0, 'the guard''s own read of lines is walled: they cannot see the line');
select is(pg_temp.sqlstate_of(format($q$insert into public.ledger_drift_reviews (workspace_id, line_id, reviewed_by, note) values (%L, '01900000-0000-7000-8000-0000000e6999', %L, 'x')$q$, :'globex', :'zed')), 'PT409:ledger_drift_line', 'a line of nobody''s (or another workspace''s) is refused by the guard before the foreign key');
reset role;
select is((select count(*)::int from public.ledger_drift_reviews), 1, 'and nothing of that was stored');

-- 23-25 a cut-over date in the future allows openings; once it has passed no opening is posted, none is reversed, and the date is frozen
insert into public.ledger_settings (workspace_id, cutover_at) values (:'ws_a', now() + interval '1 day') on conflict (workspace_id) do update set cutover_at = excluded.cutover_at;
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e3003', 'open:d3:1', 'opening', null, false, array[:'d3' || '|' || :'bpay' || '|5', :'oeq' || '|' || :'bpay' || '|-5']), 'ok', 'a cut-over date still in the future allows openings');
select is(pg_temp.sqlstate_of(format($q$update public.ledger_settings set cutover_at = now() + interval '2 days' where workspace_id = %L$q$, :'ws_a')), 'ok', 'a future cut-over date can still be moved');
update public.ledger_settings set cutover_at = now() - interval '1 minute' where workspace_id = :'ws_a';
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e3001', 'open:d3:2', 'opening', null, false, array[:'d3' || '|' || :'bpay' || '|5', :'oeq' || '|' || :'bpay' || '|-5']), 'PT409:opening_after_cutover', 'after the cut-over: no opening');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e3002', 'rev-e3002', 'reversal', '01900000-0000-7000-8000-0000000e2007', false, pg_temp.negated('01900000-0000-7000-8000-0000000e2007')), 'PT409:opening_after_cutover', 'after the cut-over an opening cannot be reversed (nor recomputed)');
select is(pg_temp.live_openings(:'d4'), 1, 'and the refused reversal left the opening live');
select is(pg_temp.sqlstate_of(format($q$update public.ledger_settings set cutover_at = null where workspace_id = %L$q$, :'ws_a')), 'PT409:cutover_frozen', 'a passed cut-over cannot be cleared');
select is(pg_temp.sqlstate_of(format($q$update public.ledger_settings set cutover_at = now() - interval '1 day' where workspace_id = %L$q$, :'ws_a')), 'PT409:cutover_frozen', 'nor moved earlier');
select is(pg_temp.sqlstate_of(format($q$update public.ledger_settings set cutover_at = now() + interval '1 day' where workspace_id = %L$q$, :'ws_a')), 'PT409:cutover_frozen', 'nor moved into the future');
select is(pg_temp.sqlstate_of(format($q$update public.ledger_settings set cutover_at = cutover_at, outstanding_bucket_keys = outstanding_bucket_keys where workspace_id = %L$q$, :'ws_a')), 'ok', 'other settings updates that keep the date still work');

-- 27 ordinary postings are untouched by all this
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e4001', 'pay:1', 'posting', null, false, array[:'d3' || '|' || :'bpay' || '|10', :'ext' || '|' || :'bpay' || '|-10']), 'ok', 'a normal posting is unaffected');

-- the recompute's reversal key belongs to a reversal of an opening
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e5001', 'openrev:d1:9', 'posting', null, false, array[:'d3' || '|' || :'bpay' || '|1', :'ext' || '|' || :'bpay' || '|-1']), 'PT409:ledger_opening_key', 'an openrev: key on a posting is refused');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e5002', 'openrev:d1:9', 'reversal', '01900000-0000-7000-8000-0000000e4001', false, pg_temp.negated('01900000-0000-7000-8000-0000000e4001')), 'PT409:ledger_opening_key', 'nor on the reversal of an ordinary entry');
select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e5003', 'openrev:d1:3', 'reversal', '01900000-0000-7000-8000-0000000e2006', false, pg_temp.negated('01900000-0000-7000-8000-0000000e2006')), 'PT409:opening_after_cutover', 'on the reversal of an opening the key is fine but the cut-over has passed');

select is(pg_temp.attempt('01900000-0000-7000-8000-0000000e4002', 'rev-e4002', 'reversal', '01900000-0000-7000-8000-0000000e4001', false, pg_temp.negated('01900000-0000-7000-8000-0000000e4001')), 'ok', 'and so is the reversal of an ordinary entry after the cut-over');


-- the freeze and the quiesce function as wb_app (the role the service runs as)
set local role wb_app;
select pg_temp.login(:'alice');
select is(pg_temp.sqlstate_of(format($q$update public.ledger_settings set cutover_at = null where workspace_id = %L$q$, :'ws_a')), 'PT409:cutover_frozen', 'wb_app: a passed cut-over cannot be cleared');
select is(pg_temp.sqlstate_of(format($q$update public.ledger_settings set cutover_at = now() + interval '1 day' where workspace_id = %L$q$, :'ws_a')), 'PT409:cutover_frozen', 'wb_app: nor moved');
select is(pg_temp.sqlstate_of(format($q$delete from public.ledger_settings where workspace_id = %L$q$, :'ws_a')), '42501:permission denied for table ledger_settings', 'wb_app: nor deleted to start over');
select is(pg_temp.sqlstate_of(format($q$select private.ledger_quiesce(%L)$q$, :'ws_a')), 'ok', 'a member can quiesce their workspace');
select is((select private.ledger_quiesce(:'ws_a')), (select last_seq from public.ledger_counters where workspace_id = :'ws_a'), 'and gets the last seq');
select pg_temp.login(:'zed');
select is(pg_temp.sqlstate_of(format($q$select private.ledger_quiesce(%L)$q$, :'ws_a')), '42501:platform_forbidden', 'a non-member cannot (and takes no lock)');
select is(pg_temp.sqlstate_of(format($q$update public.ledger_settings set cutover_at = null where workspace_id = %L$q$, :'ws_a')), 'ok', 'a non-member''s update touches no row (the wall), so it is not even the freeze');
reset role;

select * from finish();
