# CE-A3: column masking with a logged unmask

Status: **proposal, revised after the Opus design review of PR #21** (blockers B1-B3 and majors M1-M5 addressed below). **Proposal for review** (security-focused Opus review plus a human glance). No code is built until the coordinator accepts this doc.
Scope: generic platform feature. Nothing here uses customer data or credentials; everything is tested on synthetic seed data.
Decided input (OC3, 12 Oct): `masked` is an **access level per role** next to `hidden` / `read` / `edit`, resolved per role and scope like other access. Unmask needs a permission, asks for a reason and writes an `audit_log` entry.

## 1. Problem

Some columns (phone, bank account, ID numbers) should be visible to a role only in part, for example `XXXXXX1234`, while a few people can reveal the full value when they have a reason. Today a column is `hidden`, `read` or `edit` (`modules/access/levels.ts`). `read` shows everything; `hidden` removes the column. There is nothing in between, and no record of who looked at a sensitive value.

## 2. Goals and non-goals

Goals
- A masked value never leaves the server unmasked except through an audited unmask.
- One masking point, so a new read path cannot forget it; and a test that proves every existing path.
- Unmask is rare, reasoned, rate-limited and traceable.

Non-goals (v1)
- Masking that depends on the row's content ("mask only when status = x"). Row scope stays what it is (`table_access.scopes`); the level is per role and column.
- Bulk or exported unmask.
- Encrypting values at rest (the database stores the real value; masking is an access rule, not encryption).
- Changing what the owner can do (section 9, open question 4).

## 3. The level

**Stored and resolved levels.** `column_access.level` (and `ColumnAccessInput`) accepts `masked`: the stored/input type becomes `ColumnAccessLevel = 'hidden' | 'masked' | 'read' | 'edit'`. The baseline check `column_access_level_check` (`0001_baseline.sql:4119`) is widened; no migration. Ranked `hidden(0) < masked(1) < read(2) < edit(3)` **inside the one resolver only** (`levelsFor` in `levels.ts`).

**Fail-closed representation (review B1).** About 25 existing checks ask only "is this hidden?" (`levelOf(...) !== 'hidden'`, `isVisible`, `isHiddenLevel`, in row-mapper `toRowDTO`, forms, function bindings, tasks, row-context, activity, run history, Inflow preview, search, query compile and params, views, report-owner-access, rule explain/compare/impact, `invokers.service.ts` fan-out). If `masked` appeared in `EffectiveAccess.columns` they would all treat it as visible. So:

- `EffectiveAccess.columns: Record<string, AccessLevel>` keeps its meaning, **"the value may be read"**, and its type stays `hidden | read | edit`. **A masked column resolves to `hidden` there.** Every existing check therefore stays closed with no change.
- A new, separate `EffectiveAccess.maskedColumns: Record<string, MaskSpec>` lists the columns the subject sees masked (key to mask format). Only paths that **opt in** (section 5) consult it and render a mask; any path that does not opt in simply shows the column as absent, exactly as for `hidden`. Masking therefore rolls out path by path and an unconverted path can only err toward showing less.
- A level the resolver does not know (a future one) resolves to `hidden` (negative test, section 8).

**Resolution.** Per role: the explicit `column_access` row, else derived from the role's table actions (never `masked` by derivation: masking is always explicit). The subject's level is the **maximum over their roles**, so someone who also holds a `read` role sees the value; masking binds only when every role is `masked` or lower. A subject with no `view` action sees every column `hidden`. Scope is where `column_access` lives today: per role and table, with module defaults.

**Writes.** `masked` is not writable: `assertWritable` sees `hidden` in `columns` and refuses (`column_hidden`; for a masked column the error names `column_read_only`, a mapping the guard gains). A masked string echoed by a client never overwrites the real value.

**State locks (review M2).** Locks (`state_column_locks`, `workflow-access.lockedColumns`, forms `BINDABLE_ACCESS_ORDER`) only ever **lower** access and keep their three levels (`state_column_locks_level_check` unchanged; a lock cannot be `masked`). Merging a lock into a column uses the single 4-rank order: the result is the minimum rank, so a `read` lock **never raises `masked` to `read`**, a `hidden` lock also removes the column's key from `maskedColumns` wherever an opted-in path applies locks (a mask never shows on a lock-hidden column), and an `edit`/`read` lock leaves `masked` as it is. Pinned by a unit test in A3.1.

**One rank table (review m1).** Today three exist (`levels.ts` `LEVEL_ORDER`, `column-levels.ts` `RANK`, forms `BINDABLE_ACCESS_ORDER`). A3.1 unifies them into one exported table so the four-level order lives in one place.

**Types.** v1: `text`, `long_text`, `email`, `url`, `phone`, `number`, `currency`; saving `masked` for another type is refused (`mask_not_supported`). Status and system columns stay capped at `read`; `masked` is refused for them.

**Calculated columns.** `calcCapped` caps a calc by the most restrictive of its inputs; since a masked input resolves to `hidden` in `columns`, the calc is `hidden` with no new code. **`calcHiddenOverride` is an unmask bypass** (a table manager could publish `= phone` with the override and every reader would see the raw value: no reason, no rate limit, no `data.unmask`, all rows). So the override is **refused** (`calc_reads_masked`) whenever the calc's read set (`calcReadSet`, transitively) includes a column that is masked for any role; an override already granted stays ineffective while the read set contains such a column (`overrideEffective` checks it, so a column later made masked takes effect at once), and both states are visible in the column's settings. Rule explain/compare/impact, which reason about calc inputs, read `columns` and so also stay closed.

## 4. Mask formats

A pure function `maskValue(format, value): string` in `packages/types` (shared, unit-tested; the UI never masks, it only renders what the server sends).

| `kind` | Example input | Output |
|---|---|---|
| `full` (default) | any | `••••••••••` (always 10 characters) |
| `last` (n, default 4) | `5550103210`, `55501032101234` | `••••••3210` (both) |
| `first_last` (a, b) | `AABCP1234Q` | `AA••••••4Q` |
| `email` | `ravi@example.com` | `r•••••••••` (first character, then nine dots) |

Rules: the mask char is a fixed `•`; **every output has the same fixed width of 10 characters** (revealed part plus padding dots), so neither the value's length nor its length class leaks; `email` reveals only the first character and hides the whole domain (the `@` position is not shown); the revealed parts are bounded (`n` at most 4, `a + b` at most 4) and the value must be clearly longer than what is revealed (`len >= 2 × revealed`, else the output is `full`); null/empty stays null (an empty cell is not secret and the UI must not show a lock on nothing); numbers are formatted as their canonical string first. The format is stored on the column (`data_columns.mask jsonb null`, baseline edit), set by a table manager; validated against the closed list above (no regex, no user code).

## 5. Where masking applies

**Real choke points (review B1).** There is no single function today: `stripHidden` has no production callers. Values leave the server through (a) `toRowDTO` in the row mapper, (b) the SQL projections in `row-reader`, tasks and export, plus the other checks listed in section 3. The design adds `applyColumnAccess(values, access, table)` (drops `hidden`, renders `maskedColumns` with `maskValue`, returns `maskedKeys`) and calls it **only from those choke points**. `RowDTO` gains an optional `masked: string[]` (additive). The matrix below states, for every path, whether it **renders the mask** (opted in) or **stays closed** (the column is absent, as hidden). A3.1 converts the first group; a path moves from "closed" to "masks" only in its own reviewed change.

| Read path | v1 behaviour | Notes |
|---|---|---|
| Row list / page, row detail (`toRowDTO`, `row-reader`) | **masks** | `masked` keys on the row |
| Export CSV (SQL projection) | **masks** | export never unmasks |
| Table / column DTO | column carries `masked` and its format kind (never an example value) | |
| `LinkRef` titles | **masks** with the title column's format | |
| Tasks / My tasks titles (`tasks.service.ts`) | masks (SQL projection) | |
| Filters, sort, group-by, facets, aggregates on a masked column | **refused** `masked_column` (422) | equality, order and counts are an oracle |
| Table and global search (match and snippet) | closed: masked columns are not searched | existing rule: only `read`+ columns |
| Views / saved filters | clause on a masked column refused; applying a shared view drops it | as hidden |
| Reports (build, refresh, view, drill-down, snapshots) | **refused**: a report reading a masked column is refused for a viewer whose level is masked, as for hidden (`isHiddenLevel` already fails closed), and also on the owner side at build and refresh (review M1) | a report built by a `read` owner is therefore refused for a masked viewer (open question 3) |
| Function bindings `row`/`lookup`/`query`/`schema` | closed (column absent) | no masked rendering in v1 |
| Notification / `row_ref` templates, email and WhatsApp bodies | closed (absent) | |
| Activity feed, row history, run history (`run-history.service.ts`), json-diff run-move diffs | closed | |
| `row_history.changes` served to `view_audit` readers | closed: masked columns' changes are omitted unless the reader's level is `read`+ | verify in A3.1 whether `row_history` / `audit_log` row-change entries carry values; if so they are redacted when the entry is read, never trusted as already safe |
| Inflow preview | closed | |
| Forms (served definition, submission echo) | closed: field absent | |
| Payments link payloads (`integrations/payments`) | closed | |
| Calc `ruleIssues` messages in the row mapper; rule explain / compare / impact | closed (a masked input is `hidden` in `columns`) | messages must not quote values |
| `invokers.service.ts` fan-out config check | rejects a masked column like a hidden one | |
| Realtime | ids only (unchanged) | |
| Error details (unique violation, validation) | never include a masked column's value | |
| **API keys** (review B2) | see below | |
| **Break-glass** (review B3) | see below | |
| Platform console, DB access | unchanged (not a tenant read path) | |

**API keys (B2).** Today every non-user actor gets `fullAccess` (`access.service.ts:350`), so an API key with `rows:read` would read masked columns raw. On main a key **cannot be told apart from the system actor**: `jwt.guard.ts` `apiKey()` (~line 102) sets `rc.actor = {kind: 'system', userId: null, roles: [], attributes: {}}`, identical to `SYSTEM_ACTOR` and the internal-token actor, and `actorCacheKey` (`actor-key.ts`) is the same for all three, so they would share cache entries. Design: the `Actor` gains an optional `apiKeyId: string` set only by `jwt.guard.ts` `apiKey()` (from `principal`); `ActorKind` is unchanged so no existing `kind === 'system'` check moves. `resolve()` tests `actor.apiKeyId` **before** the generic non-user `fullAccess` branch, and `actorCacheKey` includes `key:<apiKeyId>`, so a key and the engine in the same workspace resolve differently and are cached separately. Test (A3.1): a key and `SYSTEM_ACTOR` in one workspace get different access for a masked column and different cache keys. Recommended: API-key actors **honour masking, fail closed**: a column with any `masked` rule for any role in the workspace is treated as `hidden` for keys (they have scopes, not roles), unmask is refused for keys in v1, and the key read paths (rows list/detail/export) are in the canary sweep. Engine and system actors (`skipAccess: 'engine_mapped'`, invokers, emitters) are unchanged. Open question 1.

**Break-glass (B3).** `breakGlassAccess` (`access.service.ts:397`) currently maps every non-hidden column to `read`. Break-glass has no roles, so "masked" follows the rule it already uses for hidden: a column is **masked when any role masks it and no role hides it**. A masked column stays masked (rendered via `maskedColumns`) unless the owner approved `includeHidden` for the grant, in which case it reads (that approval is the audited event). A break-glass reader holds no `unmask_data` and **cannot unmask** (the unmask route refuses it). Staff therefore never see a masked value without either an approved grant or an unmask entry. Added to the canary sweep. Open question 1.

**Outbound automation.** Invokers, emitters and connector calls act as the system and read real values because they must send them (an SMS needs the phone). To stop a designer exfiltrating through them, **publishing** a rule, template, binding or emitter that reads a masked column requires the publisher to hold `read`+ on it (the existing caller-checks, which test `hidden`, are extended to refuse `masked`).

**Cache and copies.** The access cache key includes the subject's roles; a changed `column_access` applies on the next resolve. Server-side row duplicate uses real values (the copy is masked for that user again). Response and idempotency caches never hold an unmasked value (section 6).

## 6. Unmask

`POST /v1/tables/:tableId/rows/:rowId/columns/:key/unmask` with `{reason: string}`.

Preconditions, checked server-side in this order, failing closed:
1. The caller can `view` the row (table action plus `rowPredicate.view`), else `not_found`.
2. The caller's effective level on the column is exactly `masked`. `hidden` → `not_found`; `read`/`edit` → `400 not_masked` (nothing to unmask; no audit). *Accepted:* `not_masked` versus `not_found` tells a caller who can already see the row whether the column is masked for them, which the table DTO shows anyway (review m3).
3. The caller holds the workspace permission **`unmask_data`** (new `PermissionKey` in `packages/types/src/permissions.ts`; also in the API-key scope enum, where it is refused for keys in v1), else `403 missing_permission {permission: 'unmask_data'}`.
4. `reason` is trimmed text of 10 to 500 characters, else `422 invalid_reason`; it is also rejected (`invalid_reason`) when it contains the masked value or its last four or more characters (case-insensitive, for values of six or more characters), so the value does not leak into the audit log through the reason (review m5).
5. Rate limit per actor, **through the existing `ratelimit.service`** (persisted across instances, review m4): 30 per hour and 200 per day (a workspace can lower, never raise past a fixed cap), else `429`.

Effect: in **one transaction** the audit entry is written **first**, then the value is read and returned; if the audit write fails no value is returned. `audit_log` action `data.unmask`, target `row`, data `{tableId, rowId, columnKey, reason, actorKind}`. **The value is never written to the log.** A refused attempt that passed steps 1 and 2 (missing permission, bad reason, 429) writes `data.unmask_denied` with the same fields, so probing is visible. The response is `{value}` with `Cache-Control: no-store`; the route is **excluded from the idempotency replay store** and from request/response logging. One cell per call; no bulk form. Metric `wb_unmask_total{workspace}` supports spike alerts.

**Granting access is audited too (review M3).** Anyone with `manage_access` could lift a masked column to `read` for a role they hold, and anyone with `manage_roles` could give themselves `unmask_data`, bypassing reason and audit. So: (a) an access change that lifts a `masked` column to `read`/`edit` for any role writes `access.mask_lifted {tableId, columnKeys, roleKey}` naming the columns; (b) a role edit that adds `unmask_data` to a role the editor holds is refused (`self_grant_forbidden`) and every grant of `unmask_data` is audited. Open question 2.

## 7. UI (sliced into later PRs, see section 10)

- Builder access matrix: a fourth option "Masked" per role and column, a mask-format picker on the column, and a note on "highest level wins".
- Ops: a masked cell shows the mask with a lock icon and an accessible name ("masked, reveal needs permission"). Users with `unmask_data` get a **Reveal** button that opens a dialog asking for the reason; the revealed value shows for 30 seconds in that cell only, then re-masks; it is never kept in client caches, URLs or exports. Keyboard accessible, axe clean, 375px checked.

## 8. Threat model

| Threat | Mitigation |
|---|---|
| A read path shows a masked value (new endpoint, join, projection, or an unconverted old check) | `masked` is `hidden` in `EffectiveAccess.columns`, so unconverted paths stay closed; only listed choke points render masks; canary sweep fails the build on a leak |
| Inference through filter, sort, facet, group, count, search, error text | refused on masked columns; search excludes them; errors omit values |
| Length or class leak from the mask | fixed 10-character width; email hides the domain; reveal bounded to 4 characters and at most half the value |
| Write-back of the masked string | masked is not writable |
| Calc column recomputes a masked input into a readable output | calc capped to `hidden`; `calcHiddenOverride` refused or ineffective while the calc reads a masked column (an override would be an unmask bypass) |
| State lock raises masked to read | locks only lower; min over the four-rank order; unit test |
| Automation or a designer exfiltrates through a template | publish needs `read`+ on any masked column the artifact reads |
| API key or break-glass reads raw | keys and break-glass honour masking (section 5) |
| Self-service lift (`manage_access`) or self-grant of `unmask_data` (`manage_roles`) | audited lift entries; self-grant refused |
| Unmask used casually / bulk scraping | permission, reason, rate limit via `ratelimit.service`, one cell per call, audit-first, denied attempts audited, metric |
| Value in a log, cache, idempotency record or the reason | audit never holds the value; reason may not contain it; `no-store`; route excluded from idempotency and logging |
| Role stacking surprise | highest level wins, documented; `explain` says "masked via role X" |
| Reason spam / PII | length bounds; UI warns not to paste the value |

**Test strategy (failing-first).**
1. Unit: `maskValue` (every kind, fixed width, short values, unicode, null/empty); levels (rank, max over roles, never derived, capped columns refuse masked, **an unknown future level resolves `hidden`**); state-lock merge (`read` lock never raises `masked`); `calcCapped` with a masked input.
2. **Canary sweep** (integration): seed a unique canary string in a masked column, give a role `masked`, call **every route and every non-HTTP output in the section 5 matrix** as that role (and as an API key and a break-glass reader) and assert the canary appears in none; where the path renders masks, assert the mask. The list is data in one file. A meta-test diffs the HTTP route table against it. **Non-HTTP outputs are listed too** (review M5): emails and WhatsApp bodies, function bindings, payments payloads, report snapshots, `row_history` / `audit_log` served via `view_audit`, run-move diffs; each has a test that renders it and greps for the canary.
3. Oracles: filter / sort / facet / group / aggregate on a masked column → `masked_column`; search never matches the canary; unique-violation error has no value.
4. Writes: PATCH with the masked string leaves the value unchanged.
5. Unmask: success audited before the value; no `unmask_data` → 403 + `data.unmask_denied`; level `read` → `not_masked`; `hidden` → 404; out-of-scope row → 404; short reason and reason containing the value → 422; rate limit → 429 + denied entry; audit failure → no value; idempotency store holds no body; API key refused.
6. Reports: masked viewer refused; masked owner refused at build and refresh.
7. Access changes: lifting a masked column writes `access.mask_lifted`; self-grant of `unmask_data` refused; `calcHiddenOverride` on a calc reading a masked column is refused (`calc_reads_masked`), and an existing override stops lifting the cap when an input becomes masked.
8. Publish check: a rule reading a masked column is refused for a publisher at `masked`.
9. UI: reveal dialog, auto re-mask, keyboard, axe, 375px.

## 9. Open questions for the human

Each has a recommended default; the build follows the default unless the human says otherwise.

1. **API keys and break-glass honour masking?** Recommended: **yes, fail closed** (keys treat any masked-for-some-role column as hidden and cannot unmask in v1; break-glass sees masks unless `includeHidden` was approved).
2. **May a `manage_access` / `manage_roles` holder lift masking for themselves?** Recommended: **no**: lifts are audited (`access.mask_lifted`), and a role edit cannot add `unmask_data` to a role the editor holds (`self_grant_forbidden`).
3. **Do masked-level viewers see reports built by a `read` owner?** Recommended: **refused** (same as hidden today).
4. **Owner.** The owner has full access and can edit access rules, so they could grant themselves anything. Recommended: the owner stays unmasked (no reason, no audit entry). Alternative: apply `masked` to the owner too and make them unmask with a reason. (Admins are not special: they resolve through role grants like anyone, review M3.)
5. **Unmask scope.** One workspace-wide `unmask_data`, or per table/column? Recommended: workspace-wide in v1.
6. **Reason format and rate limits.** Free text 10 to 500 characters; 30/hour and 200/day per actor. Acceptable?

## 10. Build slicing (after acceptance)

One PR each, in order, failing-first, docs under `docs/reference/features/access.md`:
- **A3.1** types (`ColumnAccessLevel`, `MaskSpec`, `maskedColumns`), one rank table, `maskValue`, baseline edits (`column_access` check, `data_columns.mask`, `unmask_data` in the permission and API-key scope lists), resolver, calc and state-lock tests, `applyColumnAccess` at the row-mapper and the list/detail/export/tasks projections, link titles, API-key and break-glass behaviour, canary harness with the first paths.
- **A3.2** `masked_column` refusals (query, views, reports), publish checks, the audit/history inventory and redaction, remaining matrix rows moved from "closed" to "masks" only where reviewed; canary list completed.
- **A3.3** unmask endpoint, `unmask_data`, audit-first, denied-attempt audit, rate limit, idempotency/log exclusion, metric, `access.mask_lifted` and self-grant refusal.
- **A3.4** builder matrix and format picker (builder lane via the coordinator).
- **A3.5** ops masked cell and reveal dialog (L5 ops-ui lane via the coordinator).

Files outside L4 (query, reports, functions, collab, forms, ops, builder) are touched only through the owning lanes via the coordinator.
