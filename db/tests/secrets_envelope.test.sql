-- @feature integrations
-- @description 0024 envelope encryption: private.workspace_keys and private.secrets (ciphertext only), key helpers, DEK rotation helpers, tenant wall, workspace key shredding (live database only)
-- Run with: node scripts/db.mjs test secrets_envelope.test.sql   (expects the seed; the wb_service probes run in an uncommitted remote transaction)
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
select plan(15);

\set alice  '11111111-1111-1111-1111-111111111111'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set ws_x   'cccccccc-0000-0000-0000-0000000000e1'

create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;
create function pg_temp.remote(p_sql text) returns text language sql as $$
  select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_test_admin password=wb_test_local', coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    p_sql) as t(r text);
$$;
-- The remote transaction is never committed. Prelude: wipe the workspace's DEKs and secrets inside it (a database where the
-- integration specs ran holds committed ones), become wb_service with worker claims for the workspace as wb_app, and
-- define the helpers that build sealed values.
create function pg_temp.worker(p_ws uuid) returns text language sql as $$
  select format($q$begin; delete from private.secrets where workspace_id = %1$L; delete from private.workspace_keys where workspace_id = %1$L;
    set session authorization wb_service; set local role wb_app;
    select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%1$s"}', true);
    create function pg_temp.ct(t text) returns bytea language sql as $f$ select convert_to(t || repeat('~', 16), 'utf8') $f$;
    create function pg_temp.nn() returns bytea language sql as $f$ select decode('000000000000000000000001', 'hex') $f$;$q$, p_ws);
$$;

-- 1  the tables exist, have RLS on, and nobody but the definer functions can touch them
select ok((select relrowsecurity from pg_class where oid = 'private.secrets'::regclass)
      and (select relrowsecurity from pg_class where oid = 'private.workspace_keys'::regclass)
      and not has_table_privilege('wb_app', 'private.secrets', 'select')
      and not has_table_privilege('wb_app', 'private.workspace_keys', 'select')
      and not has_table_privilege('authenticated', 'private.secrets', 'select')
      and not has_table_privilege('service_role', 'private.secrets', 'select')
      and not has_table_privilege('anon', 'private.workspace_keys', 'select')
      and not has_table_privilege('wb_ddl', 'private.secrets', 'select'),
  'RLS is on and no login role can select either table');

-- 2  a direct read or write as wb_app is refused
set local role wb_app;
select set_config('t.r1', pg_temp.sqlstate_of('select ciphertext from private.secrets'), true);
select set_config('t.r2', pg_temp.sqlstate_of('select wrapped_dek from private.workspace_keys'), true);
select set_config('t.r3', pg_temp.sqlstate_of(format($$insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values (%L, 9, '\x01', 'x')$$, :'ws_a')), true);
reset role;
select is(current_setting('t.r1') || ',' || current_setting('t.r2') || ',' || current_setting('t.r3'), '42501,42501,42501', 'wb_app cannot read or write the tables directly');

-- 3  the key helpers and the rotation helpers are wb_app-only; the internal helpers are granted to nobody
select ok(has_function_privilege('wb_app', 'private.workspace_key_get(uuid,int)', 'execute')
      and has_function_privilege('wb_app', 'private.workspace_key_create(uuid,int,bytea,text)', 'execute')
      and has_function_privilege('wb_app', 'private.secrets_below_version(uuid,int,uuid,int)', 'execute')
      and not has_function_privilege('authenticated', 'private.workspace_key_get(uuid,int)', 'execute')
      and not has_function_privilege('service_role', 'private.workspace_key_get(uuid,int)', 'execute')
      and not has_function_privilege('anon', 'private.secret_reencrypt(uuid,uuid,int,int,bytea,bytea)', 'execute')
      and not has_function_privilege('wb_app', 'private.secret_store(uuid,text,uuid,int,bytea,bytea)', 'execute')
      and not has_function_privilege('wb_app', 'private.secret_fetch(uuid,text,uuid)', 'execute')
      and not has_function_privilege('wb_app', 'private.secret_remove(uuid,text)', 'execute'),
  'helpers are executable by wb_app only, the internal store/fetch/remove by nobody');

-- 4  integrity constraints (as postgres, rolled back; on a throwaway workspace, because the remote cases below must not wait on these uncommitted rows)
insert into public.workspaces (id, name, slug, key, owner_id) values (:'ws_x', 'WS X', 'ws-x-secrets', 'ws_x_secrets', :'alice');
insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values (:'ws_x', 1, '\x01', 'test:v1');
select throws_ok(format($$insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
  values (%L, gen_random_uuid(), 'n1', 1, '\x0000', repeat('x', 20)::bytea)$$, :'ws_x'), '23514', null, 'a nonce must be 12 bytes');
select throws_ok(format($$insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
  values (%L, gen_random_uuid(), 'n1', 1, decode('000000000000000000000001', 'hex'), '\x0102')$$, :'ws_x'), '23514', null, 'a ciphertext must hold at least the 16-byte tag');
select throws_ok(format($$insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
  values (%L, gen_random_uuid(), 'n1', 7, decode('000000000000000000000001', 'hex'), repeat('x', 20)::bytea)$$, :'ws_x'), '23503', null, 'a secret needs an existing DEK version of its workspace');
insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
values (:'ws_x', gen_random_uuid(), 'dup', 1, decode('000000000000000000000001', 'hex'), repeat('x', 20)::bytea);
select throws_ok(format($$insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
  values (%L, gen_random_uuid(), 'dup', 1, decode('000000000000000000000001', 'hex'), repeat('y', 20)::bytea)$$, :'ws_x'), '23505', null, 'one secret per (workspace, name)');

-- 5  a member session that is not a wb_service login gets PT404 from every key helper
set local role wb_app;
select set_config('request.jwt.claims', json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
select set_config('t.k', pg_temp.sqlstate_of(format($$select private.workspace_key_get(%L)$$, :'ws_a')) || ','
  || pg_temp.sqlstate_of(format($$select private.workspace_key_create(%L, 5, '\x01', 'x')$$, :'ws_a')) || ','
  || pg_temp.sqlstate_of(format($$select * from private.secrets_below_version(%L, 9, null, 10)$$, :'ws_a')) || ','
  || pg_temp.sqlstate_of(format($$select private.secret_reencrypt(%L, gen_random_uuid(), 1, 2, '\x00', '\x00')$$, :'ws_a')), true);
reset role;
select is(current_setting('t.k'), 'PT404,PT404,PT404,PT404', 'a member session that is not wb_service cannot use the key or rotation helpers');

-- 6  key helpers as wb_service: create, adopt-the-stored-row, version gap, rewrap, active/get/list
select is(pg_temp.remote(pg_temp.worker(:'globex') || format($q$
  do $do$
  declare r text := ''; k private.workspace_key;
  begin
    k := private.workspace_key_get(%1$L);
    r := r || coalesce(k.version::text, 'null') || ',';
    k := private.workspace_key_create(%1$L, 1, '\x0a'::bytea, 'kek:a');
    r := r || k.version || ',';
    k := private.workspace_key_create(%1$L, 1, '\x0b'::bytea, 'kek:b');
    r := r || encode(k.wrapped_dek, 'hex') || ',' || k.kek_name || ',';
    begin perform private.workspace_key_create(%1$L, 3, '\x01'::bytea, 'kek:a'); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.workspace_key_create(%1$L, 2, null, 'kek:a'); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    perform private.workspace_key_create(%1$L, 2, '\x0c'::bytea, 'kek:a');
    r := r || (private.workspace_key_get(%1$L)).version || ',' || (private.workspace_key_get(%1$L, 1)).version || ',';
    perform private.workspace_key_rewrap(%1$L, 1, '\x0d'::bytea, 'kek:c');
    r := r || (private.workspace_key_get(%1$L, 1)).kek_name || ',' || (select count(*) from private.workspace_key_list(%1$L)) || ',';
    begin perform private.workspace_key_rewrap(%1$L, 9, '\x0d'::bytea, 'kek:c'); r := r || 'ok'; exception when others then r := r || sqlstate; end;
    perform set_config('t.res', r, true);
  end $do$;
  select current_setting('t.res')$q$, :'globex')),
  'null,1,0a,kek:a,22023,22023,2,1,kek:c,2,PT404',
  'key helpers: none reads null, create is idempotent per version (the stored row wins), a gap or a missing value is 22023, active is the highest, rewrap changes only the wrapping');

-- 7  rotation helpers as wb_service: below-version scan (cursor), re-encrypt guarded by the old version, retire only unused versions
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.workspace_key_create(%1$L, 1, '\x01'::bytea, 'k:v1');
  select private.inflow_secret_put(%1$L, 'a', '01900000-0000-7000-8000-0000000f0001', 1, pg_temp.nn(), pg_temp.ct('A'));
  select private.inflow_secret_put(%1$L, 'b', '01900000-0000-7000-8000-0000000f0002', 1, pg_temp.nn(), pg_temp.ct('B'));
  select private.workspace_key_create(%1$L, 2, '\x02'::bytea, 'k:v2');
  do $do$
  declare r text := ''; n int; first_id uuid;
  begin
    select count(*), (array_agg(t.id))[1] into n, first_id from private.secrets_below_version(%1$L, 2, null, 1) t;
    r := r || n || ',';
    select count(*) into n from private.secrets_below_version(%1$L, 2, first_id, 10);
    r := r || n || ',';
    r := r || private.secret_reencrypt(%1$L, first_id, 1, 2, pg_temp.nn(), pg_temp.ct('A2')) || ',';
    r := r || private.secret_reencrypt(%1$L, first_id, 1, 2, pg_temp.nn(), pg_temp.ct('A3')) || ',';
    r := r || coalesce((select string_agg(v::text, '+') from private.workspace_keys_retire_unused(%1$L, 3) v), 'none') || ',';
    perform private.secret_reencrypt(%1$L, '01900000-0000-7000-8000-0000000f0002', 1, 2, pg_temp.nn(), pg_temp.ct('B2'));
    r := r || (select string_agg(v::text, '+') from private.workspace_keys_retire_unused(%1$L, 3) v) || ',';
    r := r || (private.workspace_key_get(%1$L)).version;
    perform set_config('t.res', r, true);
  end $do$;
  select current_setting('t.res')$q$, :'ws_a')),
  '1,1,true,false,none,1,2',
  'rotation helpers: the scan pages by id, a re-encrypt applies once (the old version must still match), a DEK in use is never retired, an unused one is');

-- 8  the tenant wall: a Globex worker gets PT404 from every helper on Acme, and the Acme ciphertext never reaches it
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.workspace_key_create(%1$L, 1, '\x01'::bytea, 'k:v1');
  select private.inflow_secret_put(%1$L, 'wall', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('acme-only'));
  select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%2$s"}', true);
  do $do$
  declare r text := ''; leaked int := 0;
  begin
    begin perform private.workspace_key_get(%1$L); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform * from private.workspace_key_list(%1$L); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.workspace_key_create(%1$L, 2, '\x01'::bytea, 'x'); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.workspace_key_rewrap(%1$L, 1, '\x01'::bytea, 'x'); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform * from private.secrets_below_version(%1$L, 9, null, 10); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.secret_reencrypt(%1$L, gen_random_uuid(), 1, 1, pg_temp.nn(), pg_temp.ct('x')); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.workspace_keys_retire_unused(%1$L, 9); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.inflow_secret_get(%1$L, 'wall'); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.inflow_secret_put(%1$L, 'wall', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('stolen')); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    begin perform private.inflow_secret_delete(%1$L, 'wall'); r := r || 'ok'; exception when others then r := r || sqlstate; end;
    perform set_config('t.res', r, true);
  end $do$;
  select current_setting('t.res')$q$, :'ws_a', :'globex')),
  'PT404,PT404,PT404,PT404,PT404,PT404,PT404,42501,42501,42501',
  'a non-member worker can neither read nor write the ciphertext, the keys or the rotation state of another workspace');

-- 9  key shredding in the live database (backups stay readable with the KEK until they expire): deleting a workspace deletes its DEKs and secrets
insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
values (:'ws_x', gen_random_uuid(), 'shred', 1, decode('000000000000000000000001', 'hex'), repeat('x', 20)::bytea);
delete from public.workspaces where id = :'ws_x';
select is((select count(*) from private.workspace_keys where workspace_id = :'ws_x') + (select count(*) from private.secrets where workspace_id = :'ws_x'), 0::bigint,
  'deleting a workspace deletes its DEK rows and ciphertext (live database)');

-- 10  the getter types: NULL fields, never a row of garbage, when there is no secret
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.workspace_key_create(%1$L, 1, '\x01'::bytea, 'k:v1');
  select concat_ws(',', (g).id is null, (g).dek_version is null, (g).nonce is null, (g).ciphertext is null)
    from (select private.inflow_secret_get(%1$L, 'nothing') as g) q$q$, :'ws_a')),
  't,t,t,t', 'an absent secret reads as all-NULL fields');

-- 11  the old Vault wrapper signatures are gone (a caller cannot send plaintext any more)
select is((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'private'
              and p.oid::regprocedure::text in ('private.set_connector_secret(uuid,uuid,text)', 'private.inflow_secret_put(uuid,text,text)',
                  'private.payment_webhook_secret_put(uuid,uuid,text,text,timestamp with time zone)', 'private.payment_client_prev_secret_put(uuid,uuid,text,timestamp with time zone)')), 0::bigint,
  'the plaintext wrapper signatures no longer exist');

-- 12  a retired DEK version cannot seal a new secret (a stale process); the live one still can
select is(pg_temp.remote(pg_temp.worker(:'ws_a') || format($q$
  select private.workspace_key_create(%1$L, 1, '\x01'::bytea, 'k:v1');
  select private.workspace_key_create(%1$L, 2, '\x01'::bytea, 'k:v1');
  select private.workspace_keys_retire_unused(%1$L, 2);
  do $do$
  declare r text := '';
  begin
    begin perform private.inflow_secret_put(%1$L, 'stale', gen_random_uuid(), 1, pg_temp.nn(), pg_temp.ct('x')); r := r || 'ok,'; exception when others then r := r || sqlstate || ':' || sqlerrm || ','; end;
    begin perform private.inflow_secret_put(%1$L, 'fresh', gen_random_uuid(), 2, pg_temp.nn(), pg_temp.ct('x')); r := r || 'ok'; exception when others then r := r || sqlstate; end;
    perform set_config('t.res', r, true);
  end $do$;
  select current_setting('t.res')$q$, :'ws_a')),
  '22023:dek_version_retired,ok', 'sealing under a retired DEK version is refused');

select * from finish();
rollback;
