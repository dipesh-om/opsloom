-- @feature reports
-- @description reports.built_blank (the k_min blanking a live build was made with): shape, default, and the tenant wall on it
-- Run with: node scripts/db.mjs test reports_built_blank.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

\set alice  '11111111-1111-1111-1111-111111111111'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set r_own  '01900000-0000-7000-8000-0000000e0201'
\set r_far  '01900000-0000-7000-8000-0000000e0202'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;

insert into public.reports (id, workspace_id, key, name, definition, status)
values (:'r_own', :'ws_a', 'bb_own', 'Own', '{}', 'ready'), (:'r_far', :'globex', 'bb_far', 'Far', '{}', 'ready');
update public.reports set built_blank = '{"k":5,"keys":["total"]}'::jsonb where id in (:'r_own', :'r_far');

select is((select data_type from information_schema.columns where table_schema = 'public' and table_name = 'reports' and column_name = 'built_blank'),
          'jsonb', 'built_blank is jsonb');
select is((select is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'reports' and column_name = 'built_blank'),
          'YES', 'built_blank is nullable: null is a build made without blanking');
select is((select column_default from information_schema.columns where table_schema = 'public' and table_name = 'reports' and column_name = 'built_blank'),
          null, 'built_blank has no default: a new report has no build, so no blanking');
select is((select built_blank from public.reports where id = :'r_own'), '{"k":5,"keys":["total"]}'::jsonb, 'it stores the k and the overridden measure keys the swap wrote');

set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.own', (select built_blank::text from public.reports where id = :'r_own'), true);
select set_config('t.far', (select count(*) from public.reports where id = :'r_far')::text, true);
update public.reports set built_blank = null where id = :'r_far';
reset role;
select is(current_setting('t.own'), '{"k": 5, "keys": ["total"]}', 'a member reads the built_blank of a report of their own workspace');
select is(current_setting('t.far')::int, 0, 'the built_blank of another workspace report is not readable');
select is((select built_blank from public.reports where id = :'r_far'), '{"k":5,"keys":["total"]}'::jsonb, 'nor can it be cleared across the tenant wall');

select * from finish();
rollback;
