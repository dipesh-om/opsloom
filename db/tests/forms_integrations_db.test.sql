-- @feature forms
-- @description forms and form versions: key check, v3 only, published definitions frozen, one draft per form
-- Run with: node scripts/db.mjs test forms_integrations_db.test.sql   (expects the seed; everything is rolled back)
begin;
create extension if not exists pgtap with schema extensions;
select plan(15);

\set ws_a 'acacacac-0000-0000-0000-000000000001'
\set form   '01900000-0000-7000-8000-0000000a0001'
\set v1     '01900000-0000-7000-8000-0000000a0011'
\set v2     '01900000-0000-7000-8000-0000000a0012'

-- Fixture (postgres): form F in Acme with v1 published and v2 a draft.
insert into public.forms (workspace_id, id, key, name) values (:'ws_a', :'form', 'vendor_form', 'Vendor');
insert into public.form_versions (workspace_id, id, form_id, version, status, definition, published_at)
values (:'ws_a', :'v1', :'form', 1, 'published',
        '{"schema_version":3,"settings":{"store_at":null,"submit_label":"Submit","layout":"single"},"sections":[],"actions":[]}', now()),
       (:'ws_a', :'v2', :'form', 2, 'draft',
        '{"schema_version":3,"settings":{"store_at":null,"submit_label":"Submit","layout":"single"},"sections":[],"actions":[]}', null);

-- 1
select throws_ok(
  format($$insert into public.forms (workspace_id, key, name) values (%L, 'Bad Key', 'x')$$, :'ws_a'),
  '23514', null, 'form key regex enforced');

-- 2
select throws_ok(
  format($$insert into public.forms (workspace_id, key, name) values (%L, 'x', 'x')$$, :'ws_a'),
  '23514', null, 'a form key has at least two characters');

-- 3
select throws_ok(
  format($$insert into public.form_versions (workspace_id, form_id, version, status, definition)
           values (%L, %L, 3, 'archived', '{"schema_version":2,"sections":[]}')$$, :'ws_a', :'form'),
  '23514', null, 'only schema_version 3 definitions are stored');

-- 4
select throws_ok(
  format($$insert into public.form_versions (workspace_id, form_id, version, status, definition)
           values (%L, %L, 3, 'archived', '{"sections":[]}')$$, :'ws_a', :'form'),
  '23514', null, 'a definition without schema_version is refused');

-- 5
select throws_ok(
  format($$update public.form_versions set definition = %L::jsonb where workspace_id = %L and id = %L$$,
         '{"schema_version":3,"settings":{},"sections":[],"actions":[]}', :'ws_a', :'v1'),
  'PT409', 'not_draft', 'published definition is frozen');

-- 6
select lives_ok(
  format($$update public.form_versions set status = 'archived' where workspace_id = %L and id = %L$$, :'ws_a', :'v1'),
  'a published version can be archived without touching its definition');

-- 6b
select throws_ok(
  format($$update public.form_versions set definition = %L::jsonb where workspace_id = %L and id = %L$$,
         '{"schema_version":3,"settings":{},"sections":[],"actions":[]}', :'ws_a', :'v1'),
  'PT409', 'not_draft', 'an archived definition is frozen too');

-- 6c
select throws_ok(
  format($$update public.form_versions set status = 'draft' where workspace_id = %L and id = %L$$, :'ws_a', :'v1'),
  'PT409', 'not_draft', 'a version that left draft never returns to it');

-- 7
select lives_ok(
  format($$update public.form_versions set definition = %L::jsonb where workspace_id = %L and id = %L$$,
         '{"schema_version":3,"settings":{},"sections":[],"actions":[]}', :'ws_a', :'v2'),
  'a draft definition can be edited');

-- 8
select throws_ok(
  format($$insert into public.form_versions (workspace_id, form_id, version, status, definition)
           values (%L, %L, 3, 'draft', '{"schema_version":3,"sections":[]}')$$, :'ws_a', :'form'),
  '23505', null, 'one draft per form');

-- 9: a second form, to point at the first form's version
insert into public.forms (workspace_id, id, key, name) values (:'ws_a', '01900000-0000-7000-8000-0000000a0002', 'other_form', 'Other');

select throws_ok(
  format($$update public.forms set published_version_id = %L where workspace_id = %L and id = '01900000-0000-7000-8000-0000000a0002';
           set constraints forms_published_version_fkey immediate$$, :'v2', :'ws_a'),
  '23503', null, 'published_version_id cannot point at another form''s version');

-- 10
select lives_ok(
  format($$update public.forms set published_version_id = %L where workspace_id = %L and id = %L;
           set constraints forms_published_version_fkey immediate$$, :'v1', :'ws_a', :'form'),
  'published_version_id may point at a version of the same form');

-- 11
select throws_ok(
  format($$delete from public.form_versions where workspace_id = %L and id = %L;
           set constraints forms_published_version_fkey immediate$$, :'ws_a', :'v1'),
  '23503', null, 'the pointed-to version cannot be deleted alone');

-- 12-13: F2 (spec 11.2): form file checks read size and type through StorageService.objectInfo, so the security-definer
-- helper over storage.objects is gone (0022), and so is the earlier unused owner helper.
select ok(not exists (select 1 from pg_proc where pronamespace = 'private'::regnamespace and proname = 'storage_object_info'),
  'private.storage_object_info is dropped (0022)');
select ok(not exists (select 1 from pg_proc where pronamespace = 'private'::regnamespace and proname = 'storage_object_owner'),
  'the unused storage_object_owner helper is gone');

select * from finish();
