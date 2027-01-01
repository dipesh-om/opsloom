"use client";

import * as React from "react";
import { RefreshCwIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { errorGroups, sampleText } from "@/components/inflow/run-view";
import { describeError } from "@/lib/errors";
import { useInflowRunDetail } from "./use-inflow-data";
import { formatNumber } from "@wb/core/format";

/** The server sends at most this many errors per run (02 §3 `GET /v1/inflow/runs/:id`). */
const SERVER_ERROR_CAP = 1000;

/**
 * The failed rows of one run, grouped by reason: the row reference, the reason and a sample of the source record.
 * The reason and sample come from the server and may quote upstream data or personal data, so they are rendered as escaped
 * text only (React text nodes in a `<pre>`, never markup), truncated, read-only, and never copied into a URL or the console.
 */
export function RunErrors({ runId, active }: { runId: string; active: boolean }) {
  const detail = useInflowRunDetail(runId, true, active);
  // One last read when the run turns terminal: the errors written by its final page must not be missed.
  const wasActive = React.useRef(active);
  const { refetch } = detail;
  React.useEffect(() => {
    if (wasActive.current && !active) void refetch();
    wasActive.current = active;
  }, [active, refetch]);
  if (detail.isPending) return <p className="text-xs text-muted-foreground">Loading errors…</p>;
  if (detail.isError) {
    return (
      <div className="flex items-center gap-2 text-xs text-destructive">
        <span role="alert">{describeError(detail.error).title}</span>
        <Button size="xs" variant="outline" onClick={() => void detail.refetch()}>
          <RefreshCwIcon /> Retry
        </Button>
      </div>
    );
  }
  const summary = errorGroups(detail.data.errors);
  if (summary.total === 0) return <p className="text-xs text-muted-foreground">No row errors were recorded for this run.</p>;
  return (
    <div data-testid="run-errors" className="space-y-2 rounded-md border bg-muted/20 p-2">
      <p className="text-xs text-muted-foreground">
        {summary.total >= SERVER_ERROR_CAP ? `The first ${formatNumber(SERVER_ERROR_CAP)} errors` : summary.total === 1 ? "1 error" : `${summary.total} errors`}. Samples are the source records as received and may contain personal data.
      </p>
      {summary.groups.map((g, gi) => (
        <div key={`${gi}:${g.reason}`} data-testid="run-error-group" className="space-y-1">
          <p className="text-xs font-medium">
            <span data-testid="run-error-reason">{g.reason}</span>
            <span className="ml-2 font-normal text-muted-foreground">{g.count === 1 ? "1 row" : `${g.count} rows`}</span>
          </p>
          <ul className="space-y-1">
            {g.items.map((i) => (
              <li key={i.id} data-testid="run-error" className="grid gap-x-3 sm:grid-cols-[10rem_1fr]">
                <span data-testid="run-error-ref" className="truncate text-xs text-muted-foreground" title={i.rowRef}>
                  {i.rowRef}
                </span>
                <pre data-testid="run-error-sample" className="max-h-24 overflow-auto rounded-sm bg-background px-1.5 py-1 font-mono text-xs break-all whitespace-pre-wrap">
                  {sampleText(i.sample) || "(no sample)"}
                </pre>
              </li>
            ))}
          </ul>
          {g.more > 0 && <p className="text-xs text-muted-foreground">and {g.more} more with this reason</p>}
        </div>
      ))}
      {summary.hiddenGroups > 0 && <p className="text-xs text-muted-foreground">{summary.hiddenGroups} more kinds of error are not listed.</p>}
    </div>
  );
}
