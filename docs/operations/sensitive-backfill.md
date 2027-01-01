# Sealing an existing column: `sensitive.backfill`

A `sensitive` column keeps its value only in the vault (`private.secrets`, name `sv:<workspace>:<token>`); the table cell holds the token and, for a `last` mask, the last four characters. A plain column cannot be turned into a sensitive one in place. This job moves the values: it reads a plain **source** column, seals each value into the vault, and writes the token into a **target** `sensitive` column of the same table. It never changes or drops the source column.

Design: the encryption-at-rest design for sensitive values (SP-CB-01), sections 6 and 7.

## When to use it

- A table already holds Aadhaar numbers in a plain text column and they must move into the vault.
- Aadhaar only. The target must be a `sensitive` column whose validator is `aadhaar`; the job refuses any other target (`target_validator`), because full-number encryption at rest is approved for Aadhaar only.

Do not use it to "fix" a value: it never overwrites a target cell that already holds a value.

## Who may run it

A signed-in person with the `manage_tables` permission (workspace owners and admins hold it). It is refused, with no permission lookup, for an API key, a workflow, the system actor and break-glass readers. Anything else fails closed with 403. Reading the status needs the same permission.

## The sequence

1. **Add the target column.** Create a column of kind `sensitive` next to the plain one, with the validator `aadhaar` (12 digits and the Verhoeff checksum). Keep the plain column.
2. **Start the backfill.**

   ```
   POST /v1/tables/:tableId/sensitive-backfill
   { "sourceKey": "<plain column key>", "targetKey": "<sensitive column key>" }
   ```

   The answer is `202 { "runId": "..." }`. The body names columns by key; it never carries a value. The request is refused with 422 (`reason` in the details) when the target is not a `sensitive` column (`target_not_sensitive`), the source is itself sensitive (`source_sensitive`), both keys are the same column (`same_column`), a column is missing or deleted (`source_missing`, `target_missing`), the source kind cannot be read as a short text or number (`source_unsupported`: files, links, calculated and system columns), the target's validator is not `aadhaar` (`target_validator`), the table is archived, or the table holds configuration data (`config_table`: the job writes silently and would bypass the config gate; move such values through the config files instead). Nothing is queued or audited for a refused request. A start is also refused with 409 (`run_in_progress`) while another run into the same table and target has a start entry and no finish entry; see "A run that never ends" below. The route is rate limited per workspace.
3. **Wait and read the counts.**

   ```
   GET /v1/tables/:tableId/sensitive-backfill/:runId
   ```

   `state` is `running`, then `finished` (or `aborted` / `failed`, with a short `reason` code). `counts` appear when the run ends (while it is running the status shows `running` and zero counts; progress is not reported):

   | Count | Meaning |
   | --- | --- |
   | `scanned` | rows read (archived rows included) |
   | `sealed` | values sealed into the vault and written as a token |
   | `skippedEmpty` | source empty, null or blank |
   | `skippedInvalid` | the validator refused the value (for example a bad Aadhaar checksum); the value is never echoed or stored |
   | `alreadySet` | the target already held a value; left untouched, not sealed again |
   | `skippedArchived` | archived rows: the row writer does not change them. Restore them (or accept the loss) and run again |
   | `skippedLocked` | rows whose workflow state locks the target column. Run again once the lock lifts |
   | `skippedFailed` | rows the row writer refused for a reason that will not change on a retry (for example a unique-value conflict on the target, or any database integrity error). The run goes on; the row is not sealed |

   The status also carries `clean`: `true` only when the run is `finished` and `skippedInvalid`, `skippedArchived`, `skippedLocked` and `skippedFailed` are all 0. `skippedEmpty` and `alreadySet` do not count against it.
4. **Verify the counts.** `scanned` must equal the table's row count (archived included). Then check the data itself, not only the equation: `alreadySet` also counts rows whose source is empty or invalid but whose target was already set, so `sealed + alreadySet` is not the number of valid source rows. Use this filter instead: **rows where the source is non-empty and the target is empty** must be exactly the rows counted in `skippedInvalid`, `skippedArchived`, `skippedLocked` and `skippedFailed`, and must be none when `clean` is `true`. Every one of those skipped rows exists **only in the plain column**: nothing has been sealed for it. Investigate each by id in the table UI (the counts say how many, never which). Spot-check a few rows with the audited unmask (a holder of `unmask_data`).
5. **Re-run until clean.** A second run is free: sealed rows count as `alreadySet`, and only the rows that were skipped before are tried again. Fix or accept each skipped row, then run again until `clean` is `true`.
6. **Freeze, re-run, verify, then switch.** Before anything is dropped:
   1. Freeze or switch every writer of the source column (forms, imports, API clients, automations) so that it writes the target column, or stops writing.
   2. Run the backfill one final time and wait for `clean: true`.
   3. Repeat the verification of step 4 on the final state.

   **There is no stale-target detection.** The job never overwrites a target that holds a value, so a source edited after it was sealed is not revisited (the target keeps the old value), and a row created after the run passed its position in the id order, or created with a client-supplied id that sorts below the cursor, is not seen by that run. Only a fresh run, started after the writers are frozen, picks up late rows; a stale target must be corrected by hand.
7. **Scrub the history of the plain column**, once the final run is `clean: true` and while the plain column still exists:

   ```
   POST /v1/tables/:tableId/sensitive-backfill/:runId/scrub
   ```

   The plain value is not only in the column. Every create or edit of the source column wrote it into `row_history.changes` (old and new), and the history is append-only for the application, so dropping the column does not remove it. The scrub rewrites, for this table and that one column key, the old and new values in `row_history.changes` to the mask `•`. It also rewrites the column's value under `previous`, `row` and `values` in the copies of the row events that live in the database: the `payload` of the table's `public.events` and `public.jobs` rows (including the `invoke` jobs an invoker match queues, whose row sits one level down under `payload.payload.row`), the `message` of its `public.queue_outbox` rows (consumed messages are kept 24 hours; a `row.updated` message carries the old value in `payload.previous`) and the `message` of its `public.dead_letters` rows. The same two levels (`previous`, `row`, `values` at the top of the payload and under `payload.payload`) are masked in all of them. These are the only shapes the platform's row-event producers write (`row.created`, `row.updated`, `rows.upserted` carry ids and `previous`; the `invoke` job and the invoker event carry the row); the other jobs that name a table (recompute, backfill, purge, report builds) carry ids and keys only. It never deletes a row, so the history still shows that the column changed. It needs a finished run with nothing skipped (`run_not_clean` otherwise), `manage_tables`, and runs as a database function limited to your workspace and table. The answer is `{ "runId", "scrubbed": { "history", "events", "jobs", "outbox", "deadLetters" }, "done" }`; if `done` is `false` the request stopped at its limit, call it again. It is idempotent: a second call reports zeros. It is audited as a `sensitive.backfill` entry with `phase: scrub` and the counts only.

   **NOT covered by the scrub** (it does not make the old value disappear everywhere; treat these as open until handled):

   - **Redis / BullMQ.** A queued, delayed or failed job keeps its message in Redis, with the old value in `previous`. Failed jobs are kept 7 days. Wait that retention out, or have Prod Deployment flush the affected queues, before you say the value is gone. The scrub cannot reach Redis.
   - **`run_history.changes` and `run_history.input`.** A workflow that writes to the plain column, or that was started from a row event, keeps the value in its run history. The scrub does not touch it; it stays until the run history expires or is purged by Prod Deployment.
   - Workflow step logs and run inputs of a workflow that copied the row, and anything a workflow or invoker did with the value (for example a notification or delivery body rendered from the row, an outgoing webhook, a file or report built from it). The scrub only knows the row-event shapes above.
   - A job or message of a shape this list does not name, and any copy under a key other than `previous`, `row` or `values` (for example a value an `input_mapping` copied into another field).
   - Database backups and replicas taken before the scrub (follow your retention rules).
   - History entries written under an older key if the source column was renamed (the scrub matches the key in the start entry; do not rename the source column before the scrub).
   - Any other copy this list does not name (exports, files, logs outside the database). Event, job and outbox payloads that already expired are empty and need nothing.

   Run the scrub after the writers are frozen (step 6): a write to the plain column after the scrub puts a plain value into the history again, and needs another scrub.
8. **Switch readers to the target column**, then drop the plain column only when the final run is `clean: true`, the scrub reported `done: true`, step 4 is verified and nothing reads the plain column any more. Dropping it removes the plain copy from the table; only backups taken before it still hold it.

## How it works

The job (`sensitive.backfill` on the `wb_maintenance` queue) handles one batch of 100 rows per message, each in its own transaction under the table's shared lock, and sends the next message in that same transaction. The cursor is the last row id of the committed batch. Each sealed value goes through the same row-write path as a user write (vault write, token, masked tail, row history), with origin `import` and no automation event. Row history is attributed to the **system actor**, not to the person who started the run; the person who started the run is the actor of the `start` and `finish` audit entries (and `requestedBy` in the queue payload). Look in the audit trail, not in the row history, to find who ran it. A write that fails for a reason particular to one row (a deterministic refusal) is counted in `skippedFailed` and the run continues; a failure of the infrastructure (`not_ready`, for example a KEK outage) or an unexpected error fails the batch, which rolls back and is retried.

## Resuming after an interruption

Nothing needs to be cleaned up. A batch either commits whole (its seals, its cell writes and the next message) or rolls back. If a worker dies, the queue redelivers the message and the run continues from the last committed batch. If the run was lost altogether (the message died), `GET .../:runId` shows `failed` with reason `dead`; start a new run with the same body. It rescans from the start, counts the finished rows as `alreadySet` and seals the rest. There are no duplicate vault rows, because a row with a value in the target is never sealed again.

Two runs on the same table are safe (the queue handles one message per workspace at a time, and each row is locked), but the second does nothing new, so `start` refuses a second run into the same table and target while the first has no finish entry (409 `run_in_progress`).

### A run that never ends

A run ends with a finish entry, `finished`, `aborted` or `failed` (the dead-letter handler writes `failed` when the queue gives up). If the queue was emptied by hand and no finish entry will ever come, the run blocks new starts for 24 hours from its start entry; after that it counts as dead and a new `start` is accepted. To start sooner, ask the platform team to write a `finish` audit entry with outcome `failed` for that run id; there is no other way to clear it. A new run is always safe (see above).

## What is audited

Two `sensitive.backfill` audit entries per run, target `table:<id>`, **counts and column keys only**:

- `phase: start`, written when the request is accepted, with `runId`, `sourceKey`, `targetKey` and the actor;
- `phase: finish`, with `runId`, `outcome` (`finished`, `aborted`, `failed`), an optional `reason` code and `scanned`, `sealed`, `skipped_empty`, `skipped_invalid`, `already_set`, `skipped_archived`, `skipped_locked`, `skipped_failed`. The scrub writes a third entry, `phase: scrub`, with `runId`, `sourceKey`, `history`, `events`, `jobs`, `outbox`, `dead_letters` and `done`. The actor of the start and finish entries is the person who started the run (the finish entry is written by the system on the starter's behalf); the actor of each scrub entry is the person who called the scrub.

No value, token or mask appears in an audit entry, a log line, a queue payload or an error message. The queue payload carries ids and no values: the table, the column keys, the run id, `requestedBy` (a user id), the `afterId` cursor (the last row id of the committed batch) and the idempotency key derived from it. Failed rows are counted, not listed. Read the trail with `view_audit`.

## Failure modes

| Symptom | Cause | What to do |
| --- | --- | --- |
| 403 on start or status | no `manage_tables`, or the caller is an API key or a system actor | use a signed-in admin |
| 422 with a `reason` | the columns do not fit (see step 2) | fix the columns, start again |
| `aborted`, reason `target_not_sensitive` (or another column reason) | a column was changed or deleted after the start | restore the columns, start again |
| `aborted`, reason `table_missing` | the table was purged or does not belong to the workspace | none |
| `failed`, reason `dead` | the batch kept failing until the queue gave up | check `/health/ready` and the server log (error codes only), fix the cause, start again |
| `skippedFailed` above 0 | the row writer refused those rows for a reason that a retry will not change | look at the row in the table UI (a conflicting unique value on the target, for example), fix it, run again |
| high `skippedInvalid` | the source holds malformed values | correct them in the source column and run again; they are never sealed as they are |

## KEK outage

Sealing needs the workspace key, which needs the KEK (Cloud KMS, or the local KEK). If the KEK is unavailable, the vault write fails with `not_ready`: the batch rolls back, **nothing is stored in plain or partially**, the cursor does not move, and the queue retries with backoff. When the KEK returns the run continues by itself. If the outage outlasts the retries, the run ends `failed`; start it again after the KEK is back. The job never falls back to an unencrypted path.

## Rotation interplay

- **KEK rotation** (`secrets.rewrap`, the daily scheduler) re-wraps DEKs only. It is safe at any point of a run and changes no sealed value.
- **DEK rotation** re-encrypts every vault row of the workspace under a new DEK version. A backfill seals under the DEK that is active at that moment, so a run that overlaps a rotation is correct: rows sealed before it are re-encrypted by it, rows sealed after it use the new version. Prefer not to rotate a workspace's DEK while a large backfill is running, to keep the rotation batches short.
- A run never reads or re-seals a vault row it did not just create, so a rotation never makes `alreadySet` rows look different.
