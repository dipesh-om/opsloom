-- @feature integrations
-- @description connectors: key/auth/url checks, secret wrappers are service-only and ciphertext-only, secret ids not selectable
-- Run with: node scripts/db.mjs test integrations_db.test.sql   (expects the seed; only the secret probes (and two probe DEK rows) are committed, by a wb_service login, and removed again)
begin;
create extension if not exists pgtap with schema extensions;
-- dblink opens a second connection that logs in as wb_service (private.is_member's worker branch and the wrappers need
-- session_user = wb_service). Created inside this transaction, so rolled back.
create extension if not exists dblink with schema extensions;
select plan(93);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set c1     '01900000-0000-7000-8000-0000000c0001'
\set c2     '01900000-0000-7000-8000-0000000c0002'
\set c5    '01900000-0000-7000-8000-0000000c0005'
\set c6    '01900000-0000-7000-8000-0000000c0006'
\set c7    '01900000-0000-7000-8000-0000000c0007'
\set op1    '01900000-0000-7000-8000-0000000c0011'
\set call1  '01900000-0000-7000-8000-0000000c0021'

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
-- Runs p_sql in a real wb_service login (a separate connection); the script decides itself what to commit.
create function pg_temp.remote(p_sql text) returns text language sql as $$
  select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local', coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    p_sql) as t(r text);
$$;
-- Runs p_sql as the local stack's postgres login (a separate connection, for committed fixtures only wb_service cannot write:
-- a secret_id that points at a foreign secret row). Same local-stack credentials as db.mjs / .env.db.
create function pg_temp.admin(p_sql text) returns text language sql as $$
  select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_owner password=wb_owner_local', coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    p_sql) as t(r text);
$$;
-- The prelude of a remote script: a wb_app transaction with worker claims for a workspace.
create function pg_temp.worker(p_ws uuid) returns text language sql as $$
  select format($q$begin; set local role wb_app;
    select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
    create function pg_temp.ct(t text) returns bytea language sql as $f$ select convert_to(t || repeat('~', 16), 'utf8') $f$;
    create function pg_temp.nn() returns bytea language sql as $f$ select decode('000000000000000000000001', 'hex') $f$;
    create function pg_temp.pt(c bytea) returns text language sql as $f$ select convert_from(substr(c, 1, length(c) - 16), 'utf8') $f$;$q$, p_ws);
$$;

-- Leftover of an aborted earlier run: the one connector this file commits (fixed id c2), removed by id only.
select pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$ delete from public.connectors where workspace_id = %L and id = %L; commit; select 'ok'$q$, :'ws_a', :'c2'));

select pg_temp.admin(format($q$delete from public.connectors where workspace_id = %L and id in (%L, %L, %L);
  delete from private.secrets where name like 'probe-foreign-%%';
  delete from private.workspace_keys k where k.kek_name = 'probe:v1' and not exists (select 1 from private.secrets s where s.workspace_id = k.workspace_id);
  select 'ok'$q$, :'ws_a', :'c5', :'c6', :'c7'));
-- the DEK rows every committed probe below needs (removed again at the end)
select pg_temp.admin(format($q$insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values (%L, 1, '\x01', 'probe:v1'), (%L, 1, '\x01', 'probe:v1')
  on conflict do nothing; select 'ok'$q$, :'ws_a', :'globex'));

-- ---------------------------------------------------------------------------
-- 1-10: table checks (fixtures as postgres)
-- ---------------------------------------------------------------------------
insert into public.connectors (workspace_id, id, key, name, base_url) values (:'ws_a', :'c1', 'probe_a', 'Probe A', 'https://a.test');

select throws_ok(format($$insert into public.connectors (workspace_id, key, name, base_url) values (%L, 'Bad', 'x', 'https://a.test')$$, :'ws_a'),
  '23514', null, 'connector key regex enforced');
select throws_ok(format($$insert into public.connectors (workspace_id, key, name, base_url) values (%L, 'x', 'x', 'https://a.test')$$, :'ws_a'),
  '23514', null, 'a connector key has at least two characters');
select throws_ok(format($$insert into public.connectors (workspace_id, key, name, base_url) values (%L, 'probe_b', 'x', 'ftp://a')$$, :'ws_a'),
  '23514', null, 'base_url must be http(s)');
select throws_ok(format($$insert into public.connectors (workspace_id, key, name, base_url, auth_type) values (%L, 'probe_b', 'x', 'https://a.test', 'oauth')$$, :'ws_a'),
  '23514', null, 'auth_type is one of the six');
select lives_ok(format($$insert into public.connectors (workspace_id, key, name, base_url, auth_type) values (%L, 'probe_oauth', 'x', 'http://a.test', 'oauth2_client_credentials')$$, :'ws_a'),
  'oauth2_client_credentials is an accepted auth_type');
select lives_ok(format($$insert into public.connectors (workspace_id, key, name, base_url, auth_type) values (%L, 'probe_b', 'x', 'http://a.test', 'api_key_query')$$, :'ws_a'),
  'a valid connector inserts');
select throws_ok(format($$insert into public.connectors (workspace_id, key, name, base_url) values (%L, 'probe_b', 'x', 'https://user:pw@a.test')$$, :'ws_a'),
  '23514', null, 'base_url may not carry userinfo');
select throws_ok(format($$insert into public.connectors (workspace_id, key, name, base_url) values (%L, 'probe_b', 'x', 'https://')$$, :'ws_a'),
  '23514', null, 'base_url must have a host');
select throws_ok(format($$insert into public.connectors (workspace_id, key, name, base_url) values (%L, 'probe_b', 'x', 'https://a.test@evil.test/x')$$, :'ws_a'),
  '23514', null, 'base_url userinfo before a later path is refused too');
select lives_ok(format($$insert into public.connectors (workspace_id, key, name, base_url) values (%L, 'probe_c', 'x', 'https://a.test:8080/base?k=v')$$, :'ws_a'),
  'a host with port, path and query (and an @ only after the host) is allowed');
select lives_ok(format($$insert into public.connectors (workspace_id, key, name, base_url) values (%L, 'probe_d', 'x', 'https://a.test?mail=a@b.c')$$, :'ws_a'),
  'an @ in the query of a host-only URL is not userinfo');

insert into public.connector_operations (workspace_id, id, connector_id, key, name, method, path)
values (:'ws_a', :'op1', :'c1', 'lookup', 'Lookup', 'POST', '/v1/x');
select throws_ok(format($$insert into public.connector_operations (workspace_id, connector_id, key, name) values (%L, %L, 'Bad Key', 'x')$$, :'ws_a', :'c1'),
  '23514', null, 'operation key regex enforced');
select throws_ok(format($$insert into public.connector_operations (workspace_id, connector_id, key, name, method) values (%L, %L, 'other', 'x', 'TRACE')$$, :'ws_a', :'c1'),
  '23514', null, 'operation method is one of the five');
select throws_ok(format($$insert into public.connector_operations (workspace_id, connector_id, key, name, path) values (%L, %L, 'other', 'x', 'v1/x')$$, :'ws_a', :'c1'),
  '23514', null, 'operation path is empty or starts with a slash');
select throws_ok(format($$insert into public.connector_operations (workspace_id, connector_id, key, name, path) values (%L, %L, 'other', 'x', '//evil.test/x')$$, :'ws_a', :'c1'),
  '23514', null, 'an operation path may not start with //');
select throws_ok(format($$insert into public.connector_operations (workspace_id, connector_id, key, name, path) values (%L, %L, 'other', 'x', '/\evil.test')$$, :'ws_a', :'c1'),
  '23514', null, 'an operation path may not start with /\');
select throws_ok(format($$insert into public.connector_operations (workspace_id, connector_id, key, name, path) values (%L, %L, 'other', 'x', E'/\t/evil.test')$$, :'ws_a', :'c1'),
  '23514', null, 'an operation path may not carry a tab');
select throws_ok(format($$insert into public.connector_operations (workspace_id, connector_id, key, name, path) values (%L, %L, 'other', 'x', E'/\n/evil.test')$$, :'ws_a', :'c1'),
  '23514', null, 'an operation path may not carry a newline');
select throws_ok(format($$insert into public.connector_operations (workspace_id, connector_id, key, name, path) values (%L, %L, 'other', 'x', '/a\b')$$, :'ws_a', :'c1'),
  '23514', null, 'an operation path may not carry a backslash anywhere');
select lives_ok(format($$insert into public.connector_operations (workspace_id, connector_id, key, name, path) values (%L, %L, 'other', 'x', '')$$, :'ws_a', :'c1'),
  'an empty operation path is allowed');
select throws_ok(format($$insert into public.integration_calls (workspace_id, context, ok) values (%L, 'cron', true)$$, :'ws_a'),
  '23514', null, 'integration_calls.context is one of the six');

-- the ledger outlives operations: deleting the operation nulls operation_id and keeps the row and its workspace
insert into public.integration_calls (workspace_id, id, operation_id, connector_key, operation_key, context, ok)
values (:'ws_a', :'call1', :'op1', 'probe_a', 'lookup', 'form_action', true);
delete from public.connector_operations where workspace_id = :'ws_a' and id = :'op1';
select is((select count(*) from public.integration_calls where workspace_id = :'ws_a' and id = :'call1'), 1::bigint, 'deleting an operation keeps its ledger rows');
select is((select operation_id from public.integration_calls where id = :'call1'), null, 'the ledger row''s operation_id is nulled, not its workspace_id');

-- ---------------------------------------------------------------------------
-- 12-19: grants
-- ---------------------------------------------------------------------------
select ok(has_column_privilege('wb_app', 'public.connectors', 'has_secret', 'select')
      and has_column_privilege('wb_app', 'public.connectors', 'base_url', 'select')
      and not has_column_privilege('wb_app', 'public.connectors', 'secret_id', 'select'),
  'wb_app selects every connectors column except secret_id');
select ok(not has_column_privilege('wb_app', 'public.connectors', 'secret_id', 'insert')
      and not has_column_privilege('wb_app', 'public.connectors', 'secret_id', 'update')
      and has_column_privilege('wb_app', 'public.connectors', 'base_url', 'update')
      and has_column_privilege('wb_app', 'public.connectors', 'base_url', 'insert')
      and has_table_privilege('wb_app', 'public.connectors', 'delete'),
  'wb_app cannot write secret_id, keeps DML on the rest');

set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.sel_secret', pg_temp.sqlstate_of('select secret_id from public.connectors'), true);
select set_config('t.sel_star', pg_temp.sqlstate_of('select * from public.connectors'), true);
select set_config('t.sel_ok', pg_temp.sqlstate_of('select id, key, has_secret from public.connectors'), true);
select set_config('t.upd_secret', pg_temp.sqlstate_of(format($$update public.connectors set secret_id = gen_random_uuid() where id = %L$$, :'c1')), true);
select set_config('t.upd_id', pg_temp.sqlstate_of(format($$update public.connectors set id = gen_random_uuid() where id = %L$$, :'c1')), true);
select set_config('t.upd_ws', pg_temp.sqlstate_of(format($$update public.connectors set workspace_id = %L where id = %L$$, :'globex', :'c1')), true);
select set_config('t.upd_ok', pg_temp.sqlstate_of(format($$update public.connectors set name = 'renamed' where id = %L$$, :'c1')), true);
select set_config('t.v_sec', pg_temp.sqlstate_of('select count(*) from private.secrets'), true);
select set_config('t.v_dec', pg_temp.sqlstate_of('select count(*) from private.workspace_keys'), true);
select set_config('t.ins_secret', pg_temp.sqlstate_of(format($$insert into public.connectors (workspace_id, key, name, base_url, secret_id) values (%L, 'probe_z', 'z', 'https://z.test', gen_random_uuid())$$, :'ws_a')), true);
select set_config('t.ins_ok', pg_temp.sqlstate_of(format($$insert into public.connectors (workspace_id, key, name, base_url) values (%L, 'probe_z', 'z', 'https://z.test') returning id, has_secret$$, :'ws_a')), true);
-- wrappers under wb_app, a workspace member, but not a wb_service login
select set_config('t.w_set', pg_temp.sqlstate_of(format($$select private.set_connector_secret(%L, %L, gen_random_uuid(), 1, '\x000000000000000000000000'::bytea, '\x00000000000000000000000000000000'::bytea)$$, :'ws_a', :'c1')), true);
select set_config('t.w_clear', pg_temp.sqlstate_of(format($$select private.clear_connector_secret(%L, %L)$$, :'ws_a', :'c1')), true);
select set_config('t.w_val', pg_temp.sqlstate_of(format($$select private.connector_secret_value(%L, %L)$$, :'ws_a', :'c1')), true);
select pg_temp.login(:'zed');
select set_config('t.z_set', pg_temp.sqlstate_of(format($$select private.set_connector_secret(%L, %L, gen_random_uuid(), 1, '\x000000000000000000000000'::bytea, '\x00000000000000000000000000000000'::bytea)$$, :'ws_a', :'c1')), true);
reset role;

select is(current_setting('t.sel_secret'), '42501', 'wb_app cannot select secret_id');
select is(current_setting('t.sel_star'), '42501', 'select * from connectors is refused to wb_app (secret_id is in it)');
select is(current_setting('t.sel_ok'), 'ok', 'wb_app selects the other columns including has_secret');
select is(current_setting('t.upd_secret'), '42501', 'wb_app cannot update secret_id');
select is(current_setting('t.ins_secret'), '42501', 'wb_app cannot insert secret_id');
select is(current_setting('t.upd_id') || ',' || current_setting('t.upd_ws') || ',' || current_setting('t.upd_ok'), '42501,42501,ok',
  'wb_app cannot update id or workspace_id, but updates the other columns');
select is(current_setting('t.v_sec') || ',' || current_setting('t.v_dec'), '42501,42501', 'wb_app cannot read private.secrets or private.workspace_keys');
select is(current_setting('t.ins_ok'), 'ok', 'wb_app inserts a connector and returns has_secret');
select is(current_setting('t.w_set') || ',' || current_setting('t.w_clear') || ',' || current_setting('t.w_val'), 'PT404,PT404,PT404',
  'a member session that is not wb_service gets PT404 from every wrapper');
select is(current_setting('t.z_set'), 'PT404', 'a non-member gets PT404');

-- service_role (Supabase's default grantee of new public tables) has nothing on connectors, nor on the wrappers
select ok(not has_table_privilege('service_role', 'public.connectors', 'select')
      and not has_table_privilege('service_role', 'public.connectors', 'truncate')
      and not has_table_privilege('service_role', 'public.connectors', 'delete')
      and not has_column_privilege('service_role', 'public.connectors', 'secret_id', 'select')
      and not has_column_privilege('service_role', 'public.connectors', 'secret_id', 'update')
      and not has_column_privilege('service_role', 'public.connectors', 'secret_id', 'insert'),
  'service_role has no privilege on connectors (secret_id, truncate included)');
set local role service_role;
select set_config('t.sr_sel', pg_temp.sqlstate_of('select secret_id from public.connectors'), true);
select set_config('t.sr_trunc', pg_temp.sqlstate_of('truncate public.connectors'), true);
select set_config('t.sr_fn', pg_temp.sqlstate_of(format($$select private.connector_secret_value(%L, %L)$$, :'ws_a', :'c1')), true);
reset role;
select is(current_setting('t.sr_sel') || ',' || current_setting('t.sr_trunc') || ',' || current_setting('t.sr_fn'), '42501,42501,42501',
  'service_role cannot read secret_id, truncate connectors or call a wrapper');
select throws_ok('truncate public.connectors cascade', '42501', 'connectors cannot be truncated', 'nobody truncates connectors, the owner included (a plain TRUNCATE is also stopped by the operations FK)');
select throws_ok('truncate public.workspaces cascade', '42501', 'connectors cannot be truncated', 'nor through a TRUNCATE ... CASCADE');

-- execute grants: wb_app only, on each wrapper
select ok(has_function_privilege('wb_app', 'private.set_connector_secret(uuid,uuid,uuid,int,bytea,bytea)', 'execute')
      and has_function_privilege('wb_app', 'private.clear_connector_secret(uuid,uuid)', 'execute')
      and has_function_privilege('wb_app', 'private.connector_secret_value(uuid,uuid)', 'execute'),
  'wb_app executes the three wrappers');
select ok(not has_function_privilege('anon', 'private.set_connector_secret(uuid,uuid,uuid,int,bytea,bytea)', 'execute')
      and not has_function_privilege('anon', 'private.clear_connector_secret(uuid,uuid)', 'execute')
      and not has_function_privilege('anon', 'private.connector_secret_value(uuid,uuid)', 'execute')
      and not has_function_privilege('authenticated', 'private.set_connector_secret(uuid,uuid,uuid,int,bytea,bytea)', 'execute')
      and not has_function_privilege('authenticated', 'private.clear_connector_secret(uuid,uuid)', 'execute')
      and not has_function_privilege('authenticated', 'private.connector_secret_value(uuid,uuid)', 'execute')
      and not has_function_privilege('service_role', 'private.set_connector_secret(uuid,uuid,uuid,int,bytea,bytea)', 'execute')
      and not has_function_privilege('service_role', 'private.clear_connector_secret(uuid,uuid)', 'execute')
      and not has_function_privilege('service_role', 'private.connector_secret_value(uuid,uuid)', 'execute')
      and not has_function_privilege('service_role', 'private.drop_connector_secret()', 'execute'),
  'anon, authenticated and service_role execute none of the wrappers');
select is((select count(*) from pg_proc p, aclexplode(p.proacl) x
           where p.oid in ('private.set_connector_secret(uuid,uuid,uuid,int,bytea,bytea)'::regprocedure, 'private.clear_connector_secret(uuid,uuid)'::regprocedure,
                           'private.connector_secret_value(uuid,uuid)'::regprocedure, 'private.drop_connector_secret()'::regprocedure)
             and x.grantee = 0),
  0::bigint, 'PUBLIC executes none of the wrappers or the trigger function');
select is((select count(*) from pg_proc p where p.oid in ('private.set_connector_secret(uuid,uuid,uuid,int,bytea,bytea)'::regprocedure, 'private.clear_connector_secret(uuid,uuid)'::regprocedure,
                           'private.connector_secret_value(uuid,uuid)'::regprocedure, 'private.drop_connector_secret()'::regprocedure)
             and p.prosecdef and p.proconfig @> array['search_path=""']), 4::bigint,
  'all four are security definer with an empty search_path');

set local role authenticated;
select set_config('t.a_val', pg_temp.sqlstate_of(format($$select private.connector_secret_value(%L, %L)$$, :'ws_a', :'c1')), true);
select set_config('t.a_set', pg_temp.sqlstate_of(format($$select private.set_connector_secret(%L, %L, gen_random_uuid(), 1, '\x000000000000000000000000'::bytea, '\x00000000000000000000000000000000'::bytea)$$, :'ws_a', :'c1')), true);
reset role;
set local role anon;
select set_config('t.n_val', pg_temp.sqlstate_of(format($$select private.connector_secret_value(%L, %L)$$, :'ws_a', :'c1')), true);
reset role;
select is(current_setting('t.a_val') || ',' || current_setting('t.a_set') || ',' || current_setting('t.n_val'), '42501,42501,42501',
  'clients cannot call the wrappers (authenticated, anon: 42501)');
select throws_ok(format($$set local role authenticated; select secret_id from public.connectors where id = %L$$, :'c1'), '42501', null, 'clients cannot read connectors at all');
reset role;

-- ---------------------------------------------------------------------------
-- Secret wrappers, in real wb_service logins. The probe connectors are committed and removed again by the script.
-- ---------------------------------------------------------------------------
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  insert into public.connectors (workspace_id, id, key, name, base_url) values (%L, %L, 'probe_v', 'Secret probe', 'https://v.test');
  select private.set_connector_secret(%L, %L, gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('first-secret')); commit; select 'ok'$q$, :'ws_a', :'c2', :'ws_a', :'c2')), 'ok',
  'wb_service with worker claims sets a connector secret');

select is((select name from private.secrets where id = (select secret_id from public.connectors where id = :'c2')),
  'connector:' || :'ws_a' || ':' || :'c2', 'the secret row is named for the connector (and carries its workspace)');
select is((select convert_from(substr(ciphertext, 1, length(ciphertext) - 16), 'utf8') from private.secrets where id = (select secret_id from public.connectors where id = :'c2')),
  'first-secret', 'the store holds the sealed value (the test seals with a dummy tag)');
select is((select has_secret from public.connectors where id = :'c2'), true, 'has_secret follows secret_id');
select is((select count(*) from private.secrets where name = 'connector:' || :'ws_a' || ':' || :'c2'), 1::bigint, 'one secret row for the connector');

create temp table probe_secret as select secret_id from public.connectors where id = :'c2';

select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.set_connector_secret(%L, %L, gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('second-secret')); commit; select 'ok'$q$, :'ws_a', :'c2')), 'ok',
  'setting the secret again succeeds');
select is((select count(*) from private.secrets where name = 'connector:' || :'ws_a' || ':' || :'c2'), 1::bigint, 'a second set does not create a duplicate secret');
select isnt((select secret_id from public.connectors where id = :'c2'), (select secret_id from probe_secret), 'a second set takes the new row id (it is part of the AAD)');
select is((select convert_from(substr(ciphertext, 1, length(ciphertext) - 16), 'utf8') from private.secrets where id = (select secret_id from public.connectors where id = :'c2')),
  'second-secret', 'a second set replaces the value');

select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select pg_temp.pt((private.connector_secret_value(%L, %L)).ciphertext)$q$, :'ws_a', :'c2')), 'second-secret',
  'connector_secret_value returns the stored ciphertext for wb_service');

-- cross-tenant and non-member attempts (one uncommitted remote transaction)
select is(pg_temp.remote(pg_temp.worker(:'globex') || format($q$
  insert into public.connectors (workspace_id, id, key, name, base_url) values (%L, %L, 'probe_g', 'Globex probe', 'https://g.test');
  select private.set_connector_secret(%L, %L, gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('globex-secret'));
  select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
  do $do$
  declare r text := '';
  begin
    -- a Acme session naming the Globex connector under either workspace id
    begin perform private.set_connector_secret(%L, %L, gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('stolen')); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.clear_connector_secret(%L, %L); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.connector_secret_value(%L, %L); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.set_connector_secret(%L, %L, gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('stolen')); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.clear_connector_secret(%L, %L); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.connector_secret_value(%L, %L); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    -- an unknown connector in the caller's own workspace
    begin perform private.connector_secret_value(%L, gen_random_uuid()); r := r || 'ok'; exception when others then r := r || sqlstate; end;
    perform set_config('t.cross', r, true);
  end $do$;
  select current_setting('t.cross')$q$,
  :'globex', '01900000-0000-7000-8000-0000000c0003', :'globex', '01900000-0000-7000-8000-0000000c0003', :'ws_a',
  :'ws_a', '01900000-0000-7000-8000-0000000c0003', :'ws_a', '01900000-0000-7000-8000-0000000c0003', :'ws_a', '01900000-0000-7000-8000-0000000c0003',
  :'globex', '01900000-0000-7000-8000-0000000c0003', :'globex', '01900000-0000-7000-8000-0000000c0003', :'globex', '01900000-0000-7000-8000-0000000c0003', :'ws_a')),
  'PT404,PT404,PT404,PT404,PT404,PT404,PT404',
  'a foreign workspace connector id or workspace id gets PT404 from every wrapper, as does an unknown connector');
select is((select count(*) from private.secrets where workspace_id = :'globex'), 0::bigint, 'the uncommitted Globex probe left nothing behind');

-- another workspace's member cannot read this connector's secret by naming it under their own workspace
select is(pg_temp.remote(pg_temp.worker(:'globex') || format($q$
  do $do$ begin perform private.connector_secret_value(%L, %L); perform set_config('t.x', 'ok', true);
  exception when others then perform set_config('t.x', sqlstate, true); end $do$; select current_setting('t.x')$q$, :'globex', :'c2')),
  'PT404', 'naming a Acme connector under Globex is PT404');

-- clear: deletes the secret row and nulls secret_id; clearing again is a no-op
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.clear_connector_secret(%L, %L); select private.clear_connector_secret(%L, %L); commit; select 'ok'$q$, :'ws_a', :'c2', :'ws_a', :'c2')), 'ok',
  'clear_connector_secret succeeds, and again on a connector with no secret');
select is((select count(*) from private.secrets where name = 'connector:' || :'ws_a' || ':' || :'c2'), 0::bigint, 'clearing deletes the secret row');
select is((select secret_id from public.connectors where id = :'c2'), null, 'clearing nulls secret_id');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select coalesce((private.connector_secret_value(%L, %L)).id::text, 'null')$q$, :'ws_a', :'c2')), 'null', 'a connector without a secret reads as null');

-- delete: the trigger drops the secret (and copes with a connector that has none)
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.set_connector_secret(%L, %L, gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('again')); commit; select 'ok'$q$, :'ws_a', :'c2')), 'ok', 'the secret is set once more');
select is((select count(*) from private.secrets where name = 'connector:' || :'ws_a' || ':' || :'c2'), 1::bigint, 'and present in the store');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  delete from public.connectors where workspace_id = %L and id = %L; commit; select 'ok'$q$, :'ws_a', :'c2')), 'ok', 'deleting the probe connector (with a secret) succeeds');
select is((select count(*) from private.secrets where name = 'connector:' || :'ws_a' || ':' || :'c2'), 0::bigint, 'deleting a connector deletes its secret');

-- A secret_id that names someone else's secret row is never trusted. Fixtures (committed by the postgres login): c5 -> a
-- foreign secret (other name and workspace), c6 -> a secret with this workspace's tag but another connector's name,
-- c7 -> a foreign secret that the delete trigger must leave alone.
select is(pg_temp.admin(format($q$
  insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext) values
    (%L, '01900000-0000-7000-8000-0000000c0f01', 'probe-foreign-1', 1, decode('000000000000000000000001', 'hex'), convert_to('foreign-1' || repeat('~', 16), 'utf8')),
    (%L, '01900000-0000-7000-8000-0000000c0f02', 'probe-foreign-2', 1, decode('000000000000000000000001', 'hex'), convert_to('foreign-2' || repeat('~', 16), 'utf8')),
    (%L, '01900000-0000-7000-8000-0000000c0f03', 'probe-foreign-3', 1, decode('000000000000000000000001', 'hex'), convert_to('foreign-3' || repeat('~', 16), 'utf8'));
  insert into public.connectors (workspace_id, id, key, name, base_url, secret_id) values
    (%L, %L, 'probe_m5', 'm5', 'https://m.test', '01900000-0000-7000-8000-0000000c0f01'),
    (%L, %L, 'probe_m6', 'm6', 'https://m.test', '01900000-0000-7000-8000-0000000c0f02'),
    (%L, %L, 'probe_m7', 'm7', 'https://m.test', '01900000-0000-7000-8000-0000000c0f03');
  select 'ok'$q$, :'globex', :'ws_a', :'globex', :'ws_a', :'c5', :'ws_a', :'c6', :'ws_a', :'c7')), 'ok',
  'fixtures: connectors whose secret_id points at foreign secret rows');

select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select coalesce((private.connector_secret_value(%L, %L)).id::text, 'null') || ',' || coalesce((private.connector_secret_value(%L, %L)).id::text, 'null')$q$,
  :'ws_a', :'c5', :'ws_a', :'c6')), 'null,null', 'connector_secret_value does not return a foreign secret row');

select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.clear_connector_secret(%L, %L); select private.clear_connector_secret(%L, %L); commit; select 'ok'$q$,
  :'ws_a', :'c6', :'ws_a', :'c6')), 'ok', 'clear on a mismatched secret_id succeeds');
select is((select count(*) from private.secrets where name in ('probe-foreign-2')), 1::bigint, 'clear did not delete the foreign secret row');
select is((select secret_id from public.connectors where id = :'c6'), null, 'clear nulled the mismatched secret_id');

select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.set_connector_secret(%L, %L, gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('mine')); commit; select 'ok'$q$, :'ws_a', :'c5')), 'ok',
  'set on a mismatched secret_id creates a fresh secret');
select is((select convert_from(substr(ciphertext, 1, length(ciphertext) - 16), 'utf8') from private.secrets where name = 'probe-foreign-1'), 'foreign-1', 'set did not update the foreign secret row');
select is((select name || '|' || convert_from(substr(ciphertext, 1, length(ciphertext) - 16), 'utf8') from private.secrets where id = (select secret_id from public.connectors where id = :'c5')),
  'connector:' || :'ws_a' || ':' || :'c5' || '|mine', 'the connector now points at its own named secret');

select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  delete from public.connectors where workspace_id = %L and id in (%L, %L); commit; select 'ok'$q$, :'ws_a', :'c5', :'c7')), 'ok',
  'deleting connectors with own and foreign secrets succeeds');
select is((select count(*) from private.secrets where name in ('probe-foreign-1', 'probe-foreign-3')), 2::bigint,
  'the delete trigger left the foreign secret rows alone');
select is((select count(*) from private.secrets where name = 'connector:' || :'ws_a' || ':' || :'c5'), 0::bigint, 'and dropped the connector''s own secret');

select is(pg_temp.admin(format($q$delete from public.connectors where workspace_id = %L and id = %L;
  delete from private.secrets where name like 'probe-foreign-%%';
  delete from private.workspace_keys where kek_name = 'probe:v1'; select 'ok'$q$, :'ws_a', :'c6')), 'ok', 'fixtures removed (the probe DEK rows too)');

-- the delete trigger checks the secret row's NAME too: a connector pointing at a row named for another connector
-- (same workspace tag) leaves that row alone
insert into public.connectors (workspace_id, id, key, name, base_url) values (:'ws_a', '01900000-0000-7000-8000-0000000c0d01', 'probe_x1', 'x1', 'https://x.test');
insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values (:'ws_a', 1, '\x01', 'local:v1') on conflict do nothing;
insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
values (:'ws_a', '01900000-0000-7000-8000-0000000c0d51', 'connector:' || :'ws_a' || ':01900000-0000-7000-8000-0000000c0d01', 1, decode('000000000000000000000001', 'hex'), convert_to('x1-secret' || repeat('~', 16), 'utf8'));
insert into public.connectors (workspace_id, id, key, name, base_url, secret_id)
values (:'ws_a', '01900000-0000-7000-8000-0000000c0d02', 'probe_x2', 'x2', 'https://x.test', '01900000-0000-7000-8000-0000000c0d51');
delete from public.connectors where id = '01900000-0000-7000-8000-0000000c0d02';
select is((select count(*) from private.secrets where name = 'connector:' || :'ws_a' || ':01900000-0000-7000-8000-0000000c0d01'), 1::bigint,
  'the delete trigger does not drop a secret row named for another connector');

-- a workspace delete cascades to its connectors and drops their secrets (a row trigger fires on cascades)
insert into public.workspaces (id, name, slug, key, owner_id) values ('cccccccc-0000-0000-0000-000000000001', 'Cascade', 'cascade-probe', 'cascade_probe', '11111111-1111-1111-1111-111111111111');
insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values ('cccccccc-0000-0000-0000-000000000001', 1, '\x01', 'local:v1') on conflict do nothing;
insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
values ('cccccccc-0000-0000-0000-000000000001', '01900000-0000-7000-8000-0000000c0d52', 'connector:cccccccc-0000-0000-0000-000000000001:01900000-0000-7000-8000-0000000c0009', 1, decode('000000000000000000000001', 'hex'), convert_to('cascade-secret' || repeat('~', 16), 'utf8'));
insert into public.connectors (workspace_id, id, key, name, base_url, secret_id)
values ('cccccccc-0000-0000-0000-000000000001', '01900000-0000-7000-8000-0000000c0009', 'probe_w', 'w', 'https://w.test', '01900000-0000-7000-8000-0000000c0d52');
select is((select count(*) from private.secrets where name = 'connector:cccccccc-0000-0000-0000-000000000001:01900000-0000-7000-8000-0000000c0009'), 1::bigint, 'cascade fixture: the secret exists');
delete from public.workspaces where id = 'cccccccc-0000-0000-0000-000000000001';
select is((select count(*) from private.secrets where name = 'connector:cccccccc-0000-0000-0000-000000000001:01900000-0000-7000-8000-0000000c0009'), 0::bigint, 'deleting a workspace drops its connectors'' secrets');

-- connector_operations.idempotent (Rev 7 H1): boolean, not null, default false
select has_column('public', 'connector_operations', 'idempotent', 'connector_operations.idempotent exists');
select col_not_null('public', 'connector_operations', 'idempotent', 'connector_operations.idempotent is not null');
select col_default_is('public', 'connector_operations', 'idempotent', 'false', 'connector_operations.idempotent defaults to false');

-- circuit_breakers (Rev 7 H7, Task 16b)
select col_is_pk('public', 'circuit_breakers', array['workspace_id', 'operation_key'], 'circuit_breakers pk is (workspace_id, operation_key)');
select col_default_is('public', 'circuit_breakers', 'state', 'closed', 'circuit_breakers.state defaults to closed');
select col_default_is('public', 'circuit_breakers', 'consecutive_failures', '0', 'circuit_breakers.consecutive_failures defaults to 0');
select is(pg_temp.sqlstate_of(format($q$insert into public.circuit_breakers (workspace_id, operation_key, state) values (%L, 'bogus.op', 'bogus')$q$, :'ws_a')), '23514', 'circuit_breakers.state rejects an unknown state');
select is(pg_temp.sqlstate_of(format($q$insert into public.circuit_breakers (workspace_id, operation_key, state) values (%L, 'half.op', 'half_open')$q$, :'ws_a')), 'ok', 'circuit_breakers.state accepts half_open');
delete from public.circuit_breakers where operation_key = 'half.op';
insert into public.circuit_breakers (workspace_id, operation_key, state, consecutive_failures, opened_at) values (:'globex', 'mock.pincode', 'open', 5, now());
insert into public.circuit_breakers (workspace_id, operation_key) values (:'ws_a', 'mock.pincode');
select pg_temp.login('33333333-3333-3333-3333-333333333333');
set local role wb_app;
select set_config('t.cb_globex', (select count(*) from public.circuit_breakers where workspace_id = :'globex')::text, true);
select set_config('t.cb_ws_a', (select count(*) from public.circuit_breakers where workspace_id = :'ws_a' and operation_key = 'mock.pincode')::text, true);
select set_config('t.cb_write', pg_temp.sqlstate_of(format($q$insert into public.circuit_breakers (workspace_id, operation_key) values (%L, 'leak.op')$q$, :'globex')), true);
reset role;
select is(current_setting('t.cb_globex'), '0', 'carol sees no Globex circuit_breakers rows');
select is(current_setting('t.cb_ws_a'), '1', 'carol sees the Acme circuit_breakers row');
select is(current_setting('t.cb_write'), '42501', 'carol cannot write a Globex circuit_breakers row');
-- worker claims for one workspace cannot touch another workspace's breaker row (a wb_service login: the worker branch of is_member)
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  insert into public.circuit_breakers (workspace_id, operation_key) values (%L, 'w.own');
  do $d$ begin
    begin
      insert into public.circuit_breakers (workspace_id, operation_key) values (%L, 'w.foreign');
      perform set_config('t.w', 'ok', true);
    exception when others then perform set_config('t.w', sqlstate, true);
    end;
  end $d$;
  select current_setting('t.w') || ',' || (select count(*) from public.circuit_breakers where workspace_id = %L and operation_key = 'w.own')
    || ',' || (select count(*) from public.circuit_breakers where workspace_id = %L)$q$, :'ws_a', :'globex', :'ws_a', :'globex')),
  '42501,1,0', 'worker claims for Acme write and read their own breaker row, and neither read nor write Globex''s');

select * from finish();
rollback;
