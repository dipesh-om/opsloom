-- @feature tenancy
-- @description background audit export (SP1-05b): audit_export_jobs and audit_export_files are private to the requester inside the tenant wall; the storage total function; constraints
-- Run with: node scripts/db.mjs test audit_export_jobs.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(24);

\set alice  '11111111-1111-1111-1111-111111111111'
\set bob    '22222222-2222-2222-2222-222222222222'
\set zed    '99999999-9999-9999-9999-999999999999'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set globex 'bbbbbbbb-0000-0000-0000-000000000001'
\set j_alice '01900000-0000-7000-8000-0000000ae001'
\set j_old   '01900000-0000-7000-8000-0000000ae002'
\set j_bob   '01900000-0000-7000-8000-0000000ae003'
\set j_zed   '01900000-0000-7000-8000-0000000ae004'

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

-- Fixtures (as postgres): alice's finished export (100 bytes, 2 parts) and an expired one (1000 bytes), bob's running export (50 bytes), zed's in Globex.
insert into public.audit_export_jobs (workspace_id, id, requested_by, format, range_from, range_to, status, seq, rows, bytes, finished_at, expires_at)
values
  (:'ws_a', :'j_alice', :'alice', 'jsonl', '2020-01-01', '2020-01-02', 'done', 2, 4, 100, now(), now() + interval '7 days'),
  (:'ws_a', :'j_old',   :'alice', 'csv',   '2020-01-01', '2020-01-02', 'done', 1, 1, 1000, now() - interval '9 days', now() - interval '2 days'),
  (:'globex', :'j_zed',   :'zed',   'csv',   '2020-01-01', '2020-01-02', 'done', 1, 1, 77, now(), now() + interval '7 days');
insert into public.audit_export_jobs (workspace_id, id, requested_by, format, range_from, range_to, status, bytes)
values (:'ws_a', :'j_bob', :'bob', 'csv', '2020-01-01', '2020-01-02', 'running', 50);
insert into public.audit_export_files (workspace_id, job_id, seq, requested_by, data)
values (:'ws_a', :'j_alice', 0, :'alice', '\x6161'), (:'ws_a', :'j_alice', 1, :'alice', '\x6262'),
       (:'ws_a', :'j_bob', 0, :'bob', '\x6363'), (:'globex', :'j_zed', 0, :'zed', '\x6464');

-- 1-6 the owner rule inside the tenant wall, as wb_app
set local role wb_app;
select pg_temp.login(:'alice');
select is((select count(*)::int from public.audit_export_jobs), 2, '[tenancy] alice sees her two jobs, not bob''s (same workspace) and not Globex''s');
select is((select count(*)::int from public.audit_export_files), 2, '[tenancy] alice sees her two file parts only');
select is((select count(*)::int from public.audit_export_jobs where id = :'j_bob'), 0, '[tenancy] another member''s job is invisible by id, even to an owner of the workspace');
select is(pg_temp.sqlstate_of(format($$insert into public.audit_export_jobs (workspace_id, requested_by, format, range_from, range_to) values (%L, %L, 'csv', now(), now())$$, :'ws_a', :'bob')),
  '42501', '[security] a job cannot be created in someone else''s name');
select is(pg_temp.sqlstate_of(format($$insert into public.audit_export_jobs (workspace_id, requested_by, format, range_from, range_to) values (%L, %L, 'csv', now(), now())$$, :'globex', :'alice')),
  '42501', '[tenancy] a job cannot be created in another workspace');
select is(pg_temp.sqlstate_of(format($$insert into public.audit_export_files (workspace_id, job_id, seq, requested_by, data) values (%L, %L, 5, %L, '\x00')$$, :'ws_a', :'j_alice', :'bob')),
  '42501', '[security] a file part cannot be stored in someone else''s name');
select results_eq($$with u as (update public.audit_export_jobs set status = 'cancelled' where id = '01900000-0000-7000-8000-0000000ae003' returning 1) select count(*)::int from u$$,
  $$values (0)$$, '[security] another member''s job cannot be changed');
select is(pg_temp.sqlstate_of(format($$update public.audit_export_jobs set workspace_id = %L where id = %L$$, :'globex', :'j_alice')) <> 'ok', true,
  '[tenancy] a job cannot be moved to another workspace');

-- 9 the storage total counts everyone's unexpired finished and unfinished jobs of the workspace, for a member only
select is(private.audit_export_stored_bytes(:'ws_a'), 150::bigint, '[tenancy] the workspace total is every member''s unexpired and unfinished bytes (100 + 50), not the expired file');
select pg_temp.login(:'zed');
select is(private.audit_export_stored_bytes(:'ws_a'), 0::bigint, '[tenancy] a non-member learns nothing about another workspace''s total');
select is(private.audit_export_stored_bytes(:'globex'), 77::bigint, '[tenancy] a member of Globex reads Globex''s total');
reset role;

-- 12-13 grants
select is(has_function_privilege('anon', 'private.audit_export_stored_bytes(uuid)', 'execute'), false, '[security] the total function is not callable by anon');
select is(has_function_privilege('wb_app', 'private.audit_export_stored_bytes(uuid)', 'execute'), true, 'the total function is callable by wb_app');
select is(has_table_privilege('anon', 'public.audit_export_files', 'select'), false, '[security] anon has no access to the stored files');

-- 15-18 constraints, as postgres
select is(pg_temp.sqlstate_of(format($$insert into public.audit_export_jobs (workspace_id, requested_by, format, range_from, range_to, status) values (%L, %L, 'csv', now(), now(), 'weird')$$, :'ws_a', :'alice')),
  '23514', 'an unknown status is refused');
select is(pg_temp.sqlstate_of(format($$insert into public.audit_export_jobs (workspace_id, requested_by, format, range_from, range_to) values (%L, %L, 'csv', now(), now() - interval '1 day')$$, :'ws_a', :'alice')),
  '23514', 'a range that ends before it starts is refused');
select is(pg_temp.sqlstate_of(format($$insert into public.audit_export_jobs (workspace_id, requested_by, format, range_from, range_to) values (%L, %L, 'csv', now(), now())$$, :'ws_a', :'bob')),
  '23505', 'one unfinished export per person: bob already has a running one');
select is(pg_temp.sqlstate_of(format($$insert into public.audit_export_files (workspace_id, job_id, seq, requested_by, data) values (%L, %L, 9, %L, decode(repeat('00', 4194305), 'hex'))$$, :'ws_a', :'j_alice', :'alice')),
  '23514', 'a part over 4 MiB is refused');

-- grants the code does not need are not given
select is(has_table_privilege('wb_app', 'public.audit_export_jobs', 'delete'), false, '[security] wb_app cannot delete jobs (nothing needs it)');
select is(has_table_privilege('wb_app', 'public.audit_export_files', 'update'), false, '[security] wb_app cannot rewrite stored parts');

-- the purge of dead exports' parts: expired, failed and cancelled go, live ones stay; members only
insert into public.audit_export_files (workspace_id, job_id, seq, requested_by, data) values (:'ws_a', :'j_old', 0, :'alice', '\x6565');
set local role wb_app;
select pg_temp.login(:'zed');
select is(private.audit_export_purge_expired(:'ws_a'), 0::bigint, '[tenancy] a non-member purges nothing of another workspace');
select pg_temp.login(:'bob');
select is(private.audit_export_purge_expired(:'ws_a'), 1::bigint, '[tenancy] a member purges the expired export''s parts even though they are another member''s, and only those');
reset role;

-- 19-20 deleting a job deletes its parts; a part needs its job
delete from public.audit_export_jobs where id = :'j_alice';
select is((select count(*)::int from public.audit_export_files where job_id = :'j_alice'), 0, 'deleting a job deletes its stored parts');
select is(pg_temp.sqlstate_of(format($$insert into public.audit_export_files (workspace_id, job_id, seq, requested_by, data) values (%L, '01900000-0000-7000-8000-0000000ae0ff', 0, %L, '\x00')$$, :'ws_a', :'alice')),
  '23503', 'a part of a job that does not exist is refused');

select * from finish();
rollback;
