"use client";

import * as React from "react";
import { PlatformHttpError } from "@wb/types";
import type { ReportColumnDTO, ReportDefinition } from "@wb/types";
import { Badge } from "@wb/ui/components/badge";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { deltaSign, deltaText, DIFF_SHOW, diffKeyLabel, diffStatusLabel, formatExactDecimal, type DiffShow } from "@wb/core/reports/diff";
import { unitOf } from "@wb/core/reports/format";
import { useReportDiff } from "@wb/core/reports/use-report";
import type { MyReportDTO } from "@wb/core/reports/types";
import { formatCount } from "@/components/number-format";
import type { DimensionInfo } from "./report-filters";

const MAX_KEYS = 3;
/** A side that does not have the row, or no delta: said in words so a screen reader gets something. */
const NA = <span className="text-muted-foreground">n/a</span>;

// Native table parts: the shared `Table` wraps itself in its own scroll box, which a keyboard cannot reach. The diff is wide
// (three columns per measure), so it scrolls inside ONE focusable, labelled region instead.
const Table = (p: React.ComponentProps<"table">) => <table {...p} className="w-full caption-bottom text-sm" />;
const TableHeader = (p: React.ComponentProps<"thead">) => <thead {...p} className="[&_tr]:border-b" />;
const TableBody = (p: React.ComponentProps<"tbody">) => <tbody {...p} className="[&_tr:last-child]:border-0" />;
const TableRow = (p: React.ComponentProps<"tr">) => <tr {...p} className="border-b" />;
const TableHead = ({ className = "", ...p }: React.ComponentProps<"th">) => <th {...p} className={`h-9 whitespace-nowrap px-2 text-left align-middle font-medium ${className}`} />;
const TableCell = ({ className = "", ...p }: React.ComponentProps<"td">) => <td {...p} className={`whitespace-nowrap p-2 align-middle ${className}`} />;

interface Props {
  reportId: string;
  /** The other reports the reader can view. */
  others: MyReportDTO[];
  dimensions: DimensionInfo[];
  measures: ReportColumnDTO[];
  definitionMeasures?: ReportDefinition["measures"];
}

/** What the server said, in words for a person (it is a 422 for a key or measure the two reports do not share). */
function problemText(error: unknown): string {
  if (error instanceof PlatformHttpError) {
    if (error.code === "report_not_ready") return "One of the two reports is not built yet, or was rebuilt while this loaded. Try again.";
    if (error.status === 403) return "You are not allowed to view the other report.";
    if (error.status === 404) return "You cannot open the other report.";
    if ((error.details as { reason?: string } | undefined)?.reason === "rollup_too_many_groups") return "A side has too many keys to compare. Choose fewer or coarser keys.";
    return error.message;
  }
  return "Could not compare the reports.";
}

/**
 * Diff view: this report against another built report of the workspace, by key dimensions (`/diff`, both need `view`).
 * Values and deltas are the server's exact decimals (delta = other − this); the status is a word, never colour alone.
 */
export function ReportDiff({ reportId, others, dimensions, measures, definitionMeasures }: Props) {
  const [against, setAgainst] = React.useState("");
  const [keys, setKeys] = React.useState<string[]>(() => dimensions.slice(0, 1).map((d) => d.key));
  const [show, setShow] = React.useState<DiffShow>("diff");
  const ready = against !== "" && keys.length > 0;
  const q = useReportDiff(reportId, { against, keys: keys.join(","), show }, ready);
  const pages = q.data?.pages ?? [];
  const first = pages[0];
  const rows = pages.flatMap((p) => p.rows);
  const label = (k: string) => dimensions.find((d) => d.key === k)?.label ?? k;
  const measureOf = (k: string) => measures.find((m) => m.key === k);
  const show$ = (k: string) => {
    const col = measureOf(k);
    const unit = unitOf(definitionMeasures?.find((m) => m.key === k));
    // Exact text, never a float: a 20-digit amount or a 0.001 delta keeps every digit.
    const currency = col?.type === "currency" || col?.unit === "currency";
    return (v: string) => formatExactDecimal(v, { currency, suffix: !currency && unit === "percent" ? "%" : undefined });
  };
  const toggle = (k: string) => setKeys((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : cur.length < MAX_KEYS ? [...cur, k] : cur));

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t pt-2" data-testid="report-diff">
      <div className="flex flex-wrap items-end gap-3 px-3 pb-2">
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span id="diff-against">Compare with</span>
          <Select value={against} onValueChange={setAgainst}>
            <SelectTrigger size="sm" className="w-56" aria-labelledby="diff-against" data-testid="diff-against">
              <SelectValue placeholder="Choose a report" />
            </SelectTrigger>
            <SelectContent>
              {others.map((r) => (
                <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span id="diff-show">Show</span>
          <Select value={show} onValueChange={(v) => setShow(v as DiffShow)}>
            <SelectTrigger size="sm" className="w-56" aria-labelledby="diff-show" data-testid="diff-show">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DIFF_SHOW.map((s) => (
                <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div role="group" aria-label={`Match rows by (up to ${MAX_KEYS})`} className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span>Match rows by</span>
          <div className="flex flex-wrap gap-1">
            {dimensions.map((d) => (
              <Button key={d.key} type="button" size="xs" variant={keys.includes(d.key) ? "secondary" : "outline"} aria-pressed={keys.includes(d.key)} onClick={() => toggle(d.key)} data-testid={`diff-key-${d.key}`}>
                {d.label}
              </Button>
            ))}
          </div>
        </div>
      </div>
      {ready && q.isLoading && <p role="status" className="px-3 pb-2 text-xs text-muted-foreground" data-testid="diff-loading">Comparing…</p>}
      {against === "" && <p role="status" className="px-3 pb-2 text-xs text-muted-foreground">Choose the report to compare with.</p>}
      {keys.length === 0 && <p role="status" className="px-3 pb-2 text-xs text-muted-foreground">Choose at least one key to match rows by.</p>}
      {q.isError && <p role="alert" className="px-3 pb-2 text-xs text-destructive" data-testid="diff-error">{problemText(q.error)}</p>}
      {first && (
        <>
          <p role="status" className="flex flex-wrap gap-1.5 px-3 pb-2 text-xs" data-testid="diff-counts">
            <Badge variant="outline">{formatCount(first.counts.changed)} changed</Badge>
            <Badge variant="outline">{formatCount(first.counts.onlyA)} only in this report</Badge>
            <Badge variant="outline">{formatCount(first.counts.onlyB)} only in the other</Badge>
            <Badge variant="outline">{formatCount(first.counts.same)} the same</Badge>
          </p>
          <div role="region" aria-label="Differences, scrollable" tabIndex={0} className="mx-3 mb-3 max-h-[60vh] shrink-0 overflow-auto rounded-md focus-visible:ring-2 focus-visible:ring-ring">
            {rows.length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground" data-testid="diff-empty">Nothing to show for this choice.</p>
            ) : (
              <Table aria-label="Differences between the two reports" data-testid="diff-table">
                <TableHeader>
                  <TableRow>
                    {first.keys.map((k) => (
                      <TableHead key={k} scope="col" rowSpan={2}>{label(k)}</TableHead>
                    ))}
                    <TableHead scope="col" rowSpan={2}>Status</TableHead>
                    {first.measures.map((m) => (
                      <TableHead key={m} scope="colgroup" colSpan={3} className="border-l text-center">{measureOf(m)?.label ?? m}</TableHead>
                    ))}
                  </TableRow>
                  <TableRow>
                    {first.measures.flatMap((m) => [
                      <TableHead key={`${m}-a`} scope="col" className="border-l text-right">This</TableHead>,
                      <TableHead key={`${m}-b`} scope="col" className="text-right">Other</TableHead>,
                      <TableHead key={`${m}-d`} scope="col" className="text-right">Change</TableHead>,
                    ])}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r, i) => (
                    <TableRow key={i} data-status={r.status}>
                      {first.keys.map((k) => (
                        <TableCell key={k}>{diffKeyLabel(r.keys[k])}</TableCell>
                      ))}
                      <TableCell>
                        <Badge variant={r.status === "same" ? "outline" : "secondary"}>{diffStatusLabel(r.status)}</Badge>
                      </TableCell>
                      {first.measures.flatMap((m) => {
                        const v = r.measures[m]!;
                        const f = show$(m);
                        const sign = deltaSign(v.delta);
                        return [
                          <TableCell key={`${m}-a`} className="border-l text-right tabular-nums">{v.a === null ? NA : f(v.a)}</TableCell>,
                          <TableCell key={`${m}-b`} className="text-right tabular-nums">{v.b === null ? NA : f(v.b)}</TableCell>,
                          <TableCell key={`${m}-d`} className={`text-right tabular-nums ${sign === null || sign === 0 ? "" : "font-medium"}`}>{deltaText(v.delta, f) || NA}</TableCell>,
                        ];
                      })}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {q.hasNextPage && (
              <Button size="sm" variant="outline" className="mt-2" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()} data-testid="diff-more">
                {q.isFetchingNextPage ? "Loading…" : "Load more"}
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
