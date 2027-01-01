-- @feature integrations
-- @description 0010 payments hardening: webhook-secret wrappers (ciphertext only; scoping, expiry, cleanup), service_role and truncate, connector-scoped FKs
-- Run with: node scripts/db.mjs test payments_secrets.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(21);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set ws_x   'cccccccc-0000-0000-0000-0000000000f1'
\set c_a    '01900000-0000-7000-8000-0000000d0001'
\set c_a2   '01900000-0000-7000-8000-0000000d0002'
\set c_a3   '01900000-0000-7000-8000-0000000d0003'
\set c_a4   '01900000-0000-7000-8000-0000000d0004'
\set c_plain '01900000-0000-7000-8000-0000000d0005'
\set c_b    '01900000-0000-7000-8000-0000000d0006'
\set c_x    '01900000-0000-7000-8000-0000000d0007'
\set term_a '01900000-0000-7000-8000-0000000d0031'
\set term_a2 '01900000-0000-7000-8000-0000000d0032'
\set req_a  '01900000-0000-7000-8000-0000000d0041'
\set foreign_id '01900000-0000-7000-8000-0000000d0051'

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
create function pg_temp.secret_count(p_like text) returns bigint language sql as $$
  select count(*) from private.secrets where name like p_like;
$$;

-- Fixtures (as postgres)
insert into public.connectors (workspace_id, id, key, name, base_url) values
  (:'ws_a', :'c_a',     'sec_a',  'Sec A',  'https://api.test'),
  (:'ws_a', :'c_a2',    'sec_a2', 'Sec A2', 'https://api.test'),
  (:'ws_a', :'c_a3',    'sec_a3', 'Sec A3', 'https://api.test'),
  (:'ws_a', :'c_a4',    'sec_a4', 'Sec A4', 'https://api.test'),
  (:'ws_a', :'c_plain', 'sec_pl', 'Plain',  'https://api.test'),
  (:'globex', :'c_b',     'sec_b',  'Sec B',  'https://api.test');
insert into public.payment_connectors (workspace_id, connector_id, provider) values
  (:'ws_a', :'c_a', 'razorpay'), (:'ws_a', :'c_a2', 'razorpay'), (:'ws_a', :'c_a3', 'razorpay'),
  (:'ws_a', :'c_a4', 'cashfree'), (:'globex', :'c_b', 'razorpay');
insert into public.payment_terminals (workspace_id, id, connector_id, terminal_ref, cf_terminal_id)
values (:'ws_a', :'term_a', :'c_a4', 'T1', 'cf-1');
insert into public.payment_requests (workspace_id, id, connector_id, reference, provider_reference, amount_minor)
values (:'ws_a', :'req_a', :'c_a4', 'r1', 'wb_0123456789abcdef0123456789abcdef', 100);
-- a foreign secret row (not named like any payment secret) and the workspace DEK row the FK needs
insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values (:'ws_a', 1, '\x01', 'test:v1') on conflict do nothing;
insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
values (:'ws_a', '01900000-0000-7000-8000-0000000d0060', 'someone-else', 1, decode('000000000000000000000001', 'hex'), convert_to('foreign-value' || repeat('~', 16), 'utf8'));

-- The wrappers are service-only (session_user wb_service, worker claims for a member workspace): a plain member session
-- (alice, zed) is refused with PT404 whatever it asks for; the service cases run in an uncommitted remote transaction below.
create extension if not exists dblink with schema extensions;
create function pg_temp.remote_admin(p_sql text) returns text language sql as $$
  select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_test_admin password=wb_test_local', coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    p_sql) as t(r text);
$$;
set local role wb_app;
select pg_temp.login(:'zed');
select set_config('t.zed_put', pg_temp.sqlstate_of(format($$select private.payment_webhook_secret_put(%L, %L, 'current', gen_random_uuid(), 1, '\x000000000000000000000000'::bytea, '\x00000000000000000000000000000000'::bytea)$$, :'ws_a', :'c_a')), true);
select set_config('t.zed_get', pg_temp.sqlstate_of(format($$select private.payment_webhook_secret_get(%L, %L, 'current')$$, :'ws_a', :'c_a')), true);
select pg_temp.login(:'alice');
select set_config('t.alice_put', pg_temp.sqlstate_of(format($$select private.payment_webhook_secret_put(%L, %L, 'current', gen_random_uuid(), 1, '\x000000000000000000000000'::bytea, '\x00000000000000000000000000000000'::bytea)$$, :'ws_a', :'c_a')), true);
select set_config('t.alice_get', pg_temp.sqlstate_of(format($$select private.payment_webhook_secret_get(%L, %L, 'current')$$, :'ws_a', :'c_a')), true);
reset role;
select is(current_setting('t.zed_put') || ',' || current_setting('t.zed_get'), 'PT404,PT404', 'a non-member session gets PT404 (mapped to 404) from both wrappers');
select is(current_setting('t.alice_put') || ',' || current_setting('t.alice_get'), 'PT404,PT404', 'a member session that is not wb_service gets PT404 from both wrappers');
-- Service cases (DEK version 77: the local fixtures may hold an uncommitted version 1, which the remote session cannot see): wb_service with worker claims (the real production path), its own fixtures made as supabase_admin first.
select is(pg_temp.remote_admin(format($q$
  begin;
  insert into public.connectors (workspace_id, id, key, name, base_url) values
    (%1$L, 'ffffffff-0000-7000-8000-0000000000a1', 'wh_a', 'WH A', 'https://api.test'),
    (%1$L, 'ffffffff-0000-7000-8000-0000000000a2', 'wh_b', 'WH B', 'https://api.test'),
    (%1$L, 'ffffffff-0000-7000-8000-0000000000a3', 'wh_f', 'WH F', 'https://api.test'),
    (%1$L, 'ffffffff-0000-7000-8000-0000000000a4', 'wh_p', 'WH P', 'https://api.test'),
    (%2$L, 'ffffffff-0000-7000-8000-0000000000b1', 'wh_g', 'WH G', 'https://api.test');
  insert into public.payment_connectors (workspace_id, connector_id, provider) values
    (%1$L, 'ffffffff-0000-7000-8000-0000000000a1', 'razorpay'), (%1$L, 'ffffffff-0000-7000-8000-0000000000a2', 'razorpay'),
    (%1$L, 'ffffffff-0000-7000-8000-0000000000a3', 'razorpay'), (%2$L, 'ffffffff-0000-7000-8000-0000000000b1', 'razorpay');
  insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values (%1$L, 77, '\x01', 'test:v77') on conflict do nothing;
  insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
  values (%1$L, 'ffffffff-0000-7000-8000-0000000000f0', 'someone-else-r', 77, decode('000000000000000000000001', 'hex'), convert_to('foreign-value' || repeat('~', 16), 'utf8'));
  update public.payment_connectors set webhook_secret_id = 'ffffffff-0000-7000-8000-0000000000f0'
   where workspace_id = %1$L and connector_id = 'ffffffff-0000-7000-8000-0000000000a3';
  -- a stray row under connector a2's current name while a2 has no current secret id: the getter must not match by name alone
  insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
  values (%1$L, gen_random_uuid(), 'payments:webhook:' || %1$L || ':ffffffff-0000-7000-8000-0000000000a2', 77, decode('000000000000000000000001', 'hex'), convert_to('stray' || repeat('~', 16), 'utf8'));
  set session authorization wb_service;
  set role wb_app;
  select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
  create function pg_temp.ct(t text) returns bytea language sql as $f$ select convert_to(t || repeat('~', 16), 'utf8') $f$;
  create function pg_temp.nn() returns bytea language sql as $f$ select decode('000000000000000000000001', 'hex') $f$;
  create function pg_temp.rd(s private.sealed_secret) returns text language sql as $f$
    select coalesce(convert_from(substr(s.ciphertext, 1, length(s.ciphertext) - 16), 'utf8'), 'null') $f$;
  do $do$
  declare r text := ''; a text := 'ffffffff-0000-7000-8000-0000000000a1'; id1 uuid; id2 uuid; fid uuid;
  begin
    r := r || pg_temp.rd(private.payment_webhook_secret_get(%1$L, a::uuid, 'current')) || ',';
    id1 := private.payment_webhook_secret_put(%1$L, a::uuid, 'current', gen_random_uuid(), 77, pg_temp.nn(), pg_temp.ct('first'));
    id2 := private.payment_webhook_secret_put(%1$L, a::uuid, 'current', gen_random_uuid(), 77, pg_temp.nn(), pg_temp.ct('rotated'));
    r := r || (id1 <> id2)::text || ',' || pg_temp.rd(private.payment_webhook_secret_get(%1$L, a::uuid, 'current')) || ',';
    perform private.payment_webhook_secret_put(%1$L, a::uuid, 'prev', gen_random_uuid(), 77, pg_temp.nn(), pg_temp.ct('old-one'), now() + interval '30 minutes');
    r := r || pg_temp.rd(private.payment_webhook_secret_get(%1$L, a::uuid, 'prev')) || ',';
    begin perform private.payment_webhook_secret_put(%1$L, a::uuid, 'prev', gen_random_uuid(), 77, pg_temp.nn(), pg_temp.ct('x')); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    perform private.payment_webhook_secret_put(%1$L, 'ffffffff-0000-7000-8000-0000000000a2', 'prev', gen_random_uuid(), 77, pg_temp.nn(), pg_temp.ct('stale-one'), now() - interval '1 minute');
    r := r || pg_temp.rd(private.payment_webhook_secret_get(%1$L, 'ffffffff-0000-7000-8000-0000000000a2', 'prev')) || ',';
    begin perform private.payment_webhook_secret_put(%1$L, 'ffffffff-0000-7000-8000-0000000000a4', 'current', gen_random_uuid(), 77, pg_temp.nn(), pg_temp.ct('s')); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.payment_webhook_secret_put(%1$L, 'ffffffff-0000-7000-8000-0000000000b1', 'current', gen_random_uuid(), 77, pg_temp.nn(), pg_temp.ct('s')); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    r := r || pg_temp.rd(private.payment_webhook_secret_get(%1$L, 'ffffffff-0000-7000-8000-0000000000a2', 'current')) || ',';
    r := r || pg_temp.rd(private.payment_webhook_secret_get(%1$L, 'ffffffff-0000-7000-8000-0000000000a3', 'current')) || ',';
    fid := private.payment_webhook_secret_put(%1$L, 'ffffffff-0000-7000-8000-0000000000a3', 'current', gen_random_uuid(), 77, pg_temp.nn(), pg_temp.ct('mine'));
    r := r || pg_temp.rd(private.payment_webhook_secret_get(%1$L, 'ffffffff-0000-7000-8000-0000000000a3', 'current')) || ',' || (fid <> 'ffffffff-0000-7000-8000-0000000000f0'::uuid)::text || ',';
    perform set_config('t.id1', id2::text, true);
    perform set_config('t.res', r, true);
  end $do$;
  reset session authorization;
  reset role;
  select current_setting('t.res') || (select convert_from(substr(ciphertext, 1, length(ciphertext) - 16), 'utf8') from private.secrets where name = 'someone-else-r') || ','
      || (select name from private.secrets where id = current_setting('t.id1')::uuid)$q$, :'ws_a', :'globex')),
  'null,true,rotated,old-one,22023,null,PT404,PT404,null,null,mine,true,foreign-value,payments:webhook:' || :'ws_a' || ':ffffffff-0000-7000-8000-0000000000a1',
  'service: an empty slot reads null, a rotation replaces the row (new id, one row per name), prev is readable inside its expiry and needs one, an expired prev reads null, a plain or foreign-workspace connector is PT404, a foreign secret id is never read nor overwritten, the stored name is the connector''s');

-- The duplicate-id overwrite scenario: a second workspace cannot register the same connector id
select throws_ok(
  format($$insert into public.payment_connectors (workspace_id, connector_id, provider) values (%L, %L, 'razorpay')$$, :'globex', :'c_a'),
  '23505', null, 'payment connector ids are unique across workspaces (the public webhook URL keys on it)');
-- Seed the ciphertext rows the cleanup cases below delete (as postgres, the way the wrappers name them)
create function pg_temp.seed_secret(p_ws uuid, p_conn uuid, p_slot text, p_value text) returns void language plpgsql as $$
declare v_id uuid := gen_random_uuid();
begin
  insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
  values (p_ws, v_id, 'payments:webhook:' || p_ws || ':' || p_conn || case when p_slot = 'prev' then ':prev' else '' end, 1,
          decode('000000000000000000000001', 'hex'), convert_to(p_value || repeat('~', 16), 'utf8'));
  if p_slot = 'prev' then
    update public.payment_connectors set webhook_prev_secret_id = v_id, webhook_prev_expires_at = now() + interval '30 minutes' where workspace_id = p_ws and connector_id = p_conn;
  else
    update public.payment_connectors set webhook_secret_id = v_id where workspace_id = p_ws and connector_id = p_conn;
  end if;
end $$;
select pg_temp.seed_secret(:'ws_a', :'c_a', 'current', 'a-current');
select pg_temp.seed_secret(:'ws_a', :'c_a', 'prev', 'a-prev');
select pg_temp.seed_secret(:'ws_a', :'c_a2', 'prev', 'a2-prev');
-- a connector row that points at a secret row that is not its own: deleting it never deletes that row
update public.payment_connectors set webhook_secret_id = '01900000-0000-7000-8000-0000000d0060'
 where workspace_id = :'ws_a' and connector_id = :'c_a3';

-- Cleanup: direct delete, O connector cascade, workspace cascade; the foreign row always survives
select is(pg_temp.secret_count('payments:webhook:' || :'ws_a' || ':' || :'c_a' || '%'), 2::bigint, 'connector c_a holds a current and a prev secret row');
delete from public.payment_connectors where workspace_id = :'ws_a' and connector_id = :'c_a';
select is(pg_temp.secret_count('payments:webhook:' || :'ws_a' || ':' || :'c_a'), 0::bigint, 'deleting the payment connector removes both secret rows');
select is(pg_temp.secret_count('payments:webhook:' || :'ws_a' || ':' || :'c_a2' || '%'), 1::bigint, 'c_a2 holds its prev secret');
delete from public.connectors where workspace_id = :'ws_a' and id = :'c_a2';
select is(pg_temp.secret_count('payments:webhook:' || :'ws_a' || ':' || :'c_a2' || '%'), 0::bigint, 'deleting the O connector cascades to the secret rows');
insert into public.workspaces (id, name, slug, key, owner_id) values (:'ws_x', 'WS X', 'ws-x-pay', 'ws_x_pay', :'zed');
insert into public.connectors (workspace_id, id, key, name, base_url) values (:'ws_x', :'c_x', 'sec_x', 'Sec X', 'https://api.test');
insert into public.payment_connectors (workspace_id, connector_id, provider) values (:'ws_x', :'c_x', 'razorpay');
insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values (:'ws_x', 1, '\x01', 'test:v1') on conflict do nothing;
select pg_temp.seed_secret(:'ws_x', :'c_x', 'current', 'x');
select is(pg_temp.secret_count('payments:webhook:' || :'ws_x' || '%'), 1::bigint, 'the workspace connector holds a secret row');
delete from public.workspaces where id = :'ws_x';
select is(pg_temp.secret_count('payments:webhook:' || :'ws_x' || '%'), 0::bigint, 'deleting the workspace removes its secret rows');
delete from public.payment_connectors where workspace_id = :'ws_a' and connector_id = :'c_a3';
select is((select count(*) from private.secrets where name = 'someone-else'), 1::bigint, 'a foreign secret row stays untouched when the connector pointing at it is deleted');

-- service_role and truncate
select ok(not has_table_privilege('service_role', 'public.payment_connectors', 'select')
      and not has_table_privilege('service_role', 'public.payment_terminals', 'select')
      and not has_table_privilege('service_role', 'public.payment_requests', 'select')
      and not has_table_privilege('service_role', 'public.payment_events', 'select')
      and not has_table_privilege('service_role', 'public.payment_bindings', 'select')
      and not has_table_privilege('service_role', 'public.payment_connectors', 'delete')
      and not has_table_privilege('service_role', 'public.payment_connectors', 'truncate')
      and not has_column_privilege('service_role', 'public.payment_connectors', 'webhook_secret_id', 'select'),
  'service_role has no privilege on the payment tables');
set local role service_role;
select set_config('t.sr_sel', pg_temp.sqlstate_of('select webhook_secret_id from public.payment_connectors'), true);
select set_config('t.sr_fn', pg_temp.sqlstate_of(format($$select private.payment_webhook_secret_get(%L, %L, 'current')$$, :'ws_a', :'c_a4')), true);
reset role;
select is(current_setting('t.sr_sel') || ',' || current_setting('t.sr_fn'), '42501,42501', 'service_role cannot read the secret ids or call a wrapper');
select throws_ok('truncate public.payment_connectors cascade', '42501', 'payment_connectors cannot be truncated',
  'nobody truncates payment_connectors, the owner included');
select throws_ok('truncate public.connectors cascade', '42501', null, 'nor through a TRUNCATE ... CASCADE from connectors');

-- Connector-scoped FKs: terminal_id and request_id must belong to the same connector
select throws_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor, terminal_id)
           values (%L, %L, 'x1', 'wb_11111111111111111111111111111111', 100, %L)$$, :'ws_a', :'c_plain', :'term_a'),
  '23503', null, 'a request cannot reference a terminal of another connector (composite FK)');
insert into public.connectors (workspace_id, id, key, name, base_url) values (:'ws_a', :'foreign_id', 'sec_f', 'F', 'https://api.test');
insert into public.payment_connectors (workspace_id, connector_id, provider) values (:'ws_a', :'foreign_id', 'cashfree');
select throws_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor, terminal_id)
           values (%L, %L, 'x2', 'wb_22222222222222222222222222222222', 100, %L)$$, :'ws_a', :'foreign_id', :'term_a'),
  '23503', null, 'a request of connector B cannot reference a terminal of connector A');
select lives_ok(
  format($$insert into public.payment_requests (workspace_id, connector_id, reference, provider_reference, amount_minor, terminal_id)
           values (%L, %L, 'x3', 'wb_33333333333333333333333333333333', 100, %L)$$, :'ws_a', :'c_a4', :'term_a'),
  'a request can reference a terminal of its own connector');
select throws_ok(
  format($$insert into public.payment_events (workspace_id, connector_id, event_key, request_id, outcome)
           values (%L, %L, 'e1', %L, 'applied')$$, :'ws_a', :'foreign_id', :'req_a'),
  '23503', null, 'an event cannot reference a request of another connector');
insert into public.payment_events (workspace_id, connector_id, event_key, request_id, outcome) values (:'ws_a', :'c_a4', 'e2', :'req_a', 'applied');
delete from public.payment_requests where workspace_id = :'ws_a' and id = :'req_a';
select is((select request_id is null from public.payment_events where event_key = 'e2'), true, 'deleting a request nulls only the event''s request_id');
delete from public.payment_terminals where workspace_id = :'ws_a' and id = :'term_a';
select is((select count(*) from public.payment_requests where workspace_id = :'ws_a' and reference = 'x3' and terminal_id is null and connector_id = :'c_a4'), 1::bigint,
          'deleting a terminal nulls only the request''s terminal_id (the connector_id stays)');

select * from finish();
rollback;
