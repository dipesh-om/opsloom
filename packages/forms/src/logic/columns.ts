// Field types and the column types they bind to (spec §2.13.3), column binding (resolveDefinition), auto forms, the
// submitted-values type of a form (spec §2.9) and where submitted values go (spec §2.13.7).
import { columnTypeSchema, FieldTypeEnum, PhotoChecklistOptionsSchema } from "@wb/types";
import type { AccessLevel, ColumnDTO, ColumnRules, ColumnType, FieldType, FormDefinition, FormField, JsonType, RowValuesInput, TableDTO, TypeSchema } from "@wb/types";
import type { ParsedFormDefinition, ParsedFormField } from "./schema.ts";
import { fieldRules } from "./types.ts";
import type { FieldOption, FieldRules } from "./types.ts";

/** The 20 v3 field types (`record_link` is now `link`). */
export const FIELD_TYPES: readonly FieldType[] = FieldTypeEnum.options;

/**
 * The field type of a field bound to a column of each type. Status columns (written only by the engine) and the
 * system columns never bind. (Rev 7 H10: derived from the COLUMN_TYPES registry once it lands.)
 */
export const FIELD_TYPE_FOR_COLUMN: Partial<Record<ColumnType, FieldType>> = {
  text: "text",
  long_text: "textarea",
  email: "email",
  phone: "phone",
  url: "url",
  number: "number",
  currency: "currency",
  date: "date",
  datetime: "datetime",
  single_select: "select",
  multi_select: "multiselect",
  checkbox: "checkbox",
  file: "file",
  member: "member",
  link: "link",
  location: "location",
  photo_checklist: "photo_checklist",
};

/** Column types a form field can bind to. */
export const BINDABLE_COLUMN_TYPES: readonly ColumnType[] = Object.keys(FIELD_TYPE_FOR_COLUMN) as ColumnType[];

/** The column type behind each bindable field type (the inverse of FIELD_TYPE_FOR_COLUMN; H10: from COLUMN_TYPES). */
const COLUMN_TYPE_FOR_FIELD = Object.fromEntries(
  Object.entries(FIELD_TYPE_FOR_COLUMN).map(([column, field]) => [field, column]),
) as Partial<Record<FieldType, ColumnType>>;

/** A column a field can bind to: present, not deleted, not a status or system column. */
function bindable(column: ColumnDTO | undefined): column is ColumnDTO {
  return !!column && column.deletedAt === null && !column.isSystem && FIELD_TYPE_FOR_COLUMN[column.type] !== undefined;
}

/** Column rules in field-rule names (spec §2.13.3); only the rules the column sets. */
function rulesFromColumn(rules: ColumnRules): FieldRules {
  const out: FieldRules = {};
  if (rules.minLength !== undefined) out.min_length = rules.minLength;
  if (rules.maxLength !== undefined) out.max_length = rules.maxLength;
  if (rules.pattern !== undefined) out.pattern = rules.pattern;
  if (rules.patternMessage !== undefined) out.pattern_message = rules.patternMessage;
  if (rules.min !== undefined) out.min = rules.min;
  if (rules.max !== undefined) out.max = rules.max;
  if (rules.integer !== undefined) out.integer = rules.integer;
  return out;
}

/** Field rules back in column-rule names (numeric min/max only: date bounds aren't column rules). */
function rulesToColumn(rules: FieldRules): ColumnRules {
  const out: ColumnRules = {};
  if (rules.min_length !== undefined) out.minLength = rules.min_length;
  if (rules.max_length !== undefined) out.maxLength = rules.max_length;
  if (rules.pattern !== undefined) out.pattern = rules.pattern;
  if (rules.pattern_message !== undefined) out.patternMessage = rules.pattern_message;
  if (typeof rules.min === "number") out.min = rules.min;
  if (typeof rules.max === "number") out.max = rules.max;
  if (rules.integer !== undefined) out.integer = rules.integer;
  return out;
}

function resolveField(f: ParsedFormField, column: ColumnDTO, level: AccessLevel | undefined): ParsedFormField {
  const out: ParsedFormField = { ...f };
  // An explicit type (a computed field, or a mismatch that checkDefinition reports) is kept.
  out.type = f.type ?? FIELD_TYPE_FOR_COLUMN[column.type];
  if (out.label === undefined) out.label = column.label;
  // The field's default, else the column's (spec §2.13.4).
  if (!Object.prototype.hasOwnProperty.call(f, "default") && column.defaultValue !== null && column.defaultValue !== undefined) {
    out.default = column.defaultValue;
  }
  if (column.required) out.required = true;
  if (column.unique) out.unique = true;
  const rules: FieldRules = { ...rulesFromColumn(column.rules ?? {}), ...f.rules };
  if (column.options?.currency !== undefined && rules.currency === undefined) rules.currency = column.options.currency;
  const choices = column.options?.choices;
  if (choices && !(f.rules?.options && f.rules.options.length > 0) && !f.rules?.options_by) {
    rules.options = choices.map((c) => ({ value: c.value, label: c.label, ...(c.archived ? { archived: true } : {}) }));
  }
  if (column.type === "photo_checklist") {
    const parsed = PhotoChecklistOptionsSchema.safeParse(column.options?.checklist);
    if (parsed.success) rules.checklist = parsed.data;
    else delete rules.checklist; // the form never defines groups or shots
  }
  // A bound link targets the column's table (Task 4's link(tableId, ids) hook reads rules.table).
  if (column.type === "link" && column.linkTableId && rules.table === undefined) rules.table = column.linkTableId;
  if (Object.keys(rules).length > 0) out.rules = rules;
  if (level === "hidden") out.visible_if = false;
  else if (level === "read") out.read_only = true;
  return out;
}

/**
 * Binds a definition's fields to the table's columns (spec §2.13.3): a bound field takes its type (unless it sets one),
 * label, required, unique, rules and options from the column (field values tighten them), and the actor's column
 * access (`access` by column key): `hidden` → `visible_if: false`, `read` → `read_only`. A field whose column is
 * missing, deleted or a status/system column is left run-local (its `column` is dropped, so it is never
 * written to the row); checkDefinition, which reads the stored definition, reports it.
 */
export function resolveDefinition(
  def: ParsedFormDefinition | FormDefinition,
  columns: ColumnDTO[],
  access: Record<string, AccessLevel> = {},
): FormDefinition {
  const byKey = new Map(columns.map((c) => [c.key, c]));
  const sections = def.sections.map((sec) => ({
    ...sec,
    fields: (sec.fields as ParsedFormField[]).map((f) => {
      if (f.column === undefined) return f;
      const column = byKey.get(f.column);
      if (bindable(column)) return resolveField(f, column, access[column.key]);
      // Left run-local (plan Task 2): never written to the row, typed from the field alone.
      const { column: _unbound, ...runLocal } = f;
      return runLocal;
    }),
  }));
  // Fields left unresolved may still lack `type`; such a definition never passes checkDefinition.
  return { ...def, sections } as FormDefinition;
}

/**
 * The default form of a table (spec §2.13.1): one section, one bound field per writable column in position order
 * (no status, system, hidden or deleted columns). Labels, rules and options come from resolveDefinition.
 */
export function autoFormDefinition(table: Pick<TableDTO, "name" | "columns">): FormDefinition {
  const fields: FormField[] = table.columns
    .filter((c) => bindable(c) && !c.hidden)
    .sort((a, b) => a.position - b.position)
    .map((c) => ({ key: c.key, type: FIELD_TYPE_FOR_COLUMN[c.type]!, column: c.key }));
  return {
    schema_version: 3,
    settings: { store_at: null, submit_label: "Submit", layout: "single" },
    sections: [{ id: "main", title: table.name, description: null, columns: 1, visible_if: null, fields }],
    actions: [],
  };
}

const BLANK_COLUMN: ColumnDTO = {
  id: "", tableId: "", key: "", label: "", type: "text", position: 0, required: false, unique: false, defaultValue: null,
  options: {}, rules: {}, width: null, hidden: false, isSystem: false, linkTableId: null, linkOnDelete: null,
  statusWorkflowId: null, deletedAt: null, indexStatus: "ready", calc: null, calcStatus: null, calcHiddenOverride: false,
};

const nullable = (type: JsonType | JsonType[], required: boolean): JsonType | JsonType[] =>
  required ? type : [...(Array.isArray(type) ? type : [type]), "null"];

// A computed field without a column has no declared type. @wb/types has no `unknown`/`json` x-wb-type, so the JSON
// `type` list (every JSON type) carries the truth and "object" is only the nearest WbType label.
const anyValue = (): TypeSchema => ({ type: ["string", "number", "boolean", "object", "array", "null"], "x-wb-type": "object" });

/** Option values of a select/multiselect field; null when the list is external (options_source). */
function optionValues(rules: FieldRules): (string | number)[] | null {
  if (rules.options_source) return null;
  const all = rules.options_by ? Object.values(rules.options_by.map).flat() : (rules.options ?? []);
  return [...new Set(all.map((o: FieldOption) => o.value))];
}

function selectSchema(s: TypeSchema, values: (string | number)[] | null, required: boolean): TypeSchema {
  const target = s["x-wb-type"] === "multi_select" ? s.items! : s;
  const single = target === s;
  delete target.enum;
  delete target["x-wb-options"];
  if (values === null) {
    target.type = single ? nullable(["string", "number"], required) : ["string", "number"];
  } else {
    // Option values may be numbers (run-local lists); the JSON type must admit every listed value.
    const kinds = [...new Set(values.map((v): JsonType => (typeof v === "number" ? "number" : "string")))];
    const kind: JsonType | JsonType[] = kinds.length === 1 ? kinds[0] : kinds.length === 0 ? "string" : kinds;
    target.type = single ? nullable(kind, required) : kind;
    target["x-wb-options"] = values.map(String);
    target.enum = single && !required ? [...values, null] : [...values];
    if (!single) s["x-wb-options"] = values.map(String);
  }
  return s;
}

const VERIFICATION_PROPERTIES: Record<string, TypeSchema> = {
  call_id: { type: "string", "x-wb-type": "text", format: "uuid" },
  ok: { type: "boolean", "x-wb-type": "boolean" },
  at: { type: "string", "x-wb-type": "datetime", format: "date-time" },
};

/** Whether a field's value is always present in validated values (required and never conditionally hidden). */
function alwaysPresent(f: FormField): boolean {
  return f.required === true && f.visible_if === undefined && f.type !== "computed" && !f.read_only && f.read_only_if === undefined;
}

function objectOf(fields: FormField[], columns?: Map<string, ColumnDTO>, sectionVisible = true): TypeSchema {
  const properties: Record<string, TypeSchema> = {};
  const required: string[] = [];
  for (const f of fields) {
    const s = fieldTypeSchema(f, f.column === undefined ? undefined : columns?.get(f.column));
    if (s === null) continue;
    properties[f.key] = s;
    if (sectionVisible && alwaysPresent(f)) required.push(f.key);
  }
  const out: TypeSchema = { type: "object", "x-wb-type": "object", properties };
  if (required.length > 0) out.required = required;
  out.additionalProperties = false;
  return out;
}

/**
 * The submitted-value type of one resolved field (spec §2.9), nullable unless required; `null` for `display` (never
 * submitted). A bound field is typed through columnTypeSchema; pass its column to keep column-only details (link
 * target, precision) and to type a bound computed field. Run-local fields use the same x-wb-type names.
 */
export function fieldTypeSchema(field: FormField, column?: ColumnDTO): TypeSchema | null {
  const rules = fieldRules(field);
  const required = field.required === true;
  switch (field.type) {
    case "display":
    case "panel":
      return null;
    case "group": {
      const items = objectOf(field.fields ?? []);
      return { type: nullable("array", required), "x-wb-type": "list", items };
    }
    case "verification":
      return { type: nullable("object", required), "x-wb-type": "object", properties: { ...VERIFICATION_PROPERTIES }, required: ["call_id", "ok"], additionalProperties: false };
    case "computed":
      if (!column) return anyValue();
  }
  const bound = field.column !== undefined;
  const base = bound && column ? column : BLANK_COLUMN;
  const type = field.type === "computed" ? base.type : COLUMN_TYPE_FOR_FIELD[field.type]!;
  const fieldChoices = rules.options && rules.options.length > 0
    ? rules.options.map((o) => ({ value: String(o.value), label: o.label ?? String(o.value) }))
    : undefined;
  const synthetic: ColumnDTO = {
    ...base,
    type,
    required: base.required || required,
    rules: { ...base.rules, ...rulesToColumn(rules) },
    options: { ...base.options, ...(fieldChoices ? { choices: fieldChoices } : {}) },
    linkTableId: base.linkTableId ?? (bound ? null : (rules.table ?? null)),
  };
  let s = columnTypeSchema(synthetic);
  if (field.type === "computed") return s;
  if (field.type === "select" || field.type === "multiselect") {
    // Run-local lists (options_by, options_source, numeric values) aren't column choices; a bound field with its
    // column takes the column's choices, narrowed to the field's subset (rules.options or the options_by union).
    if (!bound || !column || rules.options_by) s = selectSchema(s, optionValues(rules), synthetic.required);
  }
  if ((field.type === "member" || field.type === "link") && !bound && rules.multiple) {
    // multiple is run-local only (member and link columns hold one value).
    s = { type: nullable("array", synthetic.required), "x-wb-type": "list", items: columnTypeSchema({ ...synthetic, required: true }) };
  }
  return s;
}

/**
 * The submitted-values type of a resolved definition (spec §2.9: the Types panel and D's mapping checks): an object
 * over every non-display field. A key is required only when its field is required and always shown.
 */
export function formValuesSchema(def: FormDefinition, columns?: ColumnDTO[]): TypeSchema {
  const byKey = columns ? new Map(columns.map((c) => [c.key, c])) : undefined;
  const properties: Record<string, TypeSchema> = {};
  const required: string[] = [];
  for (const sec of def.sections) {
    const s = objectOf(sec.fields, byKey, sec.visible_if === null || sec.visible_if === true);
    Object.assign(properties, s.properties);
    required.push(...(s.required ?? []));
  }
  const out: TypeSchema = { type: "object", "x-wb-type": "object", properties };
  if (required.length > 0) out.required = required;
  out.additionalProperties = false;
  return out;
}

/** Where a submission's values go (spec §2.13.7): `row` by column key, `run` for the run context. */
export type FormWrites = { row: RowValuesInput; run: Record<string, unknown> };

/**
 * Splits validated values (validateForm output, by field key) into row writes and run-context values. Bound values go
 * to `row` by column key; read-only, computed and statically invisible bound fields are never written. In edit mode a
 * bound field with no value writes null when it is statically visible and editable: no visible_if (or `true`), not
 * `hidden`, no read_only_if and in a section without visible_if. Conditional visibility is decided by validateForm,
 * which returns only visible values, so a conditionally shown field is written only when it has a value. In edit mode a
 * field named in `opts.readOnly` (read-only at submit time: `ServerChecks.readOnlyOut`) is never written, so a `read_only_if`
 * default cannot overwrite the stored value; create mode writes it (the default is what a new row should get). Run-local
 * values go to `run`, nested under `settings.store_at` when set.
 */
export function planFormWrites(def: FormDefinition, values: Record<string, unknown>, opts: { mode: "create" | "edit"; readOnly?: Iterable<string> }): FormWrites {
  const roNow = new Set(opts.readOnly ?? []);
  const row: RowValuesInput = {};
  const local: Record<string, unknown> = {};
  for (const sec of def.sections) {
    const sectionShown = sec.visible_if === null || sec.visible_if === true;
    if (sec.visible_if === false) continue;
    for (const f of sec.fields) {
      if (f.type === "display" || f.type === "panel") continue;
      const value = values[f.key];
      if (f.column === undefined) {
        if (value !== undefined) local[f.key] = value;
        continue;
      }
      if (f.type === "computed" || f.read_only === true || f.visible_if === false) continue;
      // Edit: a field that was read-only at submit time (read_only_if held) never overwrites the stored value with its default/prefill.
      if (opts.mode === "edit" && roNow.has(f.key)) continue;
      if (value !== undefined) row[f.column] = value;
      else if (opts.mode === "edit" && sectionShown && (f.visible_if === undefined || f.visible_if === true) && !f.hidden && f.read_only_if === undefined) {
        row[f.column] = null;
      }
    }
  }
  const storeAt = def.settings.store_at;
  const run = storeAt && Object.keys(local).length > 0 ? { [storeAt]: local } : local;
  return { row, run };
}
