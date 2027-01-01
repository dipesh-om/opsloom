# CE-M1 / CE-M2 (with CE-M4): import mode and run adoption

Status: **proposal for review** (security-focused Opus review plus a human glance). No code is built until the coordinator accepts this doc.
Scope: generic platform features. Nothing here loads customer data or credentials; everything is tested on synthetic seed data.

## 1. Problem

A bulk load (migration, restore, seed from another system) must write rows and move runs to a known state **without** the effects a normal write has. Today every write goes through `RowWriter.write` and, inside the same transaction:

| Effect today | Where |
|---|---|
| `row.created` / `row.updated` outbox job on `wb_events` (then invokers, bindings, emitters, notifications, connector calls) | `rows/row-events.ts` `publish`, `publishPage` |
| `on_create` run starts and their start checks | `ROW_CREATE_HOOK` (`engine/pipeline/row-create.hook.ts`) |
| author-follow notification (`row.created` from `ui`/`api` is always published) | `RowEvents.publish`, `collab/row-events.consumer.ts` |
| run moves: events, outbox, timers | `RunMove.applyMove` hooks (order 10 cancel timers, 20 outbox, 30 schedule timers) |

There is no way to suppress these, and none must be reachable by accident. The existing `import` origin (CSV) deliberately **keeps** all effects and stays as it is.

## 2. Goals and non-goals

Goals: a `migration` write origin that writes rows and `row_history` and nothing else; adoption of a run at a given state with correct timers; idempotent and re-runnable; every use authorised, bounded and audited.
Non-goals: copying files (M5), importing history (M3), any customer-specific mapping, any UI. Legacy ids (M4) are specified here only where M1/M2 depend on them (section 6).

## 3. CE-M1 threat model

**Asset.** The ability to write rows and runs while bypassing invokers, emitters, notifications, connector calls, start checks and the outbox. In the wrong hands this is a silent-write channel: data changes with no automation, no notification and (if unaudited) no trace.

**Actors and what they may do.**

| Who | May use migration origin? |
|---|---|
| Any user (owner, admin, editor, API-key client with normal scopes) | No, never |
| Workflows, inflow, functions, recompute | No |
| Platform admin / break-glass (read-only by design) | No |
| The **migration principal**: a dedicated service principal, one per workspace, created and enabled deliberately | Yes, only while the window is open |

**Threats and mitigations.**

1. *A normal request names the origin.* `origin` is never read from a request body or query. `RowOriginEnum` gains `migration`, but the HTTP request schemas (`CreateRowRequest`, bulk, inflow, CSV) do not accept an origin field; controllers hard-code `ui`/`api`/`import`. The `migration` value is a type-level member only, and `RowWriter.write` **refuses it unless an unforgeable capability is present** (next point).
2. *Internal code path reaches it by mistake.* `RowWriteOptions` gets `migration?: MigrationWriteToken`. `MigrationWriteToken` is a class with a module-private constructor, minted only by `MigrationBatchService.open()` after all gates below pass. `RowWriter.write` throws `internal` (`migration origin requires a batch token`) if `origin === 'migration'` without a valid, unexpired, same-workspace token, and throws if a token is passed with any other origin. An architecture test (like the existing `no-run-reads.spec.ts`) fails the build if any file outside `modules/migration/**` imports the minting symbol or passes `origin: 'migration'`.
3. *Stolen or over-broad credential.* Authorisation needs **all** of:
   (a) the migration window is open. It lives in its **own table** `migration_windows (workspace_id, id, opened_by, opened_at, expires_at, closed_at)`, not in `workspaces.settings` (a looseObject any `manage_workspace` admin can PATCH). Only the owner endpoint (`POST/DELETE /v1/workspaces/:ws/migration/window`, owner-only check, max 7 days; opening a new window closes the previous one, there is no extend) writes it; the table has no `wb_app` write policy except through a `private.` helper that re-checks ownership. The general `PATCH /v1/workspaces/:ws` **strips or refuses** any `settings.migration` key (a schema refinement plus a service test), so no settings path can open it;
   (b) the caller authenticated with the migration API key: the guard checks `RequestContext.apiKey` carrying exactly the scope `migration:write`, never `actor.kind === 'system'` (internal tokens also yield the system actor and are refused);
   (c) an open batch, with its batch key (idempotency).
   **Who mints the key.** Only the workspace **owner** may mint a key with the `migration:write` scope (admins cannot, even with `manage_workspace`/api-key rights); that key holds this one scope only (mixed scopes are refused); at most one active migration key per workspace (partial unique index); minting and revoking are audited and notify owners and admins. The permission catalogue marks the scope `principalOnly`, so no role carries it.
4. *Window left open.* The window row expires on its own; owner can close it any time (`DELETE`), which also makes open batch tokens fail on their next use (the token re-checks the window and that the key is not revoked in each write transaction). Opening, closing and key minting/revoking each write an audit entry and notify workspace owners/admins (reusing the break-glass notifier pattern).
5. *Tenant crossing.* All writes run in the tenant transaction (`withTenant`), RLS and the tenant wall unchanged. The token carries the workspace id and is compared with the table's.
6. *Bulk abuse / runaway.* Batch size cap (1,000 rows or runs), request-size cap, rate limit per principal (reusing #513/#514), one open batch per principal per table.
7. *Replay.* Batch key is unique per workspace in `migration_batches`; replaying the same key returns the stored outcome and writes nothing new (rows by id, section 6; runs by section 5).
8. *Audit evasion and traceability.* The audit entry is written **in the same transaction** as the batch call via `writeAuditEntry` (append-only for `wb_app`), so a batch cannot commit without it, and a failed call leaves neither rows nor an audit entry. It records: batch id and key, the **API key id/prefix** (the actor's `userId` is null for API keys), the reserved system user, table or workflow, counts (inserted, updated, unchanged, rejected), source label, window id. No row values. Row-level traceability does not exist today (`row_history` has no request id column; `setRowConfig` sets only origin, actor, run id, sync run id, rule ref, skip history), so it is added: `row_history.migration_batch_id uuid null` (set through a new `wb.migration_batch` config, written by `setRowConfig` only with a token), and `row_history_origin_check` is extended with `'migration'`. `wb.actor` for migration row writes is the reserved system user (below), not null.
9. *Rewriting live data after cut-over.* Upsert is **not** "write any row". A migration update is allowed only on a row whose **entire** `row_history` is origin `migration` (a row that carries a `legacy_id` but also has any non-migration history entry counts as user-modified): once a person or automation has changed a migrated row, a re-run must never overwrite it, so the item is refused as `user_modified`; any other existing row is refused per item (`not_migrated_row`) and the batch fails with the item list. Archive/restore is not available to the token: `setArchived` throws if given `migration`.
10. *Retry duplicates.* In migration mode `id` is **required** on every row (M4: the importer supplies the old UUID or a uuidv5), so a retry after a lost response is an upsert of the same id, never a second row. A row without `id` is refused.

**Residual risk accepted:** the migration principal can write any table in its workspace with no automation. That is the purpose; it is bounded by window, scope, owner-only enablement, audit and notification, and it never gives the principal read access beyond what the actor model already gives non-user actors.

**Reserved system user.** One per workspace, created when the migration key is first minted: cannot log in (no credentials, no auth identity), is not a workspace member, never appears as an assignee candidate, and can never be a four-eyes actor (see section 5). It is the `wb.actor` of migration row writes and the `started_by`/`actor_id` of adopted runs.

## 4. CE-M1 design

**What changes in `RowWriter.write` when `origin === 'migration'` (valid token):**

Suppressed:
- `RowEvents.publish` and `publishPage` (no outbox, no `wb_events`, hence no invokers, bindings, emitters, notifications, connector calls, realtime fan-out);
- `ROW_CREATE_HOOK` (no `on_create` run starts, no start checks);
- the always-on author-follow publish (it is inside `publish`).

Kept (never trimmed):
- table lock, archived check, schema-change guard, `validateValues` (types, required, unique, link integrity, file refs);
- tenant context, row-scope and WITH CHECK (the migration principal is a non-user actor, so full access as for `inflow`; it cannot bypass column validation);
- calculated columns and row checks. Calculated cells are computed so imported rows are consistent. **Open question Q2** below covers `block` checks;
- `row_history` via the existing trigger (origin recorded);
- state column locks: the principal gets the `engine_mapped`-style bypass only for the status column of an adoption (section 5), nowhere else.

One new guarantee test: after N imported rows, counts of `outbox`/jobs, `events`, `notifications`, `integration_calls`, `workflow_runs` are all unchanged, `row_history` has N rows.

**API (dedicated controller `modules/migration/`, Lane L1 owns):**
- `POST /v1/migration/batches` `{ key, kind: 'rows'|'runs', tableId|workflowId, source }` opens (idempotent on `key`) and returns a batch id.
- `POST /v1/migration/batches/:id/rows` upsert up to 1,000 rows (`id` **required** (section 3 item 10), `values`), atomic per call.
- `POST /v1/migration/batches/:id/close` seals it and writes the closing audit entry with final counts.
Reports and rollups: suppressed events can leave derived data stale. The close response lists affected tables, and the runbook step is the existing recompute/backfill (to be verified when built). Every write call also writes (or updates in the same tx) the per-batch audit entry, so "an audit entry per batch" holds even if the client never closes it.

**Default off:** no workspace has an open `migration_windows` row until an owner opens one. Existing workspaces and all tests are unaffected.

## 5. CE-M2 design: adopt a run at a state

**Why not `RunMove.applyMove`.** Its hooks enqueue outbox events (order 20) and cancel/schedule timers; a start would also run start checks and enter-emitters. Adoption therefore has its own path that creates the run row directly and runs **only** the timers-schedule step, under the same token/gates as M1.

**Item:** `{ tableId, rowId, workflowId, stateKey, startedAt, context?, versionNo? }` (workflow bound to the table, one status column per workflow as today).

**Effects of adopting one run (single transaction, batch-atomic):**
1. Validate everything first and fail the batch with a per-item error list if anything is off (unknown state key, state not in the pinned version, row missing, wrong table, `startedAt` in the future). Nothing is partially written.
2. Resolve the version: the published version unless `versionNo` is given (an unpublished one is refused).
3. Adoption is limited to **rows written in a migration batch** (whose `row_history` is all origin `migration`); a user-created row, or one that has any prior run (completed, cancelled, failed), is refused. Insert `workflow_runs` (`status` from the state kind: `running`; a `final` state gives `completed` with `completed_at = startedAt`; `error` states are refused as adoption targets), `started_at = startedAt`, `started_by` = the reserved system user, `started_by_roles = []`, `status_column_id` = the workflow's bound status column, `lock_version = 1`, depth 0, `root_run_id = id`.
4. Write the row's status column to the state, through `RowWriter.write` with origin `migration` and the adoption token (this is the only place a non-`workflow` origin may set a status column; `validateValues` gains exactly this exception, tied to the token and to the adopted run id).
5. Insert the `run_history` rows: **one** `kind = 'migrated'` entry for the adoption itself (`from_state_id = null`, `to_state_id = state`, `actor_kind = 'system'`, `actor_id` = reserved system user, `note` = batch id) **plus N** entries for the mapped prior actors of step 6 (`kind = 'migrated'`, `transition_key` = the mapped key, `actor_kind = 'user'`, `actor_id` = that user). So 1+N rows per adopted run. `run_history_kind_check` gains `'migrated'` (baseline edit, see Q6).
6. **Four-eyes and approvals.** Adoption must not weaken them. The four-eyes check (`workflow-access.service.ts`) looks at the latest `run_history` row with the `notActorOf` transition key anywhere in the run, so it also bites downstream of the adoption state. Scenario: A -approve1-> B -review-> C -approve2 (`fourEyes.notActorOf: approve1`); adopt at B with no history, and whoever did approve1 in the old system can do approve2 at C. Rule: for every `fourEyes.notActorOf` key K in the pinned version whose transition K can have happened before the adoption state (K's target state can reach the adoption state, the state itself included; a transition with no `from` leaves from any state), the item must carry a mapped prior actor `priorActors: [{transitionKey: K, userId}]`; otherwise the item is refused (`prior_actor_required`). Each `userId` must be an active workspace member (never the reserved system user); each is written as a `migrated` history entry with `transition_key = K` and `actor_kind = 'user'` (step 5). Keys that cannot have happened before the target state need nothing and are refused if given (`prior_actor_not_applicable`); a key no transition uses in `fourEyes.notActorOf` is refused (`prior_actor_unknown_key`), and a key may appear once (`prior_actor_duplicate`). The reserved system user can never satisfy or be the second actor.
7. **Assignments.** `requireAssignee` gates transitions (it does not assign on entry). If any outgoing transition of the target state has `requireAssignee`, the item must carry `assignees` who are active workspace members, written to `row_assignees` in the same transaction; otherwise the item is refused, since the adopted run would be stuck.
8. Schedule that state's timers by the policy below. No events, no outbox, no enter-emitters, no start checks, no `notifyRun` (realtime) for the import; later normal moves behave normally.

**After adoption the run is an ordinary run.** Available transitions, assignments, timers firing and all effects of **later** moves are the engine's normal behaviour. That is intended: the cut-over is when automation takes over. (This is also the main operational risk, see Q4.)

**Timer policy (OC2, DECIDED by the owner).** Adopted-run timers keep the original clock: `due_at = max(now, original_start + after)`; for business-hours timers, `addBusinessMinutes(original_start, after, ...)` then `max(now, .)`. This is the default. It stays a parameter (`timerPolicy`: `from_original_start` default, `from_adoption` = `now + after` as a normal entry) so a different policy needs no code change, but no further decision is open. Timers already overdue at adoption get `due_at = now`, so their escalations fire right after cut-over; that is intended.
`TimersService.schedule` gains an optional `{ from?: Date }` argument; with no argument its behaviour is byte-for-byte today's.
`stateEnteredAt` is the time the current state was entered. The importer should **always send it when known**: it defaults to `startedAt`, which for a run long in its state makes timers fire early. Q3 is closed (yes).

**Idempotency on (table, row).** A table `migration_adoptions (workspace_id, workflow_id, table_id, row_id, run_id, batch_id)` with PK `(workspace_id, workflow_id, table_id, row_id)`. Re-adopting the same row returns the existing run and writes nothing; if the requested state differs it is reported as `adoption_conflict` (never overwritten). If a **non-adopted** live run already exists for that row and workflow, the item is refused (`409`). Adopted runs are never deleted by the importer; a correction goes through a normal cancel.

## 6. CE-M4 interactions (spec'd here, built after M1)

- In import mode only, `RowWriter.write` accepts a caller-supplied UUID `id` for inserts (today it accepts one for any origin; M4 restricts the *legacy-id columns* and the upsert semantic, not the id). `legacy_source` / `legacy_id` system columns are writable only with the token; unique index `(legacy_source, legacy_id)`.
- Upsert is `ON CONFLICT (id)`: same id, same values gives "unchanged" (no version bump, as `changedCellsOnly` already does); different values update with a `row_history` row. A conflict on the legacy unique index with a different id is refused, not merged.
- `uuidv5(namespace, name)` helper in `packages/core`, namespaces fixed in code, no secrets.

## 7. Tests (failing first)

M1: N rows imported, zero outbox/jobs/events/notification/integration_call/run rows; `row_history` = N with origin `migration`, batch id and the reserved system user as actor; non-migration actor refused at the guard and at `RowWriter` (token missing, wrong workspace, token with other origin, expired or closed window); an admin/`manage_workspace` role cannot open the window through the general PATCH (`settings.migration` stripped or refused) and only the owner endpoint can; only the owner can mint a `migration:write` key, mixed scopes refused, a second active key refused; an internal token is refused; one audit entry per batch with counts, key id, no values; a failed batch leaves no audit entry and no rows; replay of the batch key writes nothing; a retry after a lost response creates no duplicates and a row without `id` is refused; update of a non-migrated row, or of a migrated row later changed by a user, refused per item (`user_modified`); key revoked or window closed mid-batch fails the next call; concurrent batches on one table; cross-workspace RLS on `migration_windows`/`migration_batches`/`migration_adoptions`; `setArchived` never accepts origin `migration`; batch cap; architecture test for forbidden imports; request schemas reject an `origin` field; default off.
M2: adopted run shows the right state and available transitions; timers due per policy (both, business-hours case, past start gives `now`, `stateEnteredAt` honoured); no events/emitters/start checks/outbox/notify; one `migrated` adoption row plus one entry per mapped prior actor (1+N), with `transition_key` and `actor_kind=user`; idempotent on (table,row); conflicting state reported; adopting a user-created row, a row with a completed/cancelled run, or one with a live non-adopted run is refused; four-eyes still holds after adoption, including the downstream case (A->B->C with approve2 notActorOf approve1, adopt at B: refused without `priorActors`; with it the approve1 actor cannot do approve2; non-member and reserved user refused as prior actor); missing assignees refused when an outgoing transition has `requireAssignee`; unknown state, future `startedAt`, error state, unpublished version refused with nothing written; normal start/transition unchanged.

## 8. Open questions for the reviewer / owner

- **Q1** (closed) principal model: see section 3, the migration key and the reserved system user.
- **Q2 block checks and calc.** Recommended: calculated columns computed; `block` row checks **enforced** (bad data is refused and reported in the batch result, the dry run finds them first). Alternative: record as issues only, as `recompute` does. Needs a call.
- **Q3** (closed) `stateEnteredAt` is in, see section 5.
- **Q4 overdue burst.** Overdue escalation right after cut-over is decided (OC2), but a large load fires many timers at once. Recommend an optional `staggerSeconds` (spreads overdue timers) and documenting that adoption should precede enabling automation; not built unless approved.
- **Q5** (closed) OC2 decided, see section 5.
- **Q6** (closed) Schema changes edit `db/migrations/0001_baseline.sql` directly (project rule), no new migration: `run_history_kind_check` gains `'migrated'`, `row_history_origin_check` gains `'migration'`, `row_history.migration_batch_id`, tables `migration_windows`, `migration_batches`, `migration_adoptions`, each with tenant-wall RLS like other `public.*` tables.

## 9a. Members writer

The fifth kind of batch, `members`, writes workspace members from phones (no table, like `ledger`). `migration_member_ids` keys each person by
the caller's opaque key; `#gate` sets the transaction-local `wb.migration_key` for the function that makes a user, so the function can tell a migration call from any other (it applies its own further gates).
The first-pass and second-pass writers follow in later parts of the same plan.

## 9. Rollout and docs

M1 first (others rebase onto its import-origin flag: L3 fan-out and L6 CSV import read it), then M4, then M2. Each adds `docs/reference/features/engine.md` / `rows.md` sections, additive `packages/types` changes in the PR that first uses them, and no real credentials anywhere.
