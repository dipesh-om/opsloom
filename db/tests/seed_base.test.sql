-- @feature testing
-- @description base demo seed: users, workspaces, demo spec §3 roles, hubs and cities attributes, invitation
-- Run with: node scripts/db.mjs test seed_base.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'

select is(
  (select count(*)::int from identity.users
    where email_verified
      and (email, id) in (
        ('alice@example.com', '11111111-1111-1111-1111-111111111111'::uuid),
        ('bob@example.com',   '22222222-2222-2222-2222-222222222222'),
        ('carol@example.com', '33333333-3333-3333-3333-333333333333'),
        ('dave@example.com',  '44444444-4444-4444-4444-444444444444'),
        ('erin@example.com',  '55555555-5555-5555-5555-555555555555'),
        ('zed@example.com',   '99999999-9999-9999-9999-999999999999'),
        ('frank@example.com', '66666666-6666-6666-6666-666666666666'),
        ('gita@example.com',  '77777777-7777-7777-7777-777777777777'),
        ('hari@example.com',  '88888888-8888-8888-8888-888888888888'),
        ('isha@example.com',  '12121212-1212-1212-1212-121212121212'),
        ('jaya@example.com',  '13131313-1313-1313-1313-131313131313'),
        ('kiran@example.com', '14141414-1414-1414-1414-141414141414'),
        ('leela@example.com', '15151515-1515-1515-1515-151515151515'),
        ('mohan@example.com', '16161616-1616-1616-1616-161616161616'))),
  14, 'fourteen verified identity users with the SEED ids');

select results_eq(
  $$ select name, slug, settings->>'timezone' from public.workspaces where id = 'acacacac-0000-0000-0000-000000000001' $$,
  $$ values ('Acme Field Services'::text, 'acme'::text, 'Asia/Kolkata'::text) $$,
  'acme name, slug and timezone');

select results_eq(
  $$ select
       (select role from public.workspace_members where workspace_id = 'acacacac-0000-0000-0000-000000000001' and user_id = '11111111-1111-1111-1111-111111111111'),
       (select role from public.workspace_members where workspace_id = 'acacacac-0000-0000-0000-000000000001' and user_id = '22222222-2222-2222-2222-222222222222'),
       (select count(*)::int from public.workspace_members where workspace_id = 'acacacac-0000-0000-0000-000000000001' and role = 'member'),
       (select count(*)::int from public.workspace_members where workspace_id = 'acacacac-0000-0000-0000-000000000001' and user_id = '99999999-9999-9999-9999-999999999999') $$,
  $$ values ('owner'::text, 'admin'::text, 11, 0) $$,
  'acme members: alice owner, bob admin, eleven members; zed not a member');

select results_eq(
  $$ select u.email::text, m.role_keys from public.workspace_members m join identity.users u on u.id = m.user_id
      where m.workspace_id = 'acacacac-0000-0000-0000-000000000001'
        and u.email in ('carol@example.com','dave@example.com','erin@example.com','frank@example.com','kiran@example.com','leela@example.com','mohan@example.com')
      order by u.email $$,
  $$ values ('carol@example.com'::text, '{city_manager}'::text[]),
            ('dave@example.com', '{onboarding_agent}'),
            ('erin@example.com', '{verification_manager}'),
            ('frank@example.com', '{driver_manager}'),
            ('kiran@example.com', '{finance}'),
            ('leela@example.com', '{commercial}'),
            ('mohan@example.com', '{}') $$,
  'role_keys per seed user');

select results_eq(
  $$ select key from public.workspace_roles where workspace_id = 'acacacac-0000-0000-0000-000000000001' order by key $$,
  $$ select k::text from unnest(array['admin','assistant_hub_manager','city_manager','commercial','delivery_executive','driver_manager','finance','fleet_general_manager','maintenance_manager','member','onboarding_agent','owner','procurement','receiver_executive','recovery_manager','senior_driver_manager','telecaller','vendor','verification_manager','workshop_partner']) k order by k $$,
  'workspace_roles: the 17 custom keys plus owner, admin, member; no hub_manager');

select results_eq(
  $$ select key::text, permissions from public.workspace_roles
      where workspace_id = 'acacacac-0000-0000-0000-000000000001' and key in ('city_manager', 'onboarding_agent') order by key $$,
  $$ values ('city_manager'::text, '{monitor_runs,export_data,view_inflow_runs,invite_members}'::text[]),
            ('onboarding_agent', '{}') $$,
  'city_manager and onboarding_agent permissions');

select results_eq(
  $$ select key::text, type::text from public.workspace_attributes where workspace_id = 'acacacac-0000-0000-0000-000000000001' order by key $$,
  $$ values ('cities'::text, 'multi_select'::text), ('hubs', 'multi_select') $$,
  'workspace_attributes hubs and cities are multi_select');

select results_eq(
  $$ select email::text, role_keys, role from public.workspace_invitations
      where workspace_id = 'acacacac-0000-0000-0000-000000000001' and accepted_at is null and revoked_at is null and expires_at > now() $$,
  $$ values ('nina@example.com'::text, '{onboarding_agent}'::text[], 'member'::text) $$,
  'one pending invitation for nina@example.com with onboarding_agent');

select results_eq(
  $$ select user_id, role from public.workspace_members where workspace_id = 'bbbbbbbb-0000-0000-0000-000000000001' $$,
  $$ values ('99999999-9999-9999-9999-999999999999'::uuid, 'owner'::text) $$,
  'globex has exactly one member: zed, owner');

select is(
  (select count(*)::int from pg_namespace n
    where n.nspname in ('data_acme', 'data_globex_test')
      and pg_get_userbyid(n.nspowner) = 'wb_ddl'),
  2, 'both data_ schemas exist and are owned by wb_ddl');

select is(
  (select name || '/' || slug from public.workspaces where id = 'acacacac-0000-0000-0000-000000000001'),
  'Acme Field Services/acme', 'workspace A is Acme Field Services with slug acme');

select is(
  -- the old brand is spelled in two halves so this file itself stays clean of it
  (select count(*)::int from public.workspaces where name ilike '%' || 'car' || 'rum%' or slug ilike '%' || 'car' || 'rum%'),
  0, 'no workspace name or slug in the dev seed mentions the old demo brand');

select * from finish();
rollback;
