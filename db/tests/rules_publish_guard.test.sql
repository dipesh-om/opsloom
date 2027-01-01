-- @feature rules
-- @description rules: wb_app can publish a draft only as the service does (next number, stamped, nothing else changed); no drafts on archived rules
-- Run with: node scripts/db.mjs test db/tests/rules_publish_guard.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(17);

\set alice  '11111111-1111-1111-1111-111111111111'
\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set rule   '01900000-0000-7000-8000-0000000c0001'
\set rulea  '01900000-0000-7000-8000-0000000c0002'
\set vd     '01900000-0000-7000-8000-0000000c0011'
\set vd2    '01900000-0000-7000-8000-0000000c0012'
\set vda    '01900000-0000-7000-8000-0000000c0013'

create function pg_temp.login(p_uid uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ':' || sqlerrm;
end $$;

-- Fixture (postgres): a live rule with a draft, and an archived rule with a draft.
insert into public.rules (workspace_id, id, key, name, kind)
values (:'ws_a', :'rule', 'guard_live', 'Live', 'expression');
insert into public.rules (workspace_id, id, key, name, kind, archived_at)
values (:'ws_a', :'rulea', 'guard_gone', 'Archived', 'expression', now());
insert into public.rule_versions (workspace_id, id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash, published_at)
values (:'ws_a', :'vd', :'rule', null, 'draft', null, '{}', '{}', '1', '{"type":"number"}', '[]', 'h1', null);

-- 1 postgres (migrations, seeds, fixtures) is not restricted by the publish guard, but an archived rule takes no draft from anyone
select is(
  pg_temp.sqlstate_of(format($$insert into public.rule_versions (workspace_id, id, rule_id, status, inputs, params, body, output, tests, content_hash)
    values (%L, %L, %L, 'draft', '{}', '{}', '1', '{"type":"number"}', '[]', 'x')$$, :'ws_a', :'vda', :'rulea')),
  'PT409:rule_archived', 'no role can insert a draft on an archived rule');

set local role wb_app;
select pg_temp.login(:'alice');

-- 2 an insert of an already published version
select set_config('t.ins', pg_temp.sqlstate_of(format($$insert into public.rule_versions (workspace_id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash, published_at, published_by)
    values (%L, %L, 1, 'published', '2026-01-01', '{}', '{}', '1', '{"type":"number"}', '[]', 'x', now(), %L)$$, :'ws_a', :'rule', :'alice')), true);
-- 2b an insert of a row that skips the draft and the publish step (retired straight away, so it takes a number)
select set_config('t.insret', pg_temp.sqlstate_of(format($$insert into public.rule_versions (workspace_id, rule_id, version_no, status, effective_from, inputs, params, body, output, tests, content_hash)
    values (%L, %L, 7, 'retired', '2026-01-01', '{}', '{}', '1', '{"type":"number"}', '[]', 'x')$$, :'ws_a', :'rule')), true);
-- 3 draft to published with no mark from the service
select set_config('t.nomark', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'published', version_no = 1, effective_from = '2026-01-01', published_at = now(), published_by = %L where id = %L$$, :'alice', :'vd')), true);
-- 4 with the mark, but a wrong number, no stamp, a changed body, another version's mark
select set_config('wb.rule_publish', :'vd', true);
select set_config('t.badno', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'published', version_no = 5, effective_from = '2026-01-01', published_at = now(), published_by = %L where id = %L$$, :'alice', :'vd')), true);
select set_config('t.nostamp', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'published', version_no = 1, effective_from = '2026-01-01', published_at = now() where id = %L$$, :'vd')), true);
select set_config('t.body', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'published', version_no = 1, effective_from = '2026-01-01', published_at = now(), published_by = %L, body = '2' where id = %L$$, :'alice', :'vd')), true);
select set_config('t.retire', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'retired', version_no = 1, effective_from = '2026-01-01' where id = %L$$, :'vd')), true);
select set_config('wb.rule_publish', :'vd2', true);
select set_config('t.othermark', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'published', version_no = 1, effective_from = '2026-01-01', published_at = now(), published_by = %L where id = %L$$, :'alice', :'vd')), true);
-- 5 the real step
select set_config('wb.rule_publish', :'vd', true);
select set_config('t.ok', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'published', version_no = 1, effective_from = '2026-01-01', published_at = now(), published_by = %L where id = %L$$, :'alice', :'vd')), true);
-- 6 the next draft (a new row) may not take a used number, nor skip one
insert into public.rule_versions (workspace_id, id, rule_id, status, inputs, params, body, output, tests, content_hash, edited_by)
  values (:'ws_a', :'vd2', :'rule', 'draft', '{}', '{}', '2', '{"type":"number"}', '[]', 'h2', :'alice');
select set_config('wb.rule_publish', :'vd2', true);
select set_config('t.reuse', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'published', version_no = 1, effective_from = '2026-02-01', published_at = now(), published_by = %L where id = %L$$, :'alice', :'vd2')), true);
select set_config('t.skip', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'published', version_no = 3, effective_from = '2026-02-01', published_at = now(), published_by = %L where id = %L$$, :'alice', :'vd2')), true);
select set_config('t.ok2', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'published', version_no = 2, effective_from = '2026-02-01', published_at = now(), published_by = %L where id = %L$$, :'alice', :'vd2')), true);
-- 7 retiring a published version still works; a draft on a live rule can be saved; on an archived one it cannot
select set_config('t.retired', pg_temp.sqlstate_of(format($$update public.rule_versions set status = 'retired' where id = %L$$, :'vd2')), true);
select set_config('t.newdraft', pg_temp.sqlstate_of(format($$insert into public.rule_versions (workspace_id, rule_id, status, inputs, params, body, output, tests, content_hash)
    values (%L, %L, 'draft', '{}', '{}', '3', '{"type":"number"}', '[]', 'h3')$$, :'ws_a', :'rule')), true);
select set_config('t.archived', pg_temp.sqlstate_of(format($$insert into public.rule_versions (workspace_id, rule_id, status, inputs, params, body, output, tests, content_hash)
    values (%L, %L, 'draft', '{}', '{}', '1', '{"type":"number"}', '[]', 'x')$$, :'ws_a', :'rulea')), true);
select set_config('request.jwt.claims', '', true);
reset role;

select is(current_setting('t.ins'), 'PT409:publish_unchecked', 'wb_app cannot insert a version that is already published');
select is(current_setting('t.insret'), 'PT409:publish_unchecked', 'wb_app cannot insert a version that is not a draft');
select is(current_setting('t.nomark'), 'PT409:publish_unchecked', 'a draft does not become published without the publish step announcing itself');
select is(current_setting('t.badno'), 'PT409:publish_unchecked', 'the number must be the next one (5 is not 1)');
select is(current_setting('t.nostamp'), 'PT409:publish_unchecked', 'a published version needs published_by');
select is(current_setting('t.body'), 'PT409:publish_unchecked', 'publishing cannot change the content');
select is(current_setting('t.retire'), 'PT409:publish_unchecked', 'a draft cannot be made retired');
select is(current_setting('t.othermark'), 'PT409:publish_unchecked', 'the announcement must name this version');
select is(current_setting('t.ok'), 'ok', 'the draft publishes as version 1 with the mark, the stamp and nothing else changed');
select is(current_setting('t.reuse'), 'PT409:publish_unchecked', 'a number already used is refused');
select is(current_setting('t.skip'), 'PT409:publish_unchecked', 'a number cannot be skipped');
select is(current_setting('t.ok2'), 'ok', 'the next draft publishes as version 2');
select is(current_setting('t.retired'), 'ok', 'a published version can still be retired');
select is(current_setting('t.newdraft'), 'ok', 'a draft can be saved on a live rule');
select is(current_setting('t.archived'), 'PT409:rule_archived', 'wb_app cannot save a draft on an archived rule');
select results_eq(
  format($$select version_no, status from public.rule_versions where rule_id = %L and version_no is not null order by version_no$$, :'rule'),
  $$values (1, 'published'::text), (2, 'retired'::text)$$, 'only the two checked steps happened');

select * from finish();
rollback;
