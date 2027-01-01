"use client";

import Link from "next/link";
import { CheckCircle2Icon } from "lucide-react";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Skeleton } from "@wb/ui/components/skeleton";
import { useOps } from "@/components/ops-context";
import { TaskRow, useTakeTask } from "@/components/tasks/task-row";
import { useHomeTasks } from "./use-home-data";

/** The first eight waiting tasks, each acting through the same dialog as My tasks. */
export function HomeWaiting({ className }: { className?: string }) {
  const { workspaceId, seg } = useOps();
  const q = useHomeTasks(workspaceId);
  const { error, take, dialog } = useTakeTask();
  return (
    <section aria-labelledby="home-waiting-h" className={className}>
      <h2 id="home-waiting-h" className="mb-2 text-base font-semibold">Waiting on you</h2>
      {error && <p role="alert" className="mb-2 text-sm text-destructive">{error}</p>}
      <div className="rounded-lg border">
        {q.isPending ? (
          <div role="status" aria-label="Loading tasks" className="divide-y">
            {[0, 1, 2, 3].map((i) => <div key={i} className="px-4 py-2.5"><Skeleton className="h-10 w-full" /></div>)}
          </div>
        ) : q.isError ? (
          <ErrorState title="Tasks could not be loaded" onRetry={() => void q.refetch()} retrying={q.isFetching} />
        ) : q.data.items.length === 0 ? (
          <EmptyState className="py-10" icon={<CheckCircle2Icon />} title="You're all caught up" description="Records waiting on you show up here." />
        ) : (
          <>
            <ul aria-label="Waiting on you" className="divide-y">
              {q.data.items.slice(0, 8).map((t) => <TaskRow key={t.run.id} task={t} seg={seg} onTake={(task, tr) => void take(task, tr)} />)}
            </ul>
            <div className="border-t px-3 text-sm"><Link href={`/${seg}/tasks`} prefetch={false} className="flex min-h-10 items-center text-primary hover:underline pointer-coarse:min-h-11">See all in My tasks</Link></div>
          </>
        )}
      </div>
      {dialog}
    </section>
  );
}
