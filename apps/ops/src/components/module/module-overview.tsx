"use client";

import Link from "next/link";
import { waitingHref } from "@/components/table/waiting-filter";
import { LayoutGridIcon } from "lucide-react";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { formatCount } from "@/components/number-format";
import { useOps } from "@/components/ops-context";
import { tableCount, waitingWords } from "@/components/shell/task-counts";
import { useModules, useTaskCounts } from "@/components/shell/use-workspace-data";

/** A module's tables with row counts (an estimate for big tables) and the tasks waiting on each. */
export function ModuleOverview({ moduleId }: { moduleId: string }) {
  const { workspaceId, seg, workspaceName } = useOps();
  const modules = useModules(workspaceId);
  const tasks = useTaskCounts(workspaceId);
  const mod = modules.data?.find((m) => m.id === moduleId);
  const crumbs = [{ label: workspaceName, href: `/${seg}` }, { label: mod?.name ?? "Module" }];

  return (
    <>
      <PageHeader crumbs={crumbs} />
      <div className="p-4">
        {modules.isPending ? (
          <Skeleton className="h-32 w-full max-w-3xl" />
        ) : modules.isError && !mod ? (
          <EmptyState icon={<LayoutGridIcon />} title="Could not load modules" description="Something went wrong. Reload the page to try again." />
        ) : !mod ? (
          <EmptyState icon={<LayoutGridIcon />} title="Module not found" description="It does not exist, or you do not have access to any of its tables." />
        ) : mod.tables.length === 0 ? (
          <EmptyState icon={<LayoutGridIcon />} title="No tables yet" description="Tables you can view in this module will show up here." />
        ) : (
          <Table className="max-w-3xl">
            <TableHeader>
              <TableRow>
                <TableHead>Table</TableHead>
                <TableHead className="text-right">Rows</TableHead>
                <TableHead className="text-right">Tasks waiting</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {[...mod.tables]
                .sort((a, b) => a.position - b.position)
                .map((t) => {
                  const n = tasks.data?.byTable[t.id] ?? 0;
                  const more = tasks.data?.floor ?? false;
                  const shown = tableCount(n, more);
                  return (
                  <TableRow key={t.id}>
                    <TableCell>
                      <Link href={`/${seg}/t/${t.id}`} className="font-medium hover:underline">
                        {t.name}
                      </Link>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatCount(t.rowCountEstimate)}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {shown ? (
                        <Link href={waitingHref(`/${seg}/t/${t.id}`)} className="font-medium hover:underline" aria-label={`${waitingWords(n, more)} waiting on you in ${t.name}`}>
                          {shown}
                        </Link>
                      ) : more ? (
                        "–" // none among the first 200 tasks: not known to be 0
                      ) : (
                        0
                      )}
                    </TableCell>
                  </TableRow>
                  );
                })}
            </TableBody>
          </Table>
        )}
      </div>
    </>
  );
}
