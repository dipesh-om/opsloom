"use client";

import * as React from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { CheckCircle2Icon } from "lucide-react";
import type { Page, TaskDTO } from "@wb/types";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Button } from "@wb/ui/components/button";
import { usePlatform } from "@wb/core/platform/react";
import { tk } from "@wb/core/table-grid";
import { parseTaskFilters, toTaskSearchParams, type TaskFilters } from "@wb/core/runs/tasks-runs";
import { useOps } from "@/components/ops-context";
import { useModules } from "@/components/shell/use-workspace-data";
import { FilterSelect, ListSkeleton, useRunsRealtime, useUrlFilters } from "@/components/runs/run-bits";
import { TaskRow, useTakeTask } from "./task-row";

const PAGE = 50;

/** My tasks: running runs the signed-in user can act on, across modules and tables. Filters live in the URL. */
export function MyTasks() {
  const { workspaceId, seg, workspaceName } = useOps();
  const platform = usePlatform();
  const [filters, setFilters] = useUrlFilters(parseTaskFilters, toTaskSearchParams);
  const modules = useModules(workspaceId);
  const { error, take, dialog } = useTakeTask();
  useRunsRealtime(workspaceId);

  const query = useInfiniteQuery({
    queryKey: tk.myTasks(workspaceId, { ...filters }),
    queryFn: ({ pageParam }) =>
      platform.get<Page<TaskDTO>>(`/v1/workspaces/${workspaceId}/my-tasks`, { ...filters, before: pageParam ?? undefined, limit: PAGE }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const tasks = query.data?.pages.flatMap((p) => p.items) ?? [];

  const tableOptions = (modules.data ?? [])
    .filter((m) => !filters.module || m.id === filters.module)
    .flatMap((m) => m.tables.map((t) => ({ value: t.id, label: `${m.name} / ${t.name}` })));
  // Workflow options come from what is loaded plus the selected id, so a shared URL still shows its filter.
  // They accumulate across filter changes, otherwise the list would collapse to the selected workflow.
  const [seenWorkflows, setSeenWorkflows] = React.useState<ReadonlyMap<string, string>>(new Map());
  // Adjusting state while rendering (React's documented pattern): only when a new workflow shows up.
  if (tasks.some((t) => seenWorkflows.get(t.run.workflowId) !== t.run.workflowName)) {
    const next = new Map(seenWorkflows);
    for (const t of tasks) next.set(t.run.workflowId, t.run.workflowName);
    setSeenWorkflows(next);
  }
  const workflowOptions = new Map(seenWorkflows);
  for (const t of tasks) workflowOptions.set(t.run.workflowId, t.run.workflowName);
  if (filters.workflow && !workflowOptions.has(filters.workflow)) workflowOptions.set(filters.workflow, filters.workflow);

  const set = (patch: Partial<TaskFilters>) => {
    const next = { ...filters, ...patch };
    // a table of another module cannot stay selected
    if ("module" in patch) delete next.table;
    setFilters(next);
  };

  const filtered = Boolean(filters.module || filters.table || filters.workflow);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader crumbs={[{ label: workspaceName, href: `/${seg}` }, { label: "My tasks" }]} />
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 sm:px-4">
        <FilterSelect label="Module" value={filters.module} onChange={(v) => set({ module: v })} allLabel="All modules" options={(modules.data ?? []).map((m) => ({ value: m.id, label: m.name }))} />
        <FilterSelect label="Table" value={filters.table} onChange={(v) => set({ table: v })} allLabel="All tables" options={tableOptions} />
        <FilterSelect label="Workflow" value={filters.workflow} onChange={(v) => set({ workflow: v })} allLabel="All workflows" options={[...workflowOptions].map(([id, name]) => ({ value: id, label: name }))} />
        {filtered && (
          <Button variant="ghost" size="sm" onClick={() => setFilters({})}>Clear filters</Button>
        )}
      </div>
      {error && <p role="alert" className="border-b px-4 py-2 text-sm text-destructive">{error}</p>}
      <div className="min-h-0 flex-1 overflow-auto">
        {query.isPending ? (
          <ListSkeleton label="Loading tasks" />
        ) : query.isError ? (
          <ErrorState title="Tasks could not be loaded" onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : tasks.length === 0 ? (
          <EmptyState className="py-20" icon={<CheckCircle2Icon />} title={filtered ? "No tasks match" : "You're all caught up"} description={filtered ? "Try other filters." : "Records waiting on you show up here."} />
        ) : (
          <ul aria-label="My tasks" className="divide-y">
            {tasks.map((t) => (
              <TaskRow key={t.run.id} task={t} seg={seg} onTake={(task, tr) => void take(task, tr)} />
            ))}
          </ul>
        )}
        {query.hasNextPage && (
          <div className="p-3 text-center">
            <Button variant="outline" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>Load more</Button>
          </div>
        )}
      </div>
      {dialog}
    </div>
  );
}
