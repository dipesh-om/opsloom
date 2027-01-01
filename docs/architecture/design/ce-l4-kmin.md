# CE-L4: small-group blanking (`k_min`) for hidden-measure overrides (analytics spec §8.4)

Status: design note. Docs only. No build until the coordinator's Opus review and the human's answers to §10.

## 1. Problem

A report measure that reads a column the reader cannot see is refused today (`422 hidden_column`). Spec §8.4 (decision
H 2026-10-03, Q2, option C) allows a per-measure, audited override so a role can read an aggregate over a hidden column. A
group of one row then exposes that row's value. `k_min` blanks such groups.

What exists: the `report_measure_overrides` table (with `k_min int check 2..100`), `REPORT_LIMITS.kMinMin/kMinMax`, the
access PUT schema (`overrides[{measureKey, roleKey, kMin}]`), the hidden `__n` input-row count on every built report, and
`sum(__n)` re-aggregation in rollups. What does not: `report-access.ts` returns `overrides: []` and answers 400
"Hidden-measure overrides are not available yet." when any are sent. **`k_min` only exists attached to an override, so
the build is "override + `k_min`" in one piece.** This note designs both.

## 2. What is suppressed

- Only **measure cells** are suppressed, never dimensions, never row membership.
- A cell is suppressed when all hold: the measure is covered by an override for one of the reader's roles, the override has
  `k_min` set, and the cell's group has `__ns < k_min`.
- **Complement groups are blanked whole too (N3):** a group blanked as the complement of another (§4) has every measure
  blanked, exactly like a group below k.
- **Whole-group blanking (B2).** When any overridden measure is blanked for a group, **every measure of that group is
  blanked** (including plain `count` and measures that read no hidden column). Otherwise an unblanked `count` gives the
  group's n and `avg_total * N - sum(avg_i * n_i)` recovers the blanked value. Dimensions stay visible.
- A suppressed cell is `null` in the API, flagged per measure in the response (§7). The UI shows "(too few)". CSV exports an empty cell.
- **`k` counts distinct subjects, not rows (N2).** `__n` counts input rows (for a time-in-state source, row-day-state slices),
  so one subject with 10 slices would pass k=5 and expose that subject's value. The group size for blanking is the number of
  distinct subjects (the source's entity key, e.g. the record id) in the group, `__ns`. Distinct counts do not re-aggregate with
  `sum(__n)`, so `__ns` is recounted from base rows. Cost: one `count(distinct subject)` per cell and margin of the protected
  pivot, at **build** time (§3.1), not per request. A source with no declared subject key cannot take an override (PUT refused,
  `override_no_subject`). `__n` and `__ns` are never returned.
- A group with `__ns = 0` (can appear in pivots) is not suppressed: no data is disclosed. (Open question Q3.)
- **Reverse-k (M2).** A cell is also blanked when `(unfiltered group n) - (filtered group n) < k` and the difference is not 0:
  otherwise filtering out one member and comparing reveals that member's value. With §3.1 dimension filters are refused for a k reader, so this rule only matters
  for the build-time pattern and for sources whose saved definition carries a fixed filter (the saved filter is part of the
  stored pattern; the reader cannot remove it, so no reverse-k count is needed per request).
- **Residual risk (documented, accepted):** results compared across snapshots/refreshes (a group going 10 to 11 reveals the
  new row) and the row count of a drill-down listing. The designer text (§9) says so.
- Override scope (unchanged from the spec): `count`, `sum`, `avg`, `percent` only; never `min`, `max`, `distinct` (they return
  a raw value). Covers the measure's own `ref`/`where` columns, never dimensions, filters, join keys or `atTimeOf`. A ratio
  percent is covered only if both of its measures are.

## 3. Where it is applied

### 3.1 Locked pivot (N1, blocker from the second review)

Suppression computed per request can be defeated across requests: `groupBy=A` (a1 and a2 blanked, a3 shown), then
`groupBy=''` filtered to `A in (a1,a3)` (shown), and the difference is a1. Any freedom to choose the grouping, a dimension
filter or `groupBy=''` re-slices the same rows. Decision (the reviewer's option a):

- **When k is set for the reader, the reader cannot choose `groupBy`, dimension filters or `groupBy=''`.** Only the saved
  report's grouping / pivot is readable; ad-hoc grouping, pivot changes, dimension filters and the grand-total-only query
  are refused (`422 k_min_fixed_view`). Sort on the displayed columns and page navigation stay.
- Suppression, including complements across all margins, is computed **once, jointly, over that one pivot** with all its row,
  column and grand margins, **at build time**, and stored with the built rows (`__ns` and a `__blank` flag per cell). Requests
  only read it; nothing is recomputed per request, so there is no per-request grouped pass and no second request that could
  disagree with the first.
- The "another grouping" case of B1 falls away; B1's iteration rule (§4) still defines how the stored pattern is computed.
- Measure filters (having-style) and top-N `limit` decide which rows come back from a measure's value, so they are refused
  with `k_min_fixed_view` as well (N4). Sort stays but keys on the blanking `CASE`.
- Readers of the same report without k (other roles) are unaffected.
- Any later relaxation (free grouping for k readers) needs fix (b) (a global suppression set over the finest cells); until
  then the §9 text must not claim more than this design delivers.

### 3.2 Further restrictions (round 3; the restrictive option each time)

- **One overridden report per (source, measure, role) (B1 cross-report).** Two saved reports on one source would let a reader
  subtract one report's shown cell from the other's total. A second override on the same (source, measure, role) is refused
  (`override_source_conflict`), and `/diff` for a k reader is allowed only between two builds of the **same** report (§6).
- **Definition edits on an overridden report (B2).** While a report has overrides, any change to its definition (dimensions,
  grouping, filters, measures, measure `where`, source) must be made by someone who can read every hidden column it uses, or
  by the workspace owner/admin, and is audited (`report.definition_changed_overridden`). Otherwise a k reader who also holds
  `manage_reports` could regroup, rebuild and subtract successive patterns. Someone with `manage_access` cannot override their
  own copy at a lower k: the floor (§8) applies, and a new overridden report on the same source falls under the rule above.
- **`/rows` and `cell` need built grain = saved pivot (B3).** Flat rows and drill-down use the built (finer) grain, which has
  no complements: drilling into a shown cell and subtracting the shown sibling would recover a blanked one. For a k reader
  `/rows` and `cell` are refused (`k_min_fixed_view`) unless the report's built grain **is** the saved pivot (the pattern then
  covers every row they can see). A coarser saved pivot over a finer build serves the pivot only.
- **One pattern per report, at the max k (B4).** The stored pattern is computed once per report at the **maximum k over all
  its overrides** (and the floor), and applied to every k reader whatever their own k. A smaller k does not reveal more.
  The complement choice is deterministic and stable across rebuilds and across k or floor changes: ties break on a fixed order
  (smallest `__ns`, then the dimension keys in saved order). Changing any k, or the floor, rebuilds the pattern and is audited.
- **Complements are never known-zero cells (M1, measure `where`).** The complement of a blanked cell is the smallest shown
  cell with `__ns > 0` **in every measure column** of the pivot, never a cell the reader can tell is 0 from a measure `where`
  (a `where` on a dimension in the pivot makes some cells structurally empty). Where no such cell exists, the whole row/column
  is blanked. A measure `where` on a pivot dimension is refused (`override_measure_where_dimension`) when it cannot be
  satisfied; the safest reading, taken here: refuse a dimension-based measure `where` on any overridden report.

One function, applied at the SQL layer, so no caller can forget it:

| Path | Rule |
|---|---|
| `/rows` (flat) | `case when __ns < k then null else m end`, with `__ns` (distinct subjects) read from the built row. `k` is the **max** over the reader's overriding roles' non-null `k_min` values; `null` counts only if every overriding role is null (then no blanking). The workspace floor (§8) applies first. |
| `/rollup` (grouped) | For a k reader, only the saved grouping (§3.1), read from the stored blanking pattern. Never recomputed per request. |
| Totals (pivot row/column/grand totals of the saved pivot) | The same rule on the total's own `__ns`, **plus complementary suppression** (§4), both stored at build time. `groupBy=''` is refused for k readers (§3.1). |
| `cell` drill-down | Refused for a suppressed cell (§5). |
| `/export` | Same SQL path as `/rows` and `/rollup`; suppressed cells are blank. No separate code. |
| `/diff` | See §6. |
| `sort` / `limit` / cursor | Sort keys, `afterPredicate` and cursor values use the blanking `CASE` expression, never the raw column (blanked rows tie on null; tie-break on dimension keys). |
| Cache | Keyed on the effective k and the reader's role set. Exports are `no-store`. |

The reader's effective `k` is resolved once per request with the access lookup (`hiddenColumnsRead` already runs there) and
passed down in `ReadCtx`. Plain readers of a non-hidden measure get no `k` and no change in behaviour or cost.

## 4. Totals and complementary suppression

Blanking one cell while any total or coarser grouping is fetchable lets the reader subtract the rest. Rules:

1. **Always on, not only when a total is shown (B1).** Every pivot margin is a total the reader could subtract from, whether
   or not the UI draws it, so secondary suppression runs for every built pattern of a report with k set. (Free
   `groupBy=''` or another grouping is not offered to k readers at all, §3.1.)
2. **Over the full grouping before pagination and export.** It is computed over all groups within the 10,000-group cap,
   then the page / export batch is cut from the result. Reading all pages must not allow subtraction. With §3.1 it is
   stored at build time, so every page and batch reads the same pattern.
3. **Iterate until stable, across rows and columns.** Within each row and column of a pivot (and each grouped list), if
   exactly one cell is suppressed, also blank the next-smallest cell; repeat until no row or column has a single blank. One
   pass is not enough in a 2-D pivot.
4. **`avg` and `percent` are treated like `sum`/`count`** (B2): with whole-group blanking they cannot be recovered from an
   unblanked count, but they are still included in the iteration because a displayed total plus the other groups' values
   bounds the blanked one.
5. Totals are computed over the underlying rows and are subject to `k_min` on their own `__ns`.

Cost, stated: the pass runs **at build time** over the saved pivot (cap 10,000 groups, plus one `count(distinct subject)` per
cell and margin). Requests only read the stored pattern; readers with no k pay nothing.

**One snapshot (N5).** Every page and every export batch reads the same build as batch 0 (the build id is pinned in the
cursor); a refresh mid-export fails the export with `report_rebuilt` rather than mixing two suppression patterns, which
would allow subtraction inside the file itself.

## 5. Drill-down

`cell` returns built rows. For an overridden measure, a cell with `__ns < k` returns `422 cell_too_small`
(`{ measureKey, kMin }`) and no rows (this reveals only that n < k; accepted). A cell with `__ns >= k` returns rows (only when the built grain is the saved pivot, B3), but
**blanking applies per built row too (M1)**: each built row is itself an aggregate over its own small `__ns`, so its
overridden measures (and, by whole-group blanking, all its measures) are blanked when that `__ns < k`. Only the columns the
reader can read are returned (hidden-column projection stays: the override covers the aggregate, not the rows). The row
count of the listing gives n; accepted.

## 6. Diff report

A delta between two reports (or two snapshots) can difference a suppressed cell away. For a k reader `/diff` is allowed
**only between builds of the same report** (§3.2, a diff between two reports on one source would recover a blanked cell). It
applies the stored pattern to **each side** and a delta is shown only when both sides are non-suppressed; otherwise the delta is
`null`, "(too few)". Both builds are pinned.

## 7. API and types (additive, same PR as the build)

- `ReportAccessDto.overrides: { measureKey, roleKey, kMin: number | null }[]` (already in the PUT schema; GET starts
  returning rows).
- Cells: a suppressed cell is `null`. Each result row carries `suppressed: string[]` (the measure keys blanked in that row;
  with whole-group blanking that is all of them, so a bitmap/boolean is equivalent) so a genuine null is distinguishable from
  a blanked cell (m1). Absent for readers with no k: payload unchanged for everyone else.
- Errors: `422 hidden_column` stays for a measure with no override. New: `cell_too_small` (§5), `k_min_fixed_view` (§3.1, §3.2), `override_no_subject` (§2), `override_source_conflict` and `override_measure_where_dimension` (§3.2), `override_scope_conflict` (§8), `report_rebuilt` (§4).

## 8. Access and audit

- Setting or changing an override needs `manage_reports` and `manage_access` (spec). PUT validation: `measureKey` exists,
  its aggregate is one of the four, `roleKey` exists in the workspace, `kMin` is an integer 2-100 or `null`.
- **Floor (M4, N6).** A workspace `k_min_floor`, default **5**; **only the workspace owner/admin may change it**, audited as
  `workspace.k_min_floor.changed`. An override may only set k >= the floor. `null` (no blanking) or a
  k below the floor needs the workspace **owner/admin** and is audited as its own action (`report.hidden_override.lowered`).
  An author with `manage_reports` + `manage_access` cannot self-grant a lower value.
- **Masking (M3).** An override is refused (`calc_reads_masked`-style 422) whenever the measure's read set includes a column
  masked for any role (ce-a3-masking.md §5), and stops taking effect if a column becomes masked later (the read falls back to
  `hidden_column`/masked refusal; the override row is kept and flagged in the designer).
- **Scope (M5).** Fail closed: overrides and scope dimensions must not coexist. The PUT is refused (`override_scope_conflict`)
  while the report has scope dimensions, and adding a scope dimension is refused while overrides exist, until the scope work
  defines `__ns` over scoped rows (it must be computed after scope filtering, otherwise a scoped reader's group size is
  overstated). Today scope dimensions are refused anyway (`report_scope_unsupported`).
- Audit: one `report.hidden_override` entry per added/changed/removed override, with `{ reportId, measureKey, roleKey, kMin
  before/after }`. **Reads and exports (m4):** an audit entry per export, and per read of an overridden measure, with the
  count of blanked cells (no values).
- Break-glass readers (track X) see hidden-column measures only through an override, with k_min blanking if set; no change.

## 9. Designer UI and wording

Access tab: per measure, per role: "Allow this role to read this measure although it uses hidden columns", an optional
"Blank groups smaller than [k]" (2-100). Required warning text next to the field:

> Blanking hides groups of fewer than k people (distinct subjects) and fixes the view to the saved grouping. It is not a privacy guarantee: a reader who compares results over time
> (a group growing from 10 to 11 rows) or reads a drill-down listing's row count can still narrow a value down.

Rolling-window filters (for example "last 30 days") make the snapshot residual systematic: each daily rebuild shifts rows in
and out deterministically, so day-by-day differences can isolate a subject. The designer text says so next to the field.

Reader view shows "(too few)" in blanked cells, with a tooltip "Fewer than the minimum group size for your role". Keyboard and
screen-reader text uses the same words (no colour-only signalling).

## 10. Open questions for the human

1. **Default `k`**: resolved by review: workspace floor and default 5; overrides may only raise it (§8).
2. **Per role or global**: the spec ties `k_min` to (measure, role). If a user holds two roles with different `k`, the stricter
   (larger) wins in this note. Confirm, or prefer a single value per measure.
3. **`__ns = 0` cells**: shown as 0 / empty (this note) or blanked like the rest?
4. **Non-hidden measures**: should `k_min` also be settable on a measure the reader *can* read (pure small-group
   protection, no override)? This note says no; it would be a separate feature on the same SQL path.
5. **Differencing caveat**: is the wording in §9 acceptable, and is complementary suppression (§4) wanted, given it can blank
   a cell that is itself large?
6. **Drill-down**: refuse suppressed cells entirely (this note) or return rows with the hidden columns projected away?
7. **Q7 whole-group blanking** across all measures: recommended **yes** (§2).
8. **Q8 reverse-k** under filters: recommended **yes** (§2).
9. **Q9 floor** admin-only to lower or null: recommended **yes** (§8).

10. **Q10 locked view** (N1): a k reader sees only the saved grouping/pivot, no free grouping, filters or grand-total-only
    queries. Recommended **yes**; free exploration would need the costly global suppression set (fix b).
11. **Q11 subject key** (N2): overrides only on sources with a declared subject key, k counts distinct subjects. Recommended **yes**.

12. **Q12 one overridden report per (source, measure, role)** and `/diff` only within one report (§3.2): recommended **yes**
    (the alternative is one shared pattern across all reports of a source, much heavier).
13. **Q13 definition edits on an overridden report** limited to hidden-column readers or owner/admin (§3.2): recommended **yes**.

Review answers recorded: Q5 complementary suppression **yes** (always, §4); Q6 drill-down on a blanked cell **refuse** (§5).

## 11. Build plan (after approval)

One PR: server (override read/write + validation + audit, `k` in `ReadCtx`, SQL blanking in rows/rollup/pivot/export,
totals pass, diff, `cell_too_small`), types (per-row `suppressed`, errors `cell_too_small`, `k_min_fixed_view`, `override_no_subject`), core hook/format ("(too few)"), builder access
tab, ops reader view, docs. Failing-first tests: blanking at `__ns = k-1` and `k`, the stored pattern at build time,
the PUT validation. Negative / canary tests (m6): recovery via `groupBy=''` and via another grouping; subtraction across
pages and across export batches; plain `count` leaking n (whole-group blanking); 2-D pivot needing more than one
secondary pass; reverse-k under a filter; drill-down built-row leak; masked-column override refused and stops applying;
override refused with scope dims; role `null` precedence and max(k); floor enforcement and admin-only lowering; cache key
(k, roles) and export `no-store`; sort/cursor ties on blanked rows; streamed-export parity incl. complementary
suppression; diff; audit of reads and exports; **canary (N1): a filter-union total from one request minus a cell from another is refused (`k_min_fixed_view`)**, one subject with many slices does not pass k, export across a mid-export rebuild fails, measure filter / top-N refused for k readers; build computes the pattern and stores it; (round 3) cross-report recovery (two reports on one source) refused, `/diff` across reports refused, definition edit by a non-hidden-reader refused and audited, `/rows` and `cell` refused unless built grain = saved pivot, a smaller-k reader sees the max-k pattern and complements are stable across k/floor changes and rebuilds, a complement is never a structurally empty cell, dimension-based measure `where` refused. UI evidence at 375px and 1280px with axe.

### 11.1 Slice 1 as built, and what the read path (slice 3) must re-check

Slice 1 (PR #44) validates a PUT against the definition it sees: measure exists, aggregate is `count`/`sum`/`avg`/`percent`, no
duplicate (measure, role), a ratio percent has both inputs overridden for the role, and the floor (a constant, `REPORT_LIMITS.kMinFloor`,
not yet the workspace setting `k_min_floor`; list for slice 3). It does **not** yet check `override_no_subject`, `override_source_conflict`,
`override_scope_conflict` or masked columns, and a draft can change a measure after the override was saved. Therefore **the read path
re-validates every stored override against the definition actually read (the live build) and fails closed**: an override whose
measure is gone, has a non-overridable aggregate, reads a masked column, lacks a subject key, conflicts with another report on the
source, or coexists with scope dimensions does not take effect (the reader gets `hidden_column`), and the designer flags it. These
are slice 2/3 tests. Overrides on built-in roles (admin bypasses anyway) are left allowed.

Slice 2 (PR #72) builds `__ns` and `__blank` with the k known **at build time** (the larger of the workspace floor and every override k),
and the matview refresh keeps that k. Two consequences the read path must close (named test **`built k vs current k`**, a hard blocker for
any read-path PR): (a) the read path **recomputes `__ns < current k`** from `__ns` instead of trusting `__blank`; (b) it **fails closed**
(`hidden_column`) when `__ns`/`__blank` are absent from the built view, or when the k the view was built with (stored by the swap
transaction, e.g. `live_k_min`) differs from the current effective k (an override saved, changed or removed, or the workspace floor
moved), until a rebuild; alternatively `#putOverrides` and a floor change enqueue the rebuild, and the test asserts that the row
count and pattern change after it. Also: a build skips an override whose measure is not in the draft definition (the read path fails
closed on it). An admin-approved k below the floor never takes effect (max of floor and override k). A no-dimension report over zero
rows has `__ns = 0` and so blanks; the read slice states whether it keeps that.

### 11.2 Slice 3a as built (read path)

`ReportAccessService.authorize` re-validates the stored overrides (`overrideCover`) and returns `blank` (the report-wide k) for a reader they cover; the reader reads the view through `blankedSource` (`case when __blank or __ns < k`), so sort keys and cursors see only blanked values. The build adds `__kb` (its k); the read compares it with the current k and fails closed on a mismatch (the **built k vs current k** test, `reports_kmin.int-spec.ts`), an absent column, or a stale flag, and recomputes `__ns < k`. Simplification kept: a k reader gets no margins, so there are no complements yet; the pure complement function is for when totals are offered. `suppressed` is a top-level array parallel to `rows` (not a per-row field, so it cannot collide with a dimension key). A PUT enforces `override_measure_where_dimension` and `override_source_conflict`; the read path also fails closed on both. Rebuild on override/floor change is NOT enqueued yet (the reader says `rebuild_required`). Left for later slices: the definition-edit guard (`report.definition_changed_overridden`), `/diff` between builds of one report, the Access-tab UI and the "(too few)" viewer text.

**Review r76 changes.** The one-overridden-report rule is keyed on (table, column read by an overridden measure, role), join targets
included, not on the measure key: measure keys are per report, so keyed on them a no-dimension report's total minus a grouped
report's shown cells recovered a blank (182 - 175 = 7). It is checked on the PUT and on every read (a clash fails closed with
`hidden_column`). A sibling with no override needs no extra check: a role that cannot see the column gets `hidden_column` from
that report as well, because column levels are per table and role. A `groupBy` equal to the built dimensions is the saved view
and passes (the ops viewer sends the saved pivot); any other `groupBy` stays `k_min_fixed_view`. A no-dimension report over zero
rows stays blanked (`__ns` 0 < k). A report-level `atTimeOf` column is outside `columnsReadByTable`, so the cover never checks it
(pre-existing; an override never covers `atTimeOf`, §3).

**Review r76b.** On a read the other overrides are matched on every role the reader holds (not only the roles overridden on the
report being read), so a user with a viewer override on a grouped report and a manager override on a no-dimension report cannot
difference them; the PUT, which knows no reader, still compares the same role. The read-path comparison counts only columns hidden
for the reader (an unresolved table or column counts as hidden); the PUT compares every column read. A join target is a column of
its own table, so it conflicts with the same column read directly.

### 11.3 Slice 3b: rebuild on an override or floor change

The blanking is baked into the built view: `__kb` (the k) and `__km` (the overridden measure keys, sorted and comma-joined; each is
counted on its own contributors in `__blank`). The read path (`builtMismatch`) fails closed with `hidden_column` /
`rebuild_required` when the k **or the measure set** differs from now, so an override added for another measure at the same k is
refused too. A change needs a *build*: a `refresh_report` only refreshes the existing view and never recompiles.

`queueOverrideRebuilds` (`report-rebuild.ts`) queues a `build` refresh (the old view serves until the swap) in the caller's
transaction, so it exists exactly when the change commits: after a `PUT /reports/:id/access` that added or changed an override or
removed one (that report; removing the last override leaves nothing to blank and queues a harmless build), and after a workspace
`kMinFloor` change in `workspaces.service.ts`: the PATCH only enqueues one `requeue_blanked_reports` message (`wb_maintenance`,
`requeue.consumer.ts`), so it is O(1). That job queues the builds for every live report with an override, 50 reports per page (keyset
on the report id, a full page enqueues the next with idempotency key `requeue_blanked_reports:<token>:<last id>`), staggered 2 s each
up to 5 minutes by position in the whole run, no cap on the count; builds run one at a time per workspace, up to 11 minutes each, so recovery of a large workspace takes that long). Drafts
are skipped. Every path that touches a report and its refresh row takes the report row first, then the refresh row: the build/refresh prepare, the
swap, `queueBuild` and the finish and failure steps of the build and refresh consumers (`lockReportRow`), so none can deadlock with another
(tests `queueBuild takes the report row before the refresh row` and `the finish and failure paths lock the report row ...`). The floor job carries the
actor's user id in its payload, so its builds keep `requested_by` = the actor and the loop guard (which counts only unattributed builds) is not
spent by them. A page of a suspended or deleting workspace asks to be retried (900 s) and queues nothing. A page that is dead-lettered (retries exhausted) does not stop the run: `onDead` enqueues the next page under the same key (`resumeAfterDeadPage`; a short page ends the chain) and writes `report.k_min_rebuild_page_dead` (`run`, `offset`, `reports` on the dead page, `resumed`; counts only, no error text). The dead page's own reports are not retried: they stay fail-closed with `rebuildRequired`, and an owner rebuilds them. A floor written any other way (import, seed, SQL) bypasses the queue; the read path still fails closed.

The one active refresh per report is handled by case: an active *build* is enough (queued: it compiles at the k in force when it
runs; running: see below). A *queued* `refresh_report` is cancelled (`skipped`) so the build takes its slot; when it was a `schedule` refresh, `next_refresh_at` is set again from the cron (the scan had nulled it, and the swap does not reschedule). The insert is `on conflict do nothing`: if a scan or a manual refresh takes the slot first, that refresh's finish step queues the build. A *running* one is left,
and its finish step queues the build.

The finish step of every build and refresh calls `requeueIfStale`: if the view now in place is stale against the current k and
overridden set, it queues a build (this re-queues a build that ran across a change, and the build after a running refresh). After a
failed build it retries after 60 s, 4 min and 16 min (three retries; the count is the report's own failed builds in the last two
hours, not `failures_in_row`, which refresh failures also use); no more than three builds of one report are queued by a finish step
(`requested_by` null) in ten minutes (a loop guard that user-requested builds do not count toward). Visibility: a failed rebuild appears in the report's refreshes; a
`rebuildRequired` flag on the report DTO and list is not built yet.

### 11.4 Slice 3d: what the build was made with, on the report row

The swap stores `reports.built_blank` (`{k, keys}`, or null for a build without blanking) in the same transaction that publishes the
view, from the `blanked` field of the compiled report (the same k and overridden measures that go into `__kb` and `__km`). The read path
(`builtMismatch`) and the finish step of a build or refresh compare that row with the blanking now in force instead of scanning the built
rows (`min`/`max` of `__kb`, `__km`), so the check costs one row read whatever the size of the view. A null `built_blank` under an override reads
as a mismatch (fail closed), including an empty view. `ReportDTO.rebuildRequired` and `ReportSummaryDTO.rebuildRequired` carry the same
comparison (also when the last override was removed while the build still carries blanking: `built_blank` set and no blanking in force is a mismatch too; for a report with a live build; the list computes it for all reports in two queries). The column is in `0001_baseline.sql`
(no migration file); tests: `reports_build` (the swap writes it, a failed swap leaves it, a build without blanking clears it),
`reports_kmin_rebuild` (the flag), and the existing k_min read tests with fixtures that record it as the swap does.

### 11.5 Slice 3d: the definition-edit guard (B2)

`PUT /v1/reports/:id/definition` on a report with at least one override (`ReportsService.#overrideGuard`): the workspace owner or an admin
may change the definition; so may anyone who can read every column the **stored** definition reads (dimensions, measures, filters, join links,
measure `where`), by their own table and column access, failing closed on a table or column that does not resolve. Anyone else gets 403
`forbidden` with `details.reason = 'definition_changed_overridden'` when the saved definition would differ (by `definitionHash`, so label and
display changes do not count) or when the resolver cannot even read it for them; nothing is written. Each allowed change writes
`report.definition_changed_overridden` (`by` = `admin` or `reader`, `from` / `to` = the definition hashes) next to `report.update`.
A refused attempt is not audited (the refusal rolls the transaction back; the 403 itself is the record in the request log). Test:
`reports_kmin_guard.int-spec.ts`.

Strip and re-add (r96): the same standing (`ReportAccessService.readsEveryColumn`, shared by both routes) is required to **add** an override
or to **remove the last one** in `PUT /reports/:id/access`, 403 `definition_changed_overridden`; otherwise an editor without it could
strip the overrides, change the definition unguarded and add them back. A new report (or one recreated after a soft delete) has no
overrides, so adding the first one is covered by the same rule. The access PUT reads the report row `FOR UPDATE` (as the definition PUT
does), so neither can read "has overrides?" around the other. Limits, consistent with the read and build paths: a `masked` column counts as
readable here (`isHiddenLevel` only asks "hidden?"), and row-state locks and hub row scope are not considered, so a hub-scoped manager counts
as a reader of an all-hubs report.

### 11.6 Slice 3e: build-pinned cursors and the drill-down

- **Cursor pin (N5).** `buildIdOf(row)` = a base64url sha-256 prefix (16 chars) of `live_hash@last_refresh_at(ms)`, so the cursor never carries the raw definition hash. A k reader's `/rows` cursor carries it (`b`); a cursor from another build, or none, is 409 `report_rebuilt`. The export already holds one `ReadCtx` for all batches (`readFresh` re-checks the build per batch), so it cannot mix patterns. A reader with no k keeps the old cursor. `/diff` cursors (offset based, two reports) always carry both build ids: a refresh of either between pages is `report_rebuilt` instead of shifted rows.
- **Drill-down (§5).** A k reader's `cell` must name every built dimension (else `k_min_fixed_view`, `reason: cell_partial`); that cell is one built row. If it is blanked (`__blank` or `__ns < k`) the answer is 422 `cell_too_small` with `{ kMin }` only (the design note's `measureKey` is dropped: whole-group blanking covers all measures) and no row (the same on `/export`, checked on the first batch before anything is sent); the refusal is audited with counts only as `report.read_overridden` with `refused: true` (written in its own transaction, so it survives the refused read); otherwise the row is returned with the usual projection.
- **Not built: `/diff` between two builds of one report.** The platform keeps only the live build (the swap replaces the view), so there is nothing to compare. It needs a retained previous build (or snapshot) and its storage and retention cost; until then a diff stays closed to k readers (`k_min_fixed_view`, `reason: diff`). Open decision for the coordinator.

