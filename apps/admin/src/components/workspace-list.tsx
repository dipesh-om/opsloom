"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { PlatformWorkspaceSummaryDTOSchema, WorkspaceStatusEnum, type PlatformWorkspaceSummaryDTO } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { DataGrid, type DataGridColumn } from "@wb/ui/blocks/data-grid";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { formatCount, formatDateTime, formatUsage } from "@/lib/format";
import { errorMessage } from "@/lib/errors";
import { usePagedList } from "@/lib/paged";
import { StatusBadge } from "./status-badge";

const COLUMNS: DataGridColumn<PlatformWorkspaceSummaryDTO>[] = [
  { id: "name", header: "Name", width: 200, accessor: (w) => w.name },
  { id: "slug", header: "Slug", width: 160, priority: "low", accessor: (w) => w.slug, className: "font-mono" },
  { id: "status", header: "Status", width: 110, cell: ({ row }) => <StatusBadge status={row.status} /> },
  { id: "owner", header: "Owner", width: 220, accessor: (w) => w.ownerEmail },
  { id: "members", header: "Members", width: 90, align: "right", accessor: (w) => formatCount(w.memberCount) },
  { id: "rows", header: "Rows today", width: 170, align: "right", accessor: (w) => formatUsage(w.usage.rowsToday, w.quotas.rowsPerDay) },
  { id: "runs", header: "Runs last hour", width: 150, align: "right", accessor: (w) => formatUsage(w.usage.runsLastHour, w.quotas.runsPerHour) },
  { id: "syncs", header: "Syncs", width: 110, priority: "low", align: "right", accessor: (w) => formatUsage(w.usage.syncs, w.quotas.maxSyncs) },
  { id: "queue", header: "Queue", width: 80, priority: "low", align: "right", accessor: (w) => formatCount(w.queueDepth) },
  { id: "created", header: "Created", width: 160, priority: "low", accessor: (w) => formatDateTime(w.createdAt) },
];

export function WorkspaceList({ initialStatus = "all" }: { initialStatus?: string }) {
  const router = useRouter();
  const [search, setSearch] = React.useState("");
  const [q, setQ] = React.useState("");
  const [status, setStatus] = React.useState<string>(initialStatus);
  // the overview tile links here with ?status=; follow it when the URL changes while the page stays mounted
  const [seenStatus, setSeenStatus] = React.useState(initialStatus);
  if (seenStatus !== initialStatus) {
    setSeenStatus(initialStatus);
    setStatus(initialStatus);
  }
  React.useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const list = usePagedList(
    "/v1/platform/workspaces",
    { q: q || undefined, status: status === "all" ? undefined : status },
    PlatformWorkspaceSummaryDTOSchema,
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Search workspaces"
          className="w-72 pointer-coarse:min-h-11"
          placeholder="Name or slug prefix, or exact owner email"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-40 pointer-coarse:min-h-11" aria-label="Status filter">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            {WorkspaceStatusEnum.options.map((s) => (
              <SelectItem key={s} value={s}>
                {s}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {list.error ? (
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(list.error)}
        </p>
      ) : null}
      <div className="flex h-[min(70vh,40rem)] min-h-0 flex-col">
        <DataGrid
          aria-label="Workspaces"
          columns={COLUMNS}
          data={list.items}
          getRowId={(w) => w.id}
          loading={list.loading}
          hasMore={list.hasMore}
          loadingMore={list.loadingMore}
          onLoadMore={list.loadMore}
          onRowOpen={(w, o) => (o.newTab ? window.open(`/workspaces/${w.id}`, "_blank") : router.push(`/workspaces/${w.id}`))}
          rowLabel={(w) => w.slug}
          emptyState={<EmptyState title="No workspaces match" description="Try a different search or status." />}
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
