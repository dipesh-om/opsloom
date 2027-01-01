"use client";

import Link from "next/link";
import { waitingHref } from "@/components/table/waiting-filter";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Skeleton } from "@wb/ui/components/skeleton";
import { ModuleIcon } from "@wb/core/shell/icons";
import { modulesByPosition } from "@wb/core/shell/module-default";
import { useOps } from "@/components/ops-context";
import { tableCount } from "@/components/shell/task-counts";
import { useModules, useTaskCounts } from "@/components/shell/use-workspace-data";

/** A card per module with its tables and their waiting counts. */
export function HomeModules({ className }: { className?: string }) {
  const { workspaceId, seg } = useOps();
  const modules = useModules(workspaceId);
  const counts = useTaskCounts(workspaceId);
  if (!modules.isPending && !modules.isError && (modules.data?.length ?? 0) === 0) return null;
  return (
    <section aria-labelledby="home-modules-h" className={className}>
      <h2 id="home-modules-h" className="mb-2 text-base font-semibold">Modules</h2>
      {counts.isError && <p className="mb-2 text-sm text-muted-foreground">Waiting counts are not available right now.</p>}
      {modules.isPending ? (
        <div role="status" aria-label="Loading modules" className="grid gap-3 sm:grid-cols-2"><Skeleton className="h-28 rounded-lg" /><Skeleton className="h-28 rounded-lg" /></div>
      ) : modules.isError ? (
        <div className="rounded-lg border"><ErrorState title="Modules could not be loaded" onRetry={() => void modules.refetch()} retrying={modules.isFetching} /></div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {modulesByPosition(modules.data).map((m, i) => (
            <div key={m.id} className="rounded-lg border bg-card p-3">
              <Link href={`/${seg}/m/${m.id}`} prefetch={false} className="flex items-center gap-2 font-medium hover:underline min-h-6 pointer-coarse:min-h-11">
                <ModuleIcon icon={m.icon} color={m.color} index={i} />
                <span className="min-w-0 truncate">{m.name}</span>
              </Link>
              <ul className="mt-2 flex flex-col">
                {[...m.tables].sort((a, b) => a.position - b.position).map((t) => {
                  const n = counts.data?.byTable[t.id] ?? 0;
                  const shown = tableCount(n, counts.data?.floor ?? false);
                  return (
                    <li key={t.id} className="flex items-center gap-2 rounded-sm text-sm hover:bg-muted">
                      <Link href={`/${seg}/t/${t.id}`} prefetch={false} className="flex min-w-0 flex-1 items-center rounded-sm px-1 py-1.5 pointer-coarse:min-h-11">
                        <span className="min-w-0 truncate">{t.name}</span>
                      </Link>
                      {/* its own link beside the name's: the table with the rows waiting on you */}
                      {shown && (
                        <Link href={waitingHref(`/${seg}/t/${t.id}`)} prefetch={false} className="flex shrink-0 items-center rounded-sm px-1 py-1.5 text-xs tabular-nums text-muted-foreground underline-offset-2 hover:text-foreground hover:underline pointer-coarse:min-h-11">
                          {shown} waiting
                        </Link>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
