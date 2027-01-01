// The table designer's tabs (`?tab=`); an unknown or missing value is the Columns tab.
export const TABLE_TABS = ["columns", "data", "checks", "workflows", "inflow", "access"] as const;
export type TableTab = (typeof TABLE_TABS)[number];

export function parseTab(v: string | string[] | undefined): TableTab {
  const s = Array.isArray(v) ? v[0] : v;
  return TABLE_TABS.find((t) => t === s) ?? "columns";
}
