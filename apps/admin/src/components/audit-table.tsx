"use client";

import * as React from "react";
import { PlatformAuditEntryDTOSchema, type PlatformAuditEntryDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { DataGrid, type DataGridColumn } from "@wb/ui/blocks/data-grid";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { AuditExportDialog } from "@wb/core/audit-export-dialog";
import { errorMessage } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { usePagedList } from "@/lib/paged";

const COLUMNS: DataGridColumn<PlatformAuditEntryDTO>[] = [
  { id: "at", header: "When", width: 170, accessor: (e) => formatDateTime(e.createdAt) },
  { id: "actor", header: "Actor", width: 220, accessor: (e) => e.actorEmail ?? "system" },
  { id: "action", header: "Action", width: 230, accessor: (e) => e.action, className: "font-mono" },
  { id: "workspace", header: "Workspace", width: 170, accessor: (e) => e.workspaceSlug ?? "" },
  { id: "target", header: "Target", width: 220, accessor: (e) => (e.targetId ? `${e.targetType} ${e.targetId}` : e.targetType) },
  { id: "reason", header: "Reason", width: 360, accessor: (e) => e.reason ?? "" },
];

function useDebounced(value: string, ms = 300): string {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value.trim()), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** A filter with a short label that stays visible while typing (a placeholder vanishes as soon as there is text). */
function FilterField({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <label className="flex w-full min-w-0 max-w-full flex-col sm:w-auto gap-1 text-xs font-medium text-muted-foreground">
      <span>
        {label.split(" ").map((word, i) => (
          <React.Fragment key={i}>
            {i > 0 && " "}
            <span className={i > 0 ? "ml-0.5 inline-block" : undefined}>{word}</span>
          </React.Fragment>
        ))}
      </span>
      <Input aria-label={label} className="w-full text-sm sm:w-56 font-normal text-foreground pointer-coarse:min-h-11" placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

export function AuditTable() {
  const [action, setAction] = React.useState("");
  const [actor, setActor] = React.useState("");
  const [workspace, setWorkspace] = React.useState("");
  const q = { action: useDebounced(action) || undefined, actor: useDebounced(actor) || undefined, workspace: useDebounced(workspace) || undefined };
  const list = usePagedList("/v1/platform/audit", q, PlatformAuditEntryDTOSchema);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <FilterField label="Action prefix" value={action} onChange={setAction} placeholder="e.g. platform.workspace." />
        <FilterField label="Actor" value={actor} onChange={setActor} placeholder="Actor user id" />
        <FilterField label="Workspace" value={workspace} onChange={setWorkspace} placeholder="Workspace id" />
        <div className="ml-auto">
          <AuditExportDialog path="/v1/platform/audit/export" filters={{ action, actor, workspace }} fallbackName="platform-audit" />
        </div>
      </div>
      {list.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(list.error)}</p> : null}
      <div className="flex h-[min(70vh,40rem)] min-h-0 flex-col">
        <DataGrid
          aria-label="Platform audit log"
          columns={COLUMNS}
          data={list.items}
          getRowId={(e) => e.id}
          loading={list.loading}
          hasMore={list.hasMore}
          loadingMore={list.loadingMore}
          onLoadMore={list.loadMore}
          emptyState={<EmptyState title="No audit entries" description="Nothing matches these filters." />}
        />
      </div>
      {list.hasMore && (
        <div>
          <Button variant="outline" size="sm" onClick={list.loadMore} disabled={list.loadingMore}>
            {list.loadingMore ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
    </div>
  );
}
