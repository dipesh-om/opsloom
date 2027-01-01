# Migrations freeze runbook

Owner: coordinator with the human, run only when the human says "freeze".
Source: the cleanup-1 migrations design spec (§4.5, §6) and
the cleanup-1 migrations plan (Task 11).

Until the freeze, `db/migrations/0001_init.sql` stays editable: lanes edit it, run `node scripts/db-baseline.mjs` and commit the
generated file. The switch is the file `db/migrations/FROZEN`. While it is absent the CI migration checks run in dry mode and
everything behaves as before. Nothing but the freeze PR creates it.

## 1. Preconditions (all three, before the freeze PR is opened)

- The human says "freeze" (relayed to wb-watch).
- Cloud SQL point-in-time recovery is on. This prints `True`:
  `gcloud sql instances describe <instance> --format='value(settings.backupConfiguration.pointInTimeRecoveryEnabled)'`
- The dry migration checks are green on `main`.

If any one is missing, stop and say which.

## 2. The freeze PR

1. Run `node scripts/db.mjs freeze`. It writes `db/migrations/FROZEN` (two lines: `sha256=<64 hex of 0001_init.sql>` and
   `date=<YYYY-MM-DD>`) and `db/schema.sql`.
2. Commit both files in one PR. No other change goes in it.
3. CI turns blocking by itself, because the checks key on `FROZEN`: `0001_init.sql` must match the sha, new changes must be
   `NNNN_<slug>.sql` files numbered above the highest, and a merged migration file is never edited.

## 3. Prod Deployment

1. The last wipe and reseed, only if the human wants it.
2. Switch the release script to `migrate --live` (dry-run listing first, then the real run).

## 4. From then on

- Live is never wiped. `purge-live` and `baseline` are not used on live.
- Real customer data may start (the data migration project). Before the freeze none goes on live.
- Migrations are forward-only. Recovery is a Cloud SQL point-in-time clone plus redeploying the previous release.

## 5. Writing a migration after the freeze

1. Ask wb-watch for the next number. If two PRs take the same number, the history check fails and the second PR renumbers.
2. The file is `db/migrations/NNNN_<slug>.sql`, starting with these header lines (and an optional `-- statement_timeout:`):
   - `-- change:` one line;
   - `-- locks:` the tables it takes strong locks on, and the expected duration;
   - `-- data:` `none`, `small` (in the file) or `backfill` (a background job).
3. A backfill is never inline. Follow `apps/server/src/modules/tables/ddl/type-backfill.consumer.ts`.
4. Regenerate `db/schema.sql` with `node scripts/db-baseline.mjs` and commit it with the migration.
5. Never edit a merged migration file. Fix forward with a new one.
6. A migration that rewrites a large table (`ALTER TABLE … TYPE`, a volatile default, …) needs a `-- locks:` line that justifies it,
   or the lock guard refuses it.
