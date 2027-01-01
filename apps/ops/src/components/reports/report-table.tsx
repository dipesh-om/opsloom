"use client";

import * as React from "react";
import type { ReportColumnDTO, ReportDefinition, SortSpec } from "@wb/types";
import { DataGrid, type DataGridColumn } from "@wb/ui/blocks/data-grid";
import { formatMeasure, unitOf } from "@wb/core/reports/format";
import { formatRupees } from "@/components/number-format";
import { dimensionText } from "@wb/core/reports/series";
import { isSuppressed, TOO_FEW_TEXT } from "@wb/core/reports/suppressed";
import { applyGridSorting, sortsToGrid } from "@wb/core/table-grid/sorts";

type Row = Record<string, unknown>;

/** The cell of one column: measures by unit (hours and percent to 1 decimal place), link dimensions by title, the rest as text. */
function reportColumn(col: ReportColumnDTO, measure: ReportDefinition["measures"][number] | undefined): DataGridColumn<Row> {
  if (col.kind === "measure") {
    // currency in rupees with Indian grouping, never truncated; every other measure by its unit
    const unit = unitOf(measure);
    const isCurrency = col.type === "currency" || col.unit === "currency";
    return {
      id: col.key,
      header: col.label,
      sortable: true,
      align: "right",
      className: "tabular-nums",
      accessor: (r) => r[col.key],
      cell: ({ row, value }) =>
        isSuppressed(row, col.key) ? (
          <span className="whitespace-nowrap text-muted-foreground" data-suppressed>{TOO_FEW_TEXT}</span>
        ) : (
          <span className="whitespace-nowrap">{isCurrency ? formatRupees(value) : formatMeasure(value, unit)}</span>
        ),
    };
  }
  return {
    id: col.key,
    header: col.label,
    sortable: true,
    accessor: (r) => r[col.key],
    cell: ({ value }) => <span className="truncate">{value === null || value === undefined || value === "" ? "" : dimensionText(value)}</span>,
  };
}

export interface ReportTableProps {
  columns: ReportColumnDTO[];
  rows: Row[];
  /** The definition's measures, when the reader may see it (for units). */
  measures?: ReportDefinition["measures"];
  sorts: SortSpec[];
  onSortsChange(next: SortSpec[]): void;
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore(): void;
  total: number;
  totalIsEstimate: boolean;
}

/** The report grid: server-side multi-sort (shift-click adds a key, up to three) and keyset paging by scrolling. */
export function ReportTable({ columns, rows, measures, sorts, onSortsChange, loading, hasMore, loadingMore, onLoadMore, total, totalIsEstimate }: ReportTableProps) {
  const [hint, setHint] = React.useState<string | null>(null);
  const gridColumns = React.useMemo(() => columns.map((c) => reportColumn(c, measures?.find((m) => m.key === c.key))), [columns, measures]);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="report-grid">
      {hint && (
        <p role="status" className="border-b bg-muted px-3 py-1 text-xs">
          {hint}
        </p>
      )}
      <DataGrid<Row>
        aria-label="Report rows"
        columns={gridColumns}
        data={rows}
        getRowId={(_, i) => String(i)}
        sorting={sortsToGrid(sorts)}
        onSortingChange={(next) => {
          const edit = applyGridSorting(sorts, next);
          setHint(edit.hint ? (edit.message ?? null) : null);
          if (!edit.hint) onSortsChange(edit.sorts);
        }}
        loading={loading}
        hasMore={hasMore}
        loadingMore={loadingMore}
        onLoadMore={onLoadMore}
        totalCount={totalIsEstimate ? -1 : total}
        emptyState={<p className="px-3 py-6 text-sm text-muted-foreground">No rows match these filters.</p>}
      />
    </div>
  );
}
