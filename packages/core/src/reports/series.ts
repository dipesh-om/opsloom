// Shapes a rows result into the `{data, xKey, series}` of the chart wrappers in @wb/ui/blocks/charts. Pure.
import type { ReportColumnDTO, ReportDisplay, SortSpec } from "@wb/types";

export interface ChartData {
  xKey: string;
  series: string[];
  data: Record<string, string | number | null>[];
}

export const EMPTY_LABEL = "(Empty)";

/** A dimension cell as text: a link shows its title (else its id), an empty value reads "(Empty)". */
export function dimensionText(value: unknown): string {
  if (value === null || value === undefined || value === "") return EMPTY_LABEL;
  if (typeof value === "object" && !Array.isArray(value)) {
    const link = value as { id?: unknown; title?: unknown };
    return typeof link.title === "string" && link.title ? link.title : link.id !== undefined ? String(link.id) : EMPTY_LABEL;
  }
  return String(value);
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * x is `display.x` when that dimension is in the result (group-by may have removed it), else the first dimension;
 * `display.series` pivots one column per value; y is `display.y` restricted to the measures present (default: every
 * measure). Rows keep the order they arrive in (the chart query sorts them). Null when there is nothing to draw (chart "none", no rows, no dimension or no measure).
 */
export function shapeSeries(result: { columns: readonly ReportColumnDTO[]; rows: readonly Record<string, unknown>[] }, display: Pick<ReportDisplay, "chart" | "x" | "series" | "y"> | undefined): ChartData | null {
  if (display?.chart === "none" || result.rows.length === 0) return null;
  const dims = result.columns.filter((c) => c.kind === "dimension");
  const measures = result.columns.filter((c) => c.kind === "measure");
  if (dims.length === 0 || measures.length === 0) return null;
  const x = dims.find((d) => d.key === display?.x) ?? dims[0]!;
  const seriesDim = dims.find((d) => d.key === display?.series && d.key !== x.key);
  const wanted = (display?.y ?? []).map((k) => measures.find((m) => m.key === k)).filter((m): m is ReportColumnDTO => !!m);
  const ys = wanted.length ? wanted : measures;

  const xValues: string[] = [];
  const cells = new Map<string, Map<string, number | null>>();
  const names: string[] = [];
  const nameOf = (value: string | null, m: ReportColumnDTO) => (value === null ? m.label : ys.length > 1 ? `${value}, ${m.label}` : value);
  for (const row of result.rows) {
    const xv = dimensionText(row[x.key]);
    if (!cells.has(xv)) {
      cells.set(xv, new Map());
      xValues.push(xv);
    }
    const at = cells.get(xv)!;
    const sv = seriesDim ? dimensionText(row[seriesDim.key]) : null;
    for (const m of ys) {
      const name = nameOf(sv, m);
      if (!names.includes(name)) names.push(name);
      const v = num(row[m.key]);
      at.set(name, v === null ? (at.get(name) ?? null) : (at.get(name) ?? 0) + v);
    }
  }
  // a series named like the x key must not overwrite the x value: the x key is prefixed until it is free
  let xKey = x.key;
  while (names.includes(xKey)) xKey = `_${xKey}`;
  const data = xValues.map((xv) => {
    const out: Record<string, string | number | null> = { [xKey]: xv };
    for (const name of names) out[name] = cells.get(xv)!.get(name) ?? null;
    return out;
  });
  return { xKey, series: names, data };
}

export interface ChartQuery {
  groupBy: string[];
  sorts: SortSpec[];
}

/**
 * The query the chart runs on its own (the grid's grouping and paging do not apply): group by the x dimension and the
 * series dimension (when different), sorted by x ascending when x is a date, else by the first measure descending.
 * Null when there is no dimension to put on x. `x` falls back to the first known dimension, as shapeSeries does.
 */
export function chartQuery(
  display: Pick<ReportDisplay, "chart" | "x" | "series" | "y"> | undefined,
  dimensions: readonly { key: string; type: string }[],
  measureKeys: readonly string[],
): ChartQuery | null {
  if (display?.chart === "none") return null;
  const x = dimensions.find((d) => d.key === display?.x) ?? dimensions[0];
  if (!x) return null;
  const series = dimensions.find((d) => d.key === display?.series && d.key !== x.key);
  const groupBy = [x.key, ...(series ? [series.key] : [])];
  const measure = (display?.y ?? []).find((k) => measureKeys.includes(k)) ?? measureKeys[0];
  const sorts: SortSpec[] = x.type === "date" ? [{ column: x.key, dir: "asc" }] : measure ? [{ column: measure, dir: "desc" }] : [];
  return { groupBy, sorts };
}
