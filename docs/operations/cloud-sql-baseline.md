# `db.mjs baseline` on Cloud SQL (Postgres 17)

Cloud SQL's `postgres` login is a member of `cloudsqlsuperuser`: it has CREATEROLE and CREATEDB, but it is **not a superuser**.
`scripts/db.mjs baseline` and `db/bootstrap.sql` work as that login. **Fresh database only** (`baseline` refuses a non-empty one and
never drops anything). Nothing here is for the live VM's own Postgres (`wb-postgres-live`): there the login is a true superuser and
the same files behave exactly as before.

## What differs for a non-superuser
- `log_statement` / `log_min_error_statement` cannot be set: the baseline skips them and prints one warning. `bootstrap.sql` carries
  the role passwords as literals, so a statement-logging instance could write them to its log: rotate `wb_owner`, `wb_service` and
  `wb_auth` after the baseline (the flag-day rotation does) and leave `log_statement` at `none` (Cloud SQL's default).
- On PG16+ a CREATEROLE login only gets ADMIN on roles it creates. `bootstrap.sql` therefore grants the login `wb_owner`, `wb_app`,
  `wb_ddl` and `wb_role_admin` WITH SET for the bootstrap (needed for `alter ... owner to wb_owner` and `set role wb_owner`), and
  `db.mjs` revokes those grants again after the migrations and the seed (also when one of them fails). Afterwards the login can no longer `set role wb_role_admin`
  (only `wb_owner` can; 0031's guarantee). It keeps the ADMIN it got on creating the roles, which is what lets it rotate their
  passwords; that ADMIN row is why `db_roles.test.sql`'s "the only member of wb_role_admin is wb_owner" would list `postgres` too (the
  pgTAP suite is not run on Cloud SQL).
- Ownership of the schemas, `auth.uid()` and the database moves to `wb_owner` at the END of `bootstrap.sql` (the caller needs its own
  rights until then). The login is also granted CONNECT on the database, by `wb_owner`, because the bootstrap revokes CONNECT from
  PUBLIC and the flag day's checks and password rotation connect as this login.
- Extensions come from `bootstrap.sql` (pgcrypto, pg_trgm, citext, pg_stat_statements); Cloud SQL lets `cloudsqlsuperuser` create them.

## Run it (from the VM, as the service user; the password never goes on a command line)
```bash
PGPW="$(gcloud secrets versions access latest --secret=wb-pg-postgres --project=<dev-project>)"
# percent-encode on stdin (a node argument would show in ps), URL in the environment only
export DB_SUPERUSER_URL="postgresql://postgres:$(printf %s "$PGPW" | node -e 'process.stdout.write(encodeURIComponent(require("fs").readFileSync(0,"utf8")))')@10.2.80.2:5432/postgres?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/etc/ssl/cloudsql-ca.pem"
unset PGPW
cd /srv/wb/app && node scripts/db.mjs baseline workflow_builder@10.2.80.2:5432     # creates the database when missing
unset DB_SUPERUSER_URL
```
`uselibpqcompat=true&sslmode=verify-ca` matters: plain `sslmode=verify-ca` makes node-postgres also check the host name, and Cloud SQL's
server certificate does not carry the private IP (`pg` treats `verify-ca` as `verify-full` unless `uselibpqcompat=true`). The CA is `/etc/ssl/cloudsql-ca.pem`.
Roles `wb_owner`, `wb_service`, `wb_auth` get random passwords nobody sees (`WB_OWNER_PASSWORD`, `WB_SERVICE_PASSWORD`, `WB_AUTH_PASSWORD`
set them); the flag day rotates them into a secrets file.

## `create-user` against Cloud SQL
`node dist/cli/create-user.js` refuses a database that is not loopback or a unix socket. For Cloud SQL, list its exact host in `WB_ADMIN_DB_HOSTS`
(comma-separated; unset = loopback only), e.g. `WB_ADMIN_DB_HOSTS=10.2.80.2`. The tool prints which rule allowed the host (never the URL) and
still requires the `wb_auth` login, not a superuser.
- **TLS is required for a remote host.** `AUTH_DB_URL` must carry `sslmode=verify-ca` or `verify-full` exactly once (no `ssl=`), or the tool
  refuses before connecting; the admin's email and password hash cross the network. Use the same form as the baseline:
  `postgresql://wb_auth:…@10.2.80.2:5432/workflow_builder?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/etc/ssl/cloudsql-ca.pem`.
- Matching is exact text on the URL's host (lower-cased), no wildcards and no resolving: list the same spelling the URL uses. A DNS name
  entry does not match its IP and the reverse. IPv6 hosts cannot be listed. A trailing dot is a different host and never matches.
- The URL is read with the driver's own parser (`pg-connection-string`, the copy `pg` loads), so the guard decides on what the driver will use. The CA file named by `sslrootcert` must be readable by the user running the tool (an unreadable one refuses). A URL with a space, an invalid `%` escape or a percent-encoded query key is refused, as is one with a repeated `host=`, a `hostaddr=` or any scheme other than `postgres://` / `postgresql://` (the driver could read it differently).
- A unix-socket host (`/cloudsql/…`, `/var/run/postgresql`) counts as local and needs no listing.
- The list is read from the process environment only: a `.env` in the current directory cannot set it. `scripts/platform-bootstrap.mjs` has its own TLS rule (below).

## `platform-bootstrap` against Cloud SQL
`scripts/platform-bootstrap.mjs` as `postgres` (not a superuser; after the baseline it holds only ADMIN on `wb_owner`, which owns `platform_members` and
`private.platform_audit_insert`). When the login is not a superuser, everything happens in ONE transaction: `grant wb_owner to session_user with set true,
inherit false`, `set local role wb_owner`, the lock, check, insert and audit, then `reset role` and `revoke wb_owner from session_user`, then the commit.
A refusal, an error, a lost connection or a kill rolls the grant back with the rest, so nothing is left to clean up and there is no "revoke failed" state
(a failing revoke fails the run, exit 1, and nothing is created). A login that is `wb_owner` itself, or already holds SET on it, is granted nothing and
nothing is revoked. The run's grant and revoke only touch memberships the login itself granted: the baseline's ADMIN row (granted by the bootstrap superuser) is kept,
but a membership the login once granted itself without SET is the same row the run's grant updates, so the run's revoke deletes it (it was not needed: ADMIN lets the login re-grant at will). A true superuser neither grants nor switches role. The audit row is the same either way: actor null, data
`{via: 'cli', host, osUser}` (the OS user and host of the operator; the database role is not recorded).

TLS, the same rule as create-user: a loopback host or unix socket may be plain; any other host is refused unless the URL has exactly one `sslmode=verify-ca`
or `verify-full`, `uselibpqcompat=true`, no `ssl=`, and a readable `sslrootcert` (pg's own parser decides, so the check cannot disagree with the connection):
`PLATFORM_BOOTSTRAP_DATABASE_URL=postgresql://postgres:…@10.2.80.2:5432/workflow_builder?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/etc/ssl/cloudsql-ca.pem`,
from the environment, never an argument. The stand-in tests are `scripts/platform-bootstrap-cloudsql.test.mjs` (opt-in like the baseline's).

## A failed baseline
- **Do not reuse the `WB_*_PASSWORD` values** (nor the generated ones) after a failure: `bootstrap.sql` carries them as literals, and a failed
  statement can put its text, passwords included, in the server log (the baseline could not silence `log_statement` /
  `log_min_error_statement` as `postgres`). Unset them and let the next run generate new ones.
- A failed run revokes the login's bootstrap grants itself. A kill or lost connection cannot: if a rerun is refused or the login can still
  `set role wb_role_admin`, run once as `postgres` on that database: `revoke wb_owner, wb_app, wb_ddl, wb_role_admin from session_user;`
- Recover by dropping the half-built database and running the baseline again (it only builds on an empty one). `wb_owner` owns the
  database and `postgres` holds only ADMIN on it, so this temporarily re-grants SET on `wb_owner` and then removes it. You cannot drop the
  database you are connected to: connect to `postgres` (the maintenance database), as `postgres`, and run these as separate statements:
  ```sql
  grant wb_owner to session_user with set true, inherit false;
  set role wb_owner;
  drop database workflow_builder with (force);
  reset role;
  revoke wb_owner from session_user;
  ```
  The roles stay (cluster-wide, harmless); their passwords are replaced by the new run or rotated by the flag day.

## Dry run on a local Postgres 17 (what was run before this was merged)
A non-superuser stands in for `postgres`: `create role cs_postgres login createrole createdb`, plus `trusted = true` in
`pg_stat_statements.control` (Cloud SQL lets cloudsqlsuperuser create it; stock Postgres does not). `scripts/db-cloudsql.test.mjs` runs
`baseline` as both that login and a true superuser on the same scratch cluster and compares schema owners and ACLs, function owners,
the database ACL and table owners; opt in with `CLOUDSQL_STANDIN_URL` and `CLOUDSQL_SUPER_URL` (see the file header). Never point them at anything but a scratch cluster.
