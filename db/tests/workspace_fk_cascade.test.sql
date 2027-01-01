-- @feature platform-admin
-- @description every FK to public.workspaces cascades, so a purge cannot be blocked by a later table
-- Run with: node scripts/db.mjs test workspace_fk_cascade.test.sql   (rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);

select is(
  (select count(*)::int from pg_constraint c
   where c.contype = 'f' and c.confrelid = 'public.workspaces'::regclass and c.confdeltype <> 'c'),
  0,
  'every foreign key to workspaces is on delete cascade');

select * from finish();
rollback;
