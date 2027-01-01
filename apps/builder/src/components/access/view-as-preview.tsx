"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ExplainResult, RowDTO, TableDTO, ViewAsSubject } from "@wb/types";
import { TableGrid, foldReasons, previewAccess, tk } from "@wb/core/table-grid";
import type { TableViewState } from "@wb/core/table-grid/state";
import { describeError } from "@/lib/errors";
import { usePlatform } from "@/lib/platform";
import { qk } from "@/lib/query-keys";
import { GridHost } from "@/components/tables/grid-host";
import { findPreviewRow } from "./cached-row";
import { withExplicitColumns } from "./grid-access";
import { purgeViewAsCaches } from "./view-as-cache";
import { RecordPreview } from "./record-preview";
import { actionRows, columnLevel, formatSubject, subjectParam, why } from "./view-as";
import { WhyPopover } from "./why-popover";
import { sectionTitleClass } from "@wb/ui/lib/typography";

const EMPTY_STATE: TableViewState = { filters: [], sorts: [], search: null, viewId: null, groupBy: null };

/**
 * The preview of a table as `subject` sees it (needs manage_access). READ-ONLY, on purpose: the only requests are
 * `GET /v1/tables/:id/rows?viewAs=` (made by the shared `TableGrid`, read-only, never cached across visits: see the purge below, with the subject's access as
 * `accessOverride` run through `foldReasons` and `previewAccess`) and `POST /v1/tables/:id/explain` (which reads); there is no mutation hook here.
 * The banner stays visible. A refusal (unknown role, no such member, no permission) shows one neutral message and no preview.
 *
 * OPEN INTERFACE QUESTIONS: (1) `EffectiveAccess.columns` is keyed by column key or id? Both are read (key first).
 * (2) `explain` gives reasons for the subject's actions, columns and, with a `rowId`, transitions; a transition the
 * subject does not hold is listed only if it has a reason.
 */
function ViewAsPreviewInner({ table, subject, nameOf, roleName }: { table: TableDTO; subject: ViewAsSubject; nameOf?: (userId: string) => string | undefined; roleName?: string }) {
  const platform = usePlatform();
  const queryClient = useQueryClient();
  const param = subjectParam(subject);
  const [selected, setSelected] = React.useState<RowDTO | null>(null);
  const [gridState, setGridState] = React.useState<TableViewState>(EMPTY_STATE);

  // The grid's view-as queries (rows, facets, groups) use the app's default freshness, which would show a role's
  // old access for up to 30 s after it changed (and a Data-tab edit patches every cached rows list with the admin's
  // row). `TableGrid` has no query-options prop, so they are removed on entering the preview, on a change of subject
  // and on leaving.
  // Runs once per mount (the outer component keys this one by table and subject), before the grid first renders.
  React.useState(() => purgeViewAsCaches(queryClient, table.id));
  React.useEffect(() => () => purgeViewAsCaches(queryClient, table.id), [queryClient, table.id]);

  const explain = useQuery({
    queryKey: qk.explain(table.id, param),
    queryFn: () => platform.post<ExplainResult>(`/v1/tables/${table.id}/explain`, { as: subject }),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const rowExplain = useQuery({
    queryKey: qk.explain(table.id, param, selected?.id),
    queryFn: () => platform.post<ExplainResult>(`/v1/tables/${table.id}/explain`, { as: subject, rowId: selected!.id }),
    enabled: !!selected,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

  const label = "roleKey" in subject && roleName ? `role ${roleName}` : formatSubject(subject, nameOf);
  const banner = (
    <div role="status" data-testid="view-as-banner" className="rounded-md border border-warning/40 bg-warning-subtle px-3 py-2 text-sm font-medium text-warning-foreground">
      {`Previewing as ${label} — read-only`}
    </div>
  );

  if (explain.isPending) return <p className="text-sm text-muted-foreground">Loading preview…</p>;
  if (explain.isError) {
    // One neutral message for unknown_role / not_found / forbidden: it never says which of them it was.
    const code = (explain.error as { code?: string } | null)?.code;
    const neutral = code === "unknown_role" || code === "not_found" || code === "forbidden";
    return (
      <p role="alert" className="text-sm text-destructive" data-testid="view-as-error">
        {neutral ? "This subject can't be previewed: it doesn't exist, or you don't have access." : describeError(explain.error).title}
      </p>
    );
  }

  const result = explain.data;
  const visible = table.columns.filter((c) => !c.deletedAt && !c.hidden);
  // The grid renders the subject's access with every write off (the same fold ops uses); columns it hides are absent.
  // Fail closed: every column of the table gets an explicit level (a column the access does not list is hidden).
  const access = previewAccess(withExplicitColumns(foldReasons(result.access, result.reasons), table.columns));
  const openRow = (id: string) =>
    setSelected(
      findPreviewRow(
        queryClient.getQueryCache().findAll({ queryKey: tk.rows(table.id), type: "active" }).map((q) => ({ queryKey: q.queryKey, data: q.state.data, dataUpdatedAt: q.state.dataUpdatedAt })),
        param,
        id,
      ),
    );

  return (
    <div className="space-y-4" data-testid="view-as-preview">
      {banner}
      <section className="space-y-1">
        <h2 className={sectionTitleClass}>Actions</h2>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm" data-testid="view-as-actions">
          {actionRows(result).map((r) => (
              <li key={r.key} data-allowed={r.allowed}>
                {r.key}: {r.allowed ? "allowed" : "not allowed"}
                <WhyPopover text={why(result, "action", r.key)} label={`${r.key} is ${r.allowed ? "allowed" : "not allowed"}`} />
              </li>
          ))}
        </ul>
      </section>
      <section className="space-y-1">
        <h2 className={sectionTitleClass}>Columns</h2>
        <ul className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2" data-testid="view-as-columns">
          {visible.map((c) => (
            <li key={c.id} data-testid={`view-as-column-${c.key}`}>
              {c.label}: {columnLevel(result.access, c)}
              <WhyPopover text={why(result, "column", c.key)} label={`${c.label} is ${columnLevel(result.access, c)}`} />
            </li>
          ))}
        </ul>
      </section>
      <section className="space-y-2">
        <h2 className={sectionTitleClass}>Rows</h2>
        <div className="flex min-h-[20rem] flex-col rounded-lg border bg-background" data-testid="preview-rows">
                    <GridHost>
            <TableGrid
              key={param}
              tableId={table.id}
              state={gridState}
              onStateChange={setGridState}
              accessOverride={access}
              viewAs={param}
              readOnly
              onOpenRow={openRow}
            />
          </GridHost>
        </div>
      </section>
      {selected &&
        (rowExplain.isError ? (
          <p role="alert" className="text-sm text-destructive">{describeError(rowExplain.error).title}</p>
        ) : rowExplain.data ? (
          <RecordPreview table={table} row={selected} explain={rowExplain.data} />
        ) : (
          <p className="text-sm text-muted-foreground">Loading record…</p>
        ))}
    </div>
  );
}

export function ViewAsPreview(props: { table: TableDTO; subject: ViewAsSubject; nameOf?: (userId: string) => string | undefined; roleName?: string }) {
  return <ViewAsPreviewInner key={`${props.table.id}:${subjectParam(props.subject)}`} {...props} />;
}
