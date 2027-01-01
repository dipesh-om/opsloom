// Mapping a rule's inputs to the columns of a row (calculated columns and row checks; pure: imported by the editor and
// `node --test`). Mirrors the server's binding (`tables/calc/calc-spec.ts`): an input with no explicit source reads the
// column of the same name, and a column's value must be assignable to the input's declared type. The server checks it all
// again on save; this is only the hint the builder sees while mapping.
import { columnRuleType, isAssignableType } from "@wb/logic";
import { RULE_KEY_RE, type ColumnDTO, type RowCheck, type RuleInputDecl, type RowCheckInputMapping, type RuleInputMapping, type RuleInputSource, type RuleType } from "@wb/types";
import { parseFormula, textOfBody } from "./expression-text.ts";

export type MappingColumn = Pick<ColumnDTO, "key" | "label" | "type">;
/** A declared input, or (a formula's) a name read with `var`, whose type is whatever the mapped column gives. */
export type MappingDecl = { type: RuleType | "any"; required: boolean; default?: unknown };

/**
 * `not_visible`: the source is a column the editor is not shown (the server leaves the columns a person can't see out of
 * the table), or a rule's required input has no column of its name among those shown (it may read a hidden one). The
 * builder can't check it, keeps it as it is and leaves it to the server; it does not stop a save.
 */
export type MappingStatus = "ok" | "mismatch" | "missing" | "unmapped" | "not_visible";
export interface MappingRow {
  input: string;
  type: RuleType | "any";
  required: boolean;
  /** The source the input reads: the explicit one, else the same-name column (`auto`), else none. */
  source: RuleInputSource | null;
  auto: boolean;
  status: MappingStatus;
  /** Why the status is not `ok`, for the person (null when it is). */
  hint: string | null;
}

/** A rule type as words: `number`, `list of text`, `record`. */
export function typeText(t: RuleType | "any"): string {
  if (typeof t === "string") return t;
  if ("list" in t) return `list of ${typeText(t.list)}`;
  return "record";
}

/** The rule type a column gives, as words (the type hint next to a column in the picker). */
export const columnTypeText = (c: MappingColumn): string => typeText(columnRuleType(c.type));

/**
 * One row per input, in declaration order, with its effective source and whether its type fits. `columns` are the ones
 * the editor sees: a column outside them may exist and be hidden, so it is `not_visible` (never an unknown column). With
 * `sameNameMayBeHidden` (a rule's declared inputs: the server binds a same-name column it can see) a required input with
 * no shown column of its name is `not_visible` too; an inline formula's names stay `missing` (it stores every source).
 */
export function mappingRows(
  decls: Record<string, MappingDecl | RuleInputDecl>,
  columns: readonly MappingColumn[],
  mapping: RuleInputMapping,
  opts: { sameNameMayBeHidden?: boolean } = {},
): MappingRow[] {
  const byKey = new Map(columns.map((c) => [c.key, c]));
  return Object.entries(decls).map(([input, decl]) => {
    const explicit = Object.hasOwn(mapping, input) ? mapping[input] : undefined;
    const source: RuleInputSource | null = explicit ?? (byKey.has(input) ? { column: input } : null);
    const base = { input, type: decl.type, required: decl.required, source, auto: !explicit && source !== null };
    if (!source) {
      const hasDefault = decl.default !== undefined && decl.default !== null;
      if (!decl.required || hasDefault) return { ...base, status: "unmapped" as const, hint: null };
      return opts.sameNameMayBeHidden
        ? { ...base, status: "not_visible" as const, hint: `"${input}" is required and no column you can see has this name: map a column or give a value, unless a column "${input}" is hidden from you (the server checks on save).` }
        : { ...base, status: "missing" as const, hint: `"${input}" is required: map a column or give a value.` };
    }
    if (!("column" in source) || "link" in source) return { ...base, status: "ok" as const, hint: null };
    const col = byKey.get(source.column);
    if (!col) return { ...base, status: "not_visible" as const, hint: `Reads "${source.column}", a column you can't see; it is kept as it is (the server checks it on save).` };
    const from = columnRuleType(col.type);
    if (!isAssignableType(from, decl.type)) {
      return { ...base, status: "mismatch" as const, hint: `"${input}" takes ${typeText(decl.type)}, but ${col.label} (${col.key}) gives ${typeText(from)}.` };
    }
    return { ...base, status: "ok" as const, hint: null };
  });
}

/**
 * The mapping to save. A rule keeps only the explicit entries (the server maps the same names itself, also for inputs a
 * later version adds); an inline formula has no declared inputs, so every mapped name is stored.
 */
export function mappingToStore(rows: readonly MappingRow[], mode: "rule" | "formula"): RuleInputMapping {
  const out: RuleInputMapping = {};
  for (const r of rows) {
    if (!r.source || (mode === "rule" && r.auto)) continue;
    out[r.input] = r.source;
  }
  return out;
}

/** Whether a row's status stops a save (a type mismatch or a missing required input). */
export const statusBlocks = (s: MappingStatus): boolean => s !== "ok" && s !== "unmapped" && s !== "not_visible";

/** Whether any row stops a save (a type mismatch or a missing required input). */
export const mappingBlocks = (rows: readonly MappingRow[]): boolean => rows.some((r) => statusBlocks(r.status));

const LIST_OPS = new Set(["map", "filter", "reduce", "all", "none", "some", "find", "sum", "count"]);

/**
 * The names an inline formula reads with `var` (the first segment of a dotted path), in order of first use. `as_of` is
 * the evaluation date, not an input; inside a list operator's body `var` reads the element, so only its list is walked.
 */
export function formulaVars(expr: unknown): string[] {
  const out: string[] = [];
  const add = (path: unknown) => {
    const name = typeof path === "string" ? path.split(".")[0] : typeof path === "number" ? String(path) : "";
    if (name && name !== "as_of" && !out.includes(name)) out.push(name);
  };
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v === null || typeof v !== "object") return;
    const keys = Object.keys(v);
    if (keys.length !== 1) return Object.values(v).forEach(walk);
    const op = keys[0];
    const args = (v as Record<string, unknown>)[op];
    if (op === "var") return add(Array.isArray(args) ? args[0] : args);
    if (LIST_OPS.has(op) && Array.isArray(args)) return walk(args[0]);
    walk(args);
  };
  walk(expr);
  return out;
}

/** A formula's inputs: every name it reads, required, typed by the column it maps to. */
function formulaDecls(names: readonly string[]): Record<string, MappingDecl> {
  return Object.fromEntries(names.map((n) => [n, { type: "any" as const, required: true }]));
}

const AS_OF_TYPES: ReadonlySet<string> = new Set(["date", "datetime", "created_at", "updated_at"]);
/** The columns a calc may date its version by (`asOf`): dates and datetimes. */
export const asOfColumns = <C extends MappingColumn>(columns: readonly C[]): C[] => columns.filter((c) => AS_OF_TYPES.has(c.type));

// ---- a binding: a rule (followed or pinned) or an inline formula, with its input mapping ----------------------------

export interface BindingDraft {
  mode: "rule" | "formula";
  /** The rule's key ("" when none is picked). */
  rule: string;
  /** null follows the version in force; a number pins that version. */
  pin: number | null;
  /** The formula as text (`printExpr` form). */
  formula: string;
  /** The stored expression and the text it printed as, so an untouched formula is saved back exactly as it was. */
  original: { text: string; expr: unknown } | null;
  /** The explicit sources; inputs left out read the same-name column. */
  mapping: RuleInputMapping;
}

export type BindingValue = { rule?: string; expression?: unknown; pin: number | null; inputs: RuleInputMapping };

export const emptyBinding = (): BindingDraft => ({ mode: "rule", rule: "", pin: null, formula: "", original: null, mapping: {} });

/** The draft of a stored calc or check. */
export function bindingDraftOf(b: { rule?: string; expression?: unknown; pin?: number | null; inputs?: RowCheckInputMapping } | null): BindingDraft {
  if (!b) return emptyBinding();
  // A row check may carry a `previous` source the editor does not offer yet (a later PR); the type is narrowed here and the stored source is kept as it is.
  const inputs = (b.inputs ?? {}) as RuleInputMapping;
  if (b.expression !== undefined) {
    const text = textOfBody(b.expression, {});
    return { ...emptyBinding(), mode: "formula", formula: text, original: { text, expr: b.expression }, mapping: inputs };
  }
  return { ...emptyBinding(), rule: b.rule ?? "", pin: b.pin ?? null, mapping: inputs };
}

/** The formula's expression (null: empty), or the parse message. */
export function formulaExpr(d: BindingDraft): { ok: true; expr: unknown } | { ok: false; message: string } {
  if (d.original && d.formula === d.original.text) return { ok: true, expr: d.original.expr };
  const r = parseFormula(d.formula, {});
  return r.ok ? { ok: true, expr: r.expr } : { ok: false, message: `Line ${r.marker.line}, column ${r.marker.column}: ${r.marker.message}` };
}

/**
 * The mapping rows the draft shows: the picked rule's declared inputs (`ruleInputs`, null while it loads), or the names
 * the formula reads. A formula that does not parse shows the rows of its explicit mapping only.
 */
export function bindingRows(d: BindingDraft, ruleInputs: Record<string, RuleInputDecl> | null, columns: readonly MappingColumn[]): MappingRow[] {
  if (d.mode === "rule") return ruleInputs ? mappingRows(ruleInputs, columns, d.mapping, { sameNameMayBeHidden: true }) : [];
  const parsed = formulaExpr(d);
  const names = parsed.ok ? formulaVars(parsed.expr) : Object.keys(d.mapping);
  return mappingRows(formulaDecls(names), columns, d.mapping);
}

/** The binding as saved, or a message per field (`rule`, `formula`, `inputs`). */
export function bindingFrom(
  d: BindingDraft,
  ruleInputs: Record<string, RuleInputDecl> | null,
  columns: readonly MappingColumn[],
): { ok: true; value: BindingValue } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const rows = bindingRows(d, ruleInputs, columns);
  if (mappingBlocks(rows)) errors.inputs = "Fix the input mapping first";
  if (d.mode === "rule") {
    if (!d.rule) errors.rule = "Pick a rule";
    if (Object.keys(errors).length > 0) return { ok: false, errors };
    // while the rule's inputs are unknown the explicit entries are sent as they are, and the server checks them
    return { ok: true, value: { rule: d.rule, pin: d.pin, inputs: ruleInputs ? mappingToStore(rows, "rule") : d.mapping } };
  }
  const parsed = formulaExpr(d);
  if (!parsed.ok) errors.formula = parsed.message;
  else if (parsed.expr === null) errors.formula = "Write a formula";
  if (!parsed.ok || Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { expression: parsed.expr, pin: null, inputs: mappingToStore(rows, "formula") } };
}

// ---- row checks (the table's Checks tab) ----------------------------------------------------------------------------

export interface CheckDraft {
  key: string;
  label: string;
  severity: "block" | "warn";
  message: string;
  /** The columns the message shows on (and that a reader must see for the issue to be shown); keys the editor can't see are kept. */
  columns: string[];
  binding: BindingDraft;
}

export const emptyCheck = (): CheckDraft => ({ key: "", label: "", severity: "block", message: "", columns: [], binding: emptyBinding() });

export function checkDraftOf(c: RowCheck): CheckDraft {
  return { key: c.key, label: c.label, severity: c.severity, message: c.message, columns: [...c.columns], binding: bindingDraftOf(c) };
}

/**
 * The checks as saved, or the messages of each check by index and field (`key`, `label`, `message`, `rule`, `formula`,
 * `inputs`). A rule's declared inputs are not known here, so its explicit mapping is sent and the server checks the types.
 */
export function rowChecksFrom(
  drafts: readonly CheckDraft[],
  columns: readonly MappingColumn[],
): { ok: true; value: RowCheck[] } | { ok: false; errors: Record<number, Record<string, string>> } {
  const errors: Record<number, Record<string, string>> = {};
  const value: RowCheck[] = [];
  const seen = new Set<string>();
  drafts.forEach((d, i) => {
    const e: Record<string, string> = {};
    const key = d.key.trim();
    if (!RULE_KEY_RE.test(key)) e.key = "Use 2 to 41 lowercase letters, digits and underscores, starting with a letter";
    else if (seen.has(key)) e.key = "Two checks have this key";
    seen.add(key);
    if (!d.label.trim()) e.label = "Enter a label";
    if (!d.message.trim()) e.message = "Enter the message people see";
    const b = bindingFrom(d.binding, null, columns);
    if (!b.ok) Object.assign(e, b.errors);
    if (Object.keys(e).length > 0 || !b.ok) {
      errors[i] = e;
      return;
    }
    const { rule, expression, pin, inputs } = b.value;
    value.push({
      key,
      label: d.label.trim(),
      ...(rule !== undefined ? { rule, pin } : { expression: expression as RowCheck["expression"] }),
      ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
      severity: d.severity,
      message: d.message.trim(),
      // the columns shown are the ones the editor sees: a key outside them is a hidden column and stays as it is
      columns: [...d.columns],
    });
  });
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}

/** The check index a server problem path (`/checks/2/inputs/km`) belongs to, or null. */
export function checkIndexOf(path: string | undefined): number | null {
  const m = /^\/checks\/(\d+)(?:\/|$)/.exec(path ?? "");
  return m ? Number(m[1]) : null;
}
