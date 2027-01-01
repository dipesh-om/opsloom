"use client";

import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { UploadIcon, XIcon } from "lucide-react";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { opsRowLink, type ColumnDTO, type RowDTO, type RuleExplainRequest } from "@wb/types";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Button } from "@wb/ui/components/button";
import { stateOfView, TableGrid, useMyAccess, type StateChangeOptions, useTableMeta, WaitingProvider, waitingByRow, type WaitingActions, useTableState, useViewAs, ViewAsBanner, ViewAsControl, ViewsMenu } from "@wb/core/table-grid";
import type { TableViewState } from "@wb/core/table-grid/state";
import { useOps } from "@/components/ops-context";
import { CountPills } from "./count-pills-strip";
import { pillsColumn } from "./count-pills";
import { ImportDrawer } from "./import-drawer";
import { showImport } from "./import-access";
import { NewRowDrawer } from "./new-row-drawer";
import { TableCards } from "./table-cards";
import { ExplainCell, ExplainSheet } from "./explain-sheet";
import { usePageTitle } from "@/components/use-page-title";
import { useCsvSyncs } from "./use-csv-syncs";
import { useTaskCounts } from "@/components/shell/use-workspace-data";
import { useTakeTask } from "@/components/tasks/task-row";
import { lookupItems, tableReadNeeded } from "./table-tasks";
import { useWaitingRows } from "./use-waiting-rows";
import { WaitingChip } from "./waiting-chip";
import { isWaitingOnMe, withoutWaiting } from "./waiting-filter";

const PHONE_QUERY = "(max-width: 767px)";
const subscribePhone = (cb: () => void) => {
  const mql = window.matchMedia(PHONE_QUERY);
  mql.addEventListener("change", cb);
  return () => mql.removeEventListener("change", cb);
};
/** Below 768px (the grid's breakpoint); null on the server and before the first client render, so neither layout flashes. */
function usePhone(): boolean | null {
  return React.useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE_QUERY).matches, () => null);
}

/**
 * One table: header with breadcrumbs, the saved views and the grid. The view state (filters, sort, search, saved view)
 * lives in the URL (`?f= &s= &q= &v=`) and in the caller's saved state for this table; every filter, sort or view
 * change is a history entry, so Back returns to the previous one (`useTableState`).
 */
export function TablePage({ tableId }: { tableId: string }) {
  // a new table is a new state (the hook resolves it once per mount)
  return <TablePageInner key={tableId} tableId={tableId} />;
}

function TablePageInner({ tableId }: { tableId: string }) {
  const { seg, workspaceName, workspaceId, role, permissions } = useOps();
  const router = useRouter();
  const meta = useTableMeta(tableId);
  usePageTitle(meta.data?.name);
  const { state, setState, ready, notice, dismissNotice } = useTableState(tableId);
  const view = useViewAs(tableId);
  const myAccess = useMyAccess(tableId);
  const pathname = usePathname();
  const search = useSearchParams();
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [importOpen, setImportOpen] = React.useState(false);
  // a phone gets the card list; the "view as" preview keeps the grid (it has its own local state)
  const phone = usePhone();

  const rowHref = React.useCallback((t: string, r: string) => opsRowLink(seg, t, r), [seg]);
  const onStateChange = React.useCallback((next: TableViewState, o?: StateChangeOptions) => setState(next, o), [setState]);
  // rule markers on every cell; Explain on calculated cells, not in a "view as" preview (the route answers with the
  // caller's own access, not the subject's)
  const [explain, setExplain] = React.useState<{ request: RuleExplainRequest; label: string } | null>(null);
  const previewing = !!view.target;

  // The rows waiting on me: the actions on a waiting row's Status cell come from the shell's first page of tasks when it holds every
  // task of the workspace, else from ONE read of this table's tasks (my-tasks?table=, all pages: no request per row, and a row is found
  // however many tasks I have elsewhere); the "Waiting on me" filter (?waiting=me) sends the same read's row ids as `rowIds`.
  const tasks = useTaskCounts(workspaceId);
  const waitingOn = !previewing && isWaitingOnMe(search);
  const tableRead = tableReadNeeded({ previewing, waitingFilterOn: waitingOn, shellHasMore: tasks.data?.hasMore });
  const waitingRows = useWaitingRows(workspaceId, tableId, tableRead);
  const taking = useTakeTask();
  const takeRef = React.useRef(taking.take);
  React.useEffect(() => {
    takeRef.current = taking.take;
  });
  const waiting = React.useMemo<WaitingActions | null>(() => {
    if (previewing) return null; // a "view as" preview never acts
    const byRow = waitingByRow(lookupItems({ tableRead, tableItems: waitingRows.data?.items, shellItems: tasks.data?.items }), tableId);
    return {
      find: (rowId, statusColumnId) => byRow.get(`${rowId}:${statusColumnId}`),
      filterOn: waitingOn,
      tasksLoaded: tableRead ? !waitingRows.isPending : !tasks.isPending,
      take: (task, transition) => void takeRef.current(task, transition),
    };
  }, [previewing, waitingOn, tableRead, waitingRows.data?.items, waitingRows.isPending, tasks.data?.items, tasks.isPending, tableId]);
  const clearWaiting = React.useCallback(() => {
    const qs = withoutWaiting(window.location.search).toString();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  }, [router, pathname]);
  const rowIds = waitingOn && waitingRows.data ? waitingRows.data.ids : undefined;
  const subsetChip = waitingOn ? <WaitingChip onClear={clearWaiting} /> : undefined;
  // the count-pills strip (CE-O5): its own filter state is the page's, so not in a 'view as' preview (that grid keeps local state)
  const pills = !previewing && myAccess.data ? pillsColumn(meta.data?.settings.countPills, meta.data?.columns ?? [], myAccess.data) : null;
  const decorateCell = React.useCallback(
    (row: RowDTO, column: ColumnDTO, content: React.ReactNode) => (
      <ExplainCell row={row} column={column} content={content} onExplain={previewing ? undefined : (request, label) => setExplain({ request, label })} />
    ),
    [previewing],
  );

  // the Import button: only for someone holding an import right, on a live table with a CSV sync (the server checks the rest)
  const archived = !!meta.data?.archivedAt;
  const mayTry = meta.isSuccess && showImport({ permissions, role, csvSyncs: 1, viewAs: false, archived, listFailed: false, access: myAccess.data ?? null });
  const csv = useCsvSyncs(tableId, workspaceId, mayTry);
  const canImport = showImport({ permissions, role, csvSyncs: csv.syncs.length, viewAs: previewing, archived, listFailed: csv.failed, access: myAccess.data ?? null });

  return (
    <WaitingProvider value={waiting}>
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        crumbs={[{ label: workspaceName, href: `/${seg}` }, { label: meta.data?.name ?? "Table" }]}
        // Import is a priority-2 action: on a narrow header it moves into "More" so it never squeezes the table's title
        actionItems={
          canImport
            ? [
                {
                  id: "import",
                  priority: 2,
                  label: "Import",
                  icon: <UploadIcon />,
                  onSelect: () => setImportOpen(true),
                  content: (
                    <Button type="button" size="sm" variant="outline" data-testid="import-button" onClick={() => setImportOpen(true)}>
                      <UploadIcon /> Import
                    </Button>
                  ),
                },
              ]
            : undefined
        }
      >
        <ViewAsControl view={view} />
        {ready && !view.target && <ViewsMenu tableId={tableId} state={state} onSelect={(view) => setState(view ? stateOfView(view) : { filters: [], sorts: [], search: null, viewId: null, groupBy: state.groupBy })} />}
      </PageHeader>
      <ViewAsBanner tableId={tableId} view={view} />
      {notice && (
        <div role="status" className="flex items-center gap-2 border-b bg-muted px-3 py-1.5 text-sm">
          <span>{notice}</span>
          <button type="button" aria-label="Dismiss notice" className="-my-1 inline-flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent max-sm:-my-3 max-sm:size-11" onClick={dismissNotice}>
            <XIcon className="size-3.5" />
          </button>
        </div>
      )}
      {pills && ready && view.screen !== "loading" && <CountPills tableId={tableId} column={pills} state={state} onStateChange={onStateChange} />}
      <div className="flex min-h-0 flex-1 flex-col">
        {view.screen === "error" || phone === null ? null : phone && !view.target && ready && view.screen !== "loading" ? (
          waitingOn && !waitingRows.data ? (
            waitingRows.isError ? <p role="alert" className="px-3 py-6 text-sm text-destructive">The rows waiting on you could not be loaded.</p> : <p className="px-3 py-6 text-sm text-muted-foreground">Loading…</p>
          ) : rowIds?.length === 0 ? (
            <NothingWaiting onShowAll={clearWaiting} />
          ) : (
            <TableCards tableId={tableId} state={state} onStateChange={onStateChange} rowHref={rowHref} onNewRow={() => setDrawerOpen(true)} rowIds={rowIds} subsetChip={subsetChip} />
          )
        ) : ready && view.screen !== "loading" && waitingOn && !waitingRows.data ? (
          waitingRows.isError ? <p role="alert" className="px-3 py-6 text-sm text-destructive">The rows waiting on you could not be loaded.</p> : <p className="px-3 py-6 text-sm text-muted-foreground">Loading…</p>
        ) : ready && view.screen !== "loading" && rowIds?.length === 0 ? (
          <NothingWaiting onShowAll={clearWaiting} />
        ) : ready && view.screen !== "loading" ? (
          <TableGrid
            // a new subject starts from a clean grid: no draft row or pending conflict of the previous view survives
            key={view.param ?? "own"}
            tableId={tableId}
            idLinks
            state={state}
            onStateChange={onStateChange}
            // view as: their access and their rows; the preview never writes
            accessOverride={view.access}
            viewAs={view.param}
            readOnly={!!view.target}
            onOpenRow={(rowId) => router.push(opsRowLink(seg, tableId, rowId))}
            rowHref={rowHref}
            onNewRowInForm={() => setDrawerOpen(true)}
            decorateCell={decorateCell}
            rowIds={rowIds}
            subsetChip={subsetChip}
          />
        ) : (
          <p className="px-3 py-6 text-sm text-muted-foreground">Loading…</p>
        )}
      </div>
      {taking.error && <p role="alert" className="px-3 py-1 text-sm text-destructive">{taking.error}</p>}
      {taking.dialog}
      <NewRowDrawer tableId={tableId} open={drawerOpen} onOpenChange={setDrawerOpen} />
      {canImport && <ImportDrawer tableId={tableId} syncs={csv.syncs} open={importOpen} onOpenChange={setImportOpen} />}
      <ExplainSheet request={explain?.request ?? null} label={explain?.label} onClose={() => setExplain(null)} />
    </div>
    </WaitingProvider>
  );
}

/** The filter is on and nothing waits on the user in this table (the last one is done, or an old link): say so, and offer the whole table. */
function NothingWaiting({ onShowAll }: { onShowAll(): void }) {
  return (
    <div data-testid="nothing-waiting" className="flex flex-col items-center">
      <WaitingChip onClear={onShowAll} />
      <EmptyState
        className="py-16"
        title="Nothing is waiting on you here"
        description="No row of this table has a task for you."
        action={
          <Button type="button" variant="outline" onClick={onShowAll}>
            Show all rows
          </Button>
        }
      />
    </div>
  );
}
