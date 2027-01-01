"use client";

import * as React from "react";
import { AlertTriangleIcon, DownloadIcon, RefreshCwIcon } from "lucide-react";
import { toast } from "sonner";
import { PlatformHttpError } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { usePlatform } from "@wb/core/platform/react";
import { saveBlob } from "@wb/core/files";
import { useRefreshReport } from "@wb/core/reports/use-report";
import { freshnessText, type FreshnessInput } from "@wb/core/reports/format";

export interface ReportHeaderProps {
  reportId: string;
  name: string;
  description: string | null;
  freshness: FreshnessInput;
  canManage: boolean;
  /** The query of the current view (filters, sort, groupBy) that Download CSV sends. */
  exportParams: Record<string, string>;
  canExport: boolean;
}

/** Name, description, the freshness line, Refresh (manage_reports) and Download CSV. */
export function ReportHeader({ reportId, name, description, freshness, canManage, exportParams, canExport }: ReportHeaderProps) {
  const platform = usePlatform();
  const refresh = useRefreshReport(reportId);
  const [exporting, setExporting] = React.useState(false);
  const line = freshnessText(freshness);

  const download = async () => {
    setExporting(true);
    try {
      const { blob, filename } = await platform.getBlob(`/v1/reports/${encodeURIComponent(reportId)}/export`, exportParams);
      saveBlob(blob, filename ?? `${name}.csv`);
    } catch (err) {
      toast.error("The export failed", { description: err instanceof Error ? err.message : undefined });
    } finally {
      setExporting(false);
    }
  };

  const doRefresh = () =>
    refresh.mutate(undefined, {
      onSuccess: () => toast.success("Refresh started", { description: "The data updates when it finishes." }),
      onError: (err) => {
        const text =
          err instanceof PlatformHttpError && err.code === "report_not_ready"
            ? "This report has not been built yet."
            : err instanceof PlatformHttpError && err.code === "rate_limited"
              ? "Refreshed too often; try again in a minute."
              : err instanceof Error
                ? err.message
                : "Could not start the refresh.";
        toast.error("Refresh failed", { description: text });
      },
    });

  return (
    <div className="flex flex-wrap items-start justify-between gap-3 px-3 pt-3">
      <div className="min-w-0">
        <h1 className="truncate text-lg font-semibold">{name}</h1>
        {description && <p className="max-w-3xl text-sm text-muted-foreground">{description}</p>}
        <p data-testid="report-freshness" data-tone={line.tone} className={line.tone === "warning" ? "mt-1 flex items-center gap-1 text-xs text-warning-foreground" : "mt-1 text-xs text-muted-foreground"}>
          {line.tone === "warning" && <AlertTriangleIcon className="size-3.5" aria-hidden />}
          {line.text}
        </p>
      </div>
      <div className="flex items-center gap-2">
        {canManage && (
          <Button variant="outline" size="xs" disabled={refresh.isPending} aria-busy={refresh.isPending} onClick={doRefresh}>
            <RefreshCwIcon className={refresh.isPending ? "animate-spin" : undefined} /> Refresh
          </Button>
        )}
        {canExport && (
          <Button variant="outline" size="xs" disabled={exporting} aria-busy={exporting} onClick={() => void download()}>
            <DownloadIcon /> {exporting ? "Downloading…" : "Download CSV"}
          </Button>
        )}
      </div>
    </div>
  );
}
