-- @feature security
-- @description identity schema (0021): tables, RLS, wb_auth grants, profiles FK and trigger, repointed helpers
-- Run with: node scripts/db.mjs test identity.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(38);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set alice '11111111-1111-1111-1111-111111111111'
\set carol '33333333-3333-3333-3333-333333333333'
\set zed   '99999999-9999-9999-9999-999999999999'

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

-- 1
select tables_are('identity', array['users', 'sessions', 'accounts', 'verifications', 'jwks', 'rate_limits', 'two_factors', 'two_factor_used_codes', 'phone_otps', 'security_events'],
  'the identity schema holds exactly the ten identity tables');

-- 2
select is_empty($$
  select c.relname from pg_class c where c.relnamespace = 'identity'::regnamespace and c.relkind = 'r' and not c.relrowsecurity
$$, 'RLS is on for every identity table');

-- 3
select is_empty($$
  select c.relname || '.' || p.polname from pg_policy p join pg_class c on c.oid = p.polrelid
  where c.relnamespace = 'identity'::regnamespace
    and (p.polname <> 'wb_auth_all' or p.polroles <> array['wb_auth'::regrole::oid])
$$, 'the only policy on an identity table is wb_auth_all, for wb_auth');

-- 4
select is(
  (select count(*)::int from pg_class t
    where t.relnamespace = 'identity'::regnamespace and t.relkind = 'r'
      and has_table_privilege('wb_auth', t.oid, 'select') and has_table_privilege('wb_auth', t.oid, 'insert')),
  10, 'wb_auth can select and insert on all ten identity tables (the security trail is append-only, see the next checks)');

-- 4a
select is(
  (select count(*)::int from pg_class t
    where t.relnamespace = 'identity'::regnamespace and t.relkind = 'r'
      and has_table_privilege('wb_auth', t.oid, 'update') and has_table_privilege('wb_auth', t.oid, 'delete')),
  9, 'wb_auth can also update and delete on the nine Better Auth tables, not on the trail');

-- 4b (SP1-01) the user's security trail is append-only for the login that writes it (each privilege on its own: a comma list is "any of")
select ok(has_table_privilege('wb_auth', 'identity.security_events', 'select'), 'identity.security_events: wb_auth can select');
select ok(has_table_privilege('wb_auth', 'identity.security_events', 'insert'), 'identity.security_events: wb_auth can insert');
select ok(
  not has_table_privilege('wb_auth', 'identity.security_events', 'update')
  and not has_table_privilege('wb_auth', 'identity.security_events', 'delete')
  and not has_table_privilege('wb_app', 'identity.security_events', 'select')
  and not has_table_privilege('wb_app', 'identity.security_events', 'insert'),
  'identity.security_events: no update or delete for wb_auth; wb_app has nothing');

-- 5
select is(
  has_table_privilege('wb_auth', 'public.profiles', 'select') or has_table_privilege('wb_auth', 'public.workspaces', 'select')
  or has_schema_privilege('wb_auth', 'private', 'usage'),
  false, 'wb_auth has nothing on public tables or the private schema');

-- 6
select is(
  (select array_agg(r || ' ' || (has_schema_privilege(r, 'identity', 'usage')
                                 or has_table_privilege(r, 'identity.users', 'select')
                                 or has_table_privilege(r, 'identity.accounts', 'select'))::text order by r)
     from unnest(array['wb_app', 'anon', 'authenticated']) r),
  array['anon false', 'authenticated false', 'wb_app false'],
  'wb_app, anon and authenticated hold no privilege on identity');

-- 7
set local role wb_app;
select set_config('t.d1', pg_temp.sqlstate_of('select 1 from identity.users limit 1'), true);
reset role;
select is(current_setting('t.d1'), '42501', 'wb_app cannot read identity.users directly');

-- 8  wb_auth works under RLS through its own policy; it cannot touch tenant data
set local role wb_auth;
insert into identity.users (id, email, name) values ('abababab-0000-0000-0000-0000000000a1', 'Ida@Example.com', 'Ida Test');
select set_config('t.d2', (select count(*)::int from identity.users where id = 'abababab-0000-0000-0000-0000000000a1')
  || ',' || pg_temp.sqlstate_of('select 1 from public.workspaces limit 1'), true);
reset role;
select is(current_setting('t.d2'),
  '1,42501', 'wb_auth reads and writes identity.users and is denied public.workspaces');

-- 8b  as wb_auth (search_path identity, extensions) an email lookup is case-insensitive
set local role wb_auth;
set local search_path = identity, extensions;
select set_config('t.d3', (select count(*)::int from identity.users where email = 'IDA@EXAMPLE.COM')::text
  || ',' || (select count(*)::int from identity.users where email = 'ida@example.com')::text, true);
reset role;
reset search_path;
select is(current_setting('t.d3'), '1,1', 'as wb_auth the citext email column compares case-insensitively');

-- 9
select is(pg_temp.sqlstate_of($$insert into identity.users (email) values ('IDA@example.com')$$), '23505',
  'identity.users.email is unique case-insensitively');

-- 10  trigger: the insert above created the profile, full_name from name; empty name falls back to the local part
insert into identity.users (id, email, name) values ('abababab-0000-0000-0000-0000000000a2', 'noname@example.com', '');
select is(
  (select array_agg(full_name || '/' || email order by id) from public.profiles where id::text like 'abababab-0000-0000-0000-0000000000a_'),
  array['Ida Test/Ida@Example.com', 'noname/noname@example.com'],
  'on_identity_user_created creates the profile (full_name from name, else the email local part)');

-- 11
select is(
  (select array_agg(t.tgname::text order by t.tgname) from pg_trigger t where not t.tgisinternal and t.tgfoid = 'private.handle_new_user'::regproc),
  array['on_identity_user_created'],
  'handle_new_user is triggered only from identity.users (the auth.users trigger is gone)');

-- 12
select is(
  (select confrelid::regclass::text || ' ' || confdeltype::text from pg_constraint where conrelid = 'public.profiles'::regclass and contype = 'f' and conname = 'profiles_id_fkey'),
  'identity.users c', 'profiles.id references identity.users on delete cascade');

-- 13
insert into identity.sessions (user_id, token, expires_at) values ('abababab-0000-0000-0000-0000000000a1', 'tok-a1', now() + interval '1 day');
insert into identity.accounts (user_id, account_id, provider_id, password) values ('abababab-0000-0000-0000-0000000000a1', 'a1', 'credential', 'x:y');
delete from identity.users where id = 'abababab-0000-0000-0000-0000000000a1';
select is(
  (select count(*)::int from public.profiles where id = 'abababab-0000-0000-0000-0000000000a1')
  + (select count(*)::int from identity.sessions where user_id = 'abababab-0000-0000-0000-0000000000a1')
  + (select count(*)::int from identity.accounts where user_id = 'abababab-0000-0000-0000-0000000000a1'),
  0, 'deleting an identity user cascades to its profile, sessions and accounts');

-- 14  can_join: allowed domain needs a verified email
update public.workspaces set allowed_email_domains = '{example.com}' where id = :'globex';
select pg_temp.login(:'carol');
select set_config('t.c1', private.can_join(:'globex')::text, true);
update identity.users set email_verified = false where id = :'carol';
select set_config('t.c2', private.can_join(:'globex')::text, true);
update public.workspaces set allowed_email_domains = '{}' where id = :'globex';
update identity.users set email_verified = true where id = :'carol';
select set_config('t.c3', private.can_join(:'globex')::text, true);
select is(current_setting('t.c1') || ',' || current_setting('t.c2') || ',' || current_setting('t.c3'), 'true,false,false',
  'can_join: verified email on an allowed domain joins; unverified does not; no domain and no invitation does not');

-- 15  can_join through a matching invitation
insert into public.workspace_invitations (id, workspace_id, email, token_hash, invited_by)
values ('abababab-0000-0000-0000-0000000000b1', :'globex', 'carol@example.com', encode(sha256('tok-identity'::bytea), 'hex'), :'zed');
select set_config('wb.invitation_id', 'abababab-0000-0000-0000-0000000000b1', true);
select set_config('t.c4', private.can_join(:'globex')::text, true);
update identity.users set email_verified = false where id = :'carol';
select is(current_setting('t.c4') || ',' || private.can_join(:'globex')::text, 'true,false',
  'can_join: a pending invitation for the verified email lets the caller join; unverified still cannot');
update identity.users set email_verified = true where id = :'carol';

-- 16  auth_identity
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.a1', (select email || ':' || confirmed from private.auth_identity()), true);
reset role;
update identity.users set email_verified = false where id = :'carol';
set local role wb_app;
select set_config('t.a2', (select email || ':' || confirmed from private.auth_identity()), true);
select set_config('request.jwt.claims', '', true);
select set_config('t.a3', (select count(*) from private.auth_identity())::text, true);
reset role;
update identity.users set email_verified = true where id = :'carol';
select is(current_setting('t.a1') || ',' || current_setting('t.a2') || ',' || current_setting('t.a3'),
  'carol@example.com:true,carol@example.com:false,0',
  'auth_identity reads email and email_verified from identity.users; nothing without claims');

-- 17  joinable_workspaces
update public.workspaces set allowed_email_domains = '{example.com}' where id = :'globex';
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.j1', coalesce((select string_agg(slug, ',') from private.joinable_workspaces()), ''), true);
select pg_temp.login(:'zed');
select set_config('t.j2', coalesce((select string_agg(slug, ',') from private.joinable_workspaces()), ''), true);
reset role;
update identity.users set email_verified = false where id = :'carol';
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.j3', (select count(*) from private.joinable_workspaces())::text, true);
reset role;
select is(current_setting('t.j1') || ';' || current_setting('t.j2') || ';' || current_setting('t.j3'), 'globex-test;;0',
  'joinable_workspaces: verified domain match without a membership; members and unverified callers see none');
update identity.users set email_verified = true where id = :'carol';

-- 18  invitee_account
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.i1', coalesce(private.invitee_account(:'ws_a', 'Carol@Example.COM')::text, 'null')
  || ',' || coalesce(private.invitee_account(:'ws_a', 'nobody@example.com')::text, 'null'), true);
select pg_temp.login(:'carol');
select set_config('t.i2', coalesce(private.invitee_account(:'globex', 'carol@example.com')::text, 'null'), true);
reset role;
select is(current_setting('t.i1') || ',' || current_setting('t.i2'), :'carol' || ',null,null',
  'invitee_account finds the identity user by email (case-insensitive) for an inviter, null otherwise');

-- 19  the helpers keep their grants and definer settings
select is(
  (select array_agg(p.oid::regprocedure::text || ' ' || has_function_privilege('wb_app', p.oid, 'execute')
                    || ' ' || has_function_privilege('authenticated', p.oid, 'execute') order by p.oid::regprocedure::text)
     from pg_proc p where p.oid in ('private.auth_identity()'::regprocedure, 'private.joinable_workspaces()'::regprocedure,
                                    'private.invitee_account(uuid, text)'::regprocedure)),
  array['private.auth_identity() true false', 'private.invitee_account(uuid,text) true false', 'private.joinable_workspaces() true false'],
  'the repointed helpers are still executable by wb_app and not by authenticated');

-- 20  auth.uid() is GoTrue's, untouched, and reads the claims DbService sets
select is(
  (select pg_get_functiondef('auth.uid'::regproc) like '%request.jwt.claims%' and prosecdef = false from pg_proc where oid = 'auth.uid'::regproc),
  true, 'auth.uid() still reads request.jwt.claims');

-- 21  nothing in the repointed bodies reads auth.users any more
select is_empty($$
  select p.oid::regprocedure::text from pg_proc p
  where p.pronamespace in ('private'::regnamespace, 'public'::regnamespace) and p.prosrc ilike '%auth.users%'
$$, 'no private or public function reads auth.users');

-- 22  one code is spent once per user
select col_is_pk('identity', 'two_factor_used_codes', array['user_id', 'code_hash'], 'two_factor_used_codes pk is (user_id, code_hash)');

-- 28  workspace_members_mfa: definer, pinned search_path, wb_app only
select is(
  (select p.prosecdef::text || ' ' || p.proconfig::text || ' ' || has_function_privilege('wb_app', p.oid, 'execute') || ' '
          || has_function_privilege('authenticated', p.oid, 'execute') || ' ' || has_function_privilege('anon', p.oid, 'execute')
     from pg_proc p where p.oid = 'private.workspace_members_mfa(uuid)'::regprocedure),
  'true {"search_path=\"\""} true false false', 'workspace_members_mfa is a definer with an empty search_path, executable by wb_app only');

-- 29  a manager sees every active member's flag (and nothing else: two columns)
update identity.users set two_factor_enabled = true where id = :'alice';
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.m1', (select count(*)::int || ',' || bool_or(enabled) filter (where user_id = :'alice') || ',' || count(*) filter (where enabled)
  from private.workspace_members_mfa(:'ws_a')), true);
reset role;
select is(current_setting('t.m1'), '13,true,1', 'the owner reads one flag per active member');

-- 30  a member without the permission gets nothing
set local role wb_app;
select pg_temp.login('16161616-1616-1616-1616-161616161616');
select set_config('t.m2', (select count(*)::text from private.workspace_members_mfa(:'ws_a')), true);
reset role;
select is(current_setting('t.m2'), '0', 'a member without manage_members or manage_workspace gets no rows');

-- 31  another workspace's owner gets nothing for this workspace
set local role wb_app;
select pg_temp.login(:'zed');
select set_config('t.m3', (select count(*)::text from private.workspace_members_mfa(:'ws_a')) || ',' || (select count(*)::text from private.workspace_members_mfa(:'globex')), true);
reset role;
select is(current_setting('t.m3'), '0,1', 'a foreign owner reads no rows of this workspace');

-- 32  the SP1-01d policy helpers: definers with an empty search_path, executable by wb_auth only
select is(
  (select array_agg(p.proname || ' ' || p.prosecdef || ' ' || p.proconfig::text || ' ' || has_function_privilege('wb_auth', p.oid, 'execute')
                    || has_function_privilege('wb_app', p.oid, 'execute') || has_function_privilege('authenticated', p.oid, 'execute') order by p.proname)
     from pg_proc p where p.oid in ('identity.mfa_policy_covers(uuid)'::regprocedure, 'identity.is_platform_member(uuid)'::regprocedure)),
  array['is_platform_member true {"search_path=\"\""} truefalsefalse', 'mfa_policy_covers true {"search_path=\"\""} truefalsefalse']::text[],
  'mfa_policy_covers and is_platform_member are definers with an empty search_path, executable by wb_auth only');

-- 33  covered only by a listed role of an active membership
update public.workspaces set settings = settings || '{"mfaRequiredRoles":["owner"]}' where id = :'ws_a';
select is((select array[identity.mfa_policy_covers(:'alice'), identity.mfa_policy_covers(:'carol')]), array[true, false],
  'the owner is covered by a policy listing owner; a member holding city_manager is not');
update public.workspaces set settings = settings || '{"mfaRequiredRoles":["city_manager"]}' where id = :'ws_a';
select is((select identity.mfa_policy_covers(:'carol')), true, 'a member holding a listed custom role key is covered');
update public.workspace_members set status = 'suspended' where workspace_id = :'ws_a' and user_id = :'carol';
select is((select identity.mfa_policy_covers(:'carol')), false, 'a suspended membership is not covered');

-- 35  a workspace being deleted no longer requires it
update public.workspaces set settings = settings || '{"mfaRequiredRoles":["owner"]}' where id = :'ws_a';
select is((select identity.mfa_policy_covers(:'alice')), true, 'the owner is covered while the workspace is active');
update public.workspaces set status = 'deleting', purge_after = now() + interval '7 days' where id = :'ws_a';
select is((select identity.mfa_policy_covers(:'alice')), false, 'a workspace being deleted covers nobody');

-- 37  platform membership
select is((select array[identity.is_platform_member('17171717-1717-1717-1717-171717171717'), identity.is_platform_member(:'zed')]), array[true, false],
  'a platform member is found, anyone else is not');

select * from finish();
rollback;
