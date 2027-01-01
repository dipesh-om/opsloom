-- @feature integrations
-- @description 0010 payments: tenant wall, composite FKs, amount/currency/partial checks, reference and event dedupe, one terminal per row
-- Run with: node scripts/db.mjs test payments.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(43);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set c_a    '01900000-0000-7000-8000-0000000f0001'
\set c_b    '01900000-0000-7000-8000-0000000f0002'
\set c_a2   '01900000-0000-7000-8000-0000000f0003'
\set module '01900000-0000-7000-8000-0000000f0010'
\set tbl    '01900000-0000-7000-8000-0000000f0011'
\set row1   '01900000-0000-7000-8000-0000000f0021'
\set term_a '01900000-0000-7000-8000-0000000f0031'
\set req_a  '01900000-0000-7000-8000-0000000f0041'
\set req_b  '01900000-0000-7000-8000-0000000f0042'
\set ref_a  'wb_0123456789abcdef0123456789abcdef'
\set ref_b  'wb_fedcba9876543210fedcba9876543210'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

-- Fixtures (as postgres): a payment connector, a terminal, and a request in each workspace.
insert into public.connectors (workspace_id, id, key, name, base_url) values
  (:'ws_a', :'c_a',  'pay_a',  'Pay A',  'https://api.test'),
  (:'ws_a', :'c_a2', 'pay_a2', 'Pay A2', 'https://api.test'),
  (:'globex', :'c_b',  'pay_b',  'Pay B',  'https://api.test');
insert into public.payment_connectors (workspace_id, connector_id, provider, environment) values
  (:'ws_a', :'c_a',  'cashfree', 'sandbox'),
  (:'ws_a', :'c_a2', 'razorpay', 'sandbox'),
  (:'globex', :'c_b',  'razorpay', 'sandbox');
-- the seeded refund lookup row every installed Razorpay connector carries (a connector without it is woken by the tick, tested below)
insert into public.connector_operations (workspace_id, connector_id, key, name, method, path, read_only)
values (:'ws_a', :'c_a2', 'fetch_payment_refunds', 'Fetch payment refunds', 'GET', '/payments/{{inputs.id}}/refunds', true),
       (:'globex', :'c_b', 'fetch_payment_refunds', 'Fetch payment refunds', 'GET', '/payments/{{inputs.id}}/refunds', true);
insert into public.modules (id, workspace_id, key, name) values (:'module', :'ws_a', 'pay_probe', 'Pay probe');
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name)
values (:'tbl', :'ws_a', :'module', 'pay_probe', 'Pay probe', 'pay_probe');
insert into public.payment_terminals (workspace_id, id, connector_id, terminal_ref, cf_terminal_id, type)
values (:'ws_a', :'term_a', :'c_a', 'T1', 'cf-1', 'AGENT');
insert into public.payment_requests (workspace_id, id, connector_id, reference, provider_reference, amount_minor)
values (:'ws_a', :'req_a', :'c_a', 'run-1-step-1', :'ref_a', 10000),
       (:'globex', :'req_b', :'c_b', 'run-9-step-1', :'ref_b', 5000);
insert into public.payment_events (workspace_id, connector_id, event_key, request_id, outcome)
values (:'ws_a', :'c_a', 'evt-1', :'req_a', 'applied'), (:'globex', :'c_b', 'evt-9', :'req_b', 'applied');
insert into public.payment_bindings (workspace_id, connector_id, table_id) values (:'ws_a', :'c_a', :'tbl');

-- Reads as wb_app: alice (Acme) and zed (Globex). Captured with set_config, asserted after `reset role`.
set local role wb_app;
select pg_temp.login(:'zed');
select set_config('t.zed_foreign', (
  (select count(*) from public.payment_connectors where workspace_id = :'ws_a')
  + (select count(*) from public.payment_terminals where workspace_id = :'ws_a')
  + (select count(*) from public.payment_requests where workspace_id = :'ws_a')
  + (select count(*) from public.payment_events where workspace_id = :'ws_a')
  + (select count(*) from public.payment_bindings where workspace_id = :'ws_a'))::text, true);
select set_config('t.zed_own', (
  (select count(*) from public.payment_connectors) + (select count(*) from public.payment_requests)
  + (select count(*) from public.payment_events))::text, true);
select set_config('t.zed_insert', pg_temp.sqlstate_of(format(
  $$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor)
    values (%L, %L, 'x', 'wb_00000000000000000000000000000000', 100)$$, :'ws_a', :'c_a')), true);
select set_config('t.zed_target', (select count(*) from private.payment_webhook_target(:'c_a'))::text, true);
select pg_temp.login(:'alice');
select set_config('t.alice_own', (
  (select count(*) from public.payment_connectors) + (select count(*) from public.payment_requests)
  + (select count(*) from public.payment_events))::text, true);
select set_config('t.alice_secret_col', pg_temp.sqlstate_of('select webhook_secret_id from public.payment_connectors'), true);
select set_config('t.alice_event_update', pg_temp.sqlstate_of(format(
  $$update public.payment_events set outcome = 'stale' where workspace_id = %L$$, :'ws_a')), true);
select set_config('t.alice_target', (select provider || ':' || environment from private.payment_webhook_target(:'c_a')), true);
select set_config('t.alice_nonpay_target', (select count(*) from private.payment_webhook_target(gen_random_uuid()))::text, true);
reset role;

-- 1-4: the tenant wall
select is(current_setting('t.zed_foreign'), '0', 'zed (Globex) sees no payment_* rows of Acme');
select is(current_setting('t.zed_own'), '3', 'zed sees her own connector, request and event');
select is(current_setting('t.alice_own'), '4', 'alice sees her own two connectors, request and event');
select is(current_setting('t.zed_insert'), '42501', 'zed cannot insert a payment request into Acme');
-- 5-6: grants and append-only events
select is(current_setting('t.alice_secret_col'), '42501', 'the webhook secret id column is not selectable by wb_app');
select is(current_setting('t.alice_event_update'), '42501', 'payment_events is append-only for wb_app');
-- 7-9: the webhook target
select is(current_setting('t.alice_target'), 'cashfree:sandbox', 'payment_webhook_target returns provider and environment');
select is(current_setting('t.alice_nonpay_target'), '0', 'payment_webhook_target returns nothing for an unknown connector');
select is(
  (select count(*) from private.payment_webhook_target('01900000-0000-7000-8000-0000000f0099')), 0::bigint,
  'and nothing for a plain (non-payment) connector id');

-- 10: composite FKs
select throws_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor)
           values (%L, %L, 'cross', 'wb_11111111111111111111111111111111', 100)$$, :'ws_a', :'c_b'),
  '23503', null, 'a Acme request cannot point at a Globex connector (composite FK)');
select throws_ok(
  format($$insert into public.payment_bindings (workspace_id, connector_id, table_id) values (%L, %L, %L)$$, :'globex', :'c_b', :'tbl'),
  '23503', null, 'a Globex binding cannot point at a Acme table (composite FK)');

-- 12-14: checks
select throws_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor)
           values (%L, %L, 'zero', 'wb_22222222222222222222222222222222', 0)$$, :'ws_a', :'c_a'),
  '23514', null, 'amount_minor must be positive');
select throws_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor, currency)
           values (%L, %L, 'usd', 'wb_33333333333333333333333333333333', 100, 'USD')$$, :'ws_a', :'c_a'),
  '23514', null, 'currency must be INR');
select throws_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor, allow_partial, terminal_id)
           values (%L, %L, 'part', 'wb_44444444444444444444444444444444', 100, true, %L)$$, :'ws_a', :'c_a', :'term_a'),
  '23514', null, 'allow_partial with a terminal is rejected');
select throws_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor)
           values (%L, %L, 'shape', 'not-a-wb-reference', 100)$$, :'ws_a', :'c_a'),
  '23514', null, 'provider_reference has the wb_<32 hex> shape');

-- 16-18: uniqueness
select throws_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor)
           values (%L, %L, 'run-1-step-1', 'wb_55555555555555555555555555555555', 100)$$, :'ws_a', :'c_a'),
  '23505', null, 'the same caller reference on one connector is a duplicate');
select lives_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor)
           values (%L, %L, 'run-1-step-1', 'wb_66666666666666666666666666666666', 100)$$, :'ws_a', :'c_a2'),
  'the same caller reference on another connector is fine');
select throws_ok(
  format($$insert into public.payment_events (workspace_id, connector_id, event_key, outcome) values (%L, %L, 'evt-1', 'stale')$$, :'ws_a', :'c_a'),
  '23505', null, 'a duplicate event_key on one connector fails');
select throws_ok(
  format($$insert into public.payment_events (workspace_id, connector_id, event_key, outcome) values (%L, %L, 'evt-2', 'bogus')$$, :'ws_a', :'c_a'),
  '23514', null, 'an unknown event outcome is rejected');

-- 20-21: one terminal per driver row across the workspace (even across connectors)
update public.payment_terminals set table_id = :'tbl', row_id = :'row1' where workspace_id = :'ws_a' and id = :'term_a';
select throws_ok(
  format($$insert into public.payment_terminals (workspace_id, connector_id, terminal_ref, cf_terminal_id, table_id, row_id)
           values (%L, %L, 'T2', 'cf-2', %L, %L)$$, :'ws_a', :'c_a2', :'tbl', :'row1'),
  '23505', null, 'two terminals (of two connectors) on one (table_id, row_id) fail');
select throws_ok(
  format($$insert into public.payment_terminals (workspace_id, connector_id, terminal_ref, cf_terminal_id, table_id)
           values (%L, %L, 'T3', 'cf-3', %L)$$, :'ws_a', :'c_a2', :'tbl'),
  '23514', null, 'a terminal binds a table and a row together or neither');

-- 22-23 (type): a terminal's type may be unknown (null) until a sync reads it, but never anything but AGENT or STOREFRONT
select lives_ok(
  format($$insert into public.payment_terminals (workspace_id, connector_id, terminal_ref, cf_terminal_id) values (%L, %L, 'T4', 'cf-4')$$, :'ws_a', :'c_a2'),
  'a terminal with no known type (null) is stored');
select throws_ok(
  format($$insert into public.payment_terminals (workspace_id, connector_id, terminal_ref, cf_terminal_id, type) values (%L, %L, 'T5', 'cf-5', 'POS')$$, :'ws_a', :'c_a2'),
  '23514', null, 'a terminal type other than AGENT or STOREFRONT is rejected');

-- 25-26: deleting the table clears the bound row, and deleting a connector removes its payment data
delete from public.payment_bindings where workspace_id = :'ws_a' and table_id = :'tbl';
delete from public.data_tables where workspace_id = :'ws_a' and id = :'tbl';
select is((select (table_id is null and row_id is null) from public.payment_terminals where id = :'term_a'), true,
          'deleting the table unbinds the terminal (table_id and row_id both null)');
delete from public.connectors where workspace_id = :'ws_a' and id = :'c_a';
select is((select count(*) from public.payment_requests where workspace_id = :'ws_a' and connector_id = :'c_a'), 0::bigint,
          'deleting the connector cascades to its requests');
-- 24: the private functions are not client-executable
select is(has_function_privilege('authenticated', 'private.payment_webhook_secret_get(uuid,uuid,text)', 'execute')
          or has_function_privilege('anon', 'private.payment_webhook_target(uuid)', 'execute'), false,
          'clients cannot execute the payment webhook helpers');

-- 27-31: the reconcile tick (Task 8). Fixtures are on the Globex razorpay connector c_b: request req_b is `creating`.
select is((select count(*) from pg_extension where extname = 'pg_cron')::int, 0,
  'pg_cron is not installed (the reconcile tick is scheduled app-side)');
select is(has_function_privilege('authenticated', 'private.enqueue_payment_reconcile(interval,interval,int,int,int)', 'execute')
          or has_function_privilege('anon', 'private.enqueue_payment_reconcile(interval,interval,int,int,int)', 'execute')
          or has_function_privilege('service_role', 'private.enqueue_payment_reconcile(interval,interval,int,int,int)', 'execute'), false,
          'clients cannot execute the reconcile tick');
-- one pass over every boundary of the eligibility rule: min age 2 minutes, horizon 190 days, attempt cap 10, backoff, terminal states,
-- and an error request only with a duplicate_unresolved event. Each step answers how many jobs the tick enqueued for c_b.
create function pg_temp.tick_c_b() returns int language plpgsql as $$
declare n int;
begin
  perform private.enqueue_payment_reconcile();
  select count(*) into n from public.jobs where kind = 'payments.reconcile' and idempotency_key like 'payments.reconcile:' || '01900000-0000-7000-8000-0000000f0002' || ':%';
  delete from public.jobs where kind = 'payments.reconcile' and idempotency_key like 'payments.reconcile:' || '01900000-0000-7000-8000-0000000f0002' || ':%';
  return n;
end $$;
create function pg_temp.boundaries() returns text language plpgsql as $$
declare
  r text[] := '{}';
  v_id uuid := '01900000-0000-7000-8000-0000000f0042';
begin
  update public.payment_requests set created_at = now() - interval '119 seconds' where id = v_id;
  r := r || ('young:' || pg_temp.tick_c_b());
  update public.payment_requests set created_at = now() - interval '121 seconds' where id = v_id;
  r := r || ('aged:' || pg_temp.tick_c_b());
  update public.payment_requests set reconcile_after = now() + interval '1 minute' where id = v_id;
  r := r || ('backoff:' || pg_temp.tick_c_b());
  update public.payment_requests set reconcile_after = now() - interval '1 second' where id = v_id;
  r := r || ('backoff_over:' || pg_temp.tick_c_b());
  update public.payment_requests set reconcile_attempts = 10 where id = v_id;
  r := r || ('capped:' || pg_temp.tick_c_b());
  update public.payment_requests set reconcile_attempts = 9 where id = v_id;
  r := r || ('nine:' || pg_temp.tick_c_b());
  update public.payment_requests set created_at = now() - interval '191 days' where id = v_id;
  r := r || ('stale:' || pg_temp.tick_c_b());
  update public.payment_requests set created_at = now() - interval '189 days' where id = v_id;
  r := r || ('horizon:' || pg_temp.tick_c_b());
  update public.payment_requests set status = 'paid', amount_paid_minor = 5000 where id = v_id;
  r := r || ('paid:' || pg_temp.tick_c_b());
  update public.payment_requests set status = 'error', amount_paid_minor = 0 where id = v_id;
  r := r || ('error:' || pg_temp.tick_c_b());
  insert into public.payment_events (workspace_id, connector_id, event_key, request_id, outcome)
  values ('bbbbbbbb-0000-0000-0000-000000000001', '01900000-0000-7000-8000-0000000f0002', 'create:duplicate_unresolved:' || v_id, v_id, 'recorded');
  r := r || ('error_dup:' || pg_temp.tick_c_b());
  update public.payment_requests set status = 'created' where id = v_id;
  r := r || ('created:' || pg_temp.tick_c_b());
  return array_to_string(r, ',');
end $$;
select is(pg_temp.boundaries(),
  'young:0,aged:1,backoff:0,backoff_over:1,capped:0,nine:1,stale:0,horizon:1,paid:0,error:0,error_dup:1,created:1',
  'the tick enqueues only requests that are old enough, inside the horizon, under the cap, not backed off, not terminal');
-- a second tick of the same 5-minute bucket inserts nothing, and the job carries the connector id only
select private.enqueue_payment_reconcile();
select is(private.enqueue_payment_reconcile(), 0, 'a second tick of the same bucket enqueues nothing');
select is((select payload::text from public.jobs where kind = 'payments.reconcile' and idempotency_key like 'payments.reconcile:' || :'c_b' || ':%' limit 1),
  format('{"connectorId": "%s"}', :'c_b'), 'the job payload is the connector id and nothing else');
select throws_ok(
  format($$update public.payment_requests set reconcile_attempts = -1 where id = %L$$, :'req_b'),
  '23514', null, 'reconcile_attempts can not go negative');

-- CE-L5b: payment_refunds. Fixtures in BOTH workspaces: Globex (connector c_b, request req_b) and Acme (connector c_a2, request ...0f0043; c_a was deleted above).
insert into public.payment_requests (workspace_id, id, connector_id, reference, provider_reference, amount_minor)
values (:'ws_a', '01900000-0000-7000-8000-0000000f0043', :'c_a2', 'refund-probe', 'wb_77777777777777777777777777777777', 10000);
insert into public.payment_refunds (workspace_id, connector_id, request_id, provider_payment_id, amount_minor, idempotency_key)
values (:'globex', :'c_b', :'req_b', 'pay_g1', 100, 'refund-key-g1'),
       (:'ws_a', :'c_a2', '01900000-0000-7000-8000-0000000f0043', 'pay_c1', 200, 'refund-key-c1');
set local role wb_app;
select pg_temp.login(:'zed');
select set_config('t.zed_refunds', (select count(*) from public.payment_refunds)::text, true);
select set_config('t.zed_refund_insert', pg_temp.sqlstate_of(format(
  $$insert into public.payment_refunds (workspace_id, connector_id, request_id, provider_payment_id, amount_minor, idempotency_key)
    values (%L, %L, '01900000-0000-7000-8000-0000000f0043', 'pay_x', 100, 'refund-key-x1')$$, :'ws_a', :'c_a2')), true);
select pg_temp.login(:'alice');
select set_config('t.alice_refunds', (select count(*) from public.payment_refunds)::text, true);
select set_config('t.alice_refund_amount', pg_temp.sqlstate_of(format(
  $$update public.payment_refunds set amount_minor = 1 where workspace_id = %L$$, :'ws_a')), true);
select set_config('t.alice_refund_status', pg_temp.sqlstate_of(format(
  $$update public.payment_refunds set status = 'pending', provider_refund_id = 'rfnd_c1', updated_at = now() where workspace_id = %L$$, :'ws_a')), true);
select set_config('t.alice_refund_reconcile', pg_temp.sqlstate_of(format(
  $$update public.payment_refunds set reconcile_attempts = reconcile_attempts + 1, reconcile_after = now(), ledger_state = 'reversed' where workspace_id = %L$$, :'ws_a')), true);
select set_config('t.alice_refund_delete', pg_temp.sqlstate_of(format($$delete from public.payment_refunds where workspace_id = %L$$, :'ws_a')), true);
reset role;
select is(current_setting('t.zed_refunds'), '1', 'zed (Globex) sees only her own refund');
select is(current_setting('t.alice_refunds'), '1', 'alice (Acme) sees only her own refund');
select is(current_setting('t.zed_refund_insert'), '42501', 'zed cannot insert a refund into Acme');
select is(current_setting('t.alice_refund_amount'), '42501', 'the refund amount is immutable for wb_app (no UPDATE grant on amount_minor)');
select is(current_setting('t.alice_refund_status'), 'ok', 'wb_app may settle status, provider_refund_id and updated_at');
select is(current_setting('t.alice_refund_reconcile'), 'ok', 'wb_app may bump reconcile_attempts, set reconcile_after and mark a ledger_state reversed');
select is(current_setting('t.alice_refund_delete'), '42501', 'refunds are never deleted by wb_app');
select throws_ok(
  format($$insert into public.payment_refunds (workspace_id, connector_id, request_id, provider_payment_id, amount_minor, idempotency_key)
           values (%L, %L, %L, 'pay_y', 100, 'refund-key-c1')$$, :'ws_a', :'c_a2', '01900000-0000-7000-8000-0000000f0043'),
  '23505', null, 'one idempotency key per connector');
select throws_ok(
  format($$insert into public.payment_refunds (workspace_id, connector_id, request_id, provider_payment_id, amount_minor, idempotency_key)
           values (%L, %L, %L, 'pay_z', 0, 'refund-key-z1')$$, :'ws_a', :'c_a2', '01900000-0000-7000-8000-0000000f0043'),
  '23514', null, 'a refund amount must be positive');

select throws_ok(
  format($$update public.payment_refunds set ledger_state = 'bogus' where workspace_id = %L$$, :'ws_a'),
  '23514', null, 'a refund ledger_state outside the known set is refused');

create function pg_temp.refund_lookup_row_tick() returns text language plpgsql as $$
declare
  c uuid := '01900000-0000-7000-8000-0000000f0003';
  r text[] := '{}';
  n int;
begin
  perform private.enqueue_payment_reconcile();
  select count(*) into n from public.jobs where kind = 'payments.reconcile' and idempotency_key like 'payments.reconcile:' || c || ':%';
  delete from public.jobs where kind = 'payments.reconcile' and idempotency_key like 'payments.reconcile:' || c || ':%';
  r := r || ('with_row:' || n);
  delete from public.connector_operations where connector_id = c and key = 'fetch_payment_refunds';
  perform private.enqueue_payment_reconcile();
  select count(*) into n from public.jobs where kind = 'payments.reconcile' and idempotency_key like 'payments.reconcile:' || c || ':%';
  delete from public.jobs where kind = 'payments.reconcile' and idempotency_key like 'payments.reconcile:' || c || ':%';
  r := r || ('without_row:' || n);
  return array_to_string(r, ',');
end $$;
select is(pg_temp.refund_lookup_row_tick(), 'with_row:0,without_row:1', 'the tick wakes a Razorpay connector that lacks the refund lookup operation row, and not one that has it');

select * from finish();
rollback;
