-- @feature integrations
-- @description per-member notification opt-outs (SP1-06c): checks (security purposes, dotted sub-purposes, lookalikes), key, own-rows wall on top of the tenant wall, the definer lookup, cascade
-- Run with: node scripts/db.mjs test notification_user_preferences.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(15);

\set alice  '11111111-1111-1111-1111-111111111111'
\set bob    '22222222-2222-2222-2222-222222222222'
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

insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (:'ws_a', :'alice', 'promo', 'sms', false);

-- 1-4 checks
select throws_ok(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'promo', 'fax', false)$$, :'ws_a', :'alice'), '23514', null, 'channel limited to sms, whatsapp, email');
select throws_ok(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'Bad Purpose', 'sms', false)$$, :'ws_a', :'alice'), '23514', null, 'purpose is a short lowercase label');
select throws_ok(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'promo', 'sms', true)$$, :'ws_a', :'alice'), '23505', null, 'one row per member, purpose and channel');
select throws_ok(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'x', 'sms', false), (%L, %L, 'x', 'sms', false)$$, :'ws_a', :'alice', :'ws_a', :'alice'), '23505', null, 'the key is workspace, member, purpose, channel');

-- 5-8 security purposes cannot be switched off, whatever writes the row (keep in sync with SECURITY_PURPOSES in @wb/types)
select throws_ok(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'otp', 'sms', false)$$, :'ws_a', :'alice'), '23514', null, 'otp cannot be disabled');
select throws_ok(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'magic_link.email', 'email', false)$$, :'ws_a', :'alice'), '23514', null, 'a dotted security sub-purpose cannot be disabled');
select throws_ok(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'login.magic', 'email', false)$$, :'ws_a', :'alice'), '23514', null, 'login.magic cannot be disabled');
select lives_ok(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'otp', 'sms', true), (%L, %L, 'otpish', 'sms', false)$$, :'ws_a', :'alice', :'ws_a', :'alice'), 'enabling a security purpose, and disabling one that only starts with the same letters, are fine');

-- bob has one row of his own, written as himself below; alice's row exists from the setup above
set local role wb_app;
select pg_temp.login(:'bob');
select set_config('t.bob_write', pg_temp.sqlstate_of(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'news', 'email', false)$$, :'ws_a', :'bob')), true);
select set_config('t.bob_sees', (select string_agg(user_id::text || ':' || purpose, ',' order by purpose) from public.notification_user_preferences), true);
select set_config('t.bob_as_alice', pg_temp.sqlstate_of(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'x2', 'sms', false)$$, :'ws_a', :'alice')), true);
with u as (update public.notification_user_preferences set enabled = false where user_id = :'alice' returning 1)
select set_config('t.bob_update_alice', (select count(*)::text from u), true);
with d as (delete from public.notification_user_preferences where user_id = :'alice' returning 1)
select set_config('t.bob_delete_alice', (select count(*)::text from d), true);
select set_config('t.bob_muted_alice', (select private.user_notification_muted(:'ws_a', :'alice', 'promo', 'sms'))::text, true);
select set_config('t.bob_muted_other', (select private.user_notification_muted(:'ws_a', :'alice', 'never', 'sms'))::text, true);
select pg_temp.login(:'zed');
select set_config('t.zed_sees', (select count(*)::text from public.notification_user_preferences), true);
select set_config('t.zed_write', pg_temp.sqlstate_of(format($$insert into public.notification_user_preferences (workspace_id, user_id, purpose, channel, enabled) values (%L, %L, 'x3', 'sms', false)$$, :'ws_a', :'zed')), true);
select set_config('t.zed_muted', (select private.user_notification_muted(:'ws_a', :'alice', 'promo', 'sms'))::text, true);
reset role;

select is(current_setting('t.bob_write'), 'ok', 'a member writes their own row');
select is(current_setting('t.bob_sees'), :'bob' || ':news', 'and sees only their own rows, never a colleague''s');
select is(current_setting('t.bob_as_alice'), '42501', 'a member cannot write a row for someone else');
select is(current_setting('t.bob_update_alice') || ',' || current_setting('t.bob_delete_alice'), '0,0', 'nor change or remove a colleague''s rows');
select is(current_setting('t.bob_muted_alice') || ',' || current_setting('t.bob_muted_other'), 'true,false', 'the definer lookup answers for a colleague (enqueue path) with a yes/no only');
select is(current_setting('t.zed_sees') || ',' || current_setting('t.zed_write') || ',' || current_setting('t.zed_muted'), '0,42501,false', 'an outsider sees nothing, cannot write, and the lookup says no');

-- cascade
delete from public.workspaces where id = :'ws_a';
select is((select count(*)::int from public.notification_user_preferences where workspace_id = :'ws_a'), 0, 'deleting the workspace removes the opt-outs');

select * from finish();
rollback;
