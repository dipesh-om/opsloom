-- DEV AND CI ONLY (never run on live: known user passwords). Base seed (Track I, Task 2): the SQL layer of 02-interfaces.md §11.5. scripts/seed/core.mjs adds the core workspace over /v1.
-- Users and ids: 02-interfaces.md §10 (SEED). Local only: every user signs in with password123.
-- Meant for `db reset` (an empty public schema). Inserts use on conflict do nothing where feasible, but the data_
-- schemas are dropped and recreated, so re-running it on a seeded database would delete its tables.

-- Role passwords are not set here: `db.mjs reset` sets the local dev ones (live passwords come from the environment).

-- Users (verified; the on_identity_user_created trigger creates their profiles). identity.accounts credential rows
-- make Better Auth's email/password sign-in work: the password is `password123`, as a constant scrypt hash made
-- once with Better Auth's hashPassword (salt:key), so no extension is needed to seed.
do $$
declare
  u record;
begin
  for u in
    select * from (values
      ('11111111-1111-1111-1111-111111111111'::uuid, 'alice', 'Alice Chen'),
      ('22222222-2222-2222-2222-222222222222'::uuid, 'bob',   'Bob Patel'),
      ('33333333-3333-3333-3333-333333333333'::uuid, 'carol', 'Carol Menon (City manager)'),
      ('44444444-4444-4444-4444-444444444444'::uuid, 'dave',  'Dave Kim (Onboarding agent)'),
      ('55555555-5555-5555-5555-555555555555'::uuid, 'erin',  'Erin Ito (Verification manager)'),
      ('66666666-6666-6666-6666-666666666666'::uuid, 'frank', 'Frank Olsen (Driver manager)'),
      ('77777777-7777-7777-7777-777777777777'::uuid, 'gita',  'Gita Rao (Delivery executive)'),
      ('88888888-8888-8888-8888-888888888888'::uuid, 'hari',  'Hari Nair (Receiver executive)'),
      ('12121212-1212-1212-1212-121212121212'::uuid, 'isha',  'Isha Mehta (Recovery manager)'),
      ('13131313-1313-1313-1313-131313131313'::uuid, 'jaya',  'Jaya Iyer (Maintenance manager)'),
      ('14141414-1414-1414-1414-141414141414'::uuid, 'kiran', 'Kiran Shah (Finance)'),
      ('15151515-1515-1515-1515-151515151515'::uuid, 'leela', 'Leela Menon (Commercial)'),
      ('16161616-1616-1616-1616-161616161616'::uuid, 'mohan', 'Mohan Das (Member)'),
      ('99999999-9999-9999-9999-999999999999'::uuid, 'zed',   'Zed Globex'),
      ('17171717-1717-1717-1717-171717171717'::uuid, 'pat',   'Pat Rao (Platform owner)'),
      ('18181818-1818-1818-1818-181818181818'::uuid, 'quinn', 'Quinn Lee (Platform admin)'),
      ('19191919-1919-1919-1919-191919191919'::uuid, 'vera',  'Vera Shah (Platform viewer)')
    ) as t(id, name, full_name)
  loop
    insert into identity.users (id, email, email_verified, name)
    values (u.id, u.name || '@example.com', true, u.full_name)
    on conflict (id) do nothing;
    insert into identity.accounts (user_id, account_id, provider_id, password)
    values (u.id, u.id::text, 'credential',
      'd040f13f1985af651c8e5ec2bf670e9d:f00f0be08898570bd74e04ea04ce17fe4602272ed3d83eaf0316f8319b0da6d43ee9832f18c3b0f609aaf67925a7f28d1885bee234f5b60aed7d51b91a2ead24')
    on conflict (provider_id, account_id) do nothing;
    update public.profiles set full_name = u.full_name where id = u.id;
  end loop;
end $$;

-- Workspaces
insert into public.workspaces (id, name, slug, key, owner_id, settings) values
  ('acacacac-0000-0000-0000-000000000001', 'Acme Field Services', 'acme', 'acme', '11111111-1111-1111-1111-111111111111',
   '{"timezone":"Asia/Kolkata","businessHours":{"days":[1,2,3,4,5,6],"start":"09:00","end":"19:00"}}'),
  ('bbbbbbbb-0000-0000-0000-000000000001', 'Globex Test', 'globex-test', 'globex_test', '99999999-9999-9999-9999-999999999999', '{}')
on conflict (id) do nothing;

-- System roles in both workspaces (as POST /v1/workspaces creates them)
insert into public.workspace_roles (workspace_id, key, name, description, is_system, position)
select w.id, r.key, r.name, r.description, true, r.position
from (values ('acacacac-0000-0000-0000-000000000001'::uuid), ('bbbbbbbb-0000-0000-0000-000000000001'::uuid)) as w(id)
cross join (values
  ('owner',  'Owner',  'Holds every permission; exactly one per workspace', 0),
  ('admin',  'Admin',  'Holds every permission', 1),
  ('member', 'Member', 'Holds the permissions the workspace gives it', 2)
) as r(key, name, description, position)
on conflict (workspace_id, key) do nothing;

-- The 17 custom roles of the fleet demo (demo spec §3) with their workspace permissions. Data and transition
-- rights come from the sample-ops seed.
insert into public.workspace_roles (workspace_id, key, name, permissions, position) values
  ('acacacac-0000-0000-0000-000000000001', 'commercial',             'Commercial',             '{export_data}', 10),
  ('acacacac-0000-0000-0000-000000000001', 'finance',                'Finance',                '{export_data,monitor_runs}', 11),
  ('acacacac-0000-0000-0000-000000000001', 'procurement',            'Procurement',            '{}', 12),
  ('acacacac-0000-0000-0000-000000000001', 'fleet_general_manager',  'Fleet general manager',  '{monitor_runs}', 13),
  ('acacacac-0000-0000-0000-000000000001', 'city_manager',           'City manager',           '{monitor_runs,export_data,view_inflow_runs,invite_members}', 14),
  ('acacacac-0000-0000-0000-000000000001', 'assistant_hub_manager',  'Assistant hub manager',  '{monitor_runs}', 15),
  ('acacacac-0000-0000-0000-000000000001', 'senior_driver_manager',  'Senior driver manager',  '{}', 16),
  ('acacacac-0000-0000-0000-000000000001', 'driver_manager',         'Driver manager',         '{}', 17),
  ('acacacac-0000-0000-0000-000000000001', 'onboarding_agent',       'Onboarding agent',       '{}', 18),
  ('acacacac-0000-0000-0000-000000000001', 'verification_manager',   'Verification manager',   '{}', 19),
  ('acacacac-0000-0000-0000-000000000001', 'telecaller',             'Telecaller',             '{}', 20),
  ('acacacac-0000-0000-0000-000000000001', 'delivery_executive',     'Delivery executive',     '{}', 21),
  ('acacacac-0000-0000-0000-000000000001', 'receiver_executive',     'Receiver executive',     '{}', 22),
  ('acacacac-0000-0000-0000-000000000001', 'maintenance_manager',    'Maintenance manager',    '{}', 23),
  ('acacacac-0000-0000-0000-000000000001', 'recovery_manager',       'Recovery manager',       '{}', 24),
  ('acacacac-0000-0000-0000-000000000001', 'vendor',                 'Vendor',                 '{}', 25),
  ('acacacac-0000-0000-0000-000000000001', 'workshop_partner',       'Workshop partner',       '{}', 26)
on conflict (workspace_id, key) do nothing;
-- The pre-demo-spec role key, if a database still carries it.
delete from public.workspace_roles where workspace_id = 'acacacac-0000-0000-0000-000000000001' and key = 'hub_manager';

-- Members
insert into public.workspace_members (workspace_id, user_id, role, role_keys) values
  ('acacacac-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'owner',  '{}'),
  ('acacacac-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'admin',  '{}'),
  ('acacacac-0000-0000-0000-000000000001', '33333333-3333-3333-3333-333333333333', 'member', '{city_manager}'),
  ('acacacac-0000-0000-0000-000000000001', '44444444-4444-4444-4444-444444444444', 'member', '{onboarding_agent}'),
  ('acacacac-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'member', '{verification_manager}'),
  ('acacacac-0000-0000-0000-000000000001', '66666666-6666-6666-6666-666666666666', 'member', '{driver_manager}'),
  ('acacacac-0000-0000-0000-000000000001', '77777777-7777-7777-7777-777777777777', 'member', '{delivery_executive}'),
  ('acacacac-0000-0000-0000-000000000001', '88888888-8888-8888-8888-888888888888', 'member', '{receiver_executive}'),
  ('acacacac-0000-0000-0000-000000000001', '12121212-1212-1212-1212-121212121212', 'member', '{recovery_manager}'),
  ('acacacac-0000-0000-0000-000000000001', '13131313-1313-1313-1313-131313131313', 'member', '{maintenance_manager}'),
  ('acacacac-0000-0000-0000-000000000001', '14141414-1414-1414-1414-141414141414', 'member', '{finance}'),
  ('acacacac-0000-0000-0000-000000000001', '15151515-1515-1515-1515-151515151515', 'member', '{commercial}'),
  ('acacacac-0000-0000-0000-000000000001', '16161616-1616-1616-1616-161616161616', 'member', '{}'),
  ('bbbbbbbb-0000-0000-0000-000000000001', '99999999-9999-9999-9999-999999999999', 'owner',  '{}')
on conflict (workspace_id, user_id) do nothing;

-- Attribute definitions (0005's workspace_attributes). Options and member values are filled by I's seeder
-- once the cities/hubs rows exist (track I Task 5).
insert into public.workspace_attributes (workspace_id, key, label, type, options, position) values
  ('acacacac-0000-0000-0000-000000000001', 'hubs',   'Hubs',   'multi_select', '[]', 0),
  ('acacacac-0000-0000-0000-000000000001', 'cities', 'Cities', 'multi_select', '[]', 1)
on conflict (workspace_id, key) do nothing;

-- Quotas (defaults)
insert into public.workspace_quotas (workspace_id) values
  ('acacacac-0000-0000-0000-000000000001'),
  ('bbbbbbbb-0000-0000-0000-000000000001')
on conflict (workspace_id) do nothing;

-- Pending invitation for a sixth user. Local token (64 lower-case hex, as the server's isInviteToken requires); only its sha256 hex is stored.
-- The accept link is /invite/a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90
insert into public.workspace_invitations (workspace_id, email, role, role_keys, attributes, token_hash, invited_by, expires_at)
values ('acacacac-0000-0000-0000-000000000001', 'nina@example.com', 'member', '{onboarding_agent}', '{}',
        encode(extensions.digest('a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', 'sha256'), 'hex'), '33333333-3333-3333-3333-333333333333',
        now() + interval '7 days')
on conflict (workspace_id, email) where accepted_at is null and revoked_at is null
  do update set token_hash = excluded.token_hash, expires_at = excluded.expires_at;

-- Per-workspace schemas for generated tables, owned by wb_ddl (reset does not drop them, so recreate).
drop schema if exists data_acme cascade;
drop schema if exists data_globex_test cascade;
create schema data_acme authorization wb_ddl;
create schema data_globex_test authorization wb_ddl;

-- Platform staff (Track X, 02 §12.9): pat, quinn and vera are members of no workspace. A real deployment creates its first
-- owner with scripts/platform-bootstrap.mjs instead; this seed is for local and CI stacks only.
insert into public.platform_members (user_id, role) values
  ('17171717-1717-1717-1717-171717171717', 'platform_owner'),
  ('18181818-1818-1818-1818-181818181818', 'platform_admin'),
  ('19191919-1919-1919-1919-191919191919', 'platform_viewer')
on conflict (user_id) do nothing;
