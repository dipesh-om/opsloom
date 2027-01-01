"use client";

import * as React from "react";
import { Loader2Icon, PlayIcon } from "lucide-react";
import { Button } from "@wb/ui/components/button";
import { asPlatformError, describeError } from "@/lib/errors";
import { usePreviewReport, useReportSql } from "@/lib/reports-api";
import type { ReportDefinition } from "@/lib/reports-dto";
import { Panel } from "./panel";

const SLOW_PREVIEW = "Too slow to preview live; build to see it";

/** The text for a failed preview: a statement timeout is the friendly message, anything else the platform's. */
function previewError(err: unknown): string {
  return asPlatformError(err)?.code === "statement_timeout" ? SLOW_PREVIEW : describeError(err).title;
}

const cell = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** 6. Preview: the first rows live, as the designer (their access applies; 15 s), and the generated SQL, folded. */
export function PreviewPanel({ reportId, def, disabled }: { reportId: string; def: ReportDefinition; disabled: boolean }) {
  const preview = usePreviewReport(reportId);
  const [showSql, setShowSql] = React.useState(false);
  const sql = useReportSql(reportId, showSql);
  const data = preview.data;
  // rows of an older draft are not shown under a changed one
  const { reset } = preview;
  React.useEffect(() => reset(), [def, reset]);
  return (
    <Panel title="6. Preview" hint="The first 200 rows, run live with your own access." testId="report-preview">
      <Button type="button" size="sm" variant="outline" disabled={disabled || preview.isPending} data-testid="preview-run" onClick={() => preview.mutate({ definition: def, limit: 200 })}>
        {preview.isPending ? <Loader2Icon className="animate-spin" /> : <PlayIcon />}
        Preview
      </Button>
      {preview.isError && <p className="text-sm text-destructive" role="alert" data-testid="preview-error">{previewError(preview.error)}</p>}
      {data && (
        <div className="max-h-80 overflow-auto rounded-md border" data-testid="preview-table">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-muted">
              <tr>
                {data.columns.map((c) => (
                  <th key={c.key} scope="col" className="px-2 py-1 text-left font-medium">{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r, i) => (
                <tr key={i} className="border-t">
                  {data.columns.map((c) => (
                    <td key={c.key} className="px-2 py-1 tabular-nums">{cell(r[c.key])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {data.partial && <p className="p-2 text-xs text-muted-foreground">Partial: only the first rows are shown.</p>}
        </div>
      )}
      <details onToggle={(e) => setShowSql((e.currentTarget as HTMLDetailsElement).open)} data-testid="preview-sql">
        <summary className="cursor-pointer text-xs text-muted-foreground">Generated SQL (saved definition)</summary>
        {sql.isPending && showSql ? <p className="text-xs">Loading…</p> : sql.isError ? <p className="text-xs text-destructive">{describeError(sql.error).title}</p> : <pre className="mt-1 max-h-80 overflow-auto rounded-sm bg-muted p-2 font-mono text-xs">{sql.data?.sql}</pre>}
      </details>
    </Panel>
  );
}
