-- @feature engine
-- @description saved workflow test samples (SP2-02): checks (name, transition key, size), one name per workflow, the tenant wall, cascade with the workflow
-- Run with: node scripts/db.mjs test workflow_test_samples.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set wf     '0190eeee-0000-7000-8000-0000000000b1'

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

insert into public.workflows (workspace_id, id, key, name) values (:'ws_a', :'wf', 'smp_wf', 'Samples WF');
insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key, row_snapshot, input) values (:'ws_a', :'wf', 'happy', 'approve', '{"name":"Acme"}', '{"x":1}');

select throws_ok(format($$insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key) values (%L, %L, '', 'approve')$$, :'ws_a', :'wf'), '23514', null, 'a name is 1 to 80 characters');
select throws_ok(format($$insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key) values (%L, %L, %L, 'approve')$$, :'ws_a', :'wf', repeat('n', 81)), '23514', null, 'a name over 80 characters is refused');
select throws_ok(format($$insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key) values (%L, %L, 'other', '')$$, :'ws_a', :'wf'), '23514', null, 'a transition key is required');
select throws_ok(format($$insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key, row_snapshot) values (%L, %L, 'big', 'approve', jsonb_build_object('v', repeat('x', 262200)))$$, :'ws_a', :'wf'), '23514', null, 'a sample over 256 KB is refused');
select throws_ok(format($$insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key) values (%L, %L, 'happy', 'approve')$$, :'ws_a', :'wf'), '23505', null, 'one name per workflow');
select throws_ok(format($$insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key) values (%L, gen_random_uuid(), 'ghost', 'approve')$$, :'ws_a'), '23503', null, 'a sample needs a real workflow of the workspace');

set local role wb_app;
select pg_temp.login(:'alice');
select is((select count(*) from public.workflow_test_samples), 1::bigint, 'a member sees the workspace''s samples');
select pg_temp.login(:'zed');
select is((select count(*)::text from public.workflow_test_samples) || ',' || pg_temp.sqlstate_of(format($$insert into public.workflow_test_samples (workspace_id, workflow_id, name, transition_key) values (%L, %L, 'z', 'approve')$$, :'ws_a', :'wf')), '0,42501', 'an outsider sees nothing and cannot write');

reset role;
delete from public.workflows where id = :'wf';
select is((select count(*) from public.workflow_test_samples), 0::bigint, 'samples go with their workflow');

select * from finish();
rollback;
