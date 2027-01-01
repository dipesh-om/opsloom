"use client";

// A connector's call ledger (`GET /v1/connectors/:id/calls`, newest first, keyset pages). Every cell is plain text: the
// operation key, the context and the error come from the server and are never rendered as HTML.
import * as React from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { ActivityIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import type { IntegrationCallDTO, Page } from "@wb/types";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { cleanText } from "@/components/connections/config-form";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { relativeTime } from "@wb/core/format";
import { durationText } from "./model";
import { OkBadge } from "./shared";

const PAGE = 50;

export function CallsTable({ connectorId }: { connectorId: string }) {
  const platform = usePlatform();
  const calls = useInfiniteQuery({
    queryKey: qk.connectorCalls(connectorId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => platform.get<Page<IntegrationCallDTO>>(`/v1/connectors/${connectorId}/calls`, { limit: PAGE, before: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = calls.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="space-y-2" data-testid="calls-tab">
      <div className="flex justify-end px-4 pt-2">
        <Button size="sm" variant="ghost" onClick={() => void calls.refetch()} disabled={calls.isFetching}>
          <RefreshCwIcon className={calls.isFetching ? "animate-spin" : undefined} />
          Refresh
        </Button>
      </div>
      {calls.isPending ? (
        <div className="space-y-2 p-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-7" />
          ))}
        </div>
      ) : calls.isError ? (
        <p className="p-4 text-sm text-destructive">{describeError(calls.error).title}</p>
      ) : rows.length === 0 ? (
        <EmptyState className="py-16" icon={<ActivityIcon />} title="No calls" description="Calls appear here when forms, workflows or the test console run an operation." />
      ) : (
        <>
          <Table data-testid="calls-table">
            <TableHeader>
              <TableRow>
                <TableHead className="w-28 pl-4">When</TableHead>
                <TableHead>Operation</TableHead>
                <TableHead>Context</TableHead>
                <TableHead>By</TableHead>
                <TableHead className="w-20">Result</TableHead>
                <TableHead className="w-16 text-right">Status</TableHead>
                <TableHead className="w-20 text-right">Time</TableHead>
                <TableHead className="pr-4">Error</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((c) => (
                <TableRow key={c.id} data-testid="call-row">
                  <TableCell className="py-1.5 pl-4 text-xs text-muted-foreground">{relativeTime(c.createdAt)}</TableCell>
                  <TableCell className="py-1.5 font-mono text-xs">
                    <span className="text-muted-foreground">{cleanText(c.connectorKey, 80)}.</span>
                    {cleanText(c.operationKey, 80)}
                  </TableCell>
                  <TableCell className="py-1.5">
                    <Badge variant="outline" data-testid="call-context" className="h-4 px-1 text-[10px] font-normal">
                      {cleanText(c.context, 40)}
                    </Badge>
                  </TableCell>
                  <TableCell className="py-1.5 font-mono text-xs">{c.actorId ? c.actorId.slice(0, 8) : "-"}</TableCell>
                  <TableCell className="py-1.5">
                    <OkBadge ok={c.ok} />
                  </TableCell>
                  <TableCell className="py-1.5 text-right font-mono text-xs tabular-nums">{c.statusCode ?? "-"}</TableCell>
                  <TableCell className="py-1.5 text-right text-xs text-muted-foreground tabular-nums">{durationText(c.durationMs)}</TableCell>
                  <TableCell className="max-w-72 truncate py-1.5 pr-4 text-xs text-destructive" title={c.error ? cleanText(c.error, 300) : undefined}>
                    {c.error ? cleanText(c.error, 300) : ""}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {calls.hasNextPage && (
            <div className="flex justify-center pb-4">
              <Button size="sm" variant="outline" disabled={calls.isFetchingNextPage} onClick={() => void calls.fetchNextPage()}>
                {calls.isFetchingNextPage && <Loader2Icon className="animate-spin" />}
                Older calls
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
