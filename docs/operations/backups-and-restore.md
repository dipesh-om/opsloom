# Backups and restore

Live Postgres runs on the deployment VM. A systemd user timer takes a `pg_dump -Fc` every night at about 02:00 IST into
`/var/lib/wb/backups` (mode 0700). There is no bucket and no PITR: the RPO is one day and 3 days of dumps are kept.

## Install

```bash
ops/files/setup-data-dirs.sh            # /var/lib/wb/files and /var/lib/wb/backups, 0700, sudo once
mkdir -p ~/.config/wb && install -m 0600 /dev/null ~/.config/wb/backup.env
cat >> ~/.config/wb/backup.env <<'ENV'
BACKUP_DB=<database name>
BACKUP_PG_CONTAINER=<postgres container name>
ENV
cp ops/backup/wb-db-backup.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user start wb-db-backup.service   # first run by hand; check the journal
systemctl --user enable --now wb-db-backup.timer
```

The service's `ExecStart` path assumes the live checkout is `~/work/wb-live`; edit the copied unit if it moves.

## Credentials

The script handles no password. With `BACKUP_PG_CONTAINER` it runs `pg_dump` inside the container over the local
socket (a direct connection, never the pooler). Without it, it uses host tools and the libpq variables
`PGHOST`, `PGUSER` and `PGPASSFILE` (a 0600 `.pgpass`); point `PGHOST` at Postgres directly, not PgBouncer. Do not put
passwords in `backup.env` or the unit. The script refuses to run if the backup directory is not 0700 and owned by the
service user, and dumps are created 0600.

## What each run checks

- `pg_dump` succeeded and the file is not empty;
- `pg_restore` can read the whole file (a full read, since `--list` accepts truncated dumps);
- its size is at least `BACKUP_MIN_RATIO_PCT` (default 50) percent of the previous dump.

A failed check exits non-zero, writes the reason to the journal and leaves the unit `failed`; no partial file is kept
and old dumps are not pruned. Look with `journalctl --user -u wb-db-backup` and `systemctl --user list-units --failed`.
The newest two dumps are never pruned. Retention deletes other dumps older than `BACKUP_KEEP_DAYS` (default 3) days by the date in the file name, only after a
verified dump.

The run is killed after 1 hour (`TimeoutStartSec`), `pg_dump` gives up on locks after 10 minutes, and a failed run is
retried every 10 minutes (the first run plus 3 retries within 6 hours; after that `systemctl --user reset-failed wb-db-backup.service` is needed before a manual start). Killing a timed-out run stops the `docker exec` client but not a `pg_dump` already running inside the container, which ends on its own when its output pipe closes. Known gap: nothing alerts on a failed unit yet (user units are not seen
by node_exporter); check the journal until an alert rule exists.

**After a legitimate purge** (for example `purge-live`) the size check will fail because the database shrank. Set
`BACKUP_MIN_RATIO_PCT=0` in `~/.config/wb/backup.env`, run `reset-failed` then the service once, then remove the line.

Optional settings: `BACKUP_PG_USER` (default `postgres`), `BACKUP_KEEP_DAYS`, `BACKUP_DIR`.

## Restore into a scratch database

Never restore over live to test.

```bash
f=/var/lib/wb/backups/<db>-<date>.dump
docker exec <container> createdb -U postgres scratch
docker exec -i <container> pg_restore -U postgres -d scratch --no-owner < "$f"
docker exec <container> psql -U postgres -d scratch -c '\dt'   # spot-check row counts
docker exec <container> dropdb -U postgres scratch
```

A real restore into the live database is the same `pg_restore` into an empty database, done with the apps stopped.
The dump is logical: roles are not included, so `db/bootstrap.sql` must have been applied to the target first.

## Point-in-time restore

There is none. Nothing in `ops/backup/` or `ops/postgres/` archives WAL, so the only restore points are the nightly dumps in
`/var/lib/wb/backups`: restoring "to a point in time" means choosing the newest dump from before the incident, and everything
written after that dump is lost (RPO of one day, at most 3 days of history). To check what each dump holds before choosing,
restore it into a scratch database as above and query it. The key that protects stored secrets is not in the dump
(see [local-kek.md](local-kek.md)).

## Test

`ops/backup/test/run-test.sh` runs the script against a throwaway `postgres:17` container (dump, restore into a
scratch database, retention, failure paths, size band).
