"use client";

import { kMinErrorText, withSuppressed } from "@wb/core/reports/suppressed";
import * as React from "react";
import { XIcon } from "lucide-react";
import type { FilterItem, ReportColumnDTO, ReportDefinition } from "@wb/types";
import { Button } from "@wb/ui/components/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@wb/ui/components/select";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@wb/ui/components/table";
import { formatMeasure, unitOf } from "@wb/core/reports/format";
import { buildPivot } from "@wb/core/reports/pivot";
import { REPORT_CHART_LIMIT, useReportPivot, useReportRows } from "@wb/core/reports/use-report";
import { formatCount, formatRupees } from "@/components/number-format";
import { ReportTable } from "./report-table";
import type { DimensionInfo } from "./report-filters";

interface Props {
  reportId: string;
  dimensions: DimensionInfo[];
  /** Measures of the report (from any rows result). */
  measures: ReportColumnDTO[];
  definitionMeasures?: ReportDefinition["measures"];
  filters: FilterItem[];
}

/**
 * Pivot view: rows by one dimension, columns by another, one measure in the cells. It is a rollup (`groupBy=row,col`), so
 * values are the server's exact decimals; a cell opens the built rows behind it (`cell`), which add up to the cell. Row and
 * column totals are shown for counts and sums only (an average does not add up).
 */
export function ReportPivot({ reportId, dimensions, measures, definitionMeasures, filters }: Props) {
  const usable = measures.filter((m) => m.rollupable !== false);
  const [rowKey, setRowKey] = React.useState(dimensions[0]?.key ?? "");
  const [colKey, setColKey] = React.useState(dimensions[1]?.key ?? "");
  const [measureKey, setMeasureKey] = React.useState(usable[0]?.key ?? "");
  const [drill, setDrill] = React.useState<{ token: string; title: string } | null>(null);
  const measure = usable.find((m) => m.key === measureKey) ?? usable[0];
  const ready = rowKey !== "" && colKey !== "" && rowKey !== colKey && !!measure;
  const q = useReportPivot(reportId, { filters, sorts: [], groupBy: [rowKey, colKey] }, ready);
  const rowsBehind = useReportRows(reportId, { filters, sorts: [], cell: drill?.token }, drill !== null);

  if (dimensions.length < 2 || usable.length === 0) {
    return <p className="px-3 py-6 text-sm text-muted-foreground" data-testid="report-pivot-unavailable">A pivot needs two dimensions and a measure that can be rolled up.</p>;
  }
  const pivot = q.data && measure ? buildPivot(q.data, rowKey, colKey, measure) : null;
  const isCurrency = measure?.type === "currency" || measure?.unit === "currency";
  const unit = unitOf(definitionMeasures?.find((m) => m.key === measure?.key));
  const show = (v: string | null) => (v === null ? "" : isCurrency ? formatRupees(v) : formatMeasure(v, unit));
  const label = (k: string) => dimensions.find((d) => d.key === k)?.label ?? k;
  const pick = (title: string, value: string, set: (v: string) => void, items: { key: string; label: string }[]) => (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      <span id={`pivot-${title}`}>{title}</span>
      <Select value={value} onValueChange={(v) => { set(v); setDrill(null); }}>
        <SelectTrigger size="sm" className="w-44" aria-labelledby={`pivot-${title}`} data-testid={`pivot-${title.toLowerCase()}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((i) => (
            <SelectItem key={i.key} value={i.key}>{i.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t pt-2" data-testid="report-pivot">
      <div className="flex flex-wrap items-end gap-3 px-3 pb-2">
        {pick("Rows", rowKey, setRowKey, dimensions)}
        {pick("Columns", colKey, setColKey, dimensions)}
        {pick("Value", measure?.key ?? "", setMeasureKey, usable)}
      </div>
      {rowKey === colKey && <p role="status" className="px-3 pb-2 text-xs text-muted-foreground">Choose two different dimensions.</p>}
      {q.isError && <p role="alert" className="px-3 pb-2 text-xs text-destructive">{kMinErrorText(q.error) ?? "Could not load the pivot."}</p>}
      {pivot && (
        <div className="max-h-[55vh] shrink-0 overflow-auto px-3 pb-3">
          <Table aria-label={`${measure!.label} by ${label(rowKey)} and ${label(colKey)}`} data-testid="report-pivot-table">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{label(rowKey)}</TableHead>
                {pivot.colLabels.map((c) => (
                  <TableHead key={c} scope="col" className="text-right">{c}</TableHead>
                ))}
                {pivot.rowTotals && <TableHead scope="col" className="text-right">Total</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {pivot.rowLabels.map((r, ri) => (
                <TableRow key={r}>
                  <TableHead scope="row" className="bg-transparent text-foreground">{r}</TableHead>
                  {pivot.colLabels.map((c, ci) => {
                    const cell = pivot.cell(ri, ci);
                    return (
                      <TableCell key={c} className="text-right tabular-nums">
                        {cell.drill ? (
                          <Button variant="ghost" size="xs" className="tabular-nums" aria-label={`${show(cell.value) || "Empty"}: show the rows for ${r}, ${c}`} onClick={() => setDrill({ token: cell.drill!, title: `${r} × ${c}` })}>
                            {show(cell.value)}
                          </Button>
                        ) : null}
                      </TableCell>
                    );
                  })}
                  {pivot.rowTotals && <TableCell className="text-right font-medium tabular-nums">{show(pivot.rowTotals[ri]!)}</TableCell>}
                </TableRow>
              ))}
            </TableBody>
            {pivot.colTotals && (
              <TableFooter>
                <TableRow>
                  <TableHead scope="row" className="bg-transparent text-foreground">Total</TableHead>
                  {pivot.colTotals.map((t, ci) => (
                    <TableCell key={ci} className="text-right tabular-nums">{show(t)}</TableCell>
                  ))}
                  {pivot.rowTotals && <TableCell />}
                </TableRow>
              </TableFooter>
            )}
          </Table>
          {q.data?.nextCursor && <p className="mt-1 text-xs text-muted-foreground" data-testid="report-pivot-truncated">Showing the first {formatCount(REPORT_CHART_LIMIT)} cells; filter the report to see the rest.</p>}
        </div>
      )}
      {drill && (
        <section aria-label="Rows behind the cell" className="flex min-h-64 flex-1 flex-col border-t" data-testid="report-pivot-drill">
          <div className="flex items-center gap-2 px-3 py-1 text-xs">
            <span className="font-medium">Rows behind {drill.title}</span>
            <Button variant="ghost" size="icon-xs" aria-label="Close the rows" onClick={() => setDrill(null)}>
              <XIcon />
            </Button>
          </div>
          {rowsBehind.isError && <p role="alert" className="px-3 pb-2 text-xs text-destructive" data-testid="report-pivot-drill-error">{kMinErrorText(rowsBehind.error) ?? "Could not load the rows."}</p>}
          <ReportTable
            columns={rowsBehind.data?.pages.at(-1)?.columns ?? []}
            rows={(rowsBehind.data?.pages ?? []).flatMap((p) => withSuppressed(p.rows, p.suppressed))}
            measures={definitionMeasures}
            sorts={[]}
            onSortsChange={() => undefined}
            loading={rowsBehind.isPending}
            hasMore={rowsBehind.hasNextPage}
            loadingMore={rowsBehind.isFetchingNextPage}
            onLoadMore={() => void rowsBehind.fetchNextPage()}
            total={rowsBehind.data?.pages.at(-1)?.total ?? 0}
            totalIsEstimate={false}
          />
        </section>
      )}
    </div>
  );
}
