<!-- @feature reports -->
# Reports

Feature tag: `reports`.
Spec: the design spec.
Plan: the track plan.

## Purpose

A report is a saved, workspace-scoped definition (a source table or state-time source, dimensions, measures, joins)
that the platform builds into a materialised table and serves through a wrapper view. It answers "how many / how
much, grouped by" questions without running them against the live row tables each time. Reports are behind a
workspace flag (`settings.reports.enabled`) and are **implemented**: definitions, the compiler, review SQL, build,
refresh, schedule, access and the row/export routes are in the server. The richer
views the spec calls Part 1 (multi-sort, OR-groups) are not part of the reports module; they are described in
`docs/reference/features/query.md`.

## Behaviour

### Definition

A report has a key (2-40 characters, lower-case words joined by `_`, never containing `__`), a name, a status and a JSON definition validated by
the schemas in `packages/types/src/reports.ts` and `apps/server/src/modules/reports/definition.ts`: a source, up to
8 dimensions, up to 20 measures, up to 5 joins of at most 3 hops, and a `windowDays` of 1 to 400. Alias keys `source`
and `state` are reserved. A definition is saved with optimistic locking (`lockVersion`): a stale save is a conflict.

A date or datetime dimension can have a `bucket`: `day`, `week` (from Monday), `month`, `quarter` or `year`. Buckets are calendar
periods in India time (a year starts on 1 January, not 1 April) and the value is the first day of the period.

A filter (the report's own or a measure's `where`) is checked when the definition is saved, by the same rule the build uses: an
operator or a value the column's type does not take is a problem `invalid_filter` with its path (`filters.0.value`), so a deploy
refuses it too, and `wb lint` reports it before the deploy. Relative dates are in [query.md](query.md#relative-dates-and-tz);
"due before today" is `{column: due_date, op: lt, value: {relative: today}}`.

### Lifecycle

The status is one of `draft`, `building`, `ready`, `failed`, `broken` and `stale_definition`. A report is `draft` on create and `ready` once a build has swapped its data in; it goes to `failed` when a report that never built fails its
first build (a report that already has live data stays `ready` when a later build fails). Delete drops the generated
objects first, then soft-deletes the row.

### Visibility and the flag

Listing and creating work while the workspace setting `settings.reports.enabled` is off; every other route answers
`not_found` until it is on. A report of another workspace, or one that reads a table the caller cannot view, is also
`not_found` (the tenant wall and the table permissions apply to the source, not only to the report).

### The review SQL

`GET /v1/reports/:id/sql` returns the SQL the compiler would run for the saved definition, so a designer can read it
before building.

### Building

`POST /v1/reports/:id/build` plans the query with `EXPLAIN` and refuses above the row cap, then inserts a
`report_refreshes` row (one active refresh per report, enforced by a partial unique index) and enqueues the
`build_report` job, answering 202 with the refresh id. The job runs as `wb_maintenance` in three phases (prepare,
perform, finish): it creates `r_<key>__n` with no data, populates and analyses it on the dedicated report pool under the
workspace report lock, then swaps it in within one DDL transaction: the wrapper view `r_<key>__v` is (re)created, and
`live_definition`, `live_hash` and `status = 'ready'` are written, after re-checking under the row lock that the report
was neither deleted nor cancelled. A busy workspace lock retries after 30 seconds. A failed build stores a fixed
code and message on the refresh row, never raw database text.

### Rollups, drill-down and the diff report

`GET /v1/reports/:id/rows` and `/export` take `groupBy`, a comma list of up to eight dimension keys (a report's dimension limit; the cost guard is the 10,000-group cap below, so a grouping over every dimension of a very large build can still be refused with `rollup_too_many_groups`). The reader rolls the
**built rows** up in SQL over the same tenant-walled view (`r_<key>__v`), after the same access check as a plain read, so
a hidden column or a row scope refuses a rollup exactly as it refuses the rows (`hidden_column`,
`report_scope_unsupported`); a rollup never reads anything the plain read would not.

### Row-scoped readers

A reader whose role has a `view` row scope on the source table reads the report limited to the groups the scope allows, when
the scope can be decided from the report's **scope dimensions** (a dimension with `scope: true`, current, not bucketed): every
`row.<column>` in the scope must be the `ref` of such a dimension. The scope is bound to the reader (`actor.*`), compiled over the
dimension columns and ANDed into every read (rows, drill-down cell, rollups, CSV and each re-authorisation between export chunks),
after any filter, cell or cursor, so those can only narrow. Roles are OR-ed as in row reads. A rollup total counts only scoped
groups. A null dimension value follows the scope's operator (`==` never matches null), so such a group is not shown.
Anything the dimensions cannot decide stays refused with `403 report_scope_unsupported` and `details.missing` (`table.path`): an
unmarked dimension, `row.id`, `created_by`, `assignees`, status, link paths, a scope on a joined table, an uncovered role in a
union. Compare (`/diff`) is refused for a scoped reader. The Access tab and `my-reports` use the same decision. Design:
`docs/architecture/design/sp-cb-11-row-scoped-reports.md`.

| Measure | Rollup |
| --- | --- |
| `count`, `sum` | added (`sum`); an empty total is 0 |
| `min`, `max` | `min` / `max` of the groups |
| `avg` | `Σ sum / Σ count` from the helper columns the build keeps (`<key>__s`, `<key>__n`) |
| `percent` (ratio) | `100 · Σ numerator / Σ denominator` over the rolled-up numerator and denominator |
| `percent` (share) | `100 · Σ matching / Σ rows` from the helper columns `<key>__c` and `__n` |
| `distinct` | not additive: the value is `null` and the column says `rollupable: false` |

Measures are computed as exact `numeric` and returned as **decimal strings** (`"0.60"`, never a float); the CSV writes
them as they are. The result has `rollup: { groupBy }` and, parallel to `rows`, `drills`.

- `filters` apply to the built rows **before** the grouping, so they may name any dimension, grouped or not. `sort`
  and the cursor work over the rollup's columns (the grouped dimensions and the measures); a sort by an ungrouped
  dimension is `unknown_column`.
- A definition's `display.groupBy` is checked when it is saved: at most 8 keys, each a dimension of the report, none twice. The ops report page sends it as saved; if the server still answers `bad_group_by` (an older saved definition), the page drops it, shows the report at its own grain with a notice, and keeps working.
- `groupBy=` (empty) is the total of the report: one row. A rollup of more than 10,000 groups is `invalid_filter`
  (`rollup_too_many_groups`). The view is grouped once per page: the group count and the page come from the same statement
  (a capped, materialized CTE), and an export checks the cap on its first batch only.
- **Drill-down**: each rollup row has a `cell` token (`drills[i]`); `rows?cell=<token>` returns the built rows of exactly
  that group (`null` matches `NULL` only), so the rows' `count` and `sum` measures add up to the cell. `cell` cannot be
  combined with `groupBy`. It is a base64url JSON object `{dimension: value | null}`.
- `state_time` reports roll up the same way (`state` / `day` dimensions, hours as a `sum` of seconds).
- **What is logged.** Every successful export writes `export.report` (who, when, which report, the counts of rows, filters and sort
  keys, whether it completed; never a value). A refused read or export is logged too. An ordinary view of a report is **not** logged, on
  purpose: a view is a page of numbers already limited to what the reader may see, and an entry per page read would bury the entries
  that matter. The one exception is a reader of small-group-blanked numbers, whose reads write `report.read_overridden`.
- The `export.report` audit entry records `groupBy` as a count of dimensions and `cell: true`; never a value.

**Diff report** (`GET /v1/reports/:id/diff?against=<id>&keys=hub,day&measures=n,km&show=diff|only_a|only_b|changed|all`):
compares two built reports of the workspace, for example an old report and its replacement during a parallel run. Each
side is rolled up to the `keys` (dimensions with the same key, type and bucket in both), then full-joined on the keys
(a NULL key matches a NULL key). Rows are `only_a`, `only_b`, `changed` or `same`; measures (numeric, shared by both,
default: all such) come back as exact strings `{a, b, delta}` with `delta = b − a`. `counts` totals every status.
Both reports need `view` for the caller, with the read checks of both; a build of either that changes mid-read is
`report_not_ready`. A side of more than 10,000 keys is refused. It is paged with a cursor (`limit` 1-500) that is bound to
`against`, `keys`, `measures` and `show` (another combination is `invalid_cursor`). The route has the export rate limit, per caller.
A drill-down `cell` value that does not fit its dimension type (a bad date, a string for a boolean) is `invalid_filter`.

In the ops app the report page has a **Table / Pivot** switch. The pivot is rows by one dimension and columns by another
with one measure in the cells (a rollup of `row,col`); counts and sums show exact row and column totals, a click on a cell
opens the rows behind it. The **Compare** view next to them diffs this report against another built report the reader can open: choose the report,
the status filter (everything that differs, changed, only in one, all) and up to three key dimensions; counts per status, then
a table with this / other / change per shared measure (exact decimals; the status is a word, not only a colour; the table
scrolls inside one keyboard-focusable region). A key or measure the two reports do not share is the server's 422, shown in words.

In the builder, the designer's **7. Built report** panel groups the last build by up to three of its dimensions (the same
`rows?groupBy=` as above, exact totals). It shows only for a ready report, and a distinct count is blank (it does not add).
The builder has no two-way pivot and no diff view: those are in the ops app.

### Generated objects and safety

Generated relation names derive from the report key only (`r_<key>__n`, `r_<key>__v`); the keys are validated against
a strict pattern and quoted as identifiers, never taken from free text. Reads of the generated objects go through the
tenant wall like any other data.

### Database-side pieces

`private.enqueue_due_reports` (scheduled refreshes), `private.report_source_changed` (sets `dirty_since` on the reports that read a changed table, skipping locked rows so a writer never waits), `private.report_column_refs` (which report columns a table column feeds) and the `wb_housekeeping`
trim of old refresh rows live in `db/migrations/0001_baseline.sql`.

### Hidden-measure overrides and small-group blanking (k_min)

`PUT /v1/reports/:id/access` accepts `overrides[{measureKey, roleKey, kMin}]` and `GET` returns them. They are validated and
audited (`report.hidden_override`: added, changed, removed). Rules: the measure must exist and use `count`, `sum`, `avg` or `percent` (`validation_failed` otherwise);
`kMin` must be at least the workspace floor (`settings.reports.kMinFloor`, default 5; only an owner or admin changes it, audited `workspace.k_min_floor.changed`), and a new or changed row with a lower value or `null` needs an owner or admin (403 `forbidden`; unchanged rows are not re-checked, so a manager can send an owner-lowered row back). A (measure, role) may appear once, and a ratio percent needs its numerator and denominator overridden for the same role (422 `validation_failed`, `details.problems[].code`). If a request has both problems, the 403 is the answer and hides the 422 list. Omitting `overrides` leaves the stored set unchanged; an array replaces it; an unchanged row keeps its original `created_by`. Each change is audited (`report.hidden_override`; a lowered or `null` value is `report.hidden_override.lowered`) with `reportId`, `measureKey`, `roleKey`, `kMin` and `was`. A measure `where` on a column the report groups by, and a second report whose override for the same role reads the same column (any source, join targets included, whatever the measure keys), are refused (`override_measure_where_dimension`, `override_source_conflict`; the conflict is also checked on every read and fails closed with `hidden_column`). A sibling report over that column with no override is already refused `hidden_column` for the role, since column levels are per table and role. A change to an override (added, changed, or removed) queues a build of that report, and a change of the workspace floor queues one for every built report with an override (by a paged background job, so the change itself returns at once; staggered; the old view serves until the swap; a k reader gets `hidden_column` / `rebuild_required` meanwhile, and `rebuildRequired` is true on the report and in the list, also when only the set of overridden measures changed, or when the last override was removed and the build still carries the blanking). A queued refresh is replaced by the build; a build or refresh running across the change queues the build when it finishes, and a failed build is retried after 1, 4 and 16 minutes. A no-dimension report over zero rows stays blanked (0 is below k). A report-level `atTimeOf` column is never covered by an override. While a report has overrides, only the workspace owner or admin, or someone who can read every column the report uses, may change its definition (403 `forbidden`, `details.reason: definition_changed_overridden` otherwise); each allowed change is audited `report.definition_changed_overridden`.

**Reading.** A reader whose role holds an override for every measure that reads a hidden column reads those aggregates instead of
getting 422 `hidden_column`, with small groups blanked (design note `docs/architecture/design/ce-l4-kmin.md`). A report with a blanking override is
built with the hidden `__ns` (distinct source records per group), `__blank` and `__kb` (the k the build used); `k` is the larger of
the workspace floor and every override's k, one pattern for every k reader. On each read the overrides are re-checked against the
definition actually read and any doubt leaves the reader with `hidden_column`: the measure is gone, its aggregate is no longer
`count`/`sum`/`avg`/`percent`, a dimension, filter or join reads the hidden column, the measure also reads a masked column, its
`where` uses a grouped column, or another report on the source overrides the same measure and role. The same happens (`details.reason: rebuild_required`)
when the view lacks the k_min columns or was built at another k than the one in force, until the report is rebuilt after an override or floor change. A
group is blanked, **every measure of it**, when it has fewer than k distinct records, or fewer than k contribute to an overridden measure (its `where`, a non-null value);
`__ns < k` is recomputed on each read at the current k. `ReportRowsResult.suppressed` is parallel to `rows` and lists the blanked measure keys of each row (only for such a reader;
owner/admin and unaffected roles see no change). A k reader's view is fixed (422 `k_min_fixed_view`): no regrouping (a `groupBy` equal to the built dimensions, as the ops viewer sends for a saved pivot, is the saved view and passes), filters, a `cell` that does not name every built dimension (`details.reason: cell_partial`), or `/diff` (`details.reason: diff`), and the saved pivot must be the built grain. A `cell` naming every built dimension opens that one built group: a group below k (or flagged by the build) answers 422 `cell_too_small` (`details.kMin`) with no row, and an open group returns its row; `/export` with such a `cell` is refused the same way, and every `cell_too_small` refusal is audited with counts only (`report.read_overridden`, `refused: true`, `blankedRows`, no value). A page cursor of a k reader is pinned to the build it came from (the cursor carries a digest of the build, not the raw definition hash; `report_rebuilt`, 409, after any rebuild or refresh: start again from the first page); so is every `/diff` cursor, for all readers (a `/diff` between two builds of one report is not built: the previous build is not kept). Sorting uses the blanked
values, exports (no-store) leave blanked cells empty, and a read or export is audited with counts only (`report.read_overridden`, `export.report` with `k`, `blankedRows`).
Not yet: complementary suppression for pivot totals (a k reader gets no totals, so the stored pattern is the primary small-cell blanking), the definition-edit guard, the Access-tab UI and "(too few)" in the viewer.

**In the apps.** *Builder, panel "8. Access"*: each role with the View grant has a "Small groups for <role>" section listing the measures an override can
cover (count, sum, avg and percent). Ticking a measure saves the override at the workspace floor (`settings.reports.kMinFloor`, default 5; the panel never sends `null`, which means
"no blanking" and is for an owner or admin only); k is a whole number from 2 to 100, empty = the floor, and a value below the floor is saved only by an owner or admin
(the server answers 403 `override_floor`, shown in words, as are the other override problem codes). A ratio percent also sets its numerator and denominator for the
role (the server needs the pair). Every change is a full `PUT .../access` with the current grants and the new override set. While `rebuildRequired` is true a
notice says that readers it applies to cannot open the report until the queued build finishes. *Ops viewer*: a blanked cell shows the words "(too few)"
(announced as text, not an empty cell); a pivot or drill-down refused with `k_min_fixed_view` or `cell_too_small` says so, and the report page offers "Reset view"
when a saved view fails with `k_min_fixed_view`.

## Data model

- `reports`: workspace, id, key, name, description, the draft `definition`, `live_definition` and `live_hash` of the data
  currently served, `source_table_ids`, status, the schedule fields (`schedule_cron`, `next_refresh_at`,
  `refresh_on_change`, `debounce_seconds`, `dirty_since`), refresh bookkeeping (`last_refresh_at`, `last_refresh_rows`,
  `last_refresh_ms`, `failures_in_row`), `lock_version`, `created_by`, timestamps and soft-delete.
- `report_refreshes`: one row per build or refresh: trigger, status (queued, running, ...), `requested_by`, start and
  finish times, rows, milliseconds and a fixed `error` object; at most one active row per report.
- Zod types and `REPORT_LIMITS` are in `packages/types/src/reports.ts`; Kysely types in
  `apps/server/src/db/schema.generated.ts`.

## API

The routes that design a report need the `manage_reports` permission; `rows`, `diff` and `export` need the reader's own access to the
report. Every change is written to the audit log (`report.create`, `report.update`, `report.build`, `report.schedule`,
`report.access`, `report.delete`), and so is every export (`export.report`). A request refused for lack of permission is written as
`denied.<action>` (`denied.report.read`, `denied.report.export`). A successful read is not logged (see *What is logged* above).

| Route | Behaviour |
| --- | --- |
| `GET /v1/workspaces/:ws/reports?q=&status=` | list, searchable and filterable by status |
| `POST /v1/workspaces/:ws/reports` | create a draft (201) |
| `GET /v1/reports/:id` | one report with its definition; `lastRefresh` is `{at, rows, ms}` or null, and `lastRefreshAt` is the same instant as `lastRefresh.at` (an ISO string, or null when there is no refresh), the field name the list (`GET /v1/workspaces/:ws/reports`) uses |
| `PUT /v1/reports/:id/definition` | save the definition (optimistic `lockVersion`) |
| `GET /v1/reports/:id/sql` | the review SQL |
| `POST /v1/reports/:id/build` | start a build (202, `{refreshId}`) |
| `PUT /v1/reports/:id/schedule` | set the refresh schedule |
| `POST /v1/reports/:id/refresh` | start a manual refresh |
| `GET /v1/reports/:id/refreshes` | refresh history (an array) |
| `GET /v1/reports/:id/rows` | read rows of the built report; `groupBy` rolls them up, `cell` drills down (see Rollups) |
| `GET /v1/reports/:id/export` | export the built report (CSV); takes the same `groupBy`, `cell`, `filters` and `sort` |
| `GET /v1/reports/:id/diff?against=&keys=` | compare two built reports by key (see Diff report) |
| `GET`, `PUT /v1/reports/:id/access` | read and set who can read the report |
| `GET /v1/workspaces/:ws/my-reports` | reports the caller can read |
| `DELETE /v1/reports/:id` | drop the generated objects and soft-delete (204) |

The builder client also calls `preview` and `facets/:dimension` under `/v1/reports/:id`; the server does not serve those two.

## Modules and components

| Path | Role |
| --- | --- |
| `apps/server/src/modules/reports/reports.controller.ts` | the routes above |
| `apps/server/src/modules/reports/reports.service.ts` | CRUD, flag and permission checks, quota |
| `apps/server/src/modules/reports/definition.ts` | definition validation against the catalog |
| `apps/server/src/modules/reports/compiler/report-compiler.ts` | the pure SQL compiler (`ReportCompiler`) |
| `apps/server/src/modules/reports/report-rollup.ts`, `report-diff.ts` | rollup SQL, and the diff report |
| `apps/server/src/modules/reports/report-sql.ts` | SQL text helpers for the generated objects |
| `apps/server/src/modules/reports/report-builder.ts` | the three build phases and the swap |
| `apps/server/src/modules/reports/report-pool.ts` | the small dedicated connection pool for builds |
| `apps/server/src/modules/reports/build.consumer.ts` | the `build_report` and `refresh_report` job consumers |
| `apps/builder/src/app/w/[ws]/reports/page.tsx`, `apps/builder/src/app/w/[ws]/reports/[report]/page.tsx` | builder list and editor pages |
| `apps/builder/src/components/reports/`, `apps/builder/src/lib/reports-api.ts` | builder panels and API client |
| `apps/ops/src/app/[ws]/reports/[report]/page.tsx`, `apps/ops/src/components/reports/` | ops report page and components |

## Limits

From `REPORT_LIMITS` in `packages/types/src/reports.ts`:

- 50 reports per workspace (the 51st create is `quota_exceeded`).
- Keys 2-40 characters; 8 dimensions, 20 measures, 5 joins, 3 hops; `windowDays` 1-400.
- At most 5,000,000 rows (the planner's estimate, checked at build); at most 3 extra indexes.
- A build has a 600 s statement timeout and a 660 s job deadline; the report pool holds 2 connections; one active refresh
  per workspace.
- A schedule's minimum interval is 15 minutes; manual refresh is limited to 1 per report per minute and 20 per workspace
  per hour; the debounce after a source change is 60 to 3600 seconds (default 300).

### Status

Implemented, behind `settings.reports.enabled`; frozen pending the vehicle report decision.

`report_scope_unsupported` and `report_not_ready` are raised by the read-access check (`report-access.ts`).

## Errors

Every non-2xx response is the usual error envelope. Codes this module raises:

| Code | When |
| --- | --- |
| `not_found` | the flag is off, or the report (or a source table the caller cannot view) is not visible |
| `duplicate_key` | the key is already used in the workspace |
| `invalid_key` | the key does not match the key pattern |
| `invalid_definition` | the definition fails validation; the details list the problems (unknown table, hidden column, ...) |
| `quota_exceeded` | 50 reports in the workspace |
| `conflict` | a stale `lockVersion` on save, or the report is being built or refreshed |
| `report_too_large` | the planner's estimate is above 5,000,000 rows |
| `missing_permission` | the caller lacks the manage_reports permission |

A failed build is not an HTTP error: the refresh row records a fixed code and message for a statement timeout, a lock
timeout, the build deadline, or a generic build failure.

## Transaction-composable helpers

For callers that own the transaction (the workspace config apply), `ReportsService` and `ReportAccessService` have helpers that run inside the caller's
`withDdl` (or `withTenant`) transaction and change nothing outside it. The public methods are the route's permission check plus the transaction plus the
helper, so their behaviour, errors and audit rows are unchanged.

| Helper | Public method | Returns | Permission its public path needs |
| --- | --- | --- | --- |
| `ReportsService.createInTx(tx, ctx, req)` | `create` | `{ report, post }` | `manage_reports` (route) |
| `ReportsService.putInTx(tx, ctx, id, req)` | `put` | `{ save, post }` | `manage_reports` (route) |
| `ReportsService.putScheduleInTx(tx, ctx, id, req)` | `putSchedule` | `{ report, post }` | `manage_reports` (route) |
| `ReportsService.deleteInTx(tx, ctx, id)` | `delete` | `{ post }` | `manage_reports` (route) |
| `ReportAccessService.putInTx(tx, ctx, id, req)` | `put` | `{ post }` | `manage_reports` (route) and `manage_access` (checked by `put`) |

- **No permission check in the helpers.** The caller must have checked the permission in the last column, or be a config apply (its gate has checked the apply permission, and a key apply never grants). The reports flag (404), the lock version (409), viewability and the small-group override guard still apply.
- **Lock order: parent before child, objects sorted by key.** Every helper that has a report id (`putInTx`, `putScheduleInTx`, `deleteInTx`, `ReportAccessService.putInTx`) takes the report's DDL advisory lock `report:<id>` FIRST (the key the build swap and the public `delete` use, re-entrant when the caller's `withDdl` was keyed by it), then the `reports` row (`for update`), and only then reads the definition, the overrides or the grants; the schedule and `report_access` rows are written under it. Taking the advisory lock first makes any sequence of these helpers in one transaction (a save, then a delete) safe against a build swap, which takes advisory lock then row. `createInTx` has no id yet: it takes the workspace's reports advisory lock (the count and insert serialiser) first. No report helper locks a table, module or workflow row under the report row.
- **Global order.** Reports come last in the order shared with the access helpers: `data_tables` → `modules` → `workflow_versions` → `workflows` → `transitions` → `reports` (advisory `report:<id>`, then the row), because a table purge holds `data_tables` and then the reports it breaks. A caller composing a report helper with table or workflow changes calls those first. See [access.md](access.md) "Transaction-composable helpers" and `reports/report-lock.ts`.
- **Lock before the 404.** The advisory lock and the row lock are taken before the flag and viewability checks, so a refused request (404, 409, 422) may wait out a concurrent build swap or save before it is refused. The refusals themselves are unchanged.
- **Post-commit work.** Today none is owed: a create, save or schedule queues no build (a build is `build`, which enqueues its `build_report` job in its own transaction), and `ReportAccessService.putInTx` queues override rebuilds on the job queue inside the same transaction, so they commit or roll back with it. `post` is therefore empty; it exists so callers treat every helper alike and run `runPostCommit(post)` only after their own commit.
- `deleteInTx` switches roles itself (`wb_app` for the catalogue rows, `wb_ddl` for the drops and the audit), so it runs from either base role.

## Extension points

- New limits belong in `REPORT_LIMITS`, so the server, the builder and this page read one source.

## Tests

- Unit: `apps/server/src/modules/reports/definition.spec.ts`, `report-sql.spec.ts`, `report-pool.spec.ts` and
  `packages/types/src/reports.test.ts`.
- Integration: `apps/server/test/integration/reports_crud.int-spec.ts`, `reports_build.int-spec.ts`,
  `reports_pool.int-spec.ts` and `reports_rollup.int-spec.ts` (rollups against SQL oracles, drill-down sums, CSV, access, diff).
- Rollup unit: `apps/server/src/modules/reports/report-rollup.spec.ts`; pivot: `packages/core/src/reports/pivot.test.ts`.
- Contract: `apps/server/test/contract/reports.contract-spec.ts`.
- Helpers: `apps/server/src/modules/reports/reports-intx.spec.ts` and `apps/server/test/integration/config_intx_access.int-spec.ts` (commit, rollback, lock-wait and lock-order tests).
