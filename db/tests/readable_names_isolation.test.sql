-- @feature data-model
-- @description private.assert_schema_version refuses repeatable read and serializable (Track A Task 3 review)
-- Own file: the isolation level must be set before the transaction's first query.
begin isolation level repeatable read;
create extension if not exists pgtap with schema extensions;
select plan(3);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set mod    '01900000-0000-7000-8000-00000000f011'
\set tbl    '01900000-0000-7000-8000-00000000f012'

insert into public.modules (id, workspace_id, key, name) values (:'mod', :'ws_a', 'rn_iso', 'Iso');
insert into public.data_tables (id, workspace_id, module_id, key, name, physical_name)
values (:'tbl', :'ws_a', :'mod', 'rn_iso', 'Iso', 'rn_iso');

select is(current_setting('transaction_isolation'), 'repeatable read', 'the file runs at repeatable read');
select throws_ok(format($$select private.assert_schema_version(%L, 1)$$, :'tbl'), 'WB002', 'schema_version_check_needs_read_committed', 'repeatable read raises WB002');
select throws_ok(format($$select private.assert_schema_version(%L, 2)$$, :'tbl'), 'WB002', 'schema_version_check_needs_read_committed', 'even a mismatching version raises WB002, not WB001');

select * from finish();
rollback;
