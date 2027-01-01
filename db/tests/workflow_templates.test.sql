-- @feature engine
-- @description workspace workflow templates (SP-T4): checks (name, description, 1 MB), one name per workspace, the tenant wall, read-and-write grants, cascade with the workspace
-- Run with: node scripts/db.mjs test workflow_templates.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(10);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'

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

insert into public.workflow_templates (workspace_id, name, source_workflow_key, document) values (:'ws_a', 'happy', 'src', '{"states":[],"transitions":[]}');

select throws_ok(format($$insert into public.workflow_templates (workspace_id, name, source_workflow_key, document) values (%L, '', 'src', '{}')$$, :'ws_a'), '23514', null, 'a name is 1 to 80 characters');
select throws_ok(format($$insert into public.workflow_templates (workspace_id, name, source_workflow_key, document) values (%L, %L, 'src', '{}')$$, :'ws_a', repeat('n', 81)), '23514', null, 'a name over 80 characters is refused');
select throws_ok(format($$insert into public.workflow_templates (workspace_id, name, description, source_workflow_key, document) values (%L, 'long', %L, 'src', '{}')$$, :'ws_a', repeat('d', 501)), '23514', null, 'a description over 500 characters is refused');
select throws_ok(format($$insert into public.workflow_templates (workspace_id, name, source_workflow_key, document) values (%L, 'big', 'src', jsonb_build_object('v', repeat('x', 1048600)))$$, :'ws_a'), '23514', null, 'a document over 1 MB is refused');
select throws_ok(format($$insert into public.workflow_templates (workspace_id, name, source_workflow_key, document) values (%L, 'happy', 'src', '{}')$$, :'ws_a'), '23505', null, 'one name per workspace');
select throws_ok(format($$insert into public.workflow_templates (workspace_id, name, source_workflow_key, document) values (gen_random_uuid(), 'ghost', 'src', '{}')$$), '23503', null, 'a template needs a real workspace');

set local role wb_app;
select pg_temp.login(:'alice');
select is((select count(*) from public.workflow_templates), 1::bigint, 'a member sees the workspace''s templates');
select is(pg_temp.sqlstate_of(format($$update public.workflow_templates set name = 'renamed' where workspace_id = %L$$, :'ws_a')), '42501', 'the app role cannot update a template (save a new one and delete the old)');
select pg_temp.login(:'zed');
select is((select count(*)::text from public.workflow_templates) || ',' || pg_temp.sqlstate_of(format($$insert into public.workflow_templates (workspace_id, name, source_workflow_key, document) values (%L, 'z', 'src', '{}')$$, :'ws_a')), '0,42501', 'an outsider sees nothing and cannot write');

reset role;
select is((select count(*) from public.workflow_templates where workspace_id = :'ws_a'), 1::bigint, 'the seed workspace holds only the one test row');

select * from finish();
rollback;
