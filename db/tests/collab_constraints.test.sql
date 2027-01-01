-- @feature collab
-- @description collaboration table constraints and indexes
-- Run with: node scripts/db.mjs test collab_constraints.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

\set alice '11111111-1111-1111-1111-111111111111'
\set carol '33333333-3333-3333-3333-333333333333'
\set ws_a 'acacacac-0000-0000-0000-000000000001'

create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end $$;

-- Fixtures: a module, a table and a row id in the seeded workspace.
insert into public.modules (workspace_id, key, name) values (:'ws_a', 'collab_m', 'Collab');
insert into public.data_tables (workspace_id, module_id, key, name, physical_name)
  select :'ws_a', id, 'collab_t', 'Collab', 'collab_t' from public.modules where key = 'collab_m' and workspace_id = :'ws_a';
select set_config('t.table', (select id::text from public.data_tables where key = 'collab_t' and workspace_id = :'ws_a'), true);
insert into public.data_tables (workspace_id, module_id, key, name, physical_name)
  select :'ws_a', id, 'collab_t2', 'Collab 2', 'collab_t2' from public.modules where key = 'collab_m' and workspace_id = :'ws_a';
select set_config('t.table2', (select id::text from public.data_tables where key = 'collab_t2' and workspace_id = :'ws_a'), true);
select set_config('t.row', private.uuid_v7()::text, true);
select set_config('t.other_row', private.uuid_v7()::text, true);

-- 1
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_comments (workspace_id, table_id, row_id, body) values (%L, %L, %L, '')$$, :'ws_a', current_setting('t.table'), current_setting('t.row')))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_comments (workspace_id, table_id, row_id, body) values (%L, %L, %L, %L)$$, :'ws_a', current_setting('t.table'), current_setting('t.row'), repeat('x', 20001))),
  '23514,23514', 'a comment body is 1-20000 characters');

-- 2
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_comments (workspace_id, table_id, row_id, body, title) values (%L, %L, %L, 'b', 't')$$, :'ws_a', current_setting('t.table'), current_setting('t.row'))),
  '23514', 'only a note carries a title');

-- 3
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size) values (%1$L, %2$L, %3$L, %4$L, %5$L, 1)$$,
      :'ws_a', current_setting('t.table'), current_setting('t.row'), :'ws_a' || '/' || current_setting('t.table') || '/' || current_setting('t.row') || '/f', repeat('n', 256)))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size) values (%1$L, %2$L, %3$L, %4$L, 'n', 26214401)$$,
      :'ws_a', current_setting('t.table'), current_setting('t.row'), :'ws_a' || '/' || current_setting('t.table') || '/' || current_setting('t.row') || '/f')),
  '23514,23514', 'an attachment name is 1-255 characters and its size at most 25 MB');

-- 4
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size) values (%1$L, %2$L, %3$L, %4$L, 'n', 1)$$,
      :'ws_a', current_setting('t.table'), current_setting('t.row'), :'ws_a' || '/' || current_setting('t.table') || '/' || current_setting('t.other_row') || '/f')),
  '23514', 'an attachment path must sit in its own row folder');

-- 5
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_assignees (workspace_id, table_id, row_id, user_id) values (%L, %L, %L, %L)$$, :'ws_a', current_setting('t.table'), current_setting('t.row'), :'carol'))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_assignees (workspace_id, table_id, row_id, user_id) values (%L, %L, %L, %L)$$, :'ws_a', current_setting('t.table'), current_setting('t.row'), :'carol')),
  'ok,23505', 'a user is assigned to a row once per status column (nulls not distinct)');

-- 6
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_followers (workspace_id, table_id, row_id, user_id, reason) values (%L, %L, %L, %L, 'stalker')$$, :'ws_a', current_setting('t.table'), current_setting('t.row'), :'carol')),
  '23514', 'follower reason is limited to manual, author, assignee, mention');

-- 7
select is(
  pg_temp.sqlstate_of(format($$insert into public.notifications (workspace_id, user_id, kind, title) values (%L, %L, 'spam', 't')$$, :'ws_a', :'carol')),
  '23514', 'notification kind is limited to the frozen list');

-- 8
select ok(
  exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'notifications_activity_unread_idx'
          and indexdef like '%WHERE%kind%activity%read_at IS NULL%'),
  'the partial unread-activity index for batching exists');

-- 9
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size, deleted_at) values (%1$L, %2$L, %3$L, %4$L, 'n', 1, now())$$,
      :'ws_a', current_setting('t.table'), current_setting('t.row'), :'ws_a' || '/' || current_setting('t.table') || '/' || current_setting('t.row') || '/f'))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_attachments (workspace_id, table_id, row_id, path, name, size) values (%1$L, %2$L, %3$L, %4$L, 'n', 1)$$,
      :'ws_a', current_setting('t.table'), current_setting('t.row'), :'ws_a' || '/' || current_setting('t.table') || '/' || current_setting('t.row') || '/f')),
  'ok,23505', 'a storage path has one attachment row, even when the first is soft-deleted');

-- 10
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_file_uploads (workspace_id, table_id, row_id, column_id, path) values (%1$L, %2$L, %3$L, %5$L, %4$L)$$,
      :'ws_a', current_setting('t.table'), current_setting('t.row'), :'ws_a' || '/' || current_setting('t.table') || '/' || current_setting('t.row') || '/f', current_setting('t.row')))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_file_uploads (workspace_id, table_id, row_id, column_id, path) values (%1$L, %2$L, %3$L, %5$L, %4$L)$$,
      :'ws_a', current_setting('t.table'), current_setting('t.row'), :'ws_a' || '/' || current_setting('t.table') || '/' || current_setting('t.row') || '/f', current_setting('t.row')))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_file_uploads (workspace_id, table_id, row_id, column_id, path) values (%1$L, %2$L, %3$L, %5$L, %4$L)$$,
      :'ws_a', current_setting('t.table'), current_setting('t.row'), :'ws_a' || '/' || current_setting('t.table') || '/' || current_setting('t.other_row') || '/f', current_setting('t.row'))),
  'ok,23505,23514', 'a file-column upload path is recorded once and must sit in its own row folder');

-- 11
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_assignees (workspace_id, table_id, row_id, user_id) values (%1$L, %2$L, %3$L, %4$L)$$, :'ws_a', current_setting('t.table'), current_setting('t.other_row'), :'carol'))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_assignees (workspace_id, table_id, row_id, user_id) values (%1$L, %2$L, %3$L, %4$L)$$, :'ws_a', current_setting('t.table2'), current_setting('t.other_row'), :'carol'))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_assignees (workspace_id, table_id, row_id, user_id) values (%1$L, %2$L, %3$L, %4$L)$$, :'ws_a', current_setting('t.table'), current_setting('t.other_row'), :'carol')),
  'ok,ok,23505', 'the same user can be assigned the same row id in two tables; a duplicate in one table is refused');

-- 13
select is(
  pg_temp.sqlstate_of(format($$insert into public.row_followers (workspace_id, table_id, row_id, user_id) values (%1$L, %2$L, %3$L, %4$L)$$, :'ws_a', current_setting('t.table'), current_setting('t.other_row'), :'carol'))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_followers (workspace_id, table_id, row_id, user_id) values (%1$L, %2$L, %3$L, %4$L)$$, :'ws_a', current_setting('t.table2'), current_setting('t.other_row'), :'carol'))
  || ',' ||
  pg_temp.sqlstate_of(format($$insert into public.row_followers (workspace_id, table_id, row_id, user_id) values (%1$L, %2$L, %3$L, %4$L)$$, :'ws_a', current_setting('t.table'), current_setting('t.other_row'), :'carol')),
  'ok,ok,23505', 'the same user can follow the same row id in two tables; a duplicate in one table is refused');

select ok(exists (select 1 from pg_indexes where schemaname = 'public' and tablename = 'notifications' and indexname = 'notifications_id_idx' and indexdef like '%(id)'), 'notifications has an index on id for tenant resolution');

select * from finish();
rollback;
