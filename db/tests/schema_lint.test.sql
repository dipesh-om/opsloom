-- @feature data-model
-- @description every tenant table is workspace-scoped and shard-ready (spec §5.8)
-- Run with: node scripts/db.mjs test schema_lint.test.sql   (everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(88);

-- Tenant tables = public base tables minus the global ones (spec §5.8: workspaces is the shard directory,
-- profiles is identity, permission_catalog is reference data replicated to every shard,
-- scheduler_runs (0025) is global scheduler status, one row per system scheduler).
create function pg_temp.tenant_tables() returns table (oid oid, name text) language sql stable as $$
  select c.oid, c.relname::text
  from pg_class c
  where c.relnamespace = 'public'::regnamespace
    and c.relkind in ('r', 'p')
    and c.relname not in ('workspaces', 'profiles', 'permission_catalog', 'scheduler_runs',
                          -- 0030 platform tables: global by decision X-D1 (no workspace_id, no tenant wall, no client grant)
                          'platform_members', 'platform_audit_log', 'platform_ticks',
                          -- SP1-05b: the platform audit export is staff-wide, not a workspace's (own_rows: the requester, and still on the platform team)
                          'platform_audit_export_jobs', 'platform_audit_export_files')
$$;

-- Lints 3, 4, 7, 8 and 11 are functions so their self-tests run the very same query.
create function pg_temp.lint_uniques() returns setof text language sql stable as $$
  select t.name || '.' || ic.relname
  from pg_temp.tenant_tables() t
  join pg_index i on i.indrelid = t.oid and i.indisunique
  join pg_class ic on ic.oid = i.indexrelid
  where (i.indkey[0] = 0  -- an expression as the first key
     or (select a.attname from pg_attribute a where a.attrelid = t.oid and a.attnum = i.indkey[0]) <> 'workspace_id')
    -- reviewed exception (0010): the public webhook URL keys on the connector id alone, so it must be platform-unique
    and ic.relname <> 'payment_connectors_connector_id_key'
$$;

create function pg_temp.lint_fks() returns setof text language sql stable as $$
  select t.name || '.' || k.conname
  from pg_temp.tenant_tables() t
  join pg_constraint k on k.conrelid = t.oid and k.contype = 'f'
  where k.confrelid in (select oid from pg_temp.tenant_tables())
    and (   cardinality(k.conkey) < 2  -- (workspace_id) alone does not pin the referenced row
         or (select a.attname from pg_attribute a where a.attrelid = k.conrelid and a.attnum = k.conkey[1]) <> 'workspace_id'
         or (select a.attname from pg_attribute a where a.attrelid = k.confrelid and a.attnum = k.confkey[1]) <> 'workspace_id')
$$;

-- Lint 7: the only policy that applies to wb_app (or to PUBLIC, which includes wb_app) on a tenant table is
-- tenant_wall, for all commands, exactly `private.is_member(workspace_id)` in USING and WITH CHECK. Client
-- (`authenticated`) policies from 02 §2.1 are allowed alongside. Reviewed exceptions are listed by name in
-- pg_temp.extra_wb_app_policies (K's workspace-bootstrap insert policies); a track adding another extends that list
-- in the same PR. Reports `<table>` when tenant_wall is missing, else `<table>.<policy>` for each offending policy.
create function pg_temp.extra_wb_app_policies() returns setof text language sql immutable as $$
  values ('workspace_members.members_bootstrap_owner'), ('workspace_members.members_join'),
         ('workspace_db_role_health.worker_insert'), ('workspace_db_role_health.worker_update'),  -- X1: worker-only writes
         ('notification_user_preferences.own_rows'),  -- SP1-06c: restrictive own-rows wall on top of tenant_wall
         ('audit_export_jobs.own_rows'), ('audit_export_files.own_rows')  -- SP1-05b: an audit export is private to the person who asked (restrictive, on top of tenant_wall)
$$;

create function pg_temp.norm_expr(e pg_node_tree, rel oid) returns text language sql stable as $$
  select regexp_replace(regexp_replace(coalesce(pg_get_expr(e, rel), ''), '\s+', '', 'g'), '^\((.*)\)$', '\1')
$$;

create function pg_temp.lint_policies() returns setof text language sql stable as $$
  select t.name from pg_temp.tenant_tables() t
  where not exists (select 1 from pg_policy p where p.polrelid = t.oid and p.polname = 'tenant_wall')
  union all
  select t.name || '.' || p.polname
  from pg_temp.tenant_tables() t
  join pg_policy p on p.polrelid = t.oid
  where ('wb_app'::regrole::oid = any (p.polroles) or 0::oid = any (p.polroles) or p.polname = 'tenant_wall')
    and t.name || '.' || p.polname not in (select * from pg_temp.extra_wb_app_policies())
    and (   p.polname <> 'tenant_wall'
         or p.polroles <> array['wb_app'::regrole::oid]
         or (p.polcmd <> '*' and not (t.name = 'workspace_db_role_health' and p.polcmd = 'r'))  -- X1: select-only wall
         or not p.polpermissive
         or pg_temp.norm_expr(p.polqual, p.polrelid) <> 'private.is_member(workspace_id)'
         or (pg_temp.norm_expr(p.polwithcheck, p.polrelid) <> 'private.is_member(workspace_id)'
             and not (t.name = 'workspace_db_role_health' and p.polcmd = 'r')))
$$;

-- Lint 8: tgtype bits ROW = 1, BEFORE = 2, UPDATE = 16; tgenabled 'D' = disabled.
create function pg_temp.lint_keep_triggers() returns setof text language sql stable as $$
  select t.name from pg_temp.tenant_tables() t
  where not exists (select 1 from pg_trigger g
                    where g.tgrelid = t.oid and not g.tgisinternal
                      and g.tgfoid = 'private.keep_workspace_id()'::regprocedure
                      and g.tgtype::int & 1 = 1 and g.tgtype::int & 2 = 2 and g.tgtype::int & 16 = 16
                      and g.tgenabled <> 'D')
$$;

-- Lint 11: explicit ACL entries (table-level from pg_class.relacl, column-level from pg_attribute.attacl) held by
-- anon, authenticated or PUBLIC on relations in public; the allow-list is empty: `+` = extra, `-` = missing.
create function pg_temp.lint_client_grants() returns setof text language sql stable as $$
  with actual as (
    select case x.grantee when 0 then 'PUBLIC' else x.grantee::regrole::text end || ' ' || c.relname || ' ' || x.privilege_type g
    from pg_class c cross join lateral aclexplode(c.relacl) x
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      and x.grantee in (0, 'anon'::regrole, 'authenticated'::regrole)
    union
    select case x.grantee when 0 then 'PUBLIC' else x.grantee::regrole::text end || ' ' || c.relname || '.' || a.attname || ' ' || x.privilege_type
    from pg_class c
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attacl is not null
    cross join lateral aclexplode(a.attacl) x
    where c.relnamespace = 'public'::regnamespace
      and x.grantee in (0, 'anon'::regrole, 'authenticated'::regrole)
  ), expected(g) as (
    -- the client roles hold nothing (CLEAN1-T5c): the server connects as wb_app / wb_service only, there is no PostgREST
    select null::text where false
  )
  (select '+ ' || g from actual except select '+ ' || g from expected)
  union all
  (select '- ' || g from expected except select '- ' || g from actual)
$$;

-- 1
select is_empty($$
  select t.name from pg_temp.tenant_tables() t
  where not exists (select 1 from pg_attribute a
                    where a.attrelid = t.oid and a.attname = 'workspace_id' and a.attnotnull and not a.attisdropped)
$$, 'every tenant table has a non-null workspace_id');

-- 2
select is_empty($$
  select t.name from pg_temp.tenant_tables() t
  left join pg_constraint k on k.conrelid = t.oid and k.contype = 'p'
  where k.oid is null
     or (select a.attname from pg_attribute a where a.attrelid = t.oid and a.attnum = k.conkey[1]) <> 'workspace_id'
$$, 'every tenant primary key starts with workspace_id');

-- 3
select is_empty('select * from pg_temp.lint_uniques()',
  'every unique constraint and unique index on a tenant table starts with workspace_id');

-- 4
select is_empty('select * from pg_temp.lint_fks()',
  'every foreign key between tenant tables is composite with workspace_id first on both sides');

-- 5
select is_empty($$
  select t.name || '.' || a.attname
  from pg_temp.tenant_tables() t
  join pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
  left join pg_attrdef d on d.adrelid = t.oid and d.adnum = a.attnum
  where a.attidentity <> '' or pg_get_expr(d.adbin, d.adrelid) like '%nextval(%'
$$, 'no tenant table column uses a global sequence or an identity');

-- 6
select is_empty($$
  select t.name from pg_temp.tenant_tables() t join pg_class c on c.oid = t.oid where not c.relrowsecurity
$$, 'row level security is enabled on every tenant table');

-- 7
select is_empty('select * from pg_temp.lint_policies()',
  'every tenant table has tenant_wall = is_member(workspace_id) for wb_app and no other wb_app/PUBLIC policy');

-- 8
select is_empty('select * from pg_temp.lint_keep_triggers()',
  'every tenant table has an enabled BEFORE UPDATE FOR EACH ROW keep_workspace_id trigger');

-- 9 lint self-tests (scratch objects inside this rolled-back transaction; each is removed before the next lint).
-- 9a: lint 3 reports a unique constraint and a unique index that do not lead with workspace_id.
create table public.lint_scratch (workspace_id uuid not null, id uuid, unique (id));
create unique index lint_scratch_id_ws_idx on public.lint_scratch (id, workspace_id);
select is(
  array(select * from pg_temp.lint_uniques() order by 1),
  array['lint_scratch.lint_scratch_id_key', 'lint_scratch.lint_scratch_id_ws_idx'],
  'lint 3 self-test: a unique (id) constraint and a unique index on (id, workspace_id) are reported');
drop table public.lint_scratch;

-- 9b: lint 4 reports a single-column FK between tenant tables, whether or not the column is workspace_id.
create table public.lint_parent (workspace_id uuid not null, id uuid not null, primary key (workspace_id, id),
  unique (id), unique (workspace_id));
create table public.lint_child (workspace_id uuid not null, id uuid not null, parent_id uuid,
  primary key (workspace_id, id),
  constraint lint_child_parent_fk foreign key (parent_id) references public.lint_parent (id),
  constraint lint_child_ws_fk foreign key (workspace_id) references public.lint_parent (workspace_id));
select is(
  array(select * from pg_temp.lint_fks() order by 1),
  array['lint_child.lint_child_parent_fk', 'lint_child.lint_child_ws_fk'],
  'lint 4 self-test: single-column FKs (parent_id) and (workspace_id) between tenant tables are reported');
drop table public.lint_child, public.lint_parent;

-- 9c: lint 7 reports an extra wb_app policy, a PUBLIC policy, and a tenant_wall that is not is_member(workspace_id);
-- the allow-listed extra policies (0005's members_bootstrap_owner and members_join, both `with check` other than
-- is_member) are not reported.
create policy lint_extra on public.audit_log for select to wb_app using (true);
create policy lint_public on public.notifications for select using (true);
create table public.lint_scratch (workspace_id uuid not null, id uuid not null, primary key (workspace_id, id));
alter table public.lint_scratch enable row level security;
create policy tenant_wall on public.lint_scratch for all to wb_app using (true) with check (private.is_member(workspace_id));
select is(
  array(select * from pg_temp.lint_policies() order by 1)
    || array(select 'present: ' || polname from pg_policy
             where polrelid = 'public.workspace_members'::regclass and polname in ('members_bootstrap_owner', 'members_join')
             order by 1),
  array['audit_log.lint_extra', 'lint_scratch.tenant_wall', 'notifications.lint_public',
        'present: members_bootstrap_owner', 'present: members_join'],
  'lint 7 self-test: a using (true) extra policy, a PUBLIC policy and a using (true) tenant_wall are reported (an allow-listed one is not)');
drop policy lint_extra on public.audit_log;
drop policy lint_public on public.notifications;
drop table public.lint_scratch;

-- 9d: lint 8 reports keep_workspace_id triggers that are AFTER, statement-level, INSERT-only or disabled.
create table public.lint_after (workspace_id uuid not null, primary key (workspace_id));
create trigger keep_workspace_id after update on public.lint_after
  for each row execute function private.keep_workspace_id();
create table public.lint_stmt (workspace_id uuid not null, primary key (workspace_id));
create trigger keep_workspace_id before update on public.lint_stmt
  for each statement execute function private.keep_workspace_id();
create table public.lint_insert (workspace_id uuid not null, primary key (workspace_id));
create trigger keep_workspace_id before insert on public.lint_insert
  for each row execute function private.keep_workspace_id();
create table public.lint_disabled (workspace_id uuid not null, primary key (workspace_id));
create trigger keep_workspace_id before update on public.lint_disabled
  for each row execute function private.keep_workspace_id();
alter table public.lint_disabled disable trigger keep_workspace_id;
select is(
  array(select * from pg_temp.lint_keep_triggers() order by 1),
  array['lint_after', 'lint_disabled', 'lint_insert', 'lint_stmt'],
  'lint 8 self-test: AFTER, statement-level, INSERT-only and disabled keep_workspace_id triggers are reported');
drop table public.lint_after, public.lint_stmt, public.lint_insert, public.lint_disabled;

-- 10 (controller decision, Task 4 review): private functions start from no client access. Supabase grants
-- PUBLIC execute on new functions, so a later migration that forgets its revoke is caught here.
-- `authenticated` may execute no private function (it has no client policy since CLEAN1-T5c). storage.objects has no client policy (Track N Task 2, decided by the human 2026-09-28: downloads
-- only through service-signed URLs), so no storage helper is on this list.
select is_empty($$
  select p.oid::regprocedure::text || ' -> ' || who
  from pg_proc p
  cross join lateral (
    select 'PUBLIC' as who
    where exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                  where x.grantee = 0 and x.privilege_type = 'EXECUTE')
    union all
    select 'anon' where has_function_privilege('anon', p.oid, 'execute')
    union all
    select 'authenticated' where has_function_privilege('authenticated', p.oid, 'execute')
  ) g
  where p.pronamespace = 'private'::regnamespace
$$, 'no private function is executable by PUBLIC, anon or authenticated');

-- 11 (Track 0 review, CLEAN1-T5c) anon, authenticated and PUBLIC hold no privilege on a public relation or column.
select is_empty('select * from pg_temp.lint_client_grants()',
  'anon, authenticated and PUBLIC hold no privilege on public relations');

-- 12 lint 11 self-test: extra table and column grants are reported.
grant insert on public.audit_log to authenticated;
grant update (title) on public.notifications to authenticated;
grant select on public.jobs to anon;
select is(
  array(select g from pg_temp.lint_client_grants() g order by g collate "C"),
  array['+ anon jobs SELECT', '+ authenticated audit_log INSERT', '+ authenticated notifications.title UPDATE'],
  'lint 11 self-test: extra table and column grants are reported');
revoke insert on public.audit_log from authenticated;
revoke update (title) on public.notifications from authenticated;
revoke select on public.jobs from anon;

-- Every table of 02-interfaces.md §2 rows 0001-0007.
-- 0001
select has_table('public', 'profiles', 'profiles');
select has_table('public', 'workspaces', 'workspaces');
select has_table('public', 'workspace_members', 'workspace_members');
select has_table('public', 'workspace_invitations', 'workspace_invitations');
select has_table('public', 'workspace_roles', 'workspace_roles');
select has_table('public', 'workspace_quotas', 'workspace_quotas');
select has_table('public', 'audit_log', 'audit_log');
select has_table('public', 'notifications', 'notifications');
select has_table('public', 'request_idempotency', 'request_idempotency');
-- 0002
select has_table('public', 'circuit_breakers', 'circuit_breakers');
select has_table('public', 'forms', 'forms');
select has_table('public', 'form_versions', 'form_versions');
select has_table('public', 'functions', 'functions');
select has_table('public', 'function_versions', 'function_versions');
select has_table('public', 'function_results', 'function_results');
select has_table('public', 'connectors', 'connectors');
select has_table('public', 'connector_operations', 'connector_operations');
select has_table('public', 'integration_calls', 'integration_calls');
select has_table('public', 'integration_rate', 'integration_rate');
-- 0003
select has_table('public', 'workflows', 'workflows');
select has_table('public', 'workflow_versions', 'workflow_versions');
select has_table('public', 'states', 'states');
select has_table('public', 'transitions', 'transitions');
select has_table('public', 'emitters', 'emitters');
select has_table('public', 'state_timers', 'state_timers');
select has_table('public', 'invokers', 'invokers');
select has_table('public', 'event_types', 'event_types');
select has_table('public', 'workflow_runs', 'workflow_runs');
select has_table('public', 'run_history', 'run_history');
select has_table('public', 'run_timers', 'run_timers');
select has_table('public', 'events', 'events');
select has_table('public', 'jobs', 'jobs');
-- 0004
select has_table('public', 'modules', 'modules');
select has_table('public', 'data_tables', 'data_tables');
select has_table('public', 'data_columns', 'data_columns');
select has_table('public', 'table_workflows', 'table_workflows');
select has_table('public', 'table_views', 'table_views');
select has_table('public', 'table_user_state', 'table_user_state');
select has_table('public', 'row_history', 'row_history');
select has_table('public', 'row_comments', 'row_comments');
select has_table('public', 'row_attachments', 'row_attachments');
select has_table('public', 'row_assignees', 'row_assignees');
select has_table('public', 'row_followers', 'row_followers');
-- 0005
select has_table('public', 'permission_catalog', 'permission_catalog');
select has_table('public', 'workspace_attributes', 'workspace_attributes');
select has_table('public', 'module_access', 'module_access');
select has_table('public', 'table_access', 'table_access');
select has_table('public', 'column_access', 'column_access');
select has_table('public', 'workflow_access', 'workflow_access');
select has_table('public', 'state_column_locks', 'state_column_locks');
-- 0006
select has_table('public', 'inflow_connections', 'inflow_connections');
select has_table('public', 'inflow_syncs', 'inflow_syncs');
select has_table('public', 'inflow_runs', 'inflow_runs');
select has_table('public', 'inflow_run_pages', 'inflow_run_pages');
select has_table('public', 'inflow_run_errors', 'inflow_run_errors');
select has_table('public', 'inflow_webhook_receipts', 'inflow_webhook_receipts');
select has_table('public', 'inflow_usage', 'inflow_usage');
-- 0010
select has_table('public', 'payment_connectors', 'payment_connectors');
select has_table('public', 'payment_terminals', 'payment_terminals');
select has_table('public', 'payment_requests', 'payment_requests');
select has_table('public', 'payment_events', 'payment_events');
select has_table('public', 'payment_bindings', 'payment_bindings');
select has_function('private', 'payment_webhook_target', 'private.payment_webhook_target(uuid) exists (0010)');
-- 0007
select has_table('public', 'rate_buckets', 'rate_buckets');
select has_table('public', 'event_deliveries', 'event_deliveries');

-- Skeleton stubs (both return 0 until D / E write their bodies).
select has_function('private', 'enqueue_due_timers', 'private.enqueue_due_timers() exists (0003 stub)');
select has_function('private', 'enqueue_due_syncs', 'private.enqueue_due_syncs() exists (0006 stub)');

-- 0004 (track A Task 1): delete behaviour of FKs into data_tables, and the generic row trigger functions.
select is_empty($$
  select c.conrelid::regclass::text || '.' || c.conname
  from pg_constraint c
  where c.contype = 'f' and c.confrelid = 'public.data_tables'::regclass
    and c.conrelid::regclass::text in ('data_columns', 'table_workflows', 'table_views', 'table_user_state', 'row_history',
                                       'row_comments', 'row_attachments', 'row_assignees', 'row_followers')
    and c.confdeltype <> 'c'
$$, 'every FK into data_tables from a 0004 table is on delete cascade');

select is(
  array(select c.conrelid::regclass::text || ':' || c.confdeltype::text || ':'
               || coalesce((select string_agg(a.attname, ',') from pg_attribute a
                            where a.attrelid = c.conrelid and a.attnum = any (c.confdelsetcols)), '')
        from pg_constraint c
        where c.contype = 'f' and c.confrelid = 'public.data_tables'::regclass
          and c.conrelid::regclass::text in ('forms', 'integration_calls', 'notifications', 'workflow_runs', 'invokers')
        order by 1),
  array['forms:n:table_id', 'integration_calls:n:table_id', 'invokers:n:table_id', 'notifications:n:table_id',
        'workflow_runs:n:table_id'],
  'FKs into data_tables from forms, integration_calls, notifications, workflow_runs, invokers are on delete set null (table_id)');

select has_function('private', 'row_before_write', 'private.row_before_write() exists (0004)');
select has_function('private', 'row_after_write', 'private.row_after_write() exists (0004)');
select has_function('private', 'row_search_text', array['jsonb', 'jsonb'], 'private.row_search_text(jsonb, jsonb) exists (0004)');

-- 92 (0021) the identity tables are global (Better Auth's, no workspace): not tenant tables, no workspace_id, RLS on.
select is_empty($$
  select c.relname from pg_class c
  where c.relnamespace = 'identity'::regnamespace and c.relkind in ('r', 'p')
    and (not c.relrowsecurity
         or exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id' and not a.attisdropped))
$$, 'identity tables are global: RLS on and no workspace_id');

select * from finish();
rollback;
