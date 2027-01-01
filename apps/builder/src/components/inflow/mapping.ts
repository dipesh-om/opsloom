// Sync mapping logic (Task 13): the source path syntax Inflow accepts, auto-mapping, and the design-time type check of a
// mapping against the record schema. UX only: the server (`checkSyncTypes`, track E) is the authority and refuses a
// mismatch with 422 `type_mismatch` (`details.issues[].path = mapping[i]`); the checks here mirror it so a row shows its
// problem before Save. `columnId` in a mapping is the column's id (not its key).
import { COLUMN_TYPES, columnTypeSchema, isAssignable, isWriteTarget, type AccessLevel, type ColumnDTO, type FunctionRef, type SyncMapping, type TypeIssue, type TypeSchema, type WbType } from "@wb/types";

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** The source path of a top-level field: `$.name`, or `$["quoted"]` when the key is not an identifier. */
export function sourceFor(key: string): string {
  return IDENT.test(key) ? `$.${key}` : `$["${key.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
}

/**
 * The record-path subset Inflow accepts (track E `parsePath`): `$` then any number of `.ident` or `["quoted"]`
 * segments; a quoted segment's only escapes are `\"` and `\\`. Returns the segments, or null when unsupported
 * (wildcards, `..`, numeric `[0]`, single quotes, filters).
 */
export function parseSource(path: string): string[] | null {
  if (path[0] !== "$") return null;
  const segments: string[] = [];
  let i = 1;
  while (i < path.length) {
    if (path[i] === ".") {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(path.slice(i + 1));
      if (!m) return null;
      segments.push(m[0]);
      i += 1 + m[0].length;
    } else if (path[i] === "[" && path[i + 1] === '"') {
      let j = i + 2;
      let seg = "";
      for (;;) {
        if (j >= path.length) return null;
        const c = path[j];
        if (c === "\\") {
          const e = path[j + 1];
          if (e !== '"' && e !== "\\") return null;
          seg += e;
          j += 2;
        } else if (c === '"') break;
        else {
          seg += c;
          j += 1;
        }
      }
      if (path[j + 1] !== "]") return null;
      segments.push(seg);
      i = j + 2;
    } else return null;
  }
  return segments;
}

/** `Vendor Name` → `vendor_name`, `vendorName` → `vendor_name`, `updated-at` → `updated_at`. */
export function snakeCase(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

type ColumnLike = Pick<ColumnDTO, "id" | "key" | "label" | "type" | "isSystem" | "deletedAt">;

/** Columns a sync can write: not deleted, not system, not the workflow's status column (the server refuses those). */
export function writableColumns<C extends ColumnLike>(columns: C[]): C[] {
  return columns.filter((c) => c.deletedAt === null && isWriteTarget(c));
}

/**
 * One mapping row per source field whose snake-cased name is a writable column's key. `existing` rows are kept out of
 * the way: their columns and sources are not mapped again. Top-level fields only, in the record schema's order.
 */
export function autoMap(recordSchema: TypeSchema, columns: ColumnDTO[], existing: SyncMapping[] = []): SyncMapping[] {
  const props = recordSchema.properties;
  if (!props) return [];
  const byKey = new Map(writableColumns(columns).map((c) => [c.key, c]));
  const usedColumns = new Set(existing.map((m) => m.columnId));
  const usedSources = new Set(existing.map((m) => m.source));
  const out: SyncMapping[] = [];
  for (const prop of Object.keys(props)) {
    const source = sourceFor(prop);
    const column = byKey.get(snakeCase(prop));
    if (!column || usedColumns.has(column.id) || usedSources.has(source)) continue;
    usedColumns.add(column.id);
    out.push({ source, columnId: column.id });
  }
  return out;
}

const isNullable = (s: TypeSchema): boolean => Array.isArray(s.type) && s.type.includes("null");
const withNull = (s: TypeSchema): TypeSchema => (isNullable(s) ? s : { ...s, type: [...(Array.isArray(s.type) ? s.type : [s.type]), "null"] });
const CANONICAL_INDEX = /^(0|[1-9][0-9]*)$/;

/** The schema at the path, or undefined when unknown. A value that may be absent (an optional property) is nullable. */
function schemaAt(root: TypeSchema, segments: readonly string[]): TypeSchema | undefined {
  let cur = root;
  let optional = false;
  for (const seg of segments) {
    if (cur.properties && Object.hasOwn(cur.properties, seg)) {
      if (!cur.required?.includes(seg)) optional = true;
      cur = cur.properties[seg]!;
    } else if (cur.items && CANONICAL_INDEX.test(seg)) {
      optional = true;
      cur = cur.items;
    } else return undefined;
  }
  return optional ? withNull(cur) : cur;
}

/** How `fnOutputs` finds a transform's output schema: by its pinned version id, else by function id (unpinned). */
export const transformKey = (ref: FunctionRef): string => ref.versionId ?? ref.functionId;

/**
 * The type problems of a mapping, by column id: each value's schema must be assignable to its column's. The value
 * schema is the transform's declared output (`fnOutputs`, see `transformKey`) when there is a transform, else the
 * source's schema in `recordSchema`. Anything unknown (no record schema, a path it does not describe, a transform
 * whose output is not supplied) is not checked, as on the server. Rows without a column or source are skipped.
 */
export function checkMapping(recordSchema: TypeSchema | null, columns: ColumnDTO[], mapping: SyncMapping[], fnOutputs: Map<string, TypeSchema> = new Map()): Record<string, TypeIssue[]> {
  const byId = new Map(columns.filter((c) => c.deletedAt === null).map((c) => [c.id, c]));
  const counts = new Map<string, number>();
  for (const m of mapping) if (m.columnId) counts.set(m.columnId, (counts.get(m.columnId) ?? 0) + 1);
  const out: Record<string, TypeIssue[]> = {};
  const add = (id: string, issue: TypeIssue) => (out[id] ??= []).push(issue);
  const dup = new Set<string>();
  for (const m of mapping) {
    if (!m.columnId || m.source.trim() === "") continue;
    if ((counts.get(m.columnId) ?? 0) > 1 && !dup.has(m.columnId)) {
      dup.add(m.columnId);
      add(m.columnId, { path: "", expected: "unique", message: "This column is mapped more than once" });
    }
    const column = byId.get(m.columnId);
    if (!column) {
      add(m.columnId, { path: "", expected: "column", message: "Unknown column" });
      continue;
    }
    if (!isWriteTarget(column)) {
      const why = column.type === "status" ? "written only by the workflow" : column.type === "code_sequence" ? "its code is assigned by the database" : "system column";
      add(column.id, { path: "", expected: column.type, message: `Column "${column.key}" cannot be a mapping target (${why})` });
      continue;
    }
    const segments = parseSource(m.source);
    if (!segments) {
      add(column.id, { path: "", expected: "path", message: `Unsupported source path ${JSON.stringify(m.source)}` });
      continue;
    }
    // a rule or expression transform is checked by the server on save: its output is unknown here
    let from = m.transform ? ('functionId' in m.transform ? fnOutputs.get(transformKey(m.transform)) : undefined) : recordSchema ? schemaAt(recordSchema, segments) : undefined;
    if (!from) continue;
    // a link column matched by a reference takes any text or number: the reference is looked up, it is not a row id
    if (column.type === "link" && m.matchBy && [from.type].flat().some((t) => t === "string" || t === "number")) continue;
    const to = columnTypeSchema(column);
    // The runtime turns a finite number into text for a text column (external numeric ids), so it is checked as text.
    if ((column.type === "text" || column.type === "long_text") && from["x-wb-type"] === "number") {
      from = { type: isNullable(from) ? ["string", "null"] : "string", "x-wb-type": to["x-wb-type"] };
    }
    const res = isAssignable(from, to);
    if (!res.ok) for (const it of res.issues) add(column.id, it);
  }
  return out;
}

/** Server issues (`mapping[i]`, `mapping[i].x`) by row index; anything else is returned as `other`. Matches the whole path. */
export function issuesByRow(issues: TypeIssue[]): { rows: Record<number, TypeIssue[]>; other: TypeIssue[] } {
  const rows: Record<number, TypeIssue[]> = {};
  const other: TypeIssue[] = [];
  for (const it of issues) {
    const m = /^mapping\[(\d+)\](?:[.[].*)?$/.exec(it.path);
    if (m) (rows[Number(m[1])] ??= []).push(it);
    else other.push(it);
  }
  return { rows, other };
}

export type ColumnOption = { value: string; label: string; disabled: boolean };

/** The column choices of one mapping row: writable columns, those taken by another row disabled, and the row's own column always. */
export function columnOptions(columns: ColumnDTO[], usedIds: string[], currentId: string): ColumnOption[] {
  const options = writableColumns(columns).map((c) => ({ value: c.id, label: c.label, disabled: c.id !== currentId && usedIds.includes(c.id) }));
  if (currentId && !options.some((o) => o.value === currentId)) {
    options.push({ value: currentId, label: columns.find((c) => c.id === currentId)?.label ?? "Unknown column", disabled: false });
  }
  return options;
}

/** Path suggestions for a source input: every field of the record schema (nested objects included, three levels). */
export function sourceSuggestions(schema: TypeSchema | null): string[] {
  const out: string[] = [];
  const walk = (s: TypeSchema, prefix: string, depth: number) => {
    for (const [k, v] of Object.entries(s.properties ?? {})) {
      const path = prefix === "$" ? sourceFor(k) : `${prefix}${IDENT.test(k) ? `.${k}` : `["${k.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`}`;
      out.push(path);
      if (depth < 3) walk(v, path, depth + 1);
    }
  };
  if (schema) walk(schema, "$", 1);
  return out;
}

/** Filter paths (JSONLogic `var`, relative to the source record: `a.b`) for the filter editor. */
export function filterPaths(schema: TypeSchema | null): { path: string; label?: string }[] {
  const out: { path: string; label?: string }[] = [];
  const walk = (s: TypeSchema, prefix: string, depth: number) => {
    for (const [k, v] of Object.entries(s.properties ?? {})) {
      if (k.includes(".")) continue; // a `var` path splits on dots, so such a field cannot be addressed
      const path = prefix ? `${prefix}.${k}` : k;
      out.push({ path });
      if (depth < 3 && v.properties) walk(v, path, depth + 1);
    }
  };
  if (schema) walk(schema, "", 1);
  return out;
}

/** The scalar types an inferred field can be corrected to when the builder confirms an inferred schema. */
export const FIELD_TYPE_CHOICES: { type: WbType; label: string }[] = [
  { type: "text", label: "Text" },
  { type: "long_text", label: "Long text" },
  { type: "number", label: "Number" },
  { type: "select", label: "Choice" },
  { type: "boolean", label: "Yes / no" },
  { type: "date", label: "Date" },
  { type: "datetime", label: "Date and time" },
  { type: "email", label: "Email" },
  { type: "url", label: "URL" },
  { type: "phone", label: "Phone" },
];

const JSON_TYPE: Partial<Record<WbType, "string" | "number" | "boolean">> = { select: "string", text: "string", long_text: "string", number: "number", boolean: "boolean", date: "string", datetime: "string", email: "string", url: "string", phone: "string" };
const FORMAT: Partial<Record<WbType, NonNullable<TypeSchema["format"]>>> = { date: "date", datetime: "date-time", email: "email", url: "uri" };

/** `schema` with one top-level field re-typed (nullability kept); unknown fields and types leave it as it is. */
export function withFieldType(schema: TypeSchema, prop: string, wbType: WbType): TypeSchema {
  const field = schema.properties?.[prop];
  const jsonType = JSON_TYPE[wbType];
  if (!field || !jsonType) return schema;
  const next: TypeSchema = { type: isNullable(field) ? [jsonType, "null"] : jsonType, "x-wb-type": wbType };
  const format = FORMAT[wbType];
  if (format) next.format = format;
  if (wbType === "select" && field["x-wb-options"]) next["x-wb-options"] = field["x-wb-options"];
  if (field.title !== undefined) next.title = field.title;
  if (field.description !== undefined) next.description = field.description;
  return { ...schema, properties: { ...schema.properties, [prop]: next } };
}

/**
 * A copy of an inferred schema in which every field is present (`required` lists all properties, at every level).
 * Inference emits no `required`: a field that can be absent or null is already nullable, so without this every source
 * would read as "may be missing" against a required column.
 */
export function assumePresent(schema: TypeSchema): TypeSchema {
  const out: TypeSchema = { ...schema };
  if (schema.properties) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, assumePresent(v)]));
    out.required = Object.keys(schema.properties);
  }
  if (schema.items) out.items = assumePresent(schema.items);
  return out;
}

export interface MatchChoice {
  /** `null` is the row's own id (no `matchBy`). */
  columnId: string | null;
  label: string;
  disabled: string | null;
}

/**
 * What a link column can be matched by: the row id, or a unique column of the linked table (not deleted, not sensitive, a
 * type that has a unique mode, visible to the reader: a column with no level is hidden). A column whose unique index is not finished is listed, not offered.
 * UX only: the server refuses anything else at save (`mapping[i].matchBy`).
 */
export function matchChoices(linked: ColumnDTO[], levels: Record<string, AccessLevel>): MatchChoice[] {
  const out: MatchChoice[] = [{ columnId: null, label: "Row ID", disabled: null }];
  for (const c of linked) {
    if (c.deletedAt !== null || !c.unique || c.type === "sensitive") continue;
    if (!COLUMN_TYPES.has(c.type) || COLUMN_TYPES.get(c.type).storage.unique === null) continue;
    // fail closed, as the server does: a column with no level for the reader is hidden
    const level = Object.hasOwn(levels, c.key) ? levels[c.key] : "hidden";
    if (level === "hidden") continue;
    out.push({ columnId: c.id, label: c.label === "" ? c.key : c.label, disabled: c.indexStatus === "ready" ? null : "Index not ready" });
  }
  return out;
}

/**
 * The extra option the "Match by" select needs for a stored `matchBy`: while the linked table loads (or failed to load) the
 * stored column is not in the choices, and once loaded a column that is gone is said to be gone. `retry` is shown after a failed load.
 */
export function matchByExtra(s: { loaded: boolean; failed: boolean; value: { columnId: string } | undefined; choices: MatchChoice[] }): { label: string; retry: boolean } | null {
  const known = s.value === undefined || s.choices.some((c) => c.columnId === s.value!.columnId);
  if (s.failed && !s.loaded) return { label: "Could not load the linked table's columns", retry: true };
  if (!s.loaded) return s.value ? { label: "Loading…", retry: false } : null;
  return known ? null : { label: "A column that is no longer available", retry: false };
}

export { matchText } from "@wb/core/inflow-import/preview";
