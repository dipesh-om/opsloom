# CE-M3: history import (run history and row history with their original dates)

Status: **proposal for review** (short; builds on `ce-m1-m2-import-mode.md`, which is merged). No code until the coordinator accepts it.
Scope: generic platform feature, tested on synthetic data only.

## 1. Problem

After M1/M2 an imported row has the right values and an adopted run sits in the right state, but their pasts are empty: the run timeline shows one "Imported" entry dated today, the row's history shows one migration write dated today, and the time-in-state report (`state_time`, built from `run_history.to_state_id` / `created_at`) counts the whole life of the run as zero or as "since the import". M3 lets an import carry the old system's history, with the old dates, without changing anything live.

## 2. API

New batch kind `history`, same gate as every migration call (owner-opened window, migration key, open batch of this window and key). One route:

`POST /v1/workspaces/:ws/migration/batches/:id/history` `{ runs?: [...], rows?: [...] }` (strict, at most 500 entries in total) -> `{ inserted, unchanged }`.

- `runs[]`: `{ workflowId, rowId, entries: [{ key, at, toStateKey, fromStateKey?, transitionKey?, actorUserId?, note? }] }` for a run that M2 adopted (found by `migration_adoptions`).
- `rows[]`: `{ rowId, entries: [{ key, at, changes: { <columnKey>: { from, to } }, actorUserId? }] }` for a row a migration batch wrote.
- `key` is the importer's own id of the entry (unique per run or row). It makes a re-run harmless: the entry's id is `uuidv5(<namespace>, workspace|run-or-row|key)` and the insert is `on conflict do nothing`; a retry with a different body for the same key is `409 conflict` (`history_conflict`), never an overwrite.

## 3. What is written (and not)

- **Run entries** become `run_history` rows of kind `migrated` with `created_at = at`, `to_state_id`/`from_state_id` resolved from the keys in the run's pinned version, `transition_key` kept as text, `actor_kind = 'user'` and `actor_id` an active workspace member (or `'system'`/the reserved user when omitted), `note` the batch id. Nothing else: no events, outbox, timers, notifications, no change to `workflow_runs`, the row or the status column.
- **Row entries** become `row_history` rows with `origin = 'migration'`, `migration_batch_id`, `created_at = at`, `actor_id`, `changes`. The row itself is not touched (no `version` or `updated_at` change).
- Both are insert-only. `wb_app` already has INSERT on both tables; no new grant, no schema change expected (a unique key is not needed: ids are deterministic).

## 4. Rules (all checked before anything is written; any failure writes nothing)

1. Run entries only for a run M2 adopted **in this workspace**, still `running` or `completed` by adoption, whose whole `run_history` is `migrated` (nobody has moved it since). Row entries only for a row whose whole `row_history` is origin `migration` (same as M1's rewrite rule).
2. `at` must be a real past instant: not in the future, not before 1970, and for a run not before its `started_at`; for a row not before its `created_at` (so M4b's `createdAt` bounds it). Entries in one run must be in non-decreasing `at` order of their `key` sequence given in the request, and the last entry's `toStateKey` must equal the run's current state (the path ends where the adoption put it) or the call is refused (`history_path_mismatch`). Gaps are allowed (partial history).
3. State and transition keys must exist in the run's pinned version; `actorUserId` must be an active member and never the reserved system user for a user entry.
4. Row `changes`: every column key must exist on the table and not be a system column; `from`/`to` are validated with the column type's own validator (shape only, no access rules), and are stored as given. A column the importer may not see does not exist as a concept here: the migration key is workspace-wide and sees all columns (it already writes them).
5. Redaction on read stays as today: `row_history` is shown per column access, and the run timeline per run access. M3 adds no new read path.
6. Audit: one `migration.batch.history` entry per call with counts only.

## 5. Interaction with M2 and `state_time` (decision needed, see Q1)

M2's own "Imported" entry is dated at the real adoption time and says "entered `<state>`". With imported history the report would see: imported path ... -> state X (old date), then "migrated to X" again today. Proposal: M2 dates the adoption entry at `stateEnteredAt` (default `startedAt`), not at the real clock. It is the record of when the run entered its current state, which is exactly what the timers already use. Then the imported path (all strictly earlier) plus the adoption entry form a clean sequence and `state_time` is right with or without M3. Ordering among entries with equal `created_at` is by `id` (uuid v7 is time-ordered, but explicit ids are v5: the timeline sorts by `(created_at, kind = 'migrated' last, id)`; builder and ops both).

## 6. Tests (failing first)

Run entries land with their dates and keep the run untouched; `state_time` over an imported path equals a JS oracle (reuse `reports_state_time` oracle); re-run is `unchanged`; same key, other body is 409; path not ending at the current state, future `at`, `at` before `started_at`, unknown state key, non-member actor, system user as user actor, run moved by a real transition, run not adopted, other workspace's run: each refused with nothing written; row entries: dates, no version bump, changes validated by column type, unknown/system column refused, row edited by a user refused; window closed, key revoked, wrong kind of batch refused; zero events/jobs/notifications; audit has counts only; ordering of equal timestamps.

## 7. Open questions

- **Q1** Date M2's adoption entry at `stateEnteredAt` instead of now (recommended; one-line change plus a test; existing M2 specs assert only the entry kind). Alternative: leave it and let `state_time` ignore `migrated` entries with `from_state_id is null`.
- **Q2** Cap of 500 entries per call and 5 000 per batch (proposed; `MIGRATION_BATCH_MAX_ROWS` style).
- **Q3** Should `changes` values for hidden or masked columns be stored at all? Proposed yes (they are stored by the row writes anyway and read paths already redact by column access).

## 8. Docs and rollout

`docs/reference/features/migration-import.md` gains "History import"; the builder and ops timelines show imported entries as "Imported" (already). No flag; the route exists only inside the migration window like the others.
