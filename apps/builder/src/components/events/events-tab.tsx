"use client";

import Link from "next/link";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Loader2Icon } from "lucide-react";
import type { EventDTO, Page } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { TruncatedText } from "@wb/ui/blocks/truncated-text";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspace } from "@/lib/workspace";
import { RelTime } from "../runs/rel-time";
import type { RawParams } from "../runs/runs-filters";
import { TextFilter } from "./filter-bar";
import type { LedgerFilterResult, LedgerFilters } from "./ledger-filters";
import { ErrorState } from "@wb/ui/blocks/error-state";


/** The event ledger: what emitters, rows, Inflow, timers and webhooks raised, newest first. */
export function EventsTab({ filters, raw, onFilter }: { filters: LedgerFilterResult; raw: RawParams; onFilter: (change: LedgerFilters) => void }) {
  const platform = usePlatform();
  const { wsId, base } = useWorkspace();
  const q = filters.query;
  // The whole query is in the key: another filter is another entry, never the old filter's rows.
  const events = useInfiniteQuery({
    queryKey: qk.events(wsId, q),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => platform.get<Page<EventDTO>>(`/v1/workspaces/${wsId}/events`, { ...q, before: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = events.data?.pages.flatMap((p) => p.items) ?? [];
  const rawRun = typeof raw.run === "string" ? raw.run : "";

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <TextFilter label="Filter by event type" value={q.kind ?? ""} placeholder="Event type" mono onCommit={(v) => onFilter({ kind: v || undefined })} />
        <TextFilter label="Filter by run id" value={q.run ?? rawRun} placeholder="Run id" mono className="w-72" onCommit={(v) => onFilter({ run: v || undefined })} />
        {filters.invalidRun && <span role="alert" className="text-xs text-destructive">That is not a run id, so it is not applied.</span>}
      </div>
      {events.isPending ? (
        <Skeleton className="h-40 w-full" />
      ) : events.isError ? (
        <ErrorState title="Couldn&apos;t load events" description={describeError(events.error).title} onRetry={() => void events.refetch()} retrying={events.isRefetching} />
      ) : (
        <div className="overflow-hidden rounded-md border">
          <Table fixed scrollShadow className="min-w-[56rem]" containerProps={{ role: "region", tabIndex: 0, "aria-label": "Events" }}>
            <TableHeader>
              <TableRow>
                <TableHead className="w-28 pl-3">When</TableHead>
                <TableHead className="w-56">Type</TableHead>
                <TableHead className="w-32">Source</TableHead>
                <TableHead className="w-24">Run</TableHead>
                <TableHead className="w-20 text-right">Depth</TableHead>
                <TableHead>Payload</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((e) => (
                <TableRow key={e.id} data-testid="event-row" data-event-id={e.id}>
                  <TableCell className="py-1.5 pl-3 text-xs text-muted-foreground">
                    <RelTime iso={e.createdAt} />
                  </TableCell>
                  <TableCell className="py-1.5 font-mono text-xs"><TruncatedText>{e.type}</TruncatedText></TableCell>
                  <TableCell className="py-1.5 text-xs"><TruncatedText>{e.source}</TruncatedText></TableCell>
                  <TableCell className="py-1.5 text-xs">
                    {e.runId ? (
                      <Link href={`${base}/runs/${e.runId}`} className="font-mono text-primary hover:underline">
                        {e.runId.slice(0, 8)}
                      </Link>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                  <TableCell className="py-1.5 text-right text-xs text-muted-foreground tabular-nums">{e.depth}</TableCell>
                  <TableCell className="py-1.5 font-mono text-xs text-muted-foreground">
                    <TruncatedText>{safeJson(e.payload)}</TruncatedText>
                  </TableCell>
                </TableRow>
              ))}
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                    No events match.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {events.hasNextPage && (
        <div className="flex justify-center">
          <Button size="sm" variant="outline" onClick={() => void events.fetchNextPage()} disabled={events.isFetchingNextPage}>
            {events.isFetchingNextPage && <Loader2Icon className="animate-spin" />}
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}

/** A payload as one line of JSON (React escapes it wherever it is shown). */
export function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}
