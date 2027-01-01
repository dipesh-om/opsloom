// The Start run dialog's input form, from a workflow version's `inputSchema` (a TypeSchema object). Pure: the fields, the
// starting values, and the conversion of what was typed into the `input` of `StartRunRequest`. The server validates
// again (`type_mismatch` / `invalid_form`); this only makes the common cases typeable and catches typos early.
import type { TypeSchema } from "@wb/types";

type InputKind = "text" | "long_text" | "number" | "boolean" | "date" | "datetime" | "select" | "multi_select" | "json";
export type InputField = {
  key: string;
  label: string;
  kind: InputKind;
  required: boolean;
  /** The HTML input type of a `text` field (`email`, `url`, `tel`, else `text`). */
  inputType?: "text" | "email" | "url" | "tel";
  options?: string[];
  help?: string;
};
type InputValue = string | boolean | string[];
export type InputValues = Record<string, InputValue>;

function kindOf(p: TypeSchema): InputKind {
  switch (p["x-wb-type"]) {
    case "text":
    case "email":
    case "url":
    case "phone":
      return "text";
    case "long_text":
      return "long_text";
    case "number":
    case "currency":
      return "number";
    case "boolean":
      return "boolean";
    case "date":
      return "date";
    case "datetime":
      return "datetime";
    case "select":
    case "status":
      return options(p) ? "select" : "text";
    case "multi_select":
      return options(p) ? "multi_select" : "json";
    default:
      return "json";
  }
}

function options(p: TypeSchema): string[] | undefined {
  const fromEnum = p.enum?.filter((x): x is string => typeof x === "string");
  const list = p["x-wb-options"] ?? (fromEnum && fromEnum.length > 0 ? fromEnum : undefined);
  return list && list.length > 0 ? list : undefined;
}

const INPUT_TYPE: Partial<Record<TypeSchema["x-wb-type"], InputField["inputType"]>> = { email: "email", url: "url", phone: "tel" };

/** One field per property of the object schema, in the schema's order; none when the schema has no properties. */
export function inputFields(schema: TypeSchema | null | undefined): InputField[] {
  const props = schema?.properties;
  if (!props) return [];
  const required = new Set(schema.required ?? []);
  return Object.entries(props).map(([key, p]) => {
    const kind = kindOf(p);
    return {
      key,
      label: p.title ?? key,
      kind,
      required: required.has(key),
      ...(kind === "text" ? { inputType: INPUT_TYPE[p["x-wb-type"]] ?? "text" } : {}),
      ...(kind === "select" || kind === "multi_select" ? { options: options(p) } : {}),
      ...(p.description ? { help: p.description } : {}),
    };
  });
}

export function initialValues(fields: readonly InputField[]): InputValues {
  return Object.fromEntries(fields.map((f) => [f.key, f.kind === "boolean" ? false : f.kind === "multi_select" ? [] : ""]));
}

export type BuildResult = { ok: true; input: Record<string, unknown> } | { ok: false; errors: Record<string, string> };

/** What was typed, as the run's input. Empty optional fields are left out; booleans are always sent. */
export function buildInput(fields: readonly InputField[], values: InputValues): BuildResult {
  const input: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const f of fields) {
    const raw = values[f.key];
    if (f.kind === "boolean") {
      input[f.key] = raw === true;
      continue;
    }
    if (f.kind === "multi_select") {
      const list = Array.isArray(raw) ? raw : [];
      if (list.length > 0) input[f.key] = list;
      else if (f.required) errors[f.key] = "Required";
      continue;
    }
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text === "") {
      if (f.required) errors[f.key] = "Required";
      continue;
    }
    if (f.kind === "number") {
      const n = Number(text);
      if (!Number.isFinite(n)) errors[f.key] = "Enter a number";
      else input[f.key] = n;
    } else if (f.kind === "datetime") {
      const d = new Date(text);
      if (Number.isNaN(d.getTime())) errors[f.key] = "Enter a valid date and time";
      else input[f.key] = d.toISOString();
    } else if (f.kind === "json") {
      try {
        input[f.key] = JSON.parse(text);
      } catch {
        errors[f.key] = "Enter valid JSON";
      }
    } else {
      input[f.key] = text;
    }
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, input };
}
