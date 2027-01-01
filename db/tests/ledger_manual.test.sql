-- @feature integrations
-- @description ledger manual requests (CE-L1): four-eyes CHECK, caller-bound actors, one-way states, approval bound to its entry, tenant wall
-- Run with: node scripts/db.mjs test ledger_manual.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(39);

\set alice  '11111111-1111-1111-1111-111111111111'
\set bob    '22222222-2222-2222-2222-222222222222'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set r1 '01900000-0000-7000-8000-0000000c0001'
\set r2 '01900000-0000-7000-8000-0000000c0002'
\set r3 '01900000-0000-7000-8000-0000000c0003'
\set r4 '01900000-0000-7000-8000-0000000c0004'
\set r5 '01900000-0000-7000-8000-0000000c0005'
\set r6 '01900000-0000-7000-8000-0000000c0006'
\set r7 '01900000-0000-7000-8000-0000000c0007'
\set r8 '01900000-0000-7000-8000-0000000c0008'
\set e1 '01900000-0000-7000-8000-0000000e0001'
\set e2 '01900000-0000-7000-8000-0000000e0002'
\set e3 '01900000-0000-7000-8000-0000000e0003'
\set e4 '01900000-0000-7000-8000-0000000e0004'
\set e5 '01900000-0000-7000-8000-0000000e0005'
\set e6 '01900000-0000-7000-8000-0000000e0006'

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

insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at, approved_by, posted_by) values
  (:'ws_a', :'e1', 'posting', 'manual:' || :'r1', repeat('a',64), now(), :'bob', :'bob'),
  (:'ws_a', :'e2', 'posting', 'manual:' || :'r2', repeat('a',64), now(), :'alice', :'alice'),
  (:'ws_a', :'e3', 'posting', 'other-key', repeat('a',64), now(), :'bob', :'bob'),
  (:'ws_a', :'e4', 'posting', 'manual:' || :'r5', repeat('b',64), now(), :'bob', :'bob'),
  (:'ws_a', :'e5', 'posting', 'manual:' || :'r8', repeat('a',64), now(), :'bob', :'alice');

-- 1-4 shape checks (as the table owner, so only the constraints speak)
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, id, kind, payload, payload_hash, reason, requested_by) values (%L, %L, 'post', '{"lines":[]}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'fix', %L)$$, :'ws_a', :'r1', :'alice')), 'ok', 'a pending request is stored');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, kind, payload, payload_hash, reason, requested_by) values (%L, 'post', '[]', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'x', %L)$$, :'ws_a', :'alice')), '23514:new row for relation "ledger_manual_requests" violates check constraint "ledger_manual_requests_payload_check"', 'the payload must be an object');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, kind, payload, payload_hash, reason, requested_by) values (%L, 'post', '{}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '', %L)$$, :'ws_a', :'alice')), '23514:new row for relation "ledger_manual_requests" violates check constraint "ledger_manual_requests_reason_check"', 'the reason is mandatory');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, kind, payload, payload_hash, reason, requested_by) values (%L, 'burn', '{}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'x', %L)$$, :'ws_a', :'alice')), '23514:new row for relation "ledger_manual_requests" violates check constraint "ledger_manual_requests_kind_check"', 'only post and reverse exist');

-- 5-6 the database itself refuses an approver who is the requester
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'rejected', decided_by = %L, decided_at = now() where id = %L$$, :'alice', :'r1')), '23514:new row for relation "ledger_manual_requests" violates check constraint "ledger_manual_requests_four_eyes"', 'requested_by <> decided_by is a CHECK');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, kind, payload, payload_hash, reason, requested_by, state) values (%L, 'post', '{}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'x', %L, 'approved')$$, :'ws_a', :'alice')), 'PT409:ledger_manual_state_invalid', 'a request is born pending');

-- 7-12 as wb_app: actors are the caller
set local role wb_app;
select pg_temp.login(:'alice');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, id, kind, payload, payload_hash, reason, requested_by) values (%L, %L, 'post', '{}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'x', %L)$$, :'ws_a', :'r3', :'bob')), 'PT409:ledger_manual_actor_mismatch', 'a caller cannot file a request in someone else''s name');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, id, kind, payload, payload_hash, reason, requested_by) values (%L, %L, 'post', '{}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'x', %L)$$, :'ws_a', :'r2', :'alice')), 'ok', 'a member files their own');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'rejected', decided_by = %L, decided_at = now() where id = %L$$, :'bob', :'r2')), 'PT409:ledger_manual_actor_mismatch', 'nor decide in someone else''s name');
select pg_temp.login(:'zed');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, kind, payload, payload_hash, reason, requested_by) values (%L, 'post', '{}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'x', %L)$$, :'ws_a', :'zed')), '42501:new row violates row-level security policy for table "ledger_manual_requests"', 'a non-member gets the RLS answer');
select is((select count(*)::int from public.ledger_manual_requests), 0, 'and sees no request');
select is(pg_temp.sqlstate_of(format($$delete from public.ledger_manual_requests where id = %L$$, :'r1')), '42501:permission denied for table ledger_manual_requests', 'wb_app has no DELETE');
reset role;

-- 13-15 decisions are one way, and the filed content never changes
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set payload = '{"lines":[1]}' where id = %L$$, :'r1')), 'PT409:ledger_immutable', 'payload is frozen');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set requested_by = %L where id = %L$$, :'bob', :'r1')), 'PT409:ledger_immutable', 'so is the requester');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'approved', decided_by = %L, decided_at = now() where id = %L$$, :'bob', :'r1')), 'PT409:ledger_manual_entry_mismatch', 'an approval without its entry is refused');

-- 16-19 an approval is bound to the entry it posted
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'approved', decided_by = %L, decided_at = now(), entry_id = %L where id = %L$$, :'bob', :'e3', :'r1')), 'PT409:ledger_manual_entry_mismatch', 'the entry must carry the request''s own key');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'approved', decided_by = %L, decided_at = now(), entry_id = %L where id = %L$$, :'bob', :'e2', :'r2')), 'PT409:ledger_manual_entry_mismatch', 'and approved_by must be the decider');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'approved', decided_by = %L, decided_at = now(), entry_id = %L where id = %L$$, :'bob', :'e1', :'r1')), 'ok', 'the matching entry approves it');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'rejected', decided_by = %L, decided_at = now(), entry_id = null where id = %L$$, :'alice', :'r1')), 'PT409:ledger_manual_decided', 'a decided request cannot move again');

-- 20-21 a reverse request needs a reversal entry; rejection carries no entry
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, id, kind, payload, payload_hash, reason, requested_by) values (%L, %L, 'reverse', '{}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'x', %L)$$, :'ws_a', :'r4', :'alice')), 'ok', 'a reverse request is filed');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'approved', decided_by = %L, decided_at = now(), entry_id = %L where id = %L$$, :'bob', :'e1', :'r4')), 'PT409:ledger_manual_entry_mismatch', 'a posting entry cannot approve a reverse request');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'rejected', decided_by = %L, decided_at = now(), decision_note = 'no' where id = %L$$, :'bob', :'r4')), 'ok', 'a rejection stands');

-- 22-31 as wb_app: the approval is the filed content, by the decider, and times are the database's
set local role wb_app;
select pg_temp.login(:'alice');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, id, kind, payload, payload_hash, reason, requested_by, created_at) values (%L, %L, 'post', '{}', repeat('a',64), 'x', %L, '2000-01-01')$$, :'ws_a', :'r5', :'alice')), 'ok', 'a request is filed with a backdated created_at');
select cmp_ok((select created_at from public.ledger_manual_requests where id = :'r5'), '>', now() - interval '1 minute', 'but the filing time is the database''s');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'approved', decided_by = %L, entry_id = %L where id = %L$$, :'alice', :'e4', :'r5')), 'PT409:ledger_manual_entry_mismatch', 'the requester cannot approve their own request (the entry is not theirs; four-eyes backs it)');
select pg_temp.login(:'bob');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set decision_note = 'later' where id = %L$$, :'r5')), 'PT409:ledger_manual_state_invalid', 'a pending request only moves to a decision');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'approved', decided_by = %L, entry_id = %L where id = %L$$, :'bob', :'e4', :'r5')), 'PT409:ledger_manual_entry_mismatch', 'an entry with different content (another request hash) cannot approve it');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'rejected', decided_by = %L, decided_at = '2000-01-01' where id = %L$$, :'bob', :'r5')), 'ok', 'a decision is taken with a backdated decided_at');
select cmp_ok((select decided_at from public.ledger_manual_requests where id = :'r5'), '>', now() - interval '1 minute', 'but the decision time is the database''s');
select pg_temp.login(:'alice');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, id, kind, payload, payload_hash, reason, requested_by) values (%L, %L, 'post', '{}', repeat('a',64), 'x', %L)$$, :'ws_a', :'r8', :'alice')), 'ok', 'a request is filed that bob will approve with a poster that was not bob');
select pg_temp.login(:'bob');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'approved', decided_by = %L, entry_id = %L where id = %L$$, :'bob', :'e5', :'r8')), 'PT409:ledger_manual_entry_mismatch', 'the entry must have been posted by the decider');
select pg_temp.login(:'alice');
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, id, kind, payload, payload_hash, reason, requested_by) values (%L, %L, 'reverse', %L, repeat('a',64), 'x', %L)$$, :'ws_a', :'r6', json_build_object('entryId', :'e1')::text, :'alice')), 'ok', 'a reverse request names the entry to reverse');
reset role;

-- 32-35 a reversal approves a reverse request only when it reverses the named entry
insert into public.ledger_entries (workspace_id, id, kind, idempotency_key, request_hash, effective_at, approved_by, posted_by, reverses) values
  (:'ws_a', :'e6', 'reversal', 'manual:' || :'r6', repeat('a',64), now(), :'bob', :'bob', :'e2');
set local role wb_app;
select pg_temp.login(:'bob');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'approved', decided_by = %L, entry_id = %L where id = %L$$, :'bob', :'e6', :'r6')), 'PT409:ledger_manual_entry_mismatch', 'a reversal of another entry does not approve it');
-- cancel: only the requester, only while pending
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'cancelled' where id = %L$$, :'r6')), 'PT409:ledger_manual_actor_mismatch', 'only the requester cancels');
select pg_temp.login(:'alice');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'cancelled' where id = %L$$, :'r6')), 'ok', 'the requester withdraws their request');
select is(pg_temp.sqlstate_of(format($$update public.ledger_manual_requests set state = 'rejected', decided_by = %L where id = %L$$, :'bob', :'r6')), 'PT409:ledger_manual_decided', 'a cancelled request is decided');
reset role;

-- 36-39 no delete even for the owner role; the queue is bounded
select is(pg_temp.sqlstate_of(format($$delete from public.ledger_manual_requests where id = %L$$, :'r1')), 'PT409:ledger_immutable', 'requests are never deleted');
insert into public.ledger_manual_requests (workspace_id, kind, payload, payload_hash, reason, requested_by) select :'ws_a', 'post', '{}', repeat('a',64), 'bulk', :'alice' from generate_series(1, 1000 - (select count(*)::int from public.ledger_manual_requests where state = 'pending'));
select is(pg_temp.sqlstate_of(format($$insert into public.ledger_manual_requests (workspace_id, kind, payload, payload_hash, reason, requested_by) values (%L, 'post', '{}', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'one too many', %L)$$, :'ws_a', :'alice')) , 'PT409:ledger_manual_queue_full', 'a workspace holds at most 1000 pending requests');
select is((select count(*)::int from public.ledger_manual_requests where state = 'pending'), 1000, 'the first thousand were accepted');

select * from finish();
