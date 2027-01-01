# Disk and health

Two things keep the deployment VM healthy: the data directories that `ops/files/setup-data-dirs.sh` creates, and the weekly
Postgres health report from `scripts/ops/pg-health.mjs`. The service's own probes are in
[monitoring-and-alerts.md](monitoring-and-alerts.md#health-endpoints).

## Data directories

`ops/files/setup-data-dirs.sh` is a one-time, idempotent setup that needs `sudo` once:

| Path | Holds | Mode and owner |
| --- | --- | --- |
| `/var/lib/wb` | parent directory | 0755, root |
| `/var/lib/wb/files` | file storage for table files and imports | 0700, the service user |
| `/var/lib/wb/backups` | nightly `pg_dump` output (see [backups-and-restore.md](backups-and-restore.md)) | 0700, the service user |

The owner defaults to the current user; set `WB_OWNER` to pick another (it must match `^[a-z_][a-z0-9_.-]*$`). The script prints
`stat` for both directories when it finishes. The backup script refuses to run if `/var/lib/wb/backups` is not mode 0700 and
owned by the service user. Both directories grow with use (files with uploads, backups keep the dumps dated within the last
`BACKUP_KEEP_DAYS` days, and the newest two are never pruned), so watch free space on the volume that holds `/var/lib/wb`.

## Weekly Postgres health report

`scripts/ops/pg-health.mjs` prints a markdown report as `wb_owner`. Read-only: one `READ ONLY` transaction of plain selects, rolled
back; it never writes and never creates an index.

**Run it on BOTH instances.** Statistics are per instance, so each run sees only its own traffic:

| Run on | Covers | Skipped |
|---|---|---|
| **Replica** | read-path queries, scan and cache counters of the reads that ran there | the vacuum section ("Skipped: run on primary") |
| **Primary** | write-path queries (transitions, jobs, triggers), dead tuples and autovacuum lag | nothing |

The report states at the top which role it ran on (`# Postgres health report (REPLICA|PRIMARY)` and a `ran on:` line). There is no
bloat estimate: dead tuples are the proxy, and a real bloat measure is deferred.

```bash
# the URL carries the password: keep it in the environment only (e.g. from Secret Manager), never on a command line
mkdir -p ~/pg-health && chmod 700 ~/pg-health
PG_HEALTH_DATABASE_URL='postgresql://wb_owner:…@<replica host>:5432/workflow_builder?uselibpqcompat=true&sslmode=verify-ca&sslrootcert=/etc/ssl/cloudsql-ca.pem' \
  node scripts/ops/pg-health.mjs --out ~/pg-health/replica-$(date +%F).md --top 15
```

Keep the output out of the repo (the example writes under `~/pg-health`). A non-loopback host is refused unless the URL has exactly
one `sslmode=verify-ca|verify-full` with `uselibpqcompat=true` (the rule of `platform-bootstrap` and `create-user`, see
`docs/operations/cloud-sql-baseline.md`). The URL and password are never printed; a failed connection prints only the SQLSTATE.
`--out` writes the file with mode 0600, also when it already exists. Exit 0 report, 1 failed (also an unwritable `--out`), 2 bad usage.

**A failing section does not kill the report.** Each section runs in its own savepoint after `lock_timeout = 2s`; a section that fails
shows `_Skipped (<SQLSTATE>…)_` and the rest prints. Typical causes: `42501` (no USAGE on the schema holding `pg_stat_statements`, e.g.
`grant usage on schema extensions to wb_owner`), `55P03` / `57014` (a lock held elsewhere, or the 60 s statement timeout),
`55000` (the extension is installed but not preloaded).

| Section | Source | Read it as |
|---|---|---|
| Cache hit ratio (database; lowest tables) | `pg_stat_database`, `pg_statio_user_tables` | below ~99% on a warm database: memory or access pattern |
| Top queries by total / by mean time | `pg_stat_statements` | where the time goes; slow per call. Has `queryid`. |
| Missing-index candidates | `pg_stat_user_tables` | 10k+ rows, 100+ seq scans, seq scans 10x index scans: a candidate, check the query |
| Unused indexes | `pg_stat_user_indexes`, `pg_index`, `pg_constraint` | never scanned, 1 MB+, valid; excludes unique, primary-key, exclusion, constraint-backing and foreign-key indexes. Shows `last_idx_scan` and `stats_reset`. |
| Duplicate indexes | `pg_index` | valid indexes with identical columns, operator classes, collations, options, predicate and expressions; `(unique)` / `(primary key)` marks the one that enforces a constraint, so drop the other |
| Dead tuples and autovacuum lag | `pg_stat_user_tables` | **primary only** |

Caveats:

- **Replica statistics cover reads only** (and reset on a restart or promotion). An index that looks unused there may serve writes, FK
  checks or queue polling on the primary: confirm against the primary run before dropping anything.
- **Statement text.** Only DML (`select`, `insert`, `update`, `delete`, `merge`, `with`) is shown, constants normalised, cut at 200
  characters. Everything else shows `<utility statement>`, because PG17 stores `create/alter role … password '…'` with the literal.
  SQL comments in a query are kept, so do not put secrets in them.
- **Hidden queries.** Without `pg_read_all_stats` the view returns `<insufficient privilege>` as the text (no error), so the top-queries
  sections look empty or hidden. Grant `pg_read_all_stats` to `wb_owner` (or a dedicated report role). Whether `wb_owner` already has it
  on Cloud SQL is **unverified**.
- Index changes from this report go in by PR (`create index concurrently`), never automatically.

Test: `node --test scripts/ops/pg-health.test.mjs` (unit, fake client). `PG_HEALTH_DOCKER_TEST=1` also creates a scratch
`postgres:17` container (with `pg_stat_statements`), runs the real report against it (section contents, ordering, FK and PK index
exclusion, utility-statement hiding, `--out` modes) and removes it.
