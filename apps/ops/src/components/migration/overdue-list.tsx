"use client";

import * as React from "react";
import Link from "next/link";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClockAlertIcon } from "lucide-react";
import { opsRowLink, type MigrationOverduePage, type WorkflowSummaryDTO } from "@wb/types";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { ErrorState } from "@wb/ui/blocks/error-state";
import { Button } from "@wb/ui/components/button";
import { usePlatform } from "@wb/core/platform/react";
import { useOps } from "@/components/ops-context";
import { useModules } from "@/components/shell/use-workspace-data";
import { FilterSelect, ListSkeleton, useUrlFilters } from "@/components/runs/run-bits";
import { RelativeTime } from "@/components/relative-time";
import { canOpenMigrationOverdue } from "./overdue-access";
import { OVERDUE_AGES, parseOverdueFilters, toOverdueSearchParams } from "./overdue-filters";
import { countAnnouncement, focusAfterRemoval, heldRunLabel, optionLabel, recordHint, restartLabel, type RestartOutcome } from "./overdue-text";
import { RestartTimersButton } from "./restart-timers-button";

const PAGE = 50;

/** Overdue at migration: runs adopted with their timers held, oldest first. A person with `migration_overdue_manage` restarts a run's timers from here. Filters live in the URL. */
export function OverdueList() {
  const { workspaceName, role, permissions } = useOps();
  // the gate is a component of its own so that no query exists (none is sent) for a person who may not open the page
  if (!canOpenMigrationOverdue({ role, permissions })) {
    return (
      <>
        <PageHeader crumbs={[{ label: workspaceName }, { label: "Overdue at migration" }]} />
        <EmptyState
          icon={<ClockAlertIcon />}
          title="You don't have access to Overdue at migration"
          description="Ask a workspace admin for the migration overdue permission."
          className="m-4"
        />
      </>
    );
  }
  return <OverdueScreen />;
}

function OverdueScreen() {
  const { workspaceId, seg, workspaceName } = useOps();
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const [filters, setFilters] = useUrlFilters(parseOverdueFilters, toOverdueSearchParams);
  const modules = useModules(workspaceId);
  const workflows = useQuery({
    queryKey: ["workflows", workspaceId],
    queryFn: () => platform.get<WorkflowSummaryDTO[]>(`/v1/workspaces/${workspaceId}/workflows`),
    staleTime: 60_000,
  });

  const queryKey = ["migration-overdue", workspaceId, { ...filters }] as const;
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) =>
      platform.get<MigrationOverduePage>(`/v1/workspaces/${workspaceId}/migration/overdue`, { workflowId: filters.workflow, tableId: filters.table, minAgeHours: filters.minAgeHours, cursor: pageParam ?? undefined, limit: PAGE }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.cursor ?? undefined,
  });
  const items = query.data?.pages.flatMap((p) => p.items) ?? [];

  const workflowName = new Map((workflows.data ?? []).map((w) => [w.id, w.name]));
  const tableName = new Map((modules.data ?? []).flatMap((m) => m.tables.map((t) => [t.id, `${m.name} / ${t.name}`] as const)));
  // The options come from what is loaded plus the selected id, so a shared URL still shows its filter; they accumulate across
  // filter changes, otherwise the list would collapse to the selected workflow.
  const [seen, setSeen] = React.useState<{ workflows: ReadonlySet<string>; tables: ReadonlySet<string> }>({ workflows: new Set(), tables: new Set() });
  if (items.some((i) => !seen.workflows.has(i.workflowId) || !seen.tables.has(i.tableId))) {
    // Adjusting state while rendering (React's documented pattern): only when something new shows up.
    setSeen({ workflows: new Set([...seen.workflows, ...items.map((i) => i.workflowId)]), tables: new Set([...seen.tables, ...items.map((i) => i.tableId)]) });
  }
  const workflowOptions = [...new Set([...seen.workflows, ...items.map((i) => i.workflowId)])].map((id) => ({ value: id, label: optionLabel("Workflow", id, workflowName.get(id)) }));
  const tableOptions = [...new Set([...seen.tables, ...items.map((i) => i.tableId)])].map((id) => ({ value: id, label: optionLabel("Table", id, tableName.get(id)) }));

  const filtered = Boolean(filters.workflow || filters.table || filters.minAgeHours);
  const set = (patch: Partial<typeof filters>) => setFilters({ ...filters, ...patch });
  const refetch = () => void queryClient.invalidateQueries({ queryKey: ["migration-overdue", workspaceId] });

  // After a restart the row goes away: put focus on the next row's link (else the previous, else the list itself) instead of letting it fall to <body>.
  const regionRef = React.useRef<HTMLDivElement>(null);
  const listRef = React.useRef<HTMLUListElement>(null);
  const removal = React.useRef<{ runId: string; ids: string[] } | null>(null);
  const [restartNote, setRestartNote] = React.useState("");
  const onDone = (runId: string, label: string, outcome: RestartOutcome) => {
    removal.current = outcome.kind === "restarted" || outcome.kind === "already" ? { runId, ids: items.map((i) => i.runId) } : null;
    setRestartNote(outcome.kind === "restarted" ? `Timers restarted for ${label}` : "");
    refetch();
  };
  React.useEffect(() => {
    const r = removal.current;
    if (!r || query.isFetching) return;
    removal.current = null;
    if (items.some((i) => i.runId === r.runId)) return; // still there: the dialog hands focus back to its button
    const next = focusAfterRemoval(r.ids, r.runId);
    const link = next ? listRef.current?.querySelector<HTMLElement>(`[data-run-id="${next}"] a`) : null;
    (link ?? regionRef.current)?.focus();
  });
  const announcement = query.isSuccess ? [restartNote, countAnnouncement(items.length, Boolean(query.hasNextPage))].filter(Boolean).join(". ") : "";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader crumbs={[{ label: workspaceName, href: `/${seg}` }, { label: "Overdue at migration" }]} />
      <div data-testid="overdue-body" className="flex min-h-0 flex-1 flex-col">
        <div data-testid="overdue-live" role="status" aria-live="polite" className="sr-only">{announcement}</div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 sm:px-4">
          <FilterSelect label="Workflow" value={filters.workflow} onChange={(v) => set({ workflow: v })} allLabel="All workflows" options={workflowOptions} />
          <FilterSelect label="Table" value={filters.table} onChange={(v) => set({ table: v })} allLabel="All tables" options={tableOptions} />
          <FilterSelect label="Overdue for" value={filters.minAgeHours} onChange={(v) => set({ minAgeHours: v })} allLabel="Any age" options={[...OVERDUE_AGES]} />
          {filtered && (
            <Button variant="ghost" size="sm" className="max-sm:h-11" onClick={() => setFilters({})}>Clear filters</Button>
          )}
        </div>
        <div ref={regionRef} tabIndex={-1} role="region" aria-label="Overdue runs" data-testid="overdue-region" className="min-h-0 flex-1 overflow-auto outline-none">
          {query.isPending ? (
            <ListSkeleton label="Loading overdue runs" />
          ) : query.isError ? (
            <ErrorState title="Overdue runs could not be loaded" onRetry={() => void query.refetch()} retrying={query.isFetching} />
          ) : items.length === 0 ? (
            <EmptyState
              className="py-20"
              icon={<ClockAlertIcon />}
              title={filtered ? "No runs match" : "Nothing overdue from the migration."}
              description={filtered ? "Try other filters." : "Runs whose timers were already due when they were imported show up here."}
            />
          ) : (
            <ul ref={listRef} aria-label="Overdue at migration" className="divide-y">
              {items.map((i) => {
                // a member may hold only the permission and not see the workflow, then the table names the run
                const wf = workflowName.get(i.workflowId);
                const table = tableName.get(i.tableId);
                const name = wf ?? table ?? heldRunLabel(i.runId);
                return (
                  <li key={i.runId} data-testid="overdue-item" data-run-id={i.runId} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                    <div className="min-w-0 flex-1">
                      <Link href={opsRowLink(seg, i.tableId, i.rowId)} prefetch={false} className="block truncate font-medium text-primary hover:underline">
                        {name}
                        <span className="sr-only">, {recordHint(i.rowId)}</span>
                      </Link>
                      <span className="text-xs text-muted-foreground">
                        {wf && table ? `${table} · ` : ""}{i.stateKey} · overdue since <RelativeTime iso={i.overdueSince} />
                      </span>
                    </div>
                    <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
                      <RestartTimersButton runId={i.runId} ariaLabel={restartLabel(name, i.rowId, i.stateKey)} onDone={(outcome) => onDone(i.runId, name, outcome)} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {query.hasNextPage && (
            <div className="p-3 text-center">
              <Button variant="outline" size="sm" className="max-sm:h-11" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>Load more</Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
