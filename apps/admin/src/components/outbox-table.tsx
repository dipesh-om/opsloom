"use client";

import * as React from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { OutboxBacklogDTOSchema, type QueueName } from "@wb/types";
import { z } from "zod";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { usePlatform } from "@wb/core/platform/react";
import { errorMessage } from "@/lib/errors";
import { formatAge, formatCount } from "@/lib/format";
import { laggingCount, lagTone } from "@/lib/usage";

const WORK_QUEUES: readonly Exclude<QueueName, "wb_dlq" | "inflow_dlq">[] = ["wb_jobs", "wb_events", "inflow_jobs", "wb_maintenance", "wb_platform"];
const ALL = "all";
const LIMIT = 100;

/** Pending and dispatched outbox messages per workspace and queue: counts and ages only, busiest first. */
export function OutboxTable() {
  const client = usePlatform();
  const [queue, setQueue] = React.useState<string>(ALL);
  const q = useQuery({
    queryKey: ["platform", "outbox", queue],
    queryFn: async () =>
      z.array(OutboxBacklogDTOSchema).parse(
        await client.get<unknown>("/v1/platform/outbox", { limit: LIMIT, ...(queue === ALL ? {} : { queue }) }),
      ),
  });
  const rows = q.data ?? [];
  return (
    <div className="grid gap-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid w-64 gap-1">
          <label htmlFor="outbox-queue" className="text-xs font-medium text-muted-foreground">Queue</label>
          <Select value={queue} onValueChange={setQueue}>
            <SelectTrigger id="outbox-queue" className="w-full pointer-coarse:min-h-11">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All queues</SelectItem>
              {WORK_QUEUES.map((w) => (
                <SelectItem key={w} value={w}>{w}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button variant="outline" onClick={() => void q.refetch()} disabled={q.isFetching} className="min-h-11 sm:min-h-0">
          {q.isFetching ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
      {q.error ? (
        <p role="alert" className="text-sm text-destructive">{errorMessage(q.error)}</p>
      ) : q.isPending ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : rows.length === 0 ? (
        <EmptyState title="Outbox is empty" description="No workspace has pending or dispatched outbox messages." />
      ) : (
        <>
          <p className="text-sm text-muted-foreground" data-testid="outbox-summary">
            {formatCount(rows.length)} workspace queue{rows.length === 1 ? "" : "s"} with messages; {formatCount(laggingCount(rows))} lagging a minute or more.{rows.length >= LIMIT ? ` Showing the busiest ${LIMIT}; filter by queue to narrow it.` : ""}
          </p>
          <Table scrollShadow aria-label="Outbox backlog" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Outbox backlog table" }}>
            <TableHeader>
              <TableRow>
                <TableHead>Workspace</TableHead>
                <TableHead>Queue</TableHead>
                <TableHead className="text-right">Pending</TableHead>
                <TableHead className="text-right">Lag (oldest due)</TableHead>
                <TableHead className="text-right">Dispatched</TableHead>
                <TableHead className="text-right">Oldest dispatched</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={`${r.workspaceId}:${r.queue}`} data-testid={`outbox-${r.workspaceSlug}-${r.queue}`}>
                  <TableCell>
                    <Link href={`/workspaces/${r.workspaceId}`} className="font-mono text-xs underline-offset-4 hover:underline">
                      {r.workspaceSlug}
                    </Link>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{r.queue}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCount(r.pending)}</TableCell>
                  <TableCell className="text-right">
                    <StatusBadge tone={lagTone(r.oldestPendingSeconds)}>{formatAge(r.oldestPendingSeconds)}</StatusBadge>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{formatCount(r.dispatched)}</TableCell>
                  <TableCell className="text-right">{formatAge(r.oldestDispatchedSeconds)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </div>
  );
}
