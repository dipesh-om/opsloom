-- @feature security
-- @description the change-trigger wrapper of reports is executable by wb_ddl only, with a fixed search_path
-- Run with: node scripts/db.mjs test reports_source_changed_trg.test.sql   (everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(4);

select has_function('private', 'report_source_changed_trg', array[]::text[], 'the trigger wrapper exists');
select ok(has_function_privilege('wb_ddl', 'private.report_source_changed_trg()', 'execute')
      and not has_function_privilege('wb_app', 'private.report_source_changed_trg()', 'execute'),
  'wb_ddl (which creates the trigger) may execute it, wb_app may not');
select ok(not has_function_privilege('public', 'private.report_source_changed_trg()', 'execute'),
  'public may not');
select ok(exists (select 1 from pg_proc where oid = 'private.report_source_changed_trg()'::regprocedure
                   and 'search_path=""' = any (proconfig)),
  'its search_path is empty');

select * from finish();
rollback;
