-- @feature access
-- @description CE-A2 private.workspace_login_branding is a hardened definer function for wb_app only; the host lookup needs the verified flag
-- Run with: node scripts/db.mjs test login_branding.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(4);

select is(
  array(select p.prosecdef || ' ' || coalesce(array_to_string(p.proconfig, ';'), '')
        from pg_proc p where p.oid = 'private.workspace_login_branding(text, text)'::regprocedure),
  array['true search_path=""'],
  'workspace_login_branding is security definer with search_path = ''''');

select is(
  array(select r || ' ' || has_function_privilege(r, 'private.workspace_login_branding(text, text)', 'execute')
        from unnest(array['anon', 'authenticated', 'wb_app']) r order by 1),
  array['anon false', 'authenticated false', 'wb_app true'],
  'workspace_login_branding is executable by wb_app only');

update public.workspaces set settings = settings || '{"branding": {"host": "login.brand-test.example", "primaryColor": "#1d4ed8"}}'
 where id = 'acacacac-0000-0000-0000-000000000001';

select is((select count(*)::int from private.workspace_login_branding(null, 'login.brand-test.example')), 0,
          'an unverified host resolves nothing');

update public.workspaces set branding_host_verified = true where id = 'acacacac-0000-0000-0000-000000000001';
select is((select primary_color from private.workspace_login_branding(null, 'LOGIN.brand-test.example')), '#1d4ed8',
          'a verified host resolves (case-insensitive)');

select * from finish();
rollback;
