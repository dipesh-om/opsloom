// What the panel and compare pickers offer for a form's table: its link columns, the related views placed on `step_form`,
// the form's own actions, and the status columns. Pure, so the choices are tested without a DOM.
import type { ColumnDTO, FormDefinition, RelatedView } from "@wb/types";
import type { PanelContext } from "./problems";

type ColumnLike = Pick<ColumnDTO, "key" | "label" | "type" | "deletedAt" | "isSystem">;

const live = (c: ColumnLike) => c.deletedAt === null;

export function panelOptions(columns: readonly ColumnLike[], relatedViews: readonly Pick<RelatedView, "key" | "label" | "placements">[], def: Pick<FormDefinition, "actions">) {
  return {
    linkColumns: columns.filter((c) => live(c) && c.type === "link"),
    views: relatedViews.filter((v) => v.placements.includes("step_form")),
    actions: (def.actions ?? []).map((a) => ({ id: a.id, label: a.label ?? a.id })),
    statusColumns: columns.filter((c) => live(c) && c.type === "status"),
  };
}

/** The keys `localPanelProblems` checks a panel source against. */
export function panelContext(opts: ReturnType<typeof panelOptions>): PanelContext {
  return { linkColumns: opts.linkColumns.map((c) => c.key), views: opts.views.map((v) => v.key), actions: opts.actions.map((a) => a.id) };
}
