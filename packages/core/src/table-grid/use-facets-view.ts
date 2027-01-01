"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { encodeFilters, type ColumnDTO, type LinkRef, type ListRowsResult } from "@wb/types";
import { usePlatform } from "../platform/react";
import { rawValue } from "./cells";
import type { FacetsView } from "./filter-value-editor";
import { tk } from "./keys";
import type { TableViewState } from "./state";
import { useFacets, useMemberNames, useTableMeta } from "./use-table-query";

/** The search box narrows the facet request this long after the last keystroke. */
export const FACET_SEARCH_DELAY_MS = 300;

const MEMBER_TYPES: readonly string[] = ["member", "created_by", "updated_by"];
const MAX_RESOLVED = 100;

export interface FacetsViewOptions {
  /** The values already chosen (the clause's value): their labels are resolved even when the list no longer holds them. */
  selected?: readonly unknown[];
  /** "View as" subject, passed through to the facets request. */
  viewAs?: string;
  /** Whether "(Empty)" may be picked (a multi-select cannot filter on it). Default true. */
  allowEmpty?: boolean;
}

/**
 * Everything a facet checklist needs for one column, shared by the header popover, the chips and the builder: the
 * debounced search box, the cascading facet request (`filters` are ALL the active filters, the server leaves out the
 * column's own), a memory of every label seen (a value a cascading filter dropped keeps its name), and labels for the
 * chosen values that were never in the list (past the top 200, or cascaded out before this mounted): member names from
 * the workspace members, link titles from one rows request by id, option labels from the column.
 * `enabled: false` sends no request.
 */
export function useFacetsView(
  tableId: string,
  column: ColumnDTO,
  filters: TableViewState["filters"],
  search: string | null | undefined,
  enabled: boolean,
  opts: FacetsViewOptions = {},
): FacetsView {
  const [within, setWithin] = React.useState("");
  const [term, setTerm] = React.useState("");
  React.useEffect(() => {
    const t = setTimeout(() => setTerm(within.trim()), FACET_SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [within]);

  const facetQuery = useFacets(tableId, column.id, { filters, search: search ?? null }, { within: term, enabled, viewAs: opts.viewAs });
  const seen = React.useRef(new Map<unknown, string>());
  for (const v of facetQuery.data?.values ?? []) if (v.value !== null) seen.current.set(v.value, v.label);

  const ids = React.useMemo(
    () => (opts.selected ?? []).filter((v): v is string => typeof v === "string" && !seen.current.has(v)),
    // `seen` changes with the facet data
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [opts.selected, facetQuery.data],
  );
  const resolved = useValueLabels(tableId, column, ids, enabled);
  const labelOf = React.useCallback(
    (v: unknown): string | undefined => seen.current.get(v) ?? resolved(v),
    // `seen` is a ref: the callback is renewed whenever a lookup it reads changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [resolved, facetQuery.data],
  );

  return {
    values: facetQuery.data?.values ?? [],
    partial: facetQuery.data?.partial ?? false,
    loading: enabled && (facetQuery.isPending || (facetQuery.isPlaceholderData && facetQuery.isFetching)),
    error: facetQuery.isError && !facetQuery.data,
    within,
    onWithin: setWithin,
    allowEmpty: opts.allowEmpty ?? true,
    labelOf,
  };
}

/**
 * Labels for filter values that are ids or codes: member names (workspace members), link titles (one rows request by
 * id, at most 100 ids) and option labels (from the column). Returns a lookup that gives `undefined` until a label is
 * known; chips and the facet checklist fall back to the raw value meanwhile.
 */
export function useValueLabels(tableId: string, column: ColumnDTO, values: readonly unknown[], enabled = true): (value: unknown) => string | undefined {
  const platform = usePlatform();
  const meta = useTableMeta(tableId);
  const members = useMemberNames(enabled && MEMBER_TYPES.includes(column.type) ? meta.data?.workspaceId : undefined);
  const choices = column.options.choices;
  const ids = React.useMemo(() => [...new Set(values.filter((v): v is string => typeof v === "string"))].sort().slice(0, MAX_RESOLVED), [values]);
  const linkLabels = useQuery({
    queryKey: [...tk.table(tableId), "facet-labels", column.key, ids] as const,
    enabled: enabled && column.type === "link" && ids.length > 0,
    staleTime: 60_000,
    queryFn: async () => {
      const res = await platform.get<ListRowsResult>(`/v1/tables/${tableId}/rows`, {
        limit: String(MAX_RESOLVED),
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        filters: encodeFilters([{ column: column.key, op: "in", value: ids }]),
      });
      const out = new Map<string, string>();
      for (const row of res.rows) {
        const cell = rawValue(column, row);
        for (const ref of (Array.isArray(cell) ? cell : [cell]) as (LinkRef | null)[]) if (ref?.id) out.set(ref.id, ref.title || ref.id.slice(0, 8));
      }
      return out;
    },
  });
  return React.useCallback(
    (v: unknown) => (typeof v === "string" ? (members?.get(v) ?? linkLabels.data?.get(v) ?? choices?.find((c) => c.value === v)?.label) : undefined),
    [members, linkLabels.data, choices],
  );
}
