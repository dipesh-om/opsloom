-- @feature engine
-- @description migration_member_ids: wb_app reads, claims and updates written/written_keys/batch_id, nothing else
-- Run with: node scripts/db.mjs test migration_member_ids.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

select ok(has_table_privilege('wb_app', 'public.migration_member_ids', 'SELECT') and has_table_privilege('wb_app', 'public.migration_member_ids', 'INSERT'), 'wb_app reads and claims a key');
select ok(has_column_privilege('wb_app', 'public.migration_member_ids', 'written', 'UPDATE') and has_column_privilege('wb_app', 'public.migration_member_ids', 'written_keys', 'UPDATE') and has_column_privilege('wb_app', 'public.migration_member_ids', 'batch_id', 'UPDATE'), 'wb_app rewrites the three columns');
select ok(not has_column_privilege('wb_app', 'public.migration_member_ids', 'user_id', 'UPDATE') and not has_column_privilege('wb_app', 'public.migration_member_ids', 'legacy_id', 'UPDATE') and not has_column_privilege('wb_app', 'public.migration_member_ids', 'legacy_source', 'UPDATE') and not has_column_privilege('wb_app', 'public.migration_member_ids', 'workspace_id', 'UPDATE'), 'a key never moves to another user, id, source or workspace');
select ok(not has_table_privilege('wb_app', 'public.migration_member_ids', 'DELETE'), 'no delete (a removed member keeps its key row: the tombstone)');
select ok(not has_table_privilege('wb_app', 'public.migration_member_ids', 'TRUNCATE'), 'no truncate');
select ok(not has_table_privilege('wb_auth', 'public.migration_member_ids', 'SELECT'), 'wb_auth has no access');
select ok((select relrowsecurity from pg_class where oid = 'public.migration_member_ids'::regclass), 'row-level security is on');
select throws_ok($$insert into public.migration_batches (workspace_id, key, kind, table_id, api_key_id, window_id, source) values (gen_random_uuid(), 'k', 'members', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 's')$$, '23514', null, 'a members batch has no table');
select ok((select count(*) from pg_constraint where conrelid = 'public.migration_member_ids'::regclass and contype = 'f') = 2, 'the workspace and batch foreign keys are there');
select ok(not exists (select 1 from pg_constraint where conrelid = 'public.migration_member_ids'::regclass and contype = 'f' and confrelid = 'public.workspace_members'::regclass), 'no foreign key to workspace_members: removing a member keeps its key row (the tombstone)');
select col_is_unique('public', 'migration_member_ids', array['workspace_id', 'legacy_source', 'user_id'], 'one key per person in a source');
select col_is_pk('public', 'migration_member_ids', array['workspace_id', 'legacy_source', 'legacy_id'], 'a legacy key names one person');

select * from finish();
rollback;
