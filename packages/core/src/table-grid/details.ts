// Pure helpers of the record page: which fields the details panel shows and whether each is editable, the text of a
// version-conflict card, the "show all" filter of incoming links, and the mapping between a row and an edit form.
import type { ColumnDTO, EffectiveAccess, FilterClause, LinkRef, RecordLayout, RowDTO } from "@wb/types";
import { isEditableType } from "./editable.ts";

export interface DetailField {
  col: ColumnDTO;
  /** `edit`: an editor opens; `read`: value only (read level, no edit action, status and system columns). */
  mode: "edit" | "read";
}

/**
 * The fields of the details panel: every live column the caller can see (an explicit `hidden` removes it), in position
 * order with system columns last. Editable only when the caller may edit rows, the column is `edit` for them, its type
 * is enterable (`status` and system columns never are) and the row's state does not lock it (`RowDTO.locked`).
 */
export function detailFields(columns: readonly ColumnDTO[], access: Pick<EffectiveAccess, "columns" | "actions">, locked: readonly string[] = []): DetailField[] {
  const canEdit = access.actions.includes("edit");
  const lockedKeys = new Set(locked);
  return columns
    .filter((c) => c.deletedAt === null && access.columns[c.key] !== "hidden")
    .sort((a, b) => Number(a.isSystem) - Number(b.isSystem) || a.position - b.position)
    .map((col) => ({ col, mode: canEdit && isEditableType(col) && access.columns[col.key] === "edit" && !lockedKeys.has(col.key) ? "edit" : "read" }));
}

/** A row the server returned from a save, keeping the state locks of the row it replaces: a save never moves a row's state
 * (status columns are not writable), and the write answer does not carry `locked`. */
export function keepLocks(next: RowDTO, prev: RowDTO | undefined): RowDTO {
  return next.locked === undefined && prev?.locked !== undefined ? { ...next, locked: prev.locked } : next;
}

/** A cached row detail after a save of `next`: replaced (keeping its locks, `keepLocks`) unless it is another row or the
 * cache already holds a newer version. */
export function withSavedDetail<D extends { row: RowDTO }>(d: D | undefined, next: RowDTO): D | undefined {
  return d && d.row.id === next.id && next.version >= d.row.version ? { ...d, row: keepLocks(next, d.row) } : d;
}

/** Cached row-list pages after a save of `row`: the row is replaced (keeping its locks, `keepLocks`) wherever the cache
 * does not already hold a newer version of it. */
export function withSavedRowInPages<D extends { pages: readonly { rows: readonly RowDTO[] }[] }>(old: D | undefined, row: RowDTO): D | undefined {
  return old ? { ...old, pages: old.pages.map((p) => ({ ...p, rows: p.rows.map((r) => (r.id === row.id && row.version >= r.version ? keepLocks(row, r) : r)) })) } : old;
}

/** One card of the record page: a titled group of the caller's fields (CE-O5). */
export interface LayoutSection {
  id: string;
  title: string;
  columns: 1 | 2;
  collapsed: boolean;
  fields: DetailField[];
}

/**
 * The record page's cards from a table's `recordLayout`, or null when it has none (the caller keeps the flat list).
 * Presentation only: it regroups `fields`, which already carry the caller's access, so a column the access hides can
 * never appear. A section keeps its own field order; a key that is not in `fields` (hidden, deleted, unknown) is skipped
 * and a section left empty is dropped. A section with `visibleToRoles` shows only to a caller holding one of the roles,
 * and its fields are then NOT moved elsewhere. Fields named in no section go in a closing "Other" card, so a layout
 * cannot hide a field by leaving it out.
 */
export function layoutSections(fields: readonly DetailField[], layout: RecordLayout | undefined, roles: readonly string[]): LayoutSection[] | null {
  if (!layout || layout.sections.length === 0) return null;
  const byKey = new Map(fields.map((f) => [f.col.key, f]));
  const placed = new Set<string>();
  const out: LayoutSection[] = [];
  for (const sec of layout.sections) {
    for (const k of sec.fields) placed.add(k);
    if (sec.visibleToRoles?.length && !sec.visibleToRoles.some((r) => roles.includes(r))) continue;
    const own = sec.fields.map((k) => byKey.get(k)).filter((f): f is DetailField => f !== undefined);
    if (own.length) out.push({ id: sec.id, title: sec.title, columns: sec.columns, collapsed: sec.collapsed === true, fields: own });
  }
  const rest = fields.filter((f) => !placed.has(f.col.key));
  if (rest.length) out.push({ id: "other", title: "Other", columns: 2, collapsed: false, fields: rest });
  return out;
}

/**
 * The cards of a table with no `recordLayout` (OPS-C1): the caller's own fields in an open "Details" card, then their
 * system fields (number, created, updated and by whom) in a closed "Record info" card. A card with no field is left out,
 * so a caller who sees no system field gets no empty "Record info". Presentation only, like `layoutSections`.
 */
export function defaultSections(fields: readonly DetailField[]): LayoutSection[] {
  const own = fields.filter((f) => !f.col.isSystem);
  const system = fields.filter((f) => f.col.isSystem);
  const out: LayoutSection[] = [];
  if (own.length) out.push({ id: "details", title: "Details", columns: 2, collapsed: false, fields: own });
  if (system.length) out.push({ id: "record-info", title: "Record info", columns: 2, collapsed: true, fields: system });
  return out;
}

/**
 * The cards a record page shows (spec D6): the table's layout when it has sections; else, only when the table has NO edit
 * form, the automatic cards; else null (the flat list: a table with an edit form that is unavailable keeps main's list).
 * A layout with no section counts as no layout (`layoutSections` says so).
 */
export function recordSections(fields: readonly DetailField[], layout: RecordLayout | undefined, roles: readonly string[], hasEditForm: boolean): LayoutSection[] | null {
  return layoutSections(fields, layout, roles) ?? (hasEditForm ? null : defaultSections(fields));
}

/** A cell value (or the value in `row`) as plain text, for the conflict card. */
export function conflictText(col: ColumnDTO, row: RowDTO | undefined, value?: unknown): string {
  const v = row ? rowValueOf(col, row) : value;
  if (v === null || v === undefined || v === "") return "(empty)";
  if (Array.isArray(v)) return v.map((x) => (typeof x === "object" && x ? ((x as { name?: string }).name ?? JSON.stringify(x)) : String(x))).join(", ");
  if (typeof v === "object") return (v as { title?: string | null; id?: string }).title ?? (v as { id?: string }).id ?? "";
  return String(v);
}

const rowValueOf = (col: ColumnDTO, row: RowDTO): unknown => row.values[col.key] ?? null;

/** The filter behind "Show all (N)": rows of the linking table whose `columnKey` link is this row. */
export function incomingLinkFilters(columnKey: string, rowId: string): FilterClause[] {
  return [{ column: columnKey, op: "in", value: [rowId] }];
}

/** A linked row's label: its title, else a short id. */
export const linkedRowLabel = (ref: LinkRef): string => ref.title || ref.id.slice(0, 8);

// Edit forms (TableSettings.editFormId). Structural types (core cannot import @wb/forms).
interface FieldLike {
  key: string;
  type: string;
  column?: string;
  fields?: FieldLike[];
}
export interface SectionedDefinition {
  sections: { id?: string; fields: FieldLike[] }[];
}

const NO_VALUE = new Set(["display", "group", "computed"]);

function valueFields(fields: FieldLike[], out: FieldLike[] = []): FieldLike[] {
  for (const f of fields) {
    if (f.fields) valueFields(f.fields, out);
    if (!NO_VALUE.has(f.type)) out.push(f);
  }
  return out;
}

/** A row's values keyed by form field key (via each field's `column`); a link value is given as its row id. */
export function initialFormValues(def: SectionedDefinition, rowValues: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const s of def.sections) {
    for (const f of valueFields(s.fields)) {
      if (!f.column || !(f.column in rowValues)) continue;
      const v = rowValues[f.column];
      out[f.key] = v && typeof v === "object" && !Array.isArray(v) && "id" in v ? (v as LinkRef).id : v;
    }
  }
  return out;
}

export interface RestrictableField {
  key: string;
  type: string;
  column?: string;
  read_only?: boolean;
  fields?: RestrictableField[];
}

/**
 * The definition an edit form is rendered with, cut to the caller's column access: a field mapped to a column the
 * caller cannot see is removed (not even its label remains), one mapped to a column they cannot edit is marked
 * `read_only`; a section left with no fields is dropped. Fields with no column, and display fields, are untouched.
 */
export function restrictDefinitionToAccess<D extends { sections: { fields: RestrictableField[] }[] }>(
  def: D,
  visible: ReadonlySet<string>,
  editable: ReadonlySet<string>,
): D {
  const walk = (fields: RestrictableField[]): RestrictableField[] => {
    const out: RestrictableField[] = [];
    for (const f of fields) {
      if (f.column !== undefined && !visible.has(f.column)) continue;
      const next: RestrictableField = f.fields ? { ...f, fields: walk(f.fields) } : { ...f };
      if (f.column !== undefined && !editable.has(f.column)) next.read_only = true;
      if (f.type === "group" && next.fields && next.fields.length === 0) continue;
      out.push(next);
    }
    return out;
  };
  const sections = def.sections.map((s) => ({ ...s, fields: walk(s.fields) })).filter((s) => s.fields.length > 0);
  return { ...def, sections };
}

/** What a details-panel commit does given the cell's pending/errored entry and the value the server row holds. */
export type CommitAction = "save" | "skip" | "clear";

/**
 * Compare with what the cell currently shows (its pending or errored entry, else the server value), so a revert while
 * a save is in flight, or after a failed one, is sent. An errored entry whose value is back at the server's is cleared.
 */
export function commitAction(entry: { value: unknown; pending: boolean; error?: { kind: string } } | undefined, serverValue: unknown, value: unknown): CommitAction {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if (!entry) return same(value, serverValue) ? "skip" : "save";
  if (entry.error?.kind === "conflict") return "skip";
  if (entry.error) return same(value, serverValue) ? "clear" : "save";
  return same(value, entry.value) ? "skip" : "save";
}
