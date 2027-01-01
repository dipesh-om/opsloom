# Migrate kit

Feature tag: `platform`. Package: `packages/migrate-kit` (`@wb/migrate-kit`, command `migrate`). It drives the import API described in
[migration-import.md](migration-import.md); the worked example is `examples/legacy-shop/`. Lane CE-M1 (generic platform feature).

## Purpose

A command-line tool that moves rows, and the workflow runs that go with them, from a legacy database (MySQL or Postgres) into a **staging**
deployment through the migration import routes. It is repeatable: a full load, then deltas that send only what changed. It never
writes to the legacy database, never runs against a deployment that is not staging, and keeps its own bookkeeping in a separate control
database. Everything it prints or logs is ids, counts, codes, seconds and configured source names (never a connection string, host or
credential), never a row value.

## Parts

- **Steps.** A step module exports a list of steps (`defineStep`): an id, `dependsOn`, a `source` name, a keyset `query` (table, columns,
  id column, optional change-time column), a `transform` from a source row to the values for one target row, a `target` (`table`,
  `legacyKey`, optional `run` and `deleted`) and `checks`. Steps run in dependency order, up to `concurrency` at once; a step whose
  dependency failed is skipped and the run ends `failed`.
- **Control database.** The schema `mig` (created by `migrate init`): runs, checkpoints, row hashes, quarantine entries and recon results.
  It is a Postgres database of your choice, not the legacy one and not necessarily the target's.
- **Sources.** Read-only (below). Target: the staging API, with a `migration:write` key.

## Config

A JSON or YAML file (at most 64 KiB), passed as `--config <file>`. Unknown keys are refused. It names **environment variables**, never
secrets; a key that could hold a secret (`apiKey`, a url with a password) does not exist.

| Key | Meaning |
| --- | --- |
| `target.url` | Base URL of the staging platform (no credentials in it). |
| `target.apiKeyEnv` | Name of the variable holding the `migration:write` key. |
| `target.workspaceId` | The workspace uuid. |
| `target.tables` | Optional map from a step's `target.table` name to a table uuid (a step may name the uuid directly). |
| `sources.<name>.kind`, `.urlEnv` | `mysql` or `postgres`, and the variable holding the connection url. |
| `control.urlEnv` | Variable holding the control database url. |
| `steps` | Path of the steps module, relative to the config file. |
| `concurrency` | Whole number, 1 to 16. |
| `overrides` | Optional path of the quarantine overrides file (`.yaml`, `.yml` or `.csv`). |

`status`, `recon`, `summary` and `quarantine` read only the control database, so they need only `control.urlEnv`'s variable.

**`MIG_HASH_KEY`** (fixed name, not in the config): the per-environment secret the row hashes are keyed with, exactly 64 hex characters
(32 random bytes as hex, no newline; for example the output of `openssl rand -hex 32` with the newline removed). It is taken as given,
never trimmed, and used as-is as the HMAC key (its text, not hex-decoded). Put it in the secret store and hand it to the VM the same way as
the migration key; never in the repo, the config file or argv. The CLI reads it from the environment and passes it to the runner; it is
never logged, printed or put in an error. A real `migrate run` without it (unset or empty) is refused with `hash_key_missing` (exit `3`)
before anything is opened; any `migrate run`, dry or real, with a key in another form (63 or 65 characters, a non-hex character, a
trailing newline, a leading space) is refused with `hash_key_invalid` (exit `3`, message "MIG_HASH_KEY must be exactly 64 hex
characters"). A `--dry-run` without it uses a random key for that process only and logs the code `hash_key_ephemeral`. Changing the key makes every row look changed once (each
is sent again, which the target absorbs, and its hash is rewritten under the new key).

## CLI

All flags are bare (`--dry-run=false` is refused); unknown options are refused.

| Command | What it does |
| --- | --- |
| `migrate init --config f` | Staging check, then creates the `mig` schema in the control database (safe to repeat). |
| `migrate run --config f --mode full\|delta [--steps all\|a,b] [--dry-run] [--takeover] [--allow-after-stop]` | Runs the steps, then their checks. |
| `migrate status --config f [--run id]` | The newest (or named) run: mode, status, times, rows and seconds per step. |
| `migrate recon --config f [--run id]` | The run's check results; exits 1 if any failed. |
| `migrate summary --config f [--run id] [--report file.html]` | Rows, seconds, checks and quarantine counts per step; optionally a self-contained HTML report (no scripts, counts and ids only). |
| `migrate quarantine list --step id [--code c] [--limit n]` / `resolve --step id --id legacyId --code c --action skip\|set [--values json] --by name` | See Quarantine. |

Exit codes: `0` done, `1` the run failed, was stopped, or a check failed, `2` usage or config error, `3` refused (not staging, no `MIG_HASH_KEY` for a real run, a
`MIG_HASH_KEY` that is not exactly 64 hex characters, or a stopped newest run). Logs go to stderr, results to stdout.

The process always ends once the command has finished (a run stopped by a failed check included): each source and control close is given
10 s (`MIGRATE_CLOSE_MS`, in milliseconds) and then given up on without changing the exit code; after the output is written, node has 5 s to
leave on its own, and then `migrate` exits with the code the command returned. A caller such as `rehearse.sh` therefore always gets the code.

A failure prints `migrate <command>: failed (<code>[: <detail>][; sources: <name>])`. The `; sources: <name>` part appears when a source could
not be opened and names it by its config name (never its url or host). The code `driver_missing` means a source driver package (`mysql2/promise`
or `pg`) is not installed; the failed line names the package as its detail. In the run log, a `step.failed` event whose code comes from a source
(`source_refused`, `source_error`, `driver_missing`) also carries a `sources` field with the step's configured source name.

## Safety rules

- **Staging only.** `init` and `run` first call `GET /v1/platform/deployment` (public, no credentials) and continue only if `role` is
  `staging` (the deployment sets it with `WB_DEPLOYMENT_ROLE`, see [environment-variables](../environment-variables.md)). Any other answer, or no answer,
  is exit `3` before the API key is sent and before the control database is touched. Redirects are not followed, so the key goes only to the
  host that passed the check.
- **Credentials only from the named variables.** They are read at start, kept out of config objects (non-enumerable) and never printed.
  Error output uses codes, not driver text, because driver text can quote values.
- **Sources are read-only.** Before the first read the session is set read-only and the account is checked, and a failure refuses the run.
  On Postgres, an account that could INSERT, UPDATE or DELETE on any table is refused. On MySQL, any grant outside an allowlist (SELECT,
  USAGE, SHOW VIEW, SHOW DATABASES, REPLICATION CLIENT) is refused, as is a role whose privileges cannot be seen. Give the kit a read-only account.
  On MySQL the session's read-only flag is read from `@@session.transaction_read_only`; only when the server answers errno 1193 (unknown
  system variable, as older MariaDB does) is `@@session.tx_read_only` read instead. Any other error, or a value that is not exactly 0 or 1,
  fails closed (the run is refused).
- **Step SQL is checked.** A step `query.sql` (instead of a table) must be one SELECT or WITH statement with no comment, no trailing `;`,
  no placeholder and calls only to the listed functions; functions with an effect (sequences, locks, sleeps, large objects, server files)
  are refused bare, quoted and in field notation. A `?` is refused anywhere in the text, including inside a quoted string or name, so a
  regexp is written `{0,1}`, not `?`. Fixed values are written as literals.
- **Nothing fires.** Rows and runs go through import mode: no events, outbox entries, jobs or notifications. The owner must have opened the
  migration window (the CLI does not open it).
- **Idempotent.** A target row id is derived from (source, table, legacy id), so a re-run updates the same row.
- **Dry run.** `--dry-run` reads the source and the stored hashes and counts what it would send, skip, quarantine and delete. It sends
  nothing and records nothing: no run, no batch, no checkpoint. Without `MIG_HASH_KEY` it hashes with a random key, so no stored hash
  (made with the real key) matches and every row counts as `changed`; give it the real key for a meaningful count.
- **One run at a time.** Starting while another run is `running` fails (exit 1); after a crash use `--takeover`, which marks the old run aborted.

## Delta strategies

A full load (`--mode full`) reads every row of the step's `query` and stores a keyed hash of each accepted row (the query's columns only), so a
later delta can tell what changed and what disappeared. The hash is HMAC-SHA256 under `MIG_HASH_KEY` of the row's canonical JSON, stored as
`h2:` + 64 hex (column `mig.rowhash.md5`, which keeps its old name). It is keyed because source rows can hold short identifying numbers
whose plain hash could be reversed by trying every value. A value an earlier kit version stored (an unkeyed 32-hex md5) is never treated as
unchanged: the row is sent again (counted `legacy_hash`) and, once accepted, its stored value is replaced by the keyed hash. Deletion
detection compares ids only, so it is not affected by the key. A delta (`--mode delta`) uses the step's `delta` spec, or keydiff over `query`
when there is none. Whatever the strategy picks, a row whose hash is unchanged is skipped.

- **`watermark`**: rows changed since the checkpoint, read from `overlapMinutes` (default 15, at most 1440) earlier. Needs a change-time
  column. A silent edit older than the overlap is missed until a keydiff run.
- **`keydiff`**: reads every key. A key that was sent and is gone is reported as deleted and written as the step's `target.deleted` values
  (for example `{ legacy_deleted: true }`) over the existing row; a step with no `deleted` counts `delete_unmapped` and applies nothing.
  A source that returns no keys at all, when keys were sent before, is refused the same way. A run that would delete more than `maxDeletedFraction` of the keys (default 0.5) is refused unless `allowMassDelete: true`.
- **`window`**: for tables with no change time. Rows whose `column` is within the last `weeks` (default 6) are read again every run. The
  cutoff is UTC, so keep the column in UTC.

Hashes and the checkpoint move only for rows the target accepted. A refused row is offered again by the next run with keydiff and window; with
watermark only while it is still inside the overlap, after which the quarantine owns it.

## Runs follow rows

If a step's `target.run(row, values)` returns `{ workflowId, stateKey, startedAt, stateEnteredAt? }`, the runner adopts a workflow run for
each row it sends, and a later delta that changes the state key **moves** the run (counted as `runs_moved`). Timers are handled with the
`from_original_start` policy. Runs are sent only for rows the target accepted.

## Opaque legacy ids (`opaqueLegacyId`)

A step's legacy id is, by default, its raw keyset value as text (`query.id`). For a source whose key is itself identifying, a step can set
`opaqueLegacyId: true` (default `false`; `defineStep` refuses anything but a boolean). The raw value then stays inside the source read:

- **What it is.** `o2:` + 64 lowercase hex: HMAC-SHA256 under `MIG_HASH_KEY` (the same key, in the same form, as the row hashes: the 64 hex
  characters used as given, as UTF-8 bytes, not hex-decoded) of `migrate-kit/opaque-legacy-id/v2`, NUL, the step's source name, NUL, the
  step's resolved target table id (the table UUID `target.table` resolves to, the same table identity the target row id uses), NUL, the raw
  id. The table is in the message so that two opaque steps on one source with the same raw id (customer 5 and order 5) get different
  ids, in `legacy.id` and in quarantine alike. The fixed domain keeps it apart from a row hash (which HMACs canonical JSON), and `o2:` from
  the `h2:` of a stored hash. The tag moves with the domain version: the earlier construction (`o1:`, domain `v1`, no table) was never
  stored anywhere, and a tag that names the construction means an id of another one can never pass for this one (overrides are checked
  against `o2:`). The same key, source, table and raw id give the same id in every run, so the id map is stable; another key gives other ids
  (a key change on an opaque step re-keys its whole id map: treat `MIG_HASH_KEY` as fixed per environment). A live run with the flag on and
  `MIG_HASH_KEY` missing or not exactly 64 hex characters is refused before anything is read or written, as for any live run.
- **Where it is used.** Everywhere after the read: the target row id (derived from it as usual), `legacy.id` sent to the target, the row
  hashes and the ids deletion detection compares, the id in the stored checkpoint, quarantine and skip records, aliases, and the ids
  `migrate quarantine list` and the recon report print.
- **Paging and resume.** The source still pages on the raw key in memory. The stored checkpoint keeps the opaque id and the raw change time
  (`updatedAt`); a watermark delta resumes from `updatedAt`, and keydiff and window re-read and skip unchanged rows by their hash, so no
  stored id is ever used as a cursor.
- **Transforms, aliases and refs.** The transform and `target.run` still receive the raw row (the raw id included); the transform names
  raw ids in `alias_of` and in `ref` values, and the kit derives the opaque ids (a ref to an opaque step under the ref's own source and the
  ref step's table). Neither may put the raw id into the values it returns.
- **Overrides** are keyed by the id the quarantine shows, so for an opaque step by its `o2:` id. A run whose overrides name anything else
  for an opaque step is refused before it starts (`override_not_opaque`).
- **Dry run.** With the real key the ids match the stored ones and the counts are a real run's. Without it (random key) no id matches:
  every row counts as changed and `would_delete` is left out, since every stored id would look gone.

## Quarantine

A row that cannot be sent is recorded once per run by legacy id and code, with no values: `transform_error`, `override_error`,
`too_many_rows` (a transform returned more than one row; one source row yields at most one target row), `run_error`,
`alias_self`, `alias_with_row`, `alias_chain` (see Aliases), the target's refusal
reason (for example `user_modified`, or `refused` when the reason is not a code), `run_<reason>`, `delete_<reason>`. It is offered again on
the next run (with the watermark limit above).

- `migrate quarantine list --step s [--code c] [--limit n]` prints legacy ids and codes (limit 1 to 5000).
- `migrate quarantine resolve` writes an override to the overrides file and marks the entry resolved. `--action skip` drops the row;
  `--action set --values '{"col": 1}'` patches named columns **before** the transform. `--by` records who. Overrides are the only way to
  change what is sent; the file is the only source of them and is written whole and renamed into place.

## Column map and pre-checks

`columns` maps each key of a transform's output to a target column: `{ key: 'column' }`, or `{ key: { column, ref?: { step }, unit? } }`. A step
with a map sends only the mapped keys, under their column names; a key that is not listed is dropped before the bulk call and never sent (a
a mapped key the transform did not set is quarantined `missing_column`, so a mistyped key never sends null; an explicit `null` is sent as null). A step without a map sends the transform output as it is. With a map, `target.run` receives the mapped, column-keyed values, not the transform output.

- `ref: { step }` (the step must be in `dependsOn`): the key holds a legacy ref `{ source, id }`; it is sent as the target row id of that row. The
  ref resolves when the referenced step has accepted the row (its stored hash) and `source` is that step's own source. Anything else is an
  orphan: the row is quarantined `fk_orphan` and not sent (codes are lower-case in the control store). A `null` ref stays `null`.
  A row the referenced step answered with "no rows" has a hash but no target row, so a ref to it resolves to an id that does not exist:
  send such a row as a quarantine in the referenced step if a ref to it must fail.
- `unit: 'paise_to_rupees'`: whole paise (integer, bigint or digit string) become a decimal string of rupees with two decimals by string
  arithmetic (`118000` -> `"1180.00"`); a value that is not whole paise is quarantined `bad_column_value`, never rounded.
- `preChecks` are checks (same shape as `checks`) that run before the step opens a batch or sends anything. One that fails, throws or
  cannot be measured fails the step (`pre_check_failed`) with nothing written, and its dependants are skipped. They are not stored as
  recon rows; the post-load `checks` are unchanged. They run on delta runs too (a "target is empty" check would fail every delta: read `ctx.mode`, `'full'` or `'delta'`, and pass on a delta) and are skipped by `--dry-run`.

## Aliases (folded ids)

When a downstream consumer folds two legacy rows of one step into one target row, the second ("secondary") legacy id has no target row of its
own and the platform allows one legacy identity per row. The kit keeps the extra identity itself, in the control database, and resolves refs
through it. The platform server is not involved.

- **Declaring.** A transform answers a secondary row with `{ rows: [], alias_of: '<canonical legacy id>' }` (a string of 1 to 500 characters,
  the legacy id of another row of the same step). The row sends nothing and is not quarantined; its answer is stored like an empty answer, so it is
  not read again until it changes. The canonical row is answered normally (`{ rows: [...] }`) and needs no change.
- **Control table.** `mig.idalias (step_id, alias_id, canonical_id)`, primary key `(step_id, alias_id)`, `CHECK (alias_id <> canonical_id)`, an
  index on `(step_id, canonical_id)`. `migrate init` creates it with `IF NOT EXISTS`; it is safe on a schema that already has the other tables.
  Ids only. The control store methods are `saveAliases`, `deleteAliases`, `resolveAliases`, `aliasTargets` and `aliasCounts`.
- **Resolution.** A `ref` column whose legacy id is a stored alias of the ref step becomes the target row id of the canonical id, and counts as
  accepted when the canonical id's row has a stored hash (the same rule as a plain ref). The `source` check is unchanged: a ref with another
  source is `fk_orphan`. A ref to an id that is neither an alias nor an accepted row is `fk_orphan` as before. An alias whose canonical id was
  quarantined, never existed or was deleted therefore resolves to nothing (`fk_orphan`), with no cleanup needed.
- **Order.** Aliases are written after a batch is sent and before its hashes are stored, in the step that declares them; a step that
  `dependsOn` it maps only after that step finished, so every alias is there. The canonical row may come in an earlier or later page than its alias.
- **Delta.** The row that declares an alias owns it. When such a row changes and is accepted, its alias is replaced (a new `alias_of` re-points
  it) or removed (it now has a row of its own, or answers "no rows"; counted `aliases_removed`). When the row is deleted at the source its alias is
  removed and no delete marker is sent for it (it never had a target row). A row that is quarantined or refused keeps its previous alias, like its
  previous hash. A dry run writes no alias; it counts `would_alias`.
- **Refusals** (the declaring row is quarantined, nothing is stored for it, and it is offered again on the next run): `alias_self` (`alias_of`
  equals the row's own id), `alias_with_row` (`rows` is not empty, so a folded row would also create a row), `alias_chain` (the canonical id is
  itself an alias (stored, or accepted earlier in the same page; a stored alias counts even if its own row is in the page, because it is removed only when that row's new answer is accepted), or other ids already fold into this row). A malformed `alias_of` is `transform_error`. Chains are refused, not followed: the
  declaration processed later loses, so in a full run (key order) the result is the same each time. Several secondaries may share one canonical
  id. Because each alias is declared by its own row, an alias cannot collide with a real row of the same step and two canonicals cannot claim one
  alias.
- **A row that already has a target row and later becomes an alias** keeps that old target row: the kit sends no `legacy_deleted` marker for it
  (the folded id is not a deleted source row, and the target's value for it is the step's decision). Mark or remove it in the target if needed.
- **Counts.** The step's counts show `aliases` (written this run), `aliases_removed` and `would_alias`; `migrate status` and `migrate summary`
  show the number of aliases stored per step (`N aliases`), never an id.

## Reconciliation

A check is two numbers measured by the step's author (`kind` `count`, `fk`, `sum` or `sql`; `expected`, `actual`, optional `tolerance`).
After the steps, the checks of the steps that finished run and are stored. A failed check with `stop: true` ends the run `stopped`.
`migrate recon` lists the results; `migrate summary` aggregates them.

## Known limits

- **Log ids must never be values.** The logger accepts only ids, counts, codes, seconds and configured source names (ids are 1 to 64
  characters of letters, digits and `_.:-`; a source name is the config key, never a connection string, host or credential);
  anything else throws in tests and is dropped in production. A step must not use a value (a name, an email) as a legacy id or step id.
- **A dry run always scans every row**, even when the step has a `delta` spec that would narrow the read.
- **A legacy row that comes back after being marked deleted** is sent again, but `legacy_deleted` is not cleared; the step's values do not
  include it.
- **Recon that cannot run ends the run `failed`.** If the check pass as a whole throws (a malformed check definition, a control error, the run
  no longer running), the run ends `failed`, so a stop check that never ran cannot leave a clean run. A single check whose `expected` or
  `actual` throws or returns a non-number is stored as failed (`n/a`); with `stop: true` that ends the run `stopped`.
- **Resolving quarantine rewrites the whole overrides file.** A YAML file loses its comments, and a bare top-level list becomes `overrides:`.
- **A stopped newest run blocks the next run.** `migrate run` is refused (exit 3) until you look at `migrate recon`, fix the cause and pass
  `--allow-after-stop`. A dry run is not blocked.
- One source row yields at most one target row.
- **Aliases are declared by the folded row, not by the canonical row.** A canonical row cannot list its secondaries; the secondary's source
  row (or the transform's own lookup) must know the canonical id. A chain of aliases is refused. A re-pointed alias in the same page as the
  row it used to point at can make that row `alias_chain` for one run. A dry run does not check chains.

## Tests

Unit tests in `packages/migrate-kit/src` run on an in-memory control and, with `MIGKIT_PG_URL`, on Postgres (CI sets `MIGKIT_PG_REQUIRED=1`).
The end to end, `apps/server/test/integration/migrate_kit_e2e.int-spec.ts` (`npm run test:migrate-kit:e2e`, also nightly), runs the real CLI against a
staging-role test app and a generated legacy-shop database.
