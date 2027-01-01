"use client";

// Resolves the row ids stored in table-sourced attributes to labels through the existing rows API
// (`GET /v1/tables/:id/rows`, pages of 500, keyset `after`). There is no filter-by-id in that API, so the source
// table's rows are read (up to MAX_PAGES pages) once per (table, label column) and cached; ids are looked up in it.
// A table the caller may not view, or an id past the cap, resolves as unknown: the id itself is never the text.
import { useQueries, useQuery } from "@tanstack/react-query";
import type { AttributeDefinitionDTO, ListRowsResult, TableDTO } from "@wb/types";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { attributeLabelsFor, labelsFromQuery, rowLabelMap, sourcedIdsByTable, type RowLabels, type SourceRow } from "./attribute-sources";

const PAGE = 500;
const MAX_PAGES = 10;

function useFetchSourceRows() {
  const platform = usePlatform();
  return async (tableId: string, labelColumn: string): Promise<{ rows: SourceRow[]; truncated: boolean; column: TableDTO["columns"][number] | undefined }> => {
    // The column's type and choices turn a single_select name into its label.
    const table = await platform.get<TableDTO>(`/v1/tables/${tableId}`);
    const column = table.columns.find((c) => c.key === labelColumn);
    const rows: SourceRow[] = [];
    let truncated = false;
    let after: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const page = await platform.get<ListRowsResult>(`/v1/tables/${tableId}/rows`, { limit: PAGE, ...(after ? { after } : {}) });
      rows.push(...page.rows);
      if (!page.nextCursor) break;
      after = page.nextCursor;
      if (i === MAX_PAGES - 1) truncated = true;
    }
    return { rows, truncated, column };
  };
}

/** The live labels of a source table: `labels` is undefined until loaded; `failed` when the rows could not be read. */
export function useRowLabels(tableId: string | undefined, labelColumn: string | undefined): { labels: RowLabels | undefined; isPending: boolean; failed: boolean; truncated: boolean } {
  const fetchRows = useFetchSourceRows();
  const q = useQuery({
    queryKey: qk.sourceRows(tableId ?? "", labelColumn ?? ""),
    enabled: !!tableId && !!labelColumn,
    staleTime: 30_000,
    retry: false,
    queryFn: async () => {
      const r = await fetchRows(tableId!, labelColumn!);
      return { labels: rowLabelMap(r.rows, labelColumn!, r.column), truncated: r.truncated };
    },
  });
  // A failed read resolves to an empty map so ids show as unknown instead of loading forever.
  return { labels: labelsFromQuery(q), isPending: q.isPending && !!tableId, failed: q.isError, truncated: q.data?.truncated ?? false };
}

/** Labels for every sourced attribute among `defs`, keyed by attribute key; undefined while that table loads. */
export function useAttributeLabels(defs: readonly AttributeDefinitionDTO[] | undefined, valuesList: readonly Record<string, unknown>[]): Record<string, RowLabels | undefined> {
  const fetchRows = useFetchSourceRows();
  const sourced = (defs ?? []).filter((d) => d.source);
  // Only tables with at least one id to resolve are fetched.
  const tables = [...sourcedIdsByTable(sourced, valuesList)].filter(([, v]) => v.ids.size > 0).map(([k, v]) => ({ k, table: k.split("\u0000")[0]!, labelColumn: v.labelColumn }));
  const results = useQueries({
    queries: tables.map((t) => ({
      queryKey: qk.sourceRows(t.table, t.labelColumn),
      staleTime: 30_000,
      retry: false,
      queryFn: async () => {
        const r = await fetchRows(t.table, t.labelColumn);
        return { labels: rowLabelMap(r.rows, t.labelColumn, r.column), truncated: r.truncated };
      },
    })),
  });
  return attributeLabelsFor(sourced, tables.map((t, i) => ({ k: t.k, result: results[i] })));
}
