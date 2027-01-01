// Bindings of a function: what the caller (a check, a transform, a form) hands the function besides its explicit
// input. `validateBindings` mirrors the server's limits (FUNCTION_LIMITS) so the editor refuses before a request does.
import { BindingSchema, FUNCTION_LIMITS, type Binding, type BindingKind } from "@wb/types";

export const BINDING_KINDS: readonly { kind: BindingKind; label: string; help: string }[] = [
  { kind: "row", label: "Row", help: "The record the function runs for" },
  { kind: "lookup", label: "Lookup", help: "One record of a table, found by an expression" },
  { kind: "query", label: "Query", help: "Rows of a table (up to 5000)" },
  { kind: "actor", label: "Actor", help: "The person who triggered it" },
  { kind: "run", label: "Run", help: "The workflow run" },
  { kind: "form", label: "Form", help: "The submitted form values" },
  { kind: "calls", label: "Calls", help: "Results of the pre-calls" },
  { kind: "schema", label: "Schema", help: "Column and status definitions of tables" },
];

const NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
// Names that are unsafe as a binding: JS reserved words and strict-mode restricted identifiers (a function parameter
// cannot take them) plus prototype-chain names. Not the complete keyword list.
const RESERVED: ReadonlySet<string> = new Set(
  ("break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof " +
    "new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public " +
    "await async arguments eval undefined __proto__ constructor prototype").split(" "),
);
const NEEDS_TABLE: ReadonlySet<BindingKind> = new Set<BindingKind>(["row", "lookup", "query"]);

/** Problems by binding index (an empty object = valid). */
export function validateBindings(bindings: readonly Binding[]): Record<number, string> {
  const errors: Record<number, string> = {};
  const names = new Set<string>();
  let queries = 0;
  bindings.forEach((b, i) => {
    if (!NAME_RE.test(b.name)) errors[i] = b.name === "" ? "Give the binding a name" : "Use letters, digits and _ (not starting with a digit)";
    else if (RESERVED.has(b.name)) errors[i] = "That name is reserved";
    else if (names.has(b.name)) errors[i] = "Binding names must be unique";
    names.add(b.name);
    if (errors[i]) return;
    if (NEEDS_TABLE.has(b.kind) && !b.table) errors[i] = "Choose a table";
    if (b.kind === "lookup" && (!b.table || !b.column || !b.expr)) errors[i] = "A lookup needs a table, a column and an expression";
    if (b.kind === "query") {
      queries += 1;
      if (queries > FUNCTION_LIMITS.maxQueryBindings) errors[i] = `At most ${FUNCTION_LIMITS.maxQueryBindings} query bindings`;
    }
    if (b.limit !== undefined && !errors[i]) {
      if (!Number.isInteger(b.limit) || b.limit < 1) errors[i] = "The limit must be a whole number of at least 1";
      else if (b.limit > FUNCTION_LIMITS.maxRows) errors[i] = `At most ${FUNCTION_LIMITS.maxRows} rows`;
    }
  });
  return errors;
}

/** The bindings JSON text (filters and sorts are edited there) -> bindings, or the first problem. */
export function parseBindingsJson(text: string): { ok: true; bindings: Binding[] } | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: "The bindings are not valid JSON" };
  }
  if (!Array.isArray(parsed)) return { ok: false, message: "The bindings must be a JSON list" };
  const bindings: Binding[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const r = BindingSchema.safeParse(parsed[i]);
    if (!r.success) return { ok: false, message: `Binding ${i + 1}: ${r.error.issues[0]?.message ?? "invalid"}` };
    bindings.push(r.data);
  }
  return { ok: true, bindings };
}

/** Untrusted data split into the bindings kept and a label for each entry dropped (it fails its schema or `validateBindings` given the ones kept). */
export function partitionBindings(value: unknown): { kept: Binding[]; dropped: string[] } {
  const kept: Binding[] = [];
  const dropped: string[] = [];
  if (!Array.isArray(value)) return { kept, dropped };
  for (const item of value) {
    const r = BindingSchema.safeParse(item);
    const next = r.success ? [...kept, r.data] : null;
    if (r.success && next && validateBindings(next)[next.length - 1] === undefined) kept.push(r.data);
    else dropped.push(typeof (item as { name?: unknown } | null)?.name === "string" ? JSON.stringify((item as { name: string }).name) : "unnamed");
  }
  return { kept, dropped };
}

const KIND_FIELDS: Record<BindingKind, readonly (keyof Binding)[]> = {
  row: ["table"],
  lookup: ["table", "column", "expr"],
  query: ["table", "filters", "sort", "limit"],
  actor: [],
  run: [],
  form: [],
  calls: [],
  schema: ["tables"],
};

/** The binding as another kind: what that kind does not use (table, column, expr, limit, ...) is dropped. */
export function withKind(b: Binding, kind: BindingKind): Binding {
  const out: Binding = { name: b.name, kind };
  for (const key of KIND_FIELDS[kind]) if (b[key] !== undefined) (out as Record<string, unknown>)[key] = b[key];
  return out;
}
