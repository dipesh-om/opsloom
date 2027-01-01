"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2Icon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@wb/ui/components/button";
import { asPlatformError, describeError } from "@/lib/errors";
import { qk } from "@/lib/query-keys";
import { useBuildReport, useReportRefreshes } from "@/lib/reports-api";
import type { ReportDTO } from "@/lib/reports-dto";
import { buildView } from "./build-model";
import { Panel } from "./panel";
import { formatIst } from "./reports-list-model";
import { formatNumber } from "@wb/core/format";

/** 9. Build: the estimate, then progress, then Ready; and the log of the last 50 refreshes. `dirty` blocks it (build the saved definition). */
export function BuildPanel({ report, dirty }: { report: ReportDTO; dirty: boolean }) {
  const build = useBuildReport(report.id);
  const building = report.status === "building" || build.isPending;
  const log = useReportRefreshes(report.id, building);
  const items = log.data ?? [];
  // when the latest refresh ends, refetch the report: its status and last refresh moved
  const queryClient = useQueryClient();
  const latestStatus = items[0]?.status;
  const was = React.useRef(latestStatus);
  React.useEffect(() => {
    if ((was.current === "queued" || was.current === "running") && latestStatus !== was.current && latestStatus !== "queued" && latestStatus !== "running") {
      void queryClient.invalidateQueries({ queryKey: qk.report(report.id) });
    }
    was.current = latestStatus;
  }, [latestStatus, queryClient, report.id]);
  const view = buildView(report.status, null, items[0] ?? null, report.lastRefresh?.rows);
  return (
    <Panel title="9. Build" hint="Building stores the result so reading it is fast. Save your changes first." testId="report-build">
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" disabled={view.disabled || build.isPending || dirty} data-testid="build-run"
          onClick={() => build.mutate(undefined, { onError: (e) => toast.error(asPlatformError(e)?.code === "report_too_large" ? "This report would have more than 5,000,000 rows. Narrow it with filters or fewer dimensions." : asPlatformError(e)?.code === "invalid_definition" ? "Fix the problems in the definition, save, then build." : describeError(e).title) })}>
          {(view.phase === "progress" || build.isPending) && <Loader2Icon className="animate-spin" />}
          {view.button}
        </Button>
        <span className="text-sm" role="status" data-testid="build-status" data-phase={view.phase}>{view.text}</span>
        {dirty && <span className="text-xs text-muted-foreground">Unsaved changes</span>}
      </div>
      {items.length > 0 && (
        <table className="w-full text-xs" data-testid="refresh-log">
          <thead>
            <tr className="text-left text-muted-foreground"><th className="py-1 font-medium">Started (IST)</th><th className="font-medium">Trigger</th><th className="font-medium">Result</th><th className="text-right font-medium">Rows</th></tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id} className="border-t">
                <td className="py-1">{formatIst(r.startedAt ?? r.createdAt)}</td>
                <td>{r.trigger}</td>
                <td className={r.status === "failed" ? "text-destructive" : ""}>{r.status === "failed" ? `failed: ${r.error?.message ?? ""}` : r.status}</td>
                <td className="text-right tabular-nums">{r.rows == null ? "–" : formatNumber(r.rows)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
