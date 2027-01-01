Code is the source of truth; details per feature are in `docs/reference/features/ops-ui.md`.

# Ops UI

`apps/ops` is where operators work table rows: modules and tables in a sidebar, a spreadsheet grid, status columns with Take Action, a record page with comments. It holds no business rule. Every request goes to the `/v1` API, which decides access (see [security](security.md)); the UI only hides what the server would refuse.

## One grid, two apps

The grid is `@wb/core/table-grid` (`packages/core/src/table-grid/table-grid.tsx`), not code in the ops app. The builder's Data tab mounts the same component through `apps/builder/src/components/tables/grid-host.tsx`. Why: a second grid would drift on filters, editors and access handling. Host-specific behaviour comes in through props (`rowHref`, `readOnly`, `accessOverride`, `onOpenRow`) and providers, not forks. `@wb/forms` imports `@wb/core`, so core cannot import it back; the host supplies it through `FormsKitProvider` (`forms-kit.tsx`).

Routes: everything under `/[ws]` (`apps/ops/src/app/[ws]`): `/[ws]/tasks`, `/[ws]/runs`, `/[ws]/m/[module]`, `/[ws]/t/[table]`, the record page `/[ws]/t/[table]/r/[row]`. A URL with no page gets the standard Next.js not-found page. The layout gates on login and membership and loads the module list once; pages never call `router.refresh()`, TanStack Query keeps data fresh.

The platform client is `createPlatformClient({client: 'ops'})` (`packages/core/src/platform/client.ts`, mounted by `apps/ops/src/components/platform-provider.tsx`). The token is read from the session per request, and the client carries the read-your-writes LSN (`lsn-cookie.ts`) so a read after a write sees it, even from a replica.

## Data flow of a table page

1. Query state is one object: AND-ed filter items (clauses and OR-groups, at most 50 clauses counting group members, 10 groups), a sort list of up to 3 keys, search, view, group by. It lives in the URL (`f`, `s` as a comma list, `q`, `v`) and, for the user's own layout, in saved user state; saved views are shared. Why URL: links are shareable and reload is lossless.
2. `use-table-query.ts` fetches keyset pages of 100 rows. `use-facets-view.ts` fetches facet lists with the column's own clause removed, so a filter does not hide its own other values.
3. The server compiles filters to SQL under the caller's access. A hidden column in a filter is refused (`hidden_column`); the UI never offers one, and prunes it from a View as preview with a notice.
4. Layout, filter chips and editors are derived from the access returned by the API: a hidden column is absent, a `read` column shows a lock and no editor.

## Multi-sort and OR-groups (analytics Part 1)

Built with PR #114 (`v3-an-views`); reference `docs/reference/features/ops-ui.md` ("Sorting", "Filtering"). Shift-click a header adds the next sort key and the toolbar Sort menu reorders, flips, removes and adds keys (a 4th key, or `row_no` anywhere but last, is refused with a hint). Filter chips show an OR-group as one chip and the filter builder edits groups; saved views, "Save changes" and user state carry the whole list. Why: the server already refuses a hidden column in any key or member, so the UI only mirrors it and prunes what the viewer cannot see. Planned, not built: the "Speed up this sort" button (builder, with the sort index) and the Part 2 report page (table, chart, CSV) from the internal design notes.

## Editing without silent overwrite

- Cell edits are optimistic PATCHes carrying the row `version` the editor opened on (`use-cell-save.ts`, `cell-save.ts`). A stale save gets `version_conflict`; the user chooses "Reload cell" or "Keep mine". Why: two operators editing one record must never lose a value quietly.
- New rows start as a local draft (`draft.ts`) and become a row on save, in the grid or in `apps/ops/src/components/table/new-row-drawer.tsx`.
- A refetch never replaces a cell that has a save in flight, a failed save or an open editor (`mergeRefetchedPages`). A sequence guard drops answers that arrive out of order.

## Take Action

Status columns offer the transitions the caller may take (`take-action-dialog.tsx`). The dialog first does a dry run against the server, shows what would change and which checks fail, then a single-flight Confirm applies it. Why: the engine, not the UI, decides if a transition is allowed, and a double click must not run it twice. The server also re-checks state locks and column levels. See [engine](engine.md).

On the ops table page the Status cell is the pill only and the actions are in one Action column (`action-column.ts` decides the cell: the first non-optional action by column order is the button, the others go under "More actions" grouped by status column, Start comes from the table access's `startable` with no request per row, anything else is empty; `action-cell.tsx` draws it and starts a run). The column is a host-owned (`fixed`) column of the shared DataGrid, drawn only: it is added to what the grid renders, never to the columns list, a saved layout, a view or an export, and `pinnedEnd` is a display state the grid never reports. It is pinned only while the "Waiting on me" filter is on (`actionColumnPlacement`; the filter state travels in the waiting context as `filterOn`), otherwise it is the last column and scrolls; it starts at 180 px (`ACTION_COLUMN_WIDTH`) and is resizable (`resizable` + `onResize` on a `fixed` DataGridColumn: the grid draws the handle, `resizeHandles` puts it on the left edge when the column is pinned at the end and takes the previous column's handle away at that spot, and the new width goes to the host, never to `onLayoutChange`). The host keeps the width per table in `localStorage` (`action-width.ts`), clamped to 129 px (`ACTION_COLUMN_MIN_WIDTH`: the button keeps at least the 64 px of the one-menu fallback beside More, even where More is 44 px under a coarse pointer) up to the grid's maximum; double-click on the handle does nothing. Stacking: a pinned header is z 3 (`PINNED_HEADER_Z`) and an unpinned column's resize handle z 1 (`handleZIndex`), so a column that ends on the pinned column's edge, or sits under it, never takes its handle or is pressed through its header. The named button is the Button's `default` (filled) variant. An optional transition is only ever under "More actions" (never the button); a restart stays on the record page. Start names its column when two or more are bound, and a row with a started column offers no Start until the tasks have loaded (`tasksLoaded`). A long action name is cut by CSS (`min-w-0`, `truncate`) with the full name as `title`; the cell is measured only for that and for the one-menu fallback of a cell that leaves the button under 64 px (`actionLayout`: a pure function of the cell and control widths, so it settles in one pass). There is no sideways reveal scroll: turning the filter on pins the column where it is, and changes the rows only.

## Record page and collaboration

`apps/ops/src/components/record/record-page.tsx` shows details, workflow panel, links, comments, attachments, activity and follow. Attachment downloads ask the API for a signed URL after the row and column checks (storage has no client policy, see [security](security.md#files-and-storage)).

## Realtime

Private topics carry ids only (`packages/core/src/query/broadcast.ts`, `apps/ops/src/components/record/use-record-changes.ts`). `use-table-changes.ts` keeps one reference-counted channel per topic, shared by the grid and the record page; ids are batched with a 300 ms debounce and flushed at most 2 s after the first. On any change the client refetches through the API, which applies access again. After a channel error the hook asks for a full refetch once it rejoins. Why ids only: a leaked or stale event cannot carry data the viewer must not see ([security](security.md#realtime)).

## View as

With `manage_access` a user can preview a role or member (`packages/core/src/table-grid/view-as.ts`, `view-as-bar.tsx`). The client calls `POST /v1/tables/:id/explain` and requests rows with `viewAs=`; the server enforces the permission too. The preview is read-only (every write is off, no export), fails closed while loading (no grid is shown rather than the admin's own access), and never writes the admin's URL state or layout.

## Known gaps

- Saving a shared view drops filters the viewer cannot see; a server-side merge is a Track B task.
- Grouped mode has no bulk selection or inline new row.
- Global search has a 5 s server budget and no signal for skipped tables. Facet and group lists are capped at 200.
- The `@wb/forms` create and edit paths were not run end to end when the feature doc was written.
