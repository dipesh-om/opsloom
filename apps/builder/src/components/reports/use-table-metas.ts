"use client";

// The designer's table catalog: every table of the workspace by name, and the columns of the ones the definition reads.
import { useQueries, useQueryClient } from "@tanstack/react-query";
import type { TableDTO } from "@wb/types";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { useWorkspaceTables } from "@/components/rules/table-pick";
import type { ReportDefinition } from "@/lib/reports-dto";
import { MAX_JOINS, tablesInUse, type TableMeta } from "./definition-model";

const withColumns = (s: TableMeta, t: TableDTO | undefined): TableMeta =>
  t && Array.isArray(t.columns)
    ? { ...s, columns: t.columns.filter((c) => !c.deletedAt).map((c) => ({ key: c.key, label: c.label, type: c.type, linkTableId: c.linkTableId, dto: c })) }
    : s;

export function useTableMetas(def: ReportDefinition | undefined): { metas: TableMeta[]; loading: boolean } {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const { tables, query } = useWorkspaceTables();
  const summaries: TableMeta[] = tables.map((t) => ({ id: t.id, key: t.key, name: t.name, columns: [] }));
  const build = () => summaries.map((s) => withColumns(s, queryClient.getQueryData<TableDTO>(qk.table(s.id))));
  // A join's target is only known once its parent's columns are in the cache: follow the chain with what is cached.
  let needed: string[] = [];
  for (let i = 0; def && i <= MAX_JOINS; i++) {
    const next = tablesInUse(def, build());
    if (next.length === needed.length && next.every((id) => needed.includes(id))) break;
    needed = next;
  }
  const loaded = useQueries({
    queries: needed.map((id) => ({ queryKey: qk.table(id), queryFn: () => platform.get<TableDTO>(`/v1/tables/${id}`), retry: false })),
  });
  return { metas: build(), loading: query.isPending || loaded.some((q) => q.isPending) };
}
