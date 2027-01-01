# SP-CB-11: row-scoped report readers

Status: design note, written before the code. Spec basis: analytics-reporting design §8.1 and §8.3 (scope dimensions).

## 1. Today

A report is read from a materialised view that holds aggregates of **all** rows. A reader whose `view` scope on a table
the report reads is restricted is refused: `403 report_scope_unsupported` (`tableVerdict`, `report-access.ts`). The
definition already accepts `scope: true` on a dimension (`@wb/types`, no bucket), but nothing reads it. So a
row-scoped role (a hub manager) cannot read any report; only unrestricted roles, owner and admin can.

## 2. Goal

A reader with a row scope reads the report **limited to the rows their scope allows**, when the scope can be decided
from the report's scope dimensions. Anything else stays refused. The access model is the one of row reads
(`effectiveAccess`: roles OR-ed, `actor.*` bound at read time, same operator semantics).

## 3. Rules (each one has a failing-first test)

| # | Rule | Test |
|---|---|---|
| R1 | An unrestricted reader (all-rows grant on every table read), owner and admin are unchanged: no predicate. | existing specs stay green, plus one unscoped read next to a scoped one |
| R2 | A scope is **covered** when every `row.<col>` variable in it is a plain source column that is the `ref` of a dimension with `scope: true`, `at` not `at_time`, no bucket. The scope is then compiled by `compileScope` over a synthetic table whose columns are those dimensions (matview column names), bound with `bindActor`, and ANDed into the read. | scoped reader sees only its hub's groups |
| R3 | **Any** variable without a scope dimension (including `row.id`, `row.created_by`, `row.assignees`, `row._status`, a link path `row.a.b`) leaves the whole read refused: `403 report_scope_unsupported`, `details.missing`. Nothing is shown. | one refusal test per kind |
| R4 | A scope on a table the report only **joins** (not the source) is not covered in this version: `403 report_scope_unsupported`. | joined-table scope refused |
| R5 | Several roles: the reader's view scopes are OR-ed, exactly as row reads. If one contributing role has no scope (all rows) the reader is unrestricted. If **any** contributing scope is not covered the read is refused (we never silently drop a role's scope). | two-role union; one uncovered role refuses |
| R6 | The predicate is applied on **every** read path from one place (`#prepare`): rows, cell drill-down, rollups (before they regroup, so a total counts only scoped groups), CSV export (also each re-authorisation between chunks). | one test per path |
| R7 | Exact: each aggregate row has one value per dimension, so a predicate over dimensions alone keeps or drops all its source rows together. The count in a total, a percent, min/max never include an out-of-scope row. | totals test: scoped total equals sum of scoped groups |
| R8 | A reader-supplied filter, cell token or cursor can only narrow: the scope is ANDed after them and is never part of any token. A cursor or cell issued to an unscoped reader gives a scoped reader no extra rows. | filter `OR`-style attempt, foreign cursor, foreign cell |
| R9 | Small-group blanking (k_min) is unaffected: group sizes are computed at build over all rows of the group, and a group is wholly in or out of scope. | scoped reader with an override: blanking identical |
| R10 | Fail closed on null and empty: a null dimension value follows the scope's own operator semantics. Free-text and option dimensions are built as `nullif(col, '')`, so a view group stands for rows that are NULL **and** rows that are `''`; the group is visible only if the scope passes for every form it may stand for (the view value, and each subset of the group's NULL text dimensions read as `''`; more than four free-text scope dimensions are not covered). | null hub row absent; `== null`, `!= ''`, `!` scopes show neither |
| R11 | Compare (`/diff`) of a scoped reader is refused with `report_scope_unsupported` (it reads two builds; out of scope here). | diff refusal |
| R12 | The Access tab (`coverage`) and `my-reports` use the same decision: a role is `ok` when covered, `scope_unsupported:<table>` otherwise; `my-reports` lists a report exactly when a read would succeed. | coverage test |
| R13 | A dimension used for scope must be readable by the reader (hidden dimension still 422 `hidden_column`, as today). A dimension that is not marked `scope` never counts even if its ref matches. | unmarked dim refused |
| R14 | The audit entry of a read does not change; no scope value, actor attribute or row value is written to logs. | n/a (no new logging) |

## 4. Design

- `AccessService.viewScopesIn(tx, actor, tableId)`: the raw (uncompiled) `view` scopes of the grants that contribute to
  `view`, resolved through the same `resolve` branch logic as `effectiveAccessIn`
  (`{ kind: 'all' } | { kind: 'scoped', scopes: JsonLogic[], actor }`); owner, API key, break-glass and non-user actors
  return `kind: 'unknown'` (never covered), which keeps today's refusal for them when their `rowPredicate.view` is set.
  The actor returned carries the derived lists the scopes read.
- `report-access.ts`: pure `coverScope(def, tableMeta, scopes, actor)` returning `{ covered: false, missing } | { covered: true, predicate }`;
  it builds the synthetic columns (keyed by source column key, `physicalName` = dimension key) inline.
  `TableFacts` gains optional `covered` / `missing`; `tableVerdict` refuses a scoped table unless `covered === true` (absent = not covered).
  `orBound` / `andBound` renumber the `$n` of several bound predicates.
- `Authorized` gains `scope: SqlPredicate | null`; `#prepare` ANDs `predicateSql(scope)` into `where`.
  Because `where` already feeds the page, the rollup subquery and the export chunks, nothing else reads the view.
- No schema change, no migration, no new endpoint, no builder change in this item (the designer already has the
  shield toggle on a dimension; its Access-tab text for uncovered scopes is the existing `scope_unsupported` reason).

- The `total` of a scoped read above the exact-count cap is `cap + 1` (no planner estimate), so the size of the hidden part of the view is not revealed.

## 5. Not in this item

Link-path scopes (`row.hub.city_code`), scopes on joined tables, at-time scope dimensions (`report.scope_at_time`),
`row.created_by` / `row.assignees` scopes, and compare for scoped readers. Each stays refused (R3, R4, R11).

## 6. Defaults taken (questions)

- Uncovered scope in a union of roles: refuse the whole read (R5), not "read with the covered roles only".
- Joined-table scopes: refuse (R4), not partial support.
- Compare for a scoped reader: refuse (R11).
