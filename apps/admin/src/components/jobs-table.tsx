"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { PlatformJobDTOSchema, QueueNameEnum, RetryJobsResultDTOSchema, type PlatformMeDTO } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Checkbox } from "@wb/ui/components/checkbox";
import { Input } from "@wb/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { usePlatform } from "@wb/core/platform/react";
import { describePlatformError, errorMessage } from "@/lib/errors";
import { formatDateTime } from "@/lib/format";
import { ALL, canManageJobs, chunk, isRetryable, jobFiltersToQuery } from "@/lib/jobs";
import { usePagedList } from "@/lib/paged";
import { ReasonConfirmDialog } from "./reason-confirm-dialog";

const STATUSES = ["pending", "failed", "dead", "done"] as const;

function useDebounced(value: string, ms = 300): string {
  const [v, setV] = React.useState(value);
  React.useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Cross-workspace job list with filters. Bulk retry (reason required) is offered only with `manage_platform_jobs`. */
export function JobsTable({ me }: { me: PlatformMeDTO }) {
  const client = usePlatform();
  const router = useRouter();
  const qc = useQueryClient();
  const canManage = canManageJobs(me);
  const [workspace, setWorkspace] = React.useState("");
  const [kind, setKind] = React.useState("");
  const [status, setStatus] = React.useState<string>(ALL);
  const [queue, setQueue] = React.useState<string>(ALL);
  const [picked, setPicked] = React.useState<Set<string>>(new Set());
  const [open, setOpen] = React.useState(false);

  const query = jobFiltersToQuery({ workspace: useDebounced(workspace), kind: useDebounced(kind), status, queue });
  const list = usePagedList("/v1/platform/jobs", query, PlatformJobDTOSchema);
  const retryable = list.items.filter(isRetryable);
  const visiblePicked = [...picked].filter((id) => list.items.some((j) => j.id === id));
  const allPicked = retryable.length > 0 && retryable.every((j) => picked.has(j.id));

  function toggle(id: string, on: boolean) {
    setPicked((p) => {
      const n = new Set(p);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Workspace id" className="w-64 pointer-coarse:min-h-11" placeholder="Workspace id" value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
        <Input aria-label="Job kind" className="w-44 pointer-coarse:min-h-11" placeholder="Kind" value={kind} onChange={(e) => setKind(e.target.value)} />
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-36 pointer-coarse:min-h-11" aria-label="Status filter">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All statuses</SelectItem>
            {STATUSES.map((s) => (
              <SelectItem key={s} value={s}>
                {s}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={queue} onValueChange={setQueue}>
          <SelectTrigger className="w-40 pointer-coarse:min-h-11" aria-label="Queue filter">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All queues</SelectItem>
            {QueueNameEnum.options.map((q) => (
              <SelectItem key={q} value={q}>
                {q}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {canManage && (
          <Button size="sm" disabled={visiblePicked.length === 0} onClick={() => setOpen(true)}>
            Retry selected ({visiblePicked.length})
          </Button>
        )}
      </div>
      {list.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(list.error)}</p> : null}
      {!list.loading && list.items.length === 0 ? (
        <EmptyState title="No jobs" description="Nothing matches these filters." />
      ) : (
        <Table scrollShadow aria-label="Jobs" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Jobs, scrollable" }}>
          <TableHeader>
            <TableRow>
              {canManage && (
                <TableHead className="w-8">
                  <Checkbox
                    aria-label="Select all retryable jobs"
                    checked={allPicked}
                    onCheckedChange={(c) => setPicked(c === true ? new Set(retryable.map((j) => j.id)) : new Set())}
                  />
                </TableHead>
              )}
              <TableHead>Workspace</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead>Queue</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Attempts</TableHead>
              <TableHead>Error</TableHead>
              <TableHead>Updated</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.items.map((j) => (
              <TableRow key={j.id} data-testid={`job-${j.id}`}>
                {canManage && (
                  <TableCell>
                    <Checkbox
                      aria-label={`Select job ${j.id}`}
                      disabled={!isRetryable(j)}
                      checked={picked.has(j.id)}
                      onCheckedChange={(c) => toggle(j.id, c === true)}
                    />
                  </TableCell>
                )}
                <TableCell className="font-mono text-xs">{j.workspaceSlug}</TableCell>
                <TableCell className="font-mono text-xs">{j.kind}</TableCell>
                <TableCell className="font-mono text-xs">{j.queue}</TableCell>
                <TableCell>
                  <Badge variant={j.status === "dead" ? "destructive" : "secondary"} data-status={j.status}>
                    {j.status}
                  </Badge>
                  {j.deadReason && <span className="ml-1 text-xs text-muted-foreground">{j.deadReason}</span>}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {j.attempts}/{j.maxAttempts}
                </TableCell>
                <TableCell className="max-w-xs truncate text-xs">{j.errorExcerpt ?? j.errorCode ?? ""}</TableCell>
                <TableCell>{formatDateTime(j.updatedAt)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {list.hasMore && (
        <div>
          <Button variant="outline" size="sm" onClick={list.loadMore} disabled={list.loadingMore}>
            {list.loadingMore ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
      <ReasonConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Retry ${visiblePicked.length} job${visiblePicked.length === 1 ? "" : "s"}`}
        description="Failed and dead jobs go back to pending. The reason is saved in the audit log."
        confirmLabel="Retry"
        onConfirm={async ({ reason }) => {
          let retried = 0;
          const skipped: { id: string; code: string }[] = [];
          let failure: unknown = null;
          for (const ids of chunk(visiblePicked)) {
            try {
              const res = RetryJobsResultDTOSchema.parse(await client.post<unknown>("/v1/platform/jobs/retry", { ids, reason }));
              retried += res.retried.length;
              skipped.push(...res.skipped);
              setPicked((p) => new Set([...p].filter((id) => !res.retried.includes(id))));
            } catch (e) {
              failure = e;
              break;
            }
          }
          await qc.invalidateQueries({ queryKey: ["platform", "/v1/platform/jobs"] });
          if (failure) {
            if (retried > 0) toast.warning(`Retried ${retried} before an error; the rest were not retried`);
            throw failure;
          }
          setPicked(new Set());
          if (skipped.length > 0) toast.warning(`Retried ${retried}, skipped ${skipped.length}: ${describePlatformError(skipped[0]!.code)}`);
          else toast.success(`Retried ${retried} job${retried === 1 ? "" : "s"}`);
          router.refresh();
        }}
      />
    </div>
  );
}
