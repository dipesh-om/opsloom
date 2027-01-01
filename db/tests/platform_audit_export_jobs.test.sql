-- @feature platform-admin
-- @description background platform audit export (SP1-05b): platform_audit_export_jobs and _files are private to the requester and only while they are on the platform team; the helper functions; constraints
-- Run with: node scripts/db.mjs test platform_audit_export_jobs.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(35);

\set alice '11111111-1111-1111-1111-111111111111'
\set bob   '22222222-2222-2222-2222-222222222222'
\set zed   '99999999-9999-9999-9999-999999999999'
\set j_bob  '01900000-0000-7000-8000-0000000be001'
\set j_zed  '01900000-0000-7000-8000-0000000be002'
\set j_old  '01900000-0000-7000-8000-0000000be003'
\set j_run  '01900000-0000-7000-8000-0000000be004'
\set j_gone '01900000-0000-7000-8000-0000000be005'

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

create function pg_temp.affected(p_sql text) returns int language plpgsql as $$
declare n int;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end $$;

-- Fixtures (as postgres): bob and zed are platform staff, alice is not. bob has a finished export (100 bytes, 2 parts) and an expired one,
-- zed a running one (50 bytes), and a long-gone member (not on the team) an unfinished one.
insert into public.platform_members (user_id, role) values (:'bob', 'platform_viewer'), (:'zed', 'platform_admin') on conflict (user_id) do update set role = excluded.role;
insert into public.platform_audit_export_jobs (id, requested_by, format, range_from, range_to, status, seq, rows, bytes, finished_at, expires_at)
values
  (:'j_bob', :'bob', 'jsonl', '2020-01-01', '2020-01-02', 'done', 2, 4, 100, now(), now() + interval '7 days'),
  (:'j_old', :'bob', 'csv',   '2020-01-01', '2020-01-02', 'done', 1, 1, 1000, now() - interval '9 days', now() - interval '2 days');
insert into public.platform_audit_export_jobs (id, requested_by, format, range_from, range_to, status, bytes, updated_at)
values (:'j_zed', :'zed', 'csv', '2020-01-01', '2020-01-02', 'running', 50, now()),
       (:'j_gone', '00000000-0000-4000-8000-00000000dead', 'csv', '2020-01-01', '2020-01-02', 'queued', 0, now());
insert into public.platform_audit_export_files (job_id, seq, requested_by, data)
values (:'j_bob', 0, :'bob', '\x6161'), (:'j_bob', 1, :'bob', '\x6262'), (:'j_old', 0, :'bob', '\x6363'), (:'j_zed', 0, :'zed', '\x6464');

-- 1-8 the owner rule, as wb_app
set local role wb_app;
select pg_temp.login(:'bob');
select is((select count(*)::int from public.platform_audit_export_jobs), 2, '[platform] bob sees his two jobs, not zed''s');
select is((select count(*)::int from public.platform_audit_export_files), 3, '[platform] bob sees his three file parts only');
select is((select count(*)::int from public.platform_audit_export_jobs where id = :'j_zed'), 0, '[platform] another staff member''s job is invisible by id, though zed is an administrator');
select is(pg_temp.sqlstate_of(format($$insert into public.platform_audit_export_jobs (requested_by, format, range_from, range_to) values (%L, 'csv', now(), now())$$, :'zed')),
  '42501', '[security] a job cannot be created in someone else''s name');
select is(pg_temp.sqlstate_of(format($$insert into public.platform_audit_export_files (job_id, seq, requested_by, data) values (%L, 9, %L, '\x00')$$, :'j_zed', :'zed')),
  '42501', '[security] a file part cannot be written for someone else''s job');
select is(pg_temp.affected(format($$update public.platform_audit_export_jobs set status = 'cancelled' where id = %L$$, :'j_zed')), 0, '[security] someone else''s job cannot be updated');
select is(pg_temp.affected(format($$delete from public.platform_audit_export_files where job_id = %L$$, :'j_zed')), 0, '[security] someone else''s parts cannot be deleted');
select pg_temp.login(:'alice');
select is((select count(*)::int from public.platform_audit_export_jobs) + (select count(*)::int from public.platform_audit_export_files), 0, '[platform] a user who is not platform staff sees nothing');

-- 9-10 leaving the team ends access at once
reset role;
delete from public.platform_members where user_id = :'bob';
set local role wb_app;
select pg_temp.login(:'bob');
select is((select count(*)::int from public.platform_audit_export_jobs) + (select count(*)::int from public.platform_audit_export_files), 0, '[platform] a requester who left the platform team no longer sees their jobs or files');
select is(pg_temp.sqlstate_of(format($$insert into public.platform_audit_export_jobs (requested_by, format, range_from, range_to) values (%L, 'csv', now(), now())$$, :'bob')),
  '42501', '[platform] ... and cannot create a job');
reset role;
insert into public.platform_members (user_id, role) values (:'bob', 'platform_viewer');

-- 11-14 the byte total and the purge (staff only)
set local role wb_app;
select pg_temp.login(:'bob');
select is(private.platform_audit_export_stored_bytes(), 150::bigint, '[platform] the total counts finished unexpired files and unfinished jobs of everyone (100 + 50), not the expired one');
select is(private.platform_audit_export_purge_expired(), 1::bigint, '[platform] the purge removes the parts of the expired export, whoever asked');
select is((select count(*)::int from public.platform_audit_export_files where job_id = :'j_old'), 0, '[platform] ... and only those');
select pg_temp.login(:'alice');
select is(private.platform_audit_export_stored_bytes(), 0::bigint, '[security] a non-staff caller reads a zero total');

-- 15-17 the sweep function: no claims only
select is(pg_temp.sqlstate_of($$select * from private.platform_audit_export_resumable(60, 1800, 5, 10)$$), '42501', '[security] the sweep function refuses a caller with claims');
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from private.platform_audit_export_resumable(60, 1800, 5, 10)), 0, '[platform] the sweep with no claims fails what cannot go on and leases nothing fresh');
reset role;
select is((select status || '/' || error_code from public.platform_audit_export_jobs where id = :'j_gone'), 'failed/forbidden', '[platform] the sweep failed the job whose requester is not on the team');
select is((select count(*)::int from public.platform_audit_log where action = 'platform.audit.export_failed' and target_id = :'j_gone' and actor_id is null and data ->> 'code' = 'forbidden'), 1,
  '[platform] ... and the failure is on the platform trail (no actor: the system)');

-- 18-20 the lease and the retries
update public.platform_audit_export_jobs set updated_at = now() - interval '5 minutes' where id = :'j_zed';
set local role wb_app;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from private.platform_audit_export_resumable(60, 1800, 5, 10, array[:'j_zed'::uuid])), 0, '[platform] a job the caller says it is driving right now is never handed out (no attempt wasted)');
select is((select string_agg(id::text, ',') from private.platform_audit_export_resumable(60, 1800, 5, 10)), :'j_zed', '[platform] a job nobody touched for the resume time is handed out');
select is((select count(*)::int from private.platform_audit_export_resumable(60, 1800, 5, 10)), 0, '[platform] ... once: the hand-out is the lease');
reset role;
select is((select attempts from public.platform_audit_export_jobs where id = :'j_zed'), 1, '[platform] ... and counted as an attempt');

-- 21-24 constraints and indexes
select throws_ok($$insert into public.platform_audit_export_jobs (requested_by, format, range_from, range_to) values ('99999999-9999-9999-9999-999999999999', 'csv', now(), now())$$,
  '23505', null, '[platform] one unfinished export per person (unique index)');
select throws_ok(format($$insert into public.platform_audit_export_files (job_id, seq, requested_by, data) values (%L, 5, %L, repeat('x', 4194305)::bytea)$$, :'j_zed', :'zed'),
  '23514', null, '[platform] a part is at most 4 MiB');
select throws_ok($$insert into public.platform_audit_export_jobs (requested_by, format, range_from, range_to) values ('99999999-9999-9999-9999-999999999999', 'xml', now(), now())$$,
  '23514', null, '[platform] the format is csv or jsonl');
select is((select count(*)::int from public.platform_audit_export_files where job_id = :'j_zed') , 1, '[platform] parts are kept until the job is deleted or purged');

-- 25-35 the composite key, the narrowed grant, and a removed member's finished files
select throws_ok(format($$insert into public.platform_audit_export_files (job_id, seq, requested_by, data) values (%L, 7, %L, '\x00')$$, :'j_zed', :'bob'),
  '23503', null, '[security] a part must carry its job''s own requester (composite key), even when written with full rights');
set local role wb_app;
select pg_temp.login(:'zed');
select is(pg_temp.sqlstate_of(format($$update public.platform_audit_export_jobs set requested_by = %L where id = %L$$, :'bob', :'j_zed')), '42501',
  '[security] a job''s owner (and range, format, filters) cannot be rewritten, even by its owner');
reset role;
select is((select count(*)::int from public.platform_audit_export_files where job_id = :'j_bob'), 2, '[platform] bob''s finished file is still stored while he is on the team');
insert into public.platform_members (user_id, role) values (:'alice', 'platform_owner');
set local role wb_app;
select pg_temp.login(:'alice');
select private.platform_remove_member(:'bob');
reset role;
select is((select count(*)::int from public.platform_audit_export_files where requested_by = :'bob'), 0, '[security] removing a member deletes their finished files at once');
select ok((select expires_at <= now() from public.platform_audit_export_jobs where id = :'j_bob'), '[security] ... and their finished export reads as expired');

-- removing a member with an unfinished export fails it (a re-add cannot resume a job with missing parts)
set local role wb_app;
select pg_temp.login(:'alice');
select private.platform_remove_member(:'zed');
reset role;
select is((select status || '/' || error_code || '/' || seq from public.platform_audit_export_jobs where id = :'j_zed'), 'failed/forbidden/0', '[security] removing a member fails their unfinished export');
select is((select count(*)::int from public.platform_audit_export_files where job_id = :'j_zed'), 0, '[security] ... and frees its parts');
select is((select count(*)::int from public.platform_audit_log where action = 'platform.audit.export_failed' and target_id = :'j_zed' and data ->> 'code' = 'forbidden'), 1, '[platform] ... with one entry on the platform trail');
insert into public.platform_members (user_id, role) values (:'zed', 'platform_admin');
select is((select status from public.platform_audit_export_jobs where id = :'j_zed'), 'failed', '[security] ... and a re-add does not bring it back');

select * from finish();
rollback;
