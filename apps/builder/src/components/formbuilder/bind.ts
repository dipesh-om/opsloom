// Binding form fields to table columns (spec §2.13): a bound field takes its key, label, type and `required` from a
// column and may only tighten the column's constraints, never loosen them. Fields without a column are run-local:
// their value lives in the run, not in a row. Pure: imported by the builder UI and `node --test`.
import { columnTypeSchema, toTypeScript } from "@wb/types";
import type { ColumnDTO, ColumnType, FieldType, FormDefinition, FormField, TypeSchema } from "@wb/types";

/** How each bindable column type is entered in a form. `status` and the system types are not bindable. */
export const COLUMN_FIELD_TYPE: Partial<Record<ColumnType, FieldType>> = {
  text: "text",
  long_text: "textarea",
  email: "email",
  url: "url",
  phone: "phone",
  number: "number",
  currency: "currency",
  date: "date",
  datetime: "datetime",
  checkbox: "checkbox",
  single_select: "select",
  multi_select: "multiselect",
  member: "member",
  link: "link",
  file: "file",
  location: "location",
  photo_checklist: "photo_checklist",
};

/** Whether a form can bind to `column` (not deleted, not a system or status column, has a form input type). */
export function isBindable(column: ColumnDTO): boolean {
  return column.deletedAt === null && !column.isSystem && COLUMN_FIELD_TYPE[column.type] !== undefined;
}

/** The field that fills `column`; `null` for `status` and system columns (and any type without a form input). */
export function fieldFromColumn(column: ColumnDTO): FormField | null {
  const type = COLUMN_FIELD_TYPE[column.type];
  if (!type || column.isSystem || column.deletedAt !== null) return null;
  return { key: column.key, column: column.key, type, label: column.label, required: column.required };
}

type RuleBag = Record<string, unknown> | undefined;

const DECIMAL_RE = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** A rule number: a finite number, or a decimal string (`"10"`); hex, blanks and other text are not numbers. */
export function ruleNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && DECIMAL_RE.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
const num = ruleNumber;

/**
 * The field rules that are looser than the column's own constraints (`min` below the column's, `max` above it, a
 * shorter `min_length`, a longer `max_length`, `integer` switched off, a `pattern` that differs from the column's).
 * A bound field may tighten a column only; the server refuses a looser one on publish.
 */
export function looseningRules(field: FormField, column: ColumnDTO): string[] {
  const r: RuleBag = field.rules;
  const out: string[] = [];
  const c = column.rules;
  if (!r) return out;
  // A present rule that is not a number can't be shown to be tighter than a column that has the constraint.
  const present = (v: unknown) => v !== undefined && v !== null;
  const cmp = (name: string, raw: unknown, colValue: number | undefined, looser: (n: number, c: number) => boolean) => {
    if (colValue === undefined || !present(raw)) return;
    const n = num(raw);
    if (n === null || looser(n, colValue)) out.push(name);
  };
  cmp("min", r.min, c.min, (n, x) => n < x);
  cmp("max", r.max, c.max, (n, x) => n > x);
  cmp("min_length", r.min_length, c.minLength, (n, x) => n < x);
  cmp("max_length", r.max_length, c.maxLength, (n, x) => n > x);
  if (c.integer === true && r.integer === false) out.push("integer");
  if (c.pattern !== undefined && typeof r.pattern === "string" && r.pattern !== c.pattern) out.push("pattern");
  return out;
}

/**
 * Whether the field may drop (loosen) `prop` relative to the column. A required column's field can't be made
 * optional; `rules` may be changed freely only when the column has none of its own to keep.
 */
export function canLoosen(field: FormField, column: ColumnDTO, prop: "required" | "rules"): boolean {
  void field;
  if (prop === "required") return !column.required;
  const c = column.rules;
  return !(
    c.min !== undefined ||
    c.max !== undefined ||
    c.minLength !== undefined ||
    c.maxLength !== undefined ||
    c.pattern !== undefined ||
    c.integer === true
  );
}

/** The column a field is bound to, among the table's live columns. */
export function boundColumn(field: FormField, columns: readonly ColumnDTO[]): ColumnDTO | undefined {
  return field.column === undefined ? undefined : columns.find((c) => c.key === field.column && c.deletedAt === null);
}

/** Types that carry no submitted value. */
const NO_VALUE: ReadonlySet<FieldType> = new Set<FieldType>(["display", "computed", "verification", "panel"]);

/** A run-local field: it holds a value in the run, not in a row column. */
export function isRunLocal(field: FormField): boolean {
  return field.column === undefined && !NO_VALUE.has(field.type);
}

const nullable = (s: TypeSchema, required: boolean): TypeSchema =>
  required ? s : { ...s, type: [...(Array.isArray(s.type) ? s.type : [s.type]), "null"] };

/** The schema of a run-local field's submitted value; `null` when the type carries none. */
function runLocalSchema(field: FormField, columns: readonly ColumnDTO[] = []): TypeSchema | null {
  const required = field.required === true;
  switch (field.type) {
    case "text": return nullable({ type: "string", "x-wb-type": "text" }, required);
    case "textarea": return nullable({ type: "string", "x-wb-type": "long_text" }, required);
    case "email": return nullable({ type: "string", "x-wb-type": "email", format: "email" }, required);
    case "phone": return nullable({ type: "string", "x-wb-type": "phone" }, required);
    case "url": return nullable({ type: "string", "x-wb-type": "url", format: "uri" }, required);
    case "number": return nullable({ type: "number", "x-wb-type": "number" }, required);
    case "currency": return nullable({ type: "number", "x-wb-type": "currency" }, required);
    case "date": return nullable({ type: "string", "x-wb-type": "date", format: "date" }, required);
    case "datetime": return nullable({ type: "string", "x-wb-type": "datetime", format: "date-time" }, required);
    case "checkbox": return { type: "boolean", "x-wb-type": "boolean" };
    case "select": return nullable({ type: "string", "x-wb-type": "select" }, required);
    case "multiselect": return { type: "array", "x-wb-type": "multi_select", items: { type: "string", "x-wb-type": "select" } };
    case "member": return nullable({ type: "string", "x-wb-type": "member", format: "uuid" }, required);
    case "link": return nullable({ type: "string", "x-wb-type": "link", format: "uuid" }, required);
    case "file": return nullable({ type: "string", "x-wb-type": "file", format: "uuid" }, required);
    case "location": return nullable({ type: "object", "x-wb-type": "object" }, required);
    case "group": {
      const rows = objectSchema(field.fields ?? [], columns);
      return { type: "array", "x-wb-type": "list", items: rows };
    }
    default: return null;
  }
}

function objectSchema(fields: readonly FormField[], columns: readonly ColumnDTO[]): TypeSchema {
  const properties: Record<string, TypeSchema> = {};
  const required: string[] = [];
  for (const f of fields) {
    const col = boundColumn(f, columns);
    const schema = f.column !== undefined ? (col ? columnTypeSchema({ ...col, required: f.required === true || col.required }) : null) : runLocalSchema(f, columns);
    if (!schema) continue;
    properties[f.key] = schema;
    // Every field's key is present in a submission (null when empty and not required), like a row's read shape.
    required.push(f.key);
  }
  const s: TypeSchema = { type: "object", "x-wb-type": "object", properties };
  if (required.length > 0) s.required = required;
  return s;
}

/**
 * The submitted schema of a form: one property per field that carries a value, in order. A bound field uses its
 * column's schema (required when the field or the column is); a run-local field uses `runLocalSchema`. A field bound
 * to a column that no longer exists has no schema here (the problems list reports it).
 */
function submittedSchema(definition: FormDefinition, columns: readonly ColumnDTO[]): TypeSchema {
  return objectSchema(definition.sections.flatMap((s) => s.fields), columns);
}

/** The Types panel text: `toTypeScript(submitted schema, 'Submission')`. */
export function submissionTypes(definition: FormDefinition, columns: readonly ColumnDTO[]): string {
  return toTypeScript(submittedSchema(definition, columns), "Submission");
}
