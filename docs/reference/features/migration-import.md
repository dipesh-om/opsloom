# Migration import mode

Feature tag: `migration`. Design and decisions: [docs/architecture/design/ce-m1-m2-import-mode.md](../../architecture/design/ce-m1-m2-import-mode.md). Row writes
go through `RowWriter` ([rows.md](rows.md)); API keys are in [platform.md](platform.md). Lane CE-M1 (generic platform feature).

## Purpose

Moving a customer from a legacy system means writing a lot of historical rows without waking anything up: no row events, no
workflow runs, no notifications, no `on_create` hook, no integration calls. Import mode is a separate, narrow write origin
(`migration`) with its own door, so that an import can never be mistaken for, or turned into, a live write.

## Behaviour

- **Off by default.** Nothing can be imported until the workspace **owner** opens a *migration window* (1-168 hours, default
  none). The owner can close it at any time; open batches fail on their next call.
- **Only the owner** opens the window and mints the key. Admins and members get `403`. The general workspace `PATCH` refuses
  `settings.migration` (`422`); the window lives in its own table and the database function checks the owner again.
- **One key, one scope.** The `migration:write` API key is the only way in. It cannot be combined with another scope
  (`422`), and a workspace has at most one active migration key (`409`). Minting and revoking notify the owners and admins and
  are audited. A session token or an internal token is refused on the batch routes.
- **Writes.** `POST .../migration/batches` opens a batch (idempotent on `key`); `POST .../batches/:id/rows` writes up to 1000
  rows; `POST .../batches/:id/close` closes it. Every row carries its own `id` (uuid), so a retry after a lost response is an
  upsert of the same row, never a second one. The same id twice in one request is `422`.
- **Legacy ids (CE-M4).** A row may carry `legacy: {source, id}` (1 to 200 characters each, strict): the identity it had in the system it
  came from. The pair is recorded in `migration_legacy_ids`, unique per `(table, source, id)`, and a row has one legacy identity. The
  same row with the same pair is a no-op (a re-run). Another row claiming the pair, or this row claiming another pair, is `409 conflict`
  with `details.reason` `legacy_id_conflict`: never re-labelled or merged, and the whole call writes nothing. The same legacy id may
  repeat across sources and across tables. Only the migration batch route can write it (a normal row write refuses the field). When
  the old system has no UUID, derive the row id with `uuidv5(namespace, "<source>/<table>/<legacyId>")` from `@wb/types`, so a retry
  is an upsert of the same row. Mapping is kept next to the row table, not as a column of every row table, so no existing table changes.
  Both parts are matched on their exact bytes: case, surrounding spaces and a composed versus decomposed character (`é` and `e` + accent)
  are different legacy ids, so normalise before sending. For `uuidv5`, the namespace is a UUID fixed by the importer and the name is the UTF-8
  text `source/table/legacyId` (`source` and `legacyId` as sent in `legacy`, `table` the table id); the same three give the same row id.
  A request claims all its legacy ids first, in a fixed order, so two batches importing the same ids in opposite order cannot deadlock: one
  waits and then either repeats a no-op or is refused with `legacy_id_conflict`. The audit counter `legacyIds` counts new claims only (a re-run is 0).
  **Lock order.** Claims are taken sorted by legacy key. `(workspace, table, row id)` is a second unique key, so two concurrent
  batches that reuse the same row ids under different legacy ids can still lock in opposite order and one fails with a database
  deadlock error. That only happens to an importer that maps one row id to several legacy ids; a correct importer cannot hit it.

  **Archived rows.** An archived row keeps its legacy id: importing that legacy id under another row id is refused as already
  claimed (`legacy_id_conflict`).
  **A purged row frees its legacy id.** The purge job deletes the purged rows' claims in its own transaction, so the legacy id can be
  imported again under a new row id.
  **Lookup.** `GET /v1/tables/:id/rows/by-legacy-id?source=&id=` returns the row detail of the row that came from that pair. It reads the row like
  `GET .../rows/:rowId` (table view, view scope, hidden and masked columns), so a row the reader cannot see, an unknown pair and another table are all `404`.
- **What a migration write does not do.** No `wb_events`, jobs, outbox, notifications, integration calls, runs, or create
  hook. `RowWriter` itself refuses origin `migration` without a `MigrationWriteToken`, which only `modules/migration` mints
  after re-checking, inside the call's transaction, the open window, the unrevoked key and the batch (an architecture test
  keeps it so). `setArchived` refuses it.
- **Gates and serialisation.** Every batch call re-checks, in its own transaction, the open window, the unrevoked key, and that the
  window's opener and the key's minter are still active owners. Window open/close and migration-key mint/revoke take an exclusive advisory lock that
  every batch call holds in shared mode, so a close or revoke waits for an in-flight call and every later call is refused.
  The database also requires `row_history.origin = 'migration'` exactly when a `migration_batch_id` is set. A window that runs out is
  refused by the clock; the owner's next open/close call records a `migration.window.expire` audit entry. An expired migration key is
  retired (revoked, reason `expired`) when a new one is minted. Demoting the opener or minter is checked from the next call on (a call already past the gate completes).
- **Batches belong to their window and key.** Renewing or reopening the window, or replacing the key, makes every open batch stale:
  writes and a replay of its batch key answer `409` with `details.reason` `stale_batch`; open a new batch under a new key (batch
  keys are unique per workspace). A stale batch can still be closed.
- **Only migrated rows are rewritten.** An update is allowed only if the row's whole `row_history` is origin `migration`;
  otherwise `409 conflict` with `details.reason` `user_modified` (any non-migration history, or the row was archived after it was migrated) or `not_migrated_row` (no history).
- **History.** Each write appends `row_history` with origin `migration`, `migration_batch_id`, and the reserved per-workspace
  system user as actor (an id only: no profile, no membership). The UI shows origin `migration` as "imported".
- **Audit.** One `audit_log` entry in the same transaction per call (`migration.window.open|close`, `migration.batch.open|rows|runs|close`)
  with key id, system user, window id and counts, never row values.

## Creation date (CE-M4b)

A row may carry `createdAt`, when it was created in the old system. It is set only when the row is first inserted; `updated_at`, `version`
and `row_history` keep real time, so the history still shows when the import happened. A future date, one before 1970, or a value that is
not a date refuses the whole call (`422 invalid_values`). A re-run repeats the same date harmlessly; a different date for an existing row is
`409 conflict` with `details.reason` `created_at_immutable` and nothing moves. Rule versions picked "as of" a row's creation use the insert
time, not `createdAt`.

## Bulk rows (MIG1-T1)

`POST .../batches/:id/rows/bulk` takes the same rows as `.../rows` (`{rows:[{id, values, legacy?, createdAt?}]}`), from 1 to 5000 per call
(`MIGRATION_BULK_MAX_ROWS`; the single-row route keeps 1000). It has the same guards, the same import-mode rules (migration key only; no events,
runs, outbox or notifications; `row_history` origin `migration` with the batch id) and stores the same values, history and legacy ids as the single-row route.

- **One bad row never rolls back the good ones.** The answer is `200` with one entry per request row, in request order:
  `{results:[{id, status:'inserted'|'updated'|'unchanged'|'refused', reason?}], inserted, updated, unchanged, refused}`. `reason` is a code only,
  never a value: `user_modified`, `not_migrated_row`, `created_at_immutable`, `legacy_id_conflict`, `invalid_values`, `state_locked`, and so on.
  Unlike the single-row route, a bad `createdAt` or a legacy-id conflict refuses only that row, and a refused row keeps no new legacy-id claim.
- **Still whole-call errors.** A malformed body, more than 5000 rows or the same id twice is `422` before anything is written. A closed window,
  a revoked key, a stale batch, an archived table or a schema change during the call answer the same as on `.../rows`.
- **Idempotent.** Sending the same rows again answers `unchanged` for each one and writes no history.
- **How it writes.** On a table where every row would take the same steps (no calculated column, no check rules, no row-level access rule,
  no unique index being built), the valid rows are written with one set statement per group of rows that share the same columns. Any other
  row, and every row when the set statement fails, goes through the single-row write path one row at a time, each in its own savepoint.
  Sensitive values are sealed exactly as on the single-row route.
- **Body size.** Requests to this route signed with an API key may be up to 16 MB (every other request keeps the 1 MB limit).
- **Throughput.** `node scripts/perf/migration-bulk.bench.mjs --rows N` measures it against a local stack. Most of the time per row goes to the
  `row_history` trigger.

## Bulk runs (MIG1-T2)

`POST .../batches/:id/runs/bulk` takes the same items and `timerPolicy` as `.../runs` (batch kind `runs`), from 1 to 5000 items per call
(`MIGRATION_BULK_RUNS_MAX_ITEMS`; the single route keeps 200). The checks are the single route's (`AdoptionReason`: workflow and version, state, dates,
the row, four-eyes `priorActors`, assignees, a live or finished run), and the import-mode rules are unchanged (migration key only; no events, outbox
jobs, notifications, start checks or enter-emitters; `row_history` origin `migration`; the status column set only through the batch's adoption).

- **One bad item never rolls back the good ones.** The answer is `200` with one entry per item, in request order:
  `{results:[{rowId, status:'adopted'|'moved'|'unchanged'|'refused', reason?}], adopted, moved, unchanged, refused}`. `reason` is the code of the first check the item failed
  (`live_run`, `has_prior_run`, `unknown_state`, `not_migrated_row`, `adoption_conflict`, ...), never a value. Unlike `.../runs`, where any bad item is a `409`/`422` for the whole call, a refused item here writes nothing and the rest commit.
- **Still whole-call errors.** A malformed body, more than 5000 items, or the same `workflowId` and `rowId` twice is `422` before anything is written;
  a closed window, a revoked key or a rows batch answer as on `.../runs`. A concurrent writer that wins a unique key or a lock is `409 conflict`
  with `details.reason` `adoption_race`; nothing was written and the call can be retried.
- **Idempotent.** An item already adopted in the same state is `unchanged` and writes nothing. Another state for an adopted row moves the run
  (see "Moving an adopted run"), or is `refused` with `user_modified`.
- **How it writes.** The items are checked in memory from one read per table (adoptions, rows, history, runs); then one statement each writes the run
  numbers (per workflow), the runs, the adoptions, the `migrated` history rows and the assignees. The status columns are set with one `update ... from` per
  column where the table allows it (no calculated column, no check rules, no row-level access rule), otherwise row by row, each in its own savepoint;
  an item whose status write the row writer refuses is refused and its run is taken out again. Timers are scheduled per running run, as on `.../runs`.
- **Body size.** The route accepts up to 16 MB for a request signed with a live API key that holds `migration:write` (every other request keeps the 1 MB limit).
- **Throughput.** `node scripts/perf/migration-bulk.bench.mjs --runs N` imports N rows (untimed), then times the adoption against a local stack. On a scratch
  stack it adopted about 370 to 430 runs per second; most of the time goes to the `row_history` trigger of the status write.

## Files on imported rows (CE-M5)

A `file` or `photo_checklist` cell in a migration write may name an object that is already in the `table-files` bucket, in the row's own folder
(`<workspace>/<table>/<rowId>/…`, so the importer needs the row `id` first). No `upload-url` call is needed. The server copies nothing. The rest of the
file-cell rules stay: the path must be in that folder (no `..`), the object must exist, and it must not be a row attachment (live or deleted). Because no one checked the object when it was placed,
the same limits as `upload-url` apply here: at most 25 MB, and a type the allow-list accepts for the file name (a photo cell: photo types only). `size` and `mime` come from
storage, not from the request. The path is recorded like an `upload-url` path, so the object stays a file cell's after the cell stops holding it and can never be registered as a row attachment. Anything wrong is `422 invalid_values` with `File not found` (`Photo not found` in a photo cell; a non-photo type there gets the photo-type message), one message for every cause, including a malformed path and an object with no content type (they refuse that cell, not the whole call with a 500). Ordinary row writes, forms, the engine and API keys other than the migration key still need the upload record.

## Adopting runs (CE-M2)

A batch of kind `runs` (opened on the table the rows live in) puts a run in the right state for rows an earlier `rows` batch wrote,
with none of the effects of starting one: no events, no outbox, no start checks, no enter-emitters, no notifications.

- **Checked first, written second.** Every item is validated; if any fails, nothing is written and the answer is `422 invalid_values`
  (or `409 conflict` when every failure is a state-of-the-data one) with `details.items: [{index, reason, detail?}]`. Reasons:
  `workflow_not_found`, `workflow_not_bound`, `version_not_usable`, `unknown_state`, `error_state`, `future_started_at`, `bad_state_entered_at`,
  `context_too_large`, `row_not_found`, `not_migrated_row`, `has_prior_run`, `live_run`, `adoption_conflict`, `prior_actor_required`,
  `prior_actor_unknown_key`, `prior_actor_duplicate`, `prior_actor_not_applicable`, `prior_actor_not_member`, `assignees_required`, `assignee_not_member`,
  `user_modified` (an adopted run or its row changed since; see "Moving an adopted run").
- **Which rows.** Only rows a migration batch wrote and nobody touched since; a row with any earlier run (finished, cancelled, failed) or a live run is refused.
- **Idempotent.** Adopting a row again in the same state is `unchanged`; in another state it moves the run if only migrations have written it, else it is `user_modified` (409), never overwritten. `adoption_conflict` remains for the same workflow and row twice in one request.
- **What is written.** The run (`running`, or `completed` for a `final` state; `started_by` the reserved system user), the row's status
  column (the only non-workflow write of one, checked against the adoption record and the batch), one `run_history` entry of kind
  `migrated` (the UI shows "Imported"), and `row_assignees` when given.
- **Four-eyes.** For every `fourEyes.notActorOf` key that can have happened before the target state the item names who did it in the old system
  (`priorActors: [{transitionKey, userId}]`, active members, never the system user); each becomes a `migrated` history entry with that key, so the check
  still bites downstream. If an outgoing transition of the target state needs an assignee, `assignees` is required.
- **Timers.** Only the target state's timers. `timerPolicy` `from_original_start` (default) counts from `stateEnteredAt` (default `startedAt`), so a
  timer already overdue is due now; `from_adoption` counts from the call; `none` schedules no timers (see "No timers and overdue runs").
  A run item may also carry `overduePolicy` to hold, rather than fire, timers that were already due.
- **Warning: overdue timers fire together.** With `from_original_start` every timer already past due is due now, so the first sweep after the
  import fires them all at once: `fire_transition` timers move runs with all their normal effects, `notify`/`escalate` timers send their notices
  and emails. Use `from_adoption` when the old system already handled those, or adopt in small batches you can watch.
- **Correlation key.** Computed like a normal start from the workflow's `correlation_path` (`row.<column>` reads the imported row, any other path the
  item's `context`); without a path it is the run id. Signal webhooks therefore find adopted runs.
- **Races.** A concurrent writer that wins a unique key (another runs batch, a user start, a hand-added assignee) gives `409 conflict`
  with `details.reason` `adoption_race`; retry the call.
- `lock_version` starts at 1 like a normal start; a run adopted into a `final` state is `completed` with `completed_at = startedAt`.
- After adoption the run is an ordinary run: later moves behave normally, including their effects.

## Moving an adopted run (MIG1-T3)

A delta load sends the rows again with the state the legacy system now has. For a row already adopted in **another** state, `.../runs` and
`.../runs/bulk` move the run instead of answering `adoption_conflict`, when nothing but a migration has written the run or the row:

- **The check.** Every `run_history` entry of the run is kind `migrated` (no transition, step, timer, signal, cancel or assignment by anyone), every
  `row_history` entry of the row has origin `migration`, and the run is `running` or `completed`. Otherwise the item is `user_modified`: `409 conflict`
  on `.../runs` (`details.items[].reason`, nothing written), a `refused` entry on `.../runs/bulk` (the rest commit). A user's edit or transition is never overwritten.
- **Same state.** The state key recorded by the adoption is compared, as before: the same key is `unchanged`, even after a user moved the run
  (a re-send of an unchanged legacy state is the idempotent re-run).
- **What a move writes.** The run keeps its id and number; it takes the item's version, the new state, status `running` (or `completed` with
  `completed_at = startedAt` for a `final` state), `started_at = startedAt` (so `completed_at` never falls before it), `lock_version + 1`, `updated_at` (the table's touch trigger), and `context` if the item sends one. The adoption record passes to the
  calling batch with the new state key. The status column is written with origin `migration` through that adoption. One `run_history` row of kind
  `migrated` is added, with `from_state_id`, `to_state_id` and `changes.move = {from, to}` (state keys), dated `stateEnteredAt`.
- **Four-eyes and assignees.** The item is checked against the new state exactly as an adoption is. Actors already on the run's `migrated` history count
  as given, whether an earlier adoption or move wrote them or the history import did (an imported `migrated` entry with a `transitionKey` and an actor counts as a four-eyes actor already on record, the same as in an adoption); an item may repeat them. A new `{transitionKey, userId}` is added, never duplicated. Assignees named by the item replace the row's current ones;
  without `assignees` the current ones stay (and satisfy `assignees_required`). History is append-only: moving back before a four-eyes step does not remove its actor.
- **Concurrent moves.** The row is locked first and the adoption read after it, so two moves of the same run at once run one after the other: the second sees the first's state and answers `unchanged` (one history row, one timer reschedule, no second `from`).
- **Timers.** The run's `pending` and `enqueued` timers are cancelled; the new state's timers are scheduled by `timerPolicy` (none for a final state).
- **Overdue flag.** A move clears `migration_overdue` and `overdue_since` on the adoption, then judges the hold rule again for the new state: a run
  moved into a state whose timers were already due, with `overduePolicy: 'hold'` and `from_original_start`, is flagged again and gets no timers.
- **Nothing else fires.** No `RunMove`, outbox job, event, notification, enter-emitter, effect or ledger posting.
- **Bulk.** A status write the row writer refuses (a blocking check on the row) hands the adoption back and leaves that run as it was; the item is `refused`.
- **Locks.** The rows and then the runs of the batch are locked `for update` before anything is written, so a user's transition on one of them waits for the
  move, then runs on the new state; two transactions that wait for each other's locks give `409 adoption_race` and can be retried.

## History import (CE-M3)

A batch of kind `history` (opened on the table the rows live in) writes the old system's past steps: the path of an adopted run and the past edits
of an imported row. It changes no run, row, status column, timer or assignee, and sends nothing.

- **Request.** `{runs?: [{workflowId, rowId, entries: [{key, at, toStateKey, fromStateKey?, transitionKey?, actorUserId?}]}], rows?: [{rowId, entries: [{key, at, changes: {<column key>: {from?, to?}}, actorUserId?}]}]}`.
  `key` is the importer's own id of the entry, unique within the run or row; with the run or row it fixes the entry's id, so a retry is harmless.
  At most 500 entries per call and 5000 per batch (`batch_entry_cap`).
- **Checked first, written second.** Any failure writes nothing: `422 invalid_values`, or `409 conflict` when every failure is a state-of-the-data one,
  with `details.items: [{index, reason, detail?}]`. Reasons: `row_not_found`, `not_migrated_row`, `run_not_adopted`, `run_moved`, `active`,
  `duplicate_target`, `duplicate_entry_key`, `unknown_state`, `unknown_transition`, `bad_at`, `at_before_start`, `at_after_adoption`, `out_of_order`,
  `path_mismatch`, `actor_not_member`, `unknown_column`, `system_column`, `invalid_value`, `batch_entry_cap`.
- **Runs.** The run must have been adopted by M2 and not moved since; its entries must lie between `startedAt` and the adoption entry, in
  non-decreasing order, and the last `toStateKey` must be the run's current state (`path_mismatch` otherwise). The run must hold no history written
  by the engine. Entries are written as kind `migrated` with note `history:<batchId>`; the adoption entry stays the last one.
- **Rows.** Only rows whose whole history is migration-origin; `at` is not before the row's creation date. Columns are named by key, must exist and
  not be system columns, and each value goes through the column's normal validation. Entries are `row_history` rows with origin `migration` and the batch id.
- **Actors.** Optional; an active member of the workspace, never the system user. A former member is refused (`actor_not_member`); leave the actor out and the entry is attributed to the system.
- **Four-eyes.** An imported run entry with a `transitionKey` and an actor counts for `fourEyes.notActorOf` exactly like an M2 `priorActors` entry: the person who did that step in the old system cannot do the guarded one. This is intended (the check is about who did it, wherever it was done); send no `transitionKey` or no actor on an entry to keep it out of the check.
- **Reading it back.** Imported row edits appear in the activity feed and in field history at their old-system dates, with the same column access as any change: a hidden or masked column's values are never shown to a reader who cannot read it. The "column recreated under the same key" guard compares the batch's write time, so an edit imported into a column still shows, while one that belonged to a column deleted before the import does not take over a recreated one.
- **Idempotent.** The same entry again is `unchanged`; the same `key` with a different body is `409 conflict` `details.reason` `history_conflict`.
- **Audit.** `migration.batch.history` records counts only, never the content.

## Ledger history (CE-L2)

A `ledger` batch (no table) takes the old system's money history as `historical` ledger entries: they are listed and exported
with the rest of the ledger but are in no balance and not in the balance cache, so they change nothing a driver sees. They are what
an opening later compares the old displayed figure with (the opening's H, see `docs/architecture/design/ce-l1-ledger.md` section 9), so import
history first, then recompute openings.

- Same gate as every import: open window, migration key, open batch of that window and key. Nothing else can post one.
- `POST .../batches/:id/ledger` `{entries:[{key, effectiveAt, lines:[{account, bucket, amountMinor, currency?}], reason?, source?}]}`
  returns `{inserted, unchanged}`. 500 entries per call, 5000 new entries per batch (`batch_full`).
- `key` is the caller's own stable id of the entry; the ledger key is `hist:{key}` and the prefix is reserved (no live post can take it).
  A retry of the same key and body is `unchanged`; the same key with another body is `idempotency_mismatch`. Two entries with one key in
  one call are refused.
- `effectiveAt` is required, between 1970 and now (the database exempts a historical entry from the live range check). Lines are
  integer minor-unit strings, must balance per currency, accounts are created on first use (an `@` system account such as
  `@external` must already exist: every workspace gets `@external` the moment its row is inserted, by a trigger, so a seeded workspace has it too; other `@` keys have no creator yet. An import inserts the workspace with that trigger switched off for the statement (`wb.skip_ledger_system_accounts`) and loads the export's own `@external` row, with the id its lines name; an export without that row gets it from a harmless, idempotent guard at the end of the import, the same function the trigger calls), buckets must exist. A historical entry is exempt from no-negative: history is as it was.
- The shape of every entry (keys, amounts, balance, dates, duplicate keys in the call) is checked before anything is written; unknown buckets,
  system accounts or currencies are caught while writing, and the whole call is one transaction, so a failure leaves nothing behind (not
  even the accounts it created). New accounts are audited (`ledger.account.ensure`). The call is refused (`history_after_cutover`) once the workspace is cut over:
  the cut-over re-derives each opening from its history. A recompute after later history lands is detected by the opening's source
  hash (the cut-over refuses `cutover_opening_stale`). A historical entry dated after an opening's `asOf` is accepted; it changes H and
  therefore makes that opening stale until it is recomputed. After the cut-over a historical entry cannot be reversed either (`history_after_cutover`).
- Audit: `ledger.historical` per entry (lines included, as for any ledger entry) and `migration.batch.ledger` with counts only.
- A reversal of a historical entry stays historical.

## Members batch (staff as workspace members)

A `members` batch (no table, like a `ledger` batch) writes staff as workspace members from a list of phones, in a first pass. It takes
no rows, runs, history or ledger entries (each route answers `invalid_values`), and a replayed batch key never describes another kind (`409`).

- `POST .../batches` `{key, kind: 'members', source}`; a `tableId` is refused.
- `POST .../batches/:id/members` `{rows: [...]}` (at most 1000 rows, an unknown key in the body or a row is `422 validation_failed`).
  A row is `{key, phone?, name?, email?, role?, roleKeys?, attributes?, status?}`:
  - `key` is the caller's own opaque id of the person (kept with `source` in `migration_member_ids`; a phone number is refused as a key).
  - `phone` finds or makes the person: `linkOrCreateUser` links the user who holds that phone, or makes one with the stand-in email
    `p<digits>@phone.invalid`. A real `email` is never stored, passed or matched: it only tells the writer that an invitation for that address
    is pending. No credential, session or message is made; the person signs in by a code texted to the phone.
  - `role` is `member` or absent. `roleKeys` are the workspace's own role keys (never `owner`, `admin` or `member`); `attributes` are checked
    as in the member editor (a `member`-type attribute is refused in this pass); `status` is `active` or `suspended`: a new member without one is `active`, and a row for an existing member that leaves `status` or `roleKeys` out keeps what the member holds. A `null` attribute value removes that attribute.
- The answer is `{results: [{key, status, reason?}], inserted, updated, unchanged, refused}`, `status` being `inserted`, `updated`,
  `unchanged` or `refused`. **A row is refused, never the request** (`200`): every row runs in its own savepoint, and a user the helper
  just made for a refused row is undone with it. Re-running the same rows, in the same or a new batch, is `unchanged`.
- Reasons for a refused row: `no_phone` (no phone, an e-mail only row included), `invalid_phone`, `key_is_phone`, `owner_or_admin_refused`
  (a `role` other than `member`, or a role key `owner`/`admin`/`member`), `unknown_role`, `unmask_role_refused`, `bad_attributes`, `member_attribute_in_first_pass`,
  `legacy_id_conflict` (the key already names another user, for example after a phone change), `person_already_keyed` (the person holds
  another key), `user_conflict` (a different user holds the stand-in email), `existing_privileged_member` (the person is the owner or an
  admin: never created, never changed), `existing_member_not_migrated` (a member added before the migration), `removed_by_owner` (the owner removed this migrated person: see below), `pending_invitation` (an
  unaccepted, unrevoked, unexpired invitation for the person's address), `changed_since_migration`, `duplicate_key_in_request`, `internal`.
- **Unmask roles.** A row is `unmask_role_refused` when its role keys, or the workspace's `member` role itself, would give the person the
  `unmask_data` permission. The owner fixes the role (removes the permission, or lists no such role key) and the row is sent again.
- **Removal is a tombstone.** Removing a migrated member does not delete its key in `migration_member_ids`, so a later row for that key, or
  for the same phone under another key or another `source`, is `removed_by_owner`: nothing is written (no user, no membership, no change to an existing user) and the row
  is counted in `refused`. The owner can add the person back by hand; while a membership exists the key is live again, so the next batch
  makes no duplicate (`unchanged`, or `changed_since_migration` if the owner's re-add differs from what the migration wrote). A key has no foreign key to the membership or the user: a key whose user is gone is the same tombstone.
  Removal is something an owner did, so it falls under the rule below.
- **A person's own change is never overwritten.** The writer keeps a fingerprint of what it wrote (status, role keys and the values of the
  attribute keys it wrote). A later row for a member whose current state no longer matches is `changed_since_migration`. An attribute
  defined after the migration is not a change; attributes merge key by key.
- Audit: `member.migrate` per changed member (target = the user id; the data holds the batch id, what changed, role keys added and removed,
  status, `grantsUnmask` and `revokesUnmask`) and `migration.batch.members` with counts only. No entry holds a phone, e-mail, name or key.
- `migration_member_ids` keeps the caller's opaque key for each person written (no phone; the row outlives the member's removal), the user, the batch, a fingerprint of what
  the migration wrote and the attribute keys it wrote. `wb_app` may read and add rows and update only `written`, `written_keys` and `batch_id`.
- **The gate's identity.** Inside every route that goes through the write gate (every batch route, `close` and `current-deployment`, not the count and read-surface routes), after the key, principal and window checks
  pass, the call's transaction holds the transaction-local setting `wb.migration_key` = the api key id. It is the only way the function
  that makes a user can tell a migration call from any other; it is empty after the call and never replaces `sub` or any row-level-security setting.

## Current deployment

`GET /v1/workspaces/:ws/migration/current-deployment` answers `{workspaceId, deploymentId}`: the id of the workspace's latest deployment
attempt (the one `GET config/status` calls `lastDeployment`), or `null` before the first. Nothing else is returned and nothing is written.

- **Latest attempt, whatever its result.** The deployment is the one started last (`started_at`, then id). A failed apply is recorded as
  its own deployment (`result` `failed`), so a failed attempt after a successful one is the current deployment.
- **Needs the window.** Unlike the read surface below, this route needs an open migration window (opened by an active owner), besides the
  migration key, its minter still an active owner and the migration principal. With the window closed, expired or never opened it answers
  `403` with `{code: 'forbidden', message: 'The migration window is closed'}`.
- **Client contract.** A client that stamps or checks an import against the current deployment reads this route while its window is open,
  treats `deploymentId: null` as "never deployed", and does not assume the answered deployment succeeded (read the deployment's result
  through the config routes when it matters). `403 forbidden` means the window is closed or the key is no longer valid; `401` means the key
  is unknown or revoked. Rate limit `migration-batch`, shared with the write routes.

## Read surface

The migration key can check an import, before and after, without reading a row: counts, a distinct count, the row ids its legacy ids
became, the workspace's workflows and the runs of a workflow by state. Aggregates and ids only, never a row body or a run.

- **Gate.** The migration key only (scope exactly `migration:write`, live, its minter still an active owner, the workspace's migration
  principal present), for its own workspace. **No window is needed**: the reads answer aggregates and ids only, so the checks made before an
  import also run before the owner opens a window, and after it is closed. `current-deployment` keeps needing the window (above). A key whose
  minter is demoted or suspended is refused on every read with `403` `{code: 'forbidden', message: 'The migration key is no longer valid'}`, as on the
  write routes, and answers again once the minter is an active owner again. Rate limit `migration-read` (120 a minute per key), a bucket of its own: reads do not
  spend the `migration-batch` bucket of the write routes, nor the other way round.
- **Table and column.** The table is the id or the key of a table of the key's own workspace (any other string, or a table of another
  workspace, is `404 not_found`; a key is looked up as a bound parameter). The column is a key of that table's live columns, taken from the
  table's definition (anything else is `422 unknown_column`); the statement names the column by its stored physical name, never by the
  caller's string. Values are bound parameters, checked against the column's type first (`422 invalid_filter` `details.reason` `value_type`).
- **Protected columns.** A column is protected when its type is `sensitive`, it has a mask, or column access masks or hides it for some role.
  `eq` and `distinct-count` on a protected column are `422 invalid_filter` `details.reason` `column_protected`, since either would let a caller
  probe values. A masked or hidden column still answers the `null` and `not_null` counts (and `count-not-null`): its mask already shows whether
  a value is there, and the key's minter is an owner, who sees the column. A `sensitive` column answers no count on it at all: `null`,
  `not_null` and `count-not-null` are `column_protected` too, as the presence of a sealed value is not revealed (its row filters take no operator).
- **Calculated columns.** A column with a calculation (`calc`) inherits its inputs' access, so `eq` and `distinct-count` on any calculated
  column are `422 invalid_filter` `details.reason` `column_computed`, whatever it reads. Its `null`, `not_null` and `count-not-null` counts are
  answered unless it reads, directly or through other calculated columns, a protected column (or a column that is no longer live): then they
  are `column_protected`. `eq` also needs a scalar column with a compare family that is not free text
  (`long_text`, json, file, location and multi-select columns are `eq_not_supported`). `eq` compares as the row filters do: an option column
  (select, status) exactly, any other text column case-insensitively; numbers, dates, date-times, checkboxes and ids by value.
  `distinct-count` compares exactly: on a text column `A` and `a` are two values, while `eq` `a` counts both.
- **Archived rows.** Counts, `count-not-null` and `distinct-count` include archived rows: they count every row of the table.
- **Nulls.** `null` and `not_null` are SQL null: an empty string is a value.
- **Legacy ids.** Read from `migration_legacy_ids` only: the source is the one each imported row named (`legacy.source`), not the batch's
  `source` label. Without `source`, the table's one legacy source is used; a table with none or with several is `400 source_required`,
  with the body `{code: 'source_required', message}` and no `details` (the sources are not listed). With `source`, only that source's
  mappings answer, even when another source of the same table has the same legacy id. A repeated id is answered once; `missing` keeps request order. A purged row's mapping is gone with it.
- **Workflows.** `family` is the key of the table the workflow is attached to (`table_workflows`, one table per workflow), `null` when it is
  attached to none. Archived workflows are listed too; the response has no state field yet (published or archived), so a caller cannot tell them apart here.
- **Run counts.** `run-counts` `{workflow, state?}` names a workflow of the key's own workspace by id (a uuid) or by key (a bound parameter;
  any other string, or a workflow of another workspace, is `404 not_found`). It counts the workflow's runs of every status (running,
  completed, failed, cancelled) by the key of each run's current state, final and error states included, in one aggregate over the
  workflow's runs. Without `state` the answer is `{workspaceId, workflowId, count, byState}`: `byState` holds every state of the workflow's
  published version (or, with none published, its latest version), with 0 when no run is in it, and every other state key a run is in (a
  state of another version), so its counts add up to `count`. With `state` the answer is `{workspaceId, workflowId, count}` for the runs in
  that state; a key that is neither a state of that version nor the state of any run of the workflow is `422 unknown_state`, with the body
  `{code: 'unknown_state', message}` (the key is not repeated). State keys compare exactly. A run with no current state is in no state and
  is not counted (the engine and the adoption routes always set one). The answer never carries a run id, an actor, run data or a time.
- **Limits.** 1 to 5000 ids of at most 200 characters; an `eq` string of at most 200 characters; every read runs with a 15 second statement timeout (a read that runs past it is
  `422 statement_timeout`).
- **Audit.** Every answered read writes `migration.read.<route>` (`count`, `count_not_null`, `distinct_count`, `legacy_ids`, `workflows`, `run_counts`)
  with the key, the table id, the column key, the operator and the counts; never a value, an id list or a source. `run_counts` records the
  workflow id, whether a state was named, the count and (without `state`) how many states `byState` held, never a state key.

## Data model

`migration_windows` (members read, no direct write), `migration_principals`, `migration_batches` (unique `(workspace_id, key)`,
RLS tenant wall), `migration_adoptions` (primary key `(workspace_id, workflow_id, table_id, row_id)`, unique `(workspace_id, run_id)`, tenant wall; one row per adopted run, insert-only except four columns the application may update: `batch_id` and `state_key` (a move), `migration_overdue` and `overdue_since` (the overdue flag)), `migration_legacy_ids` (primary key `(workspace_id, table_id, legacy_source, legacy_id)`, unique `(workspace_id, table_id, row_id)`, tenant wall, insert-only), `migration_member_ids` (primary key `(workspace_id, legacy_source, legacy_id)`, unique `(workspace_id, legacy_source, user_id)`, tenant wall; the application may add rows and update only `written`, `written_keys` and `batch_id`), `row_history.migration_batch_id`, `api_keys_one_migration_key`, and the `SECURITY DEFINER` functions
`private.migration_window_open` / `private.migration_window_close`.

## API

| Method and path | Caller | Result |
| --- | --- | --- |
| `POST /v1/workspaces/:ws/migration/window` `{hours}` | owner session | 201 window |
| `DELETE /v1/workspaces/:ws/migration/window` | owner session | `{closed}` |
| `POST /v1/workspaces/:ws/migration/batches` `{key, kind:'rows', tableId, source}` | migration key | 201 batch |
| `POST /v1/workspaces/:ws/migration/batches/:id/rows` `{rows:[{id, values, legacy?, createdAt?}]}` | migration key | `{inserted, updated, unchanged}` |
| `POST /v1/workspaces/:ws/migration/batches/:id/rows/bulk` `{rows:[{id, values, legacy?, createdAt?}]}` (1 to 5000) | migration key | `{results:[{id, status, reason?}], inserted, updated, unchanged, refused}` |
| `POST /v1/workspaces/:ws/migration/batches/:id/runs` `{items:[{workflowId, rowId, stateKey, startedAt, stateEnteredAt?, versionNo?, context?, priorActors?, assignees?}], timerPolicy?}` (batch kind `runs`) | migration key | `{adopted, unchanged, moved}` |
| `POST /v1/workspaces/:ws/migration/batches/:id/runs/bulk` `{items:[...as above], timerPolicy?}` (1 to 5000, batch kind `runs`) | migration key | `{results:[{rowId, status, reason?}], adopted, moved, unchanged, refused}` |
| `POST /v1/workspaces/:ws/migration/batches/:id/history` `{runs?, rows?}` (batch kind `history`) | migration key | `{inserted, unchanged}` |
| `POST /v1/workspaces/:ws/migration/batches/:id/ledger` `{entries:[{key, effectiveAt, lines, reason?, source?}]}` (batch kind `ledger`, no `tableId`) | migration key | `{inserted, unchanged}` |
| `POST /v1/workspaces/:ws/migration/batches/:id/members` `{rows:[{key, phone?, name?, email?, role?, roleKeys?, attributes?, status?}]}` (batch kind `members`, no `tableId`) | migration key | `{results, inserted, updated, unchanged, refused}` |
| `POST /v1/workspaces/:ws/migration/batches/:id/close` | migration key | batch |
| `GET /v1/workspaces/:ws/migration/current-deployment` (read-only, needs the window open) | migration key | `{workspaceId, deploymentId}` (`deploymentId` is `null` before the first deployment) |
| `POST /v1/workspaces/:ws/migration/count` `{table, where?:{column, op?:'eq'\|'null'\|'not_null', value?}}` (read-only, no window needed) | migration key | `{workspaceId, tableId, count}` |
| `POST /v1/workspaces/:ws/migration/count-not-null` `{table, column}` (read-only, no window needed) | migration key | `{workspaceId, tableId, count}` |
| `POST /v1/workspaces/:ws/migration/distinct-count` `{table, column}` (read-only, no window needed) | migration key | `{workspaceId, tableId, count}` |
| `POST /v1/workspaces/:ws/migration/legacy-ids` `{table, source?, ids}` (1 to 5000 ids; read-only, no window needed) | migration key | `{map:{legacyId: rowId}, missing}` |
| `GET /v1/workspaces/:ws/migration/workflows` (read-only, no window needed) | migration key | `{items:[{id, key, family}]}` |
| `POST /v1/workspaces/:ws/migration/run-counts` `{workflow, state?}` (read-only, no window needed) | migration key | `{workspaceId, workflowId, count, byState:{stateKey: n}}`; with `state`, `{workspaceId, workflowId, count}` |
| `GET /v1/workspaces/:ws/migration/overdue?workflowId=&tableId=&minAgeHours=&limit=&cursor=` (`limit` 1 to 200, default 50) | session with `migration_overdue_manage` | `{items:[{runId, rowId, workflowId, tableId, stateKey, overdueSince}], cursor}` |
| `POST /v1/runs/:runId/migration/restart-timers` | session with `migration_overdue_manage` | `{runId, timers}` |

Requests are strict: there is no `origin` field anywhere.

### No timers and overdue runs

`timerPolicy` is `from_original_start` (default), `from_adoption` or `none`; `none` adopts the run with no timers. Each run item may carry
`overduePolicy: 'fire' | 'hold'` (default `fire`: a timer already due is due now). With `hold` and `from_original_start`, a run with a timer that
was already due gets no timers and its adoption is flagged `migration_overdue` with `overdue_since` (the earliest due time).

| Adopted run | Timers |
| --- | --- |
| In a `final` state | none |
| `timerPolicy: 'none'` | none |
| Open, no timer already due | the target state's timers, on the original clock (`from_original_start`) or from the call (`from_adoption`) |
| Open, a timer already due, `overduePolicy: 'fire'` | as above; the due timers fire at the next sweep |
| Open, a timer already due, `overduePolicy: 'hold'` with `from_original_start` | none; the adoption is flagged overdue |

The flag clears when the run is moved by a delta (which then judges the rule again), cancelled or failed, or when its timers are restarted.

`GET .../migration/overdue` lists the flagged runs that are still `running`, oldest first (ordered by `(overdue_since, run_id)`, keyset `cursor`;
`limit` 1 to 200, default 50; `minAgeHours` keeps runs overdue for at least that long; `422` for a bad cursor or limit).
`POST /v1/runs/:runId/migration/restart-timers` schedules the current state's timers from now, clears the flag, writes a `timers_restarted` history
entry for the caller and an audit entry `migration.timers.restart`; it answers `404` for an unknown run and `409 conflict` (`details.reason`
`not_overdue`) when the run is not flagged, is no longer `running`, or has left the state it was adopted in (so a second call does nothing).
Both routes need the permission `migration_overdue_manage` (held by owners and admins; other roles through a custom role). Neither is reachable with the migration key.

### Overdue at migration (ops)

The ops app page `[ws]/migration-overdue` shows the same list. Its sidebar item appears only for a person holding `migration_overdue_manage`, and the page
shows an access message to anyone else. Filters (workflow, table, "Overdue for" age) live in the URL; each run has a restart-timers button that calls the route above.

### Code sequence

A `code_sequence` column ([types.md](types.md)) is filled by the database. A migration row may supply the code instead (pattern `AAAA0000`: four capital
letters and four digits, `AAAA9999` is followed by `AAAB0001`); a supplied code keeps its value. At the end of a `.../rows` call, for the rows that
carried a code, `private.code_seq_sync` moves the column's sequence to the highest code among them, so the next generated code follows the imported ones.
The sequence never moves back. `.../rows/bulk` does not run the sync: it stores a supplied code but leaves the sequence where it was, so load code-bearing rows through `.../rows`. Lock waits and the retryable `lock_contention` answer, duplicate codes (`422`) and a re-import rewriting a code are in
[types.md](types.md) under "code_sequence (MIG1-T6)".

## Errors

Frozen catalog only: `forbidden` (no window, wrong caller), `invalid_values` (missing/duplicate id, bad values, mixed scopes),
`conflict` (second key, `user_modified`, `not_migrated_row`, `legacy_id_conflict`, `adoption_race` and `lock_contention` (both retryable, nothing written), `not_overdue`, batch key reused for another table), `not_found`.
The read surface adds `unknown_column` (422), `invalid_filter` (422, `details.reason` `column_protected`, `eq_not_supported` or `value_type`),
`source_required` (400), `unknown_state` (422, `run-counts`) and `validation_failed` (422, a request over a limit or an unknown field); no error
repeats a value, a table, column, workflow or state string, or a source.
