-- @feature tenancy
-- @description config-as-code schema: tenant wall on the config tables, keys, data_role, named secrets (service-only, secret_id unreadable)
-- Run with: node scripts/db.mjs test config_as_code.test.sql   (expects the seed; the secret probes are committed by wb_service logins and removed again, the rest is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
-- dblink opens a second connection that logs in as wb_service (the secret functions need session_user = wb_service). Created inside this transaction, so rolled back.
create extension if not exists dblink with schema extensions;
select plan(46);

\set alice  '11111111-1111-1111-1111-111111111111'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set mod    '01900000-0000-7000-8000-00000ca00001'
\set tbl    '01900000-0000-7000-8000-00000ca00002'
\set col    '01900000-0000-7000-8000-00000ca00003'
\set wfc    '01900000-0000-7000-8000-00000ca00004'
\set wfg    '01900000-0000-7000-8000-00000ca00005'
\set dep_c  '01900000-0000-7000-8000-00000ca00006'
\set dep_g  '01900000-0000-7000-8000-00000ca00007'
\set conn   '01900000-0000-7000-8000-00000ca00008'
\set icon   '01900000-0000-7000-8000-00000ca00009'
\set wfc2   '01900000-0000-7000-8000-00000ca0000a'
\set tbl2   '01900000-0000-7000-8000-00000ca0000b'
\set col2   '01900000-0000-7000-8000-00000ca0000c'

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
-- Runs p_sql as the local stack's owner login (committed fixtures and cleanup only).
create function pg_temp.admin(p_sql text) returns text language sql as $$
  select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_owner password=wb_owner_local', coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    p_sql) as t(r text);
$$;
-- The prelude of a remote script: a wb_app transaction with worker claims for a workspace, and the helpers the probes use.
create function pg_temp.worker(p_ws uuid) returns text language sql as $$
  select format($q$begin; set local role wb_app;
    select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
    create function pg_temp.ct(t text) returns bytea language sql as $f$ select convert_to(t || repeat('~', 16), 'utf8') $f$;
    create function pg_temp.nn() returns bytea language sql as $f$ select decode('000000000000000000000001', 'hex') $f$;
    create function pg_temp.pt(c bytea) returns text language sql as $f$ select convert_from(substr(c, 1, length(c) - 16), 'utf8') $f$;
    create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $f$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $f$;$q$, p_ws);
$$;

-- Leftovers of an aborted earlier run (committed probes), removed by id only.
select pg_temp.admin(format($q$delete from public.connectors where workspace_id = %L and key = 'cac_probe';
  delete from public.inflow_connections where workspace_id = %L and id = %L;
  delete from public.config_secret_names where workspace_id = %L and name in ('CAC_PROBE_KEY');
  delete from private.secrets where name like 'named:%%:CAC_PROBE_KEY' or name = 'inflow:' || %L || ':co' || 'nn:' || %L;
  delete from private.workspace_keys k where k.workspace_id = %L and k.kek_name = 'probe:v1' and not exists (select 1 from private.secrets s where s.workspace_id = k.workspace_id);
  select 'ok'$q$, :'ws_a', :'ws_a', :'icon', :'ws_a', :'ws_a', :'icon', :'ws_a'));
select pg_temp.admin(format($q$insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values (%L, 1, '\x01', 'probe:v1') on conflict do nothing; select 'ok'$q$, :'ws_a'));

-- Fixtures as the table owner: a module, a table, two workflows, one deployment per workspace.
insert into public.modules (id, workspace_id, key, name) values (:'mod', :'ws_a', 'cac_probe', 'Probe');
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name) values (:'tbl', :'ws_a', :'mod', 'cac_probe', 'Probe', 'cac_probe');
insert into public.data_columns (id, workspace_id, table_id, key, label, type, physical_name) values (:'col', :'ws_a', :'tbl', 'code', 'Code', 'text', 'code');
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name) values (:'tbl2', :'ws_a', :'mod', 'cac_probe2', 'Probe 2', 'cac_probe2');
insert into public.data_columns (id, workspace_id, table_id, key, label, type, physical_name) values (:'col2', :'ws_a', :'tbl2', 'code', 'Code', 'text', 'code');
insert into public.workflows (workspace_id, id, key, name) values (:'ws_a', :'wfc', 'cac_w', 'CAC W'), (:'globex', :'wfg', 'cac_w', 'CAC W'), (:'ws_a', :'wfc2', 'cac_w2', 'CAC W2');
insert into public.config_deployments (workspace_id, id, environment, actor_kind) values (:'ws_a', :'dep_c', 'qa', 'user'), (:'globex', :'dep_g', 'qa', 'user');

-- ---------------------------------------------------------------------------
-- 1  config tables have RLS and the tenant wall (4)
-- ---------------------------------------------------------------------------
select is((select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relname in ('config_plans', 'config_deployments', 'config_applied_objects', 'config_rename_journal', 'config_renames_applied', 'config_secret_names')
              and c.relrowsecurity), 6::bigint, 'every config table has row level security enabled');
select is((select count(*) from pg_policies where schemaname = 'public' and policyname = 'tenant_wall'
            and tablename in ('config_plans', 'config_deployments', 'config_applied_objects', 'config_rename_journal', 'config_renames_applied', 'config_secret_names')
            and roles = '{wb_app}' and qual like '%is_member(workspace_id)%' and with_check like '%is_member(workspace_id)%'), 6::bigint,
  'every config table has the tenant_wall policy on private.is_member(workspace_id), for wb_app');
select is((select count(*) from pg_trigger t where not t.tgisinternal and t.tgname = 'keep_workspace_id'
            and t.tgrelid in ('public.config_plans'::regclass, 'public.config_deployments'::regclass, 'public.config_applied_objects'::regclass,
                              'public.config_rename_journal'::regclass, 'public.config_renames_applied'::regclass, 'public.config_secret_names'::regclass)), 6::bigint,
  'every config table has the keep_workspace_id trigger');
select ok(has_table_privilege('wb_app', 'public.config_plans', 'select') and has_table_privilege('wb_app', 'public.config_deployments', 'insert')
      and not has_table_privilege('anon', 'public.config_deployments', 'select') and not has_table_privilege('authenticated', 'public.config_plans', 'select'),
  'wb_app can use the config tables; anon and authenticated cannot');

-- ---------------------------------------------------------------------------
-- 2  a member of ws A cannot select ws B config_deployments (3)
-- ---------------------------------------------------------------------------
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.own', (select count(*) from public.config_deployments where workspace_id = :'ws_a')::text, true);
select set_config('t.foreign', (select count(*) from public.config_deployments where workspace_id = :'globex')::text, true);
select set_config('t.ins', pg_temp.sqlstate_of(format($$insert into public.config_deployments (workspace_id, environment, actor_kind) values (%L, 'qa', 'user')$$, :'globex')), true);
reset role;
select is(current_setting('t.own'), '1', 'alice sees the Acme deployment');
select is(current_setting('t.foreign'), '0', 'alice sees no Globex config_deployments');
select is(current_setting('t.ins'), '42501', 'alice cannot insert a Globex deployment');

-- ---------------------------------------------------------------------------
-- 3  keys: derived on insert, invokers unique per workflow (9; invokers, shared views, inflow connections)
-- ---------------------------------------------------------------------------
insert into public.invokers (workspace_id, workflow_id, kind) values (:'ws_a', :'wfc', 'manual'), (:'ws_a', :'wfc', 'manual'), (:'ws_a', :'wfc', 'webhook');
select is((select array_agg(key order by key) from public.invokers where workflow_id = :'wfc'), array['manual', 'manual-2', 'webhook'],
  'invoker keys are derived from the kind and made unique per workflow (-2 on collision)');
insert into public.invokers (workspace_id, workflow_id, kind) values (:'ws_a', :'wfc2', 'manual');
select is((select key from public.invokers where workflow_id = :'wfc2'), 'manual', 'the same workflow shape gets the same key in another workflow (not insert-order dependent)');
select is(pg_temp.sqlstate_of(format($$insert into public.invokers (workspace_id, workflow_id, kind, key) values (%L, %L, 'manual', 'manual')$$, :'ws_a', :'wfc')), '23505',
  'an explicit duplicate invoker key is refused');
select is(pg_temp.sqlstate_of(format($$insert into public.invokers (workspace_id, workflow_id, kind, key) values (%L, %L, 'manual', 'manual')$$, :'globex', :'wfg')), 'ok',
  'the same invoker key is allowed in another workspace');
insert into public.table_views (workspace_id, table_id, name, scope) values (:'ws_a', :'tbl', 'Open Items!', 'shared');
insert into public.table_views (workspace_id, table_id, name, scope, owner_id) values (:'ws_a', :'tbl', 'Mine', 'personal', :'alice');
select is((select key from public.table_views where name = 'Open Items!'), 'open-items', 'a shared view key is the slug of its name');
select is((select key from public.table_views where name = 'Mine'), null, 'a personal view has no key');

-- keys: suffix numbering is the highest suffix + 1, exact for many same-name inserts and next to an explicit suffixed key
insert into public.inflow_connections (workspace_id, connector_key, name) select :'ws_a', 'csv', 'Dup' from generate_series(1, 12);
select is((select array_agg(key order by (case when key = 'dup' then 1 else substring(key from '-([0-9]+)$')::int end)) from public.inflow_connections where key like 'dup%'),
  array['dup', 'dup-2', 'dup-3', 'dup-4', 'dup-5', 'dup-6', 'dup-7', 'dup-8', 'dup-9', 'dup-10', 'dup-11', 'dup-12'], '12 same-name inserts are dup, dup-2 ... dup-12');
insert into public.inflow_connections (workspace_id, connector_key, name, key) values (:'ws_a', 'csv', 'x', 'foo-2');
insert into public.inflow_connections (workspace_id, connector_key, name) values (:'ws_a', 'csv', 'Foo'), (:'ws_a', 'csv', 'Foo');
select is((select array_agg(key order by key) from public.inflow_connections where key like 'foo%'), array['foo', 'foo-2', 'foo-3'], 'an explicit foo-2 is skipped: the next derived keys are foo, foo-3');

-- ---------------------------------------------------------------------------
-- 4  data_role, row key column and config_mode checks (8)
-- ---------------------------------------------------------------------------
select is(pg_temp.sqlstate_of(format($$update public.data_tables set data_role = 'other' where id = %L$$, :'tbl')), '23514', 'data_role rejects ''other''');
select is((select data_role from public.data_tables where id = :'tbl'), 'operational', 'data_role defaults to operational');
select is(pg_temp.sqlstate_of(format($$update public.data_tables set data_role = 'config', row_key_column_id = %L where id = %L$$, :'col', :'tbl')), 'ok', 'data_role config with a row key column is accepted');
select is(pg_temp.sqlstate_of(format($$update public.workspaces set config_mode = 'sealed' where id = %L$$, :'ws_a')), '23514', 'config_mode rejects ''sealed''');
select is((select config_mode from public.workspaces where id = :'ws_a'), 'open', 'config_mode defaults to open');
select is(pg_temp.sqlstate_of(format($$set constraints all immediate; update public.data_tables set row_key_column_id = %L where id = %L$$, :'col2', :'tbl')), '23503',
  'a row key column of another table is refused');
select is(pg_temp.sqlstate_of(format($$set constraints all immediate; update public.data_tables set row_key_column_id = null where id = %L$$, :'tbl')), '23514',
  'a config table must keep a row key column');
set constraints all deferred;
select is(pg_temp.sqlstate_of(format($$set constraints all immediate; update public.data_tables set data_role = 'operational', row_key_column_id = null where id = %L$$, :'tbl')), 'ok',
  'an operational table needs no row key column');
set constraints all deferred;

-- ---------------------------------------------------------------------------
-- 5  named secret, linked (not copied) to a connector and an inflow connection, resolved through the named entry (19)
-- ---------------------------------------------------------------------------
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  insert into public.connectors (workspace_id, id, key, name, base_url) values (%L, %L, 'cac_probe', 'CAC probe', 'https://v.test');
  -- explicit key: derived keys take an advisory lock that this file's own open transaction already holds
  insert into public.inflow_connections (workspace_id, id, connector_key, name, key) values (%L, %L, 'csv', 'CAC probe', 'cac_probe');
  select private.set_named_secret(%L, 'CAC_PROBE_KEY', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('named-value'), %L); commit; select 'ok'$q$,
  :'ws_a', :'conn', :'ws_a', :'icon', :'ws_a', :'alice')), 'ok', 'wb_service sets a named secret');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select pg_temp.pt((private.named_secret_value(%L, 'CAC_PROBE_KEY')).ciphertext)$q$, :'ws_a')), 'named-value', 'the named secret reads back through named_secret_value');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.link_connector_secret(%L, %L, 'CAC_PROBE_KEY'); commit; select 'ok'$q$, :'ws_a', :'conn')), 'ok',
  'link_connector_secret links the connector by name (no value passed)');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select pg_temp.pt((private.connector_secret_value(%L, %L)).ciphertext)$q$, :'ws_a', :'conn')), 'named-value',
  'the connector secret resolves to the named value through the existing reader');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.link_inflow_secret(%L, %L, 'CAC_PROBE_KEY'); commit; select 'ok'$q$, :'ws_a', :'icon')), 'ok',
  'link_inflow_secret links the inflow connection by name');
select is((select secret_id is not null and secret_name = 'CAC_PROBE_KEY' from public.inflow_connections where id = :'icon'), true, 'the inflow connection records the name it is linked to');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.inflow_secret_link(%L, %L)$q$, :'ws_a', :'icon')), 'CAC_PROBE_KEY', 'inflow_secret_link tells the server which named secret to open');
select is((select secret_name from public.connectors where id = :'conn'), 'CAC_PROBE_KEY', 'the connector records the name it is linked to');
-- rotation: set_named_secret changes what every link resolves to
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.set_named_secret(%L, 'CAC_PROBE_KEY', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('rotated-value'), %L); commit; select 'ok'$q$, :'ws_a', :'alice')), 'ok',
  'the named secret is rotated');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select pg_temp.pt((private.connector_secret_value(%L, %L)).ciphertext)$q$, :'ws_a', :'conn')), 'rotated-value',
  'set_named_secret after link changes what the connector resolves to');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select pg_temp.pt((private.named_secret_value(%L, (select c.secret_name from public.inflow_connections c where c.id = %L))).ciphertext)$q$, :'ws_a', :'icon')), 'rotated-value',
  'set_named_secret after link changes what the inflow connection resolves to');
-- a direct write ends the link
select pg_temp.admin(format($q$update public.inflow_connections set secret_id = gen_random_uuid() where id = %L; select 'ok'$q$, :'icon'));
select is((select secret_name from public.inflow_connections where id = :'icon'), null, 'a direct write of the inflow secret ends the link');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.set_connector_secret(%L, %L, gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('own-value')); commit; select 'ok'$q$, :'ws_a', :'conn')), 'ok', 'a connector gets its own sealed value');
select is((select secret_name from public.connectors where id = :'conn'), null, 'set_connector_secret ends the link');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select pg_temp.sqlstate_of($in$select private.link_connector_secret(%L, %L, 'NOT_A_NAME')$in$)$q$, :'ws_a', :'conn')), 'PT404',
  'linking a name that was never set is refused');
-- another workspace's claims cannot reach the acme names or connectors
select is(pg_temp.remote(pg_temp.worker(:'globex') || format($q$
  select pg_temp.sqlstate_of($in$select private.link_connector_secret(%L, %L, 'CAC_PROBE_KEY')$in$)$q$, :'ws_a', :'conn')), 'PT404',
  'workspace B claims cannot link a workspace A connector');
select is(pg_temp.remote(pg_temp.worker(:'globex') || format($q$
  select pg_temp.sqlstate_of($in$select private.set_named_secret(%L, 'CAC_OTHER', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('x'), null)$in$)$q$, :'ws_a')), 'PT404',
  'workspace B claims cannot set a workspace A named secret');
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select pg_temp.sqlstate_of($in$select private.set_named_secret(%L, 'cac_lower', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('x'), null)$in$)$q$, :'ws_a')), '22023',
  'set_named_secret refuses a lower-case name');
select throws_ok(format($$insert into public.config_secret_names (workspace_id, name, secret_id) values (%L, 'cac_lower', gen_random_uuid())$$, :'ws_a'), '23514', null,
  'config_secret_names refuses a lower-case name at the table');
select is(pg_temp.remote(pg_temp.worker(:'globex') || format($q$
  select pg_temp.sqlstate_of($in$select private.named_secret_value(%L, 'CAC_PROBE_KEY')$in$)$q$, :'ws_a')), 'PT404',
  'workspace B claims cannot read a workspace A named secret');
select is(pg_temp.sqlstate_of(format($$select private.set_named_secret(%L, 'CAC_PROBE_KEY', gen_random_uuid(), 1, '\x000000000000000000000001', '\x00112233445566778899aabbccddeeff00', null)$$, :'ws_a')), 'PT404',
  'a session that is not a wb_service login cannot set a named secret');
select ok(not has_column_privilege('wb_app', 'public.config_secret_names', 'secret_id', 'select')
      and has_column_privilege('wb_app', 'public.config_secret_names', 'name', 'select')
      and has_column_privilege('wb_app', 'public.config_secret_names', 'updated_at', 'select')
      and not has_table_privilege('wb_app', 'public.config_secret_names', 'insert'),
  'wb_app reads the names and times of config_secret_names but not secret_id, and cannot write it');
select ok(has_function_privilege('wb_app', 'private.set_named_secret(uuid,text,uuid,int,bytea,bytea,uuid)', 'execute')
      and has_function_privilege('wb_app', 'private.link_connector_secret(uuid,uuid,text)', 'execute')
      and has_function_privilege('wb_app', 'private.link_inflow_secret(uuid,uuid,text)', 'execute')
      and not has_function_privilege('anon', 'private.set_named_secret(uuid,text,uuid,int,bytea,bytea,uuid)', 'execute')
      and not has_function_privilege('authenticated', 'private.link_connector_secret(uuid,uuid,text)', 'execute'),
  'wb_app can execute the named-secret functions; anon and authenticated cannot');

-- cleanup of the committed probes
select pg_temp.admin(format($q$delete from public.connectors where workspace_id = %L and id = %L;
  delete from public.inflow_connections where workspace_id = %L and id = %L;
  delete from public.config_secret_names where workspace_id = %L and name = 'CAC_PROBE_KEY';
  delete from private.secrets where name = 'named:' || %L || ':CAC_PROBE_KEY' or name = 'inflow:' || %L || ':co' || 'nn:' || %L;
  delete from private.workspace_keys k where k.kek_name = 'probe:v1' and not exists (select 1 from private.secrets s where s.workspace_id = k.workspace_id);
  select 'ok'$q$, :'ws_a', :'conn', :'ws_a', :'icon', :'ws_a', :'ws_a', :'ws_a', :'icon'));

select * from finish();
rollback;
