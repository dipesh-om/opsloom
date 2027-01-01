"use client";

import Link from "next/link";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Skeleton } from "@wb/ui/components/skeleton";
import { runHref } from "@wb/core/runs/tasks-runs";
import { useOps } from "@/components/ops-context";
import { RelativeTime } from "@/components/relative-time";
import { runName } from "./home-model";
import { useHomeRecent } from "./use-home-data";

/** The last five runs. Not rendered when there are none. */
export function HomeRecent({ className }: { className?: string }) {
  const { workspaceId, seg } = useOps();
  const q = useHomeRecent(workspaceId);
  if (!q.isPending && !q.isError && q.data.items.length === 0) return null;
  return (
    <section aria-labelledby="home-recent-h" className={className}>
      <h2 id="home-recent-h" className="mb-2 text-base font-semibold">Recent activity</h2>
      <div className="rounded-lg border">
        {q.isPending ? (
          <div role="status" aria-label="Loading recent activity" className="divide-y">
            {[0, 1, 2].map((i) => <div key={i} className="px-4 py-2.5"><Skeleton className="h-8 w-full" /></div>)}
          </div>
        ) : q.isError ? (
          <ErrorState title="Recent activity could not be loaded" onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : (
          <ul className="divide-y">
            {q.data.items.map((r) => (
              <li key={r.id} className="flex flex-col gap-1 px-4 py-2.5">
                <Link href={runHref(seg, r)} prefetch={false} className="flex min-w-0 font-medium text-primary hover:underline min-h-6 items-center pointer-coarse:min-h-11"><span className="truncate">{runName(r)}</span></Link>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate text-sm">{r.state?.name ?? "No state"}</span>
                  <RelativeTime iso={r.updatedAt} className="text-xs text-muted-foreground" />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
