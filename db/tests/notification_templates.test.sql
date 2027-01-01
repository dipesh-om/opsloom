-- @feature integrations
-- @description notification templates (CE-I1): tenant wall, key/channel checks, one draft and one published per template, frozen versions, cascade
-- Run with: node scripts/db.mjs test notification_templates.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(16);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set t1     '01900000-0000-7000-8000-0000000d0001'
\set v1     '01900000-0000-7000-8000-0000000d0011'
\set v2     '01900000-0000-7000-8000-0000000d0012'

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

-- Fixture (postgres): template T in Acme, v1 published, v2 a draft.
insert into public.notification_templates (workspace_id, id, key, channel, name) values (:'ws_a', :'t1', 'otp_code', 'sms', 'OTP');
insert into public.notification_template_versions (workspace_id, id, template_id, version_no, status, body, published_at)
values (:'ws_a', :'v1', :'t1', 1, 'published', 'Code {{code}}', now());
insert into public.notification_template_versions (workspace_id, id, template_id, version_no, status, body)
values (:'ws_a', :'v2', :'t1', 2, 'draft', 'Code {{code}}!');

-- 1-3 constraints
select throws_ok(format($$insert into public.notification_templates (workspace_id, key, channel, name) values (%L, 'Bad Key', 'sms', 'x')$$, :'ws_a'), '23514', null, 'key regex enforced');
select throws_ok(format($$insert into public.notification_templates (workspace_id, key, channel, name) values (%L, 'fax_one', 'fax', 'x')$$, :'ws_a'), '23514', null, 'channel limited to sms, whatsapp, email');
select throws_ok(format($$insert into public.notification_templates (workspace_id, key, channel, name) values (%L, 'otp_code', 'sms', 'dup')$$, :'ws_a'), '23505', null, '(key, channel, locale) is unique per workspace');

-- 4-5 one draft, one published
select throws_ok(format($$insert into public.notification_template_versions (workspace_id, template_id, version_no, status, body) values (%L, %L, 3, 'draft', 'x')$$, :'ws_a', :'t1'), '23505', null, 'a second draft is refused');
select throws_ok(format($$insert into public.notification_template_versions (workspace_id, template_id, version_no, status, body, published_at) values (%L, %L, 3, 'published', 'x', now())$$, :'ws_a', :'t1'), '23505', null, 'a second published version is refused');

-- 6-9 frozen
select throws_ok(format($$update public.notification_template_versions set body = 'x' where workspace_id = %L and id = %L$$, :'ws_a', :'v1'), 'PT409', 'not_draft', 'a published body is frozen');
select lives_ok(format($$update public.notification_template_versions set body = 'edited' where workspace_id = %L and id = %L$$, :'ws_a', :'v2'), 'a draft can be edited');
select lives_ok(format($$update public.notification_template_versions set status = 'retired' where workspace_id = %L and id = %L$$, :'ws_a', :'v1'), 'published → retired changes only the status');
select throws_ok(format($$update public.notification_template_versions set body = 'x' where workspace_id = %L and id = %L$$, :'ws_a', :'v1'), 'PT409', 'not_draft', 'a retired version is frozen too');

-- 9b-9d draft identity and a draft cannot skip to retired
select throws_ok(format($$update public.notification_template_versions set version_no = 7 where workspace_id = %L and id = %L$$, :'ws_a', :'v2'), 'PT409', 'version_identity_locked', 'a draft keeps its version number');
select throws_ok(format($$update public.notification_template_versions set template_id = gen_random_uuid() where workspace_id = %L and id = %L$$, :'ws_a', :'v2'), 'PT409', 'version_identity_locked', 'a draft stays with its template');
select throws_ok(format($$update public.notification_template_versions set status = 'retired' where workspace_id = %L and id = %L$$, :'ws_a', :'v2'), '23514', null, 'a draft cannot go straight to retired (no publish time)');

-- 10-12 tenant wall (wb_app): values captured under the role, asserted after reset
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.alice_sees', (select count(*)::text from public.notification_templates where id = :'t1'), true);
select set_config('t.alice_versions', (select count(*)::text from public.notification_template_versions where template_id = :'t1'), true);
select pg_temp.login(:'zed');
select set_config('t.zed_sees', (select count(*)::text from public.notification_templates where id = :'t1') || ',' || (select count(*)::text from public.notification_template_versions where template_id = :'t1'), true);
select set_config('t.zed_insert', pg_temp.sqlstate_of(format($$insert into public.notification_templates (workspace_id, key, channel, name) values (%L, 'sneaky', 'sms', 'x')$$, :'ws_a')), true);
reset role;
select is(current_setting('t.alice_sees') || ',' || current_setting('t.alice_versions'), '1,2', 'a member of the workspace sees the template and both versions');
select is(current_setting('t.zed_sees'), '0,0', 'a user outside the workspace sees neither');
select is(current_setting('t.zed_insert'), '42501', 'and cannot write into the workspace');

-- 13 cascade
delete from public.notification_templates where workspace_id = :'ws_a' and id = :'t1';
select is((select count(*)::int from public.notification_template_versions where template_id = :'t1'), 0, 'deleting the template removes its versions');

select * from finish();
rollback;
