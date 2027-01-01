"use client";

// A comparison report: the counts, then each difference (stored, computed, difference, suggested cause) with a note.
// Sign-off is allowed only when every difference has a note (`compare-model`). Notes and sign-off need `publish_rules`.
import * as React from "react";
import { toast } from "sonner";
import type { CompareReportDTO } from "@wb/types";
import { PageHeader } from "@wb/ui/blocks/page-header";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Skeleton } from "@wb/ui/components/skeleton";
import { asPlatformError, describeError } from "@/lib/errors";
import { useCompareNote, useCompareReport, useSignOff } from "@/lib/rules-api";
import { useWorkspace } from "@/lib/workspace";
import { canSignOff, diffRows, dirtyCount, isBuilding, isNoteDirty, noteDraftValid, NOTE_MAX, shownNote, signOffBlock, signOffConflictText, signOffHint, statusLabel, summaryOf, type DiffRow, type NoteDrafts } from "./compare-model";
import { showValue } from "@wb/core/rules/explain-model";
import { ErrorState } from "@wb/ui/blocks/error-state";

export function CompareReportPage({ reportId }: { reportId: string }) {
  const { base, can } = useWorkspace();
  const allowed = can("publish_rules");
  const report = useCompareReport(allowed ? reportId : undefined);
  const crumbs = [{ label: "Rules", href: `${base}/rules` }, { label: "Comparison" }];
  if (!allowed) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <p data-testid="compare-forbidden" className="p-4 text-sm text-muted-foreground">Comparison reports need permission to publish rules.</p>
      </>
    );
  }
  if (report.isError) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <ErrorState title="Couldn&apos;t load the comparison" description={describeError(report.error).title} onRetry={() => void report.refetch()} retrying={report.isRefetching} className="p-4" />
      </>
    );
  }
  if (!report.data) {
    return (
      <>
        <PageHeader crumbs={crumbs} />
        <div className="space-y-2 p-4">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-40 w-full" />
        </div>
      </>
    );
  }
  return <CompareReport report={report.data} crumbs={crumbs} />;
}

function CompareReport({ report, crumbs }: { report: CompareReportDTO; crumbs: { label: string; href?: string }[] }) {
  const signOff = useSignOff(report.id);
  const [error, setError] = React.useState<string | null>(null);
  const rows = diffRows(report);
  const s = summaryOf(report);
  const block = signOffBlock(report);
  const editable = report?.status === "ready";
  const [drafts, setDrafts] = React.useState<NoteDrafts>({});
  const dirty = dirtyCount(rows, drafts, editable);
  const hint = signOffHint(block, dirty);

  return (
    <>
      <PageHeader
        crumbs={crumbs}
        actions={
          <div className="flex items-center gap-2">
            <Badge data-testid="compare-status" data-status={String(report.status)} variant="secondary" className="rounded-sm px-1.5 font-normal">{statusLabel(report.status)}</Badge>
            <Button
              size="sm"
              data-testid="compare-signoff"
              disabled={!canSignOff(report) || signOff.isPending}
              title={hint ?? undefined}
              onClick={() => {
                setError(null);
                signOff.mutate(undefined, { onSuccess: () => toast.success("Report signed off"), onError: (e) => setError(signOffConflictText(asPlatformError(e)?.code, asPlatformError(e)?.details) ?? describeError(e).title) });
              }}
            >
              {signOff.isPending ? "Signing off..." : "Sign off"}
            </Button>
          </div>
        }
      />
      <div className="space-y-4 p-4" data-testid="compare-report">
        <p className="text-sm text-muted-foreground">
          Column <code className="font-mono">{String(report.columnKey)}</code> against rule version {String(report.versionNo)}.
        </p>
        {isBuilding(report) ? <p role="status" data-testid="compare-building" className="text-sm">Building the report...</p> : null}
        {report.status === "failed" ? <p role="alert" data-testid="compare-failed" className="text-sm text-destructive">The comparison failed. Start it again.</p> : null}
        <dl data-testid="compare-counts" className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
          {([["Rows", s.rows], ["Equal", s.equal], ["Different", s.different], ["Errors", s.errors]] as const).map(([label, n]) => (
            <div key={label} className="rounded-md border p-2">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="font-medium tabular-nums">{n}</dd>
            </div>
          ))}
        </dl>
        {report.status === "signed_off" ? (
          <p data-testid="compare-signed" className="text-sm text-muted-foreground">Signed off{typeof report.signedOffAt === "string" ? ` at ${report.signedOffAt}` : ""}{typeof report.signedOffBy === "string" ? ` by ${report.signedOffBy}` : ""}.</p>
        ) : hint && report.status === "ready" ? (
          <p data-testid="compare-signoff-hint" className="text-xs text-muted-foreground">{hint}</p>
        ) : null}
        {error ? <p role="alert" data-testid="compare-error" className="text-sm text-destructive">{error}</p> : null}
        {s.truncated ? <p data-testid="compare-truncated" className="text-xs text-muted-foreground">Showing {s.listed} of {s.different + s.errors} differences.</p> : null}
        {rows.length === 0 && report.status !== "building" && report.status !== "failed" ? <p className="text-sm text-muted-foreground">No differences listed.</p> : null}
        <ul className="space-y-2">
          {rows.map((d) => (
            <DiffItem key={d.rowId} reportId={report.id} row={d} editable={editable} drafts={drafts} setDrafts={setDrafts} />
          ))}
        </ul>
      </div>
    </>
  );
}

function DiffItem({ reportId, row, editable, drafts, setDrafts }: { reportId: string; row: DiffRow; editable: boolean; drafts: NoteDrafts; setDrafts: React.Dispatch<React.SetStateAction<NoteDrafts>> }) {
  const note = useCompareNote(reportId);
  const [error, setError] = React.useState<string | null>(null);
  // A refetch changes `row.note`, not the local edit: an unsaved edit stays and is marked.
  const text = shownNote(row, drafts, editable);
  const dirty = isNoteDirty(row, drafts, editable);
  return (
    <li data-testid="compare-diff" data-row={row.rowId} data-noted={row.hasNote} className="space-y-2 rounded-md border p-3 text-xs">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <code className="font-mono">{row.rowId}</code>
        <span>stored <code className="font-mono">{showValue(row.stored)}</code></span>
        <span>computed <code className="font-mono">{showValue(row.computed)}</code></span>
        {row.difference !== null ? <span>difference <code className="font-mono">{row.difference}</code></span> : null}
        {row.suggestedCause ? <span className="text-muted-foreground">likely cause: {row.suggestedCause}</span> : null}
      </div>
      <div className="flex items-start gap-2">
        <textarea
          aria-label={`Note for row ${row.rowId}`}
          data-testid="compare-note"
          className="h-14 min-w-0 flex-1 rounded-md border bg-background p-2 text-xs disabled:opacity-60"
          value={text}
          maxLength={NOTE_MAX}
          disabled={!editable}
          onChange={(e) => setDrafts((d) => ({ ...d, [row.rowId]: e.target.value }))}
        />
        {editable ? (
          <Button
            size="sm"
            variant="outline"
            data-testid="compare-note-save"
            disabled={!dirty || !noteDraftValid(text) || note.isPending}
            onClick={() => {
              setError(null);
              const saved = text.trim();
              note.mutate(
                { rowId: row.rowId, note: saved },
                {
                  onSuccess: () => setDrafts((d) => (d[row.rowId]?.trim() === saved ? Object.fromEntries(Object.entries(d).filter(([k]) => k !== row.rowId)) : d)),
                  onError: (e) => setError(describeError(e).title),
                },
              );
            }}
          >
            Save note
          </Button>
        ) : null}
      </div>
      {dirty ? <p data-testid="compare-note-unsaved" className="text-muted-foreground">Unsaved note</p> : null}
      {error ? <p role="alert" className="text-destructive">{error}</p> : null}
    </li>
  );
}

