-- @feature integrations
-- @description 0010 payments: Cashfree previous-client-secret slot (ciphertext only) (service-only, workspace-tagged, 30-minute expiry) and one Cashfree connector per account
-- Run with: node scripts/db.mjs test payments_client_secret.test.sql   (expects the seed; the wb_service probes run in an uncommitted remote transaction)
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
select plan(8);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set c_cf   '01900000-0000-7000-8000-0000000e0001'
\set c_cf2  '01900000-0000-7000-8000-0000000e0002'
\set c_cf3  '01900000-0000-7000-8000-0000000e0003'
\set c_rz   '01900000-0000-7000-8000-0000000e0004'
\set c_gx   '01900000-0000-7000-8000-0000000e0005'

create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;
create function pg_temp.remote(p_sql text) returns text language sql as $$
  select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    p_sql) as t(r text);
$$;
create function pg_temp.worker(p_ws uuid) returns text language sql as $$
  select format($q$begin; set local role wb_app;
    select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);$q$, p_ws);
$$;

-- Fixtures as postgres (rolled back with this file)
insert into public.connectors (workspace_id, id, key, name, base_url) values
  (:'ws_a', :'c_cf',  'cf_a', 'CF A', 'https://api.test'),
  (:'ws_a', :'c_cf2', 'cf_b', 'CF B', 'https://api.test'),
  (:'ws_a', :'c_cf3', 'cf_c', 'CF C', 'https://api.test'),
  (:'ws_a', :'c_rz',  'rz_a', 'RZ A', 'https://api.test');
insert into public.payment_connectors (workspace_id, connector_id, provider, environment, config) values
  (:'ws_a', :'c_cf', 'cashfree', 'sandbox', '{"keyId":"CF123"}');

-- one Cashfree connector per client id and environment in a workspace
select throws_ok(
  format($$insert into public.payment_connectors (workspace_id, connector_id, provider, environment, config) values (%L, %L, 'cashfree', 'sandbox', '{"keyId":"CF123"}')$$, :'ws_a', :'c_cf2'),
  '23505', null, 'a second Cashfree connector with the same client id and environment is refused');
select lives_ok(
  format($$insert into public.payment_connectors (workspace_id, connector_id, provider, environment, config) values (%L, %L, 'cashfree', 'live', '{"keyId":"CF123"}')$$, :'ws_a', :'c_cf2'),
  'the same client id in the other environment is allowed');
select lives_ok(
  format($$insert into public.payment_connectors (workspace_id, connector_id, provider, environment, config) values (%L, %L, 'cashfree', 'sandbox', '{"keyId":"CF999"}')$$, :'ws_a', :'c_cf3'),
  'another client id is allowed');
insert into public.payment_connectors (workspace_id, connector_id, provider, config) values (:'ws_a', :'c_rz', 'razorpay', '{"keyId":"CF123"}');
select ok(true, 'the account rule does not apply to Razorpay');

-- a member session that is not wb_service is refused (the wrappers are service-only)
set local role wb_app;
select set_config('request.jwt.claims', json_build_object('sub', '11111111-1111-1111-1111-111111111111', 'role', 'authenticated')::text, true);
select set_config('t.app_put', pg_temp.sqlstate_of(format($$select private.payment_client_prev_secret_put(%L, %L, gen_random_uuid(), 1, '\x000000000000000000000000'::bytea, '\x00000000000000000000000000000000'::bytea, now() + interval '30 minutes')$$, :'ws_a', :'c_cf')), true);
select set_config('t.app_get', pg_temp.sqlstate_of(format($$select private.payment_client_prev_secret_get(%L, %L)$$, :'ws_a', :'c_cf')), true);
reset role;
select is(current_setting('t.app_put') || ',' || current_setting('t.app_get'), 'PT404,PT404', 'a member session that is not wb_service gets PT404 from both wrappers');

-- wb_service with worker claims, in an uncommitted remote transaction: its own fixtures, then every case
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  insert into public.connectors (workspace_id, id, key, name, base_url) values (%L, 'ffffffff-0000-7000-8000-000000000001', 'cf_r', 'CF R', 'https://api.test');
  insert into public.payment_connectors (workspace_id, connector_id, provider, config) values (%L, 'ffffffff-0000-7000-8000-000000000001', 'cashfree', '{"keyId":"R1"}');
  insert into public.connectors (workspace_id, id, key, name, base_url) values (%L, 'ffffffff-0000-7000-8000-000000000002', 'rz_r', 'RZ R', 'https://api.test');
  insert into public.payment_connectors (workspace_id, connector_id, provider) values (%L, 'ffffffff-0000-7000-8000-000000000002', 'razorpay');
  select private.workspace_key_create(%L, 1, '\x01'::bytea, 'test:v1');
  create function pg_temp.ct(t text) returns bytea language sql as $f$ select convert_to(t || repeat('~', 16), 'utf8') $f$;
  create function pg_temp.nn() returns bytea language sql as $f$ select decode('000000000000000000000001', 'hex') $f$;
  create function pg_temp.rd(s private.sealed_secret) returns text language sql as $f$
    select coalesce(convert_from(substr(s.ciphertext, 1, length(s.ciphertext) - 16), 'utf8'), 'null') $f$;
  do $do$
  declare r text := '';
  begin
    r := r || pg_temp.rd(private.payment_client_prev_secret_get(%L, 'ffffffff-0000-7000-8000-000000000001')) || ',';
    perform private.payment_client_prev_secret_put(%L, 'ffffffff-0000-7000-8000-000000000001', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('old-one'), now() + interval '30 minutes');
    r := r || pg_temp.rd(private.payment_client_prev_secret_get(%L, 'ffffffff-0000-7000-8000-000000000001')) || ',';
    perform private.payment_client_prev_secret_put(%L, 'ffffffff-0000-7000-8000-000000000001', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('older-one'), now() + interval '30 minutes');
    r := r || pg_temp.rd(private.payment_client_prev_secret_get(%L, 'ffffffff-0000-7000-8000-000000000001')) || ',';
    perform private.payment_client_prev_secret_put(%L, 'ffffffff-0000-7000-8000-000000000001', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('expired-one'), now() - interval '1 second');
    r := r || pg_temp.rd(private.payment_client_prev_secret_get(%L, 'ffffffff-0000-7000-8000-000000000001')) || ',';
    begin perform private.payment_client_prev_secret_put(%L, 'ffffffff-0000-7000-8000-000000000002', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('x'), now() + interval '1 minute'); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.payment_client_prev_secret_put(%L, 'ffffffff-0000-7000-8000-000000000001', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('x'), null); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.payment_client_prev_secret_put(%L, 'ffffffff-0000-7000-8000-000000000001', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('x'), now()); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    r := r || 'end';
    perform set_config('t.res', r, true);
  end $do$;
  select current_setting('t.res')$q$,
  :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a', :'ws_a')),
  'null,old-one,older-one,null,PT404,22023,ok,end',
  'service-only slot: empty reads null, a put is readable, a second put replaces the value (the ciphertext read back is the new one), an expired value reads null, Razorpay is refused, an expiry is required');

select is(pg_temp.remote(pg_temp.worker(:'globex') || format($q$
  do $do$
  declare r text := '';
  begin
    begin perform private.payment_client_prev_secret_put(%L, %L, gen_random_uuid(), 1, '\x000000000000000000000000'::bytea, '\x00000000000000000000000000000000'::bytea, now() + interval '1 minute'); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.payment_client_prev_secret_get(%L, %L); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    perform set_config('t.res', r, true);
  end $do$;
  select current_setting('t.res')$q$, :'ws_a', :'c_cf', :'ws_a', :'c_cf')), 'PT404,PT404,',
  'a worker of another workspace cannot put or get a Acme connector''s previous client secret');

select ok(not has_function_privilege('service_role', 'private.payment_client_prev_secret_get(uuid, uuid)', 'execute')
      and not has_column_privilege('wb_app', 'public.payment_connectors', 'client_prev_secret_id', 'select'),
  'service_role cannot call the wrapper and wb_app cannot read the secret id column');

select * from finish();
rollback;
