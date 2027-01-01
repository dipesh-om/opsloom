-- @feature security
-- @description FF4 per-client API keys: tenant wall, no hash or signing-secret read for wb_app, definer-only pre-tenant lookup, revoke immutability, signing-secret rules, check constraints
-- Run with: node scripts/db.mjs test api_keys.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;
select plan(47);

\set alice  '11111111-1111-1111-1111-111111111111'
\set carol  '33333333-3333-3333-3333-333333333333'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set k_a    '01900000-0000-7000-8000-0000000fa001'
\set k_b    '01900000-0000-7000-8000-0000000fa002'
\set k_new  '01900000-0000-7000-8000-0000000fa003'
\set k_sig  '01900000-0000-7000-8000-0000000fa00a'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
-- wb_app has no usage on the extensions schema (pgTAP): values are captured under the role with set_config and asserted after
-- `reset role`; errors become their SQLSTATE here.
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

create function pg_temp.denied(p_sql text) returns text language sql as $$
  select (pg_temp.sqlstate_of(p_sql) like '42501:%')::text
$$;

-- fixtures as the table owner: one key per workspace (hash = 32 bytes, never a real secret)
insert into public.api_keys (workspace_id, id, name, key_prefix, key_hash, scopes, expires_at, created_by)
values (:'ws_a', :'k_a', 'LeadSquared', 'aaaaaaaaaa', decode(repeat('ab', 32), 'hex'), array['leads:write'], now() + interval '30 days', :'alice'),
       (:'globex', :'k_b', 'Partner',     'bbbbbbbbbb', decode(repeat('cd', 32), 'hex'), array['rows:read'],   now() + interval '30 days', null);

-- 1-3 tenant wall
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.a1', (select coalesce(string_agg(id::text, ','), '') from public.api_keys), true);
select pg_temp.login(:'zed');
select set_config('t.a2', (select coalesce(string_agg(id::text, ','), '') from public.api_keys), true);
select set_config('request.jwt.claims', '', true);
select set_config('t.a3', (select count(*) from public.api_keys)::text, true);
reset role;
select is(current_setting('t.a1'), :'k_a', 'alice (Acme) sees exactly the Acme key, not the Globex one');
select is(current_setting('t.a2'), :'k_b', 'zed (Globex) sees exactly the Globex key, not the Acme one');
select is(current_setting('t.a3'), '0', 'wb_app with no claims sees no api_keys');

-- 4-5 insert: foreign workspace refused, own workspace allowed
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.a4', pg_temp.denied(format(
  $$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at)
    values (%L, 'Sneaky', 'cccccccccc', decode(repeat('ee', 32), 'hex'), array['rows:read'], now() + interval '1 day')$$, :'globex')), true);
select set_config('t.a5', pg_temp.sqlstate_of(format(
  $$insert into public.api_keys (workspace_id, id, name, key_prefix, key_hash, scopes, expires_at)
    values (%L, %L, 'Nest', 'dddddddddd', decode(repeat('ee', 32), 'hex'), array['rows:read', 'rows:write'], now() + interval '1 day')$$, :'ws_a', :'k_new')), true);
reset role;
select is(current_setting('t.a4'), 'true', 'alice cannot insert a key into Globex (RLS, 42501)');
select is(current_setting('t.a5'), 'ok', 'alice can insert a key into Acme');

-- 6-9 key_hash is never readable by wb_app; the credential columns are not updatable; no delete
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.a6', pg_temp.denied('select key_hash from public.api_keys'), true);
select set_config('t.a7', pg_temp.denied('select * from public.api_keys'), true);
select set_config('t.a8', pg_temp.denied(format($$update public.api_keys set key_hash = decode(repeat('00', 32), 'hex') where id = %L$$, :'k_a'))
                       || ',' || pg_temp.denied(format($$update public.api_keys set scopes = array['rows:write'] where id = %L$$, :'k_a'))
                       || ',' || pg_temp.denied(format($$update public.api_keys set expires_at = now() + interval '9 years' where id = %L$$, :'k_a')), true);
select set_config('t.a9', pg_temp.denied(format($$delete from public.api_keys where id = %L$$, :'k_a')), true);
reset role;
select is(current_setting('t.a6'), 'true', 'wb_app cannot select key_hash');
select is(current_setting('t.a7'), 'true', 'select * fails for wb_app (key_hash has no grant)');
select is(current_setting('t.a8'), 'true,true,true', 'wb_app cannot update key_hash, scopes or expires_at');
select is(current_setting('t.a9'), 'true', 'wb_app cannot delete an api key (revoked keys stay as evidence)');

-- 10-13 revoke: allowed with a reason, then immutable; a reason is required; the owner cannot widen a key either
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.a10', pg_temp.sqlstate_of(format($$update public.api_keys set revoked_at = now(), revoked_reason = 'leaked', revoked_by = %L where id = %L$$, :'alice', :'k_a')), true);
select set_config('t.a11', pg_temp.sqlstate_of(format($$update public.api_keys set revoked_at = null, revoked_reason = null where id = %L$$, :'k_a')), true);
reset role;
select is(current_setting('t.a10'), 'ok', 'a member can revoke with a reason (revoked_at, revoked_reason, revoked_by)');
select is(current_setting('t.a11'), '42501:api_key_revoked_immutable', 'a revoked key cannot be revived');
select is(pg_temp.sqlstate_of(format($$update public.api_keys set revoked_at = now() where id = %L$$, :'k_new')) like '23514:%', true, 'revoked_at without revoked_reason violates the check');
select is(pg_temp.sqlstate_of(format($$update public.api_keys set expires_at = now() + interval '3 years' where id = %L$$, :'k_new')), '42501:api_key_immutable', 'even the owner cannot change expires_at after creation');

-- 14-18 check constraints (as owner)
select is(pg_temp.sqlstate_of(format($$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at) values (%L, 'x', 'AAAA', decode(repeat('ee', 32), 'hex'), array['rows:read'], now() + interval '1 day')$$, :'ws_a')) like '23514:%', true, 'a malformed key_prefix is refused');
select is(pg_temp.sqlstate_of(format($$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at) values (%L, 'x', 'eeeeeeeeee', decode('abcd', 'hex'), array['rows:read'], now() + interval '1 day')$$, :'ws_a')) like '23514:%', true, 'a key_hash that is not 32 bytes is refused');
select is(pg_temp.sqlstate_of(format($$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at) values (%L, 'x', 'eeeeeeeeee', decode(repeat('ee', 32), 'hex'), '{}', now() + interval '1 day')$$, :'ws_a')) like '23514:%', true, 'empty scopes are refused');
select is(pg_temp.sqlstate_of(format($$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at) values (%L, 'x', 'eeeeeeeeee', decode(repeat('ee', 32), 'hex'), array['Rows Read'], now() + interval '1 day')$$, :'ws_a')) like '23514:%', true, 'a malformed scope string is refused');
select is(pg_temp.sqlstate_of(format($$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at) values (%L, 'x', 'dddddddddd', decode(repeat('ee', 32), 'hex'), array['rows:read'], now() + interval '1 day')$$, :'ws_a')) like '23505:%', true, 'a prefix is unique within a workspace');

-- 19-21 the definer lookup works pre-tenant (no claims) and returns the hash for the server's constant-time compare
set local role wb_app;
select set_config('request.jwt.claims', '', true);
select set_config('t.l1', (select count(*) || ':' || min(workspace_id::text) || ':' || min(octet_length(key_hash)) || ':' || min(workspace_status)
                           from private.api_key_lookup('aaaaaaaaaa')), true);
select set_config('t.l2', (select count(*) from private.api_key_lookup('zzzzzzzzzz'))::text, true);
select set_config('t.l3', (select (revoked_at is not null)::text from private.api_key_lookup('aaaaaaaaaa')), true);
reset role;
select is(current_setting('t.l1'), '1:' || :'ws_a' || ':32:active', 'api_key_lookup finds the key by prefix with no claims (workspace, 32-byte hash, workspace status)');
select is(current_setting('t.l2'), '0', 'api_key_lookup of an unknown prefix returns nothing');
select is(current_setting('t.l3'), 'true', 'api_key_lookup reports the revoked state');

-- 22-23 who may call it
select is((select has_function_privilege('wb_app', 'private.api_key_lookup(text)', 'execute')), true, 'wb_app may execute api_key_lookup');
select is((select has_function_privilege('anon', 'private.api_key_lookup(text)', 'execute')
        or has_function_privilege('authenticated', 'private.api_key_lookup(text)', 'execute')
        or has_function_privilege('service_role', 'private.api_key_lookup(text)', 'execute')
        or has_function_privilege('public', 'private.api_key_lookup(text)', 'execute')), false, 'anon, authenticated, service_role and PUBLIC cannot execute api_key_lookup');

-- 24 a real wb_service session with worker claims for Acme (a second connection cannot see this test's uncommitted fixtures, so it
-- inserts its own key and never commits): it reaches only Acme, may insert, and may touch last_used_at (the guard's throttled write)
select is(
  (select r from extensions.dblink(
     format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
            coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
     format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
       insert into public.api_keys (workspace_id, id, name, key_prefix, key_hash, scopes, expires_at)
         values ('%s', '%s', 'W', 'ffffffffff', decode(repeat('ee', 32), 'hex'), array['rows:read'], now() + interval '1 day');
       with u as (update public.api_keys set last_used_at = now() where id = '%s' returning 1)
       select (select count(*) from public.api_keys where workspace_id = '%s') || ':' || (select count(*) from public.api_keys where workspace_id = '%s') || ':' || (select count(*) from u);$q$,
       :'ws_a', :'ws_a', '01900000-0000-7000-8000-0000000fa009', '01900000-0000-7000-8000-0000000fa009', :'ws_a', :'globex')
   ) as t(r text)),
  '1:0:1',
  'a Acme worker session reaches only Acme keys (1 of its own, 0 of Globex) and can set last_used_at');

-- 31 DOCUMENTED GAP (follow-up): tenant_wall is the uniform is_member policy (schema_lint enforces it on every tenant table), so at the
-- database level any active member, not only an owner or admin, can insert a key. The server refuses non-owner/admin callers before
-- the insert (ApiKeysService); narrowing this needs an owner/admin-only write policy plus a worker exception and a schema_lint carve-out.
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.m1', pg_temp.sqlstate_of(format(
  $$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at)
    values (%L, 'ByMember', 'gggggggggg', decode(repeat('ee', 32), 'hex'), array['rows:read'], now() + interval '1 day')$$, :'ws_a')), true);
reset role;
select is(current_setting('t.m1'), 'ok', 'KNOWN GAP: a plain member can insert a key at the database level (the server enforces owner/admin)');

-- 25 a suspended member loses sight of the keys
update public.workspace_members set status = 'suspended' where workspace_id = :'ws_a' and user_id = :'carol';
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.s1', (select count(*) from public.api_keys)::text, true);
reset role;
select is(current_setting('t.s1'), '0', 'a suspended member sees no api_keys');

-- 26-28 structure
select is((select relrowsecurity from pg_class where oid = 'public.api_keys'::regclass), true, 'row level security is enabled on api_keys');
select policies_are('public', 'api_keys', array['tenant_wall'], 'tenant_wall is the only policy on api_keys');
select has_trigger('public', 'api_keys', 'keep_workspace_id', 'keep_workspace_id trigger is present');

-- 29-30 a worker for Acme cannot revive either (guard trigger is role-independent) and a worker cannot read another workspace's key by prefix on the table
select is(pg_temp.sqlstate_of(format($$update public.api_keys set revoked_at = null, revoked_reason = null where id = %L$$, :'k_a')), '42501:api_key_revoked_immutable', 'the owner cannot revive a revoked key either');
select is((select count(*)::int from public.api_keys where workspace_id = :'globex' and revoked_at is null), 1, 'the Globex key is untouched by every Acme action above');

-- 32-43 optional HMAC request signing (FF4 3/3): the signing secret is stored sealed (envelope ciphertext), wb_app never reads it
insert into public.api_keys (workspace_id, id, name, key_prefix, key_hash, scopes, expires_at, require_signature, signing_secret_sealed, signing_rotated_at)
values (:'ws_a', :'k_sig', 'Signed', 'hhhhhhhhhh', decode(repeat('ab', 32), 'hex'), array['leads:write'], now() + interval '30 days', true, decode(repeat('5a', 40), 'hex'), now());

set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.g1', pg_temp.denied('select signing_secret_sealed from public.api_keys'), true);
select set_config('t.g2', pg_temp.sqlstate_of('select require_signature, signing_rotated_at from public.api_keys'), true);
select set_config('t.g3', pg_temp.denied(format($$update public.api_keys set require_signature = false where id = %L$$, :'k_sig')), true);
select set_config('t.g4', pg_temp.sqlstate_of(format($$update public.api_keys set signing_secret_sealed = decode(repeat('6b', 40), 'hex'), signing_rotated_at = now() where id = %L$$, :'k_sig')), true);
select set_config('request.jwt.claims', '', true);
select set_config('t.g5', (select require_signature::text || ':' || octet_length(signing_secret_sealed) from private.api_key_lookup('hhhhhhhhhh')), true);
reset role;
select is(current_setting('t.g1'), 'true', 'wb_app cannot select signing_secret_sealed (no column grant)');
select is(current_setting('t.g2'), 'ok', 'wb_app can read require_signature and signing_rotated_at (no secret in them)');
select is(current_setting('t.g3'), 'true', 'wb_app cannot update require_signature (set at creation only)');
select is(current_setting('t.g4'), 'ok', 'a member session can replace the sealed secret and its rotation time (rotation)');
select is(current_setting('t.g5'), 'true:40', 'the definer lookup returns require_signature and the sealed secret for the server to open');

select is(pg_temp.sqlstate_of(format($$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at, require_signature) values (%L, 'x', 'iiiiiiiiii', decode(repeat('ee', 32), 'hex'), array['rows:read'], now() + interval '1 day', true)$$, :'ws_a')) like '23514:%', true, 'require_signature without a signing secret is refused');
select is(pg_temp.sqlstate_of(format($$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at, signing_secret_sealed) values (%L, 'x', 'jjjjjjjjjj', decode(repeat('ee', 32), 'hex'), array['rows:read'], now() + interval '1 day', decode(repeat('5a', 40), 'hex'))$$, :'ws_a')) like '23514:%', true, 'a sealed secret without signing_rotated_at is refused');
select is(pg_temp.sqlstate_of(format($$insert into public.api_keys (workspace_id, name, key_prefix, key_hash, scopes, expires_at, signing_secret_sealed, signing_rotated_at) values (%L, 'x', 'kkkkkkkkkk', decode(repeat('ee', 32), 'hex'), array['rows:read'], now() + interval '1 day', decode('5a5a', 'hex'), now())$$, :'ws_a')) like '23514:%', true, 'a sealed secret too short to be nonce plus tag is refused');
select is(pg_temp.sqlstate_of(format($$update public.api_keys set require_signature = false where id = %L$$, :'k_sig')), '42501:api_key_immutable', 'even the owner cannot change require_signature after creation');
select is(pg_temp.sqlstate_of(format($$update public.api_keys set signing_secret_sealed = null, signing_rotated_at = null where id = %L$$, :'k_sig')), '42501:api_key_signing_immutable', 'the signing secret can be replaced but never removed');
select is(pg_temp.sqlstate_of(format($$update public.api_keys set signing_secret_sealed = decode(repeat('7c', 40), 'hex'), signing_rotated_at = now() where id = %L$$, :'k_a')), '42501:api_key_signing_immutable', 'a revoked key cannot be given a signing secret');

-- 44-48 replay record (FF4 3/3 review): one row per accepted signature, shared by every instance, tenant walled
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.r1', pg_temp.sqlstate_of(format($$insert into public.api_key_signatures (workspace_id, key_id, signature, expires_at) values (%L, %L, decode(repeat('11', 32), 'hex'), now() + interval '5 minutes')$$, :'ws_a', :'k_sig')), true);
select set_config('t.r2', (pg_temp.sqlstate_of(format($$insert into public.api_key_signatures (workspace_id, key_id, signature, expires_at) values (%L, %L, decode(repeat('11', 32), 'hex'), now() + interval '5 minutes')$$, :'ws_a', :'k_sig')) like '23505:%')::text, true);
select set_config('t.r3', (pg_temp.sqlstate_of(format($$insert into public.api_key_signatures (workspace_id, key_id, signature, expires_at) values (%L, %L, decode(repeat('22', 32), 'hex'), now() + interval '5 minutes')$$, :'globex', :'k_b')) like '42501:%')::text, true);
select set_config('t.r4', (pg_temp.sqlstate_of(format($$insert into public.api_key_signatures (workspace_id, key_id, signature, expires_at) values (%L, %L, decode('1122', 'hex'), now() + interval '5 minutes')$$, :'ws_a', :'k_sig')) like '23514:%')::text, true);
select set_config('t.r5', (select count(*)::text from public.api_key_signatures), true);
reset role;
select is(current_setting('t.r1'), 'ok', 'a member session records an accepted signature for its own workspace key');
select is(current_setting('t.r2'), 'true', 'the same signature for the same key is refused by the primary key (replay across instances)');
select is(current_setting('t.r3'), 'true', 'a signature cannot be recorded for another workspace key (tenant wall)');
select is(current_setting('t.r4'), 'true', 'only a 32-byte HMAC-SHA256 digest is stored');
select is(current_setting('t.r5'), '1', 'a member sees only its own workspace rows');

select * from finish();
rollback;
