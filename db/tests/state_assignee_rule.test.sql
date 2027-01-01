-- @feature engine
-- @description a state's assignee rule (SP3-00 R9-0): nullable jsonb, an object when set
-- Run with: node scripts/db.mjs test state_assignee_rule.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(4);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set wf     '01900000-0000-7000-8000-00000000e001'
\set v1     '01900000-0000-7000-8000-00000000e101'
\set s1     '01900000-0000-7000-8000-00000000e201'

insert into public.workflows (workspace_id, id, key, name) values (:'ws_a', :'wf', 'ar_w', 'Assignee rule W');
insert into public.workflow_versions (workspace_id, id, workflow_id, version) values (:'ws_a', :'v1', :'wf', 1);
insert into public.states (workspace_id, id, version_id, key, name, kind) values (:'ws_a', :'s1', :'v1', 'start', 'Start', 'initial');

select is((select assignee_rule from public.states where id = :'s1'), null::jsonb, 'a state has no rule by default');
select lives_ok(format($$update public.states set assignee_rule = '{"kind":"role","roleKey":"owner","onEmpty":{"kind":"unassigned"}}' where id = %L$$, :'s1'), 'an object is stored');
select throws_ok(format($$update public.states set assignee_rule = '[1]' where id = %L$$, :'s1'), '23514', null, 'an array is refused');
select throws_ok(format($$update public.states set assignee_rule = '"owner"' where id = %L$$, :'s1'), '23514', null, 'a string is refused');

select * from finish();
rollback;
