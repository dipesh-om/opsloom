-- @feature engine
-- @description migration_legacy_ids grants: wb_app may read, claim and free a legacy id (purge_rows frees a purged row's claim), nothing else
-- Run with: node scripts/db.mjs test migration_legacy_ids_grants.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(4);

select ok(has_table_privilege('wb_app', 'public.migration_legacy_ids', 'SELECT') and has_table_privilege('wb_app', 'public.migration_legacy_ids', 'INSERT'), 'wb_app reads and claims legacy ids');
select ok(has_table_privilege('wb_app', 'public.migration_legacy_ids', 'DELETE'), 'wb_app frees a claim (purge_rows)');
select ok(not has_table_privilege('wb_app', 'public.migration_legacy_ids', 'UPDATE'), 'a claim is never rewritten');
select ok(not has_table_privilege('wb_app', 'public.migration_legacy_ids', 'TRUNCATE'), 'no truncate');

select * from finish();
rollback;
