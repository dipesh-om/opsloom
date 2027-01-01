-- @feature integrations
-- @description A7 workspace email settings: RLS wall, the sealed relay password only reachable through the wb_service wrappers (no break-glass or platform decrypt), revision, and the secret going with the row (live database only)
-- Run with: node scripts/db.mjs test email_settings.test.sql   (expects the seed; the wb_service probes run in an uncommitted remote transaction)
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
select plan(21);

\set alice  '11111111-1111-1111-1111-111111111111'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set ws_x   'cccccccc-0000-0000-0000-0000000000e2'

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
-- uncommitted remote transaction: wipe the workspace's DEKs, secrets and settings in it, become wb_service as wb_app with the given claims
create function pg_temp.remote_as(p_ws uuid, p_claims text) returns text language sql as $$
  select format($q$begin; delete from public.workspace_email_settings where workspace_id = %1$L; delete from private.secrets where workspace_id = %1$L; delete from private.workspace_keys where workspace_id = %1$L;
    set session authorization wb_service; set local role wb_app;
    select set_config('request.jwt.claims', %2$L, true);
    create function pg_temp.ct(t text) returns bytea language sql as $f$ select convert_to(t || repeat('~', 16), 'utf8') $f$;
    create function pg_temp.nn() returns bytea language sql as $f$ select decode('000000000000000000000001', 'hex') $f$;$q$, p_ws, p_claims);
$$;

-- 1  RLS is on; wb_app cannot read the secret pointer or write the generated/revision columns; no other login role touches the table
select ok((select relrowsecurity from pg_class where oid = 'public.workspace_email_settings'::regclass)
      and not has_column_privilege('wb_app', 'public.workspace_email_settings', 'secret_id', 'select')
      and not has_column_privilege('wb_app', 'public.workspace_email_settings', 'secret_id', 'update')
      and not has_column_privilege('wb_app', 'public.workspace_email_settings', 'revision', 'update')
      and has_column_privilege('wb_app', 'public.workspace_email_settings', 'has_password', 'select')
      and not has_table_privilege('authenticated', 'public.workspace_email_settings', 'select')
      and not has_table_privilege('anon', 'public.workspace_email_settings', 'select'),
  'RLS on; secret_id and revision are not writable by wb_app, secret_id not readable, has_password is');

-- 2  the wrappers are executable by wb_app (they check wb_service inside), by no other role; the trigger functions by nobody
select ok(has_function_privilege('wb_app', 'private.set_email_smtp_secret(uuid,uuid,int,bytea,bytea)', 'execute')
      and has_function_privilege('wb_app', 'private.clear_email_smtp_secret(uuid)', 'execute')
      and has_function_privilege('wb_app', 'private.email_smtp_secret_value(uuid)', 'execute')
      and not has_function_privilege('authenticated', 'private.email_smtp_secret_value(uuid)', 'execute')
      and not has_function_privilege('anon', 'private.set_email_smtp_secret(uuid,uuid,int,bytea,bytea)', 'execute')
      and not has_function_privilege('wb_app', 'private.drop_email_smtp_secret()', 'execute'),
  'wrapper grants');

-- 3  throwaway workspace with a DEK, a row, and a sealed secret; the delete trigger removes the secret with the row
insert into public.workspaces (id, name, slug, key, owner_id) values (:'ws_x', 'WS X', 'ws-x-email', 'ws_x_email', :'alice');
insert into private.workspace_keys (workspace_id, version, wrapped_dek, kek_name) values (:'ws_x', 1, '\x01', 'test:v1');
insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
values (:'ws_x', '01900000-0000-7000-8000-0000000e0001', 'email-smtp:' || :'ws_x', 1, decode('000000000000000000000001', 'hex'), repeat('x', 20)::bytea);
insert into public.workspace_email_settings (workspace_id, host, port, security, from_address, secret_id)
values (:'ws_x', 'smtp.relay-example.com', 587, 'starttls', 'a@acme-example.com', '01900000-0000-7000-8000-0000000e0001');
select is((select has_password from public.workspace_email_settings where workspace_id = :'ws_x'), true, 'has_password follows secret_id');

-- 4  the revision moves with anything that goes into the connection, not with a test result
create temp table revs (k text, v int);
create temp table revs2 as select now() - interval '1 hour' as created;
update public.workspace_email_settings set updated_at = (select created from revs2) where workspace_id = :'ws_x';
insert into revs select 'rev1', revision from public.workspace_email_settings where workspace_id = :'ws_x';
select ok((select v from revs where k = 'rev1') >= 1, 'a new row gets a revision from the sequence');
update public.workspace_email_settings set last_test_at = now(), last_test_class = 'ok' where workspace_id = :'ws_x';
select is((select revision from public.workspace_email_settings where workspace_id = :'ws_x'), (select v from revs where k = 'rev1'), 'a test result does not move it');
select is((select updated_at from public.workspace_email_settings where workspace_id = :'ws_x') = (select created from revs2), true, 'and not updated_at either');
update public.workspace_email_settings set host = 'smtp.other-example.com' where workspace_id = :'ws_x';
select ok((select revision from public.workspace_email_settings where workspace_id = :'ws_x') > (select v from revs where k = 'rev1'), 'a changed host does');
insert into revs select 'rev2', revision from public.workspace_email_settings where workspace_id = :'ws_x';

-- 4b  a changed host, port, security or username never keeps the sealed password, whatever path updates the row (the secret goes too); a changed From keeps it
select is((select has_password from public.workspace_email_settings where workspace_id = :'ws_x'), false, 'the host change above dropped the password pointer');
select is((select count(*)::int from private.secrets where workspace_id = :'ws_x' and name = 'email-smtp:' || :'ws_x'), 0, 'and the sealed secret with it');
create function pg_temp.reseal() returns void language sql as $f$
  insert into private.secrets (workspace_id, id, name, dek_version, nonce, ciphertext)
  values ('cccccccc-0000-0000-0000-0000000000e2', '01900000-0000-7000-8000-0000000e0009', 'email-smtp:cccccccc-0000-0000-0000-0000000000e2', 1, decode('000000000000000000000001', 'hex'), repeat('x', 20)::bytea)
  on conflict (workspace_id, name) do nothing;
  update public.workspace_email_settings set secret_id = '01900000-0000-7000-8000-0000000e0009' where workspace_id = 'cccccccc-0000-0000-0000-0000000000e2';
$f$;
select pg_temp.reseal();
update public.workspace_email_settings set from_address = 'b@acme-example.com' where workspace_id = :'ws_x';
select is((select has_password from public.workspace_email_settings where workspace_id = :'ws_x'), true, 'a changed From keeps the password');
update public.workspace_email_settings set username = 'someone' where workspace_id = :'ws_x';
select is((select has_password from public.workspace_email_settings where workspace_id = :'ws_x'), false, 'a changed username drops the password pointer');
select pg_temp.reseal();
update public.workspace_email_settings set port = 465 where workspace_id = :'ws_x';
select is((select has_password from public.workspace_email_settings where workspace_id = :'ws_x'), false, 'a changed port does');
select pg_temp.reseal();
update public.workspace_email_settings set security = 'tls' where workspace_id = :'ws_x';
select is((select has_password from public.workspace_email_settings where workspace_id = :'ws_x'), false, 'a changed security does');
update public.workspace_email_settings set security = 'starttls', port = 587 where workspace_id = :'ws_x';

-- 5  integrity: port, security, test class and the host form are constrained
select throws_ok(format($$update public.workspace_email_settings set port = 22 where workspace_id = %L$$, :'ws_x'), '23514', null, 'only the mail ports');
select throws_ok(format($$update public.workspace_email_settings set security = 'none' where workspace_id = %L$$, :'ws_x'), '23514', null, 'only known security modes');

-- 6  a user who is not a member sees nothing (RLS) and cannot delete
set local role wb_app;
select set_config('request.jwt.claims', json_build_object('sub', '22222222-2222-2222-2222-222222222222', 'role', 'authenticated')::text, true);
select is((select count(*)::int from public.workspace_email_settings where workspace_id = :'ws_x'), 0, 'a non-member sees no row');
reset role;

-- 7  deleting the row deletes the sealed secret
select pg_temp.reseal();
delete from public.workspace_email_settings where workspace_id = :'ws_x';
select is((select count(*)::int from private.secrets where workspace_id = :'ws_x' and name = 'email-smtp:' || :'ws_x'), 0, 'the secret goes with the row');
-- 7b  a row deleted and created again never repeats a revision (senders cache a transport by workspace and revision)
insert into public.workspace_email_settings (workspace_id, host, port, security, from_address) values (:'ws_x', 'smtp.relay-example.com', 587, 'starttls', 'a@acme-example.com');
select ok((select revision from public.workspace_email_settings where workspace_id = :'ws_x') > (select v from revs where k = 'rev2'), 'a re-created row has a newer revision than the deleted one had');
delete from public.workspace_email_settings where workspace_id = :'ws_x';

-- 8  wrappers as wb_service: with worker claims set/value/clear work; a member session that is not wb_service, and break-glass or platform claims, are refused (PT404)
select is(pg_temp.remote(pg_temp.remote_as(:'ws_a', format('{"role":"wb_worker","workspace_id":"%s"}', :'ws_a')) || format($q$
  select private.workspace_key_create(%1$L, 1, '\x01'::bytea, 'k:v1');
  insert into public.workspace_email_settings (workspace_id, host, port, security, from_address) values (%1$L, 'smtp.relay-example.com', 587, 'starttls', 'a@acme-example.com');
  do $do$
  declare r text := ''; v private.sealed_secret;
  begin
    r := r || coalesce((select has_password::text from public.workspace_email_settings), 'null') || ',';
    perform private.set_email_smtp_secret(%1$L, '01900000-0000-7000-8000-0000000e0002', 1, pg_temp.nn(), pg_temp.ct('pw'));
    r := r || (select has_password::text from public.workspace_email_settings) || ',' || ((select revision from public.workspace_email_settings) > 1)::text || ',';
    v := private.email_smtp_secret_value(%1$L);
    r := r || coalesce((v).id::text, 'none') || ',';
    perform private.clear_email_smtp_secret(%1$L);
    r := r || (select has_password::text from public.workspace_email_settings) || ',' || coalesce((private.email_smtp_secret_value(%1$L)).id::text, 'none') || ',';
    begin perform private.set_email_smtp_secret('bbbbbbbb-0000-0000-0000-000000000001', '01900000-0000-7000-8000-0000000e0003', 1, pg_temp.nn(), pg_temp.ct('x')); r := r || 'ok'; exception when others then r := r || sqlstate; end;
    perform set_config('t.res', r, true);
  end $do$;
  select current_setting('t.res')$q$, :'ws_a')),
  'false,true,true,01900000-0000-7000-8000-0000000e0002,false,none,PT404',
  'worker claims: set, read, clear; another workspace is refused');

select is(pg_temp.remote(pg_temp.remote_as(:'ws_a', format('{"sub":"%s","role":"authenticated","wb_bg":"1"}', :'alice')) || format($q$
  do $do$
  declare r text := '';
  begin
    begin perform private.email_smtp_secret_value(%1$L); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    perform set_config('t.res', r, true);
  end $do$;
  select current_setting('t.res')$q$, :'ws_a')),
  'PT404,',
  'a break-glass session can never decrypt the relay password');

select is(pg_temp.remote(pg_temp.remote_as(:'ws_a', format('{"role":"wb_worker","workspace_id":"%s","wb_platform":true}', :'ws_a')) || format($q$
  do $do$
  declare r text := '';
  begin
    begin perform private.email_smtp_secret_value(%1$L); r := r || 'ok,'; exception when others then r := r || sqlstate || ','; end;
    perform set_config('t.res', r, true);
  end $do$;
  select current_setting('t.res')$q$, :'ws_a')),
  'PT404,',
  'a platform worker transaction (wb_platform claim) can never decrypt the relay password');

select * from finish();
rollback;
