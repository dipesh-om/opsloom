# Connectors and inflow

## What it is

The word "connector" names two separate things in the platform. They share no code and no tables.

**Inflow** brings outside data into a table. It has three nouns:

- A **connection** holds a connector's config and its secret, for example a base URL and an API key.
- A **sync** maps one stream of a connection onto one table. It holds the trigger, the mapping, the filters, the upsert key and what to do with rows the source stops sending.
- A **run** is one execution of a sync. It pulls the source one page at a time.

The inflow connector types are code, not data. Four are built in: `rest`, `google_sheets`, `csv` and `webhook` (`apps/server/src/modules/inflow/registry/manifests.ts:109`). Only `rest` and `google_sheets` have a fetch implementation, registered at start-up (`apps/server/src/modules/inflow/inflow.module.ts:95`). `csv` and `webhook` are pushed: a file is uploaded, or a sender posts records, so there is nothing to pull. A workspace cannot add a connector type.

**Integrations** send a call out to a provider. A workspace defines a **connector** (a base URL and an auth type) with named **operations** on it. An operation is a request template with typed inputs, an output mapping and an optional success condition. A form, a workflow or the execute API calls an operation by its `connector.operation` name, and the call is recorded.

The first half of this page is inflow, the second half is operations. A sync never calls an operation, and an operation never writes table rows.

## How it works

The diagram shows both paths. The top half is one sync run. The bottom half is one outbound call.

[Open the diagram](diagrams/connectors-and-inflow.html)

### Defining a sync

A sync is checked when it is saved, not when it runs (`apps/server/src/modules/inflow/syncs/syncs.service.ts:474`). The save refuses a sync whose connection or stream does not exist, whose upsert key column is missing or not ready, whose transforms do not type-check, or whose target column types do not fit the source.

The shape rules are in `validateSyncShape` (`apps/server/src/modules/inflow/syncs/syncs.service.ts:110`):

- A scheduled sync needs a five-field cron. Any other trigger must not have one.
- An incremental sync needs a cursor field.
- A webhook sync must be incremental and must keep rows.
- Only a full sync can mark or delete rows the source stopped sending.

A `csv` or `webhook` connection cannot be put on a schedule (`apps/server/src/modules/inflow/syncs/syncs.service.ts:490`).

A mapping is a list of `{source, columnId, transform?}`. The source is a `$.path` into the record. A transform is a [function](functions.md) pinned to a published version, or a rule or expression. A later edit to the function cannot change an existing sync, because the sync stores the version it was saved with (`apps/server/src/modules/inflow/syncs/syncs.service.ts:514`).

Managing connections and syncs needs `manage_inflow`. Reading syncs and runs needs `view_inflow_runs` or `manage_inflow`.

Where the builder shows that history is the Inflow tab of a table (`/w/[ws]/tables/[table]?tab=inflow`). The table page as a whole opens only for `manage_modules`, `manage_tables` or `manage_access`; the Inflow tab alone also opens for `view_inflow_runs` or `manage_inflow`. The rule:

1. A member who holds `view_inflow_runs` or `manage_inflow` and has `view` on the table opens the table page, on the Inflow tab, and can read its syncs and run history there. The server asks for both: without `view` on the table, the syncs list and the run history are `404`, as the table itself is.
2. That does not open the other tabs. Columns, checks, workflows and access stay behind the modules gate, and data stays behind the table's own `view` action, as now.
3. Nothing about writing changes: running a sync, previewing it, importing a file, the webhook secret and cancelling a run stay `manage_inflow`, with the one exception below.

#### Importing without managing: `run_inflow_import`

`run_inflow_import` lets a member upload a file, check it (a dry run), import it, preview the saved mapping over a file and read the runs of **CSV syncs that already exist**. It cannot create, change or delete a connection or a sync, rotate a secret, run a sync now, cancel or approve a run, or preview with overrides; those routes stay `manage_inflow`, and a holder of only the new right gets `403`. On a REST or webhook sync the same routes answer `404`, as for any sync that is not a CSV one. The syncs and connections lists show such a member the CSV ones only.

A run writes with the sync's own reach, not the member's, so the member's table rights are checked once, when the upload URL or the import is asked for (`403 forbidden`, `details.reason`): `table_view` (no `view`), `table_write` (needs `create` and `edit`), `row_scope` (a create or edit scope on the grant), `column_access` (every mapped column must be editable by them), `missing_rows_policy` (a full sync that marks or deletes missing rows needs `delete`), `archived`. A holder of `manage_inflow` is not checked this way. The role is read live on each call, so removing the right stops the next call; a run already started finishes as the sync. Every import writes an `inflow_sync.csv_import` audit entry with the member as actor and `{runId, syncId, path, dryRun}`, in the same transaction as the run.

### Starting a run

A run starts from a schedule, from "run now", from a CSV upload or from a webhook call. A run is inserted as `queued` with its first page message in the same transaction (`apps/server/src/modules/inflow/runtime/runs.service.ts:136`). A sync can have one active run. A second start is refused with `409 sync_running` (`apps/server/src/modules/inflow/runtime/runs.service.ts:174`). A workspace quota on runs per hour can refuse it too.

A schedule is picked up by a database function that inserts a `queued` run for each enabled scheduled sync whose `next_run_at` has passed and which has no active run (`db/migrations/0001_init.sql:7942`). It clears `next_run_at`, so a schedule never piles runs up behind a slow one.

### One page at a time

A run is a chain of `inflow.page` messages, one per page. Each message is handled in three phases (`apps/server/src/modules/inflow/runtime/page.worker.ts:117`):

1. **Prepare**, in a transaction. It checks queue capacity, locks the run, skips a page that is already committed, takes a token from the connection's rate bucket and reads the page's stored cursor.
2. **Fetch**, with no transaction open. The connector fetches by the stored cursor, then each record is filtered and mapped (`apps/server/src/modules/inflow/runtime/page.worker.ts:224`).
3. **Finish**, in a transaction. It locks the run again, writes the rows, records the errors and counters, marks the page committed, publishes one `rows.upserted` event and enqueues the next page, or the finish message after the last page (`apps/server/src/modules/inflow/runtime/page.worker.ts:325-363`).

The point of the split is that no database transaction is held open across a call to an outside system. A worker that dies after fetching leaves the page `pending` with the same cursor. The redelivered message fetches the same page again and commits it once. A message delivered twice finds the page committed and stops.

A failed fetch that can be retried (a 429, a 5xx, a timeout) waits and tries again. A failure that cannot be retried fails the run. Any text from the source is scrubbed of the connection's secrets before it is stored (`apps/server/src/modules/inflow/runtime/page.worker.ts:254`).

### Filter and map

For each record, `mapRecord` runs these steps in order (`apps/server/src/modules/inflow/mapping/mapping.ts:170`):

1. The filter, a JSONLogic rule over the source record. Only a plain false skips the record. A filter that cannot be evaluated is an error on that record, not a silent skip.
2. For each mapping, read the source path, run the transform if there is one, and check the value against the target column's type. A failure is recorded against that column, and the other columns still map.
3. Take the upsert key from the key column's value. An empty key is an error on the record.
4. Compute a hash of the mapped values.

A number going into a `text` column becomes its decimal string, so an external numeric id lands in a text key column (`apps/server/src/modules/inflow/mapping/mapping.ts:156`).

### Matching linked rows by reference

A `link` column normally takes a row id. A mapping can instead carry `matchBy: {columnId}`, a unique column of the linked table, and the source value is then looked up in that column (for example an instalment's `DD-0001` finds the drawdown whose *Reference* is `DD-0001`).

- The match column must be unique with a finished index, not deleted, not sensitive, and visible to whoever runs the import. The builder's *Match by* list offers only such columns (a column with no access level for the reader counts as not visible, as on the server). The server refuses a save that breaks this (`mapping[i].matchBy`), and a run start re-reads the live state (`409 match_column_not_ready`).
- A transform runs first; the match applies to its output. `ci_trim` columns compare ignoring case and surrounding spaces, `exact` columns compare exactly. An empty value clears the link.
- Each link column costs one query per batch of records, not one per record.
- The lookup runs as the person who started the run (or the sync's actor for scheduled runs), so it respects their table access and row scope.
- A record whose reference cannot be resolved gets an error on that column, and the other records still import. The five reasons are: no row has the value, two rows have it, the row is archived, the linked table is not visible, the match column is not visible. Readers who cannot see the match column get the reason without the quoted value.
- Re-importing is stable: the same reference resolves to the same row, an unchanged file changes nothing, and a reference that now points to another row relinks the record.

### Writing the rows

The upserter looks up the existing rows for the page's keys in one query, then handles each record (`apps/server/src/modules/inflow/runtime/upserter.ts:123`):

- No existing row: insert.
- An existing row with an equal hash: unchanged. The row is only marked as seen in this run.
- An existing row with a different hash: update.
- An archived row that the source brings back: restore, then compare.
- A key already handled in this run: unchanged, with no second write.

Every write goes through `RowWriter` with the origin `inflow` (`apps/server/src/modules/inflow/runtime/upserter.ts:227`). Validation, history, unique keys and row events behave as for any other writer, so an import cannot write what the grid would refuse. Each row is written under its own savepoint. A rejected row is counted as failed and stored as an error with a scrubbed sample, and the rest of the page commits.

### Finishing a run

After the last page the finish worker ends the run (`apps/server/src/modules/inflow/runtime/finish.worker.ts:63`).

- The run is `partial` if any row failed, else `succeeded`.
- Only a `succeeded` run moves an incremental sync's stored cursor. A partial run moves nothing, so a failed row is retried next time and not skipped forever.
- Only a `succeeded` full sync applies its delete policy. Rows the sync owns that this run did not see are archived (`mark`) or archived and then purged (`delete`).
- A failed or partial run raises an alert to members who hold `manage_inflow`.

A run with no progress for 15 minutes and no message left in the queue is failed by a housekeeping function (`db/migrations/0001_init.sql:11438`).

### Operations and outbound calls

A connector holds the base URL and the auth. Its operations are created and changed by someone with `manage_integrations` (`apps/server/src/modules/integrations/operations.service.ts:113`). Saving an operation checks the whole definition: the key, a path that starts with a single `/`, the input keys, the headers, and that the output mapping and the output schema name the same keys (`apps/server/src/modules/integrations/operations.service.ts:64`). Each change writes an audit entry.

A call goes through one function, `execute` (`apps/server/src/modules/integrations/integrations.service.ts:186`):

1. **Prepare**, in a transaction. It finds the operation by its `connector.operation` name, refuses a connector that is turned off, checks the inputs against the operation's input schema, takes a rate token and builds the request (`apps/server/src/modules/integrations/integrations.service.ts:247`).
2. **Perform**, with no transaction open. The request goes out through the guarded transport (`apps/server/src/modules/integrations/integrations.service.ts:406`).
3. **Record**, in a transaction. It writes a scrubbed call record and updates the operation's circuit breaker (`apps/server/src/modules/integrations/integrations.service.ts:514`).

The callers are forms and workflows. A form can fill a dropdown from an operation, and the call must be read-only (`apps/server/src/modules/forms/form-server-checks.ts:609`). A workflow can make a read-only call before a move (`apps/server/src/modules/engine/pipeline/stages/pre-calls.stage.ts:123`). An operation can also be called directly with `POST /v1/integrations/execute` (`apps/server/src/modules/integrations/execute.controller.ts:32`). A test call needs `manage_integrations`.

The upstream answer is always returned with a 200 once the call was made. A failed upstream call shows as `ok: false` in the body.

## In Sample Ops

Filled in Task 25.

## Limits

These are true of the current code. Each names where to look.

- **An empty full run archives everything.** A full sync with `mark` or `delete` applies the policy to every owned row the run did not see. Nothing checks for an empty source, so a source that returns no records after a clean run takes every row it owns with it (`apps/server/src/modules/inflow/runtime/finish.worker.ts:103`).
- **The purge has no archived-only guard.** `delete` archives rows and then queues a purge of the same ids. A row the source brings back before the purge runs is restored by the next run and then purged anyway. The code names this as a known limitation (`apps/server/src/modules/inflow/runtime/finish.worker.ts:157`).
- **Inflow filters use the older logic engine.** Filters run through `evalLegacy` with the `inflow` dialect, not the newer evaluator that transforms use (`apps/server/src/modules/inflow/mapping/mapping.ts:104`).
- **A workspace cannot add an inbound connector type.** Types are registered by code at start-up. There is no table of them and no route to create one (`apps/server/src/modules/inflow/registry/registry.ts:97`).
- **Only `rest` and `google_sheets` can be pulled.** CSV and webhook syncs cannot be scheduled or run on their own, because there is nothing to fetch (`apps/server/src/modules/inflow/syncs/syncs.service.ts:490`).
- **A webhook call carries at most 250 records** (`apps/server/src/modules/inflow/webhook/webhook-auth.ts:9`).
- **A run stops at 10,000 pages and keeps at most 1,000 row errors.** Past the page cap the run fails and the pages already written stay committed (`apps/server/src/modules/inflow/runtime/http.ts:33`, `apps/server/src/modules/inflow/runtime/page.worker.ts:343`, `apps/server/src/modules/inflow/runtime/run-steps.ts:25`).
- **Rule exceptions are not stored on a run.** A row that lands with a failed warning check is counted, but the count is only reported for a webhook call. Storing it for runs would need a new column on the run table (`apps/server/src/modules/inflow/runtime/upserter.ts:23`).
- **A webhook sync made by config apply has no secret.** It refuses every delivery until a person rotates the secret (`apps/server/src/modules/inflow/syncs/syncs.service.ts:196`).
- **Payment connectors cannot be edited as operations.** A connector managed by Payments refuses operation create, change and delete (`apps/server/src/modules/integrations/operations.service.ts:125`).
- **Inflow and integrations are not linked.** A sync cannot call an operation to fetch or enrich data, and an operation cannot write rows. The inflow module imports nothing from the integrations module.

## Go deeper

- Feature reference: [Inflow](../reference/features/inflow.md) and [Integrations](../reference/features/integrations.md)
- Architecture: [Inflow](../architecture/deep-dives/inflow.md) and [Integrations](../architecture/deep-dives/integrations.md)
- Related concepts: [Tables and columns](tables-and-columns.md), [Functions](functions.md) and [Rules](rules.md)
