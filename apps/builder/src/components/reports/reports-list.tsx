"use client";

import * as React from "react";
import Link from "next/link";
import { BarChart3Icon, PlusIcon } from "lucide-react";
import { EmptyState } from "@wb/ui/blocks/empty-state";
import { StatusBadge } from "@wb/ui/blocks/status-badge";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { describeError } from "@/lib/errors";
import { useReports } from "@/lib/reports-api";
import { useWorkspace } from "@/lib/workspace";
import { BuilderList } from "../shell/builder-list";
import { countLabel, reportStatusTone } from "../shell/list-model";
import { useListPaging } from "../shell/list-pager";
import { CreateReportDialog } from "./create-report-dialog";
import { filterReports, reportRow } from "./reports-list-model";

/** Every report of the workspace: search and create. Needs `manage_reports` (the page gates it). */
export function ReportsList() {
  const { base } = useWorkspace();
  const [creating, setCreating] = React.useState(false);
  const [q, setQ] = React.useState("");
  const reports = useReports();
  const list = filterReports(reports.data ?? [], q);
  const { visible, pager } = useListPaging(list, "reports");

  const newButton = (testId: string) => (
    <Button size="sm" onClick={() => setCreating(true)} data-testid={testId}>
      <PlusIcon />
      New report
    </Button>
  );

  return (
    <>
      <BuilderList
        crumbs={[{ label: "Reports" }]}
        actions={newButton("report-create")}
        search={{ value: q, onChange: setQ, label: "Search reports" }}
        count={reports.data ? countLabel(list.length, reports.data.length, "report", "reports") : ""}
      >
      <div className="space-y-3 p-4" data-testid="reports-list">
        {reports.isPending ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : reports.isError ? (
          <p className="text-sm text-destructive">{describeError(reports.error).title}</p>
        ) : list.length === 0 ? (
          <EmptyState
            icon={<BarChart3Icon />}
            title={reports.data.length === 0 ? "No reports yet" : "No reports match"}
            description="Summarise a table by day, hub or any column, build it once, and read it fast in the ops panel."
            action={reports.data.length === 0 ? newButton("report-create-empty") : undefined}
          />
        ) : (
          <div className="overflow-hidden rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="px-3">Report</TableHead>
                  <TableHead className="px-3">Source</TableHead>
                  <TableHead className="px-3">Status</TableHead>
                  <TableHead className="px-3">Last refresh</TableHead>
                  <TableHead className="px-3">Next refresh</TableHead>
                  <TableHead className="px-3 text-right">Rows</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((r) => {
                  const row = reportRow(r);
                  return (
                    <TableRow key={r.id} data-testid="report-row" className="h-9">
                      <TableCell className="max-w-[24rem] px-3 py-1.5">
                        <Link href={`${base}/reports/${r.id}`} className="group flex min-w-0 items-center gap-2">
                          <span className="max-w-[16rem] shrink-0 truncate font-medium group-hover:text-primary">{r.name}</span>
                          <code className="truncate font-mono text-xs text-muted-foreground">{r.key}</code>
                        </Link>
                      </TableCell>
                      <TableCell className="px-3 py-1.5 text-xs">{row.source}</TableCell>
                      <TableCell className="px-3 py-1.5">
                        <StatusBadge tone={reportStatusTone(r.status)}>{row.status}</StatusBadge>
                      </TableCell>
                      <TableCell className="px-3 py-1.5 text-xs">{row.lastRefresh}</TableCell>
                      <TableCell className="px-3 py-1.5 text-xs">{row.nextRefresh}</TableCell>
                      <TableCell className="px-3 py-1.5 text-right text-xs tabular-nums">{row.rows}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {pager}
          </div>
        )}
      </div>
      </BuilderList>
      <CreateReportDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}
