// The function editor's field list <-> TypeSchema. The list covers the shapes a function's input and output usually
// take (scalars, selects, lists, nested objects); `canEditVisually` says whether a stored schema survives the round
// trip, and anything else (links, constraints, ...) is edited as JSON instead of being silently rewritten.
import type { TypeSchema, WbType } from "@wb/types";

export interface SchemaField {
  key: string;
  type: WbType;
  required: boolean;
  nullable: boolean;
  options?: string[];
  items?: SchemaField;
  fields?: SchemaField[];
}

/** The types the field editor offers (the rest of `WbType` needs table or workflow references: JSON only). */
export const FIELD_TYPES: readonly { type: WbType; label: string }[] = [
  { type: "text", label: "Text" },
  { type: "long_text", label: "Long text" },
  { type: "number", label: "Number" },
  { type: "currency", label: "Currency" },
  { type: "boolean", label: "Yes / no" },
  { type: "date", label: "Date" },
  { type: "datetime", label: "Date and time" },
  { type: "email", label: "Email" },
  { type: "url", label: "URL" },
  { type: "phone", label: "Phone" },
  { type: "select", label: "Select" },
  { type: "multi_select", label: "Multi select" },
  { type: "list", label: "List" },
  { type: "object", label: "Object" },
];

const NUMERIC: ReadonlySet<WbType> = new Set<WbType>(["number", "currency"]);
const KNOWN: ReadonlySet<WbType> = new Set(FIELD_TYPES.map((t) => t.type));

type JsonKind = "string" | "number" | "boolean" | "object" | "array";

function jsonKind(type: WbType): JsonKind {
  if (NUMERIC.has(type)) return "number";
  if (type === "boolean") return "boolean";
  if (type === "object") return "object";
  if (type === "list" || type === "multi_select") return "array";
  return "string";
}

/** The schema of one field's value (its key and required flag belong to the parent). */
function valueSchema(f: SchemaField): TypeSchema {
  const kind = jsonKind(f.type);
  const s: TypeSchema = { type: f.nullable ? [kind, "null"] : kind, "x-wb-type": f.type };
  if ((f.type === "select" || f.type === "multi_select") && f.options) s["x-wb-options"] = [...f.options];
  if (f.type === "list" && f.items) s.items = valueSchema(f.items);
  if (f.type === "object") return { ...s, ...objectParts(f.fields ?? []) };
  return s;
}

function objectParts(fields: readonly SchemaField[]): Pick<TypeSchema, "properties" | "required" | "additionalProperties"> {
  const properties: Record<string, TypeSchema> = {};
  // defineProperty: a plain assignment of `__proto__` would set the prototype and drop the field.
  for (const f of fields) Object.defineProperty(properties, f.key, { value: valueSchema(f), enumerable: true, writable: true, configurable: true });
  return { additionalProperties: false, required: fields.filter((f) => f.required).map((f) => f.key), properties };
}

/** The object schema of a field list (`additionalProperties: false`, `required` in field order). */
export function schemaFromFields(fields: readonly SchemaField[]): TypeSchema {
  return { type: "object", "x-wb-type": "object", ...objectParts(fields) };
}

function fieldFrom(key: string, s: TypeSchema, required: boolean): SchemaField {
  const kinds = Array.isArray(s.type) ? s.type : [s.type];
  const f: SchemaField = { key, type: s["x-wb-type"], required, nullable: kinds.includes("null") };
  if (s["x-wb-options"]) f.options = [...s["x-wb-options"]];
  if (s.items) f.items = fieldFrom("item", s.items, true);
  if (s["x-wb-type"] === "object") f.fields = fieldsFromSchema(s);
  return f;
}

/** The fields of an object schema in property order (`[]` for anything that is not an object with properties). */
export function fieldsFromSchema(s: TypeSchema): SchemaField[] {
  if (!s.properties) return [];
  const required = new Set(s.required ?? []);
  return Object.entries(s.properties).map(([key, p]) => fieldFrom(key, p, required.has(key)));
}

/** A schema with a missing `required` read as `[]` (recursively), so two schemas that mean the same compare equal. */
function normalize(s: TypeSchema): TypeSchema {
  const out: TypeSchema = { ...s };
  if (s.properties) {
    out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, normalize(v)]));
    out.required = s.required ?? [];
  }
  if (s.items) out.items = normalize(s.items);
  return out;
}

/** Key-sorted JSON (undefined values dropped). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function allKnown(fields: readonly SchemaField[]): boolean {
  return fields.every((f) => KNOWN.has(f.type) && f.key !== "__proto__" && KEY_RE.test(f.key) && (!f.items || allKnown([f.items])) && (!f.fields || allKnown(f.fields)));
}

/** Whether the field editor can show `s` without losing anything: an object schema that survives the round trip. */
export function canEditVisually(s: TypeSchema): boolean {
  if (s["x-wb-type"] !== "object" || s.properties === undefined) return false;
  // A blank schema (a new version's `{type: object, properties: {}}`) has nothing to lose: adding the first field
  // makes it closed (`additionalProperties: false`) like every schema the editor writes.
  if (Object.keys(s.properties).length === 0) {
    const rest: TypeSchema = { ...s };
    delete rest.additionalProperties;
    return canonical(normalize(rest)) === canonical(normalize({ type: "object", "x-wb-type": "object", properties: {} }));
  }
  const fields = fieldsFromSchema(s);
  return allKnown(fields) && canonical(normalize(schemaFromFields(fields))) === canonical(normalize(s));
}

function check(f: SchemaField, path: string, siblings: ReadonlySet<string> | null, errors: Record<string, string>): void {
  if (siblings) {
    if (f.key.trim() === "") errors[path] = "Give the field a name";
    else if (f.key === "__proto__" || !KEY_RE.test(f.key)) errors[path] = "Use letters, digits and _ (not starting with a digit)";
    else if (siblings.has(f.key)) errors[path] = "Field names must be unique";
  }
  if (!errors[path] && (f.type === "select" || f.type === "multi_select") && (f.options ?? []).length === 0) errors[path] = "Add at least one option";
  if (f.type === "list" && f.items) check(f.items, `${path}.items`, null, errors);
  if (f.type === "object") Object.assign(errors, validateFields(f.fields ?? [], `${path}.fields.`));
}

/** Problems of a field list by path (`"2"`, `"3.items"`, `"1.fields.0"`): empty or repeated keys, selects without options. */
export function validateFields(fields: readonly SchemaField[], prefix = ""): Record<string, string> {
  const errors: Record<string, string> = {};
  const seen = new Set<string>();
  fields.forEach((f, i) => {
    check(f, `${prefix}${i}`, seen, errors);
    seen.add(f.key);
  });
  return errors;
}
