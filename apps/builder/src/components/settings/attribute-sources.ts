// Table-sourced attributes (AttributeDefinitionDTO.source): the stored value is a row id, people see the row's label.
// Pure helpers (imported by `node --test`); the React hooks that fetch rows are in `use-row-labels.ts`.
import type { AttributeDefinitionDTO, ColumnDTO } from "@wb/types";

export const UNKNOWN_LABEL = "Unknown (archived, removed or not visible to you)";
/** Column types that can name a row (the server accepts the same set). */
export const LABEL_COLUMN_TYPES: readonly string[] = ["text", "long_text", "email", "url", "phone", "single_select"];

export type SourceRow = { id: string; values: Record<string, unknown>; archivedAt?: string | null };
export type RowLabels = ReadonlyMap<string, string>;

/** The live, text-like columns of a table, in table order: the choices for a label column. */
export function labelColumnChoices(columns: readonly Pick<ColumnDTO, "key" | "label" | "type" | "deletedAt" | "position">[]): { key: string; label: string }[] {
  return columns
    .filter((c) => c.deletedAt === null && LABEL_COLUMN_TYPES.includes(c.type))
    .sort((a, b) => a.position - b.position)
    .map((c) => ({ key: c.key, label: c.label }));
}

export const NO_NAME = "(no name)";
export const HIDDEN_NAME = "You can't see the name column";
export const UNKNOWN_NAME = "(unknown name)";
/** The least a label column needs to say for its stored values to be turned into names. */
export type LabelColumn = { type?: string; choices?: readonly { value: string; label: string }[] } | undefined;

/**
 * id -> label for the non-archived rows. A key missing from a row's values means the name column is hidden from the
 * viewer (not "empty"); a single_select name is shown through the column's choices, and a key no choice matches is an
 * unknown name, never the raw key.
 */
export function rowLabelMap(rows: readonly SourceRow[], labelColumn: string, column?: LabelColumn): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rows) {
    if (r.archivedAt) continue;
    if (!Object.prototype.hasOwnProperty.call(r.values, labelColumn)) {
      out.set(r.id, HIDDEN_NAME);
      continue;
    }
    const v = r.values[labelColumn];
    if (column?.type === "single_select" && typeof v === "string" && v !== "") {
      const choice = column.choices?.find((c) => c.value === v);
      out.set(r.id, choice && choice.label.trim() !== "" ? choice.label : UNKNOWN_NAME);
      continue;
    }
    out.set(r.id, typeof v === "string" && v.trim() !== "" ? v : typeof v === "number" ? String(v) : NO_NAME);
  }
  return out;
}

/** The picker's selection after choosing `rowId`: a single picker toggles it, a multi picker adds or removes it. */
export function nextSelection(selected: readonly string[], rowId: string, multi: boolean): string | string[] | undefined {
  if (!multi) return selected[0] === rowId ? undefined : rowId;
  const next = selected.includes(rowId) ? selected.filter((x) => x !== rowId) : [...selected, rowId];
  return next.length === 0 ? undefined : next;
}

/** cmdk item values: the row id (labels can repeat), and a clear value no id or label can equal (NUL). */
export const CLEAR_ITEM_VALUE = "\u0000clear";
export const pickerItemValue = (rowId: string): string => rowId;

/** What a query result means for labels: undefined while loading, empty when it failed (ids then show as unknown). */
export function labelsFromQuery(q: { data?: { labels: RowLabels } | undefined; isError: boolean }): RowLabels | undefined {
  return q.data?.labels ?? (q.isError ? new Map<string, string>() : undefined);
}

/** The row ids a sourced attribute value holds (a uuid string or a list of them). */
export function idsOfValue(value: unknown): string[] {
  if (typeof value === "string") return value === "" ? [] : [value];
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string" && x !== "") : [];
}

/** What to show for one id: the label, else the unknown text; `title` is always the id (a tooltip, never the text). */
export function labelOfId(labels: RowLabels | undefined, id: string): { text: string; title: string; known: boolean } {
  const l = labels?.get(id);
  return l === undefined ? { text: UNKNOWN_LABEL, title: id, known: false } : { text: l, title: id, known: true };
}

/** `source.table` -> the ids to resolve from every (definition, value): what `useAttributeLabels` has to load. */
export function sourcedIdsByTable(defs: readonly AttributeDefinitionDTO[], valuesList: readonly Record<string, unknown>[]): Map<string, { labelColumn: string; ids: Set<string> }> {
  const out = new Map<string, { labelColumn: string; ids: Set<string> }>();
  for (const d of defs) {
    if (!d.source) continue;
    const entry = out.get(`${d.source.table}\u0000${d.source.labelColumn}`) ?? { labelColumn: d.source.labelColumn, ids: new Set<string>() };
    for (const v of valuesList) for (const id of idsOfValue(v[d.key])) entry.ids.add(id);
    out.set(`${d.source.table}\u0000${d.source.labelColumn}`, entry);
  }
  return out;
}

/** The searchable picker's options: labelled rows whose label contains `query` (case-insensitive), by label. */
export function filterPickerRows(labels: RowLabels, query: string, limit = 50): { id: string; label: string }[] {
  const q = query.trim().toLowerCase();
  return [...labels]
    .filter(([, l]) => q === "" || l.toLowerCase().includes(q))
    .sort((a, b) => a[1].localeCompare(b[1]))
    .slice(0, limit)
    .map(([id, label]) => ({ id, label }));
}

/** Labels per sourced attribute key. `tables` are the fetched (table, column) groups with their query results; a group with nothing to resolve was not fetched and is simply empty, not loading. */
export function attributeLabelsFor(
  sourced: readonly AttributeDefinitionDTO[],
  tables: readonly { k: string; result: { data?: { labels: RowLabels } | undefined; isError: boolean } | undefined }[],
): Record<string, RowLabels | undefined> {
  const keyOf = (d: AttributeDefinitionDTO) => `${d.source!.table}\u0000${d.source!.labelColumn}`;
  return Object.fromEntries(
    sourced.map((d) => {
      const t = tables.find((x) => x.k === keyOf(d));
      return [d.key, t ? (t.result ? labelsFromQuery(t.result) : undefined) : new Map<string, string>()];
    }),
  );
}
