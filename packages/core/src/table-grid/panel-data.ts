// The host's reads for form `panel` fields and photo checklist compare (PFP-T5). Nothing new is read: a panel goes through
// the existing row read and the related-view read, compare through the related read's step history plus the row read, all
// as the person filling the form (the server applies view grants, row scope and hidden columns).
import type { PhotoChecklistValue, RelatedViewResult, RowDetailDTO, TableDTO } from "@wb/types";
import type { PanelData, PanelViewColumn } from "@wb/forms";

export type PanelGet = <T>(path: string, query?: Record<string, string>) => Promise<T>;

export type PanelDataTarget = { get: PanelGet; tableId: string; rowId: string };

const seg = encodeURIComponent;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Values of `record` for `columns` (all of them when omitted); a column the reader can't see is absent from `record`, so absent here. */
function pick(values: Record<string, unknown>, columns?: string[]): Record<string, unknown> {
  if (!columns?.length) return { ...values };
  return Object.fromEntries(columns.filter((k) => Object.hasOwn(values, k)).map((k) => [k, values[k]]));
}

/** A link cell's text: the other row's title. */
function show(v: unknown): unknown {
  return isRecord(v) && "title" in v ? (v.title ?? v.id) : v;
}

/** The linked record behind link column `column` of this form's row; null when nothing is linked or it can't be read. */
export async function readLinked(t: PanelDataTarget, column: string, columns?: string[]): Promise<Record<string, unknown> | null> {
  const detail = await t.get<RowDetailDTO>(`/v1/tables/${seg(t.tableId)}/rows/${seg(t.rowId)}`);
  const ref = detail.linksOut.find((l) => l.columnKey === column)?.row;
  const targetTable = detail.columns.find((c) => c.key === column)?.linkTableId;
  if (!ref || !targetTable) return null;
  const linked = await t.get<RowDetailDTO>(`/v1/tables/${seg(targetTable)}/rows/${seg(ref.id)}`);
  const values = Object.fromEntries(Object.entries(linked.row.values).map(([k, v]) => [k, show(v)]));
  return pick(values, columns);
}

/** One related view of this form's row as a small table: the columns the reader may see and the rows of each group's latest record. */
export async function readView(t: PanelDataTarget, view: string): Promise<{ columns: PanelViewColumn[]; rows: Record<string, unknown>[] }> {
  const url = `/v1/tables/${seg(t.tableId)}/rows/${seg(t.rowId)}/related-views/${seg(view)}`;
  let res = await t.get<RelatedViewResult>(url);
  if (res.view.kind === "step") {
    res = await t.get<RelatedViewResult>(url, { history: "all" }); // a step view lists the moves, which only `history=all` returns
    const steps = res.groups.flatMap((g) => g.history ?? []).flatMap((i) => (i.type === "step" ? [i] : []));
    return {
      columns: [{ key: "state", label: "State" }, { key: "at", label: "When" }],
      rows: steps.map((s) => ({ state: s.toState.name, at: s.at })),
    };
  }
  const rows = res.groups.flatMap((g) => (g.latest?.type === "row" ? [g.latest] : []));
  if (rows.length === 0) return { columns: [], rows: [] };
  const relatedTable = await t.get<TableDTO>(`/v1/tables/${seg(rows[0].tableId)}`);
  const byId = new Map(relatedTable.columns.map((c) => [c.id, c]));
  const shown = (res.view.columns.length ? res.view.columns.map((id) => byId.get(id)) : relatedTable.columns.filter((c) => !c.isSystem && !c.hidden)).filter((c) => c !== undefined);
  return {
    columns: shown.map((c) => ({ key: c.key, label: c.label })),
    rows: rows.map((r) => Object.fromEntries(shown.map((c) => [c.key, show(r.row.values[c.key])]))),
  };
}

/**
 * The earlier value of photo checklist column `column`: the row's value, provided one of `steps` has already been entered
 * (the step history of status column `statusColumn`, through the related read). The history read and the row read apply the
 * reader's access, so a hidden status column, row or checklist column gives null, never the photos.
 */
export async function readCompare(t: PanelDataTarget, statusColumn: string, steps: string[], column: string): Promise<PhotoChecklistValue | null> {
  const detail = await t.get<RowDetailDTO>(`/v1/tables/${seg(t.tableId)}/rows/${seg(t.rowId)}`);
  const status = detail.columns.find((c) => c.key === statusColumn);
  if (!status) return null;
  const rel = await t.get<{ groups: { history?: { type: string; toState?: { key: string } }[] }[] }>(`/v1/tables/${seg(t.tableId)}/rows/${seg(t.rowId)}/related`, {
    kind: "step",
    key: status.id,
    history: "all",
    limit: "100",
  });
  const entered = rel.groups.some((g) => (g.history ?? []).some((i) => i.type === "step" && i.toState !== undefined && steps.includes(i.toState.key)));
  if (!entered) return null;
  const value = detail.row.values[column];
  return isRecord(value) && "shots" in value ? (value as unknown as PhotoChecklistValue) : null;
}

/** `PanelData` for one form row. Build it once per row (memoize it in the host): the panels reload when its identity changes. */
export function createPanelData(t: PanelDataTarget): PanelData {
  return {
    readLinked: (column, columns) => readLinked(t, column, columns),
    readView: (view) => readView(t, view),
    readCompare: (statusColumn, steps, column) => readCompare(t, statusColumn, steps, column),
  };
}
