-- @feature security
-- @description is_member branch (c): live grant + read-only transaction only; hidden-columns decisions; no implicit platform access
-- Run with: node scripts/db.mjs test break_glass_rls.test.sql   (expects the seed; everything is rolled back)
-- The file runs in one transaction: read-write cases come first, then `set transaction read only` (allowed at any
-- point, never reversible) and the read-only cases follow.
begin;
create sequence private.bg_probe_seq;  -- nextval needs a non-temporary sequence (the app has none: ids are uuid v7)
grant usage on sequence private.bg_probe_seq to wb_app;
create extension if not exists pgtap with schema extensions;
-- dblink: a second connection that logs in as wb_service (worker claims, system audit actions). Rolled back with the file.
create extension if not exists dblink with schema extensions;
select plan(99);

\set alice  '11111111-1111-1111-1111-111111111111'
\set bob    '22222222-2222-2222-2222-222222222222'
\set pat    '17171717-1717-1717-1717-171717171717'
\set quinn  '18181818-1818-1818-1818-181818181818'
\set vera   '19191919-1919-1919-1919-191919191919'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set dws    'cccccccc-0000-0000-0000-0000000000d1'
\set dws2   'cccccccc-0000-0000-0000-0000000000d2'
\set dws3   'cccccccc-0000-0000-0000-0000000000d3'

create function pg_temp.claims(p_uid uuid, p_bg text default null) returns void language sql as $$
  select set_config('request.jwt.claims',
    (json_build_object('sub', p_uid, 'role', 'authenticated') :: jsonb || case when p_bg is null then '{}'::jsonb else jsonb_build_object('wb_bg', p_bg) end)::text, true);
$$;
create function pg_temp.err_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

-- ---------------------------------------------------------------------------
-- fixtures (as postgres)
-- ---------------------------------------------------------------------------
insert into identity.users (id, email, email_verified, name)
select t.id, t.name || '@example.com', true, t.name
from (values (:'pat'::uuid, 'pat'), (:'quinn'::uuid, 'quinn'), (:'vera'::uuid, 'vera')) as t(id, name)
on conflict (id) do nothing;
insert into public.platform_members (user_id, role)
values (:'pat', 'platform_owner'), (:'quinn', 'platform_admin'), (:'vera', 'platform_viewer')
on conflict (user_id) do update set role = excluded.role;
-- bob: an admin member of Globex (workspace role admin: manage_workspace), not a platform member
insert into public.workspace_members (workspace_id, user_id, role) values (:'globex', :'bob', 'admin');
insert into public.workspaces (id, name, slug, key, owner_id) values (:'dws3', 'Member-holder probe', 'member-holder-probe', 'member_holder_probe', :'alice');
-- quinn is also a plain member of a workspace for which they hold a revoked grant (plain membership must not revive a bg tx)
insert into public.workspace_members (workspace_id, user_id, role) values (:'dws3', :'quinn', 'member');
insert into public.platform_access_grants (workspace_id, id, user_id, reason, created_at, expires_at, revoked_at, include_hidden) values
  (:'dws3', '0190bbbb-0000-7000-8000-0000000000e1', :'quinn', 'revoked grant, quinn is also a member', now() - interval '30 minutes', now() + interval '30 minutes', now(), 'none');
insert into public.jobs (workspace_id, kind, queue, idempotency_key, payload) values (:'globex', 'invoke', 'wb_jobs', 'bg-probe-1', '{}');
insert into public.workspaces (id, name, slug, key, owner_id, status, purge_after, status_changed_at)
values (:'dws', 'Deleting probe', 'deleting-probe', 'deleting_probe', :'alice', 'deleting', now() + interval '1 day', now());

-- a deleting workspace whose purge is due, with rows to purge; and one workspace-side audit row, job and notification per tenant
insert into public.workspaces (id, name, slug, key, owner_id, status, purge_after, status_changed_at)
values (:'dws2', 'Due probe', 'due-probe', 'due_probe', :'alice', 'deleting', now() - interval '1 hour', now() - interval '2 hours');
insert into public.notifications (workspace_id, user_id, kind, title) values
  (:'dws2', :'alice', 'notify', 'purge me 1'), (:'dws2', :'alice', 'notify', 'purge me 2'), (:'globex', :'zed', 'notify', 'keep me');
insert into public.audit_log (workspace_id, actor_id, action, target_type, target_id, data, request_id) values
  (:'globex', :'zed', 'probe.bg', 'probe', 'g', '{}', 'bg-audit-g'), (:'ws_a', :'alice', 'probe.bg', 'probe', 'c', '{}', 'bg-audit-c');
insert into public.jobs (workspace_id, kind, queue, idempotency_key, payload) values (:'ws_a', 'invoke', 'wb_jobs', 'bg-probe-2', '{}');

-- read-only phase grants (ids 0190bbbb-...-00NN)
insert into public.platform_access_grants (workspace_id, id, user_id, reason, created_at, expires_at, revoked_at, include_hidden) values
  (:'globex', '0190bbbb-0000-7000-8000-000000000001', :'quinn', 'live grant, quinn on globex', now(), now() + interval '60 minutes', null, 'none'),
  (:'globex', '0190bbbb-0000-7000-8000-000000000002', :'quinn', 'expired grant, quinn on globex', now() - interval '3 hours', now() - interval '1 hour', null, 'none'),
  (:'globex', '0190bbbb-0000-7000-8000-000000000003', :'quinn', 'revoked grant, quinn on globex', now() - interval '30 minutes', now() + interval '30 minutes', now(), 'none'),
  (:'globex', '0190bbbb-0000-7000-8000-000000000004', :'pat', 'live grant, pat the owner', now(), now() + interval '60 minutes', null, 'none'),
  (:'globex', '0190bbbb-0000-7000-8000-000000000005', :'vera', 'live grant of a demoted holder', now(), now() + interval '60 minutes', null, 'none'),
  (:'dws', '0190bbbb-0000-7000-8000-000000000006', :'quinn', 'live grant on a deleting workspace', now(), now() + interval '60 minutes', null, 'none'),
  (:'ws_a', '0190bbbb-0000-7000-8000-000000000007', :'quinn', 'live grant, quinn on acme', now(), now() + interval '60 minutes', null, 'none');
-- read-write phase grants (ids 0190cccc-...-00NN): hidden-columns states and revoke targets
insert into public.platform_access_grants (workspace_id, id, user_id, reason, created_at, expires_at, revoked_at, include_hidden, include_hidden_requested_at) values
  (:'globex', '0190cccc-0000-7000-8000-000000000001', :'quinn', 'hidden none, to be requested', now(), now() + interval '60 minutes', null, 'none', null),
  (:'globex', '0190cccc-0000-7000-8000-000000000002', :'quinn', 'hidden pending, to approve', now(), now() + interval '60 minutes', null, 'pending', now()),
  (:'globex', '0190cccc-0000-7000-8000-000000000003', :'quinn', 'hidden approved, to withdraw', now(), now() + interval '60 minutes', null, 'approved', now()),
  (:'globex', '0190cccc-0000-7000-8000-000000000004', :'quinn', 'hidden refused already', now(), now() + interval '60 minutes', null, 'refused', now()),
  (:'globex', '0190cccc-0000-7000-8000-000000000005', :'quinn', 'hidden pending, to refuse', now(), now() + interval '60 minutes', null, 'pending', now()),
  (:'globex', '0190cccc-0000-7000-8000-000000000006', :'quinn', 'hidden none, untouched', now(), now() + interval '60 minutes', null, 'none', null),
  (:'globex', '0190cccc-0000-7000-8000-000000000007', :'quinn', 'hidden pending but expired', now() - interval '3 hours', now() - interval '1 hour', null, 'pending', now() - interval '2 hours'),
  (:'globex', '0190cccc-0000-7000-8000-000000000008', :'quinn', 'hidden pending, other tenant check', now(), now() + interval '60 minutes', null, 'pending', now()),
  (:'globex', '0190cccc-0000-7000-8000-000000000011', :'quinn', 'revoke target one (holder)', now(), now() + interval '60 minutes', null, 'approved', now()),
  (:'globex', '0190cccc-0000-7000-8000-000000000012', :'quinn', 'revoke target two (platform admin)', now(), now() + interval '60 minutes', null, 'none', null),
  (:'globex', '0190cccc-0000-7000-8000-000000000013', :'quinn', 'revoke target three (owner)', now(), now() + interval '60 minutes', null, 'none', null),
  (:'globex', '0190cccc-0000-7000-8000-000000000014', :'quinn', 'revoke target four (admin member)', now(), now() + interval '60 minutes', null, 'none', null),
  (:'globex', '0190cccc-0000-7000-8000-000000000015', :'quinn', 'revoke target five (stranger)', now(), now() + interval '60 minutes', null, 'none', null),
  (:'globex', '0190cccc-0000-7000-8000-000000000016', :'quinn', 'revoke target six (viewer)', now(), now() + interval '60 minutes', null, 'none', null),
  (:'globex', '0190cccc-0000-7000-8000-000000000021', :'quinn', 'hidden approved, live (hidden_ok)', now(), now() + interval '60 minutes', null, 'approved', now()),
  (:'globex', '0190cccc-0000-7000-8000-000000000022', :'zed', 'owner holds a grant and cannot decide it', now(), now() + interval '60 minutes', null, 'pending', now());

-- =============================================================================
-- READ-WRITE PHASE
-- =============================================================================

-- 1-2 no grant, no read: a platform owner is not a member of anything
set local role wb_app;
select pg_temp.claims(:'pat');
select set_config('t.n1', (select count(*) from public.workspace_members where workspace_id = :'globex')::text || ','
  || (select count(*) from public.jobs)::text || ',' || private.is_member(:'globex')::text, true);
-- 2 a live grant in a read-write transaction is not membership (branch (c) needs transaction_read_only)
select pg_temp.claims(:'quinn', '0190bbbb-0000-7000-8000-000000000001');
select set_config('t.n2', (select count(*) from public.workspace_members where workspace_id = :'globex')::text || ','
  || private.is_member(:'globex')::text, true);
reset role;
select is(current_setting('t.n1'), '0,0,false', 'platform_owner without a grant sees zero member rows and zero jobs');
select is(current_setting('t.n2'), '0,false', 'live grant in a read-write transaction is not membership');

-- 3 private.break_glass_grant
set local role wb_app;
select pg_temp.claims(:'quinn');
select set_config('t.bg1', (select concat_ws('/', workspace_id::text, slug, include_hidden::text, include_hidden_state)
                            from private.break_glass_grant('0190bbbb-0000-7000-8000-000000000001')), true);
select set_config('t.bg2', (select concat_ws('/', include_hidden::text, include_hidden_state)
                            from private.break_glass_grant('0190cccc-0000-7000-8000-000000000003')), true);
select set_config('t.bg3', (select concat_ws('/', include_hidden::text, include_hidden_state)
                            from private.break_glass_grant('0190cccc-0000-7000-8000-000000000002')), true);
select set_config('t.bg4', (select concat_ws('/', include_hidden::text, include_hidden_state)
                            from private.break_glass_grant('0190cccc-0000-7000-8000-000000000004')), true);
select set_config('t.bg5', (select count(*) from private.break_glass_grant('0190bbbb-0000-7000-8000-000000000002'))::text || ','
  || (select count(*) from private.break_glass_grant('0190bbbb-0000-7000-8000-000000000003'))::text || ','
  || (select count(*) from private.break_glass_grant('0190bbbb-0000-7000-8000-000000000006'))::text || ','
  || (select count(*) from private.break_glass_grant('0190bbbb-0000-7000-8000-000000000004'))::text || ','
  || (select count(*) from private.break_glass_grant('0190bbbb-0000-7000-8000-000000000005'))::text || ','
  || (select count(*) from private.break_glass_grant('00000000-0000-7000-8000-000000000000'))::text, true);
select pg_temp.claims(:'pat');
select set_config('t.bg6', (select count(*) from private.break_glass_grant('0190bbbb-0000-7000-8000-000000000001'))::text || ','
  || (select count(*) from private.break_glass_grant('0190bbbb-0000-7000-8000-000000000004'))::text, true);
select pg_temp.claims(:'vera');
select set_config('t.bg7', (select count(*) from private.break_glass_grant('0190bbbb-0000-7000-8000-000000000005'))::text, true);
reset role;
select is(current_setting('t.bg1'), :'globex' || '/globex-test/false/none', 'break_glass_grant: the holder''s live grant returns its workspace (hidden false)');
select is(current_setting('t.bg2'), 'true/approved', 'break_glass_grant: include_hidden is true only for approved on a live grant');
select is(current_setting('t.bg3'), 'false/pending', 'break_glass_grant: a pending flag is false, state pending');
select is(current_setting('t.bg4'), 'false/refused', 'break_glass_grant: a refused flag is false, state refused');
select is(current_setting('t.bg5'), '0,0,0,0,0,0', 'break_glass_grant: expired, revoked, deleting workspace, another holder''s, demoted holder''s and unknown grants return no row');
select is(current_setting('t.bg6'), '0,1', 'break_glass_grant: a grant replayed by another user returns nothing; the owner''s own grant works (rank admin is met by owner)');
select is(current_setting('t.bg7'), '0', 'break_glass_grant: a holder demoted to viewer stops at once (grant not revoked)');

-- 4 platform_request_hidden
set local role wb_app;
select pg_temp.claims(:'pat');
select set_config('t.rq1', pg_temp.err_of($$select private.platform_request_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000001')$$), true);
select pg_temp.claims(:'vera');
select set_config('t.rq2', pg_temp.err_of($$select private.platform_request_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190bbbb-0000-7000-8000-000000000005')$$), true);
select pg_temp.claims(:'quinn');
select set_config('t.rq3', pg_temp.err_of($$select private.platform_request_hidden('acacacac-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000001')$$), true);
select set_config('t.rq4', pg_temp.err_of($$select private.platform_request_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000001')$$), true);
select set_config('t.rq5', pg_temp.err_of($$select private.platform_request_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000001')$$), true);
select set_config('t.rq6', pg_temp.err_of($$select private.platform_request_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000004')$$), true);
select set_config('t.rq7', pg_temp.err_of($$select private.platform_request_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000007')$$), true);
select set_config('t.rq8', pg_temp.err_of($$select private.platform_request_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190bbbb-0000-7000-8000-000000000003')$$), true);
select set_config('t.rq9', pg_temp.err_of($$select private.platform_request_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000003')$$), true);
reset role;
select is(current_setting('t.rq1'), 'PT404:not_found', 'request_hidden by someone other than the holder: PT404 not_found');
select is(left(current_setting('t.rq2'), 5), '42501', 'request_hidden by a holder who is only a viewer now: 42501');
select is(current_setting('t.rq3'), 'PT404:not_found', 'request_hidden with the wrong workspace for the grant: PT404, the grant is unchanged');
select is(current_setting('t.rq4'), 'ok', 'request_hidden: none -> pending');
select is((select include_hidden || '/' || (include_hidden_requested_at is not null)::text from public.platform_access_grants
           where id = '0190cccc-0000-7000-8000-000000000001'), 'pending/true', 'the grant is pending with a request time');
select is(current_setting('t.rq5'), 'PT409:not_pending', 'request_hidden again (pending): PT409 not_pending');
select is(current_setting('t.rq6'), 'PT409:not_pending', 'request_hidden on a refused grant: PT409 not_pending');
select is(current_setting('t.rq7'), 'PT403:break_glass_expired', 'request_hidden on an expired grant: PT403 break_glass_expired');
select is(current_setting('t.rq8'), 'PT403:break_glass_expired', 'request_hidden on a revoked grant: PT403 break_glass_expired');
select is(current_setting('t.rq9'), 'PT409:not_pending', 'request_hidden on an approved grant: PT409 not_pending');

-- 5 platform_decide_hidden: who may decide
set local role wb_app;
select pg_temp.claims(:'quinn');          -- the holder, a platform admin, not a workspace owner
select set_config('t.dc1', left(pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000002', 'approve', null, 'req-dc1')$$), 5), true);
select pg_temp.claims(:'bob');            -- admin member of Globex with manage_workspace, not the owner
select set_config('t.dc2', left(pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000002', 'approve', null, 'req-dc2')$$), 5), true);
select pg_temp.claims(:'alice');          -- owner of Acme: a member of another workspace
select set_config('t.dc3', left(pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000002', 'approve', null, 'req-dc3')$$), 5), true);
select set_config('t.dc4', pg_temp.err_of($$select private.platform_decide_hidden('acacacac-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000002', 'approve', null, 'req-dc4')$$), true);
select pg_temp.claims(:'zed');            -- owner of Globex
select set_config('t.dc5', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190bbbb-0000-7000-8000-000000000007', 'approve', null, 'req-dc5')$$), true);
select set_config('t.dc6', pg_temp.err_of($$select private.platform_decide_hidden('acacacac-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000002', 'approve', null, 'req-dc6')$$), true);
reset role;
select is(current_setting('t.dc1') || ',' || current_setting('t.dc2') || ',' || current_setting('t.dc3'), '42501,42501,42501',
  'decide_hidden: the holder, an admin member with manage_workspace and a member of another workspace get 42501');
select is(current_setting('t.dc4'), 'PT404:not_found', 'decide_hidden: the owner of workspace A passing A with a grant of B: PT404 not_found');
select is(left(current_setting('t.dc5'), 11), 'PT404:not_f', 'decide_hidden: the owner of Globex passing Globex with a Acme grant: PT404 not_found');
select is(left(current_setting('t.dc6'), 5), '42501', 'decide_hidden: the owner of Globex passing Acme is not an owner there: 42501');
select is((select include_hidden from public.platform_access_grants where id = '0190cccc-0000-7000-8000-000000000002'), 'pending',
  'none of those decisions changed the grant');

-- 6 decide_hidden: decisions, states, audit
set local role wb_app;
select pg_temp.claims(:'zed');
select set_config('t.dd1', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000002', 'approve', 'looks fine', 'req-dd1')$$), true);
select set_config('t.dd2', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000006', 'approve', null, 'req-dd2')$$), true);
select set_config('t.dd3', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000004', 'approve', null, 'req-dd3')$$), true);
select set_config('t.dd4', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000007', 'approve', null, 'req-dd4')$$), true);
select set_config('t.dd5', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000003', 'withdraw', 'no longer needed', 'req-dd5')$$), true);
select set_config('t.dd6', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000005', 'refuse', 'not needed', 'req-dd6')$$), true);
select set_config('t.dd7', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000008', 'withdraw', 'x', 'req-dd7')$$), true);
select set_config('t.dd8', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000008', 'maybe', 'x', 'req-dd8')$$), true);
select set_config('t.dd9', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000002', 'approve', null, 'req-dd9')$$), true);
reset role;
select is(current_setting('t.dd1'), 'ok', 'decide_hidden: the workspace owner approves a pending grant');
select is((select include_hidden || '/' || include_hidden_decided_by::text || '/' || include_hidden_reason
           from public.platform_access_grants where id = '0190cccc-0000-7000-8000-000000000002'),
  'approved/' || :'zed' || '/looks fine', 'the grant is approved, decided by the owner, with the reason');
select is(current_setting('t.dd2'), 'PT409:not_pending', 'decide_hidden: approve on none: not_pending');
select is(current_setting('t.dd3'), 'PT409:not_pending', 'decide_hidden: approve on refused: not_pending');
select is(current_setting('t.dd4'), 'PT409:not_pending', 'decide_hidden: approve on an expired grant: not_pending');
select is(current_setting('t.dd5') || ',' || (select include_hidden from public.platform_access_grants where id = '0190cccc-0000-7000-8000-000000000003'),
  'ok,refused', 'decide_hidden: withdraw turns an approval into refused');
select is(current_setting('t.dd6') || ',' || (select include_hidden from public.platform_access_grants where id = '0190cccc-0000-7000-8000-000000000005'),
  'ok,refused', 'decide_hidden: refuse a pending request');
select is(current_setting('t.dd7') || ',' || current_setting('t.dd8'), 'PT409:not_pending,PT409:not_pending',
  'decide_hidden: withdraw on pending and an unknown decision are not_pending');
select is(current_setting('t.dd9'), 'PT409:not_pending', 'decide_hidden: approve again on an approved grant: not_pending');
select is((select string_agg(action, ',' order by action) || '/' || min(actor_id::text) || '/' || min(workspace_id::text) from public.platform_audit_log
           where request_id in ('req-dd1', 'req-dd5', 'req-dd6')),
  'platform.break_glass.hidden_approved,platform.break_glass.hidden_refused,platform.break_glass.hidden_withdrawn/' || :'zed' || '/' || :'globex',
  'a decision writes one platform audit row each, with the owner (not a platform member) as actor');
select is((select string_agg(action, ',' order by action) || '/' || min(actor_id::text) from public.audit_log
           where request_id in ('req-dd1', 'req-dd5', 'req-dd6') and workspace_id = :'globex'),
  'platform.break_glass.hidden_approved,platform.break_glass.hidden_refused,platform.break_glass.hidden_withdrawn/' || :'zed',
  'and one workspace audit row each');
select is((select count(*)::int from public.platform_audit_log where request_id in ('req-dd2', 'req-dd3', 'req-dd4', 'req-dd7', 'req-dd8', 'req-dd9')), 0,
  'refused decisions write no audit row');

-- 7 platform_revoke_access
set local role wb_app;
select pg_temp.claims(:'quinn');
select set_config('t.rv1', pg_temp.err_of($$select private.platform_revoke_access('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000011', 'finished the investigation', 'req-rv1')$$), true);
select set_config('t.rv1b', pg_temp.err_of($$select private.platform_revoke_access('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000011', 'finished the investigation', 'req-rv1b')$$), true);
select pg_temp.claims(:'pat');
select set_config('t.rv2', pg_temp.err_of($$select private.platform_revoke_access('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000012', 'ending it early', 'req-rv2')$$), true);
select pg_temp.claims(:'zed');
select set_config('t.rv3', pg_temp.err_of($$select private.platform_revoke_access('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000013', 'owner revokes', 'req-rv3')$$), true);
select pg_temp.claims(:'bob');
select set_config('t.rv4', pg_temp.err_of($$select private.platform_revoke_access('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000014', 'admin member revokes', 'req-rv4')$$), true);
select pg_temp.claims(:'alice');
select set_config('t.rv5', left(pg_temp.err_of($$select private.platform_revoke_access('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000015', 'stranger', 'req-rv5')$$), 5), true);
select set_config('t.rv5b', pg_temp.err_of($$select private.platform_revoke_access('acacacac-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000015', 'wrong workspace', 'req-rv5b')$$), true);
select pg_temp.claims(:'vera');
select set_config('t.rv6', left(pg_temp.err_of($$select private.platform_revoke_access('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000016', 'viewer', 'req-rv6')$$), 5), true);
reset role;
select is(current_setting('t.rv1') || ',' || current_setting('t.rv1b'), 'ok,ok', 'revoke_access: the holder may revoke, and repeating it is a no-op');
select is(current_setting('t.rv2') || ',' || current_setting('t.rv3') || ',' || current_setting('t.rv4'), 'ok,ok,ok',
  'revoke_access: any platform admin or owner, the workspace owner and a workspace admin member may revoke');
select is(current_setting('t.rv5') || ',' || current_setting('t.rv6'), '42501,42501', 'revoke_access: a stranger and a viewer may not');
select is(current_setting('t.rv5b'), 'PT404:not_found', 'revoke_access: the wrong workspace for the grant: PT404 not_found');
select is((select count(*)::int from public.platform_access_grants where id in
           ('0190cccc-0000-7000-8000-000000000011', '0190cccc-0000-7000-8000-000000000012', '0190cccc-0000-7000-8000-000000000013', '0190cccc-0000-7000-8000-000000000014')
             and revoked_at is not null), 4, 'the four authorised revokes took effect');
select is((select count(*)::int from public.platform_access_grants where id in ('0190cccc-0000-7000-8000-000000000015', '0190cccc-0000-7000-8000-000000000016')
             and revoked_at is not null), 0, 'the refused ones did not');
select is((select revoked_by::text || '/' || revoke_reason from public.platform_access_grants where id = '0190cccc-0000-7000-8000-000000000013'),
  :'zed' || '/owner revokes', 'a workspace-side revoke is recorded with the owner and the reason');
select is((select count(*)::int || '/' || min(data ->> 'includeHidden') from public.platform_audit_log
           where action = 'platform.break_glass.revoked' and request_id = 'req-rv1'), '1/approved',
  'revoke writes platform.break_glass.revoked (with data.includeHidden) to the platform log, once');
select is((select count(*)::int from public.platform_audit_log where request_id = 'req-rv1b'), 0, 'an idempotent repeat writes no second audit row');
select is((select count(*)::int from public.audit_log where action = 'platform.break_glass.revoked' and workspace_id = :'globex'
             and request_id in ('req-rv1', 'req-rv2', 'req-rv3', 'req-rv4')), 4, 'and to the workspace audit log');
select is((select actor_id::text from public.platform_audit_log where request_id = 'req-rv3'), :'zed',
  'a workspace-side revoke by a non-platform owner is recorded in the platform log, actor the owner');

-- 8 purge and system audit under claims (the positive paths need committed data and live in the integration specs)
set local role wb_app;
select pg_temp.claims(:'alice');
select set_config('t.pg1', left(pg_temp.err_of(format($$select private.platform_purge_workspace(%L)$$, :'ws_a')), 5), true);
select set_config('t.pg2', left(pg_temp.err_of(format($$select private.platform_purge_batch(%L, 'public.audit_log'::regclass, 10)$$, :'ws_a')), 5), true);
select set_config('request.jwt.claims', format('{"role":"wb_worker","workspace_id":"%s"}', :'ws_a'), true);
select set_config('t.pg3', left(pg_temp.err_of(format($$select private.platform_purge_workspace(%L)$$, :'globex')), 5), true);
select set_config('t.pg4', left(pg_temp.err_of(format($$select private.platform_purge_workspace(%L)$$, :'ws_a')), 5), true);
select set_config('t.pg5', left(pg_temp.err_of(format($$select private.platform_purge_batch(%L, 'public.audit_log'::regclass, 10)$$, :'ws_a')), 5), true);
reset role;
select is(current_setting('t.pg1') || ',' || current_setting('t.pg2'), '42501,42501', 'purge helpers refuse user claims');
select is(current_setting('t.pg3') || ',' || current_setting('t.pg4') || ',' || current_setting('t.pg5'), '42501,42501,42501',
  'purge helpers refuse another workspace''s worker claims and any session that is not wb_service');
select is(left(pg_temp.err_of(format($sql$
  select * from extensions.dblink(
    format('host=%%s port=%%s dbname=%%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    $q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
       select private.platform_purge_workspace('%s'::uuid)::text;$q$) as t(r text)$sql$, :'ws_a', :'ws_a')), 5),
  'PT409', 'purge_workspace with the right worker claims but before the workspace is deleting and due: refused (PT409)');
select is(left(pg_temp.err_of(format($sql$
  select * from extensions.dblink(
    format('host=%%s port=%%s dbname=%%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    $q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
       select private.platform_purge_batch('%s'::uuid, 'public.audit_log'::regclass, 10)::text;$q$) as t(r text)$sql$, :'ws_a', :'ws_a')), 5),
  'PT409', 'purge_batch before purge_after: refused (PT409)');
select is((select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
       select (private.platform_audit('platform.db_roles.checked', 'workspace', '%s', '%s'::uuid, null, '{}', 'sys-1', null, false) is not null)::text;$q$,
       :'ws_a', :'ws_a', :'ws_a')) as t(r text)),
  'true', 'a worker session for the workspace may write platform.db_roles.checked (actor null)');
select is(left(pg_temp.err_of(format($sql$
  select * from extensions.dblink(
    format('host=%%s port=%%s dbname=%%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    $q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
       select private.platform_audit('platform.workspace.suspended', 'workspace', null, '%s'::uuid, null, '{}', 'sys-2', null, false)::text;$q$) as t(r text)$sql$, :'ws_a', :'ws_a')), 5),
  '42501', 'a worker session may not write any other action');

-- 9 system audit preconditions (worker_action_ok is the predicate platform_audit applies after the claims check)
select is((select string_agg(r, ',' order by n) from (values
    (1, private.platform_worker_action_ok(:'dws2', 'platform.workspace.purged', null)::text),
    (2, private.platform_worker_action_ok(:'ws_a', 'platform.workspace.purged', null)::text),
    (3, private.platform_worker_action_ok(:'dws', 'platform.workspace.purged', null)::text),
    (4, private.platform_worker_action_ok(:'globex', 'platform.break_glass.expired', '0190bbbb-0000-7000-8000-000000000002')::text),
    (5, private.platform_worker_action_ok(:'globex', 'platform.break_glass.expired', '0190bbbb-0000-7000-8000-000000000003')::text),
    (6, private.platform_worker_action_ok(:'globex', 'platform.break_glass.expired', '0190bbbb-0000-7000-8000-000000000001')::text),
    (7, private.platform_worker_action_ok(:'ws_a', 'platform.break_glass.expired', '0190bbbb-0000-7000-8000-000000000007')::text),
    (8, private.platform_worker_action_ok(:'ws_a', 'platform.break_glass.expired', '0190bbbb-0000-7000-8000-000000000002')::text),
    (9, private.platform_worker_action_ok(:'ws_a', 'platform.db_roles.checked', null)::text),
    (10, private.platform_worker_action_ok(:'ws_a', 'platform.workspace.suspended', null)::text)) as t(n, r)),
  'true,false,false,true,true,false,false,false,true,false',
  'worker audit preconditions: purged needs a deleting workspace that is due; expired needs an expired or revoked grant of that workspace; checked is free');
create function pg_temp.as_worker(p_ws uuid, p_sql text) returns text language plpgsql as $$
begin
  return (select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s"}', true);
       select coalesce((%s)::text, 'null');$q$, p_ws, p_sql)) as t(r text));
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;
create function pg_temp.as_platform_worker(p_ws uuid, p_sub uuid, p_platform boolean, p_sql text) returns text language plpgsql as $$
begin
  -- a statement starting with `update` returns '1' when it touched a row and '0' when it touched none
  return coalesce((select r from extensions.dblink(
    format('host=%s port=%s dbname=%s user=wb_service password=wb_service_local',
           coalesce(host(inet_server_addr()), 'localhost'), inet_server_port(), current_database()),
    format($q$begin;
       set local role wb_app;
       select set_config('request.jwt.claims', '{"role":"wb_worker","workspace_id":"%s","sub":"%s"%s}', true);
       %s;$q$, p_ws, p_sub, case when p_platform then ',"wb_platform":true' else '' end,
       case when p_sql ilike 'update%' then p_sql || ' returning 1::text' else format('select coalesce((%s)::text, ''null'')', p_sql) end)) as t(r text) limit 1),
    case when p_sql ilike 'update%' then '0' else 'null' end);
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;
select is(left(pg_temp.as_worker(:'ws_a', format($$private.platform_audit('platform.workspace.purged', 'workspace', null, %L::uuid, null, '{}', 'sys-3', null, false)$$, :'ws_a')), 5),
  '42501', 'a worker session may not audit a purge of a workspace that is not deleting and due');
select is(left(pg_temp.as_worker(:'ws_a', format($$private.platform_audit('platform.break_glass.expired', 'access_grant', null, %L::uuid, null, '{}', 'sys-4', null, false)$$, :'ws_a')), 5),
  '42501', 'a worker session may not audit an expiry in a workspace without an expired or revoked grant');

-- 10 purge batch: allow-list and p_ws-only deletion (the run function, as the granted wrapper only adds the claims check)
select set_config('t.pb1', left(pg_temp.err_of(format($$select private.platform_purge_batch_run(%L, 'public.workspaces'::regclass, 10)$$, :'dws2')), 5) || '/'
  || pg_temp.err_of(format($$select private.platform_purge_batch_run(%L, 'public.data_tables'::regclass, 10)$$, :'dws2')) || '/'
  || pg_temp.err_of(format($$select private.platform_purge_batch_run(%L, 'pg_catalog.pg_class'::regclass, 10)$$, :'dws2')), true);
select is(current_setting('t.pb1'), '22023/22023:table_not_allowed/22023:table_not_allowed',
  'purge_batch: public.workspaces, a data_ table and a catalog table are not on the allow-list (table_not_allowed)');
select is(pg_temp.err_of(format($$select private.platform_purge_batch_run(%L, 'public.notifications'::regclass, 0)$$, :'dws2')), '22023:invalid_limit',
  'purge_batch: a zero limit is refused');
select is(pg_temp.err_of(format($$select private.platform_purge_batch_run(%L, 'public.notifications'::regclass, 10)$$, :'globex')), 'PT409:purge_not_due',
  'purge_batch: a workspace that is not deleting is refused');
select is(private.platform_purge_batch_run(:'dws2', 'public.notifications'::regclass, 10), 2, 'purge_batch deletes the due workspace''s rows');
select is((select count(*)::int from public.notifications where workspace_id = :'globex' and title = 'keep me')
        + (select count(*)::int from public.notifications where workspace_id = :'dws2'), 1,
  'and only that workspace''s rows: another tenant''s notification is untouched');

-- 11 decide_hidden: the holder never decides, not even as the workspace owner
set local role wb_app;
select pg_temp.claims(:'zed');
select set_config('t.dh1', pg_temp.err_of($$select private.platform_decide_hidden('bbbbbbbb-0000-0000-0000-000000000001', '0190cccc-0000-7000-8000-000000000022', 'approve', null, 'req-dh1')$$), true);
reset role;
select is(current_setting('t.dh1'), '42501:forbidden', 'decide_hidden: the grant''s holder (the workspace owner) cannot approve their own request');
select is((select include_hidden from public.platform_access_grants where id = '0190cccc-0000-7000-8000-000000000022'), 'pending', 'and the grant stays pending');

-- 12 platform_hidden_ok needs the holder and a live approved grant, not the wb_bg claim
select pg_temp.claims(:'quinn');
select set_config('t.ho1', private.platform_hidden_ok(:'globex')::text || ',' || private.platform_hidden_ok(:'ws_a')::text, true);
select pg_temp.claims(:'pat');
select set_config('t.ho2', private.platform_hidden_ok(:'globex')::text, true);
select pg_temp.claims(:'vera');
select set_config('t.ho3', private.platform_hidden_ok(:'globex')::text, true);
select is(current_setting('t.ho1') || ',' || current_setting('t.ho2') || ',' || current_setting('t.ho3'), 'true,false,false,false',
  'platform_hidden_ok: the approved holder without wb_bg, only for that workspace; not another admin or a viewer');

-- 13 expiry is judged per statement, not at transaction start (one transaction, a grant that runs out during the sleep)
insert into public.platform_access_grants (workspace_id, id, user_id, reason, created_at, expires_at)
values (:'globex', '0190cccc-0000-7000-8000-000000000023', :'quinn', 'expires during this test', now() - interval '1 hour', clock_timestamp() + interval '1500 milliseconds');
set local role wb_app;
select pg_temp.claims(:'quinn');
select set_config('t.ex1', (select count(*) from private.break_glass_grant('0190cccc-0000-7000-8000-000000000023'))::text, true);
select pg_sleep(2);
select set_config('t.ex2', (select count(*) from private.break_glass_grant('0190cccc-0000-7000-8000-000000000023'))::text, true);
reset role;
select is(current_setting('t.ex1') || ',' || current_setting('t.ex2'), '1,0',
  'a grant stops at expires_at inside the same transaction (clock_timestamp, not now)');
select ok(not exists (select 1 from pg_proc p where p.pronamespace = 'private'::regnamespace
                      and p.proname in ('is_member', 'break_glass_grant', 'platform_hidden_ok', 'platform_grant_dto')
                      and pg_get_functiondef(p.oid) ~ 'now\(\)')
      and (select pg_get_functiondef('private.is_member(uuid)'::regprocedure)) like '%clock_timestamp%'
      and (select pg_get_functiondef('private.break_glass_grant(uuid)'::regprocedure)) like '%clock_timestamp%'
      and (select pg_get_functiondef('private.platform_hidden_ok(uuid)'::regprocedure)) like '%clock_timestamp%',
  'liveness in is_member (c), break_glass_grant, platform_hidden_ok and the grant helpers never uses now()');

-- 14 Vault readers never open under break-glass: gated on is_member_no_bg, worker claims still pass
select ok((select bool_and(pg_get_functiondef(p.oid) like '%is_member_no_bg%' and pg_get_functiondef(p.oid) !~ 'private\.is_member\(')
           from pg_proc p where p.pronamespace = 'private'::regnamespace
            and p.proname in ('connector_secret_value', 'inflow_secret_get', 'payment_webhook_secret_get', 'payment_client_prev_secret_get')),
  'the four Vault readers are gated on is_member_no_bg, not is_member');
select is(pg_temp.as_worker(:'ws_a', format($$private.inflow_secret_get(%L::uuid, 'no-such-secret')$$, :'ws_a'))
       || ',' || pg_temp.as_worker(:'ws_a', format($$private.payment_webhook_secret_get(%L::uuid, gen_random_uuid(), 'current')$$, :'ws_a'))
       || ',' || pg_temp.as_worker(:'ws_a', format($$private.payment_client_prev_secret_get(%L::uuid, gen_random_uuid())$$, :'ws_a'))
       || ',' || left(pg_temp.as_worker(:'ws_a', format($$private.connector_secret_value(%L::uuid, gen_random_uuid())$$, :'ws_a')), 5),
  'null,null,null,PT404', 'with worker claims for the workspace the Vault readers pass their gate as before');
select is(left(pg_temp.as_worker(:'globex', format($$private.inflow_secret_get(%L::uuid, 'no-such-secret')$$, :'ws_a')), 5), '42501',
  'and refuse worker claims of another workspace');

-- =============================================================================
-- READ-ONLY PHASE
-- =============================================================================
set transaction read only;

-- 1 live grant + read-only: member of globex, not of acme
set local role wb_app;
select pg_temp.claims(:'quinn', '0190bbbb-0000-7000-8000-000000000001');
select set_config('t.ro1', private.is_member(:'globex')::text || ',' || private.is_member(:'ws_a')::text, true);
select set_config('t.ro2', (select count(*) > 0 from public.workspace_members where workspace_id = :'globex')::text || ','
  || (select count(*) from public.workspace_members where workspace_id = :'ws_a')::text || ','
  || (select count(*) > 0 from public.jobs where workspace_id = :'globex')::text, true);
select set_config('t.ro3', pg_temp.err_of($$insert into public.notifications (workspace_id, user_id, kind, title) values ('bbbbbbbb-0000-0000-0000-000000000001', '99999999-9999-9999-9999-999999999999', 'notify', 'x')$$), true);
select set_config('t.ro4', left(pg_temp.err_of($$select private.wb_enqueue_once('bbbbbbbb-0000-0000-0000-000000000001', 'wb_jobs', 'invoke', 'ro-probe', '{}')$$), 5), true);
select set_config('t.ro5', left(pg_temp.err_of($$select private.platform_audit('platform.test', 'test', null, null, 'r', '{}', 'req', null)$$), 5), true);
select set_config('t.ro6', left(pg_temp.err_of($$select nextval('private.bg_probe_seq')$$), 5), true);
select set_config('t.ro7', left(pg_temp.err_of($$select 1 from public.workspace_members where workspace_id = 'bbbbbbbb-0000-0000-0000-000000000001' for update$$), 5), true);
select set_config('t.ro8', left(pg_temp.err_of($$set transaction read write$$), 5), true);
set local role wb_app;
select set_config('t.ro10', left(pg_temp.err_of($$select private.platform_set_workspace_status('bbbbbbbb-0000-0000-0000-000000000001', 'suspended', 'r', null)$$), 5)
  || ',' || left(pg_temp.err_of($$select private.platform_revoke_access('bbbbbbbb-0000-0000-0000-000000000001', '0190bbbb-0000-7000-8000-000000000001', 'done', 'ro-req')$$), 5), true);
select set_config('t.ro11', private.has_permission(:'globex', 'manage_workspace')::text, true);
select set_config('t.ro12', pg_temp.err_of($$update public.workspaces set name = name where id = 'bbbbbbbb-0000-0000-0000-000000000001'$$), true);
reset role;
select is(current_setting('t.ro1'), 'true,false', 'live grant + read-only: member of globex, not of acme');
select is(current_setting('t.ro2'), 'true,0,true', 'live grant + read-only: reads the Globex members and jobs, none of Acme');
select is(left(current_setting('t.ro3'), 5), '25006', 'a write under break-glass fails in Postgres (read-only transaction)');
select is(current_setting('t.ro4') || ',' || current_setting('t.ro5') || ',' || current_setting('t.ro6') || ',' || current_setting('t.ro7'),
  '25006,25006,25006,25006', 'wb_enqueue_once, platform_audit, nextval and SELECT ... FOR UPDATE fail with 25006 under branch (c)');
select is(current_setting('t.ro8'), '25001', 'set transaction read write after a query in a read-only transaction: 25001');
select is(current_setting('t.ro10'), '25006,25006', 'the platform mutation helpers fail with 25006 under a read-only transaction');
select is(current_setting('t.ro11'), 'false', 'a break-glass reader holds no workspace permission');
select is(left(current_setting('t.ro12'), 5), '25006', 'a workspace update under break-glass fails with 25006');

-- 1b under break-glass: Vault readers and the member-facing grant list stay closed; audit_log and jobs follow branch (c)
set local role wb_app;
select pg_temp.claims(:'quinn', '0190bbbb-0000-7000-8000-000000000001');
select set_config('t.rb1', private.is_member(:'globex')::text, true);
select set_config('t.rb2', (select count(*) filter (where workspace_id = :'globex') from public.audit_log)::text || ','
  || (select count(*) filter (where workspace_id = :'ws_a') from public.audit_log)::text, true);
select set_config('t.rb3', (select count(*) filter (where workspace_id = :'globex') from public.jobs)::text || ','
  || (select count(*) filter (where workspace_id = :'ws_a') from public.jobs)::text, true);
select set_config('t.rb4', pg_temp.err_of(format($$select private.inflow_secret_get(%L, 'x')$$, :'globex')), true);
select set_config('t.rb5', left(pg_temp.err_of(format($$select * from private.workspace_platform_access(%L, null, 50, null)$$, :'globex')), 5), true);
reset role;
select set_config('t.rb1', current_setting('t.rb1') || ',' || private.is_member_no_bg(:'globex')::text, true);
select is(current_setting('t.rb1'), 'true,false', 'is_member is true under break-glass, is_member_no_bg is not');
select ok(split_part(current_setting('t.rb2'), ',', 1)::int > 0 and split_part(current_setting('t.rb2'), ',', 2) = '0',
  'branch (c) reads the workspace''s audit_log rows and none of another tenant''s');
select ok(split_part(current_setting('t.rb3'), ',', 1)::int > 0 and split_part(current_setting('t.rb3'), ',', 2) = '0',
  'branch (c) reads the workspace''s jobs and none of another tenant''s');
select is(left(current_setting('t.rb4'), 5), '42501', 'inflow_secret_get refuses a break-glass reader (was: returned the decrypted value)');
select is(current_setting('t.rb5'), '42501', 'workspace_platform_access refuses a break-glass reader');

-- 2 expired, revoked, other user's id, demoted holder, deleting workspace, bad claims: nothing
set local role wb_app;
select pg_temp.claims(:'quinn', '0190bbbb-0000-7000-8000-000000000002');
select set_config('t.rn1', private.is_member(:'globex')::text, true);
select pg_temp.claims(:'quinn', '0190bbbb-0000-7000-8000-000000000003');
select set_config('t.rn2', private.is_member(:'globex')::text, true);
select pg_temp.claims(:'pat', '0190bbbb-0000-7000-8000-000000000001');
select set_config('t.rn3', private.is_member(:'globex')::text, true);
select pg_temp.claims(:'vera', '0190bbbb-0000-7000-8000-000000000005');
select set_config('t.rn4', private.is_member(:'globex')::text, true);
select pg_temp.claims(:'quinn', '0190bbbb-0000-7000-8000-000000000006');
select set_config('t.rn5', private.is_member(:'dws')::text, true);
select pg_temp.claims(:'quinn', '0190bbbb-0000-7000-8000-000000000007');
select set_config('t.rn6', private.is_member(:'globex')::text || ',' || private.is_member(:'ws_a')::text, true);
select pg_temp.claims(:'quinn');
select set_config('t.rn7', private.is_member(:'globex')::text || ',' || (select count(*) from public.workspace_members where workspace_id = :'globex')::text, true);
select pg_temp.claims(:'quinn', 'not-a-uuid');
select set_config('t.rn8', private.is_member(:'globex')::text, true);
select pg_temp.claims(:'quinn', '00000000-0000-7000-8000-000000000000');
select set_config('t.rn9', private.is_member(:'globex')::text, true);
select set_config('request.jwt.claims', format('{"role":"authenticated","wb_bg":"%s"}', '0190bbbb-0000-7000-8000-000000000001'), true);
select set_config('t.rn10', private.is_member(:'globex')::text, true);
select pg_temp.claims(:'pat');
select set_config('t.rn11', private.is_member(:'globex')::text, true);
-- the owner's own grant works
select pg_temp.claims(:'pat', '0190bbbb-0000-7000-8000-000000000004');
select set_config('t.rn12', private.is_member(:'globex')::text, true);
select pg_temp.claims(:'quinn', '0190bbbb-0000-7000-8000-0000000000e1');
select set_config('t.rn13', private.is_member(:'dws3')::text, true);
select pg_temp.claims(:'quinn');
select set_config('t.rn14', private.is_member(:'dws3')::text, true);
reset role;
select is(current_setting('t.rn13'), 'false', 'a holder who is also a member loses access in a bg tx once the grant is revoked (plain membership is skipped under wb_bg)');
select is(current_setting('t.rn14'), 'true', 'the same member without the wb_bg claim keeps plain membership');
select is(current_setting('t.rn1'), 'false', 'expired grant: not a member');
select is(current_setting('t.rn2'), 'false', 'revoked grant: not a member');
select is(current_setting('t.rn3'), 'false', 'grant id replayed by another user: not a member');
select is(current_setting('t.rn4'), 'false', 'a holder demoted to viewer (grant not revoked): not a member');
select is(current_setting('t.rn5'), 'false', 'a deleting workspace: not a member, even with a live grant');
select is(current_setting('t.rn6'), 'false,true', 'a grant of Acme opens Acme only, never Globex');
select is(current_setting('t.rn7'), 'false,0', 'no wb_bg claim: a platform admin is not a member of anything');
select is(current_setting('t.rn8') || ',' || current_setting('t.rn9'), 'false,false', 'a non-uuid and an unknown wb_bg claim: not a member');
select is(current_setting('t.rn10'), 'false', 'wb_bg without a sub: not a member');
select is(current_setting('t.rn11'), 'false', 'a platform owner without wb_bg: not a member');
select is(current_setting('t.rn12'), 'true', 'a platform owner''s own live grant opens its workspace for reading');

-- withPlatformWorker transactions (wb_platform claim) reach their claimed workspace only: the admin's own plain memberships
-- (alice is a seeded member of Acme) do not apply there, while a plain worker or user session is unchanged
select is(pg_temp.as_platform_worker(:'globex', :'alice', true, format('private.is_member(%L) || %L || private.is_member(%L)', :'globex', ',', :'ws_a')),
  'true,false', 'wb_platform worker for Globex: member of Globex (worker branch), not of Acme despite alice''s own membership');
select is(pg_temp.as_platform_worker(:'globex', :'alice', true, format('(select count(*) from public.workspaces where id = %L)::text || %L || (select count(*) from public.workspaces where id = %L)::text', :'globex', ',', :'ws_a')),
  '1,0', 'wb_platform worker: RLS shows the claimed workspace and hides the admin''s other workspace');
select is(pg_temp.as_platform_worker(:'globex', :'alice', true, format('update public.workspaces set name = name where id = %L', :'ws_a')),
  '0', 'wb_platform worker: a write to the admin''s other workspace touches no row');
select is(pg_temp.as_platform_worker(:'globex', :'alice', false, format('private.is_member(%L) || %L || private.is_member(%L)', :'globex', ',', :'ws_a')),
  'true,true', 'a plain worker session with a sub (no wb_platform) is unchanged: worker branch plus plain membership');

select * from finish();
rollback;
