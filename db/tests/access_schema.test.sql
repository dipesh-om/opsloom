-- @feature access
-- @description 0005 constraints, indexes and K's security-definer lookups
-- Run with: node scripts/db.mjs test access_schema.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

\set alice  '11111111-1111-1111-1111-111111111111'
\set carol  '33333333-3333-3333-3333-333333333333'
\set zed    '99999999-9999-9999-9999-999999999999'
\set fred   'f0f0f0f0-0000-0000-0000-000000000001'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set mod    '01900000-0000-7000-8000-00000000a001'
\set tbl    '01900000-0000-7000-8000-00000000a002'
\set col    '01900000-0000-7000-8000-00000000a003'
\set inv    '01900000-0000-7000-8000-00000000a004'

-- SQLSTATE raised by a statement, or 'ok' (lets one assertion cover several statements).
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

-- Fixtures (as postgres): one module, table and column in Acme; a pending invitation; a new auth user fred.
insert into public.modules (id, workspace_id, key, name) values (:'mod', :'ws_a', 'acc_probe', 'Probe');
-- physical_name matches A's `data_tables_physical_name_check` / `data_columns_physical_name_check` (0004 Task 1):
-- t_<32 hex>, c_<32 hex> — the table/column id with its dashes removed, same as A's `tableName`/`columnName`.
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name)
values (:'tbl', :'ws_a', :'mod', 'acc_probe', 'Probe', 'acc_probe');
insert into public.data_columns (id, workspace_id, table_id, key, label, type, physical_name)
values (:'col', :'ws_a', :'tbl', 'region', 'Region', 'text', 'region');
insert into public.workspace_invitations (id, workspace_id, email, token_hash, invited_by)
values (:'inv', :'ws_a', 'newbie@example.com', encode(sha256('tok-acme-probe'::bytea), 'hex'), :'alice');
insert into identity.users (id, email, email_verified, name) values (:'fred', 'Fred@Acme.TEST', true, 'Fred Test');

-- 1
select is(
  pg_temp.sqlstate_of(format($$insert into public.table_access (workspace_id, table_id, role_key, actions)
    values (%L, %L, 'member', '{view,create,edit,delete,comment,assign,export,manage}')$$, :'ws_a', :'tbl')) || ','
  || pg_temp.sqlstate_of(format($$insert into public.table_access (workspace_id, table_id, role_key, actions)
    values (%L, %L, 'admin', '{view,fly}')$$, :'ws_a', :'tbl')),
  'ok,23514',
  'table_access.actions accepts the 8 table actions and rejects any other action');

-- 2
select is(
  pg_temp.sqlstate_of(format($$insert into public.module_access (workspace_id, module_id, role_key, actions)
    values (%L, %L, 'member', '{view,export}')$$, :'ws_a', :'mod')) || ','
  || pg_temp.sqlstate_of(format($$insert into public.module_access (workspace_id, module_id, role_key, actions)
    values (%L, %L, 'admin', '{view,fly}')$$, :'ws_a', :'mod')),
  'ok,23514',
  'module_access.actions accepts table actions and rejects any other action');

-- 3
select is(
  pg_temp.sqlstate_of(format($$insert into public.table_access (workspace_id, table_id, role_key, scopes)
    values (%L, %L, 'owner', '[]')$$, :'ws_a', :'tbl')) || ','
  || pg_temp.sqlstate_of(format($$insert into public.module_access (workspace_id, module_id, role_key, scopes)
    values (%L, %L, 'owner', '"view"')$$, :'ws_a', :'mod')) || ','
  || pg_temp.sqlstate_of(format($$insert into public.table_access (workspace_id, table_id, role_key, scopes)
    values (%L, %L, 'city_manager', '{"view": null}')$$, :'ws_a', :'tbl')),
  '23514,23514,ok',
  'scopes of table_access and module_access must be a JSON object');

-- 4
select throws_ok(
  format($$insert into public.column_access (workspace_id, table_id, column_id, role_key, level)
    values (%L, %L, %L, 'member', 'write')$$, :'ws_a', :'tbl', :'col'),
  '23514', null, 'column_access.level is hidden, read or edit');

-- 5
select is(
  pg_temp.sqlstate_of(format($$insert into public.workspace_attributes (workspace_id, key, label, type)
    values (%L, 'Region', 'Region', 'text')$$, :'ws_a')) || ','
  || pg_temp.sqlstate_of(format($$insert into public.workspace_attributes (workspace_id, key, label, type)
    values (%L, '1region', 'Region', 'text')$$, :'ws_a')) || ','
  || pg_temp.sqlstate_of(format($$insert into public.workspace_attributes (workspace_id, key, label, type)
    values (%L, %L, 'Long', 'text')$$, :'ws_a', 'a' || repeat('b', 41))) || ','
  || pg_temp.sqlstate_of(format($$insert into public.workspace_attributes (workspace_id, key, label, type)
    values (%L, %L, 'Longest', 'text')$$, :'ws_a', 'a' || repeat('b', 40))) || ','
  || pg_temp.sqlstate_of(format($$insert into public.workspace_attributes (workspace_id, key, label, type)
    values (%L, 'r', 'R', 'text')$$, :'ws_a')),
  '23514,23514,23514,ok,ok',
  'workspace_attributes.key matches ^[a-z][a-z0-9_]{0,40}$');

-- 6  find_invitation works for wb_app without claims (public preview) and does not need membership
set local role wb_app;
select set_config('request.jwt.claims', '', true);
select set_config('t.f1', coalesce((select string_agg(id || '/' || workspace_id, ',')
  from private.find_invitation(encode(sha256('tok-acme-probe'::bytea), 'hex'))), ''), true);
select pg_temp.login(:'zed');
select set_config('t.f2', (select count(*) from private.find_invitation(encode(sha256('tok-acme-probe'::bytea), 'hex')))::text
  || ',' || (select count(*) from private.find_invitation(encode(sha256('wrong'::bytea), 'hex')))::text, true);
reset role;
select is(current_setting('t.f1') || ';' || current_setting('t.f2'), :'inv' || '/' || :'ws_a' || ';1,0',
          'find_invitation returns (id, workspace_id) for a token hash for any wb_app caller; a wrong hash returns no rows');

-- 7
select is(
  array(select r || ' ' || f || ' ' || has_function_privilege(r, f, 'execute')
        from unnest(array['anon', 'authenticated', 'wb_app']) r,
             unnest(array['private.find_invitation(text)', 'private.auth_identity()', 'private.joinable_workspaces()']) f
        order by 1),
  array['anon private.auth_identity() false', 'anon private.find_invitation(text) false',
        'anon private.joinable_workspaces() false',
        'authenticated private.auth_identity() false', 'authenticated private.find_invitation(text) false',
        'authenticated private.joinable_workspaces() false',
        'wb_app private.auth_identity() true', 'wb_app private.find_invitation(text) true',
        'wb_app private.joinable_workspaces() true'],
  'the three K lookups are executable by wb_app only');

-- 8  auth_identity: lower-cased auth email and confirmation of auth.uid()
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.a1', (select email || ':' || confirmed from private.auth_identity()), true);
select pg_temp.login(:'fred');
select set_config('t.a2', (select email || ':' || confirmed from private.auth_identity()), true);
select set_config('request.jwt.claims', '', true);
select set_config('t.a3', (select count(*) from private.auth_identity())::text, true);
reset role;
update identity.users set email_verified = false where id = :'carol';
set local role wb_app;
select pg_temp.login(:'carol');
select set_config('t.a4', (select email || ':' || confirmed from private.auth_identity()), true);
reset role;
update identity.users set email_verified = true where id = :'carol';
select is(
  current_setting('t.a1') || ',' || current_setting('t.a2') || ',' || current_setting('t.a3') || ',' || current_setting('t.a4'),
  'carol@example.com:true,fred@acme.test:true,0,carol@example.com:false',
  'auth_identity returns the lower-cased auth email and whether it is confirmed; nothing without claims');

-- 9  joinable_workspaces: confirmed email domain in allowed_email_domains, no membership of any status
update public.workspaces set allowed_email_domains = '{acme.test,example.com}' where id = :'ws_a';
update public.workspaces set allowed_email_domains = '{example.com}' where id = :'globex';
update public.workspace_members set status = 'suspended' where workspace_id = :'ws_a' and user_id = :'carol';
set local role wb_app;
select pg_temp.login(:'fred');
select set_config('t.j1', coalesce((select string_agg(id || '/' || name || '/' || slug, ',') from private.joinable_workspaces()), ''), true);
select pg_temp.login(:'alice');
select set_config('t.j2', coalesce((select string_agg(slug, ',') from private.joinable_workspaces()), ''), true);
select pg_temp.login(:'zed');
select set_config('t.j3', coalesce((select string_agg(slug, ',') from private.joinable_workspaces()), ''), true);
select pg_temp.login(:'carol');
select set_config('t.j4', coalesce((select string_agg(slug, ',') from private.joinable_workspaces()), ''), true);
reset role;
update identity.users set email_verified = false where id = :'fred';
set local role wb_app;
select pg_temp.login(:'fred');
select set_config('t.j5', (select count(*) from private.joinable_workspaces())::text, true);
reset role;
select is(
  current_setting('t.j1') || ';' || current_setting('t.j2') || ';' || current_setting('t.j3') || ';'
    || current_setting('t.j4') || ';' || current_setting('t.j5'),
  :'ws_a' || '/Acme Field Services/acme;globex-test;acme;globex-test;0',
  'joinable_workspaces: confirmed domain match, excluding workspaces with any membership (suspended too); unconfirmed sees none');

-- 10
select is_empty($$
  select want from (values
    ('table_access',          '(workspace_id, table_id'),
    ('column_access',         '(workspace_id, table_id'),
    ('module_access',         '(workspace_id, module_id'),
    ('state_column_locks',    '(workspace_id, workflow_id'),
    ('audit_log',             '(workspace_id, created_at DESC, id DESC)'),
    ('workspace_invitations', '(workspace_id, created_at DESC)')
  ) as w(tbl, want)
  where not exists (select 1 from pg_index i
                    where i.indrelid = ('public.' || w.tbl)::regclass
                      and position('USING btree ' || w.want in pg_get_indexdef(i.indexrelid)) > 0)
$$, 'access and audit lookups have btree indexes leading with workspace_id (audit_log by created_at desc, id desc)');

-- 11
select is(
  array(select p.oid::regprocedure::text || ' ' || p.prosecdef || ' ' || coalesce(array_to_string(p.proconfig, ';'), '')
        from pg_proc p
        where p.oid in ('private.find_invitation(text)'::regprocedure, 'private.auth_identity()'::regprocedure,
                        'private.joinable_workspaces()'::regprocedure)
        order by 1),
  array['private.auth_identity() true search_path=""', 'private.find_invitation(text) true search_path=""',
        'private.joinable_workspaces() true search_path=""'],
  'the K lookups are security definer with search_path = ''''');

-- 12  invitee_account: the auth account of an email (case-insensitive), only for a caller holding invite_members in ws
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.i1', coalesce((select private.invitee_account(:'ws_a', 'Carol@Example.COM'))::text, 'null')
  || ',' || coalesce((select private.invitee_account(:'ws_a', 'nobody@example.com'))::text, 'null'), true);
select pg_temp.login(:'zed');
select set_config('t.i2', coalesce((select private.invitee_account(:'ws_a', 'carol@example.com'))::text, 'null'), true);
select set_config('request.jwt.claims', '', true);
select set_config('t.i3', coalesce((select private.invitee_account(:'ws_a', 'carol@example.com'))::text, 'null'), true);
reset role;
select is(current_setting('t.i1') || ';' || current_setting('t.i2') || ';' || current_setting('t.i3'),
          :'carol' || ',null;null;null',
          'invitee_account returns the account id for an inviter (case-insensitive email), null for a caller without invite_members or without claims');

-- 13
select is(
  array(select r || ' ' || has_function_privilege(r, 'private.invitee_account(uuid, text)', 'execute')
        from unnest(array['anon', 'authenticated', 'wb_app']) r order by 1)
  || array(select p.prosecdef || ' ' || coalesce(array_to_string(p.proconfig, ';'), '')
           from pg_proc p where p.oid = 'private.invitee_account(uuid, text)'::regprocedure),
  array['anon false', 'authenticated false', 'wb_app true', 'true search_path=""'],
  'invitee_account is executable by wb_app only and is security definer with search_path = ''''');

select * from finish();
rollback;
