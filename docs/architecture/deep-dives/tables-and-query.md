# Tables and query

Code is the source of truth; details per feature are in `docs/reference/features/tables.md`, `docs/reference/features/rows.md` and `docs/reference/features/query.md`.

Each builder table is a real Postgres table, not rows in a generic store ([the architecture decisions](../decisions/README.md)). Why: native types, indexes and constraints, and query plans the planner understands at a million rows. The cost is that schema changes are real DDL, which the service has to orchestrate safely.

## Physical model

Physical names are readable and read from stored metadata, never recomputed from an id: schema `data_<workspace key>` (`workspaces.key`), table = the table key, column = the column key, a deleted column `d_<column hex>`; sequences, indexes, constraints and triggers stay id-based (`s_<hex>`, `ix_<hex>_*`, `uq_<hex>`, `wb_shadow_<hex>`). Keys pass `assertPhysicalKey` (pattern, fixed columns, reserved SQL words, generated prefixes, `constructor`) in `apps/server/src/modules/tables/ddl/physical.ts`, which also asserts `^[a-z0-9_]{1,63}$` on every identifier. Every statement that names a data table goes through `tableRef(meta)` and asserts `data_tables.schema_version` (`private.assert_schema_version`); on a mismatch the server reloads the metadata and retries once, then returns `409 schema_changed`. See readable physical names (internal). `ddl-builder.ts` is pure SQL generation with quoted identifiers and parameterised values. Per-type facts (physical type, filter operators, sort, search) come from the `COLUMN_TYPES` descriptors in `packages/types`, so adding a type is a descriptor change, not a code branch.

## DDL orchestration

`DbService.withDdl` (`apps/server/src/db/db.service.ts`) runs metadata and DDL in one transaction as `wb_ddl`, on the session-mode `DdlPool`, with `lock_timeout` 3 s, `statement_timeout` 30 s and a per-table advisory lock. Lock timeouts retry with jittered backoff, then 503 `ddl_lock_timeout`. `RowWriter` takes the same lock shared, so writes proceed together but never overlap a schema change. Every DDL writes an audit entry in the same transaction (`ddl-audit.ts`).

Operations that would block on a large table go online:

- Add column or unique on a table with rows: metadata commits with `index_status = 'pending'` and a `build_index` job on `wb_maintenance` runs `CREATE INDEX CONCURRENTLY` (`ddl/index-builder.ts`). Until ready, `RowWriter` pre-checks uniqueness itself.
- Type change: in place up to `LIMITS.typeChangeWarnRows` (100,000 rows). Above that, a shadow column and trigger are filled by a keyset-paged backfill job, indexed, then swapped. `SwapGuard` (`ddl/swap-guard.ts`) allows one swap per workspace, and the router sends reads to the primary during it ([platform-service.md](platform-service.md)).
- Deleting a column is soft, with a later purge job.

Measured on 1,000,000 rows under load (`docs/operations/perf/ddl-online-1m.md`): the DDL ran 302.3 s, the swap transaction window was 717 ms, and requests inside the swap peaked at 878 ms against a 3,500 ms bar. The bar for requests outside the swap was missed: 9 of 13,342 exceeded 500 ms (max 765 ms).

## RowWriter: the one write path

`apps/server/src/modules/rows/row-writer.ts` is used by the UI, API, workflows, Inflow and import (origin recorded per write). Order of work: lock and reload table metadata; archived-table and `schema_changed` checks; insert-or-update decision (`FOR UPDATE`, `expectedVersion` gives `version_conflict`); `validateValues`; access via the `ROW_ACCESS` port (action, row scope, column levels, state locks); drop no-op cells; unique pre-check and a savepoint write with pg-error mapping; an after-write scope check (WITH CHECK semantics); `ROW_CREATE_HOOK`; events.

Invariants that must hold even for a buggy caller live in database triggers: version bump, `search_text`, `row_history`, and `created_by`/`updated_by` from `wb.actor`. Bulk operations lock rows in sorted order to avoid deadlocks. Events are enqueued on `wb_events` in the same transaction (outbox); the realtime `row_changed` ping is sent after commit and is best-effort.

Ports (`RUN_SUMMARY`, `AVAILABLE_TRANSITIONS`, `ROW_CREATE_HOOK`) keep `rows` from reading engine tables; `no-run-reads.spec.ts` enforces it.

## Query builder

Statement builders in `apps/server/src/modules/rows/query/compile.ts` are pure: they emit positional SQL and parameters, and only identifiers from `TableMeta` and integer limits appear in the text. The service, the perf EXPLAIN script and the 1M plan test all run the same text, so what is measured is what ships. `no-type-switch.spec.ts` forbids branching on type names.

- Filters are base64url JSON in `?filters=` (max 50 clauses, ANDed); sort is `?sort=key:dir`, or a comma list of up to 3 keys (`?sort=a:asc,b:desc`).
- **Analytics Part 1 (built, PR #114, branch `v3-an-views`):** a filter list is an AND of clauses and OR-groups (`{any: [...]}`, depth 2, 2-20 members, at most 10 groups, 50 clauses counting members), and a sort is 1-3 keys with a compound keyset cursor. Both travel through saved views, user state, facets, group counts and the CSV export; a view stores a one-key sort in the old form and only a longer list as an array, so old readers keep working. Why: "city is Pune or hub is H-12" and "by stage, then due date" were impossible, and ops leads need them before reports. Spec the internal design notes (section 4), plan the internal design notes, reference `docs/reference/features/query.md`. **Planned, not built:** the opt-in compound sort index ("Speed up this sort", Task 8; until then a multi-key sort is correct but may scan), and Part 2 (materialised reports, time-in-state, report grants, builder designer, ops report page) with its phase 2 (time-in-value history); Part 3 (BI login) is deferred.
- Keyset pagination on `(column, id)`, nulls last, with a per-column `(c, id)` btree serving both directions. Default sort is `row_no desc`; a compound sort ends in `row_no` or `id`. Cursors are validated (`invalid_cursor`, 400).
- `total` is a planner estimate above `LIMITS.exactCountMax` (100,000), flagged `totalIsEstimate`; below it a bounded exact count with a timeout fallback to the estimate.
- Facets exclude the column's own filter; group counts include it. A timeout returns `{values: [], partial: true}`.
- Search uses the trigram `search_text` column only when every searchable column is visible; otherwise a per-column match over visible columns, so hidden cells never leak.
- Hidden columns are absent from rows, filters, sort, search, facets and export; a missing key in the access map counts as hidden (fail closed). Row scope is ANDed into every statement.
- Five heavy reads may use a replica (`read-route.ts`); authorization reads stay on the primary.

## 1M-row design and what is measured

Everything above is designed so each page, sort and indexed filter is an index scan. `docs/operations/perf/explain-1m.md` (about 1,000,000 rows, PostgreSQL 17.6, run as `wb_app` under RLS, 1,500 ms statement timeout) reports that its check FAILS. Measured DB times: default page 4.4 ms, sort by amount 4.0 ms, sort by due date 2.0 ms, customer `in` 11.9 ms, price `>` 11.1 ms, due-date range 14.3 ms. Measured failures: amount range 992.3 ms (sequential scan), owner facet 947.8 ms, stage-and-amount facet 906.8 ms, total count 668.8 ms, stage-and-amount filter 486.3 ms, day filter 1,159.1 ms, and name/email/notes text filters and a search hit the statement timeout. Numbers quoted in `docs/reference/features/query.md` differ from this file; the committed perf file is authoritative.

## LEAKPROOF and per-workspace roles

Why numeric, text-pattern and array filters are slow at scale: for `wb_app` the RLS qual is a security barrier, so a user predicate becomes an index condition only if all its operators are LEAKPROOF. Equality and ordering on dates, timestamps, uuid, bigint, float8 and text qualify; `numeric_*`, `ilike` and array overlap/contains do not.

Decision (the internal decision log): do not mark built-in operators LEAKPROOF. It weakens the wall, cannot be carried by migrations, and is impossible on a managed Postgres where the app has no superuser. The fix is per-workspace database roles, queued after Track X (the internal decision log). Until then the demo stays around 500k rows per large table. The blocked perf cases are `test.failing` tagged `RLS-LEAKPROOF`; `WB_PERF_STRICT=1` runs them as ordinary tests. The RLS policy keeps `(select private.is_member(...))` as an initplan; removing the wrapper was measured about 40 times slower (`docs/reference/features/query.md`).
