"use client";

import * as React from "react";
import { Button } from "@wb/ui/components/button";
import { useReportPivot } from "@wb/core/reports/use-report";
import { asPlatformError, describeError } from "@/lib/errors";
import type { ReportDefinition } from "@/lib/reports-dto";
import { MAX_DIMENSIONS } from "./definition-model";
import { Panel } from "./panel";

const MAX_GROUP = MAX_DIMENSIONS; // a report has at most this many dimensions
const cell = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/**
 * 7. Built report: the last build grouped by up to eight of its dimensions (`rows?groupBy=`), as a reader sees it. Totals
 * are the server's exact decimals; a distinct count shows blank because it does not add across groups. Only a built
 * report has rows to group, and the grouping always uses the SAVED definition's dimensions (the build's).
 */
export function BuiltPanel({ reportId, def, built }: { reportId: string; def: ReportDefinition; built: boolean }) {
  const dims = def.dimensions;
  const [group, setGroup] = React.useState<string[]>([]);
  const ready = built && group.length > 0;
  const q = useReportPivot(reportId, { filters: [], sorts: [], groupBy: group }, ready);
  const toggle = (k: string) => setGroup((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : cur.length < MAX_GROUP ? [...cur, k] : cur));
  const data = q.data;
  return (
    <Panel title="7. Built report" hint="The last build grouped by its dimensions, with exact totals." testId="report-built">
      {!built ? (
        <p className="text-sm text-muted-foreground" data-testid="built-unavailable">Build the report to see it grouped.</p>
      ) : dims.length === 0 ? (
        <p className="text-sm text-muted-foreground">This report has no dimensions to group by.</p>
      ) : (
        <>
          <div role="group" aria-label={`Group by (up to ${MAX_GROUP})`} className="flex flex-wrap gap-1">
            {dims.map((d) => (
              <Button key={d.key} type="button" size="xs" variant={group.includes(d.key) ? "secondary" : "outline"} aria-pressed={group.includes(d.key)} onClick={() => toggle(d.key)} data-testid={`built-group-${d.key}`}>
                {d.label}
              </Button>
            ))}
          </div>
          {group.length === 0 && <p role="status" className="text-xs text-muted-foreground">Choose a dimension to group the built rows.</p>}
          {ready && q.isLoading && <p role="status" className="text-xs text-muted-foreground" data-testid="built-loading">Loading…</p>}
          {q.isError && <p role="alert" className="text-sm text-destructive" data-testid="built-error">{asPlatformError(q.error)?.code === "report_not_ready" ? "The report is not ready." : describeError(q.error).title}</p>}
          {data && (
            <div role="region" aria-label="Built report, scrollable" tabIndex={0} className="max-h-80 overflow-auto rounded-md border focus-visible:ring-2 focus-visible:ring-ring" data-testid="built-table">
              <table className="w-full whitespace-nowrap text-xs">
                <thead className="sticky top-0 bg-muted">
                  <tr>
                    {data.columns.map((c) => (
                      <th key={c.key} scope="col" className={`px-2 py-1 font-medium ${c.kind === "measure" ? "text-right" : "text-left"}`}>{c.label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((r, i) => (
                    <tr key={i} className="border-t">
                      {data.columns.map((c) => (
                        <td key={c.key} className={`px-2 py-1 ${c.kind === "measure" ? "text-right tabular-nums" : ""}`}>{cell(r[c.key])}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {data.nextCursor && <p className="p-2 text-xs text-muted-foreground">Showing the first {data.rows.length} groups.</p>}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}
