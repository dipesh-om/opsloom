-- The non-seed-data check before a live wipe (scripts/lib/live-restore.mjs, step nonseed-check). Read-only, one row, one JSON value.
-- psql variables: restored_at (the finish time of the previous restore from restored.json, or '' on a first run) and admin_email
-- (the first user, who is not counted on a first run). Run with `psql -X -At -v ON_ERROR_STOP=1`.
--   usersCreatedAfter        users created after the last restore (first run: every user except admin_email)
--   rowHistoryAfter          row_history entries after the last restore (first run: all of them)
--   workspacesNotInManifest  ids of workspaces created after the last restore (first run: every workspace)
-- Anything counted here is data the restore would destroy. The caller refuses unless LIVE_RESTORE_CONFIRM_NONSEED equals the total.
with p as (select nullif(:'restored_at', '')::timestamptz as t, lower(:'admin_email') as admin)
select json_build_object(
  'restoredAt', (select t from p),
  'usersCreatedAfter', (select count(*) from identity.users u, p where (p.t is null and lower(u.email::text) <> p.admin) or u.created_at > p.t),
  'rowHistoryAfter', (select count(*) from public.row_history h, p where p.t is null or h.created_at > p.t),
  'workspacesNotInManifest', (select coalesce(json_agg(w.id order by w.id), '[]'::json) from public.workspaces w, p where p.t is null or w.created_at > p.t)
);
