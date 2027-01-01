"use client";

import * as React from "react";
import { PlatformHttpError, type ColumnDTO, type RowDetailDTO } from "@wb/types";
import Link from "next/link";
import { ChevronLeftIcon } from "lucide-react";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Skeleton } from "@wb/ui/components/skeleton";
import { canSeeRecord, useTableMeta, useViewAs, ViewAsBanner, ViewAsControl } from "@wb/core/table-grid";
import { tk } from "@wb/core/table-grid/keys";
import { useOps } from "@/components/ops-context";
import { AssigneesControl } from "./assignees-control";
import { clearTabHash, CollabPanel, subscribeHash, TAB_LABELS, writeTabHash, useTabCounts } from "./collab-panel";
import { useRowDetail } from "./collab-data";
import { useRecordChanges } from "./use-record-changes";
import { DetailsPanel } from "./details-panel";
import { LinksPanel } from "./links-panel";
import { RelatedPanel } from "./related-panel";
import { RecordActionBar } from "./record-action-bar";
import { RecordHeader, useRecordActions } from "./record-header";
import { isConversationTab, NARROW_TABS, narrowTabFromHash, type NarrowTab } from "./record-tabs";
import { useIsNarrow } from "./use-narrow";
import { WorkflowPanels } from "./workflow-panel";

/**
 * One record. Loads `RowDetailDTO` and hosts the header, the details and links, and the Workflows section (one panel
 * per status column) and the collaboration column (follow, assignees and the tabs).
 */
export function RecordPage({ tableId, rowId }: { tableId: string; rowId: string }) {
  const { seg, workspaceName } = useOps();
  const detail = useRowDetail(tableId, rowId);
  const view = useViewAs(tableId, rowId);
  const meta = useTableMeta(tableId);
  // the way back to the list (on a phone the only other way is the Back gesture)
  const crumbs = (last: string) => [{ label: workspaceName, href: `/${seg}` }, { label: meta.data?.name ?? "Table", href: `/${seg}/t/${tableId}` }, { label: last }];
  // view as: every panel reads `detail.access`, so the subject's (read-only) access replaces it
  // (never the caller's own access while a subject is chosen: see `view.screen`)
  const d = React.useMemo(() => (view.screen === "own" ? detail.data : detail.data && view.access ? { ...detail.data, access: { ...view.access, transitions: {}, scoped: {} } } : undefined), [detail.data, view.access, view.screen]);
  const detailKey = React.useMemo(() => [...tk.row(tableId, rowId), "detail"] as const, [tableId, rowId]);
  useRecordChanges(tableId, rowId, detailKey);

  const narrow = useIsNarrow();

  if (detail.isError) {
    const missing = detail.error instanceof PlatformHttpError && detail.error.status === 404;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader crumbs={crumbs("Record")} />
        <ErrorState
          title={missing ? "This record does not exist or you cannot see it" : "The record could not be loaded"}
          onRetry={missing ? undefined : () => void detail.refetch()}
          retrying={detail.isFetching}
          action={<Link href={`/${seg}/t/${tableId}`} className="text-sm text-primary hover:underline">Back to table</Link>}
        />
      </div>
    );
  }
  if (view.target && view.screen !== "preview") {
    // the subject's access is loading or could not be loaded: only the banner (with Exit), no record, no editors
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader crumbs={crumbs("Record")} />
        <ViewAsBanner tableId={tableId} view={view} />
        {view.screen === "loading" && <Skeleton className="m-4 h-32" />}
      </div>
    );
  }
  if (view.target && d && !canSeeRecord(d.access)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader crumbs={crumbs(d.row.displayId)} />
        <ViewAsBanner tableId={tableId} view={view} />
        <p data-testid="view-as-cannot-see" className="p-4 text-sm text-muted-foreground">{view.target.name} cannot see this record.</p>
      </div>
    );
  }
  if (!d) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PageHeader crumbs={crumbs("Record")} />
        <Skeleton className="mx-4 mt-4 h-8 w-2/3" />
        <div className="m-4 grid gap-3 sm:grid-cols-2">
          {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-9" />)}
        </div>
      </div>
    );
  }
  return <LoadedRecord tableId={tableId} rowId={rowId} detail={d} detailKey={detailKey} view={view} crumbs={crumbs(d.row.displayId)} backLabel={meta.data?.name ?? "Table"} backHref={`/${seg}/t/${tableId}`} narrow={narrow} />;
}

/**
 * The loaded record. The take-action state lives HERE, once (`useRecordActions`): the header (from `lg`) and the action
 * bar (below) only show its buttons, and its dialog is rendered here, so a form half filled in survives the page
 * crossing 1024px (a rotated tablet, a snapped window) in either direction.
 */
function LoadedRecord({ tableId, rowId, detail: d, detailKey, view, crumbs, backLabel, backHref, narrow }: { tableId: string; rowId: string; detail: RowDetailDTO; detailKey: readonly unknown[]; view: ReturnType<typeof useViewAs>; crumbs: { label: string; href?: string }[]; backLabel: string; backHref: string; narrow: boolean }) {
  const readOnly = !!view.target;
  const actions = useRecordActions({ tableId, detail: d, readOnly });
  const statusColumns = d.columns.filter((c) => c.type === "status" && d.access.columns[c.key] !== "hidden");
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader crumbs={crumbs}>
        <ViewAsControl view={view} />
      </PageHeader>
      <ViewAsBanner tableId={tableId} view={view} />
      {/* the header collapses the crumbs on a phone: keep a way back to the list in reach */}
      <Link href={backHref} className="flex min-h-11 items-center gap-1 px-4 text-sm text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring sm:hidden">
        <ChevronLeftIcon className="size-4" aria-hidden />
        {backLabel}
      </Link>
      <RecordHeader tableId={tableId} detail={d} detailKey={detailKey} readOnly={readOnly} actions={narrow ? undefined : actions} />
      <RecordBody tableId={tableId} rowId={rowId} detail={d} detailKey={detailKey} readOnly={readOnly} statusColumns={statusColumns} canAssign={d.access.actions.includes("assign") && !view.target} narrow={narrow} />
      {narrow && <RecordActionBar actions={actions} />}
      {actions.dialog}
    </div>
  );
}

/**
 * Positioning matters here: the details fields each carry a visually hidden `sr-only` live region (`position: absolute`).
 * An overflow scroller that is not itself positioned does not contain them, so their containing block was `<main>`, whose
 * scrollable area grew by the scroller's hidden height and the whole page scrolled away into blank space. Every scroller of
 * the record body is therefore `relative`.
 *
 * The two panes. One tree at every width, switched with CSS, so crossing 1024px (a rotated phone) or changing tab never
 * remounts a pane and an open editor, a pending save or a half-written comment survives. From `lg` both panes show side
 * by side and the tab row is hidden. Below it the row of five tabs (Details, Activity, Comments, Notes, Attachments)
 * shows one pane: Details, or the collaboration pane, whose own tab follows the URL hash. A link to `#comments` opens
 * its tab and choosing a conversation tab writes the hash, as the wide layout's collaboration tabs do. Below `lg` the
 * assignees sit at the top of Details instead of the rail, and related groups with nothing in them are hidden.
 */
function RecordBody({ tableId, rowId, detail, detailKey, readOnly, statusColumns, canAssign, narrow }: { tableId: string; rowId: string; detail: RowDetailDTO; detailKey: readonly unknown[]; readOnly: boolean; statusColumns: ColumnDTO[]; canAssign: boolean; narrow: boolean }) {
  const hash = React.useSyncExternalStore(subscribeHash, () => window.location.hash, () => "");
  // The tab is the hash's (none, or an unknown one, is Details). Choosing Details clears the hash, so a link to `#comments`
  // afterwards is a change of hash again and opens its tab.
  const tab = narrowTabFromHash(hash);
  // a tab opened by a link or by Back may sit half off the edge of the 390px row
  React.useEffect(() => {
    document.getElementById(`record-tab-${tab}`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tab]);
  const counts = useTabCounts(tableId, rowId, detail);
  const choose = (t: NarrowTab) => {
    if (isConversationTab(t)) writeTabHash(t);
    else clearTabHash();
    document.getElementById(`record-tab-${t}`)?.focus();
  };
  const move = (e: React.KeyboardEvent, from: NarrowTab) => {
    const last = NARROW_TABS.length - 1;
    const i = NARROW_TABS.indexOf(from);
    const next = e.key === "ArrowRight" ? Math.min(last, i + 1) : e.key === "ArrowLeft" ? Math.max(0, i - 1) : e.key === "Home" ? 0 : e.key === "End" ? last : -1;
    if (next < 0) return;
    e.preventDefault();
    choose(NARROW_TABS[next]!);
  };
  const assignees = <AssigneesControl tableId={tableId} rowId={rowId} assignees={detail.assignees} statusColumns={statusColumns} canAssign={canAssign} />;
  return (
    <>
      <div role="tablist" aria-label="Record sections" className="flex shrink-0 overflow-x-auto border-b lg:hidden">
        {NARROW_TABS.map((t) => {
          const count = isConversationTab(t) ? counts[t] : undefined;
          return (
            <button key={t} type="button" role="tab" id={`record-tab-${t}`} aria-selected={tab === t} aria-controls={t === "details" ? "record-panel-details" : "record-panel-conversation"} tabIndex={tab === t ? 0 : -1} onClick={() => choose(t)} onKeyDown={(e) => move(e, t)} className="min-h-11 shrink-0 border-b-2 border-transparent px-3 py-2 text-sm font-medium whitespace-nowrap text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring aria-selected:border-primary aria-selected:text-foreground">
              {t === "details" ? "Details" : TAB_LABELS[t]}
              {!!count && <span className="ml-1 text-muted-foreground">{count}</span>}
            </button>
          );
        })}
      </div>
      <div data-testid="record-body" className="relative flex min-h-0 flex-1 flex-col lg:flex-row">
        <div id="record-panel-details" role="tabpanel" aria-labelledby="record-tab-details" className={`relative min-h-0 flex-1 overflow-y-auto lg:block ${tab === "details" ? "block" : "hidden"}`}>
          {narrow && <div className="flex flex-wrap items-center gap-3 border-b px-3 py-2">{assignees}</div>}
          <DetailsPanel tableId={tableId} detail={detail} detailKey={detailKey} />
          <WorkflowPanels key={`wf-${rowId}`} tableId={tableId} detail={detail} readOnly={readOnly} />
          <div className="px-4 pb-3">
            <LinksPanel key={`links-${rowId}`} rowId={rowId} detail={detail} preview={readOnly} />
          </div>
          <div className="space-y-3 px-4 pb-3">
            <RelatedPanel key={rowId} tableId={tableId} rowId={rowId} detail={detail} preview={readOnly} hideEmpty={narrow} />
          </div>
        </div>
        <div id="record-panel-conversation" role="tabpanel" aria-labelledby={`record-tab-${isConversationTab(tab) ? tab : "activity"}`} className={`relative min-h-0 flex-1 flex-col lg:flex lg:w-[380px] lg:flex-none lg:border-l ${tab === "details" ? "hidden" : "flex"}`}>
          <div data-testid="record-collab" className="flex min-h-0 flex-1 flex-col">
            {!narrow && <div className="flex flex-wrap items-center gap-3 border-b px-3 py-2">{assignees}</div>}
            <CollabPanel tableId={tableId} rowId={rowId} detail={detail} readOnly={readOnly} previewColumns={readOnly ? detail.access.columns : undefined} />
          </div>
        </div>
      </div>
    </>
  );
}
