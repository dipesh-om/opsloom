// A pivot of a rollup result (CE-L4): rows by one dimension, columns by another, one measure in the cells. Pure.
// The server returns a rollup's measures as exact decimal strings; totals are added here as exact decimals too (BigInt on
// the digits), never as floats, and only for measures that add up (count and sum).
import type { ReportColumnDTO } from "@wb/types";
import { dimensionText } from "./series.ts";

export interface PivotCell {
  value: string | null;
  /** The server's `cell` param for the built rows behind this cell. */
  drill: string | null;
}

export interface Pivot {
  rowLabels: string[];
  colLabels: string[];
  cell(row: number, col: number): PivotCell;
  /** Sums by row and by column; null unless the measure adds up. */
  rowTotals: (string | null)[] | null;
  colTotals: (string | null)[] | null;
}

const DECIMAL = /^-?\d+(\.\d+)?$/;

/** Exact decimal sum of numeric strings and numbers (null and non-numbers are skipped); null when nothing was added. */
export function sumDecimals(values: readonly unknown[]): string | null {
  const parts = values.map((v) => (typeof v === "number" ? String(v) : v)).filter((v): v is string => typeof v === "string" && DECIMAL.test(v));
  if (parts.length === 0) return null;
  const scale = Math.max(...parts.map((p) => p.split(".")[1]?.length ?? 0));
  let total = 0n;
  for (const p of parts) {
    const neg = p.startsWith("-");
    const [int, frac = ""] = p.replace("-", "").split(".");
    const v = BigInt(int + frac.padEnd(scale, "0"));
    total += neg ? -v : v;
  }
  const neg = total < 0n;
  const digits = (neg ? -total : total).toString().padStart(scale + 1, "0");
  const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return neg && total !== 0n ? `-${text}` : text;
}

/** `result.rows` came from `groupBy=<rowKey>,<colKey>`; `drills` is parallel to the rows. */
export function buildPivot(result: { rows: Record<string, unknown>[]; drills?: string[] }, rowKey: string, colKey: string, measure: ReportColumnDTO): Pivot {
  const rowLabels: string[] = [];
  const colLabels: string[] = [];
  const cells = new Map<string, PivotCell[]>();
  const at = new Map<string, PivotCell>();
  result.rows.forEach((r, i) => {
    const rl = dimensionText(r[rowKey]);
    const cl = dimensionText(r[colKey]);
    if (!rowLabels.includes(rl)) rowLabels.push(rl);
    if (!colLabels.includes(cl)) colLabels.push(cl);
    const raw = r[measure.key];
    const cell: PivotCell = { value: raw === null || raw === undefined ? null : String(raw), drill: result.drills?.[i] ?? null };
    at.set(`${rowLabels.indexOf(rl)}\u0000${colLabels.indexOf(cl)}`, cell);
    cells.set(rl, [...(cells.get(rl) ?? []), cell]);
  });
  const adds = measure.fn === "count" || measure.fn === "sum";
  const empty: PivotCell = { value: null, drill: null };
  const get = (r: number, c: number) => at.get(`${r}\u0000${c}`) ?? empty;
  return {
    rowLabels,
    colLabels,
    cell: get,
    rowTotals: adds ? rowLabels.map((_, r) => sumDecimals(colLabels.map((__, c) => get(r, c).value))) : null,
    colTotals: adds ? colLabels.map((_, c) => sumDecimals(rowLabels.map((__, r) => get(r, c).value))) : null,
  };
}
