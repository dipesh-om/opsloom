-- Local-only setup for the optional read replica (spec §2.12.1, decision X6, Task 12a). NOT a migration: it is run
-- by `scripts/db-replica.mjs up` against the primary's admin/superuser connection, never applied through
-- `db/migrations`. It creates only the physical-replication role the replica's `pg_basebackup` connects as;
-- roles, RLS policies and grants that matter to the app arrive through replication itself (nothing else is created
-- here). Idempotent: safe to run again (e.g. after a local `db:reset:local`).
--
-- `:'replicator_password'` is replaced by `scripts/db-replica.mjs` with a quoted literal before this file is sent to
-- Postgres (there is no psql session here — the script runs the file's text directly over a `pg` client connection).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'wb_replicator') then
    create role wb_replicator with replication login password :'replicator_password';
  else
    alter role wb_replicator with replication login password :'replicator_password';
  end if;
end
$$;
