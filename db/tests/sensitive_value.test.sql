-- @feature integrations
-- @description SP-CB-01 sensitive value vault wrappers: security definer, wb_app-only, tenant-checked names, internal store/fetch/remove stay ungranted
-- Run with: node scripts/db.mjs test sensitive_value.test.sql
begin;
create extension if not exists pgtap with schema extensions;
select plan(5);

-- 1  the three wrappers exist, are security definer with an empty search_path
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'private' and p.proname in ('sensitive_value_put', 'sensitive_value_get', 'sensitive_value_delete')
      and p.prosecdef and p.proconfig @> array['search_path=""']),
  3, 'sensitive_value_put/get/delete are security definer with search_path set to empty');

-- 2  wb_app only
select ok(has_function_privilege('wb_app', 'private.sensitive_value_put(uuid,uuid,int,bytea,bytea)', 'execute')
      and has_function_privilege('wb_app', 'private.sensitive_value_get(uuid,uuid)', 'execute')
      and has_function_privilege('wb_app', 'private.sensitive_value_delete(uuid,uuid)', 'execute')
      and not has_function_privilege('authenticated', 'private.sensitive_value_put(uuid,uuid,int,bytea,bytea)', 'execute')
      and not has_function_privilege('service_role', 'private.sensitive_value_get(uuid,uuid)', 'execute')
      and not has_function_privilege('anon', 'private.sensitive_value_delete(uuid,uuid)', 'execute'),
  'the wrappers are executable by wb_app and by no other login role');

-- 3  the internal helpers behind them stay granted to nobody
select ok(not has_function_privilege('wb_app', 'private.secret_store(uuid,text,uuid,int,bytea,bytea)', 'execute')
      and not has_function_privilege('wb_app', 'private.secret_fetch(uuid,text,uuid)', 'execute')
      and not has_function_privilege('wb_app', 'private.secret_remove(uuid,text)', 'execute'),
  'wb_app cannot call secret_store/fetch/remove directly (so it cannot choose a stored name)');

-- 4  the wrapper source builds the name itself and checks membership
select ok((select bool_and(prosrc like '%''sv:''%' and prosrc like '%is_member%') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'private' and p.proname in ('sensitive_value_put', 'sensitive_value_get', 'sensitive_value_delete')),
  'each wrapper checks membership and builds the sv:<workspace>:<token> name itself');

-- 5  a caller who is not a member of the workspace is refused (no session, no claims)
set local role wb_app;
select throws_ok($$select private.sensitive_value_get('acacacac-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111')$$, null, null, 'a non-member cannot fetch');
reset role;

select * from finish();
rollback;
