"use client";

import Link from "next/link";
import { cn } from "@wb/ui/lib/utils";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { Skeleton } from "@wb/ui/components/skeleton";
import { runHref } from "@wb/core/runs/tasks-runs";
import { useOps } from "@/components/ops-context";
import { dueLine, dueSoonest, runName } from "./home-model";
import type { useHomeDue } from "./use-home-data";

type Due = ReturnType<typeof useHomeDue>;

/** Overdue and at-risk runs, five at most. Not rendered when nothing is late (and there are no timers: the page decides). */
export function HomeDue({ q, className }: { q: Due; className?: string }) {
  const { seg } = useOps();
  if (!q.isPending && !q.isError && q.data.breached.items.length + q.data.atRisk.items.length === 0) return null;
  const rows = q.data ? dueSoonest(q.data.breached.items, q.data.atRisk.items, 5) : [];
  return (
    <section id="home-due" tabIndex={-1} aria-labelledby="home-due-h" className={cn("scroll-mt-4 rounded-lg p-2 -m-2 outline-none focus-visible:ring-[3px] focus-visible:ring-ring", className)}>
      <h2 id="home-due-h" className="mb-2 text-base font-semibold">Due soon and overdue</h2>
      <div className="rounded-lg border">
        {q.isPending ? (
          <div role="status" aria-label="Loading due dates" className="divide-y">
            {[0, 1, 2].map((i) => <div key={i} className="px-4 py-2.5"><Skeleton className="h-8 w-full" /></div>)}
          </div>
        ) : q.isError ? (
          <ErrorState title="Due dates could not be loaded" onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : (
          <ul className="divide-y">
            {rows.map((r) => (
              <li key={r.runId} className="flex flex-col gap-1 px-4 py-2.5">
                <Link href={runHref(seg, { id: r.runId, tableId: r.tableId, rowId: r.rowId })} prefetch={false} className="flex min-w-0 font-medium text-primary hover:underline min-h-6 items-center pointer-coarse:min-h-11"><span className="truncate">{runName(r)}</span></Link>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate text-sm">{r.state.name}</span>
                  <StatusBadge tone={r.status === "breached" ? "danger" : "warning"}>{dueLine(r.remainingMinutes)}</StatusBadge>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
