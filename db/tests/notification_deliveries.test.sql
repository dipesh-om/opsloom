-- @feature integrations
-- @description notification deliveries (CE-I1): status and message-held-while-open checks, one idempotency key per workspace, tenant wall
-- Run with: node scripts/db.mjs test notification_deliveries.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

\set alice  '11111111-1111-1111-1111-111111111111'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set d1     '01900000-0000-7000-8000-0000000e0001'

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

insert into public.notification_deliveries (workspace_id, id, channel, recipient_masked, idempotency_key, message)
values (:'ws_a', :'d1', 'sms', '+91******10', 'k-1', '{"to":"+919000000008","subject":null,"body":"x"}');

-- 1-3 constraints
select throws_ok(format($$insert into public.notification_deliveries (workspace_id, channel, recipient_masked, message) values (%L, 'fax', 'x', '{}')$$, :'ws_a'), '23514', null, 'channel limited to sms, whatsapp, email');
select throws_ok(format($$insert into public.notification_deliveries (workspace_id, channel, recipient_masked, status, message) values (%L, 'sms', 'x', 'bogus', '{}')$$, :'ws_a'), '23514', null, 'status limited to the known states');
select throws_ok(format($$insert into public.notification_deliveries (workspace_id, channel, recipient_masked, purpose, message) values (%L, 'sms', 'x', 'Bad Purpose', '{}')$$, :'ws_a'), '23514', null, 'purpose is a short lowercase label');

-- 4 unique key
select throws_ok(format($$insert into public.notification_deliveries (workspace_id, channel, recipient_masked, idempotency_key, message) values (%L, 'sms', 'x', 'k-1', '{}')$$, :'ws_a'), '23505', null, 'an idempotency key is used once per workspace');
select lives_ok(format($$insert into public.notification_deliveries (workspace_id, channel, recipient_masked, message) values (%L, 'sms', 'x', '{}'), (%L, 'sms', 'x', '{}')$$, :'ws_a', :'ws_a'), 'deliveries without a key are not constrained');

-- 6-8 the message is held exactly while the delivery is open
select throws_ok(format($$insert into public.notification_deliveries (workspace_id, channel, recipient_masked, status, message, finished_at) values (%L, 'sms', 'x', 'sent', '{}', now())$$, :'ws_a'), '23514', null, 'a sent delivery cannot keep its message');
select throws_ok(format($$update public.notification_deliveries set status = 'sent' where workspace_id = %L and id = %L$$, :'ws_a', :'d1'), '23514', null, 'finishing needs the message erased and finished_at set');
select lives_ok(format($$update public.notification_deliveries set status = 'sent', message = null, finished_at = now() where workspace_id = %L and id = %L$$, :'ws_a', :'d1'), 'sent with the message erased and finished_at set is accepted');

-- skipped is a finished state without a message; preferences are keyed per role, purpose and channel
select lives_ok(format($$insert into public.notification_deliveries (workspace_id, channel, recipient_masked, status, finished_at) values (%L, 'sms', '***', 'skipped', now())$$, :'ws_a'), 'a skipped delivery has no message and a finish time');
select throws_ok(format($$insert into public.notification_deliveries (workspace_id, channel, recipient_masked, status, message) values (%L, 'sms', '***', 'skipped', '{}')$$, :'ws_a'), '23514', null, 'a skipped delivery cannot hold a message');
insert into public.notification_preferences (workspace_id, role_key, purpose, channel, enabled) values (:'ws_a', 'member', 'promo', 'sms', false);
select throws_ok(format($$insert into public.notification_preferences (workspace_id, role_key, purpose, channel, enabled) values (%L, 'member', 'promo', 'sms', true)$$, :'ws_a'), '23505', null, 'one preference per role, purpose and channel');

-- security purposes cannot be switched off, whatever writes the row (keep in sync with SECURITY_PURPOSES in @wb/types)
select throws_ok(format($$insert into public.notification_preferences (workspace_id, role_key, purpose, channel, enabled) values (%L, 'member', 'otp', 'sms', false)$$, :'ws_a'), '23514', null, 'otp cannot be disabled');
select throws_ok(format($$insert into public.notification_preferences (workspace_id, role_key, purpose, channel, enabled) values (%L, 'member', 'magic_link.email', 'email', false)$$, :'ws_a'), '23514', null, 'a dotted security sub-purpose cannot be disabled');
select lives_ok(format($$insert into public.notification_preferences (workspace_id, role_key, purpose, channel, enabled) values (%L, 'member', 'otp', 'sms', true), (%L, 'member', 'otpish', 'sms', false)$$, :'ws_a', :'ws_a'), 'enabling a security purpose, and disabling a purpose that only starts with the same letters, are fine');

-- 9-11 tenant wall (wb_app)
set local role wb_app;
select pg_temp.login(:'alice');
select set_config('t.alice_sees', (select count(*)::text from public.notification_deliveries where id = :'d1'), true);
select pg_temp.login(:'zed');
select set_config('t.zed_sees', (select count(*)::text from public.notification_deliveries where id = :'d1'), true);
select set_config('t.zed_insert', pg_temp.sqlstate_of(format($$insert into public.notification_deliveries (workspace_id, channel, recipient_masked, message) values (%L, 'sms', 'x', '{}')$$, :'ws_a')), true);
select set_config('t.zed_prefs', (select count(*)::text from public.notification_preferences) || ',' || pg_temp.sqlstate_of(format($$insert into public.notification_preferences (workspace_id, role_key, purpose, channel, enabled) values (%L, 'admin', 'promo', 'sms', false)$$, :'ws_a')), true);
reset role;
select is(current_setting('t.zed_prefs'), '0,42501', 'preferences: an outsider sees none and cannot write');
select is(current_setting('t.alice_sees'), '1', 'a member of the workspace sees the delivery');
select is(current_setting('t.zed_sees'), '0', 'a user outside the workspace sees none');
select is(current_setting('t.zed_insert'), '42501', 'and cannot write into the workspace');

-- cascade
delete from public.workspaces where id = :'ws_a';
select is((select count(*)::int from public.notification_deliveries where workspace_id = :'ws_a') + (select count(*)::int from public.notification_preferences where workspace_id = :'ws_a'), 0, 'deleting the workspace removes its deliveries and preferences');

select * from finish();
rollback;
