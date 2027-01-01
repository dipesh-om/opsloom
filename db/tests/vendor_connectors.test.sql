-- @feature integrations
-- @description vendor_connectors: tenant wall, composite FK, provider/environment/config checks, column grants, no truncate
-- Run with: node scripts/db.mjs test vendor_connectors.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set c_a    '01900000-0000-7000-8000-0000000e0001'
\set c_b    '01900000-0000-7000-8000-0000000e0002'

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

insert into public.connectors (workspace_id, id, key, name, base_url) values
  (:'ws_a', :'c_a', 'nest_a', 'Nest A', 'https://api.test'),
  (:'globex', :'c_b', 'digio_b', 'Digio B', 'https://api.test');
insert into public.vendor_connectors (workspace_id, connector_id, provider) values
  (:'ws_a', :'c_a', 'nest'),
  (:'globex', :'c_b', 'digio');

set local role wb_app;
select pg_temp.login(:'zed');
select set_config('t.zed_foreign', (select count(*) from public.vendor_connectors where workspace_id = :'ws_a')::text, true);
select set_config('t.zed_own', (select count(*) from public.vendor_connectors)::text, true);
select set_config('t.zed_insert', pg_temp.sqlstate_of(format(
  $$insert into public.vendor_connectors (workspace_id, connector_id, provider) values (%L, %L, 'nest')$$, :'ws_a', :'c_a')), true);
select pg_temp.login(:'alice');
select set_config('t.alice_own', (select count(*) from public.vendor_connectors)::text, true);
select set_config('t.alice_provider_update', pg_temp.sqlstate_of(format(
  $$update public.vendor_connectors set provider = 'uber' where workspace_id = %L$$, :'ws_a')), true);
select set_config('t.alice_created_update', pg_temp.sqlstate_of(format(
  $$update public.vendor_connectors set created_at = now() where workspace_id = %L$$, :'ws_a')), true);
select set_config('t.alice_env_update', pg_temp.sqlstate_of(format(
  $$update public.vendor_connectors set environment = 'live', config = '{"a":1}' where workspace_id = %L$$, :'ws_a')), true);
select set_config('t.alice_ws_move', pg_temp.sqlstate_of(format(
  $$update public.vendor_connectors set workspace_id = %L where workspace_id = %L$$, :'globex', :'ws_a')), true);
reset role;

select is(current_setting('t.zed_foreign'), '0', 'zed (Globex) sees no vendor_connectors of Acme');
select is(current_setting('t.zed_own'), '1', 'zed sees her own');
select is(current_setting('t.alice_own'), '1', 'alice sees her own');
select is(current_setting('t.zed_insert'), '42501', 'zed cannot insert a vendor connector into Acme');
select is(current_setting('t.alice_provider_update'), '42501', 'the provider is fixed after insert (no column grant)');
select is(current_setting('t.alice_created_update'), '42501', 'created_at is not writable by wb_app');
select is(current_setting('t.alice_env_update'), 'ok', 'environment and config are updatable');
select isnt(current_setting('t.alice_ws_move'), 'ok', 'workspace_id cannot be moved');

select throws_ok(
  format($$insert into public.vendor_connectors (workspace_id, connector_id, provider) values (%L, %L, 'nest')$$, :'ws_a', :'c_b'),
  '23503', null, 'a Acme vendor row cannot point at a Globex connector (composite FK)');
select throws_ok(
  format($$update public.vendor_connectors set provider = 'stripe' where connector_id = %L$$, :'c_a'),
  '23514', null, 'provider is one of nest, digio, chatwoot, uber, ocr');
select throws_ok(
  format($$update public.vendor_connectors set environment = 'prod' where connector_id = %L$$, :'c_a'),
  '23514', null, 'environment is sandbox or live');
select throws_ok(
  format($$update public.vendor_connectors set config = '[]' where connector_id = %L$$, :'c_a'),
  '23514', null, 'config is a JSON object');
select throws_ok('truncate public.vendor_connectors', '42501', 'vendor_connectors cannot be truncated', 'truncate is refused');
delete from public.connectors where workspace_id = :'ws_a' and id = :'c_a';
select is((select count(*) from public.vendor_connectors where connector_id = :'c_a'), 0::bigint, 'deleting the connector removes its pack row');

select * from finish();
rollback;
