import type { SaveViewRequest, SortSpec, ViewDTO } from "@wb/types";

/** A request carries `sorts`, or `sort: null` for none (never both). */
export const sortFields = (sorts: SortSpec[]): { sorts: SortSpec[] } | { sort: null } => (sorts.length > 0 ? { sorts } : { sort: null });

/**
 * The save body for a view: its own fields, then `over`. A sort override replaces the view's sort form whole
 * (`sort` and `sorts` are dropped from the base first), so the body never carries both.
 */
export function bodyOfView(v: ViewDTO, over: Partial<SaveViewRequest> = {}): SaveViewRequest {
  return {
    name: v.name,
    scope: v.scope,
    isDefault: v.isDefault,
    filters: v.filters,
    ...sortFields(v.sorts),
    search: v.search,
    columns: v.columns,
    groupBy: v.groupBy,
    ...("sort" in over || "sorts" in over ? { sort: undefined, sorts: undefined } : {}),
    ...over,
  };
}
