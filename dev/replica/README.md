# Local read replica (Task 12a, decision X6, spec §2.12.1)

An **optional** local Postgres 17 streaming physical replica of the primary, used by `DbService.withTenantRead`
(`ReplicaRouter`) for read-your-writes-safe heavy reads. Not part of the app's runtime by default — `DATABASE_URL_READ`
unset means "no replica configured" and every read goes to the primary.

## Usage (per-worktree stack)

A per-worktree stack (`node scripts/stack.mjs up`) has Postgres on `<base>22` (`scripts/lib/stack.mjs` `portsFor`); set
`WB_PRIMARY_PORT` and `DATABASE_URL_DIRECT` (from `.env.stack`) accordingly. The default `55322` is the old Supabase CLI
port (removed 2026-10-04).

```
npm run db:replica:up      # primary-setup.sql, docker compose up -d, waits for pg_is_in_recovery() = true, prints DATABASE_URL_READ=
npm run db:replica:down    # docker compose down --volumes
```

`db:replica:up` prints `DATABASE_URL_READ=postgresql://wb_service:wb_service_local@127.0.0.1:55330/postgres` — put
that in `apps/server/.env` (or `.env.test`, gitignored) to have the server route reads through it.

`primary-setup.sql` is **not a migration**: it only creates the `wb_replicator` role (`REPLICATION LOGIN`) the
replica's `pg_basebackup` connects as. Everything else the app needs (roles, RLS policies, grants, schemas, data)
arrives through physical replication itself, byte-for-byte, so nothing else is created on the replica.

Override `WB_PRIMARY_HOST` / `WB_PRIMARY_PORT` / `WB_REPLICATOR_PASSWORD` / `WB_REPLICA_PORT` / `WB_REPLICA_IMAGE` if
your local primary isn't on port 55322 (see above).

## Primaries that have no replication entry

A docker compose Postgres (the old self-hosted Supabase stack, for one) often publishes no Postgres port to the host and ships a `pg_hba.conf`
with only `host all all <cidr> scram-sha-256` lines. On such a stack `docker compose -f dev/replica/docker-compose.yml
up` **cannot complete**, even when the replica container can reach the primary over the stack's Docker network:

- The blocker is that **the primary's `pg_hba.conf` has no `replication` database entry.** Per Postgres's semantics,
  `all` does **not** match physical replication connections; only an explicit `replication` entry does. A plain SQL
  connection (even with `?replication=database`, a logical-style connection matched as an ordinary database) succeeds,
  but `pg_basebackup` opens a true walsender connection and fails:

  ```
  pg_basebackup: error: connection to server at "db" (<ip>), port 5432 failed: FATAL:  no pg_hba.conf entry
  for replication connection from host "<ip>", user "wb_replicator", no encryption
  ```

  The same failure occurs as the `postgres` role too: it is not a role/permission issue.
- The fix is a `host replication <role> <cidr> scram-sha-256` line (or `hostssl`) in the primary's `pg_hba.conf`, then a
  configuration reload (`select pg_reload_conf()`) or a container restart. That is a change to the operator's Postgres
  configuration, so it is deliberately not done by anything in this repository.
- Logical replication (`CREATE SUBSCRIPTION`) is not a substitute: a logical subscriber is an ordinary read-write
  database, not a standby. It has no `pg_is_in_recovery()` / `pg_last_wal_replay_lsn()` for `ReplicaRouter`'s health
  probe, does not inherit roles/RLS automatically, and needs each DDL change applied by hand, so it does not meet spec
  §2.12.1's "streams from the local primary" replica.

**Net effect on such a stack:** leave `DATABASE_URL_READ` unset. `test/integration/replica_routing.int-spec.ts`'s
replica-requiring cases skip with a printed reason; its "no replica configured" cases always run; and `ReplicaRouter`'s
routing logic is covered by the unit tests in `apps/server/src/db/replica-router.spec.ts` (fake pools and a fake clock,
no real Postgres). Everything in this directory works unchanged on any primary that does grant `replication`.
