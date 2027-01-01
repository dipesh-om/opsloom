-- The live-only transforms of a restored release dump, in ONE transaction (scripts/lib/live-restore.mjs, step after-restore; psql -1).
-- The dump was built on a dev box: it holds the public dev password hash, the demo platform staff and box URLs. Live must keep none.
--
-- IMPORTANT, AFTER THE RESTORE: the live admin (fresh-seed-1 step 8, the first user) and the platform owner (step 9) are NOT in the dump.
-- This file deletes the demo platform staff unconditionally and creates nobody. Start the server, then run fresh-seed-1 steps 8 and 9,
-- then `live-restore.mjs smoke <sha>`. Until then nobody can sign in as an admin.
--
-- psql variables: box_urls and live_urls (JSON arrays of the same four urls in the same order: platform, mocks, builder, ops),
-- url_columns (JSON [{table, column, json?}], from URL_COLUMNS in live-restore.mjs).
-- The hash arrives on stdin as COPY data into the temp table wb_pw (afterRestoreInput), never as a -v argument and never in a statement's text (a statement
-- log cannot hold it); a missing table = error below = nothing committed.
-- a DO block: a plain select would print the hash to stdout
do $$ begin perform set_config('wb.pwhash', (select h from wb_pw), true); end $$;
select set_config('wb.box_urls', :'box_urls', true);
select set_config('wb.live_urls', :'live_urls', true);
select set_config('wb.url_columns', :'url_columns', true);

do $$
declare
  dev constant text := 'd040f13f1985af651c8e5ec2bf670e9d:f00f0be08898570bd74e04ea04ce17fe4602272ed3d83eaf0316f8319b0da6d43ee9832f18c3b0f609aaf67925a7f28d1885bee234f5b60aed7d51b91a2ead24';
  staff constant uuid[] := array['17171717-1717-1717-1717-171717171717', '18181818-1818-1818-1818-181818181818', '19191919-1919-1919-1919-191919191919'];
  box text[] := array(select jsonb_array_elements_text(current_setting('wb.box_urls')::jsonb));
  live text[] := array(select jsonb_array_elements_text(current_setting('wb.live_urls')::jsonb));
  col jsonb;
  tbl text;
  expr text;
  i int;
begin
  -- 1. the demo platform staff (pat = platform_owner, quinn, vera): no platform role and no way to sign in. Unconditional: the live admin is created later (steps 8 and 9).
  -- the last-owner trigger (private.keep_last_platform_owner) refuses to delete the only platform_owner; off for this delete, on again at once (DDL is transactional)
  alter table public.platform_members disable trigger keep_last_platform_owner;
  delete from public.platform_members where user_id = any (staff);
  alter table public.platform_members enable trigger keep_last_platform_owner;
  delete from identity.users where id = any (staff) and email::text like '%@example.com';
  if exists (select 1 from public.platform_members m join identity.users u on u.id = m.user_id where u.email::text like '%@example.com') then
    raise exception 'live-after-restore: a platform member with an @example.com address remains';
  end if;

  -- 2. the demo accounts sign in with the private password, not the public dev one
  if coalesce(current_setting('wb.pwhash', true), '') !~ '^[0-9a-f]{32}:[0-9a-f]{128}$' then raise exception 'live-after-restore: wb_pwhash is missing or not a Better Auth hash'; end if;
  if current_setting('wb.pwhash') = dev then raise exception 'live-after-restore: wb_pwhash is the public dev password hash'; end if;
  update identity.accounts set password = current_setting('wb.pwhash') where provider_id = 'credential' and password = dev;
  if exists (select 1 from identity.accounts where provider_id = 'credential' and password = dev) then
    raise exception 'live-after-restore: a demo account still has the public password';
  end if;

  -- 2b. the report views came back unpopulated (their data is not restored: the refresh runs as the view owner under row security): due now, so the
  -- scheduler's next scan (private.enqueue_due_reports) refreshes every ready report right after the server starts, not at the next cron time
  update public.reports set next_refresh_at = now() where status = 'ready' and deleted_at is null and live_definition is not null;

  -- 3. box URLs to live URLs in the known columns (a plain replace of each box url by its live one, the JS mirror is rewriteUrls)
  if cardinality(box) <> 4 or cardinality(live) <> 4 then raise exception 'live-after-restore: box_urls and live_urls must each hold four urls'; end if;
  for col in select * from jsonb_array_elements(current_setting('wb.url_columns')::jsonb) loop
    tbl := format('%I.%I', split_part(col->>'table', '.', 1), split_part(col->>'table', '.', 2));
    expr := format('%I::text', col->>'column');
    -- longest box url first, so one that is a prefix of another cannot clip it (the JS mirror sorts the same way)
    for i in select g from generate_subscripts(box, 1) g order by length(rtrim(box[g], '/')) desc, g loop
      expr := format('replace(%s, %L, %L)', expr, rtrim(box[i], '/'), rtrim(live[i], '/'));
    end loop;
    execute format('update %s set %I = (%s)%s where %I::text <> %s', tbl, col->>'column', expr,
      case when col->>'json' = 'true' then '::jsonb' else '' end, col->>'column', expr);
  end loop;
end $$;
